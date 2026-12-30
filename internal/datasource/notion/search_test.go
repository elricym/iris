package notion

import (
	"context"
	"strings"
	"testing"

	"iris/internal/datasource"
)

func docsByID(docs []SearchDoc) map[string]SearchDoc {
	out := map[string]SearchDoc{}
	for _, d := range docs {
		out[d.ID] = d
	}
	return out
}

func TestCachedPageTitleInPreviewAndSearch(t *testing.T) {
	ctx := context.Background()
	w := newWorkspaceFake(t)
	id := nid(1)
	const body = "# **Report**\n\n# Overview\n\nText.\n"
	w.set(id, "Report", body, t1)
	store := newMemStore()
	lib, _, _ := newTestLibrary(t, w.f.provider(t, store))
	w.f.connectedMCP(t, store)
	if _, err := lib.SetMounts(ctx, []datasource.NotionMount{{ID: id, Kind: "page", Title: "Report"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.Read(ctx, id, false); err != nil {
		t.Fatal(err)
	}
	// Simulate the plain title prepended by an older Iris build.
	if _, err := lib.cache.writePage(lib.scope, id, "# Report\n\n"+body); err != nil {
		t.Fatal(err)
	}
	page, err := lib.Read(ctx, id, false)
	if err != nil || !page.FromCache || page.Markdown != body {
		t.Fatalf("cached preview = %q, %v", page.Markdown, err)
	}
	docs, _ := lib.SearchDocs(ctx)
	if len(docs) != 1 || docs[0].Load == nil {
		t.Fatal("missing cached page")
	}
	if md, ok := docs[0].Load(); !ok || md != page.Markdown {
		t.Fatalf("search = %q, want preview text", md)
	}
}

func TestLibrarySearchDocsListsMountedAccessiblePages(t *testing.T) {
	w := newWorkspaceFake(t)
	product, specs, tasks, rowA, rowB, handbook, secret := nid(1), nid(2), nid(3), nid(4), nid(5), nid(6), nid(7)
	w.set(product, "Product", "Intro\n<page url=\"https://www.notion.so/"+specs+"\">Specs</page>", t1)
	w.set(specs, "Specs", "Rotation plan for tokens", t1)
	w.set(tasks, "Tasks", "", t1)
	w.set(rowA, "Book venue", "Call the venue", t1)
	w.set(rowB, "Send invites", "List", t1)
	w.set(handbook, "", "Welcome", t1)
	w.set(secret, "Secret", "classified", t1)
	w.dbs[tasks] = []string{rowA, rowB}
	store := newMemStore()
	p := w.f.provider(t, store)
	lib, _, _ := newTestLibrary(t, p)
	ctx := context.Background()

	// Not connected: nothing, and nothing current.
	if docs, current := lib.SearchDocs(ctx); len(docs) != 0 || current() {
		t.Fatalf("disconnected: %d docs, current %v", len(docs), current())
	}

	w.f.connectedMCP(t, store)
	if _, err := lib.SetMounts(ctx, []datasource.NotionMount{
		{ID: product, Kind: "page", Title: "Product"},
		{ID: tasks, Kind: "database", Title: "Tasks"},
		{ID: rowB, Kind: "page", Title: "Send invites", ParentTitle: "Tasks"},
		{ID: handbook, Kind: "page"},
		{ID: secret, Kind: "page", Title: "Secret"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.Expand(ctx, product); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.Read(ctx, specs, false); err != nil {
		t.Fatal(err)
	}
	// A mount Notion stops sharing is greyed in the sidebar and never searched.
	if _, err := lib.Read(ctx, secret, false); err != nil {
		t.Fatal(err)
	}
	w.mu.Lock()
	w.hidden[secret] = true
	w.mu.Unlock()
	if _, err := lib.SyncNow(ctx); err != nil {
		t.Fatal(err)
	}

	docs, current := lib.SearchDocs(ctx)
	if !current() {
		t.Fatal("fresh list must be current")
	}
	got := docsByID(docs)
	if _, ok := got[tasks]; ok {
		t.Error("a database container must not be a search document")
	}
	if _, ok := got[secret]; ok {
		t.Error("an inaccessible page must not be searched")
	}
	if d, ok := got[rowB]; !ok || strings.Join(d.Path, "/") != "Tasks" || d.Load != nil {
		t.Errorf("entry mounted on its own (database not expanded) = %+v", d)
	}
	if d, ok := got[handbook]; !ok || d.Title != "无标题" {
		t.Errorf("untitled mount = %+v", d)
	}
	d, ok := got[specs]
	if !ok || d.Title != "Specs" || strings.Join(d.Path, "/") != "Product" || d.Load == nil {
		t.Fatalf("cached subpage = %+v", d)
	}
	if md, ok := d.Load(); !ok || !strings.Contains(md, "Rotation plan for tokens") {
		t.Errorf("cached markdown = %q, %v", md, ok)
	}

	// Expanding the database lists its entries under it; the entry also
	// mounted alone appears once, inside the database.
	if _, err := lib.Expand(ctx, tasks); err != nil {
		t.Fatal(err)
	}
	docs, _ = lib.SearchDocs(ctx)
	got = docsByID(docs)
	count := 0
	for _, x := range docs {
		if x.ID == rowB {
			count++
		}
	}
	if count != 1 || strings.Join(got[rowA].Path, "/") != "Tasks" || strings.Join(got[rowB].Path, "/") != "Tasks" {
		t.Errorf("database entries = %+v (rowB listed %d times)", docs, count)
	}

	// Unmounting removes the pages from search.
	if _, err := lib.SetMounts(ctx, []datasource.NotionMount{{ID: tasks, Kind: "database", Title: "Tasks"}}); err != nil {
		t.Fatal(err)
	}
	docs, _ = lib.SearchDocs(ctx)
	got = docsByID(docs)
	if _, ok := got[specs]; ok {
		t.Error("an unmounted page is still searched")
	}
	if _, ok := got[product]; ok {
		t.Error("an unmounted mount is still searched")
	}
	if _, ok := got[rowA]; !ok {
		t.Error("entries of a mounted database must stay searchable")
	}
}

func TestLibrarySearchDocsFollowConnection(t *testing.T) {
	w := newWorkspaceFake(t)
	product := nid(1)
	w.set(product, "Product", "Secret roadmap", t1)
	store := newMemStore()
	w.f.connectedMCP(t, store)
	p := w.f.provider(t, store)
	lib, _, _ := newTestLibrary(t, p)
	ctx := context.Background()
	if _, err := lib.SetMounts(ctx, []datasource.NotionMount{{ID: product, Kind: "page", Title: "Product"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.Read(ctx, product, false); err != nil {
		t.Fatal(err)
	}
	docs, current := lib.SearchDocs(ctx)
	if len(docs) != 1 || docs[0].Load == nil {
		t.Fatalf("docs = %+v", docs)
	}
	load := docs[0].Load

	// Another sign-in: the previous list is stale, its pages no longer load,
	// and the new account starts with nothing to search.
	g := w.f.testGrant()
	g.GrantID = "second-sign-in"
	gs := datasource.GrantStore{Store: store, Key: mcpCredentialKey, LockDir: realTempDir(t)}
	if err := gs.Save(ctx, g); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.State(ctx); err != nil {
		t.Fatal(err)
	}
	if current() {
		t.Error("a list taken under the previous account must not be current")
	}
	if md, ok := load(); ok || md != "" {
		t.Errorf("previous account's page still loads: %q", md)
	}
	if docs, cur := lib.SearchDocs(ctx); len(docs) != 0 || !cur() {
		t.Errorf("new account: %+v", docs)
	}

	// Disconnecting: nothing to search.
	lib.OnDisconnected()
	if docs, cur := lib.SearchDocs(ctx); len(docs) != 0 || cur() {
		t.Errorf("after disconnect: %+v, current %v", docs, cur())
	}
}
