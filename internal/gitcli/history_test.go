package gitcli

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func commitFile(t *testing.T, dir, path, content, message string) string {
	t.Helper()
	ctx := context.Background()
	writeFile(t, filepath.Join(dir, path), content)
	if _, err := CommitAll(ctx, dir, message); err != nil {
		t.Fatalf("commit %q: %v", message, err)
	}
	return ResolveRefSHA(ctx, dir, "HEAD")
}

func mustGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	if _, err := RunGit(context.Background(), dir, args...); err != nil {
		t.Fatal(err)
	}
}

func subjects(commits []Commit) []string {
	var out []string
	for _, c := range commits {
		out = append(out, c.Subject)
	}
	return out
}

func TestRepoHistoryMarksUnsharedCommitsAndPages(t *testing.T) {
	ctx := context.Background()
	dir := setupGitRepo(t)
	commitFile(t, dir, "a.md", "a\n", "second\n\nWhy it changed.\nMore.")
	mustGit(t, dir, "tag", "v1")
	mustGit(t, dir, "checkout", "-q", "-b", "draft")
	commitFile(t, dir, "b.md", "b\n", "draft work")

	page, err := RepoHistory(ctx, dir, "main", 10)
	if err != nil {
		t.Fatal(err)
	}
	if got := subjects(page.Commits); !slices.Equal(got, []string{"draft work", "second", "initial commit"}) || page.HasMore {
		t.Fatalf("history = %v, more = %v", got, page.HasMore)
	}
	if !page.Commits[0].Unshared || page.Commits[1].Unshared {
		t.Fatalf("only the draft's commit is unshared: %+v", page.Commits)
	}
	second := page.Commits[1]
	if second.Body != "Why it changed.\nMore." || !slices.Equal(second.Tags, []string{"v1"}) || second.Date == "" || second.Author == "" {
		t.Fatalf("commit = %+v", second)
	}

	page, err = RepoHistory(ctx, dir, "main", 2)
	if err != nil || len(page.Commits) != 2 || !page.HasMore {
		t.Fatalf("limited page = %+v, %v", page, err)
	}
	// No upstream to compare with: nothing is marked.
	if page, err = RepoHistory(ctx, dir, "", 10); err != nil || page.Commits[0].Unshared {
		t.Fatalf("without upstream = %+v, %v", page, err)
	}
}

func TestHistoryOfARepositoryWithoutCommits(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	if err := InitRepo(ctx, dir); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(dir, "a.md"), "a\n")
	if page, err := RepoHistory(ctx, dir, "", 10); err != nil || page.Commits == nil || len(page.Commits) != 0 {
		t.Fatalf("repo = %+v, %v", page, err)
	}
	if page, err := FileHistory(ctx, dir, "a.md", "", 10); err != nil || !page.Uncommitted || len(page.Commits) != 0 {
		t.Fatalf("file = %+v, %v", page, err)
	}
	if h, err := GetLineHistory(ctx, dir, "a.md", 1, 1, 10); err != nil || h.Tracked || !h.Uncommitted {
		t.Fatalf("lines = %+v, %v", h, err)
	}
}

func TestFileHistoryFollowsRenames(t *testing.T) {
	ctx := context.Background()
	dir := setupGitRepo(t)
	body := "一\n二\n三\n四\n五\n"
	commitFile(t, dir, "笔记/旧 名.md", body, "add")
	commitFile(t, dir, "other.md", "x\n", "unrelated")
	mustGit(t, dir, "mv", "笔记/旧 名.md", "笔记/新 [名].md")
	mustGit(t, dir, "commit", "-q", "-m", "rename")
	commitFile(t, dir, "笔记/新 [名].md", strings.Replace(body, "二", "贰", 1), "edit")

	page, err := FileHistory(ctx, dir, "笔记/新 [名].md", "", 10)
	if err != nil {
		t.Fatal(err)
	}
	if got := subjects(page.Commits); !slices.Equal(got, []string{"edit", "rename", "add"}) || page.Uncommitted {
		t.Fatalf("history = %v, uncommitted = %v", got, page.Uncommitted)
	}
	rename, add := page.Commits[1], page.Commits[2]
	if rename.Status != "renamed" || rename.OldPath != "笔记/旧 名.md" || rename.Path != "笔记/新 [名].md" {
		t.Fatalf("rename = %+v", rename)
	}
	if add.Status != "added" || add.Path != "笔记/旧 名.md" {
		t.Fatalf("add = %+v", add)
	}

	writeFile(t, filepath.Join(dir, "笔记/新 [名].md"), body)
	if page, err = FileHistory(ctx, dir, "笔记/新 [名].md", "", 1); err != nil || !page.Uncommitted || !page.HasMore || len(page.Commits) != 1 {
		t.Fatalf("limited, dirty = %+v, %v", page, err)
	}
}

func TestCommitDetailAndDiff(t *testing.T) {
	ctx := context.Background()
	dir := setupGitRepo(t)
	root := ResolveRefSHA(ctx, dir, "HEAD")
	commitFile(t, dir, "旧.md", "1\n2\n3\n4\n5\n6\n", "add")
	mustGit(t, dir, "mv", "旧.md", "新.md")
	writeFile(t, filepath.Join(dir, "bin.dat"), "a\x00b")
	if err := os.Remove(filepath.Join(dir, "README.md")); err != nil {
		t.Fatal(err)
	}
	// User diff settings must not leak into what the app parses.
	for _, kv := range [][2]string{{"diff.noprefix", "true"}, {"color.ui", "always"}, {"diff.external", "false"}} {
		mustGit(t, dir, "config", kv[0], kv[1])
	}
	sha := commitFile(t, dir, "新.md", "1\n2\n3\n4\n5\nsix\n", "mixed")

	detail, err := GetCommitDetail(ctx, dir, sha)
	if err != nil {
		t.Fatal(err)
	}
	want := []CommitFile{
		{Path: "README.md", Status: "deleted", Deletions: 2},
		{Path: "bin.dat", Status: "added", Binary: true},
		{Path: "新.md", OldPath: "旧.md", Status: "renamed", Additions: 1, Deletions: 1},
	}
	if detail.Commit.SHA != sha || !slices.Equal(detail.Files, want) {
		t.Fatalf("detail = %+v", detail)
	}
	diff, err := GetCommitDiff(ctx, dir, sha, "新.md", "旧.md")
	if err != nil || diff.Truncated {
		t.Fatalf("diff = %+v, %v", diff, err)
	}
	for _, part := range []string{"--- a/旧.md", "+++ b/新.md", "\n-6\n+six"} {
		if !strings.Contains(diff.Diff, part) {
			t.Fatalf("diff misses %q:\n%s", part, diff.Diff)
		}
	}

	// The first commit has no parent; a merge is compared with its first parent.
	if detail, err = GetCommitDetail(ctx, dir, root); err != nil || len(detail.Files) != 1 || detail.Files[0].Status != "added" {
		t.Fatalf("root = %+v, %v", detail, err)
	}
	mustGit(t, dir, "checkout", "-q", "-b", "side", "HEAD~1")
	commitFile(t, dir, "side.md", "s\n", "side")
	mustGit(t, dir, "checkout", "-q", "main")
	mustGit(t, dir, "merge", "-q", "--no-ff", "side", "-m", "merge side")
	if detail, err = GetCommitDetail(ctx, dir, ResolveRefSHA(ctx, dir, "HEAD")); err != nil || !detail.Commit.IsMerge ||
		len(detail.Files) != 1 || detail.Files[0].Path != "side.md" {
		t.Fatalf("merge = %+v, %v", detail, err)
	}
}

func TestCommitDiffIsCutOnAWholeLine(t *testing.T) {
	ctx := context.Background()
	dir := setupGitRepo(t)
	sha := commitFile(t, dir, "big.txt", strings.Repeat("内容内容内容\n", 20_000), "big")
	diff, err := GetCommitDiff(ctx, dir, sha, "big.txt", "")
	if err != nil || !diff.Truncated || len(diff.Diff) > maxHistoryDiffBytes || !strings.HasSuffix(diff.Diff, "+内容内容内容") {
		t.Fatalf("truncated = %v, len = %d, %v", diff.Truncated, len(diff.Diff), err)
	}
}

func TestCommitDiffOfUncommittedChanges(t *testing.T) {
	ctx := context.Background()
	dir := setupGitRepo(t)
	writeFile(t, filepath.Join(dir, "README.md"), "# Hello\nchanged\n")
	writeFile(t, filepath.Join(dir, "新.md"), "new\n")
	for path, want := range map[string]string{"README.md": "-line2\n+changed", "新.md": "+new"} {
		if diff, err := GetCommitDiff(ctx, dir, "", path, ""); err != nil || !strings.Contains(diff.Diff, want) {
			t.Errorf("%s = %+v, %v", path, diff, err)
		}
	}
}

func TestHistoryRejectsOptionsAndOutsidePaths(t *testing.T) {
	ctx := context.Background()
	dir := setupGitRepo(t)
	target := filepath.Join(t.TempDir(), "leak")
	for _, sha := range []string{"--output=" + target, "HEAD", "abc"} {
		if _, err := GetCommitDetail(ctx, dir, sha); err == nil {
			t.Errorf("GetCommitDetail accepted %q", sha)
		}
		if _, err := GetCommitDiff(ctx, dir, sha, "README.md", ""); err == nil {
			t.Errorf("GetCommitDiff accepted %q", sha)
		}
	}
	for _, path := range []string{"../x", "/etc/hosts", ""} {
		if _, err := FileHistory(ctx, dir, path, "", 10); err == nil {
			t.Errorf("FileHistory accepted %q", path)
		}
		if _, err := GetCommitDiff(ctx, dir, "", path, ""); err == nil {
			t.Errorf("GetCommitDiff accepted %q", path)
		}
		if _, err := GetLineHistory(ctx, dir, path, 1, 1, 10); err == nil {
			t.Errorf("GetLineHistory accepted %q", path)
		}
	}
	if _, err := os.Stat(target); err == nil {
		t.Fatal("a commit id was read as a git option")
	}
}

func TestLineHistoryFollowsLinesThroughUncommittedEdits(t *testing.T) {
	ctx := context.Background()
	dir := setupGitRepo(t)
	commitFile(t, dir, "旧.md", "a\nb\nc\nd\n", "add")
	commitFile(t, dir, "旧.md", "a\nB1\nc\nd\n", "edit b")
	commitFile(t, dir, "旧.md", "a\nB1\nc\nD\n", "edit d")
	mustGit(t, dir, "mv", "旧.md", "新.md")
	mustGit(t, dir, "commit", "-q", "-m", "rename")
	path := filepath.Join(dir, "新.md")

	lines := func(start, end int) ([]string, LineHistory) {
		t.Helper()
		h, err := GetLineHistory(ctx, dir, "新.md", start, end, 10)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, c := range h.Commits {
			got = append(got, c.Commit.Subject)
		}
		return got, h
	}

	got, h := lines(2, 2)
	if !slices.Equal(got, []string{"edit b", "add"}) || h.Uncommitted || !h.Tracked {
		t.Fatalf("line 2 = %v, %+v", got, h)
	}
	if d := h.Commits[0].Diff; !strings.Contains(d, "-b\n+B1") || strings.Contains(d, "\x1d") {
		t.Fatalf("diff = %q", d)
	}
	// The empty last line of an editor belongs to no commit: it shows the line above.
	if got, _ = lines(5, 5); !slices.Equal(got, []string{"edit d", "add"}) {
		t.Fatalf("past the end = %v", got)
	}

	// Two unsaved-to-git lines on top shift everything: line 4 is HEAD's line 2.
	writeFile(t, path, "new 1\nnew 2\na\nB1\nc\nD!\n")
	if got, h = lines(4, 4); !slices.Equal(got, []string{"edit b", "add"}) || h.Uncommitted {
		t.Fatalf("shifted line = %v, uncommitted = %v", got, h.Uncommitted)
	}
	if got, h = lines(6, 6); !slices.Equal(got, []string{"edit d", "add"}) || !h.Uncommitted {
		t.Fatalf("edited line = %v, uncommitted = %v", got, h.Uncommitted)
	}
	if got, h = lines(1, 2); len(got) != 0 || !h.Uncommitted || !h.Tracked {
		t.Fatalf("new lines = %v, %+v", got, h)
	}
}

func TestMapLinesToHead(t *testing.T) {
	hunks := parseLineHunks(strings.Join([]string{
		"@@ -0,0 +1,2 @@", "+x", "+y", // two lines inserted at the top
		"@@ -3 +5 @@", "-c", "+C", // line 3 edited, now line 5
		"@@ -5,2 +6,0 @@", "-e", "-f", // lines 5-6 removed after new line 6
		"@@ -8,1 +8,3 @@", "-h", "+1", "+2", "+3", // line 8 became new lines 8-10
	}, "\n"))
	for _, c := range []struct {
		start, end, from, to int
		changed              bool
	}{
		{1, 2, 1, 0, true},     // only new lines
		{2, 3, 1, 1, true},     // a new line and HEAD's first
		{3, 3, 1, 1, false},    // shifted by the insertion
		{5, 5, 3, 3, true},     // edited in place
		{6, 6, 4, 4, false},    // just above the removal
		{6, 7, 4, 7, true},     // across the removal
		{7, 7, 7, 7, false},    // just below it
		{9, 9, 8, 8, true},     // inside a grown block
		{11, 12, 9, 10, false}, // after everything
	} {
		from, to, changed := mapLinesToHead(hunks, c.start, c.end)
		if from != c.from || to != c.to || changed != c.changed {
			t.Errorf("%d-%d = %d-%d changed %v, want %d-%d changed %v", c.start, c.end, from, to, changed, c.from, c.to, c.changed)
		}
	}
}

func TestWorktreeDiffPreservesHunksForNativeView(t *testing.T) {
	ctx := context.Background()
	dir := setupGitRepo(t)
	commitFile(t, dir, "note.md", "first\n\nparagraph\n\nlast\n", "Note")
	writeFile(t, filepath.Join(dir, "note.md"), "changed\n\nparagraph\n\nlast\n")
	patch, err := WorktreeDiff(ctx, dir, "HEAD", "note.md")
	if err != nil || !strings.HasSuffix(patch, " paragraph\n ") {
		t.Fatalf("empty context line lost: %q %v", patch, err)
	}
	writeFile(t, filepath.Join(dir, "new.md"), "new text")
	patch, err = WorktreeDiff(ctx, dir, "HEAD", "new.md")
	if err != nil || !strings.Contains(patch, "@@ -0,0 +1 @@\n+new text") {
		t.Fatalf("bad new-file hunk: %q %v", patch, err)
	}
	if patch, err = WorktreeDiff(ctx, dir, "HEAD", "README.md"); err != nil || patch != "" {
		t.Fatalf("unchanged file: %q %v", patch, err)
	}
}
