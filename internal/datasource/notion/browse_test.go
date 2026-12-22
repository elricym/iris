package notion

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"iris/internal/datasource"
)

func connectREST(token string) datasource.ConnectOptions {
	return datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: token}
}

func itemTitles(items []datasource.RemoteItem) string {
	out := make([]string, len(items))
	for i, it := range items {
		out[i] = it.Title
	}
	return strings.Join(out, "|")
}

func TestOrganizeRoots(t *testing.T) {
	hit := func(n int, title string, path ...string) datasource.RemoteItem {
		return datasource.RemoteItem{ID: nid(n), Kind: kindPage, Title: title, Path: path}
	}
	hits := []datasource.RemoteItem{
		hit(1, "Roadmap", "Acme", "Planning"),              // parent "Planning" is a hit → nested
		hit(2, "Planning", "Acme"),                         // "Acme" is a shared label → root
		hit(3, "Handbook", "Acme"),                         // root
		hit(4, "Interviews", "Acme", "Hidden", "Research"), // ancestors not visible
		hit(5, "Notes", "Acme", "Hidden"),                  // shallowest of the "Hidden" branch
		{ID: nid(6), Kind: kindPage, Title: "Row", Path: []string{"Acme"}, ParentID: nid(60)}, // database row
		hit(2, "Planning", "Acme"), // duplicate
	}
	if got := itemTitles(organizeRoots(hits, "")); got != "Handbook|Notes|Planning" {
		t.Errorf("roots = %s", got)
	}
	// The workspace name is ignored even when hits do not share it.
	ws := []datasource.RemoteItem{hit(1, "Alpha", "Acme Inc"), hit(2, "Beta"), hit(3, "Gamma", "Beta")}
	if got := itemTitles(organizeRoots(ws, "acme inc")); got != "Alpha|Beta" {
		t.Errorf("roots with workspace label = %s", got)
	}
	if roots := organizeRoots(nil, ""); len(roots) != 0 {
		t.Errorf("no hits → no roots, got %+v", roots)
	}
}

func TestMCPListRootsFallsBackWhenEmptyQueryIsRejected(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	var mu sync.Mutex
	var queries []string
	f.tool(toolSearch, func(args map[string]any) map[string]any {
		q := fmt.Sprint(args["query"])
		mu.Lock()
		queries = append(queries, q)
		mu.Unlock()
		if strings.TrimSpace(q) == "" {
			return toolError(map[string]any{"error": map[string]any{"code": "validation_error", "status": 400}}, "query must not be empty")
		}
		return toolResult(map[string]any{"results": []any{
			map[string]any{"id": nid(1), "title": "Planning", "type": "page", "path": "Acme › Planning", "timestamp": "2026-12-20T10:00:00.000Z", "url": "https://app.notion.com/p/" + nid(1)},
			map[string]any{"id": nid(2), "title": "Q3", "type": "page", "path": "Acme › Planning › Q3", "url": "https://app.notion.com/p/" + nid(2)},
			map[string]any{"id": nid(3), "title": "Tracker", "type": "database", "path": "Acme › Tracker", "url": "https://www.notion.so/" + nid(3)},
		}})
	})
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)
	roots, err := p.ListRoots(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got := itemTitles(roots); got != "Planning|Tracker" {
		t.Fatalf("roots = %s", got)
	}
	if roots[0].Path != nil || roots[0].Snippet != "" || !roots[0].EditedAt.Equal(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)) || roots[1].Kind != kindDatabase {
		t.Errorf("root items = %+v", roots)
	}
	mu.Lock()
	if len(queries) != 3 || queries[2] != "notion" {
		t.Errorf("queries = %q", queries)
	}
	mu.Unlock()

	// Auth failures are not retried with other queries.
	f.tool(toolSearch, func(map[string]any) map[string]any {
		return toolError(map[string]any{"error": map[string]any{"code": "unauthorized", "status": 401}}, "unauthorized")
	})
	if _, err := p.ListRoots(context.Background()); err == nil || f.count(toolSearch) != 4 {
		t.Errorf("auth error: %v after %d searches", err, f.count(toolSearch))
	}
}

func TestMCPListChildrenReturnsPageForFree(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	root, a, db := nid(1), nid(2), nid(3)
	f.tool(toolFetch, func(map[string]any) map[string]any {
		return fetchDoc(root, "Product", "Intro\n<page url=\"https://www.notion.so/"+a+"\">Specs</page>\n<database url=\"https://www.notion.so/"+db+"\">Tracker</database>")
	})
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)
	kids, err := p.ListChildren(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	if itemTitles(kids.Items) != "Specs|Tracker" || kids.Items[1].Kind != kindDatabase || kids.Items[0].ParentID != root {
		t.Errorf("children = %+v", kids.Items)
	}
	if kids.Page == nil || !strings.HasPrefix(kids.Page.Markdown, "Intro") || f.count(toolFetch) != 1 {
		t.Errorf("page = %+v after %d fetches", kids.Page, f.count(toolFetch))
	}
}

func TestRESTListRootsAndChildren(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	store := newMemStore()
	p := r.f.provider(t, store)
	if _, err := p.Connect(context.Background(), connectREST(tokenA)); err != nil {
		t.Fatal(err)
	}
	// The fake's search returns a workspace-level page and a data source.
	roots, err := p.ListRoots(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if itemTitles(roots) != "Product" || roots[0].ParentID != "" {
		t.Errorf("roots = %+v", roots)
	}

	root, kid := nid(1), nid(2)
	r.pages[root] = "Product"
	r.children[root] = []map[string]any{para(nid(100)), childPage(kid, "Specs"), childDB(nid(3), "Tracker")}
	kids, err := p.ListChildren(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	if itemTitles(kids.Items) != "Specs|Tracker" || kids.Page != nil || kids.Parent.Title != "Product" {
		t.Errorf("children = %+v", kids)
	}

	// Unchanged since the known version: only the page metadata is read.
	before := r.hitCount("children:" + root)
	snap, _, err := p.refreshNode(context.Background(), root, time.Date(2026, 12, 18, 9, 0, 0, 0, time.UTC), refreshWant{children: true, content: true})
	if err != nil || snap.Changed || snap.ChildrenKnown || snap.Page != nil || r.hitCount("children:"+root) != before {
		t.Errorf("unchanged refresh = %+v, %v (children calls %d→%d)", snap, err, before, r.hitCount("children:"+root))
	}
	snap, _, err = p.refreshNode(context.Background(), root, time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), refreshWant{children: true})
	if err != nil || !snap.Changed || !snap.ChildrenKnown || len(snap.Children) != 2 {
		t.Errorf("changed refresh = %+v, %v", snap, err)
	}
}

func TestRESTRootsFallBackToTopmostSharedPages(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	var calls atomic.Int32
	r.f.replace(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/v1/search" {
			r.f.mux.ServeHTTP(w, req)
			return
		}
		calls.Add(1)
		page := func(id, parent, title string) map[string]any {
			return map[string]any{"object": "page", "id": id, "parent": map[string]any{"type": "page_id", "page_id": parent},
				"properties": map[string]any{"title": map[string]any{"type": "title", "title": []any{map[string]any{"plain_text": title}}}}}
		}
		writeJSON(w, 200, map[string]any{"results": []any{
			page(nid(1), nid(90), "Shared A"), // parent not visible → root
			page(nid(2), nid(1), "Child of A"),
			page(nid(3), nid(91), "Shared B"),
			map[string]any{"object": "page", "id": nid(4), "parent": map[string]any{"type": "data_source_id", "data_source_id": nid(92)}, "properties": map[string]any{}},
		}, "has_more": false})
	})
	store := newMemStore()
	p := r.f.provider(t, store)
	if _, err := p.Connect(context.Background(), connectREST(tokenA)); err != nil {
		t.Fatal(err)
	}
	roots, err := p.ListRoots(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if itemTitles(roots) != "Shared A|Shared B" || calls.Load() != 1 {
		t.Errorf("roots = %s after %d searches", itemTitles(roots), calls.Load())
	}
}

func TestNotionHref(t *testing.T) {
	cases := map[string]string{
		"/" + nid(5):                       PageURL(nid(5)),
		"/Some-Title-" + nid(6) + "?pvs=4": PageURL(nid(6)),
		"https://example.com/a b":          "https://example.com/a%20b",
		"mailto:a@b.c":                     "mailto:a@b.c",
		"javascript:alert(1)":              "",
		"/relative/path":                   "",
		"":                                 "",
	}
	for in, want := range cases {
		if got := notionHref(in); got != want {
			t.Errorf("notionHref(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestMCPListRootsPrefersListPages(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	var srcMu sync.Mutex
	var listSources []string
	f.toolSchema(toolListPages, "source", "limit", "cursor") // the live schema: source is required
	f.tool(toolListPages, func(args map[string]any) map[string]any {
		srcMu.Lock()
		listSources = append(listSources, fmt.Sprint(args["source"]))
		srcMu.Unlock()
		return toolResult(map[string]any{"results": []any{
			map[string]any{"id": nid(1), "title": "Product", "type": "page", "url": "https://www.notion.so/" + nid(1), "parent": map[string]any{"type": "workspace", "workspace": true}, "last_edited_time": "2026-12-20T10:00:00.000Z"},
			map[string]any{"id": nid(2), "title": "Specs", "type": "page", "parent": map[string]any{"type": "page_id", "page_id": dashedID(nid(1))}},
			map[string]any{"id": nid(3), "title": "Handbook", "type": "page", "parent": map[string]any{"type": "workspace", "workspace": true}},
			map[string]any{"id": nid(4), "title": "Row", "type": "page", "parent": map[string]any{"type": "data_source_id", "data_source_id": nid(40)}},
		}, "has_more": false})
	})
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)
	roots, err := p.ListRoots(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if itemTitles(roots) != "Handbook|Product" || !roots[1].EditedAt.Equal(time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)) {
		t.Errorf("roots = %+v", roots)
	}
	srcMu.Lock()
	if strings.Join(listSources, ",") != "private,favorites" || f.count(toolSearch) != 0 {
		t.Errorf("list-pages sources %v, search %d: list-pages must be preferred", listSources, f.count(toolSearch))
	}
	srcMu.Unlock()

	// Without parent information the breadcrumbs decide; an empty listing
	// falls back to search.
	f.tool(toolListPages, func(map[string]any) map[string]any {
		return toolResult(map[string]any{"pages": []any{
			map[string]any{"id": nid(5), "title": "Plan", "path": "Acme › Plan"},
			map[string]any{"id": nid(6), "title": "Q3", "path": "Acme › Plan › Q3"},
		}})
	})
	if roots, err := p.ListRoots(context.Background()); err != nil || itemTitles(roots) != "Plan" {
		t.Errorf("breadcrumb roots = %+v, %v", roots, err)
	}
	f.tool(toolListPages, func(map[string]any) map[string]any { return toolResult(map[string]any{"results": []any{}}) })
	f.tool(toolSearch, func(map[string]any) map[string]any {
		return toolResult(map[string]any{"results": []any{map[string]any{"id": nid(7), "title": "From search", "type": "page"}}})
	})
	if roots, err := p.ListRoots(context.Background()); err != nil || itemTitles(roots) != "From search" {
		t.Errorf("fallback roots = %+v, %v", roots, err)
	}
}

func TestMCPListRootsTreatsEmptySearchAsNextQuery(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	var mu sync.Mutex
	var queries []string
	f.tool(toolSearch, func(args map[string]any) map[string]any {
		q := fmt.Sprint(args["query"])
		mu.Lock()
		queries = append(queries, q)
		mu.Unlock()
		if q != "notion" {
			return toolResult(map[string]any{"results": []any{}})
		}
		return toolResult(map[string]any{"results": []any{map[string]any{"id": nid(1), "title": "Planning", "type": "page"}}})
	})
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)
	roots, err := p.ListRoots(context.Background())
	if err != nil || itemTitles(roots) != "Planning" {
		t.Fatalf("roots = %+v, %v", roots, err)
	}
	mu.Lock()
	if strings.Join(queries, "|") != "| |notion" {
		t.Errorf("queries = %q", queries)
	}
	mu.Unlock()

	// Every query empty: an empty workspace, not an error.
	f.tool(toolSearch, func(map[string]any) map[string]any { return toolResult(map[string]any{"results": []any{}}) })
	if roots, err := p.ListRoots(context.Background()); err != nil || len(roots) != 0 {
		t.Errorf("all empty = %+v, %v", roots, err)
	}
}
