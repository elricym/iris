package notion

import (
	"context"
	"strings"
	"testing"
)

func TestExportNodeReadsPagesAndDatabaseEntriesWithoutTouchingTheCache(t *testing.T) {
	w := newWorkspaceFake(t)
	product, specs, tasks, rowA, rowB, gone := nid(1), nid(2), nid(3), nid(4), nid(5), nid(6)
	w.set(product, "Product", "Intro ![chart](https://files.example.com/a.png)\n<page url=\"https://www.notion.so/"+specs+"\">Specs</page>", t1)
	w.set(specs, "Specs", "Version one", t1)
	w.set(tasks, "Tasks", "", t1)
	w.set(rowA, "Book venue", "Call the venue", t1)
	w.set(rowB, "Send invites", "List", t1)
	w.dbs[tasks] = []string{rowA, rowB}
	store := newMemStore()
	p := w.f.provider(t, store)
	lib, _, dir := newTestLibrary(t, p)
	ctx := context.Background()

	if _, err := lib.ExportNode(ctx, product); err == nil {
		t.Fatal("exporting while disconnected must fail")
	}
	w.f.connectedMCP(t, store)

	page, err := lib.ExportNode(ctx, "https://app.notion.com/p/"+product)
	if err != nil {
		t.Fatal(err)
	}
	if page.Kind != "page" || page.Title != "Product" || !strings.HasPrefix(page.Markdown, "# Product\n") || !strings.Contains(page.Markdown, "https://files.example.com/a.png") {
		t.Fatalf("page = %+v", page)
	}
	if len(page.Children) != 1 || page.Children[0].ID != specs || page.Children[0].Kind != "page" {
		t.Fatalf("page children = %+v", page.Children)
	}

	db, err := lib.ExportNode(ctx, tasks)
	if err != nil {
		t.Fatal(err)
	}
	if db.Kind != "database" || db.Markdown != "" {
		t.Fatalf("a database must never come back as a page: %+v", db)
	}
	if len(db.Children) != 2 || db.Children[0].ID != rowA || db.Children[1].ID != rowB {
		t.Fatalf("database entries = %+v", db.Children)
	}

	_, err = lib.ExportNode(ctx, gone)
	if err == nil || !IsInaccessible(err) {
		t.Fatalf("missing page: %v", err)
	}

	// The import reads fresh from Notion and leaves the sidebar mirror alone.
	st, err := lib.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Nodes) != 0 || len(st.RootIDs) != 0 {
		t.Fatalf("export must not add nodes to the sidebar cache: %+v", st.Nodes)
	}
	_ = dir
}
