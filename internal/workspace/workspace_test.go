package workspace

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"iris/internal/gitcli"
)

func TestWorktreeTaskLifecycleAndExternalDiscovery(t *testing.T) {
	ctx := context.Background()
	tmpData := t.TempDir()

	mgr, err := NewManager(tmpData)
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}

	// 1. Create sample repo
	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatalf("CreateDemoRepo failed: %v", err)
	}
	if repo.DefaultBranch != "main" {
		t.Fatalf("expected default branch main, got %s", repo.DefaultBranch)
	}

	// 2. Verify files and WikiLink resolution
	files, err := mgr.ListFiles(repo.Path)
	if err != nil || len(files) == 0 {
		t.Fatalf("ListFiles failed: %v, len=%d", err, len(files))
	}
	resolved, err := mgr.ResolveWikiLink(repo.Path, "产品路线图")
	if err != nil || resolved != "项目规划/产品路线图.md" {
		t.Fatalf("ResolveWikiLink failed: got %q, err=%v", resolved, err)
	}

	// 3. Create a user Task -> isolated worktree outside repo
	task, err := mgr.CreateTask(ctx, repo.Path, "更新路线图")
	if err != nil {
		t.Fatalf("CreateTask failed: %v", err)
	}
	if strings.HasPrefix(task.WorktreePath, repo.Path) {
		t.Fatalf("worktree must live outside repo root: wt=%s repo=%s", task.WorktreePath, repo.Path)
	}

	// 4. Write edit inside worktree; verify main repo stays untouched
	origMain, _ := mgr.ReadFile(repo.Path, "README.md")
	edited := origMain + "\n\n## 新增测试段落\n"
	if err := mgr.WriteFile(task.WorktreePath, "README.md", edited); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}
	stillOrig, _ := mgr.ReadFile(repo.Path, "README.md")
	if stillOrig != origMain {
		t.Fatalf("main repo was mutated while editing task worktree!")
	}

	// 5. Simulate an external Agent creating its own parallel worktree
	extDir := filepath.Join(t.TempDir(), "claude-agent-wt")
	if err := gitcli.CreateWorktree(ctx, repo.Path, extDir, "agent/parallel-edit", "main"); err != nil {
		t.Fatalf("external CreateWorktree failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(extDir, "agent-note.md"), []byte("# From Agent\n"), 0o644); err != nil {
		t.Fatalf("write external file failed: %v", err)
	}

	// 6. ListTasks should discover BOTH user Task and external Agent worktree
	tasks, err := mgr.ListTasks(ctx, repo.Path)
	if err != nil {
		t.Fatalf("ListTasks failed: %v", err)
	}
	if len(tasks) != 2 {
		t.Fatalf("expected 2 worktrees (1 user + 1 external), got %d", len(tasks))
	}
	if tasks[0].Owner != "user" || len(tasks[0].ChangedFiles) != 1 {
		t.Fatalf("unexpected user task: %+v", tasks[0])
	}
	if tasks[1].Owner != "external" || tasks[1].Branch != "agent/parallel-edit" {
		t.Fatalf("unexpected external worktree: %+v", tasks[1])
	}

	// 7. Submit user task -> commit + generate merge prompt
	sub, err := mgr.SubmitTask(ctx, repo.Path, task.ID, "更新首页说明", "补充测试段落")
	if err != nil {
		t.Fatalf("SubmitTask failed: %v", err)
	}
	if !sub.Committed {
		t.Fatalf("expected committed=true")
	}
	if !strings.Contains(sub.Prompt, task.Branch) || !strings.Contains(sub.Prompt, "merge --squash "+task.Branch) {
		t.Fatalf("prompt missing expected instructions: %s", sub.Prompt)
	}

	// 8. Discard user task -> cleans up worktree & branch, refuses to delete external worktree
	if err := mgr.DiscardTask(ctx, repo.Path, tasks[1].ID); err == nil {
		t.Fatalf("expected safety refusal when discarding external agent worktree")
	}
	if err := mgr.DiscardTask(ctx, repo.Path, task.ID); err != nil {
		t.Fatalf("DiscardTask failed: %v", err)
	}
	if _, err := os.Stat(task.WorktreePath); !os.IsNotExist(err) {
		t.Fatalf("expected worktree directory to be removed")
	}
}

func TestOpenPlainFolderThenInitGitAndCreateTask(t *testing.T) {
	ctx := context.Background()
	tmpData := t.TempDir()
	mgr, err := NewManager(tmpData)
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}

	// 1. Create a plain (non-git) folder with sample Markdown files
	plainDir := filepath.Join(t.TempDir(), "my-plain-notes")
	if err := os.MkdirAll(plainDir, 0o755); err != nil {
		t.Fatalf("MkdirAll failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(plainDir, "README.md"), []byte("# Plain Notes\n\nSee [[ideas]]\n"), 0o644); err != nil {
		t.Fatalf("WriteFile README failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(plainDir, "ideas.md"), []byte("# Ideas\n"), 0o644); err != nil {
		t.Fatalf("WriteFile ideas failed: %v", err)
	}

	// 2. OpenRepo should succeed without requiring .git
	info, err := mgr.OpenRepo(ctx, plainDir)
	if err != nil {
		t.Fatalf("OpenRepo on plain folder failed: %v", err)
	}
	if info.IsGitRepo {
		t.Fatalf("expected IsGitRepo=false for plain folder")
	}
	if info.Name != "my-plain-notes" {
		t.Fatalf("unexpected repo name: %q", info.Name)
	}

	// 3. Reading, file listing, wikilinks, ListTasks, and SyncRepo should all work cleanly
	files, err := mgr.ListFiles(info.Path)
	if err != nil || len(files) != 2 {
		t.Fatalf("ListFiles failed: err=%v, len=%d", err, len(files))
	}
	if resolved, err := mgr.ResolveWikiLink(info.Path, "ideas"); err != nil || resolved != "ideas.md" {
		t.Fatalf("ResolveWikiLink failed: %q, err=%v", resolved, err)
	}
	tasks, err := mgr.ListTasks(ctx, info.Path)
	if err != nil || len(tasks) != 0 {
		t.Fatalf("expected empty tasks on plain folder, got len=%d err=%v", len(tasks), err)
	}
	synced, err := mgr.SyncRepo(ctx, info.Path)
	if err != nil || synced.IsGitRepo {
		t.Fatalf("SyncRepo on plain folder failed: synced=%+v err=%v", synced, err)
	}

	// 4. CreateTask before InitRepo should fail with a helpful message
	if _, err := mgr.CreateTask(ctx, info.Path, "should fail"); err == nil {
		t.Fatalf("expected CreateTask to fail before git init")
	}

	// 5. InitRepo initializes git on branch main + baseline commit
	inited, err := mgr.InitRepo(ctx, info.Path)
	if err != nil {
		t.Fatalf("InitRepo failed: %v", err)
	}
	if !inited.IsGitRepo || inited.DefaultBranch != "main" {
		t.Fatalf("expected IsGitRepo=true and DefaultBranch=main, got %+v", inited)
	}

	// 6. Immediately creating a Task worktree and editing should succeed
	task, err := mgr.CreateTask(ctx, inited.Path, "首次编辑")
	if err != nil {
		t.Fatalf("CreateTask after InitRepo failed: %v", err)
	}
	if err := mgr.WriteFile(task.WorktreePath, "README.md", "# Plain Notes\n\nUpdated in task\n"); err != nil {
		t.Fatalf("WriteFile in task failed: %v", err)
	}
	orig, _ := mgr.ReadFile(inited.Path, "README.md")
	if strings.Contains(orig, "Updated in task") {
		t.Fatalf("main folder was mutated by task edit")
	}
	if err := mgr.DiscardTask(ctx, inited.Path, task.ID); err != nil {
		t.Fatalf("DiscardTask failed: %v", err)
	}
}

func TestInitRepoOnEmptyFolder(t *testing.T) {
	ctx := context.Background()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}

	emptyDir := filepath.Join(t.TempDir(), "empty-folder")
	if err := os.MkdirAll(emptyDir, 0o755); err != nil {
		t.Fatalf("MkdirAll failed: %v", err)
	}

	inited, err := mgr.InitRepo(ctx, emptyDir)
	if err != nil {
		t.Fatalf("InitRepo on empty folder failed: %v", err)
	}
	if !inited.IsGitRepo || inited.DefaultBranch != "main" {
		t.Fatalf("unexpected RepoInfo: %+v", inited)
	}

	task, err := mgr.CreateTask(ctx, inited.Path, "空白库首篇")
	if err != nil {
		t.Fatalf("CreateTask on empty initialized repo failed: %v", err)
	}
	if err := mgr.DiscardTask(ctx, inited.Path, task.ID); err != nil {
		t.Fatalf("DiscardTask failed: %v", err)
	}
}

func TestRecentReposPersistenceAcrossRestart(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()

	repoA := filepath.Join(t.TempDir(), "vault-a")
	repoB := filepath.Join(t.TempDir(), "vault-b")
	if err := os.MkdirAll(repoA, 0o755); err != nil {
		t.Fatalf("mkdir repoA: %v", err)
	}
	if err := os.MkdirAll(repoB, 0o755); err != nil {
		t.Fatalf("mkdir repoB: %v", err)
	}

	mgr1, err := NewManager(dataDir)
	if err != nil {
		t.Fatalf("NewManager #1 failed: %v", err)
	}
	infoA, err := mgr1.OpenRepo(ctx, repoA)
	if err != nil {
		t.Fatalf("OpenRepo A failed: %v", err)
	}
	infoB, err := mgr1.OpenRepo(ctx, repoB)
	if err != nil {
		t.Fatalf("OpenRepo B failed: %v", err)
	}

	// Simulate app restart with a fresh Manager reading ~/.iris/state.json
	mgr2, err := NewManager(dataDir)
	if err != nil {
		t.Fatalf("NewManager #2 failed: %v", err)
	}
	recents := mgr2.GetRecentRepos()
	if len(recents) != 2 {
		t.Fatalf("expected 2 recent repos after restart, got %d", len(recents))
	}
	if recents[0].Path != infoB.Path {
		t.Fatalf("expected most recent repo %q, got %q", infoB.Path, recents[0].Path)
	}
	if recents[1].Path != infoA.Path {
		t.Fatalf("expected second recent repo %q, got %q", infoA.Path, recents[1].Path)
	}

	// Remove repoB from disk -> GetRecentRepos should automatically fall back to existing repoA
	if err := os.RemoveAll(repoB); err != nil {
		t.Fatalf("remove repoB: %v", err)
	}
	afterDelete := mgr2.GetRecentRepos()
	if len(afterDelete) != 1 || afterDelete[0].Path != infoA.Path {
		t.Fatalf("expected only existing repoA %q, got %+v", infoA.Path, afterDelete)
	}
}

func TestResolveLocalLink(t *testing.T) {
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}

	root := t.TempDir()
	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	mustWrite("README.md", "# Root\n")
	mustWrite("docs/guide.md", "# Guide\n")
	mustWrite("docs/sub/README.md", "# Sub\n")
	mustWrite("src/main.go", "package main\n")
	mustWrite(".github/workflows/ci.yml", "name: CI\n")
	if err := os.MkdirAll(filepath.Join(root, "assets"), 0o755); err != nil {
		t.Fatalf("mkdir assets: %v", err)
	}

	// 1. Relative sibling & parent links with anchor and line fragments
	res, err := mgr.ResolveLocalLink(root, root, "docs/guide.md", "../README.md#overview")
	if err != nil || res.Path != "README.md" || res.Fragment != "overview" || res.Line != 0 || res.IsDir {
		t.Fatalf("parent relative link failed: got %+v, err=%v", res, err)
	}

	// 2. Repo-root path and line number fragment
	res, err = mgr.ResolveLocalLink(root, root, "docs/guide.md", "/src/main.go#L12-L20")
	if err != nil || res.Path != "src/main.go" || res.Line != 12 {
		t.Fatalf("repo-root line link failed: got %+v, err=%v", res, err)
	}

	// 3. file:// URL pointing inside the repo
	fileURL := "file://" + filepath.ToSlash(filepath.Join(root, "src", "main.go")) + "#L42"
	res, err = mgr.ResolveLocalLink(root, root, "README.md", fileURL)
	if err != nil || res.Path != "src/main.go" || res.Line != 42 {
		t.Fatalf("file:// link failed: got %+v, err=%v", res, err)
	}

	// 4. Dotfile inside repo (not listed in sidebar tree)
	res, err = mgr.ResolveLocalLink(root, root, "README.md", ".github/workflows/ci.yml")
	if err != nil || res.Path != ".github/workflows/ci.yml" {
		t.Fatalf("dotfile link failed: got %+v, err=%v", res, err)
	}

	// 5. Directory with README.md opens its README; empty directory returns IsDir=true
	res, err = mgr.ResolveLocalLink(root, root, "docs/guide.md", "./sub/")
	if err != nil || res.Path != "docs/sub/README.md" || res.IsDir {
		t.Fatalf("dir with README failed: got %+v, err=%v", res, err)
	}
	res, err = mgr.ResolveLocalLink(root, root, "README.md", "./assets")
	if err != nil || res.Path != "assets" || !res.IsDir {
		t.Fatalf("empty dir link failed: got %+v, err=%v", res, err)
	}

	// 6. file:// URL outside repo must be rejected
	if _, err := mgr.ResolveLocalLink(root, root, "README.md", "file:///etc/hosts"); err == nil {
		t.Fatalf("expected out-of-repo file:// link to fail")
	}
}

func TestCreateFile(t *testing.T) {
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}
	root := t.TempDir()

	// 1. Extensionless path defaults to .md with H1 heading template
	created, err := mgr.CreateFile(root, "团队笔记/周报", "")
	if err != nil {
		t.Fatalf("CreateFile markdown failed: %v", err)
	}
	if created != "团队笔记/周报.md" {
		t.Fatalf("expected 团队笔记/周报.md, got %q", created)
	}
	body, err := mgr.ReadFile(root, created)
	if err != nil || body != "# 周报\n\n" {
		t.Fatalf("unexpected markdown content: %q, err=%v", body, err)
	}

	// 2. Non-markdown file keeps empty initial content (no markdown heading injection)
	codePath, err := mgr.CreateFile(root, "scripts/helper.ts", "")
	if err != nil {
		t.Fatalf("CreateFile ts failed: %v", err)
	}
	if codePath != "scripts/helper.ts" {
		t.Fatalf("expected scripts/helper.ts, got %q", codePath)
	}
	codeBody, err := mgr.ReadFile(root, codePath)
	if err != nil || codeBody != "" {
		t.Fatalf("expected empty content for .ts file, got %q, err=%v", codeBody, err)
	}

	// 3. Duplicate file must fail
	if _, err := mgr.CreateFile(root, "团队笔记/周报.md", ""); err == nil {
		t.Fatalf("expected duplicate file creation to fail")
	}

	// 4. Trailing slash / directory-only path must fail
	if _, err := mgr.CreateFile(root, "团队笔记/", ""); err == nil {
		t.Fatalf("expected trailing-slash path to fail")
	}

	// 5. Existing directory name conflict must fail cleanly
	if err := os.MkdirAll(filepath.Join(root, "notes.d"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if _, err := mgr.CreateFile(root, "notes.d", ""); err == nil {
		t.Fatalf("expected conflict with existing directory to fail")
	}

	// 6. Path traversal and absolute paths must be rejected
	for _, bad := range []string{"", "   ", "../escape.md", "/etc/passwd", "."} {
		if _, err := mgr.CreateFile(root, bad, ""); err == nil {
			t.Fatalf("expected CreateFile(%q) to fail", bad)
		}
	}

	// 7. CreateDir creates nested folders and rejects duplicates / file collisions / traversal
	dirPath, err := mgr.CreateDir(root, "项目规划/Q4/")
	if err != nil {
		t.Fatalf("CreateDir failed: %v", err)
	}
	if dirPath != "项目规划/Q4" {
		t.Fatalf("expected 项目规划/Q4, got %q", dirPath)
	}
	if _, err := mgr.CreateDir(root, "项目规划/Q4"); err == nil {
		t.Fatalf("expected duplicate CreateDir to fail")
	}
	if _, err := mgr.CreateDir(root, "scripts/helper.ts"); err == nil {
		t.Fatalf("expected CreateDir colliding with existing file to fail")
	}
	for _, bad := range []string{"", "   ", "../outside", "/tmp/bad", "."} {
		if _, err := mgr.CreateDir(root, bad); err == nil {
			t.Fatalf("expected CreateDir(%q) to fail", bad)
		}
	}
}

func TestClassifyStatFileAndListFilesFiltering(t *testing.T) {
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	root := t.TempDir()

	// Verify ClassifyFile across representative kinds
	cases := []struct {
		name     string
		wantKind string
	}{
		{"README.md", "markdown"},
		{"index.html", "html"},
		{"manual.pdf", "pdf"},
		{"diagram.svg", "image"},
		{"demo.mp4", "media"},
		{"metrics.csv", "table"},
		{"main.go", "code"},
		{"Dockerfile", "code"},
		{"Makefile", "code"},
		{".gitignore", "code"},
		{"archive.bin", "binary"},
	}
	for _, tc := range cases {
		kind, _ := ClassifyFile(tc.name)
		if kind != tc.wantKind {
			t.Fatalf("ClassifyFile(%q) = %q, want %q", tc.name, kind, tc.wantKind)
		}
	}

	// Create files for StatFile & ListFiles
	mustWriteBytes := func(rel string, data []byte) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustWriteBytes("NOTES", []byte("plain UTF-8 text without extension\n"))
	mustWriteBytes("blob.dat", []byte{0x89, 0x50, 0x4e, 0x00, 0x01, 0x02})
	mustWriteBytes("b-dir/inside.md", []byte("# Inside\n"))
	mustWriteBytes("a-dir/first.ts", []byte("export const x = 1;\n"))
	mustWriteBytes(".hidden.md", []byte("hidden"))
	mustWriteBytes("node_modules/pkg/index.js", []byte("ignored"))
	mustWriteBytes("dist/bundle.js", []byte("ignored"))

	// Extensionless UTF-8 text file is sniffed as viewable code
	stText, err := mgr.StatFile(root, "NOTES")
	if err != nil {
		t.Fatalf("StatFile NOTES: %v", err)
	}
	if stText.Kind != "code" || stText.IsBinary {
		t.Fatalf("expected extensionless UTF-8 file to sniff as code, got %+v", stText)
	}

	// File containing NUL bytes stays binary
	stBin, err := mgr.StatFile(root, "blob.dat")
	if err != nil {
		t.Fatalf("StatFile blob.dat: %v", err)
	}
	if stBin.Kind != "binary" || !stBin.IsBinary {
		t.Fatalf("expected NUL-byte file to stay binary, got %+v", stBin)
	}

	// ResolveFullPath blocks traversal
	if _, err := mgr.ResolveFullPath(root, "../../etc/passwd"); err == nil {
		t.Fatalf("expected ResolveFullPath to reject path traversal")
	}

	// ListFiles skips dotfiles/ignoredDirs and sorts directories before files
	nodes, err := mgr.ListFiles(root)
	if err != nil {
		t.Fatalf("ListFiles: %v", err)
	}
	var names []string
	for _, n := range nodes {
		names = append(names, n.Name)
	}
	wantNames := []string{"a-dir", "b-dir", "blob.dat", "NOTES"}
	if len(names) != len(wantNames) {
		t.Fatalf("ListFiles names = %v, want %v", names, wantNames)
	}
	for i := range wantNames {
		if names[i] != wantNames[i] {
			t.Fatalf("ListFiles[%d] = %q, want %q (all=%v)", i, names[i], wantNames[i], names)
		}
	}
}

func TestVerifyTaskMergedLocalSquash(t *testing.T) {
	ctx := context.Background()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}
	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatalf("CreateDemoRepo failed: %v", err)
	}
	root, err := gitcli.RepoRoot(ctx, repo.Path)
	if err != nil {
		t.Fatalf("RepoRoot: %v", err)
	}
	task, err := mgr.CreateTask(ctx, repo.Path, "合并核对")
	if err != nil {
		t.Fatalf("CreateTask failed: %v", err)
	}

	if _, err := mgr.VerifyTaskMerged(ctx, root, "task-missing"); err == nil {
		t.Fatalf("expected error for unknown task")
	}

	// Nothing committed yet: there is nothing to merge, and it must not count as merged.
	check, err := mgr.VerifyTaskMerged(ctx, root, task.ID)
	if err != nil || check.Merged || !strings.Contains(check.Message, "没有可合并的内容") {
		t.Fatalf("empty draft: got %+v, err=%v", check, err)
	}

	orig, _ := mgr.ReadFile(task.WorktreePath, "README.md")
	if err := mgr.WriteFile(task.WorktreePath, "README.md", orig+"\n## 草稿新增\n"); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}
	if _, err := mgr.SubmitTask(ctx, repo.Path, task.ID, "", ""); err != nil {
		t.Fatalf("SubmitTask failed: %v", err)
	}

	// The agent exited without merging (e.g. its git commands were denied).
	check, err = mgr.VerifyTaskMerged(ctx, root, task.ID)
	if err != nil || check.Merged || !strings.Contains(check.Message, "还没有合并到 main") {
		t.Fatalf("unmerged draft: got %+v, err=%v", check, err)
	}

	if _, err := gitcli.RunGit(ctx, root, "merge", "--squash", task.Branch); err != nil {
		t.Fatalf("merge --squash: %v", err)
	}
	if _, err := gitcli.RunGit(ctx, root, "commit", "-m", "docs: 合并核对"); err != nil {
		t.Fatalf("commit: %v", err)
	}
	check, err = mgr.VerifyTaskMerged(ctx, root, task.ID)
	if err != nil || !check.Merged {
		t.Fatalf("squash-merged draft: got %+v, err=%v", check, err)
	}
	tasks, err := mgr.ListTasks(ctx, repo.Path)
	if err != nil {
		t.Fatalf("ListTasks: %v", err)
	}
	for _, tk := range tasks {
		if tk.ID == task.ID && tk.Status != "merged" {
			t.Fatalf("expected task status merged after verification, got %q", tk.Status)
		}
	}
}

func TestAdoptAgentDraftCopiesCommitsAndUncommittedChanges(t *testing.T) {
	ctx := context.Background()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatalf("NewManager failed: %v", err)
	}
	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatalf("CreateDemoRepo failed: %v", err)
	}
	mainHead := gitcli.ResolveRefSHA(ctx, repo.Path, "main")

	// An external agent works in its own worktree: one commit plus uncommitted edits.
	extDir := filepath.Join(t.TempDir(), "agent-wt")
	if err := gitcli.CreateWorktree(ctx, repo.Path, extDir, "agent/weekly-summary", "main"); err != nil {
		t.Fatalf("external CreateWorktree failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(extDir, "summary.md"), []byte("# 周报\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := gitcli.CommitAll(ctx, extDir, "docs: 本周周报草稿"); err != nil {
		t.Fatalf("agent commit failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(extDir, "README.md"), []byte("# 改过的首页\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(extDir, "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extDir, "notes", "new.md"), []byte("untracked\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(extDir, "summary.md")); err != nil {
		t.Fatal(err)
	}
	extReadmeBefore, _ := os.ReadFile(filepath.Join(extDir, "README.md"))

	tasks, err := mgr.ListTasks(ctx, repo.Path)
	if err != nil {
		t.Fatal(err)
	}
	var ext TaskInfo
	for _, tk := range tasks {
		if tk.Owner == "external" {
			ext = tk
		}
	}
	if ext.ID == "" {
		t.Fatalf("external worktree not discovered: %+v", tasks)
	}
	if ext.Title != "本周周报草稿" {
		t.Fatalf("agent draft title should come from its first commit, got %q", ext.Title)
	}

	adopted, err := mgr.AdoptAgentDraft(ctx, repo.Path, ext.ID, "")
	if err != nil {
		t.Fatalf("AdoptAgentDraft failed: %v", err)
	}
	if adopted.Owner != "user" || !strings.HasPrefix(adopted.Branch, "task/") {
		t.Fatalf("adopted draft should be a user task: %+v", adopted)
	}
	if !strings.HasPrefix(adopted.Title, "继续 ") {
		t.Fatalf("default title should continue the agent draft, got %q", adopted.Title)
	}
	// The agent's commit came along, its later deletion is mirrored as uncommitted.
	if out, _ := gitcli.RunGit(ctx, adopted.WorktreePath, "log", "--format=%s", "-1"); out != "docs: 本周周报草稿" {
		t.Fatalf("adopted branch should start at the agent tip, got %q", out)
	}
	if _, err := os.Stat(filepath.Join(adopted.WorktreePath, "summary.md")); !os.IsNotExist(err) {
		t.Fatalf("uncommitted deletion should be mirrored, stat err=%v", err)
	}
	got, _ := os.ReadFile(filepath.Join(adopted.WorktreePath, "README.md"))
	if string(got) != "# 改过的首页\n" {
		t.Fatalf("uncommitted edit not copied: %q", got)
	}
	if _, err := os.Stat(filepath.Join(adopted.WorktreePath, "notes", "new.md")); err != nil {
		t.Fatalf("untracked file not copied: %v", err)
	}
	// BaseHead stays on main so merge verification compares against the main version.
	mgr.mu.RLock()
	meta := mgr.state.Tasks[adopted.ID]
	mgr.mu.RUnlock()
	if meta.BaseHead != mainHead {
		t.Fatalf("BaseHead should be main (%s), got %s", mainHead, meta.BaseHead)
	}
	// The agent's own worktree is untouched.
	extReadmeAfter, _ := os.ReadFile(filepath.Join(extDir, "README.md"))
	if string(extReadmeAfter) != string(extReadmeBefore) {
		t.Fatalf("agent worktree must not change")
	}
	if _, err := mgr.AdoptAgentDraft(ctx, repo.Path, adopted.ID, ""); err == nil {
		t.Fatalf("adopting a user draft should fail")
	}
}

func TestAgentDraftTitle(t *testing.T) {
	cases := []struct{ subject, branch, path, want string }{
		{"docs: 整理本周周报", "agent/weekly-summary", "/x/wt", "整理本周周报"},
		{"feat(diagram)!: 架构图 v2", "claude/architecture-diagram-v2", "/x/wt", "架构图 v2"},
		{"补充 FAQ", "agent/faq", "/x/wt", "补充 FAQ"},
		{"", "agent/weekly-summary", "/x/wt", "agent/weekly-summary"},
		{"docs: ", "", "/x/agent-wt", "agent-wt"},
	}
	for _, c := range cases {
		if got := agentDraftTitle(c.subject, c.branch, c.path); got != c.want {
			t.Errorf("agentDraftTitle(%q, %q) = %q, want %q", c.subject, c.branch, got, c.want)
		}
	}
}

// newAgentWorktree creates an external agent worktree on its own branch.
func newAgentWorktree(t *testing.T, ctx context.Context, repoPath, branch string) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "agent-wt")
	if err := gitcli.CreateWorktree(ctx, repoPath, dir, branch, "main"); err != nil {
		t.Fatalf("external CreateWorktree failed: %v", err)
	}
	return dir
}

func externalTaskID(t *testing.T, ctx context.Context, mgr *Manager, repoPath, wtDir string) string {
	t.Helper()
	tasks, err := mgr.ListTasks(ctx, repoPath)
	if err != nil {
		t.Fatal(err)
	}
	real, _ := filepath.EvalSymlinks(wtDir)
	for _, tk := range tasks {
		if tk.Owner == "external" && (tk.WorktreePath == wtDir || tk.WorktreePath == real) {
			return tk.ID
		}
	}
	t.Fatalf("external worktree %s not discovered: %+v", wtDir, tasks)
	return ""
}

func TestAdoptAgentDraftKeepsSymlinksAndModes(t *testing.T) {
	ctx := context.Background()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// A shared document outside every worktree, and a tracked link to it plus a script.
	shared := filepath.Join(t.TempDir(), "shared.md")
	if err := os.WriteFile(shared, []byte("shared original\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(shared, filepath.Join(repo.Path, "shared-link.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo.Path, "build.sh"), []byte("#!/bin/sh\necho hi\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := gitcli.CommitAll(ctx, repo.Path, "chore: link and script"); err != nil {
		t.Fatal(err)
	}

	ext := newAgentWorktree(t, ctx, repo.Path, "agent/links")
	// The agent replaces the tracked link with a regular file …
	if err := os.Remove(filepath.Join(ext, "shared-link.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ext, "shared-link.md"), []byte("agent rewrite\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// … adds a new link, and makes the script executable.
	if err := os.Symlink("README.md", filepath.Join(ext, "readme-link.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(ext, "build.sh"), 0o755); err != nil {
		t.Fatal(err)
	}

	adopted, err := mgr.AdoptAgentDraft(ctx, repo.Path, externalTaskID(t, ctx, mgr, repo.Path, ext), "")
	if err != nil {
		t.Fatalf("AdoptAgentDraft: %v", err)
	}
	if got, _ := os.ReadFile(shared); string(got) != "shared original\n" {
		t.Fatalf("copy followed the tracked link and overwrote the shared doc: %q", got)
	}
	info, err := os.Lstat(filepath.Join(adopted.WorktreePath, "shared-link.md"))
	if err != nil || info.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("shared-link.md should now be a regular file: %v %v", info, err)
	}
	if got, _ := os.ReadFile(filepath.Join(adopted.WorktreePath, "shared-link.md")); string(got) != "agent rewrite\n" {
		t.Fatalf("regular file content not copied: %q", got)
	}
	linkInfo, err := os.Lstat(filepath.Join(adopted.WorktreePath, "readme-link.md"))
	if err != nil || linkInfo.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("new symlink should stay a symlink, got %v %v", linkInfo, err)
	}
	if target, _ := os.Readlink(filepath.Join(adopted.WorktreePath, "readme-link.md")); target != "README.md" {
		t.Fatalf("symlink target changed: %q", target)
	}
	scriptInfo, err := os.Stat(filepath.Join(adopted.WorktreePath, "build.sh"))
	if err != nil || scriptInfo.Mode().Perm()&0o111 == 0 {
		t.Fatalf("exec bit not copied: %v %v", scriptInfo, err)
	}
}

func TestAdoptAgentDraftCopiesSymlinkedFoldersAsLinks(t *testing.T) {
	ctx := context.Background()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "x.md"), []byte("outside\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	ext := newAgentWorktree(t, ctx, repo.Path, "agent/escape")
	// The agent adds a symlinked folder pointing outside every worktree.
	if err := os.Symlink(outside, filepath.Join(ext, "linked")); err != nil {
		t.Fatal(err)
	}
	adopted, err := mgr.AdoptAgentDraft(ctx, repo.Path, externalTaskID(t, ctx, mgr, repo.Path, ext), "")
	if err != nil {
		t.Fatalf("AdoptAgentDraft: %v", err)
	}
	info, err := os.Lstat(filepath.Join(adopted.WorktreePath, "linked"))
	if err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("a symlinked folder must be copied as a link, got %v %v", info, err)
	}
	entries, _ := os.ReadDir(outside)
	if len(entries) != 1 {
		t.Fatalf("nothing may be written through the link, outside now has %d entries", len(entries))
	}
}

func TestAdoptAgentDraftPinsSnapshotWhenAgentCommits(t *testing.T) {
	ctx := context.Background()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatal(err)
	}
	ext := newAgentWorktree(t, ctx, repo.Path, "agent/busy")
	if err := os.WriteFile(filepath.Join(ext, "notes.md"), []byte("draft\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	id := externalTaskID(t, ctx, mgr, repo.Path, ext)

	// The agent commits its work right after Iris read the status.
	fired := false
	adoptHookBetweenSnapshots = func() {
		if fired {
			return
		}
		fired = true
		if _, err := gitcli.CommitAll(ctx, ext, "docs: agent commits mid-copy"); err != nil {
			t.Errorf("agent commit: %v", err)
		}
	}
	defer func() { adoptHookBetweenSnapshots = nil }()

	adopted, err := mgr.AdoptAgentDraft(ctx, repo.Path, id, "")
	if err != nil {
		t.Fatalf("AdoptAgentDraft: %v", err)
	}
	if !fired {
		t.Fatalf("hook did not run")
	}
	if out, _ := gitcli.RunGit(ctx, adopted.WorktreePath, "log", "--format=%s", "-1"); out != "docs: agent commits mid-copy" {
		t.Fatalf("the commit made during the copy must be included, got %q", out)
	}
	if got, err := os.ReadFile(filepath.Join(adopted.WorktreePath, "notes.md")); err != nil || string(got) != "draft\n" {
		t.Fatalf("notes.md missing after adopt: %q %v", got, err)
	}
}

func TestCleanupMergedDraftRefusesChangesAfterMerge(t *testing.T) {
	ctx := context.Background()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatal(err)
	}
	root, _ := gitcli.RepoRoot(ctx, repo.Path)
	task, err := mgr.CreateTask(ctx, repo.Path, "清理核对")
	if err != nil {
		t.Fatal(err)
	}
	orig, _ := mgr.ReadFile(task.WorktreePath, "README.md")
	if err := mgr.WriteFile(task.WorktreePath, "README.md", orig+"\n## 第一轮\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SubmitTask(ctx, repo.Path, task.ID, "", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := gitcli.RunGit(ctx, root, "merge", "--squash", task.Branch); err != nil {
		t.Fatal(err)
	}
	if _, err := gitcli.RunGit(ctx, root, "commit", "-m", "docs: 第一轮"); err != nil {
		t.Fatal(err)
	}
	if check, err := mgr.VerifyTaskMerged(ctx, root, task.ID); err != nil || !check.Merged {
		t.Fatalf("expected merged: %+v %v", check, err)
	}

	// New edits after the merge: an uncommitted change …
	if err := mgr.WriteFile(task.WorktreePath, "README.md", orig+"\n## 第一轮\n\n## 合并后又改\n"); err != nil {
		t.Fatal(err)
	}
	check, err := mgr.CheckDraftCleanup(ctx, repo.Path, task.ID)
	if err != nil || check.Safe || check.UncommittedCount != 1 {
		t.Fatalf("dirty merged draft must not be safe to clean: %+v %v", check, err)
	}
	if err := mgr.CleanupMergedDraft(ctx, repo.Path, task.ID); err == nil {
		t.Fatalf("cleanup must refuse a draft with changes after the merge")
	}
	if _, err := os.Stat(task.WorktreePath); err != nil {
		t.Fatalf("worktree must survive a refused cleanup: %v", err)
	}
	// … and once committed, an unmerged commit.
	if _, err := gitcli.CommitAll(ctx, task.WorktreePath, "docs: 合并后又改"); err != nil {
		t.Fatal(err)
	}
	check, err = mgr.CheckDraftCleanup(ctx, repo.Path, task.ID)
	if err != nil || check.Safe || check.Merged {
		t.Fatalf("a commit after the merge must not count as merged: %+v %v", check, err)
	}

	// Merge the second round too: now it is safe and cleanup removes the draft.
	// (Squash-merging the whole branch again would conflict with round one, so land its
	// file directly, like a person resolving it by hand.)
	if _, err := gitcli.RunGit(ctx, root, "checkout", task.Branch, "--", "README.md"); err != nil {
		t.Fatal(err)
	}
	if _, err := gitcli.RunGit(ctx, root, "commit", "-m", "docs: 第二轮"); err != nil {
		t.Fatal(err)
	}
	if err := mgr.CleanupMergedDraft(ctx, repo.Path, task.ID); err != nil {
		t.Fatalf("clean merged draft should be removable: %v", err)
	}
	if _, err := os.Stat(task.WorktreePath); !os.IsNotExist(err) {
		t.Fatalf("worktree should be gone, stat err=%v", err)
	}
}

func TestSyncRepoReportsFetchFailure(t *testing.T) {
	ctx := context.Background()
	mgr, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo, err := mgr.CreateDemoRepo(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gitcli.RunGit(ctx, repo.Path, "remote", "add", "origin", filepath.Join(t.TempDir(), "missing.git")); err != nil {
		t.Fatal(err)
	}
	info, err := mgr.SyncRepo(ctx, repo.Path)
	if err != nil {
		t.Fatalf("SyncRepo itself should not fail: %v", err)
	}
	if !info.LastSync.Failed || info.LastSync.Error == "" || info.LastSync.Fetched {
		t.Fatalf("a failed fetch must be reported as failed: %+v", info.LastSync)
	}
}
