package workspace

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

func writeFile(t *testing.T, p, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read %s: %v", p, err)
	}
	return string(b)
}

func newTestManager(t *testing.T) *Manager {
	t.Helper()
	m, err := NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestStageInboxStagesFilesFoldersBlobsAndTexts(t *testing.T) {
	m := newTestManager(t)
	wt := t.TempDir()
	src := t.TempDir()
	writeFile(t, filepath.Join(src, "report.pdf"), "%PDF")
	writeFile(t, filepath.Join(src, "notes", "a.md"), "# A")
	writeFile(t, filepath.Join(src, "notes", "sub", "b.md"), "# B")
	writeFile(t, filepath.Join(src, "notes", ".DS_Store"), "x")
	writeFile(t, filepath.Join(src, "notes", "node_modules", "pkg.js"), "x")

	batch, err := m.StageInbox(wt, IngestInput{
		Paths: []string{filepath.Join(src, "report.pdf"), filepath.Join(src, "notes"), filepath.Join(src, "missing.txt")},
		Blobs: []IngestBlob{{Name: "../../shot.png", Base64: base64.StdEncoding.EncodeToString([]byte("PNG"))}},
		URLs:  []string{"https://example.com/a", "https://example.com/a", "javascript:alert(1)", " http://x.io "},
		Texts: []string{"  ", "hello world"},
	})
	if err != nil {
		t.Fatalf("StageInbox: %v", err)
	}
	if !strings.HasPrefix(batch.Dir, InboxStagingDir+"/") {
		t.Fatalf("unexpected batch dir %q", batch.Dir)
	}
	prefix := batch.Dir + "/files/"
	got := append([]string(nil), batch.Items...)
	sort.Strings(got)
	want := []string{
		prefix + "notes/a.md",
		prefix + "notes/sub/b.md",
		prefix + "pasted-1.md",
		prefix + "report.pdf",
		prefix + "shot.png",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("items:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if strings.Join(batch.URLs, ",") != "https://example.com/a,http://x.io" {
		t.Fatalf("urls = %v", batch.URLs)
	}
	if len(batch.Skipped) != 1 || !strings.Contains(batch.Skipped[0], "missing.txt") {
		t.Fatalf("skipped = %v", batch.Skipped)
	}
	if readFile(t, filepath.Join(wt, filepath.FromSlash(prefix+"pasted-1.md"))) != "hello world" {
		t.Fatal("pasted text not staged verbatim")
	}
	// Staging is hidden from the file tree.
	tree, err := m.ListFiles(wt)
	if err != nil {
		t.Fatal(err)
	}
	if len(tree) != 0 {
		t.Fatalf("staging should be hidden, tree = %+v", tree)
	}
}

func TestStageInboxRejectsEmptyInput(t *testing.T) {
	m := newTestManager(t)
	wt := t.TempDir()
	if _, err := m.StageInbox(wt, IngestInput{Texts: []string{" "}, URLs: []string{"ftp://x"}}); err == nil {
		t.Fatal("expected error for empty input")
	}
	if _, err := m.StageInbox(wt, IngestInput{Paths: []string{filepath.Join(wt, "nope")}}); err == nil {
		t.Fatal("expected error when nothing could be staged")
	}
	if _, err := os.Stat(filepath.Join(wt, InboxStagingDir)); !os.IsNotExist(err) {
		t.Fatalf("staging dir should be cleaned up, stat err = %v", err)
	}
}

func TestApplyInboxPlanMovesValidatesAndFallsBack(t *testing.T) {
	m := newTestManager(t)
	wt := t.TempDir()
	src := t.TempDir()
	writeFile(t, filepath.Join(src, "a.pdf"), "A")
	writeFile(t, filepath.Join(src, "b.png"), "B")
	writeFile(t, filepath.Join(src, "c.txt"), "C")
	writeFile(t, filepath.Join(src, "d.txt"), "D")
	writeFile(t, filepath.Join(wt, "docs", "existing.pdf"), "OLD")
	writeFile(t, filepath.Join(wt, "outside-target.txt"), "keep")

	batch, err := m.StageInbox(wt, IngestInput{Paths: []string{
		filepath.Join(src, "a.pdf"), filepath.Join(src, "b.png"), filepath.Join(src, "c.txt"), filepath.Join(src, "d.txt"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	prefix := batch.Dir + "/files/"
	plan := InboxPlan{
		Summary:  "按类型归档",
		Consumed: []string{prefix + "d.txt", "../../etc/hosts"},
		Moves: []InboxMove{
			{From: prefix + "a.pdf", To: "docs/existing.pdf"}, // collides → renamed
			{From: "files/b.png", To: "assets"},               // batch-relative from, existing dir? no → file named assets
			{From: prefix + "c.txt", To: "../escape.txt"},     // rejected
			{From: "outside-target.txt", To: "x.txt"},         // not from the batch → rejected
			{From: prefix + "c.txt", To: ".git/config"},       // rejected
		},
	}
	raw, _ := json.Marshal(plan)
	writeFile(t, filepath.Join(wt, filepath.FromSlash(batch.PlanPath())), string(raw))
	if err := os.MkdirAll(filepath.Join(wt, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}

	res, err := m.ApplyInboxPlan(wt, batch.ID)
	if err != nil {
		t.Fatalf("ApplyInboxPlan: %v", err)
	}
	if !res.HadPlan || res.Summary != "按类型归档" {
		t.Fatalf("plan not read: %+v", res)
	}
	placed := map[string]bool{}
	for _, mv := range res.Placed {
		placed[mv.To] = true
	}
	if !placed["docs/existing (2).pdf"] || !placed["assets/b.png"] || len(res.Placed) != 2 {
		t.Fatalf("placed = %+v", res.Placed)
	}
	if readFile(t, filepath.Join(wt, "docs", "existing.pdf")) != "OLD" {
		t.Fatal("existing file was overwritten")
	}
	if len(res.Rejected) != 4 {
		t.Fatalf("rejected = %v", res.Rejected)
	}
	sort.Strings(res.Leftovers)
	if strings.Join(res.Leftovers, ",") != "inbox/c.txt" {
		t.Fatalf("leftovers = %v", res.Leftovers)
	}
	if len(res.Consumed) != 1 || res.Consumed[0] != prefix+"d.txt" {
		t.Fatalf("consumed = %v", res.Consumed)
	}
	if readFile(t, filepath.Join(wt, "outside-target.txt")) != "keep" {
		t.Fatal("file outside the batch was moved")
	}
	if _, err := os.Stat(filepath.Join(wt, InboxStagingDir)); !os.IsNotExist(err) {
		t.Fatalf("staging dir should be removed, stat err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(wt), "escape.txt")); !os.IsNotExist(err) {
		t.Fatal("plan escaped the worktree")
	}
}

func TestApplyInboxPlanWithoutPlanKeepsEverything(t *testing.T) {
	m := newTestManager(t)
	wt := t.TempDir()
	writeFile(t, filepath.Join(wt, "inbox", "pasted-1.md"), "earlier")
	batch, err := m.StageInbox(wt, IngestInput{Texts: []string{"new"}})
	if err != nil {
		t.Fatal(err)
	}
	res, err := m.ApplyInboxPlan(wt, batch.ID)
	if err != nil {
		t.Fatal(err)
	}
	if res.HadPlan || len(res.Leftovers) != 1 || res.Leftovers[0] != "inbox/pasted-1 (2).md" {
		t.Fatalf("res = %+v", res)
	}
	if readFile(t, filepath.Join(wt, "inbox", "pasted-1.md")) != "earlier" {
		t.Fatal("earlier inbox file overwritten")
	}
	if _, err := m.ApplyInboxPlan(wt, "../x"); err == nil {
		t.Fatal("expected invalid batch error")
	}
}

func TestSanitizeFileName(t *testing.T) {
	cases := map[string]string{
		"../../etc/passwd": "passwd",
		".hidden":          "hidden",
		"a:b?.md":          "a-b-.md",
		"":                 "untitled",
		"报告 2026.pdf":      "报告 2026.pdf",
	}
	for in, want := range cases {
		if got := sanitizeFileName(in); got != want {
			t.Errorf("sanitizeFileName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestStatFileReportsFolders(t *testing.T) {
	m := newTestManager(t)
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "notes", "a.md"), "# A")
	st, err := m.StatFile(root, "notes")
	if err != nil {
		t.Fatal(err)
	}
	if !st.IsDir || st.Kind != "folder" || st.Name != "notes" {
		t.Fatalf("folder stat = %+v", st)
	}
	st, err = m.StatFile(root, "notes/a.md")
	if err != nil || st.IsDir || st.Kind != "markdown" {
		t.Fatalf("file stat = %+v, %v", st, err)
	}
}
