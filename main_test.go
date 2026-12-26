package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"iris/internal/agent"
	"iris/internal/datasource"
	"iris/internal/workspace"
)

func TestParseExternalURL(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{"https://github.com/egoist/mygo", "https://github.com/egoist/mygo"},
		{"  http://localhost:3000/docs?a=1&b=2#top  ", "http://localhost:3000/docs?a=1&b=2#top"},
		{"https://zh.wikipedia.org/wiki/中文", "https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87"},
		{"mailto:team@example.com", "mailto:team@example.com"},
	}
	for _, tc := range valid {
		u, err := parseExternalURL(tc.in)
		if err != nil {
			t.Fatalf("parseExternalURL(%q) unexpected error: %v", tc.in, err)
		}
		if u.String() != tc.want {
			t.Fatalf("parseExternalURL(%q) = %q, want %q", tc.in, u.String(), tc.want)
		}
	}

	invalid := []string{
		"",
		"   ",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"https://",
		"mailto:",
		"/relative/path.md",
	}
	for _, raw := range invalid {
		if u, err := parseExternalURL(raw); err == nil {
			t.Fatalf("parseExternalURL(%q) = %q, want error", raw, u.String())
		}
	}
}

func TestShouldInterceptNavigation(t *testing.T) {
	if target, ok := shouldInterceptNavigation("https://example.com", true, false); !ok || target != "https://example.com" {
		t.Fatalf("expected intercept for external https link, got (%q, %v)", target, ok)
	}
	if _, ok := shouldInterceptNavigation("https://example.com", false, false); ok {
		t.Fatalf("expected non-user-initiated navigation not to be intercepted")
	}
	if _, ok := shouldInterceptNavigation("http://localhost:5173/", true, true); ok {
		t.Fatalf("expected dev localhost navigation not to be intercepted in dev mode")
	}
	if target, ok := shouldInterceptNavigation("http://localhost:3000/", true, false); !ok || target != "http://localhost:3000/" {
		t.Fatalf("expected localhost link to be intercepted in production mode, got (%q, %v)", target, ok)
	}
	if _, ok := shouldInterceptNavigation("mygo://app/index.html", true, false); ok {
		t.Fatalf("expected internal app scheme not to be intercepted")
	}
}

// Preview URLs carry the asset server's token, so they never leave the app.
func TestOpenExternalURLRefusesAssetURLs(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "page.html"), []byte("<p>hi</p>"), 0o644); err != nil {
		t.Fatal(err)
	}
	svc := &AppService{}
	if svc.isAssetURL("http://127.0.0.1:3000/") {
		t.Fatal("no URL is an asset URL before the server starts")
	}
	raw, err := svc.GetFileURL(root, "page.html")
	if err != nil {
		t.Fatal(err)
	}
	// Asserted first, so a regression fails here instead of opening a browser.
	if !svc.isAssetURL(raw) {
		t.Fatalf("isAssetURL(%q) = false", raw)
	}
	if err := svc.OpenExternalURL(raw); err == nil {
		t.Fatal("OpenExternalURL opened a local preview URL")
	}
	if svc.isAssetURL("https://example.com/") {
		t.Fatal("ordinary links must stay openable")
	}
}

func TestIngestTitle(t *testing.T) {
	cases := []struct {
		in   workspace.IngestInput
		want string
	}{
		{workspace.IngestInput{Paths: []string{"/Users/a/Downloads/季度报告.pdf"}}, "导入资料：季度报告.pdf"},
		{workspace.IngestInput{Paths: []string{"/x/a.md", "/x/b.md"}, URLs: []string{"https://e.com"}}, "导入资料：a.md 等 3 项"},
		{workspace.IngestInput{URLs: []string{"https://docs.example.com/p"}}, "导入资料：docs.example.com"},
		{workspace.IngestInput{Texts: []string{"hi"}}, "导入资料：粘贴的文本"},
	}
	for _, c := range cases {
		if got := ingestTitle(c.in); got != c.want {
			t.Errorf("ingestTitle(%+v) = %q, want %q", c.in, got, c.want)
		}
	}
}

// TestIngestToProjectEndToEnd drives the whole inbox chain against a real Git repo with a fake
// agent CLI: draft creation, staging, the agent writing a plan, and Iris applying it.
func TestIngestToProjectEndToEnd(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	for k, v := range map[string]string{
		"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
		"GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com",
	} {
		t.Setenv(k, v)
	}

	binDir := t.TempDir()
	script := `#!/bin/sh
b=$(ls -d .iris-inbox/*/ | head -1); b=${b%/}
cat > "$b/plan.json" <<J
{"moves":[{"from":"$b/files/report.pdf","to":"docs/report.pdf"}],"consumed":["$b/files/pasted-1.md"],"summary":"ok"}
J
echo "# 会议纪要" > meeting.md
case "$*" in *WebFetch*) echo "webfetch-allowed" > webfetch.txt ;; esac
echo organized
`
	if err := os.WriteFile(filepath.Join(binDir, "claude"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	repo := t.TempDir()
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("# KB\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "-C", repo, "init", "-b", "main").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v %s", err, out)
	}

	src := t.TempDir()
	if err := os.WriteFile(filepath.Join(src, "report.pdf"), []byte("%PDF-1.4"), 0o644); err != nil {
		t.Fatal(err)
	}

	wm, err := workspace.NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := &AppService{wm: wm, runner: agent.NewRunner()}
	svc.ConfigurePlugins(false, false, []string{"claude"})
	res, err := svc.IngestToProject(repo, "claude", workspace.IngestInput{
		Paths: []string{filepath.Join(src, "report.pdf")},
		URLs:  []string{"https://example.com/post"},
		Texts: []string{"会议纪要：周五发布"},
	})
	if err != nil {
		t.Fatalf("IngestToProject: %v", err)
	}
	if res.Task.Title != "导入资料：report.pdf 等 3 项" || len(res.Items) != 2 || len(res.URLs) != 1 {
		t.Fatalf("unexpected result %+v", res)
	}

	wt := res.Task.WorktreePath
	deadline := time.Now().Add(10 * time.Second)
	for {
		_, stagingErr := os.Stat(filepath.Join(wt, workspace.InboxStagingDir))
		if os.IsNotExist(stagingErr) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("staging area was never applied")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if b, err := os.ReadFile(filepath.Join(wt, "docs", "report.pdf")); err != nil || string(b) != "%PDF-1.4" {
		t.Fatalf("report.pdf not placed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(wt, "meeting.md")); err != nil {
		t.Fatalf("agent note missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(wt, "webfetch.txt")); err != nil {
		t.Fatal("links must pre-approve WebFetch for claude")
	}
	if _, err := os.Stat(filepath.Join(wt, workspace.InboxFallbackDir)); !os.IsNotExist(err) {
		t.Fatal("consumed paste should not be dumped into inbox/")
	}
	if _, err := os.Stat(filepath.Join(repo, "docs")); !os.IsNotExist(err) {
		t.Fatal("the main checkout must stay untouched")
	}
}

func TestPendingOpenFileQueue(t *testing.T) {
	svc := &AppService{}

	// Cold-start files arrive before the frontend calls TakePendingOpenFiles.
	if p, emitNow := svc.queueOpenFile(" /tmp/a.md "); p != "/tmp/a.md" || emitNow {
		t.Fatalf("queueOpenFile before ready = (%q, %v), want (/tmp/a.md, false)", p, emitNow)
	}
	// Duplicate cold-start paths are deduplicated.
	if p, emitNow := svc.queueOpenFile("/tmp/a.md"); p != "/tmp/a.md" || emitNow {
		t.Fatalf("duplicate queueOpenFile = (%q, %v), want (/tmp/a.md, false)", p, emitNow)
	}
	if p, emitNow := svc.queueOpenFile("/tmp/b.md"); p != "/tmp/b.md" || emitNow {
		t.Fatalf("second queueOpenFile = (%q, %v), want (/tmp/b.md, false)", p, emitNow)
	}

	pending := svc.TakePendingOpenFiles()
	if len(pending) != 2 || pending[0] != "/tmp/a.md" || pending[1] != "/tmp/b.md" {
		t.Fatalf("TakePendingOpenFiles = %v, want [/tmp/a.md /tmp/b.md]", pending)
	}
	if again := svc.TakePendingOpenFiles(); len(again) != 0 {
		t.Fatalf("second TakePendingOpenFiles = %v, want empty", again)
	}

	// Once the frontend is ready, subsequent files emit immediately instead of queueing.
	if p, emitNow := svc.queueOpenFile("/tmp/c.md"); p != "/tmp/c.md" || !emitNow {
		t.Fatalf("queueOpenFile after ready = (%q, %v), want (/tmp/c.md, true)", p, emitNow)
	}
}

func TestDesktopCredentialStoreAvoidsKeychainByDefault(t *testing.T) {
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv(datasource.EnvCredentialStore, "")
	if opts := desktopStoreOptions(); opts.Backend != datasource.BackendFile || !opts.AllowPlaintextFile {
		t.Fatalf("default desktop store = %+v, want the private file store", opts)
	}
	store, err := openDesktopCredentialStore()
	if err != nil {
		t.Fatal(err)
	}
	if store.Backend() != datasource.BackendFile {
		t.Fatalf("backend = %s", store.Backend())
	}
	if _, err := os.Stat(filepath.Join(home, ".iris", "credentials")); err != nil {
		t.Errorf("credentials dir not created under ~/.iris: %v", err)
	}

	t.Setenv(datasource.EnvCredentialStore, "keychain")
	if opts := desktopStoreOptions(); opts.Backend != datasource.BackendKeychain || opts.AllowPlaintextFile {
		t.Errorf("IRIS_CREDENTIAL_STORE=keychain → %+v", opts)
	}
}

func TestSearchAllNotionHelpers(t *testing.T) {
	docs, current := notionSearchDocs(context.Background(), nil)
	if len(docs) != 0 || !current() {
		t.Fatalf("no library: %+v", docs)
	}
	hits := []workspace.SearchHit{
		{Path: "a.md", Name: "a.md"},
		{Path: "Product/Roadmap", Name: "Roadmap", Source: notionSearchSource, SourceID: "p1"},
		{Path: "b.md", Name: "b.md"},
	}
	if got := dropStaleNotionHits(append([]workspace.SearchHit(nil), hits...), false); len(got) != 3 {
		t.Errorf("current connection lost hits: %+v", got)
	}
	got := dropStaleNotionHits(append([]workspace.SearchHit(nil), hits...), true)
	if len(got) != 2 || got[0].Path != "a.md" || got[1].Path != "b.md" {
		t.Errorf("stale connection kept Notion hits: %+v", got)
	}
	gdocs, gcur := gdriveSearchDocs(context.Background(), nil)
	if len(gdocs) != 0 || !gcur() {
		t.Fatalf("no gdrive library: %+v", gdocs)
	}
	ghits := []workspace.SearchHit{
		{Path: "a.md", Name: "a.md"},
		{Path: "Product/Spec", Name: "Spec", Source: gdriveSearchSource, SourceID: "1DocID_AAAA"},
	}
	if filtered := dropStaleSourceHits(ghits, gdriveSearchSource, true); len(filtered) != 1 || filtered[0].Path != "a.md" {
		t.Errorf("stale gdrive hits not dropped: %+v", filtered)
	}
}

func TestPluginGates(t *testing.T) {
	s := &AppService{}
	if _, err := s.IngestToProject("", "codex", workspace.IngestInput{}); err != errPluginDisabled {
		t.Fatalf("disabled import: %v", err)
	}
	if sessions, err := s.ListAgentSessions("/unused"); err != nil || len(sessions) != 0 {
		t.Fatal(sessions, err)
	}
	if _, err := s.SyncNotionNow(context.Background()); err != errPluginDisabled {
		t.Fatalf("disabled sync: %v", err)
	}
	if _, err := s.SyncGDriveNow(context.Background()); err != errPluginDisabled {
		t.Fatalf("disabled gdrive sync: %v", err)
	}
	s.ConfigurePlugins(true, true, []string{"codex", "bash"})
	if p := s.enabledPlugins(); !p.notion || !p.gdrive || !p.providers["codex"] || len(p.providers) != 1 {
		t.Fatalf("unexpected allowed plugins: %+v", p)
	}
	if err := s.RunEditAgent("", "claude", "", "", "", ""); err != errPluginDisabled {
		t.Fatalf("disabled edit: %v", err)
	}
	if err := s.RunEditAgentWithFocus("", "claude", "", "", []string{"a.md", "b.md"}, ""); err != errPluginDisabled {
		t.Fatalf("disabled focused edit: %v", err)
	}
	if err := s.RunEditAgentWithFocus("", "codex", "", "", []string{"a.md"}, "x"); err == nil {
		t.Fatal("focused edit without a working directory should fail")
	}
	if _, err := s.GetSessionMessages("claude", "", "", 1); err != errPluginDisabled {
		t.Fatalf("disabled session read: %v", err)
	}
	s.ConfigurePlugins(false, false, nil)
	if err := s.RunMergeAgent("", "codex", "", ""); err != errPluginDisabled {
		t.Fatalf("disabled merge: %v", err)
	}
	if err := s.ResumeAgentSession("", "codex", "", "", ""); err != errPluginDisabled {
		t.Fatalf("disabled session: %v", err)
	}
	if err := s.ResumeAgentSessionWithFocus("", "codex", "", "", "", []string{"a.md"}); err != errPluginDisabled {
		t.Fatalf("disabled focused session: %v", err)
	}
}
