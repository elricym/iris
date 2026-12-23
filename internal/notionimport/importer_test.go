package notionimport

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeSource is an in-memory Notion workspace.
type fakeSource struct {
	mu      sync.Mutex
	nodes   map[string]Node
	fetched []string
	fail    map[string]error
}

func (s *fakeSource) Fetch(_ context.Context, id string) (Node, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.fetched = append(s.fetched, id)
	if err := s.fail[id]; err != nil {
		return Node{}, err
	}
	n, ok := s.nodes[id]
	if !ok {
		return Node{}, fmt.Errorf("%w: %s", ErrInaccessible, id)
	}
	return n, nil
}

func pageNode(id, title, md string, children ...Ref) Node {
	return Node{ID: id, Title: title, Kind: KindPage, URL: "https://www.notion.so/" + id + "?pvs=4", Markdown: "# " + title + "\n\n" + md + "\n", Children: children}
}

func ref(id, title string) Ref   { return Ref{ID: id, Kind: KindPage, Title: title} }
func dbRef(id, title string) Ref { return Ref{ID: id, Kind: KindDatabase, Title: title} }

// fakeImages serves images by URL; anything else fails.
type fakeImages struct {
	mu    sync.Mutex
	files map[string][]byte
	calls int
}

func (f *fakeImages) Fetch(_ context.Context, u string) ([]byte, string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if b, ok := f.files[u]; ok {
		return b, ".png", nil
	}
	return nil, "", errors.New("HTTP 403")
}

var fixedNow = func() time.Time { return time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC) }

func opts(img Images) Options { return Options{Images: img, Now: fixedNow} }

func read(t *testing.T, root, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func exists(root, rel string) bool {
	_, err := os.Lstat(filepath.Join(root, filepath.FromSlash(rel)))
	return err == nil
}

func TestImportSinglePageWithFrontmatter(t *testing.T) {
	root := t.TempDir()
	src := &fakeSource{nodes: map[string]Node{
		"p1": pageNode("p1", "产品规划 / Q1: Roadmap", "Hello", ref("c1", "Child")),
		"c1": pageNode("c1", "Child", "child"),
	}}
	res, err := Import(context.Background(), src, root, ImportRequest{ID: "p1", TargetDir: "notion", Frontmatter: true}, opts(&fakeImages{}))
	if err != nil {
		t.Fatal(err)
	}
	want := "notion/产品规划 - Q1- Roadmap.md"
	if res.MainPath != want || res.Pages != 1 || !slices.Equal(res.Files, []string{want}) || res.Kind != KindPage {
		t.Fatalf("result = %+v", res)
	}
	if slices.Contains(src.fetched, "c1") {
		t.Fatal("a single-page import must not read subpages")
	}
	got := read(t, root, want)
	wantFront := "---\ntitle: \"产品规划 / Q1: Roadmap\"\nsource: notion\nnotion_id: \"p1\"\nnotion_url: \"https://www.notion.so/p1\"\nimported_at: \"2026-12-23T08:00:00Z\"\n---\n\n# 产品规划 / Q1: Roadmap\n"
	if !strings.HasPrefix(got, wantFront) {
		t.Fatalf("file =\n%s", got)
	}
	if strings.Contains(got, "pvs=") {
		t.Fatal("the frontmatter must not keep URL query parameters")
	}

	// Without frontmatter the file is the page itself.
	res, err = Import(context.Background(), src, root, ImportRequest{ID: "p1"}, opts(&fakeImages{}))
	if err != nil {
		t.Fatal(err)
	}
	if got := read(t, root, res.MainPath); !strings.HasPrefix(got, "# 产品规划") {
		t.Fatalf("plain file =\n%s", got)
	}
}

func TestImportSubtreeKeepsHierarchyAndLimits(t *testing.T) {
	root := t.TempDir()
	nodes := map[string]Node{
		"root": pageNode("root", "Handbook", "top", ref("a", "Guides"), ref("b", "Policies"), dbRef("db", "Tasks"), ref("gone", "Deleted"), ref("root", "Handbook")),
		"a":    pageNode("a", "Guides", "a", ref("a1", "Setup")),
		"a1":   pageNode("a1", "Setup", "a1"),
		"b":    pageNode("b", "Policies", "b"),
	}
	src := &fakeSource{nodes: nodes}
	res, err := Import(context.Background(), src, root, ImportRequest{ID: "root", TargetDir: "kb", IncludeChildren: true}, opts(&fakeImages{}))
	if err != nil {
		t.Fatal(err)
	}
	wantFiles := []string{"kb/Handbook.md", "kb/Handbook/Guides.md", "kb/Handbook/Policies.md", "kb/Handbook/Guides/Setup.md"}
	if !slices.Equal(res.Files, wantFiles) || res.MainPath != "kb/Handbook.md" || res.Pages != 4 {
		t.Fatalf("files = %v (main %s)", res.Files, res.MainPath)
	}
	if len(res.Skipped) != 2 || !strings.Contains(strings.Join(res.Skipped, "\n"), "Tasks") || !strings.Contains(strings.Join(res.Skipped, "\n"), "Deleted") {
		t.Fatalf("skipped = %v", res.Skipped)
	}
	if slices.Contains(src.fetched, "db") {
		t.Fatal("a database inside a page must not be read as a page")
	}
	if res.Truncated {
		t.Fatal("nothing was cut")
	}

	// Depth limit: a chain deeper than MaxDepth stops there, with a warning.
	chain := map[string]Node{}
	for i := 0; i <= 8; i++ {
		var kids []Ref
		if i < 8 {
			kids = []Ref{ref(fmt.Sprint("n", i+1), fmt.Sprint("L", i+1))}
		}
		chain[fmt.Sprint("n", i)] = pageNode(fmt.Sprint("n", i), fmt.Sprint("L", i), "x", kids...)
	}
	deep := &fakeSource{nodes: chain}
	res, err = Import(context.Background(), deep, t.TempDir(), ImportRequest{ID: "n0", IncludeChildren: true}, opts(&fakeImages{}))
	if err != nil {
		t.Fatal(err)
	}
	if res.Pages != DefaultMaxDepth+1 || !res.Truncated || len(res.Warnings) != 1 {
		t.Fatalf("depth-limited import = %+v", res)
	}
	if slices.Contains(deep.fetched, "n6") {
		t.Fatal("pages below the depth limit must not be fetched")
	}

	// Page limit: a wide page stops at MaxPages.
	wide := map[string]Node{}
	var kids []Ref
	for i := range 80 {
		id := fmt.Sprint("w", i)
		kids = append(kids, ref(id, fmt.Sprint("Page ", i)))
		wide[id] = pageNode(id, fmt.Sprint("Page ", i), "x")
	}
	wide["top"] = pageNode("top", "Top", "x", kids...)
	wsrc := &fakeSource{nodes: wide}
	res, err = Import(context.Background(), wsrc, t.TempDir(), ImportRequest{ID: "top", IncludeChildren: true}, opts(&fakeImages{}))
	if err != nil {
		t.Fatal(err)
	}
	if res.Pages != DefaultMaxPages || !res.Truncated || len(wsrc.fetched) != DefaultMaxPages {
		t.Fatalf("page-limited import: %d pages, %d fetched, truncated %v", res.Pages, len(wsrc.fetched), res.Truncated)
	}
}

func TestImportDatabaseEntriesNeverTheDatabase(t *testing.T) {
	root := t.TempDir()
	src := &fakeSource{nodes: map[string]Node{
		"db": {ID: "db", Title: "Tasks", Kind: KindDatabase, Children: []Ref{ref("r1", "Book venue"), ref("r2", "Book venue"), dbRef("db2", "Nested"), ref("r3", "")}},
		"r1": pageNode("r1", "Book venue", "one"),
		"r2": pageNode("r2", "Book venue", "two"),
		"r3": pageNode("r3", "", "three"),
	}}
	res, err := Import(context.Background(), src, root, ImportRequest{ID: "db", TargetDir: "notion", IncludeChildren: true}, opts(&fakeImages{}))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"notion/Tasks/Book venue.md", "notion/Tasks/Book venue (2).md", "notion/Tasks/无标题.md"}
	if !slices.Equal(res.Files, want) || res.MainPath != want[0] || res.Kind != KindDatabase || res.Title != "Tasks" {
		t.Fatalf("result = %+v", res)
	}
	if exists(root, "notion/Tasks.md") {
		t.Fatal("the database itself must never become a Markdown page")
	}
	if slices.Contains(src.fetched, "db2") || len(res.Skipped) != 1 {
		t.Fatalf("nested database: fetched %v, skipped %v", src.fetched, res.Skipped)
	}

	empty := &fakeSource{nodes: map[string]Node{"db": {ID: "db", Title: "Empty", Kind: KindDatabase}}}
	if _, err := Import(context.Background(), empty, t.TempDir(), ImportRequest{ID: "db"}, opts(&fakeImages{})); err == nil {
		t.Fatal("an empty database has nothing to import")
	}
}

func TestImportConflictsRenameByDefaultOrOverwrite(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "notion"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "notion", "Plan.md"), []byte("mine"), 0o644); err != nil {
		t.Fatal(err)
	}
	src := &fakeSource{nodes: map[string]Node{"p": pageNode("p", "Plan", "theirs")}}

	res, err := Import(context.Background(), src, root, ImportRequest{ID: "p", TargetDir: "notion"}, opts(&fakeImages{}))
	if err != nil {
		t.Fatal(err)
	}
	if res.MainPath != "notion/Plan (2).md" || res.Renamed != 1 || res.Overwritten != 0 {
		t.Fatalf("rename: %+v", res)
	}
	if read(t, root, "notion/Plan.md") != "mine" {
		t.Fatal("the existing file must be kept")
	}

	res, err = Import(context.Background(), src, root, ImportRequest{ID: "p", TargetDir: "notion", Conflict: ConflictOverwrite}, opts(&fakeImages{}))
	if err != nil {
		t.Fatal(err)
	}
	if res.MainPath != "notion/Plan.md" || res.Overwritten != 1 || !strings.Contains(read(t, root, "notion/Plan.md"), "theirs") {
		t.Fatalf("overwrite: %+v", res)
	}

	// A folder with the page's name is never overwritten.
	if err := os.MkdirAll(filepath.Join(root, "notion", "Dir.md"), 0o755); err != nil {
		t.Fatal(err)
	}
	dsrc := &fakeSource{nodes: map[string]Node{"d": pageNode("d", "Dir", "x")}}
	res, err = Import(context.Background(), dsrc, root, ImportRequest{ID: "d", TargetDir: "notion", Conflict: ConflictOverwrite}, opts(&fakeImages{}))
	if err != nil || res.MainPath != "notion/Dir (2).md" {
		t.Fatalf("folder conflict: %+v, %v", res, err)
	}
}

func TestSanitizeNameAndTargetDir(t *testing.T) {
	for in, want := range map[string]string{
		"产品规划":                   "产品规划",
		"a/b\\c:d*e?f\"g<h>i|j":  "a-b-c-d-e-f-g-h-i-j",
		"  ..hidden.. ":          "hidden",
		"..":                     "无标题",
		"":                       "无标题",
		"line\nbreak\ttab":       "line break tab",
		"CON":                    "_CON",
		"Weekly 🎉 Sync":          "Weekly 🎉 Sync",
		strings.Repeat("长", 120): strings.Repeat("长", 80),
	} {
		if got := SanitizeName(in); got != want {
			t.Errorf("SanitizeName(%q) = %q, want %q", in, got, want)
		}
	}
	for in, want := range map[string]string{"": "", " notion/ ": "notion", "./a//b/": "a/b", "a\\b": "a/b"} {
		if got, err := CleanTargetDir(in); err != nil || got != want {
			t.Errorf("CleanTargetDir(%q) = %q, %v", in, got, err)
		}
	}
	for _, bad := range []string{"/etc", "../outside", "a/../../b", "~/x", "C:/x", ".git", "docs/.GIT/hooks"} {
		if _, err := CleanTargetDir(bad); err == nil {
			t.Errorf("CleanTargetDir(%q) must fail", bad)
		}
	}
}

func TestImportRefusesTraversalAndSymlinks(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	src := &fakeSource{nodes: map[string]Node{"p": pageNode("p", "Plan", "x")}}
	for _, dir := range []string{"../escape", "/tmp"} {
		if _, err := Import(context.Background(), src, root, ImportRequest{ID: "p", TargetDir: dir}, opts(&fakeImages{})); err == nil {
			t.Fatalf("target %q must be refused", dir)
		}
	}
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	if _, err := Import(context.Background(), src, root, ImportRequest{ID: "p", TargetDir: "link/sub"}, opts(&fakeImages{})); err == nil {
		t.Fatal("a symlinked target directory must be refused")
	}
	// An assets folder that is a symlink is refused too, and nothing is left behind.
	if err := os.MkdirAll(filepath.Join(root, "kb"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "kb", "assets")); err != nil {
		t.Fatal(err)
	}
	img := &fakeImages{files: map[string][]byte{"https://img.example.com/a.png": []byte("png")}}
	isrc := &fakeSource{nodes: map[string]Node{"p": pageNode("p", "Plan", "![](https://img.example.com/a.png)")}}
	if _, err := Import(context.Background(), isrc, root, ImportRequest{ID: "p", TargetDir: "kb", DownloadImages: true}, opts(img)); err == nil {
		t.Fatal("writing through a symlinked assets folder must fail")
	}
	if entries, _ := os.ReadDir(outside); len(entries) != 0 {
		t.Fatalf("files escaped the repository: %v", entries)
	}
	if exists(root, "kb/Plan.md") {
		t.Fatal("a failed import must not leave pages behind")
	}
	if _, err := Import(context.Background(), src, "relative/root", ImportRequest{ID: "p"}, opts(&fakeImages{})); err == nil {
		t.Fatal("a relative root must be refused")
	}
}

func TestImportFailsWithoutWritingWhenNotionFails(t *testing.T) {
	root := t.TempDir()
	src := &fakeSource{
		nodes: map[string]Node{"p": pageNode("p", "Plan", "x", ref("c", "Child")), "c": pageNode("c", "Child", "x")},
		fail:  map[string]error{"c": errors.New("rate limited")},
	}
	if _, err := Import(context.Background(), src, root, ImportRequest{ID: "p", IncludeChildren: true}, opts(&fakeImages{})); err == nil {
		t.Fatal("a network failure must abort the import")
	}
	if entries, _ := os.ReadDir(root); len(entries) != 0 {
		t.Fatalf("nothing may be written before everything was read: %v", entries)
	}
	if _, err := Import(context.Background(), &fakeSource{}, root, ImportRequest{ID: "missing"}, opts(&fakeImages{})); err == nil {
		t.Fatal("an inaccessible root page must fail")
	}
}

func TestImportLocalizesImages(t *testing.T) {
	root := t.TempDir()
	good := "https://prod-files-secure.s3.us-west-2.amazonaws.com/a/b/image.png?X-Amz-Signature=abc&X-Amz-Expires=3600"
	md := "![chart](" + good + ")\n\n![broken](https://img.example.com/missing.png \"title\")\n\n<img src=\"" + strings.ReplaceAll(good, "&", "&amp;") + "\" width=\"300\">\n\n`![code](" + good + ")`\n\n![local](./x.png)"
	src := &fakeSource{nodes: map[string]Node{
		"p": pageNode("p", "Plan", md, ref("c", "Child")),
		"c": pageNode("c", "Child", "![again]("+good+")"),
	}}
	img := &fakeImages{files: map[string][]byte{good: []byte("\x89PNG fake")}}
	res, err := Import(context.Background(), src, root, ImportRequest{ID: "p", TargetDir: "notion", IncludeChildren: true, DownloadImages: true}, opts(img))
	if err != nil {
		t.Fatal(err)
	}
	if res.ImagesLocalized != 1 || res.ImagesFailed != 1 || len(res.Assets) != 1 || img.calls != 2 {
		t.Fatalf("images: %+v (calls %d)", res, img.calls)
	}
	asset := res.Assets[0]
	if !strings.HasPrefix(asset, "notion/assets/") || !strings.HasSuffix(asset, ".png") || read(t, root, asset) != "\x89PNG fake" {
		t.Fatalf("asset = %s", asset)
	}
	name := strings.TrimPrefix(asset, "notion/")
	page := read(t, root, "notion/Plan.md")
	for _, want := range []string{"![chart](" + name + ")", `<img src="` + name + `" width="300">`, `![broken](https://img.example.com/missing.png "title")`, "`![code](" + good + ")`", "![local](./x.png)"} {
		if !strings.Contains(page, want) {
			t.Errorf("page is missing %q:\n%s", want, page)
		}
	}
	if child := read(t, root, "notion/Plan/Child.md"); !strings.Contains(child, "![again](../"+name+")") {
		t.Fatalf("child links relative to its folder:\n%s", child)
	}
	if len(res.Warnings) != 1 || !strings.Contains(res.Warnings[0], "1") {
		t.Fatalf("warnings = %v", res.Warnings)
	}

	// Not asked: links stay remote and nothing is fetched.
	img.calls = 0
	res, err = Import(context.Background(), src, t.TempDir(), ImportRequest{ID: "p"}, opts(img))
	if err != nil || img.calls != 0 || res.ImagesLocalized != 0 {
		t.Fatalf("images must only be downloaded on request: %+v, %v", res, err)
	}
}

func TestImageFetcherDownloadsAndRefusesInternalHosts(t *testing.T) {
	png := []byte("\x89PNG\r\n\x1a\n0000")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/a.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(png)
		case "/sniff":
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(png)
		case "/page":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<html>"))
		case "/big":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(make([]byte, 2048))
		case "/redirect":
			http.Redirect(w, r, "http://10.0.0.1/secret.png", http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	ctx := context.Background()

	// The default fetcher never contacts loopback, private or link-local hosts.
	guarded := NewImageFetcher()
	for _, u := range []string{
		srv.URL + "/a.png",
		"http://localhost/a.png",
		"http://10.0.0.8/a.png",
		"http://169.254.169.254/latest/meta-data",
		"http://[::1]/a.png",
		"http://[::ffff:127.0.0.1]/a.png",
		"http://100.64.1.1/a.png",
	} {
		if _, _, err := guarded.Fetch(ctx, u); !errors.Is(err, ErrBlockedAddress) {
			t.Errorf("%s: err = %v, want ErrBlockedAddress", u, err)
		}
	}
	for _, u := range []string{"file:///etc/passwd", "ftp://example.com/a.png", "https://user:pw@example.com/a.png", "data:image/png;base64,AAAA"} {
		if _, _, err := guarded.Fetch(ctx, u); err == nil {
			t.Errorf("%s must be refused", u)
		}
	}

	// A fetcher allowed to reach the test server (loopback) downloads images…
	loopbackOnly := func(a netip.Addr) bool { return a.Unmap() == netip.MustParseAddr("127.0.0.1") }
	f := newImageFetcher(loopbackOnly, 1024)
	if data, ext, err := f.Fetch(ctx, srv.URL+"/a.png"); err != nil || ext != ".png" || string(data) != string(png) {
		t.Fatalf("download: %q %q %v", data, ext, err)
	}
	if _, ext, err := f.Fetch(ctx, srv.URL+"/sniff"); err != nil || ext != ".png" {
		t.Fatalf("sniffed download: %q %v", ext, err)
	}
	// …but not pages, oversized files or missing ones.
	for _, p := range []string{"/page", "/big", "/missing.png"} {
		if _, _, err := f.Fetch(ctx, srv.URL+p); err == nil {
			t.Errorf("%s must fail", p)
		}
	}
	// A redirect to another internal address is checked again.
	if _, _, err := f.Fetch(ctx, srv.URL+"/redirect"); !errors.Is(err, ErrBlockedAddress) {
		t.Fatalf("redirect to an internal host: %v", err)
	}
}

func TestIsPublicAddr(t *testing.T) {
	for addr, want := range map[string]bool{
		"8.8.8.8": true, "52.218.0.10": true, "2606:4700::1111": true,
		"127.0.0.1": false, "10.1.2.3": false, "172.16.0.1": false, "192.168.1.1": false, "169.254.169.254": false,
		"0.0.0.0": false, "100.100.100.100": false, "::1": false, "fe80::1": false, "fd00::1": false, "::ffff:192.168.0.1": false,
		"224.0.0.1": false, "255.255.255.255": false, "64:ff9b::a00:1": false,
	} {
		if got := IsPublicAddr(netip.MustParseAddr(addr)); got != want {
			t.Errorf("IsPublicAddr(%s) = %v, want %v", addr, got, want)
		}
	}
}

func TestImageURLsAndRewrite(t *testing.T) {
	md := "![a](https://x.test/a.png) ![b](<https://x.test/b c.png>) <img alt='x' src='https://x.test/c.png'>\n```\n![d](https://x.test/d.png)\n```\n![e](https://x.test/a.png)"
	got := ImageURLs(md)
	want := []string{"https://x.test/a.png", "https://x.test/b c.png", "https://x.test/c.png"}
	if !slices.Equal(got, want) {
		t.Fatalf("ImageURLs = %v", got)
	}
	out := RewriteImages(md, map[string]string{"https://x.test/a.png": "assets/a.png", "https://x.test/c.png": "../assets/c (1).png"})
	for _, w := range []string{"![a](assets/a.png)", "![e](assets/a.png)", `src="../assets/c (1).png"`, "![d](https://x.test/d.png)", "![b](<https://x.test/b c.png>)"} {
		if !strings.Contains(out, w) {
			t.Errorf("rewrite is missing %q:\n%s", w, out)
		}
	}
}
