package notion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// liveDatabaseText mirrors what mcp.notion.com returns for a database (shape
// checked against a real workspace; names here are made up).
func liveDatabaseText(db string, sources ...string) string {
	var b strings.Builder
	b.WriteString(`<database url="https://app.notion.com/p/` + db + `" inline="false" icon="/images/x.svg">` + "\nThe title of this Database is: Tasks\n<ancestor-path></ancestor-path>\n<data-sources>\n")
	for i, s := range sources {
		title := "Task name"
		if i > 0 {
			title = "Name"
		}
		b.WriteString(`<data-source url="collection://` + s + `">` + "\nThe title of this Data Source is: Tasks\n<data-source-state>\n")
		b.WriteString(`{"name":"Tasks","schema":{"":{"name":"","type":"status"},"` + title + `":{"name":"` + title + `","type":"title"},"Due":{"name":"Due","type":"date"}},"url":"collection://` + s + `"}`)
		b.WriteString("\n</data-source-state>\n<sqlite-table>\nCREATE TABLE IF NOT EXISTS \"collection://" + s + "\" (\n\turl TEXT UNIQUE\n)\n</sqlite-table>\n</data-source>\n")
	}
	b.WriteString("</data-sources>\n<views>\n<view url=\"view://abc\">\n{\"name\":\"All\"}\n</view>\n</views>\n</database>")
	return b.String()
}

func TestParseDataSources(t *testing.T) {
	ds := parseDataSources(liveDatabaseText(nid(1), dashedID(nid(10)), dashedID(nid(11)), dashedID(nid(10))))
	if len(ds) != 2 || ds[0].URL != "collection://"+dashedID(nid(10)) || ds[0].TitleProp != "Task name" || ds[1].TitleProp != "Name" {
		t.Errorf("data sources = %+v", ds)
	}
	// Self-closing tags (no state) still name the source.
	if ds := parseDataSources(`<data-sources><data-source url="collection://` + nid(5) + `"/></data-sources>`); len(ds) != 1 || ds[0].TitleProp != "" {
		t.Errorf("self-closing = %+v", ds)
	}
}

func TestMCPDatabaseIsAContainerNotAPage(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	db, ds := nid(1), dashedID(nid(10))
	f.tool(toolFetch, func(map[string]any) map[string]any {
		return toolResult(map[string]any{"metadata": map[string]any{"type": "database"}, "title": "Tasks", "url": "https://app.notion.com/p/" + db, "text": liveDatabaseText(db, ds)})
	})
	var mu sync.Mutex
	var scoped []map[string]any
	f.tool(toolSearch, func(args map[string]any) map[string]any {
		mu.Lock()
		scoped = append(scoped, args)
		mu.Unlock()
		return toolResult(map[string]any{"results": []any{
			map[string]any{"id": nid(2), "title": "Row one", "type": "page", "url": "https://app.notion.com/p/" + nid(2), "parent_data_source_url": "collection://" + ds},
			map[string]any{"id": nid(3), "title": "Row two", "type": "page", "url": "https://app.notion.com/p/" + nid(3), "parent_data_source_url": "collection://" + ds},
		}})
	})
	f.toolSchema(toolSearch, "query", "query_type", "data_source_url", "page_size")
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)
	ctx := context.Background()

	if _, err := p.FetchPage(ctx, db); !errors.Is(err, ErrNotAPage) {
		t.Errorf("fetching a database as a page: %v", err)
	}
	// Without notion-query-data-sources, entries come from a search scoped
	// to the data source.
	items, truncated, err := p.DatabaseEntries(ctx, db)
	if err != nil || truncated {
		t.Fatalf("entries = %+v, %v, %v", items, truncated, err)
	}
	if itemTitles(items) != "Row one|Row two" || items[0].Kind != kindPage || items[0].ParentID != db {
		t.Errorf("entries = %+v", items)
	}
	mu.Lock()
	if len(scoped) != 1 || scoped[0]["data_source_url"] != "collection://"+ds || scoped[0]["page_size"] != float64(50) || scoped[0]["query"] != "" {
		t.Errorf("scoped search args = %+v", scoped)
	}
	mu.Unlock()

	// A refresh of a database lists entries and never carries a page.
	snap, _, err := p.refreshNode(ctx, db, time.Time{}, refreshWant{children: true, content: true})
	if err != nil || snap.Page != nil || !snap.ChildrenKnown || len(snap.Children) != 2 || snap.Item.Kind != kindDatabase {
		t.Errorf("database refresh = %+v, %v", snap, err)
	}
	// Entries of an entry list are pages, even if the search says otherwise.
	if _, _, err := p.DatabaseEntries(ctx, "not-an-id"); err == nil {
		t.Error("invalid id accepted")
	}
}

func TestMCPBrowseListsPagesDatabasesAndEntries(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	var mu sync.Mutex
	var sources []string
	f.tool(toolListPages, func(args map[string]any) map[string]any {
		mu.Lock()
		sources = append(sources, fmt.Sprint(args["source"]))
		mu.Unlock()
		if args["source"] == "favorites" {
			return toolResult(map[string]any{"results": []any{}})
		}
		return toolResult(map[string]any{"results": []any{
			map[string]any{"title": "Private plan", "type": "page", "url": "https://app.notion.com/p/" + nid(1), "icon": "📄"},
			map[string]any{"title": "Task row", "type": "page", "url": "https://app.notion.com/p/" + nid(2), "parent_data_source_url": "collection://" + dashedID(nid(9))},
		}, "nextCursor": "c1"})
	})
	f.toolSchema(toolListPages, "source", "limit", "cursor")
	var searches []map[string]any
	f.tool(toolSearch, func(args map[string]any) map[string]any {
		mu.Lock()
		searches = append(searches, args)
		mu.Unlock()
		return toolResult(map[string]any{"results": []any{
			map[string]any{"id": nid(3), "title": "Tasks", "type": "database", "url": "https://www.notion.so/" + nid(3)},
			map[string]any{"id": nid(1), "title": "Private plan", "type": "page"},
		}})
	})
	f.toolSchema(toolSearch, "query", "query_type", "page_size")
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)

	items, err := p.Browse(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if itemTitles(items) != "Private plan|Task row|Tasks" || items[1].ParentID != nid(9) || items[2].Kind != kindDatabase {
		t.Errorf("default list = %+v", items)
	}
	mu.Lock()
	if strings.Join(sources, ",") != "favorites,private,recent" || len(searches) != 1 || searches[0]["page_size"] != float64(50) {
		t.Errorf("list-pages sources %v, searches %+v", sources, searches)
	}
	mu.Unlock()

	// A query only searches.
	if _, err := p.Browse(context.Background(), " plan "); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	if len(sources) != 3 || searches[1]["query"] != "plan" {
		t.Errorf("query browse: sources %v, search %+v", sources, searches[1])
	}
	mu.Unlock()
}

func TestMCPDatabaseRowsFollowCursorAndTitleProperty(t *testing.T) {
	w := newWorkspaceFake(t)
	db := nid(1)
	w.set(db, "Tasks", "", t1)
	for i := 2; i <= 6; i++ {
		w.set(nid(i), fmt.Sprintf("Task %d", i), "", t1)
		w.dbs[db] = append(w.dbs[db], nid(i))
	}
	store := newMemStore()
	w.f.connectedMCP(t, store)
	p := w.f.provider(t, store)
	items, truncated, err := p.DatabaseEntries(context.Background(), db)
	if err != nil || truncated {
		t.Fatalf("entries: %v, %v", truncated, err)
	}
	if itemTitles(items) != "Task 2|Task 3|Task 4|Task 5|Task 6" || items[0].URL != "https://app.notion.com/p/"+nid(2) {
		t.Errorf("entries = %+v", items)
	}
	if w.f.count(toolQueryDataSources) != 3 {
		t.Errorf("rows queried %d times, want 3", w.f.count(toolQueryDataSources))
	}
}

func TestRESTDatabaseEntries(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	db, ds := nid(1), nid(10)
	var mu sync.Mutex
	var queried []string
	r.f.mux.HandleFunc("GET /v1/databases/{id}", func(w http.ResponseWriter, req *http.Request) {
		id, _ := NormalizeID(req.PathValue("id"))
		if id != db {
			writeJSON(w, 404, map[string]any{"object": "error", "status": 404, "code": "object_not_found"})
			return
		}
		writeJSON(w, 200, map[string]any{"object": "database", "id": dashedID(db), "title": []any{map[string]any{"plain_text": "Tasks"}},
			"last_edited_time": "2026-12-18T09:00:00.000Z", "data_sources": []any{map[string]any{"id": dashedID(ds), "name": "Tasks"}}})
	})
	r.f.mux.HandleFunc("POST /v1/data_sources/{id}/query", func(w http.ResponseWriter, req *http.Request) {
		id, _ := NormalizeID(req.PathValue("id"))
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		mu.Lock()
		queried = append(queried, id+"@"+fmt.Sprint(body["start_cursor"]))
		mu.Unlock()
		row := func(n int, title string) map[string]any {
			return map[string]any{"object": "page", "id": dashedID(nid(n)), "url": "https://www.notion.so/" + nid(n), "parent": map[string]any{"type": "data_source_id", "data_source_id": dashedID(ds)},
				"properties": map[string]any{"Name": map[string]any{"type": "title", "title": []any{map[string]any{"plain_text": title}}}}}
		}
		if body["start_cursor"] == nil {
			writeJSON(w, 200, map[string]any{"results": []any{row(2, "Row A"), row(3, "Row B")}, "has_more": true, "next_cursor": "next"})
			return
		}
		writeJSON(w, 200, map[string]any{"results": []any{row(4, "Row C")}, "has_more": false})
	})
	store := newMemStore()
	p := r.f.provider(t, store)
	if _, err := p.Connect(context.Background(), connectREST(tokenA)); err != nil {
		t.Fatal(err)
	}
	items, truncated, err := p.DatabaseEntries(context.Background(), db)
	if err != nil || truncated {
		t.Fatalf("entries: %v, %v", truncated, err)
	}
	if itemTitles(items) != "Row A|Row B|Row C" || items[0].ParentID != db || items[0].Kind != kindPage {
		t.Errorf("entries = %+v", items)
	}
	mu.Lock()
	if strings.Join(queried, ",") != ds+"@<nil>,"+ds+"@next" {
		t.Errorf("queries = %v", queried)
	}
	mu.Unlock()

	// A database is a container on REST too: no page, entries as children.
	if _, err := p.FetchPage(context.Background(), db); !errors.Is(err, ErrNotAPage) {
		t.Errorf("REST fetch of a database: %v", err)
	}
	snap, _, err := p.refreshNode(context.Background(), db, time.Time{}, refreshWant{children: true})
	if err != nil || snap.Item.Kind != kindDatabase || len(snap.Children) != 3 || snap.Page != nil {
		t.Errorf("REST database refresh = %+v, %v", snap, err)
	}
}
