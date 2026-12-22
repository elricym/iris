package notion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"iris/internal/datasource"
	"iris/internal/securefs"
)

// workspaceFake is a mutable Notion workspace behind the MCP fake.
type workspaceFake struct {
	f  *fakeNotion
	mu sync.Mutex
	// pages: id → title, content, edited (RFC 3339)
	pages  map[string][3]string
	roots  []string
	gate   chan struct{} // when set, search and fetch wait for it
	hidden map[string]bool
}

func newWorkspaceFake(t *testing.T) *workspaceFake {
	w := &workspaceFake{f: newFakeNotion(t), pages: map[string][3]string{}, hidden: map[string]bool{}}
	w.f.tool(toolSearch, func(map[string]any) map[string]any {
		w.wait()
		w.mu.Lock()
		defer w.mu.Unlock()
		var results []any
		for _, id := range w.roots {
			p := w.pages[id]
			results = append(results, map[string]any{"id": id, "title": p[0], "type": "page", "path": "Acme › " + p[0], "timestamp": p[2], "url": "https://app.notion.com/p/" + id})
		}
		return toolResult(map[string]any{"results": results})
	})
	w.f.tool(toolFetch, func(args map[string]any) map[string]any {
		w.wait()
		id, _ := NormalizeID(fmt.Sprint(args["id"]))
		w.mu.Lock()
		p, ok := w.pages[id]
		hidden := w.hidden[id]
		w.mu.Unlock()
		if !ok || hidden {
			return toolError(map[string]any{"error": map[string]any{"code": "object_not_found", "status": 404}}, "Could not find page")
		}
		return toolResult(map[string]any{
			"metadata": map[string]any{"type": "page"}, "title": p[0], "url": "https://www.notion.so/" + id,
			"page_last_edited_at": p[2],
			"text":                "<page url=\"https://www.notion.so/" + id + "\">\n<content>\n" + p[1] + "\n</content>\n</page>",
		})
	})
	return w
}

func (w *workspaceFake) wait() {
	w.mu.Lock()
	g := w.gate
	w.mu.Unlock()
	if g != nil {
		<-g
	}
}

func (w *workspaceFake) set(id, title, content, edited string) {
	w.mu.Lock()
	w.pages[id] = [3]string{title, content, edited}
	w.mu.Unlock()
}

type eventLog struct {
	mu     sync.Mutex
	kinds  []string
	scopes []string
}

func (e *eventLog) add(ev datasource.NotionSyncEvent) {
	e.mu.Lock()
	e.kinds = append(e.kinds, ev.Kind)
	if ev.ScopeKey != ev.State.ScopeKey {
		e.scopes = append(e.scopes, "MISMATCH")
	}
	e.scopes = append(e.scopes, ev.ScopeKey)
	e.mu.Unlock()
}

func (e *eventLog) hasScope(key string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, k := range e.scopes {
		if k == key {
			return true
		}
	}
	return false
}

func (e *eventLog) has(kind string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, k := range e.kinds {
		if k == kind {
			return true
		}
	}
	return false
}

func newTestLibrary(t *testing.T, p *Provider, mutate ...func(*LibraryOptions)) (*Library, *eventLog, string) {
	t.Helper()
	dir := filepath.Join(realTempDir(t), "sources", "notion")
	events := &eventLog{}
	opts := LibraryOptions{Dir: dir, Interval: time.Hour, InitialDelay: time.Hour, OnChange: events.add}
	for _, m := range mutate {
		m(&opts)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	lib, err := NewLibrary(ctx, p, opts)
	if err != nil {
		t.Fatal(err)
	}
	return lib, events, dir
}

const (
	t1 = "2026-12-19T08:30:00.000Z"
	t2 = "2026-12-21T09:00:00.000Z"
)

func scopeDirs(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

func TestLibraryLazyTreeCacheAndIncrementalSync(t *testing.T) {
	w := newWorkspaceFake(t)
	product, handbook, specs := nid(1), nid(2), nid(3)
	w.set(product, "Product", "Intro\n<page url=\"https://www.notion.so/"+specs+"\">Specs</page>", t1)
	w.set(handbook, "Handbook", "Welcome", t1)
	w.set(specs, "Specs", "Version one <mention-page url=\"https://www.notion.so/"+product+"\">Product</mention-page>", t1)
	w.roots = []string{product, handbook}
	store := newMemStore()
	p := w.f.provider(t, store)
	lib, events, dir := newTestLibrary(t, p)
	ctx := context.Background()

	st, err := lib.State(ctx)
	if err != nil || st.Connected {
		t.Fatalf("before connecting: %+v, %v", st, err)
	}
	w.f.connectedMCP(t, store)
	st, err = lib.State(ctx)
	if err != nil || !st.Connected || st.RootsLoaded || st.IntervalMinutes != 60 {
		t.Fatalf("connected state = %+v, %v", st, err)
	}
	if w.f.count("tools/list") != 0 || w.f.count(toolSearch) != 0 {
		t.Error("reading the sidebar state must not contact Notion")
	}

	st, err = lib.SyncNow(ctx)
	if err != nil || st.LastError != "" {
		t.Fatalf("sync: %+v, %v", st, err)
	}
	if !st.RootsLoaded || strings.Join(st.RootIDs, ",") != handbook+","+product || st.LastSyncedAt.IsZero() || st.Syncing {
		t.Fatalf("roots after sync = %+v", st)
	}
	if n := st.Nodes[product]; n.Title != "Product" || !n.HasChildren || n.ChildrenLoaded || n.Cached {
		t.Errorf("root node = %+v", n)
	}
	if w.f.count(toolFetch) != 0 {
		t.Errorf("the first sync must not crawl: %d fetches", w.f.count(toolFetch))
	}
	if !events.has(datasource.NotionSyncStarted) || !events.has(datasource.NotionSyncFinished) {
		t.Errorf("events = %v", events.kinds)
	}

	// Lazy expansion: one fetch, then served from the cache.
	st, err = lib.Expand(ctx, "https://app.notion.com/p/"+product)
	if err != nil {
		t.Fatal(err)
	}
	if n := st.Nodes[product]; !n.ChildrenLoaded || strings.Join(n.ChildIDs, ",") != specs || !n.Cached {
		t.Errorf("expanded node = %+v", n)
	}
	if n := st.Nodes[specs]; n.ParentID != product || n.Title != "Specs" || n.ChildrenLoaded {
		t.Errorf("child node = %+v", n)
	}
	if _, err := lib.Expand(ctx, product); err != nil || w.f.count(toolFetch) != 1 {
		t.Errorf("second expand fetched again: %d, %v", w.f.count(toolFetch), err)
	}

	// Reading caches the page outside any repository; a second read is local.
	page, err := lib.Read(ctx, specs, false)
	if err != nil {
		t.Fatal(err)
	}
	if page.FromCache || !strings.HasPrefix(page.Markdown, "# Specs\n\nVersion one [Product](https://www.notion.so/"+product+")") || page.Title != "Specs" {
		t.Errorf("page = %+v", page)
	}
	if !strings.HasPrefix(page.CachePath, dir) || securefs.EnclosingGitRepo(filepath.Dir(page.CachePath)) != "" {
		t.Errorf("cache path %q", page.CachePath)
	}
	if data, err := os.ReadFile(page.CachePath); err != nil || string(data) != page.Markdown {
		t.Errorf("cached file = %q, %v", data, err)
	}
	fetches := w.f.count(toolFetch)
	again, err := lib.Read(ctx, specs, false)
	if err != nil || !again.FromCache || again.Markdown != page.Markdown || w.f.count(toolFetch) != fetches {
		t.Errorf("cached read = %+v, %v (fetches %d→%d)", again, err, fetches, w.f.count(toolFetch))
	}
	if _, err := lib.Read(ctx, specs, true); err != nil || w.f.count(toolFetch) != fetches+1 {
		t.Errorf("forced refresh did not fetch: %v", err)
	}

	// Nothing secret is cached, and directories are private.
	scopeDir := filepath.Dir(filepath.Dir(page.CachePath))
	index, err := os.ReadFile(filepath.Join(scopeDir, "index.json"))
	if err != nil || strings.Contains(string(index), "SECRET") || strings.Contains(string(index), "Version one") {
		t.Errorf("index.json = %s, %v", index, err)
	}
	if fi, err := os.Stat(scopeDir); err != nil || securefs.POSIXPermissions && fi.Mode().Perm() != 0o700 {
		t.Errorf("scope dir mode: %v, %v", fi.Mode(), err)
	}

	// Incremental sync: the unchanged root is skipped; tracked pages are re-read.
	before := w.f.count(toolFetch)
	if _, err := lib.SyncNow(ctx); err != nil {
		t.Fatal(err)
	}
	if got := w.f.count(toolFetch) - before; got != 1 { // specs only: product's listed edit time matches
		t.Errorf("incremental sync fetched %d pages, want 1", got)
	}
	w.set(specs, "Specs v2", "Version two", t2)
	if _, err := lib.SyncNow(ctx); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(page.CachePath); string(data) != "# Specs v2\n\nVersion two\n" {
		t.Errorf("changed page not refreshed: %q", data)
	}
	// A page that is no longer shared loses its cached copy.
	w.mu.Lock()
	w.hidden[specs] = true
	w.mu.Unlock()
	st, err = lib.SyncNow(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if n := st.Nodes[specs]; !n.Inaccessible || n.Cached {
		t.Errorf("unshared page = %+v", n)
	}
	if _, err := os.Stat(page.CachePath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("unshared page still cached: %v", err)
	}
	if _, err := lib.Read(ctx, specs, true); !errors.Is(err, ErrInaccessible) {
		t.Errorf("reading an unshared page: %v", err)
	}

	// The index survives a restart.
	lib2, _, _ := newTestLibrary(t, p, func(o *LibraryOptions) { o.Dir = dir })
	st2, err := lib2.State(ctx)
	if err != nil || len(st2.RootIDs) != 2 || !st2.Nodes[product].Cached || st2.WorkspaceName != st.WorkspaceName {
		t.Errorf("reloaded state = %+v, %v", st2, err)
	}
}

func TestLibraryDisconnectAndAccountSwitchNeverShowStalePages(t *testing.T) {
	w := newWorkspaceFake(t)
	product := nid(1)
	w.set(product, "Product", "Secret roadmap", t1)
	w.roots = []string{product}
	store := newMemStore()
	w.f.connectedMCP(t, store)
	p := w.f.provider(t, store)
	lib, events, dir := newTestLibrary(t, p)
	ctx := context.Background()

	// Leftovers of another account are removed as soon as a scope is active.
	stray := filepath.Join(dir, nid(999))
	if err := os.MkdirAll(stray, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.Read(ctx, product, false); err != nil {
		t.Fatal(err)
	}
	if got := scopeDirs(t, dir); len(got) != 1 || got[0] == nid(999) {
		t.Fatalf("scopes = %v", got)
	}
	first := scopeDirs(t, dir)[0]
	st0, _ := lib.State(ctx)
	if st0.ScopeKey == "" || strings.Contains(first, st0.ScopeKey) || strings.Contains(st0.ScopeKey, first) {
		t.Errorf("scope key %q must be opaque and set (scope dir %s)", st0.ScopeKey, first)
	}
	if again, _ := lib.State(ctx); again.ScopeKey != st0.ScopeKey {
		t.Errorf("scope key changed without a new connection: %q → %q", st0.ScopeKey, again.ScopeKey)
	}

	// Another sign-in (new authorization) gets a fresh, empty scope.
	g := w.f.testGrant()
	g.GrantID = "second-sign-in"
	gs := datasource.GrantStore{Store: store, Key: mcpCredentialKey, LockDir: realTempDir(t)}
	if err := gs.Save(ctx, g); err != nil {
		t.Fatal(err)
	}
	st, err := lib.State(ctx)
	if err != nil || !st.Connected || len(st.Nodes) != 0 || st.RootsLoaded {
		t.Fatalf("new account must start empty: %+v, %v", st, err)
	}
	if st.ScopeKey == "" || st.ScopeKey == st0.ScopeKey {
		t.Errorf("re-login into another account must change the scope key while connected: %q → %q", st0.ScopeKey, st.ScopeKey)
	}
	if !events.hasScope(st.ScopeKey) {
		t.Error("sync events must carry the new scope key")
	}
	if got := scopeDirs(t, dir); len(got) != 1 || got[0] == first {
		t.Errorf("old account's cache kept: %v", got)
	}

	// A read in flight when Notion is disconnected stores nothing.
	gate := make(chan struct{})
	w.mu.Lock()
	w.gate = gate
	w.mu.Unlock()
	done := make(chan error, 1)
	go func() {
		_, err := lib.Read(ctx, product, true)
		done <- err
	}()
	for w.f.count(toolFetch) < 2 {
		time.Sleep(5 * time.Millisecond)
	}
	if _, err := p.Disconnect(ctx); err != nil {
		t.Fatal(err)
	}
	lib.OnDisconnected()
	close(gate)
	if err := <-done; err == nil {
		t.Error("a read that outlived the connection must fail")
	}
	if got := scopeDirs(t, dir); len(got) != 0 {
		t.Errorf("cache left after disconnect: %v", got)
	}
	st, _ = lib.State(ctx)
	if st.Connected || len(st.Nodes) != 0 || len(st.RootIDs) != 0 || st.ScopeKey != "" {
		t.Errorf("state after disconnect = %+v", st)
	}
	if !events.has(datasource.NotionSyncDisconnected) {
		t.Errorf("events = %v", events.kinds)
	}
	if _, err := lib.SyncNow(ctx); !errors.Is(err, ErrNotConnected) {
		t.Errorf("sync while disconnected: %v", err)
	}
}

func TestLibrarySyncIsDeduplicatedAndLoopFollowsConnection(t *testing.T) {
	w := newWorkspaceFake(t)
	w.set(nid(1), "Product", "x", t1)
	w.roots = []string{nid(1)}
	store := newMemStore()
	w.f.connectedMCP(t, store)
	p := w.f.provider(t, store)
	lib, _, _ := newTestLibrary(t, p)
	ctx := context.Background()

	gate := make(chan struct{})
	w.mu.Lock()
	w.gate = gate
	w.mu.Unlock()
	var wg sync.WaitGroup
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if st, err := lib.SyncNow(ctx); err != nil || !st.RootsLoaded {
				t.Errorf("sync = %+v, %v", st, err)
			}
		}()
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if st := lib.snapshot(); st.Syncing {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("sync did not start")
		}
		time.Sleep(2 * time.Millisecond)
	}
	time.Sleep(20 * time.Millisecond)
	close(gate)
	wg.Wait()
	if n := w.f.count(toolSearch); n != 1 {
		t.Errorf("concurrent syncs ran %d root listings, want 1", n)
	}

	// The background loop syncs on its own while connected and stops on disconnect.
	fast, _, _ := newTestLibrary(t, p, func(o *LibraryOptions) {
		o.InitialDelay, o.Interval = 5*time.Millisecond, 20*time.Millisecond
	})
	fast.Start()
	for w.f.count(toolSearch) < 4 {
		if time.Now().After(deadline.Add(5 * time.Second)) {
			t.Fatalf("loop did not keep syncing: %d searches", w.f.count(toolSearch))
		}
		time.Sleep(5 * time.Millisecond)
	}
	fast.OnDisconnected()
	time.Sleep(30 * time.Millisecond)
	settled := w.f.count(toolSearch)
	time.Sleep(80 * time.Millisecond)
	if got := w.f.count(toolSearch); got != settled {
		t.Errorf("loop kept running after disconnect: %d → %d", settled, got)
	}
}

func TestCacheSafety(t *testing.T) {
	// Never inside a Git work tree.
	repo := realTempDir(t)
	if err := os.Mkdir(filepath.Join(repo, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}
	c := &diskCache{root: filepath.Join(repo, "cache")}
	if _, err := c.prepare(nid(1)); !errors.Is(err, securefs.ErrInsecurePath) {
		t.Errorf("cache inside a repository: %v", err)
	}
	// Scopes and page ids are validated before they become paths.
	ok := &diskCache{root: filepath.Join(realTempDir(t), "cache")}
	if _, err := ok.scopeDir("../x"); err == nil {
		t.Error("scope traversal accepted")
	}
	if _, err := ok.pagePath(nid(1), "../../etc/passwd"); err == nil {
		t.Error("page traversal accepted")
	}
	raw := `{"version":1,"rootIds":["../evil","` + nid(1) + `"],"nodes":{"../evil":{"id":"../evil"},"` + nid(1) + `":{"id":"x","parentId":"../p","childIds":["../c","` + nid(2) + `"],"kind":"weird"}}}`
	var idx cacheIndex
	if err := json.Unmarshal([]byte(raw), &idx); err != nil {
		t.Fatal(err)
	}
	clean := sanitizeIndex(&idx)
	n := clean.Nodes[nid(1)]
	if len(clean.Nodes) != 1 || n.ID != nid(1) || n.ParentID != "" || strings.Join(n.ChildIDs, ",") != nid(2) || n.Kind != kindPage || strings.Join(clean.RootIDs, ",") != nid(1) {
		t.Errorf("sanitized index = %+v / %+v", clean, n)
	}
	// A damaged index is an empty one.
	if _, err := ok.prepare(nid(1)); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ok.root, nid(1), "index.json"), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if idx, err := ok.load(nid(1)); err != nil || len(idx.Nodes) != 0 {
		t.Errorf("damaged index = %+v, %v", idx, err)
	}
}

func TestPageMarkdown(t *testing.T) {
	cases := [][3]string{
		{"Title", "Body", "# Title\n\nBody\n"},
		{"Title", "# Title\n\nBody", "# Title\n\nBody\n"},
		{"Title", "", "# Title\n"},
		{"", "Body", "Body\n"},
	}
	for _, c := range cases {
		if got := pageMarkdown(c[0], c[1]); got != c[2] {
			t.Errorf("pageMarkdown(%q, %q) = %q, want %q", c[0], c[1], got, c[2])
		}
	}
}

// Regression: a cached root that stops appearing in the (sampled) root
// listing is re-verified instead of being skipped on an earlier listing's
// timestamp, so an unshared page loses its cached copy.
func TestLibraryReverifiesRootsMissingFromListing(t *testing.T) {
	w := newWorkspaceFake(t)
	product, handbook, notes := nid(1), nid(2), nid(3)
	w.set(product, "Product", "p", t1)
	w.set(handbook, "Handbook", "secret handbook", t1)
	w.set(notes, "Notes", "n", t1)
	w.roots = []string{product, handbook, notes}
	store := newMemStore()
	w.f.connectedMCP(t, store)
	p := w.f.provider(t, store)
	lib, _, _ := newTestLibrary(t, p)
	ctx := context.Background()

	if _, err := lib.SyncNow(ctx); err != nil {
		t.Fatal(err)
	}
	page, err := lib.Read(ctx, handbook, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lib.Read(ctx, notes, false); err != nil {
		t.Fatal(err)
	}
	// Listed with an unchanged edit time: skipped, as before.
	before := w.f.count(toolFetch)
	if _, err := lib.SyncNow(ctx); err != nil {
		t.Fatal(err)
	}
	if got := w.f.count(toolFetch) - before; got != 0 {
		t.Errorf("unchanged listed roots were re-read %d times", got)
	}

	// Handbook is unshared (gone from the listing, 404 on fetch); notes only
	// drops out of the sample but is still readable.
	w.mu.Lock()
	w.roots = []string{product}
	w.hidden[handbook] = true
	w.mu.Unlock()
	before = w.f.count(toolFetch)
	st, err := lib.SyncNow(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if got := w.f.count(toolFetch) - before; got != 2 {
		t.Errorf("unlisted roots verified with %d fetches, want 2", got)
	}
	if _, ok := st.Nodes[handbook]; ok || strings.Contains(strings.Join(st.RootIDs, ","), handbook) {
		t.Errorf("unshared root still in the tree: %+v", st.RootIDs)
	}
	if _, err := os.Stat(page.CachePath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("unshared root still cached: %v", err)
	}
	if n, ok := st.Nodes[notes]; !ok || !n.Cached || !strings.Contains(strings.Join(st.RootIDs, ","), notes) {
		t.Errorf("a readable root that left the sample must stay: %+v", st.RootIDs)
	}
}
