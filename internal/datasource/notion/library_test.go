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
	// dbs: database id → its entries (page ids, in order); each database has
	// one data source collection://<dsID(db)>.
	dbs map[string][]string
}

func dsID(db string) string { return "ds" + db[2:] }

func newWorkspaceFake(t *testing.T) *workspaceFake {
	w := &workspaceFake{f: newFakeNotion(t), pages: map[string][3]string{}, hidden: map[string]bool{}, dbs: map[string][]string{}}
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
		_, isDB := w.dbs[id]
		w.mu.Unlock()
		if !ok || hidden {
			return toolError(map[string]any{"error": map[string]any{"code": "object_not_found", "status": 404}}, "Could not find page")
		}
		if isDB {
			// The live shape: schema and views for agents, never a page.
			return toolResult(map[string]any{
				"metadata": map[string]any{"type": "database"}, "title": p[0], "url": "https://app.notion.com/p/" + id,
				"text": "<database url=\"https://app.notion.com/p/" + id + "\" inline=\"false\">\nThe title of this Database is: " + p[0] +
					"\n<data-sources>\n<data-source url=\"collection://" + dashedID(dsID(id)) + "\">\n<data-source-state>\n" +
					`{"name":"x","schema":{"Task name":{"name":"Task name","type":"title"},"Due":{"name":"Due","type":"date"}},"url":"collection://x"}` +
					"\n</data-source-state>\n<sqlite-table>\nCREATE TABLE IF NOT EXISTS \"collection://x\" (url TEXT UNIQUE)\n</sqlite-table>\n</data-source>\n</data-sources>\n<views><view url=\"view://v\">{}</view></views>\n</database>",
			})
		}
		return toolResult(map[string]any{
			"metadata": map[string]any{"type": "page"}, "title": p[0], "url": "https://www.notion.so/" + id,
			"page_last_edited_at": p[2],
			"text":                "<page url=\"https://www.notion.so/" + id + "\">\n<content>\n" + p[1] + "\n</content>\n</page>",
		})
	})
	// Rows mode of notion-query-data-sources, two rows per call to exercise
	// the cursor.
	w.f.tool(toolQueryDataSources, func(args map[string]any) map[string]any {
		w.wait()
		data, _ := args["data"].(map[string]any)
		src := fmt.Sprint(data["data_source_url"])
		start := 0
		if c, ok := data["start_cursor"].(string); ok {
			fmt.Sscan(c, &start)
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		var rows []string
		for db, entries := range w.dbs {
			if src == "collection://"+dashedID(dsID(db)) {
				rows = entries
			}
		}
		end := min(start+2, len(rows))
		var results []any
		for _, id := range rows[start:end] {
			results = append(results, map[string]any{"url": "https://app.notion.com/p/" + id, "Task name": w.pages[id][0], "Due": "2026-12-01"})
		}
		res := map[string]any{"results": results, "has_more": end < len(rows)}
		if end < len(rows) {
			res["next_cursor"] = fmt.Sprint(end)
		}
		return toolResult(res)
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

func TestLibraryMountsTreeCacheAndIncrementalSync(t *testing.T) {
	w := newWorkspaceFake(t)
	product, specs, tasks, rowA, rowB, rowC, handbook := nid(1), nid(2), nid(3), nid(4), nid(5), nid(6), nid(7)
	w.set(product, "Product", "Intro\n<page url=\"https://www.notion.so/"+specs+"\">Specs</page>", t1)
	w.set(specs, "Specs", "Version one <mention-page url=\"https://www.notion.so/"+product+"\">Product</mention-page>", t1)
	w.set(tasks, "Tasks", "", t1)
	w.set(rowA, "Book venue", "Call the venue", t1)
	w.set(rowB, "Send invites", "List", t1)
	w.set(rowC, "Order cake", "Chocolate", t1)
	w.set(handbook, "Handbook", "Welcome", t1)
	w.dbs[tasks] = []string{rowA, rowB, rowC}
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
	if err != nil || !st.Connected || len(st.Mounts) != 0 || len(st.RootIDs) != 0 || st.IntervalMinutes != 60 {
		t.Fatalf("connected state = %+v, %v", st, err)
	}
	if w.f.count("tools/list") != 0 || w.f.count(toolSearch) != 0 {
		t.Error("reading the sidebar state must not contact Notion")
	}
	// Nothing mounted: a sync reads nothing at all (no guessing from search).
	if st, err = lib.SyncNow(ctx); err != nil || st.LastSyncedAt.IsZero() {
		t.Fatalf("empty sync: %+v, %v", st, err)
	}
	if w.f.count(toolFetch)+w.f.count(toolSearch)+w.f.count(toolQueryDataSources) != 0 {
		t.Error("an empty mount list must not crawl")
	}

	// Mount a page, a whole database, and one entry of it on its own.
	st, err = lib.SetMounts(ctx, []datasource.NotionMount{
		{ID: "https://app.notion.com/p/" + product, Kind: "page", Title: "Product"},
		{ID: tasks, Kind: "database", Title: "Tasks"},
		{ID: rowC, Kind: "page", Title: "Order cake", ParentTitle: "Tasks"},
		{ID: "not an id", Kind: "page"},
		{ID: product, Kind: "page"}, // duplicate
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Mounts) != 3 || strings.Join(st.RootIDs, ",") != rowC+","+product+","+tasks || st.Mounts[2].ParentTitle != "Tasks" {
		t.Fatalf("mounts = %+v roots = %v", st.Mounts, st.RootIDs)
	}
	if n := st.Nodes[tasks]; n.Kind != "database" || !n.HasChildren || n.ChildrenLoaded || n.Cached {
		t.Errorf("a mounted database must be an expandable container: %+v", n)
	}

	// Expanding the database lists its entries (all of them, across cursors);
	// it is never cached as a page.
	st, err = lib.Expand(ctx, tasks)
	if err != nil {
		t.Fatal(err)
	}
	if n := st.Nodes[tasks]; !n.ChildrenLoaded || strings.Join(n.ChildIDs, ",") != rowA+","+rowB+","+rowC || n.Cached {
		t.Fatalf("expanded database = %+v", n)
	}
	if n := st.Nodes[rowA]; n.Kind != "page" || n.Title != "Book venue" || n.ParentID != tasks {
		t.Errorf("entry = %+v", n)
	}
	if w.f.count(toolQueryDataSources) != 2 {
		t.Errorf("rows queried %d times, want 2 (cursor followed)", w.f.count(toolQueryDataSources))
	}
	// The entry also mounted on its own is shown inside the database only.
	if strings.Contains(strings.Join(st.RootIDs, ","), rowC) {
		t.Errorf("roots = %v", st.RootIDs)
	}
	// A database never opens as a page.
	if _, err := lib.Read(ctx, tasks, false); !errors.Is(err, ErrNotAPage) {
		t.Errorf("reading a database: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, scopeDirs(t, dir)[0], "pages", tasks+".md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("database cached as a page: %v", err)
	}
	entry, err := lib.Read(ctx, rowA, false)
	if err != nil || !strings.HasPrefix(entry.Markdown, "# Book venue\n\nCall the venue") {
		t.Fatalf("entry page = %+v, %v", entry, err)
	}

	// Pages: lazy expansion once, then cached reads.
	st, err = lib.Expand(ctx, product)
	if err != nil {
		t.Fatal(err)
	}
	if n := st.Nodes[product]; !n.ChildrenLoaded || strings.Join(n.ChildIDs, ",") != specs || !n.Cached {
		t.Errorf("expanded page = %+v", n)
	}
	page, err := lib.Read(ctx, specs, false)
	if err != nil || page.FromCache || !strings.HasPrefix(page.Markdown, "# Specs\n\nVersion one [Product](https://www.notion.so/"+product+")") {
		t.Fatalf("page = %+v, %v", page, err)
	}
	if !strings.HasPrefix(page.CachePath, dir) || securefs.EnclosingGitRepo(filepath.Dir(page.CachePath)) != "" {
		t.Errorf("cache path %q", page.CachePath)
	}
	fetches := w.f.count(toolFetch)
	if again, err := lib.Read(ctx, specs, false); err != nil || !again.FromCache || w.f.count(toolFetch) != fetches {
		t.Errorf("cached read = %+v, %v", again, err)
	}
	if _, err := lib.Read(ctx, specs, true); err != nil || w.f.count(toolFetch) != fetches+1 {
		t.Errorf("forced refresh did not fetch: %v", err)
	}
	scopeDir := filepath.Dir(filepath.Dir(page.CachePath))
	index, err := os.ReadFile(filepath.Join(scopeDir, "index.json"))
	if err != nil || strings.Contains(string(index), "SECRET") || strings.Contains(string(index), "Version one") || !strings.Contains(string(index), `"mounts"`) {
		t.Errorf("index.json = %s, %v", index, err)
	}

	// Incremental sync: changed pages are refreshed, new entries appear.
	w.set(specs, "Specs v2", "Version two", t2)
	w.set(nid(8), "New task", "n", t2)
	w.mu.Lock()
	w.dbs[tasks] = append(w.dbs[tasks], nid(8))
	w.mu.Unlock()
	st, err = lib.SyncNow(ctx)
	if err != nil || st.LastError != "" {
		t.Fatalf("sync: %+v, %v", st, err)
	}
	if data, _ := os.ReadFile(page.CachePath); string(data) != "# Specs v2\n\nVersion two\n" {
		t.Errorf("changed page not refreshed: %q", data)
	}
	if n := st.Nodes[tasks]; len(n.ChildIDs) != 4 {
		t.Errorf("new database entry not listed: %+v", n.ChildIDs)
	}
	if !events.has(datasource.NotionSyncStarted) || !events.has(datasource.NotionSyncFinished) {
		t.Errorf("events = %v", events.kinds)
	}

	// Unmounting removes the subtree and its cached pages.
	st, err = lib.SetMounts(ctx, []datasource.NotionMount{{ID: tasks, Kind: "database", Title: "Tasks"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := st.Nodes[specs]; ok {
		t.Error("unmounted page still in the tree")
	}
	if _, err := os.Stat(page.CachePath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("unmounted page still cached: %v", err)
	}
	if _, ok := st.Nodes[rowA]; !ok || !st.Nodes[rowA].Cached {
		t.Error("entries of a still-mounted database must stay")
	}

	// Mounts survive a restart.
	lib2, _, _ := newTestLibrary(t, p, func(o *LibraryOptions) { o.Dir = dir })
	st2, err := lib2.State(ctx)
	if err != nil || len(st2.Mounts) != 1 || st2.Mounts[0].ID != tasks || len(st2.Nodes[tasks].ChildIDs) != 4 {
		t.Errorf("reloaded state = %+v, %v", st2, err)
	}
}

// A mounted page that Notion stops sharing loses its cached copy; the mount
// stays listed (greyed) so the user can remove it, and recovers if shared again.
func TestLibraryRevokedMountLosesCache(t *testing.T) {
	w := newWorkspaceFake(t)
	handbook := nid(2)
	w.set(handbook, "Handbook", "secret handbook", t1)
	store := newMemStore()
	w.f.connectedMCP(t, store)
	p := w.f.provider(t, store)
	lib, _, _ := newTestLibrary(t, p)
	ctx := context.Background()
	if _, err := lib.SetMounts(ctx, []datasource.NotionMount{{ID: handbook, Kind: "page", Title: "Handbook"}}); err != nil {
		t.Fatal(err)
	}
	page, err := lib.Read(ctx, handbook, false)
	if err != nil {
		t.Fatal(err)
	}
	w.mu.Lock()
	w.hidden[handbook] = true
	w.mu.Unlock()
	st, err := lib.SyncNow(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if n := st.Nodes[handbook]; !n.Inaccessible || n.Cached || len(st.Mounts) != 1 || strings.Join(st.RootIDs, ",") != handbook {
		t.Errorf("revoked mount = %+v (roots %v)", n, st.RootIDs)
	}
	if _, err := os.Stat(page.CachePath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("revoked page still cached: %v", err)
	}
	w.mu.Lock()
	w.hidden[handbook] = false
	w.mu.Unlock()
	if st, _ = lib.SyncNow(ctx); st.Nodes[handbook].Inaccessible {
		t.Error("a page shared again must recover")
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
	if err != nil || !st.Connected || len(st.Nodes) != 0 || len(st.Mounts) != 0 {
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
	store := newMemStore()
	w.f.connectedMCP(t, store)
	p := w.f.provider(t, store)
	lib, _, dir := newTestLibrary(t, p)
	ctx := context.Background()
	if _, err := lib.SetMounts(ctx, []datasource.NotionMount{{ID: nid(1), Kind: "page"}}); err != nil {
		t.Fatal(err)
	}

	gate := make(chan struct{})
	w.mu.Lock()
	w.gate = gate
	w.mu.Unlock()
	var wg sync.WaitGroup
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if st, err := lib.SyncNow(ctx); err != nil || st.LastSyncedAt.IsZero() {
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
	if n := w.f.count(toolFetch); n != 1 {
		t.Errorf("concurrent syncs fetched the mount %d times, want 1", n)
	}

	// The background loop syncs on its own while connected and stops on disconnect.
	fast, _, _ := newTestLibrary(t, p, func(o *LibraryOptions) {
		o.Dir = dir
		o.InitialDelay, o.Interval = 5*time.Millisecond, 20*time.Millisecond
	})
	fast.Start()
	for w.f.count(toolFetch) < 4 {
		if time.Now().After(deadline.Add(5 * time.Second)) {
			t.Fatalf("loop did not keep syncing: %d fetches", w.f.count(toolFetch))
		}
		time.Sleep(5 * time.Millisecond)
	}
	fast.Pause()
	time.Sleep(30 * time.Millisecond)
	paused := w.f.count(toolFetch)
	time.Sleep(80 * time.Millisecond)
	if w.f.count(toolFetch) != paused {
		t.Fatal("loop kept running after pause")
	}
	if st, err := fast.State(ctx); err != nil || !st.Connected || len(st.Mounts) != 1 || len(st.Nodes) == 0 {
		t.Fatalf("pause lost connection or cache: %+v, %v", st, err)
	}
	fast.Start()
	for w.f.count(toolFetch) == paused {
		if time.Now().After(deadline.Add(5 * time.Second)) {
			t.Fatal("sync did not resume")
		}
		time.Sleep(5 * time.Millisecond)
	}
	fast.OnDisconnected()
	time.Sleep(30 * time.Millisecond)
	settled := w.f.count(toolFetch)
	time.Sleep(80 * time.Millisecond)
	if got := w.f.count(toolFetch); got != settled {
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
	raw := `{"version":2,"rootIds":["../evil","` + nid(1) + `"],"mounts":[{"id":"../evil","kind":"page"},{"id":"` + nid(1) + `","kind":"weird"},{"id":"` + nid(3) + `","kind":"database"}],` +
		`"nodes":{"../evil":{"id":"../evil"},"` + nid(1) + `":{"id":"x","parentId":"../p","childIds":["../c","` + nid(2) + `"],"kind":"weird"},"` + nid(3) + `":{"kind":"database","cached":true}}}`
	var idx cacheIndex
	if err := json.Unmarshal([]byte(raw), &idx); err != nil {
		t.Fatal(err)
	}
	clean := sanitizeIndex(&idx)
	n := clean.Nodes[nid(1)]
	if len(clean.Nodes) != 2 || n.ID != nid(1) || n.ParentID != "" || strings.Join(n.ChildIDs, ",") != nid(2) || n.Kind != kindPage || strings.Join(clean.RootIDs, ",") != nid(1) {
		t.Errorf("sanitized index = %+v / %+v", clean, n)
	}
	if len(clean.Mounts) != 2 || clean.Mounts[0].Kind != kindPage || clean.Nodes[nid(3)].Cached {
		t.Errorf("sanitized mounts = %+v, database cached = %v", clean.Mounts, clean.Nodes[nid(3)].Cached)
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
	// An index from before mounts (roots guessed from search, a database's
	// schema cached as a page) is discarded with its pages.
	stale := filepath.Join(ok.root, nid(1), "pages", nid(9)+".md")
	if err := os.WriteFile(stale, []byte("CREATE TABLE …"), 0o600); err != nil {
		t.Fatal(err)
	}
	v1 := `{"version":1,"rootsLoaded":true,"rootIds":["` + nid(9) + `"],"nodes":{"` + nid(9) + `":{"id":"` + nid(9) + `","kind":"database","cached":true}}}`
	if err := os.WriteFile(filepath.Join(ok.root, nid(1), "index.json"), []byte(v1), 0o600); err != nil {
		t.Fatal(err)
	}
	if idx, err := ok.load(nid(1)); err != nil || len(idx.Nodes) != 0 || len(idx.Mounts) != 0 {
		t.Errorf("v1 index = %+v, %v", idx, err)
	}
	if _, err := os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("v1 page kept: %v", err)
	}
}

func TestPageMarkdown(t *testing.T) {
	cases := [][3]string{
		{"Title", "Body", "# Title\n\nBody\n"},
		{"Title", "# Title\n\nBody", "# Title\n\nBody\n"},
		{"Title", "# **Title**\n\nBody", "# **Title**\n\nBody\n"},
		{"Title", "# __Title__\n\nBody", "# __Title__\n\nBody\n"},
		{"Title", "# **Overview**", "# Title\n\n# **Overview**\n"},
		{"Title", "## Title", "# Title\n\n## Title\n"},
		{"Title", "", "# Title\n"},
		{"", "Body", "Body\n"},
	}
	for _, c := range cases {
		if got := pageMarkdown(c[0], c[1]); got != c[2] {
			t.Errorf("pageMarkdown(%q, %q) = %q, want %q", c[0], c[1], got, c[2])
		}
	}
}
