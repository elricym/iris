package gitcli

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func evalPath(t *testing.T, p string) string {
	t.Helper()
	if resolved, err := filepath.EvalSymlinks(p); err == nil {
		return resolved
	}
	return p
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func setupGitRepo(t *testing.T) string {
	t.Helper()
	ctx := context.Background()
	dir := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	if err := InitRepo(ctx, dir); err != nil {
		t.Fatalf("InitRepo: %v", err)
	}
	writeFile(t, filepath.Join(dir, "README.md"), "# Hello\nline2\n")
	if err := EnsureInitialCommit(ctx, dir, "initial commit"); err != nil {
		t.Fatalf("EnsureInitialCommit: %v", err)
	}
	return evalPath(t, dir)
}

func TestAugmentedEnvAndLookBinary(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	nvmBin := filepath.Join(home, ".nvm", "versions", "node", "v22.0.0", "bin")
	if err := os.MkdirAll(nvmBin, 0o755); err != nil {
		t.Fatal(err)
	}

	env := AugmentedEnv()
	var pathVal string
	for _, kv := range env {
		if strings.HasPrefix(kv, "PATH=") {
			pathVal = strings.TrimPrefix(kv, "PATH=")
			break
		}
	}
	parts := strings.Split(pathVal, string(os.PathListSeparator))
	if !slices.Contains(parts, nvmBin) {
		t.Fatalf("expected nvm bin %q in augmented PATH: %s", nvmBin, pathVal)
	}
	if !slices.Contains(parts, filepath.Join(home, ".bun", "bin")) {
		t.Fatalf("expected .bun/bin in augmented PATH: %s", pathVal)
	}

	// LookBinary finds executable script and ignores non-executable file.
	binDir := t.TempDir()
	execPath := filepath.Join(binDir, "iris-test-tool")
	writeFile(t, execPath, "#!/bin/sh\necho ok\n")
	if err := os.Chmod(execPath, 0o755); err != nil {
		t.Fatal(err)
	}
	nonExecPath := filepath.Join(binDir, "iris-non-exec")
	writeFile(t, nonExecPath, "not executable\n")

	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	if got := LookBinary("iris-test-tool"); got != execPath {
		t.Fatalf("LookBinary(iris-test-tool) = %q, want %q", got, execPath)
	}
	if got := LookBinary("iris-non-exec"); got != "" {
		t.Fatalf("expected non-executable to be ignored, got %q", got)
	}
	if got := LookBinary("iris-definitely-missing-binary-xyz"); got != "" {
		t.Fatalf("expected missing binary to return empty, got %q", got)
	}

	out, err := RunCmd(context.Background(), "", "iris-test-tool")
	if err != nil || out != "ok" {
		t.Fatalf("RunCmd(iris-test-tool) = (%q, %v), want (\"ok\", nil)", out, err)
	}
	if _, err := RunCmd(context.Background(), "", "iris-definitely-missing-binary-xyz"); err == nil {
		t.Fatalf("expected RunCmd to fail for missing binary")
	}
}

func TestRepoInitIdentityAndDefaultBranch(t *testing.T) {
	ctx := context.Background()
	emptyGlobal := filepath.Join(t.TempDir(), "gitconfig")
	writeFile(t, emptyGlobal, "")
	t.Setenv("GIT_CONFIG_GLOBAL", emptyGlobal)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")

	dir := filepath.Join(t.TempDir(), "fresh")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := RepoRoot(ctx, dir); err == nil {
		t.Fatalf("expected RepoRoot to fail on non-git dir")
	}
	if err := InitRepo(ctx, dir); err != nil {
		t.Fatalf("InitRepo: %v", err)
	}
	if HasCommits(ctx, dir) {
		t.Fatalf("expected HasCommits=false before initial commit")
	}

	EnsureGitIdentity(ctx, dir)
	name, err := RunGit(ctx, dir, "config", "--get", "user.name")
	if err != nil || name != "Iris User" {
		t.Fatalf("expected fallback user.name 'Iris User', got %q (err=%v)", name, err)
	}
	email, err := RunGit(ctx, dir, "config", "--get", "user.email")
	if err != nil || email != "user@iris.local" {
		t.Fatalf("expected fallback user.email 'user@iris.local', got %q (err=%v)", email, err)
	}

	if err := EnsureInitialCommit(ctx, dir, "init"); err != nil {
		t.Fatalf("EnsureInitialCommit: %v", err)
	}
	if !HasCommits(ctx, dir) {
		t.Fatalf("expected HasCommits=true after initial commit")
	}
	// Idempotent when commits already exist.
	if err := EnsureInitialCommit(ctx, dir, "second"); err != nil {
		t.Fatalf("second EnsureInitialCommit failed: %v", err)
	}

	root, err := RepoRoot(ctx, dir)
	if err != nil || root != evalPath(t, dir) {
		t.Fatalf("RepoRoot = (%q, %v), want %q", root, err, evalPath(t, dir))
	}
	if got := DefaultBranch(ctx, dir); got != "main" {
		t.Fatalf("DefaultBranch = %q, want main", got)
	}
	if got := ResolveStartPoint(ctx, dir, "main"); got != "main" {
		t.Fatalf("ResolveStartPoint = %q, want main", got)
	}
	if got := RemoteURL(ctx, dir); got != "" {
		t.Fatalf("expected empty RemoteURL, got %q", got)
	}
}

func TestWorktreeLifecycleChangedFilesDiffAndCommit(t *testing.T) {
	ctx := context.Background()
	repo := setupGitRepo(t)

	// Commit an extra file so we can test modification + deletion + addition.
	writeFile(t, filepath.Join(repo, "keep.md"), "alpha\nbeta\n")
	writeFile(t, filepath.Join(repo, "remove-me.md"), "bye\n")
	if committed, err := CommitAll(ctx, repo, "seed files"); err != nil || !committed {
		t.Fatalf("CommitAll seed: committed=%v err=%v", committed, err)
	}
	if committed, err := CommitAll(ctx, repo, "noop"); err != nil || committed {
		t.Fatalf("expected clean CommitAll to return false, got committed=%v err=%v", committed, err)
	}

	wtPath := filepath.Join(t.TempDir(), "wt-draft")
	if err := CreateWorktree(ctx, repo, wtPath, "task/test-draft", "main"); err != nil {
		t.Fatalf("CreateWorktree: %v", err)
	}
	resolvedWT := evalPath(t, wtPath)

	wts, err := ListWorktrees(ctx, repo)
	if err != nil {
		t.Fatalf("ListWorktrees: %v", err)
	}
	if len(wts) != 2 {
		t.Fatalf("expected 2 worktrees, got %d: %+v", len(wts), wts)
	}
	var foundWT *RawWorktree
	for i := range wts {
		if wts[i].Path == resolvedWT {
			foundWT = &wts[i]
		}
	}
	if foundWT == nil || foundWT.Branch != "task/test-draft" || foundWT.Head == "" {
		t.Fatalf("unexpected worktree entry: %+v", foundWT)
	}

	// 1. Committed change + deleted file in worktree
	writeFile(t, filepath.Join(wtPath, "keep.md"), "alpha\ngamma\n")
	if err := os.Remove(filepath.Join(wtPath, "remove-me.md")); err != nil {
		t.Fatal(err)
	}
	if !IsDirty(ctx, wtPath) {
		t.Fatalf("expected IsDirty=true after edits")
	}
	if committed, err := CommitAll(ctx, wtPath, "update keep and delete remove-me"); err != nil || !committed {
		t.Fatalf("CommitAll worktree: committed=%v err=%v", committed, err)
	}
	if IsDirty(ctx, wtPath) {
		t.Fatalf("expected IsDirty=false after commit")
	}

	// 2. Add an untracked file and re-modify README.md (uncommitted)
	writeFile(t, filepath.Join(wtPath, "new-doc.md"), "# Untracked\nhello\n")
	writeFile(t, filepath.Join(wtPath, "README.md"), "# Hello\nline2\nline3\n")

	changed, err := WorktreeChangedFiles(ctx, wtPath, "main")
	if err != nil {
		t.Fatalf("WorktreeChangedFiles: %v", err)
	}
	byPath := make(map[string]ChangedFile, len(changed))
	for _, f := range changed {
		byPath[f.Path] = f
	}
	if byPath["keep.md"].Status != "modified" || !byPath["keep.md"].Committed {
		t.Fatalf("expected committed modified keep.md, got %+v", byPath["keep.md"])
	}
	if byPath["remove-me.md"].Status != "deleted" || !byPath["remove-me.md"].Committed {
		t.Fatalf("expected committed deleted remove-me.md, got %+v", byPath["remove-me.md"])
	}
	if byPath["new-doc.md"].Status != "added" || byPath["new-doc.md"].Committed {
		t.Fatalf("expected uncommitted added new-doc.md, got %+v", byPath["new-doc.md"])
	}
	if byPath["README.md"].Status != "modified" || byPath["README.md"].Committed {
		t.Fatalf("expected uncommitted modified README.md, got %+v", byPath["README.md"])
	}

	// 3. WorktreeDiff: tracked file diff and synthetic untracked file diff
	trackedDiff, err := WorktreeDiff(ctx, wtPath, "main", "keep.md")
	if err != nil || !strings.Contains(trackedDiff, "-beta") || !strings.Contains(trackedDiff, "+gamma") {
		t.Fatalf("unexpected tracked diff: err=%v diff=%q", err, trackedDiff)
	}
	untrackedDiff, err := WorktreeDiff(ctx, wtPath, "main", "new-doc.md")
	if err != nil || !strings.Contains(untrackedDiff, "--- /dev/null") || !strings.Contains(untrackedDiff, "+# Untracked") {
		t.Fatalf("unexpected untracked diff: err=%v diff=%q", err, untrackedDiff)
	}

	// 4. RemoveWorktree with force=true removes dirty worktree and deletes local branch
	if err := RemoveWorktree(ctx, repo, wtPath, "task/test-draft", true); err != nil {
		t.Fatalf("RemoveWorktree force: %v", err)
	}
	if _, err := os.Stat(wtPath); !os.IsNotExist(err) {
		t.Fatalf("expected worktree directory to be removed")
	}
	if _, err := RunGit(ctx, repo, "show-ref", "--verify", "--quiet", "refs/heads/task/test-draft"); err == nil {
		t.Fatalf("expected branch task/test-draft to be deleted")
	}

	// 5. RemoveWorktree gracefully prunes when directory was already deleted externally
	wtPath2 := filepath.Join(t.TempDir(), "wt-external-del")
	if err := CreateWorktree(ctx, repo, wtPath2, "task/ext-del", "main"); err != nil {
		t.Fatalf("CreateWorktree #2: %v", err)
	}
	if err := os.RemoveAll(wtPath2); err != nil {
		t.Fatal(err)
	}
	if err := RemoveWorktree(ctx, repo, wtPath2, "task/ext-del", false); err != nil {
		t.Fatalf("RemoveWorktree on pre-deleted dir failed: %v", err)
	}
}

func TestSyncReadOnlyViewAndPushBranch(t *testing.T) {
	ctx := context.Background()

	// 1. Local repo without origin
	localOnly := setupGitRepo(t)
	resLocal := SyncReadOnlyView(ctx, localOnly, "main")
	if resLocal.Fetched || resLocal.Updated || !strings.Contains(resLocal.Message, "未配置 origin") {
		t.Fatalf("unexpected local-only sync result: %+v", resLocal)
	}

	// 2. Create a bare remote and two clones to verify fast-forward sync & dirty protection
	bareRemote := filepath.Join(t.TempDir(), "origin.git")
	if _, err := RunGit(ctx, "", "init", "--bare", "-b", "main", bareRemote); err != nil {
		t.Fatalf("init bare remote: %v", err)
	}

	if _, err := RunGit(ctx, localOnly, "remote", "add", "origin", bareRemote); err != nil {
		t.Fatalf("remote add: %v", err)
	}
	if err := PushBranch(ctx, localOnly, "main"); err != nil {
		t.Fatalf("PushBranch main: %v", err)
	}
	if got := RemoteURL(ctx, localOnly); got != bareRemote {
		t.Fatalf("RemoteURL = %q, want %q", got, bareRemote)
	}

	// Clone a second working copy to push an upstream commit
	peer := filepath.Join(t.TempDir(), "peer")
	if _, err := RunGit(ctx, "", "clone", bareRemote, peer); err != nil {
		t.Fatalf("clone peer: %v", err)
	}
	writeFile(t, filepath.Join(peer, "upstream.md"), "# Upstream\n")
	if _, err := CommitAll(ctx, peer, "upstream commit"); err != nil {
		t.Fatalf("peer CommitAll: %v", err)
	}
	if err := PushBranch(ctx, peer, "main"); err != nil {
		t.Fatalf("peer PushBranch: %v", err)
	}

	// Clean main checkout fast-forwards
	resFF := SyncReadOnlyView(ctx, localOnly, "main")
	if !resFF.Fetched || !resFF.Updated || resFF.MainDirty {
		t.Fatalf("expected fast-forward update, got %+v", resFF)
	}
	if _, err := os.Stat(filepath.Join(localOnly, "upstream.md")); err != nil {
		t.Fatalf("expected upstream.md after sync: %v", err)
	}
	if got := ResolveStartPoint(ctx, localOnly, "main"); got != "origin/main" {
		t.Fatalf("ResolveStartPoint with origin = %q, want origin/main", got)
	}

	// Re-syncing when already up-to-date reports Updated=false
	resUpToDate := SyncReadOnlyView(ctx, localOnly, "main")
	if !resUpToDate.Fetched || resUpToDate.Updated {
		t.Fatalf("expected already up-to-date, got %+v", resUpToDate)
	}

	// Dirty main checkout fetches without overwriting working tree
	writeFile(t, filepath.Join(localOnly, "README.md"), "# Local dirty edit\n")
	resDirty := SyncReadOnlyView(ctx, localOnly, "main")
	if !resDirty.Fetched || resDirty.Updated || !resDirty.MainDirty {
		t.Fatalf("expected dirty sync protection, got %+v", resDirty)
	}
}

func TestPRStatusAndCreateOrGetPRWithMockGH(t *testing.T) {
	ctx := context.Background()
	binDir := t.TempDir()
	stateFile := filepath.Join(t.TempDir(), "pr-created")
	t.Setenv("IRIS_MOCK_PR_STATE", stateFile)

	ghScript := `#!/bin/sh
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  if [ -f "$IRIS_MOCK_PR_STATE" ]; then
    echo '{"number":42,"url":"https://github.com/example/repo/pull/42","title":"Docs update","state":"OPEN","mergeable":"MERGEABLE"}'
    exit 0
  fi
  echo "no pull requests found for branch" >&2
  exit 1
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  touch "$IRIS_MOCK_PR_STATE"
  echo "https://github.com/example/repo/pull/42"
  exit 0
fi
exit 1
`
	ghPath := filepath.Join(binDir, "gh")
	writeFile(t, ghPath, ghScript)
	if err := os.Chmod(ghPath, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	// Initially no PR exists
	if _, err := GetPRStatus(ctx, t.TempDir(), "task/docs"); err == nil {
		t.Fatalf("expected GetPRStatus to fail before PR creation")
	}

	// CreateOrGetPR creates then reads PR metadata
	pr, err := CreateOrGetPR(ctx, t.TempDir(), "main", "task/docs", "Docs update", "body")
	if err != nil {
		t.Fatalf("CreateOrGetPR failed: %v", err)
	}
	if pr.Number != 42 || pr.State != "OPEN" || pr.URL != "https://github.com/example/repo/pull/42" {
		t.Fatalf("unexpected PRInfo: %+v", pr)
	}

	// Subsequent CreateOrGetPR returns existing OPEN PR without recreating
	pr2, err := CreateOrGetPR(ctx, t.TempDir(), "main", "task/docs", "Docs update", "body")
	if err != nil || pr2.Number != 42 {
		t.Fatalf("second CreateOrGetPR failed: pr=%+v err=%v", pr2, err)
	}
}

func TestMainRepoRootAndBranchMergedInto(t *testing.T) {
	ctx := context.Background()
	repo := setupGitRepo(t)
	mustGit := func(dir string, args ...string) {
		t.Helper()
		if _, err := RunGit(ctx, dir, args...); err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
	}

	wt := filepath.Join(t.TempDir(), "wt")
	if err := CreateWorktree(ctx, repo, wt, "task/doc", "main"); err != nil {
		t.Fatalf("CreateWorktree: %v", err)
	}
	if got, err := MainRepoRoot(ctx, wt); err != nil || got != repo {
		t.Fatalf("MainRepoRoot(worktree) = %q, %v; want %q", got, err, repo)
	}
	if got, err := MainRepoRoot(ctx, repo); err != nil || got != repo {
		t.Fatalf("MainRepoRoot(repo) = %q, %v; want %q", got, err, repo)
	}

	// Non-ASCII file names must survive the path listing (git quotes them without -z).
	writeFile(t, filepath.Join(wt, "笔记", "周报.md"), "# 周报\n")
	writeFile(t, filepath.Join(wt, "README.md"), "# Hello\nline2\nfrom draft\n")
	if _, err := CommitAll(ctx, wt, "docs: draft"); err != nil {
		t.Fatalf("CommitAll: %v", err)
	}

	if merged, err := BranchMergedInto(ctx, repo, "task/doc", "main"); err != nil || merged {
		t.Fatalf("unmerged draft reported merged=%v err=%v", merged, err)
	}
	if _, err := BranchMergedInto(ctx, repo, "task/doc", "missing-branch"); err == nil {
		t.Fatalf("expected error for missing target branch")
	}

	// Unrelated work on main after the draft started must not hide a squash merge.
	writeFile(t, filepath.Join(repo, "other.md"), "other\n")
	mustGit(repo, "add", "-A")
	mustGit(repo, "commit", "-m", "unrelated")

	mustGit(repo, "merge", "--squash", "task/doc")
	mustGit(repo, "commit", "-m", "docs: squash draft")
	if merged, err := BranchMergedInto(ctx, repo, "task/doc", "main"); err != nil || !merged {
		t.Fatalf("squash-merged draft reported merged=%v err=%v", merged, err)
	}

	// A regular (fast-forward) merge is detected through ancestry.
	mustGit(repo, "branch", "ff-target", "task/doc")
	if merged, err := BranchMergedInto(ctx, repo, "task/doc", "ff-target"); err != nil || !merged {
		t.Fatalf("fast-forward merged draft reported merged=%v err=%v", merged, err)
	}
}

func TestWorktreeDiffTrackedUntrackedAndChinesePaths(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	if err := InitRepo(ctx, dir); err != nil {
		t.Fatal(err)
	}
	EnsureGitIdentity(ctx, dir)
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "项目规划"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "项目规划", "路线图.md"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := CommitAll(ctx, dir, "init"); err != nil {
		t.Fatal(err)
	}
	base, _ := RunGit(ctx, dir, "rev-parse", "HEAD")

	// A tracked, unchanged file: empty diff, never "all added".
	out, err := WorktreeDiff(ctx, dir, base, "README.md")
	if err != nil || out != "" {
		t.Fatalf("unchanged tracked file should have no diff, got %q (%v)", out, err)
	}

	// An untracked file: a real added-file diff with a hunk header.
	if err := os.WriteFile(filepath.Join(dir, "新文件.md"), []byte("一\n二\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err = WorktreeDiff(ctx, dir, base, "新文件.md")
	if err != nil || !strings.Contains(out, "+++ b/新文件.md") || !strings.Contains(out, "@@ -0,0 +1,2 @@") {
		t.Fatalf("untracked file diff wrong: %q (%v)", out, err)
	}

	// A modified file with a Chinese path: unquoted header and changed-file entry.
	if err := os.WriteFile(filepath.Join(dir, "项目规划", "路线图.md"), []byte("a\nb\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err = WorktreeDiff(ctx, dir, base, "项目规划/路线图.md")
	if err != nil || !strings.Contains(out, "b/项目规划/路线图.md") {
		t.Fatalf("Chinese path should stay unquoted in the diff header: %q (%v)", out, err)
	}
	changed, err := WorktreeChangedFiles(ctx, dir, base)
	if err != nil {
		t.Fatal(err)
	}
	paths := map[string]bool{}
	for _, f := range changed {
		paths[f.Path] = true
	}
	if !paths["项目规划/路线图.md"] || !paths["新文件.md"] {
		t.Fatalf("changed files should list unquoted Chinese paths, got %+v", changed)
	}
}

func TestWorktreeDiffUntrackedOddNames(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	if err := InitRepo(ctx, dir); err != nil {
		t.Fatal(err)
	}
	EnsureGitIdentity(ctx, dir)
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := CommitAll(ctx, dir, "init"); err != nil {
		t.Fatal(err)
	}
	base, _ := RunGit(ctx, dir, "rev-parse", "HEAD")
	cases := map[string]string{
		"trail .md":    "+++ b/trail .md\t",    // Git adds one TAB after names with spaces
		"new\nline.md": `+++ "b/new\nline.md"`, // control characters are always C-quoted
	}
	for name, header := range cases {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		out, err := WorktreeDiff(ctx, dir, base, name)
		if err != nil {
			t.Fatalf("%q: %v", name, err)
		}
		if !strings.Contains(out, header) || !strings.Contains(out, "+x") {
			t.Fatalf("%q: Git should write the header itself, got %q", name, out)
		}
	}
}
