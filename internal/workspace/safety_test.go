package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"iris/internal/gitcli"
)

func newDemo(t *testing.T) (context.Context, *Manager, RepoInfo) {
	t.Helper()
	ctx := context.Background()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatal(err)
	}
	return ctx, mgr, repo
}

func mustVersion(t *testing.T, mgr *Manager, wt, rel string) string {
	t.Helper()
	f, err := mgr.ReadFileVersioned(wt, rel)
	if err != nil {
		t.Fatal(err)
	}
	return f.Version
}

func TestSaveFileVersionChecks(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	task, err := mgr.CreateTask(ctx, repo.Path, "保存核对")
	if err != nil {
		t.Fatal(err)
	}
	base := mustVersion(t, mgr, task.WorktreePath, "README.md")

	res, err := mgr.SaveFile(task.WorktreePath, "README.md", "v1\n", base)
	if err != nil || !res.Saved || res.Version == base {
		t.Fatalf("first save: %+v %v", res, err)
	}
	// An agent writes the file directly: the editor's next save must not overwrite it.
	if err := os.WriteFile(filepath.Join(task.WorktreePath, "README.md"), []byte("agent\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res2, err := mgr.SaveFile(task.WorktreePath, "README.md", "v2\n", res.Version)
	if err != nil || res2.Saved || !res2.Conflict {
		t.Fatalf("save over an agent write must conflict: %+v %v", res2, err)
	}
	if got, _ := os.ReadFile(filepath.Join(task.WorktreePath, "README.md")); string(got) != "agent\n" {
		t.Fatalf("agent content was overwritten: %q", got)
	}
	// Saving exactly what is on disk is fine whatever the base.
	if res3, err := mgr.SaveFile(task.WorktreePath, "README.md", "agent\n", "stale"); err != nil || !res3.Saved {
		t.Fatalf("identical content should count as saved: %+v %v", res3, err)
	}
	// A symlink in the draft is never written through.
	target := filepath.Join(t.TempDir(), "shared.md")
	_ = os.WriteFile(target, []byte("shared\n"), 0o644)
	if err := os.Symlink(target, filepath.Join(task.WorktreePath, "link.md")); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SaveFile(task.WorktreePath, "link.md", "x", FileVersion([]byte("shared\n"))); err == nil {
		t.Fatalf("saving through a symlink must be refused")
	}
	if got, _ := os.ReadFile(target); string(got) != "shared\n" {
		t.Fatalf("symlink target changed: %q", got)
	}
}

func TestSaveFileConcurrentSameBaseOnlyOneWins(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	task, err := mgr.CreateTask(ctx, repo.Path, "并发保存")
	if err != nil {
		t.Fatal(err)
	}
	base := mustVersion(t, mgr, task.WorktreePath, "README.md")
	var wg sync.WaitGroup
	var mu sync.Mutex
	saved, conflicts := 0, 0
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			res, err := mgr.SaveFile(task.WorktreePath, "README.md", strings.Repeat("x", i+1), base)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				t.Errorf("save %d: %v", i, err)
			} else if res.Saved {
				saved++
			} else if res.Conflict {
				conflicts++
			}
		}(i)
	}
	wg.Wait()
	if saved != 1 || conflicts != 11 {
		t.Fatalf("exactly one save from the same base may win: saved=%d conflicts=%d", saved, conflicts)
	}
}

func TestSaveFileNeverRecreatesADeletedDraft(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	task, err := mgr.CreateTask(ctx, repo.Path, "删除后保存")
	if err != nil {
		t.Fatal(err)
	}
	base := mustVersion(t, mgr, task.WorktreePath, "README.md")
	tok, err := mgr.DraftSnapshotToken(ctx, repo.Path, task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if res, err := mgr.DiscardTaskIfUnchanged(ctx, repo.Path, task.ID, tok); err != nil || !res.Deleted {
		t.Fatalf("discard: %+v %v", res, err)
	}
	if _, err := mgr.SaveFile(task.WorktreePath, "sub/README.md", "late save", base); err == nil {
		t.Fatalf("a save after the draft was deleted must fail")
	}
	if _, err := os.Stat(task.WorktreePath); !os.IsNotExist(err) {
		t.Fatalf("the deleted draft's folder was recreated: %v", err)
	}
}

func TestDiscardTaskIfUnchangedKeepsAnyNewChange(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	root, _ := gitcli.RepoRoot(ctx, repo.Path)
	cases := []struct {
		name   string
		change func(wt string)
	}{
		// Same path, same "modified" status, different content: path/status checks miss this.
		{"more edits to an already-modified file", func(wt string) {
			_ = os.WriteFile(filepath.Join(wt, "README.md"), []byte("edit 2\n"), 0o644)
		}},
		{"staged only", func(wt string) {
			_, _ = gitcli.RunGit(ctx, wt, "add", "README.md")
		}},
		{"new untracked file", func(wt string) {
			_ = os.WriteFile(filepath.Join(wt, "new.md"), []byte("n\n"), 0o644)
		}},
		{"new commit", func(wt string) {
			_, _ = gitcli.CommitAll(ctx, wt, "agent commit")
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			task, err := mgr.CreateTask(ctx, repo.Path, "放弃核对")
			if err != nil {
				t.Fatal(err)
			}
			_ = os.WriteFile(filepath.Join(task.WorktreePath, "README.md"), []byte("edit 1\n"), 0o644)
			tok, err := mgr.DraftSnapshotToken(ctx, repo.Path, task.ID)
			if err != nil {
				t.Fatal(err)
			}
			c.change(task.WorktreePath)
			res, err := mgr.DiscardTaskIfUnchanged(ctx, repo.Path, task.ID, tok)
			if err != nil || res.Deleted || res.Reason == "" {
				t.Fatalf("a changed draft must be kept: %+v %v", res, err)
			}
			if _, err := os.Stat(task.WorktreePath); err != nil {
				t.Fatalf("worktree must survive: %v", err)
			}
		})
	}
	t.Run("unchanged is deleted, branch at the checked commit", func(t *testing.T) {
		task, err := mgr.CreateTask(ctx, repo.Path, "放弃干净")
		if err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(filepath.Join(task.WorktreePath, "README.md"), []byte("edit 1\n"), 0o644)
		tok, _ := mgr.DraftSnapshotToken(ctx, repo.Path, task.ID)
		res, err := mgr.DiscardTaskIfUnchanged(ctx, repo.Path, task.ID, tok)
		if err != nil || !res.Deleted {
			t.Fatalf("unchanged draft should be deleted: %+v %v", res, err)
		}
		if sha := gitcli.ResolveRefSHA(ctx, root, "refs/heads/"+task.Branch); sha != "" {
			t.Fatalf("branch should be gone, still at %s", sha)
		}
	})
}

// A save racing a discard: either the save lands first (draft kept) or the discard does
// (save refused). Never both.
func TestSaveAndDiscardAreMutuallyExclusive(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	for i := 0; i < 5; i++ {
		task, err := mgr.CreateTask(ctx, repo.Path, "并发放弃")
		if err != nil {
			t.Fatal(err)
		}
		base := mustVersion(t, mgr, task.WorktreePath, "README.md")
		tok, _ := mgr.DraftSnapshotToken(ctx, repo.Path, task.ID)
		var wg sync.WaitGroup
		var saveRes SaveResult
		var saveErr error
		var disc DiscardResult
		wg.Add(2)
		go func() {
			defer wg.Done()
			saveRes, saveErr = mgr.SaveFile(task.WorktreePath, "README.md", "late edit\n", base)
		}()
		go func() { defer wg.Done(); disc, _ = mgr.DiscardTaskIfUnchanged(ctx, repo.Path, task.ID, tok) }()
		wg.Wait()
		if saveErr == nil && saveRes.Saved && disc.Deleted {
			t.Fatalf("round %d: the save landed and the draft was still deleted", i)
		}
		if disc.Deleted {
			if _, err := os.Stat(task.WorktreePath); !os.IsNotExist(err) {
				t.Fatalf("round %d: deleted draft folder exists again", i)
			}
		}
	}
}

func TestCleanupWorktreeSafelyUsesTheRealHead(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	root, _ := gitcli.RepoRoot(ctx, repo.Path)
	task, err := mgr.CreateTask(ctx, repo.Path, "游离 HEAD")
	if err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(task.WorktreePath, "README.md"), []byte("round 1\n"), 0o644)
	if _, err := gitcli.CommitAll(ctx, task.WorktreePath, "docs: round 1"); err != nil {
		t.Fatal(err)
	}
	if _, err := gitcli.RunGit(ctx, root, "merge", "--ff-only", task.Branch); err != nil {
		t.Fatal(err)
	}
	// The metadata branch is merged, but the worktree moves to a detached HEAD with new work.
	if _, err := gitcli.RunGit(ctx, task.WorktreePath, "checkout", "-q", "--detach"); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(task.WorktreePath, "README.md"), []byte("round 2\n"), 0o644)
	if _, err := gitcli.CommitAll(ctx, task.WorktreePath, "docs: round 2"); err != nil {
		t.Fatal(err)
	}
	if err := mgr.CleanupMergedDraft(ctx, repo.Path, task.ID); err == nil {
		t.Fatalf("cleanup must check the worktree's real HEAD, not the merged branch")
	}
	if _, err := os.Stat(task.WorktreePath); err != nil {
		t.Fatalf("worktree must survive: %v", err)
	}
}

func TestDeleteBranchAtOnlyAtTheExpectedTip(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	root, _ := gitcli.RepoRoot(ctx, repo.Path)
	task, err := mgr.CreateTask(ctx, repo.Path, "分支")
	if err != nil {
		t.Fatal(err)
	}
	checked := gitcli.ResolveRefSHA(ctx, root, "refs/heads/"+task.Branch)
	_ = os.WriteFile(filepath.Join(task.WorktreePath, "after.md"), []byte("after\n"), 0o644)
	if _, err := gitcli.CommitAll(ctx, task.WorktreePath, "added after the check"); err != nil {
		t.Fatal(err)
	}
	if deleted, err := gitcli.DeleteBranchAt(ctx, root, task.Branch, checked); err != nil || deleted {
		t.Fatalf("a branch that moved after the check must be kept: %v %v", deleted, err)
	}
}

func TestOverviewDeleteRefusesWhenHeadMoved(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	task, err := mgr.CreateTask(ctx, repo.Path, "未合并删除")
	if err != nil {
		t.Fatal(err)
	}
	seen, _, _ := gitcli.WorktreeHead(ctx, task.WorktreePath)
	_ = os.WriteFile(filepath.Join(task.WorktreePath, "x.md"), []byte("x\n"), 0o644)
	if _, err := gitcli.CommitAll(ctx, task.WorktreePath, "commit after scan"); err != nil {
		t.Fatal(err)
	}
	if err := mgr.CleanupWorktree(ctx, repo.Path, task.WorktreePath, task.Branch, seen, false, true, false); err == nil {
		t.Fatalf("deleting with a stale HEAD must be refused")
	}
	if _, err := os.Stat(task.WorktreePath); err != nil {
		t.Fatalf("worktree must survive: %v", err)
	}
}

func TestAdoptAgentDraftRefusesContinuousChange(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	ext := newAgentWorktree(t, ctx, repo.Path, "agent/busy-writer")
	id := externalTaskID(t, ctx, mgr, repo.Path, ext)
	n := 0
	adoptHookBetweenSnapshots = func() {
		n++
		_ = os.WriteFile(filepath.Join(ext, "progress.md"), []byte(strings.Repeat("x", n)), 0o644)
	}
	defer func() { adoptHookBetweenSnapshots = nil }()
	if _, err := mgr.AdoptAgentDraft(ctx, repo.Path, id, ""); err == nil {
		t.Fatalf("an agent that keeps writing (without committing) must make the copy give up")
	}
	assertNoUserDrafts(t, ctx, mgr, repo.Path)
}

func TestAdoptAgentDraftRollsBackMidCopy(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	root, _ := gitcli.RepoRoot(ctx, repo.Path)
	ext := newAgentWorktree(t, ctx, repo.Path, "agent/rollback")
	_ = os.WriteFile(filepath.Join(ext, "notes.md"), []byte("n\n"), 0o644)
	id := externalTaskID(t, ctx, mgr, repo.Path, ext)
	adoptHookBeforePublish = func() error { return errors.New("simulated failure mid-copy") }
	defer func() { adoptHookBeforePublish = nil }()
	if _, err := mgr.AdoptAgentDraft(ctx, repo.Path, id, ""); err == nil {
		t.Fatalf("expected the simulated failure")
	}
	assertNoUserDrafts(t, ctx, mgr, repo.Path)
	if out, _ := gitcli.RunGit(ctx, root, "branch", "--list", "task/*"); strings.TrimSpace(out) != "" {
		t.Fatalf("the half-made branch must be removed, got %q", out)
	}
	entries, _ := os.ReadDir(mgr.worktreesRoot(hashRepoPath(root)))
	if len(entries) != 0 {
		t.Fatalf("the half-made worktree must be removed, %d left", len(entries))
	}
}

func TestAdoptAgentDraftRefusesDivergingStagedVersion(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	ext := newAgentWorktree(t, ctx, repo.Path, "agent/staged")
	_ = os.WriteFile(filepath.Join(ext, "README.md"), []byte("staged version\n"), 0o644)
	if _, err := gitcli.RunGit(ctx, ext, "add", "README.md"); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(ext, "README.md"), []byte("working version\n"), 0o644)
	if _, err := mgr.AdoptAgentDraft(ctx, repo.Path, externalTaskID(t, ctx, mgr, repo.Path, ext), ""); err == nil {
		t.Fatalf("a staged version that differs from the working file must not be dropped silently")
	}
	assertNoUserDrafts(t, ctx, mgr, repo.Path)
}

func assertNoUserDrafts(t *testing.T, ctx context.Context, mgr *Manager, repoPath string) {
	t.Helper()
	tasks, err := mgr.ListTasks(ctx, repoPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, tk := range tasks {
		if tk.Owner == "user" {
			t.Fatalf("no user draft may be published, found %+v", tk)
		}
	}
}

func TestDeleteBranchAtNeverMainOrCheckedOut(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	root, _ := gitcli.RepoRoot(ctx, repo.Path)
	mainTip := gitcli.ResolveRefSHA(ctx, root, "refs/heads/main")
	if deleted, _ := gitcli.DeleteBranchAt(ctx, root, "main", mainTip); deleted {
		t.Fatalf("the main branch must never be deleted")
	}
	task, err := mgr.CreateTask(ctx, repo.Path, "仍在使用")
	if err != nil {
		t.Fatal(err)
	}
	tip := gitcli.ResolveRefSHA(ctx, root, "refs/heads/"+task.Branch)
	if deleted, _ := gitcli.DeleteBranchAt(ctx, root, task.Branch, tip); deleted {
		t.Fatalf("a branch checked out in a worktree must not be deleted")
	}
	if gitcli.ResolveRefSHA(ctx, root, "refs/heads/"+task.Branch) != tip {
		t.Fatalf("branch was touched")
	}
}

func TestOverviewDeleteFailsClosedWithoutExpectedHead(t *testing.T) {
	ctx, mgr, repo := newDemo(t)
	task, err := mgr.CreateTask(ctx, repo.Path, "没有扫描提交")
	if err != nil {
		t.Fatal(err)
	}
	if err := mgr.CleanupWorktree(ctx, repo.Path, task.WorktreePath, task.Branch, "", false, true, true); err == nil {
		t.Fatalf("an unmerged delete without the scan-time HEAD must be refused")
	}
	if _, err := os.Stat(task.WorktreePath); err != nil {
		t.Fatalf("worktree must survive: %v", err)
	}
}
