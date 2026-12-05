package workspace

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"iris/internal/gitcli"
)

func TestComputeWorktreeLifecycle(t *testing.T) {
	t.Run("fresh idle draft with remote", func(t *testing.T) {
		out := ComputeWorktreeLifecycle(LifecycleInput{
			HasRemote:  true,
			BaseBranch: "main",
		})
		if out.Stage != StageCreated || out.ProgressPercent != 20 || out.CanCleanSafely {
			t.Fatalf("unexpected created output: %+v", out)
		}
		if len(out.Steps) != 5 || out.Steps[0].State != "active" {
			t.Fatalf("expected 5 steps with step 0 active, got %+v", out.Steps)
		}
	})

	t.Run("local-only repo uses 4 steps", func(t *testing.T) {
		out := ComputeWorktreeLifecycle(LifecycleInput{
			HasRemote:    false,
			BaseBranch:   "main",
			CommitsAhead: 2,
		})
		if out.Stage != StageEdited || out.ProgressPercent != 60 || len(out.Steps) != 4 {
			t.Fatalf("unexpected local committed output: %+v", out)
		}
		if out.Steps[2].Key != "committed" || out.Steps[2].State != "active" {
			t.Fatalf("expected committed step active, got %+v", out.Steps)
		}
	})

	t.Run("edited with remote push pending PR", func(t *testing.T) {
		out := ComputeWorktreeLifecycle(LifecycleInput{
			HasRemote:       true,
			BaseBranch:      "main",
			CommitsAhead:    1,
			HasRemoteBranch: true,
			UnpushedCommits: 0,
		})
		if out.Stage != StageEdited || out.ProgressPercent != 52 || out.CanCleanSafely {
			t.Fatalf("unexpected pushed-without-pr output: %+v", out)
		}
	})

	t.Run("open PR with conflict and dirty local edits", func(t *testing.T) {
		out := ComputeWorktreeLifecycle(LifecycleInput{
			HasRemote:        true,
			BaseBranch:       "main",
			IsDirty:          true,
			UncommittedCount: 2,
			PR: &gitcli.PRInfo{
				Number:    42,
				State:     "OPEN",
				Mergeable: "CONFLICTING",
			},
		})
		if out.Stage != StagePROpen || out.CanCleanSafely {
			t.Fatalf("unexpected open PR output: %+v", out)
		}
		if out.Steps[2].State != "warning" {
			t.Fatalf("expected PR step warning for conflict, got %+v", out.Steps[2])
		}
		if len(out.Warnings) < 2 {
			t.Fatalf("expected conflict + dirty warnings, got %+v", out.Warnings)
		}
	})

	t.Run("merged PR and clean workspace is cleanable", func(t *testing.T) {
		out := ComputeWorktreeLifecycle(LifecycleInput{
			HasRemote:  true,
			BaseBranch: "main",
			PR: &gitcli.PRInfo{
				Number: 38,
				State:  "MERGED",
			},
		})
		if out.Stage != StageCleanable || out.ProgressPercent != 100 || !out.CanCleanSafely {
			t.Fatalf("expected cleanable after merged PR, got %+v", out)
		}
		if out.Steps[4].State != "active" {
			t.Fatalf("expected cleanable step active, got %+v", out.Steps[4])
		}
	})

	t.Run("merged PR with dirty uncommitted files blocks safe cleanup", func(t *testing.T) {
		out := ComputeWorktreeLifecycle(LifecycleInput{
			HasRemote:        true,
			BaseBranch:       "main",
			IsDirty:          true,
			UncommittedCount: 1,
			PR: &gitcli.PRInfo{
				Number: 38,
				State:  "MERGED",
			},
		})
		if out.Stage != StageMerged || out.CanCleanSafely {
			t.Fatalf("dirty merged worktree must NOT be safely cleanable: %+v", out)
		}
		if out.Steps[4].State != "warning" {
			t.Fatalf("expected cleanable step warning, got %+v", out.Steps[4])
		}
	})

	t.Run("closed PR and clean workspace is cleanable", func(t *testing.T) {
		out := ComputeWorktreeLifecycle(LifecycleInput{
			HasRemote:  true,
			BaseBranch: "main",
			PR: &gitcli.PRInfo{
				Number: 19,
				State:  "CLOSED",
			},
		})
		if out.Stage != StageCleanable || !out.CanCleanSafely {
			t.Fatalf("expected cleanable for clean closed PR, got %+v", out)
		}
		if out.Steps[2].State != "closed" || out.Steps[3].State != "skipped" {
			t.Fatalf("unexpected closed PR steps: %+v", out.Steps)
		}
	})

	t.Run("prunable worktree is cleanable unless locked", func(t *testing.T) {
		out := ComputeWorktreeLifecycle(LifecycleInput{
			HasRemote:  true,
			BaseBranch: "main",
			IsPrunable: true,
		})
		if out.Stage != StageCleanable || !out.CanCleanSafely {
			t.Fatalf("expected prunable cleanable, got %+v", out)
		}

		locked := ComputeWorktreeLifecycle(LifecycleInput{
			HasRemote:  true,
			BaseBranch: "main",
			IsPrunable: true,
			IsLocked:   true,
		})
		if locked.CanCleanSafely {
			t.Fatalf("locked prunable worktree must not be safely cleanable: %+v", locked)
		}
	})
}

func TestWorktreeStatusTrackingEndToEnd(t *testing.T) {
	ctx := context.Background()
	tmpData := t.TempDir()

	mgr, err := NewManager(tmpData)
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}
	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatalf("CreateDemoRepo failed: %v", err)
	}

	// 1. Fresh idle draft
	idleTask, err := mgr.CreateTask(ctx, repo.Path, "空草稿")
	if err != nil {
		t.Fatalf("CreateTask idle failed: %v", err)
	}

	// 2. Dirty edited draft
	dirtyTask, err := mgr.CreateTask(ctx, repo.Path, "编辑中草稿")
	if err != nil {
		t.Fatalf("CreateTask dirty failed: %v", err)
	}
	if err := mgr.WriteFile(dirtyTask.WorktreePath, "draft-note.md", "# Draft\n"); err != nil {
		t.Fatalf("WriteFile dirty failed: %v", err)
	}

	// 3. Locally merged user draft (fast-forward / merge into main)
	mergedTask, err := mgr.CreateTask(ctx, repo.Path, "已合并草稿")
	if err != nil {
		t.Fatalf("CreateTask merged failed: %v", err)
	}
	if err := mgr.WriteFile(mergedTask.WorktreePath, "merged-doc.md", "# Merged\n"); err != nil {
		t.Fatalf("WriteFile merged failed: %v", err)
	}
	if _, err := gitcli.CommitAll(ctx, mergedTask.WorktreePath, "docs: add merged doc"); err != nil {
		t.Fatalf("CommitAll merged failed: %v", err)
	}
	if _, err := gitcli.RunGit(ctx, repo.Path, "merge", "--no-ff", "-m", "merge mergedTask", mergedTask.Branch); err != nil {
		t.Fatalf("merge into main failed: %v", err)
	}

	// 4. Untouched external worktree created on an OLD commit (must NOT falsely report as merged!)
	staleExtDir := filepath.Join(t.TempDir(), "stale-external-wt")
	if err := gitcli.CreateWorktree(ctx, repo.Path, staleExtDir, "ext/untouched", "HEAD~1"); err != nil {
		t.Fatalf("CreateWorktree stale ext failed: %v", err)
	}

	// 5. External worktree merged via merge commit (MUST report as merged & cleanable!)
	mergedExtDir := filepath.Join(t.TempDir(), "merged-external-wt")
	if err := gitcli.CreateWorktree(ctx, repo.Path, mergedExtDir, "ext/merged-feature", "main"); err != nil {
		t.Fatalf("CreateWorktree merged ext failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(mergedExtDir, "ext-feature.md"), []byte("# Ext\n"), 0o644); err != nil {
		t.Fatalf("write ext file failed: %v", err)
	}
	if _, err := gitcli.CommitAll(ctx, mergedExtDir, "docs: ext feature"); err != nil {
		t.Fatalf("CommitAll ext failed: %v", err)
	}
	if _, err := gitcli.RunGit(ctx, repo.Path, "merge", "--no-ff", "-m", "merge ext feature", "ext/merged-feature"); err != nil {
		t.Fatalf("merge ext into main failed: %v", err)
	}

	// 6. Prunable external worktree (directory deleted externally)
	prunableDir := filepath.Join(t.TempDir(), "prunable-wt")
	if err := gitcli.CreateWorktree(ctx, repo.Path, prunableDir, "ext/prunable", "main"); err != nil {
		t.Fatalf("CreateWorktree prunable failed: %v", err)
	}
	if err := os.RemoveAll(prunableDir); err != nil {
		t.Fatalf("RemoveAll prunable failed: %v", err)
	}

	report, err := mgr.GetWorktreeStatuses(ctx, repo.Path, false)
	if err != nil {
		t.Fatalf("GetWorktreeStatuses failed: %v", err)
	}
	if len(report.Items) != 6 {
		t.Fatalf("expected 6 tracked worktrees, got %d", len(report.Items))
	}

	byBranch := make(map[string]WorktreeStatus)
	for _, it := range report.Items {
		byBranch[it.Branch] = it
	}

	if got := byBranch[idleTask.Branch]; got.Stage != StageCreated || got.CanCleanSafely {
		t.Fatalf("idleTask expected created/!cleanable, got %+v", got)
	}
	if got := byBranch[dirtyTask.Branch]; got.Stage != StageEdited || !got.IsDirty || got.UncommittedCount != 1 {
		t.Fatalf("dirtyTask expected edited/dirty=1, got %+v", got)
	}
	if got := byBranch[mergedTask.Branch]; got.Stage != StageCleanable || !got.IsMergedLocally || !got.CanCleanSafely {
		t.Fatalf("mergedTask expected cleanable/mergedLocally, got %+v", got)
	}
	if got := byBranch["ext/untouched"]; got.Stage != StageCreated || got.IsMergedLocally || got.CanCleanSafely {
		t.Fatalf("untouched stale external worktree must NOT be falsely marked merged: %+v", got)
	}
	if got := byBranch["ext/merged-feature"]; got.Stage != StageCleanable || !got.IsMergedLocally || !got.CanCleanSafely {
		t.Fatalf("merged external worktree expected cleanable/mergedLocally, got %+v", got)
	}
	if got := byBranch["ext/prunable"]; !got.IsPrunable || got.Stage != StageCleanable || !got.CanCleanSafely {
		t.Fatalf("prunable worktree expected isPrunable/cleanable, got %+v", got)
	}

	// Safety checks on CleanupWorktree
	if err := mgr.CleanupWorktree(ctx, repo.Path, repo.Path, "main", "", true, false, true); err == nil {
		t.Fatalf("must refuse removing main repo root")
	}
	if err := mgr.CleanupWorktree(ctx, repo.Path, mergedExtDir, "ext/merged-feature", "", false, true, false); err == nil {
		t.Fatalf("must refuse removing external worktree without allowExternal")
	}
	dirtyHead, _, _ := gitcli.WorktreeHead(ctx, dirtyTask.WorktreePath)
	if err := mgr.CleanupWorktree(ctx, repo.Path, dirtyTask.WorktreePath, dirtyTask.Branch, dirtyHead, false, true, false); err == nil {
		t.Fatalf("must refuse removing dirty worktree without force")
	}

	// Batch cleanup: 1 managed merged + 1 external merged (allowed) + 1 prunable (allowed) + 1 dirty (expected failure without force)
	batchRes, err := mgr.CleanupWorktreesBatch(ctx, repo.Path, []CleanupItem{
		{WorktreePath: mergedTask.WorktreePath, Branch: mergedTask.Branch, AllowExternal: false, DeleteBranch: true, Force: false},
		{WorktreePath: mergedExtDir, Branch: "ext/merged-feature", AllowExternal: true, DeleteBranch: true, Force: false},
		{WorktreePath: prunableDir, Branch: "ext/prunable", AllowExternal: true, DeleteBranch: true, Force: false},
		{WorktreePath: dirtyTask.WorktreePath, Branch: dirtyTask.Branch, AllowExternal: false, DeleteBranch: true, Force: false},
	})
	if err != nil {
		t.Fatalf("CleanupWorktreesBatch returned error: %v", err)
	}
	if batchRes.CleanedCount != 3 || batchRes.FailedCount != 1 {
		t.Fatalf("expected 3 cleaned and 1 failed, got %+v", batchRes)
	}

	after, err := mgr.GetWorktreeStatuses(ctx, repo.Path, false)
	if err != nil {
		t.Fatalf("GetWorktreeStatuses after cleanup failed: %v", err)
	}
	if len(after.Items) != 3 {
		t.Fatalf("expected 3 remaining worktrees (idle, dirty, untouched), got %d", len(after.Items))
	}
}
