package workspace

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMainBranchStatusCommitDiscardAndMoveToDraft(t *testing.T) {
	ctx := context.Background()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}

	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatalf("CreateDemoRepo failed: %v", err)
	}

	// 1. Clean initial status
	st, err := mgr.GetMainBranchStatus(ctx, repo.Path)
	if err != nil {
		t.Fatalf("GetMainBranchStatus failed: %v", err)
	}
	if st.Branch != "main" {
		t.Fatalf("expected branch main, got %q", st.Branch)
	}
	if st.Dirty || len(st.ChangedFiles) != 0 {
		t.Fatalf("expected clean main status, got dirty=%v files=%v", st.Dirty, st.ChangedFiles)
	}

	// 2. Direct edits on main: modify README.md + create a new file
	origReadme, err := mgr.ReadFile(repo.Path, "README.md")
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	if err := mgr.WriteFile(repo.Path, "README.md", origReadme+"\n\nDirect main edit\n"); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}
	if _, err := mgr.CreateFile(repo.Path, "notes/direct.md", "# Direct Note\n"); err != nil {
		t.Fatalf("CreateFile failed: %v", err)
	}

	st, err = mgr.GetMainBranchStatus(ctx, repo.Path)
	if err != nil {
		t.Fatalf("GetMainBranchStatus failed: %v", err)
	}
	if !st.Dirty || len(st.ChangedFiles) != 2 {
		t.Fatalf("expected 2 changed files on main, got dirty=%v files=%+v", st.Dirty, st.ChangedFiles)
	}

	// 3. CommitMain rejects empty message
	if _, err := mgr.CommitMain(ctx, repo.Path, "   ", false); err == nil {
		t.Fatalf("expected error when committing main with empty message")
	}

	// 4. CommitMain succeeds and cleans working tree
	commitRes, err := mgr.CommitMain(ctx, repo.Path, "docs: direct edit on main", false)
	if err != nil {
		t.Fatalf("CommitMain failed: %v", err)
	}
	if !commitRes.Committed {
		t.Fatalf("expected Committed=true")
	}
	if commitRes.Status.Dirty || len(commitRes.Status.ChangedFiles) != 0 {
		t.Fatalf("expected clean main after commit, got %+v", commitRes.Status)
	}

	// 5. Make another edit + untracked file, then DiscardMainChanges
	committedReadme, _ := mgr.ReadFile(repo.Path, "README.md")
	if err := mgr.WriteFile(repo.Path, "README.md", committedReadme+"\nTemp junk\n"); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}
	if _, err := mgr.CreateFile(repo.Path, "temp-untracked.md", "bye\n"); err != nil {
		t.Fatalf("CreateFile failed: %v", err)
	}

	afterDiscard, err := mgr.DiscardMainChanges(ctx, repo.Path)
	if err != nil {
		t.Fatalf("DiscardMainChanges failed: %v", err)
	}
	if afterDiscard.Dirty || len(afterDiscard.ChangedFiles) != 0 {
		t.Fatalf("expected clean main after discard, got %+v", afterDiscard)
	}
	gotReadme, _ := mgr.ReadFile(repo.Path, "README.md")
	if gotReadme != committedReadme {
		t.Fatalf("README.md not reverted to committed content")
	}
	if _, err := os.Stat(filepath.Join(repo.Path, "temp-untracked.md")); !os.IsNotExist(err) {
		t.Fatalf("untracked file should have been removed by DiscardMainChanges")
	}

	// 6. Make edits (modify + add + delete) and MoveMainChangesToDraft
	if err := mgr.WriteFile(repo.Path, "README.md", committedReadme+"\nMoved to draft\n"); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}
	if _, err := mgr.CreateFile(repo.Path, "draft-only.md", "# Draft Only\n"); err != nil {
		t.Fatalf("CreateFile failed: %v", err)
	}
	if err := os.Remove(filepath.Join(repo.Path, "notes", "direct.md")); err != nil {
		t.Fatalf("remove notes/direct.md failed: %v", err)
	}

	draft, err := mgr.MoveMainChangesToDraft(ctx, repo.Path, "主分支转草稿")
	if err != nil {
		t.Fatalf("MoveMainChangesToDraft failed: %v", err)
	}

	// Main must now be clean and restored
	st, err = mgr.GetMainBranchStatus(ctx, repo.Path)
	if err != nil {
		t.Fatalf("GetMainBranchStatus failed: %v", err)
	}
	if st.Dirty || len(st.ChangedFiles) != 0 {
		t.Fatalf("expected clean main after MoveMainChangesToDraft, got %+v", st)
	}
	if _, err := os.Stat(filepath.Join(repo.Path, "notes", "direct.md")); err != nil {
		t.Fatalf("expected notes/direct.md to be restored on main: %v", err)
	}

	// Draft worktree must contain all 3 changes
	draftReadme, err := mgr.ReadFile(draft.WorktreePath, "README.md")
	if err != nil || !strings.Contains(draftReadme, "Moved to draft") {
		t.Fatalf("draft README.md missing moved edit: err=%v", err)
	}
	draftOnly, err := mgr.ReadFile(draft.WorktreePath, "draft-only.md")
	if err != nil || !strings.Contains(draftOnly, "Draft Only") {
		t.Fatalf("draft-only.md missing in draft worktree: err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(draft.WorktreePath, "notes", "direct.md")); !os.IsNotExist(err) {
		t.Fatalf("expected notes/direct.md to be deleted in draft worktree")
	}
	if len(draft.ChangedFiles) < 3 {
		t.Fatalf("expected at least 3 changed files in draft, got %+v", draft.ChangedFiles)
	}
}
