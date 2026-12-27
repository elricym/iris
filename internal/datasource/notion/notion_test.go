package notion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"iris/internal/datasource"
	"iris/internal/i18n"
	"iris/internal/mcpclient"
)

// ---- shared fakes ----

// memStore is an in-memory CredentialStore reporting itself as the Keychain.
type memStore struct {
	mu   sync.Mutex
	data map[datasource.CredentialKey][]byte
}

func newMemStore() *memStore { return &memStore{data: map[datasource.CredentialKey][]byte{}} }

func (s *memStore) Get(k datasource.CredentialKey) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.data[k]
	if !ok {
		return nil, datasource.ErrCredentialNotFound
	}
	return append([]byte(nil), v...), nil
}

func (s *memStore) Set(k datasource.CredentialKey, v []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data[k] = append([]byte(nil), v...)
	return nil
}

func (s *memStore) Delete(k datasource.CredentialKey) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.data, k)
	return nil
}

func (s *memStore) Backend() datasource.Backend { return datasource.BackendKeychain }

func (s *memStore) has(k datasource.CredentialKey) bool {
	_, err := s.Get(k)
	return err == nil
}

// dump returns every stored secret (to prove what is and is not persisted).
func (s *memStore) dump() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var b strings.Builder
	for _, v := range s.data {
		b.Write(v)
	}
	return b.String()
}

// realTempDir resolves symlinks (macOS /var → /private/var): the grant lock
// refuses symlinked directories.
func realTempDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func nid(n int) string { return fmt.Sprintf("%032x", n) }

// toolResult is a tools/call result whose text is a JSON document as a string,
// exactly like mcp.notion.com.
func toolResult(doc any) map[string]any {
	b, _ := json.Marshal(doc)
	return map[string]any{"content": []any{map[string]any{"type": "text", "text": string(b)}}}
}

func toolError(structured map[string]any, text string) map[string]any {
	r := map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": text}}}
	if structured != nil {
		r["structuredContent"] = structured
	}
	return r
}

type toolHandler func(args map[string]any) map[string]any

// fakeNotion is one TLS server playing both mcp.notion.com (/mcp, /revoke)
// and api.notion.com (/v1/...).
type fakeNotion struct {
	t   *testing.T
	srv *httptest.Server
	mux *http.ServeMux

	mu       sync.Mutex
	requests sync.WaitGroup
	tools    map[string]toolHandler
	schemas  map[string][]string // tool → input property names (default query, query_type)
	calls    map[string]int
	revoked  atomic.Int32
	override atomic.Pointer[http.HandlerFunc]
	// bearer is the Authorization header of the MCP request being served.
	bearer atomic.Value
	// revokeStatus, when set, is returned by /revoke instead of 200.
	revokeStatus atomic.Int32
	// revokedTokens and bearers record every revoked token and every MCP
	// request's bearer token.
	revokedTokens []string
	bearers       []string
}

func (f *fakeNotion) wasRevoked(token string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, t := range f.revokedTokens {
		if t == token {
			return true
		}
	}
	return false
}

func (f *fakeNotion) bearerLog() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.bearers...)
}

// waitIdle closes the gap between an HTTP client returning on cancellation and
// the fake server finishing its handler. Without this, a late request from an
// aborted session can be mistaken for a request from the replacement session.
func (f *fakeNotion) waitIdle() { f.requests.Wait() }

// replace routes every later request to h (atomically, so -race stays quiet).
func (f *fakeNotion) replace(h http.HandlerFunc) { f.override.Store(&h) }

func newFakeNotion(t *testing.T) *fakeNotion {
	f := &fakeNotion{t: t, mux: http.NewServeMux(), tools: map[string]toolHandler{}, calls: map[string]int{}}
	f.mux.HandleFunc("POST /mcp", f.serveMCP)
	f.mux.HandleFunc("DELETE /mcp", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusMethodNotAllowed) })
	f.mux.HandleFunc("POST /revoke", func(w http.ResponseWriter, r *http.Request) {
		if st := f.revokeStatus.Load(); st != 0 {
			w.WriteHeader(int(st))
			return
		}
		_ = r.ParseForm()
		f.mu.Lock()
		f.revokedTokens = append(f.revokedTokens, r.Form.Get("token"))
		f.mu.Unlock()
		f.revoked.Add(1)
		w.WriteHeader(http.StatusOK)
	})
	f.srv = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h := f.override.Load(); h != nil {
			(*h)(w, r)
			return
		}
		f.mux.ServeHTTP(w, r)
	}))
	f.srv.Config.ErrorLog = log.New(io.Discard, "", 0) // TLS teardown noise
	f.srv.StartTLS()
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeNotion) tool(name string, h toolHandler) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tools[name] = h
}

// toolSchema sets the input properties a tool advertises.
func (f *fakeNotion) toolSchema(name string, props ...string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.schemas == nil {
		f.schemas = map[string][]string{}
	}
	f.schemas[name] = props
}

func (f *fakeNotion) count(name string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls[name]
}

func (f *fakeNotion) serveMCP(w http.ResponseWriter, r *http.Request) {
	f.requests.Add(1)
	defer f.requests.Done()
	if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	f.bearer.Store(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
	f.mu.Lock()
	f.bearers = append(f.bearers, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
	f.mu.Unlock()
	var msg struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		} `json:"params"`
	}
	if err := json.NewDecoder(r.Body).Decode(&msg); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if len(msg.ID) == 0 {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	var result any
	switch msg.Method {
	case "initialize":
		result = map[string]any{"protocolVersion": "2025-06-18", "capabilities": map[string]any{}, "serverInfo": map[string]any{"name": "fake-notion", "version": "1"}}
	case "tools/list":
		f.mu.Lock()
		var tools []map[string]any
		for name := range f.tools {
			props := map[string]any{"query": map[string]any{"type": "string"}, "query_type": map[string]any{"type": "string"}}
			if names, ok := f.schemas[name]; ok {
				props = map[string]any{}
				for _, n := range names {
					props[n] = map[string]any{"type": "string"}
				}
			}
			tools = append(tools, map[string]any{"name": name, "inputSchema": map[string]any{"type": "object", "properties": props}})
		}
		f.calls["tools/list"]++
		f.mu.Unlock()
		result = map[string]any{"tools": tools}
	case "tools/call":
		f.mu.Lock()
		h := f.tools[msg.Params.Name]
		f.calls[msg.Params.Name]++
		f.mu.Unlock()
		if h == nil {
			result = toolError(nil, "unknown tool")
		} else {
			result = h(msg.Params.Arguments)
		}
	default:
		result = map[string]any{}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": result})
}

func (f *fakeNotion) testGrant() *mcpclient.Grant {
	return &mcpclient.Grant{
		Version:            1,
		Issuer:             f.srv.URL,
		Resource:           f.srv.URL + "/mcp",
		ClientID:           "dcr-client",
		TokenEndpoint:      f.srv.URL + "/token",
		RevocationEndpoint: f.srv.URL + "/revoke",
		AccessToken:        "mcp-access-SECRET-a1b2c3",
		RefreshToken:       "mcp-refresh-SECRET-d4e5f6",
		Expiry:             time.Now().Add(time.Hour),
	}
}

func fastLimiter() datasource.LimiterOptions {
	return datasource.LimiterOptions{Rate: 1000, Burst: 100, BaseDelay: time.Millisecond, MaxWait: 5 * time.Second}
}

func (f *fakeNotion) provider(t *testing.T, store *memStore, mutate ...func(*Options)) *Provider {
	opts := Options{
		MCPEndpoint: f.srv.URL + "/mcp",
		RESTBaseURL: f.srv.URL,
		HTTPClient:  f.srv.Client(),
		OpenStore:   func() (datasource.CredentialStore, error) { return store, nil },
		LockDir:     realTempDir(t),
		Limiter:     fastLimiter(),
	}
	for _, m := range mutate {
		m(&opts)
	}
	return New(opts)
}

// connectedMCP stores a grant for the fake server, as after a sign-in.
func (f *fakeNotion) connectedMCP(t *testing.T, store *memStore) {
	t.Helper()
	gs := datasource.GrantStore{Store: store, Key: mcpCredentialKey, LockDir: realTempDir(t)}
	if err := gs.Save(context.Background(), f.testGrant()); err != nil {
		t.Fatal(err)
	}
}

func (f *fakeNotion) defaultTools() {
	f.tool(toolSearch, func(map[string]any) map[string]any { return toolResult(map[string]any{"results": []any{}}) })
	f.tool(toolFetch, func(map[string]any) map[string]any { return toolError(nil, "Could not find page") })
}

// ---- ids ----

func TestNormalizeID(t *testing.T) {
	const id = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d"
	cases := map[string]string{
		id:                                     id,
		strings.ToUpper(id):                    id,
		"1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d": id,
		"https://app.notion.com/p/" + id + "?pvs=204":                                  id,
		"https://app.notion.com/p/1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d":                id,
		"https://www.notion.so/Product-Roadmap-" + id:                                  id,
		"https://www.notion.so/acme/Q3-Plan-" + id + "?pvs=4":                          id,
		"https://www.notion.so/acme/" + nid(7) + "?v=" + nid(8) + "&p=" + id + "&pm=s": id,
		"https://acme.notion.site/Public-" + id:                                        id,
		"{{https://www.notion.so/" + id + "}}":                                         id,
		"collection://1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d":                            id,
	}
	for in, want := range cases {
		if got, ok := NormalizeID(in); !ok || got != want {
			t.Errorf("NormalizeID(%q) = %q, %v; want %q", in, got, ok, want)
		}
	}
	for _, bad := range []string{"", "hello", "https://evil.example/" + id, "https://www.notion.so/no-id-here", "ftp://www.notion.so/" + id, id + "0"} {
		if got, ok := NormalizeID(bad); ok {
			t.Errorf("NormalizeID(%q) = %q, want rejection", bad, got)
		}
	}
}

// ---- MCP driver ----

// The exact shape mcp.notion.com returns for notion-search: a JSON document
// serialized into result.content[0].text.
const liveSearchText = `{"results":[` +
	`{"highlight":"…the <b>Q3 roadmap</b> covers search…","id":"1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d","parent_data_source_url":"","path":"Acme Product › Planning › Q3 Roadmap","timestamp":"2026-12-20T16:12:00.000Z","title":"Q3 Roadmap","type":"page","url":"https://app.notion.com/p/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d?pvs=204"},` +
	`{"highlight":"","id":"00000000000000000000000000000abc","parent_data_source_url":"collection://00000000-0000-0000-0000-000000000def","path":["Acme Product"],"timestamp":"2 days ago","title":"Launch tracker","type":"database","url":"https://www.notion.so/acme/Launch-tracker-00000000000000000000000000000abc"},` +
	`{"highlight":"dup","id":"1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d","path":"","timestamp":"","title":"Q3 Roadmap","type":"page","url":""},` +
	`{"highlight":"x","id":"not-an-id","title":"Broken","type":"page","url":"https://example.com"}` +
	`]}`

func TestMCPSearchParsesLiveFormat(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	var gotArgs map[string]any
	f.tool(toolSearch, func(args map[string]any) map[string]any {
		gotArgs = args
		return map[string]any{"content": []any{map[string]any{"type": "text", "text": liveSearchText}}}
	})
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)

	items, err := p.Search(context.Background(), datasource.SearchRequest{Query: "roadmap", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if gotArgs["query"] != "roadmap" || gotArgs["query_type"] != "internal" {
		t.Fatalf("search args = %v", gotArgs)
	}
	if len(items) != 2 {
		t.Fatalf("want 2 items (dup and invalid dropped), got %+v", items)
	}
	a := items[0]
	if a.ID != "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d" || a.Kind != "page" || a.Title != "Q3 Roadmap" {
		t.Errorf("item 0 = %+v", a)
	}
	if a.URL != "https://app.notion.com/p/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d?pvs=204" {
		t.Errorf("app.notion.com URL not kept: %q", a.URL)
	}
	if strings.Join(a.Path, "/") != "Acme Product/Planning" {
		t.Errorf("path = %q (own title should be dropped)", a.Path)
	}
	if a.Snippet != "…the Q3 roadmap covers search…" {
		t.Errorf("snippet = %q", a.Snippet)
	}
	if !a.EditedAt.Equal(time.Date(2026, 12, 20, 16, 12, 0, 0, time.UTC)) {
		t.Errorf("editedAt = %v", a.EditedAt)
	}
	b := items[1]
	if b.Kind != "database" || b.URL != "https://www.notion.so/acme/Launch-tracker-00000000000000000000000000000abc" || b.ParentID != nid(0xdef) {
		t.Errorf("item 1 = %+v", b)
	}
	if !b.EditedAt.IsZero() || b.EditedLabel != "2 days ago" {
		t.Errorf("relative timestamp should become a label: %+v", b)
	}
}

// fetchDoc builds a notion-fetch result like the live server: JSON with a
// "text" member holding Notion-flavored Markdown in <page> tags.
func fetchDoc(id, title, content string) map[string]any {
	text := fmt.Sprintf("Here is the result of \"view\" for the Page with URL https://www.notion.so/%s as of 2026-12-22T00:00:00.000Z:\n"+
		"<page url=\"{{https://www.notion.so/%s}}\">\n"+
		"<ancestor-path>\n<parent-page url=\"{{https://www.notion.so/%s}}\" title=\"Workspace root\"/>\n</ancestor-path>\n"+
		"<properties>\n{\"title\":%q}\n</properties>\n<content>\n%s\n</content>\n</page>", id, id, nid(999), title, content)
	return toolResult(map[string]any{
		"metadata":            map[string]any{"type": "page"},
		"title":               title,
		"url":                 "https://www.notion.so/" + id,
		"page_last_edited_at": "2026-12-19T08:30:00.000Z",
		"text":                text,
	})
}

func TestMCPInspectTree(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	root, a, b, db, gone, a1, a2 := nid(1), nid(2), nid(3), nid(4), nid(5), nid(6), nid(7)
	pages := map[string]map[string]any{
		root: fetchDoc(root, "Product", "Intro text with a link <mention-page url=\"https://www.notion.so/"+nid(42)+"\"/>.\n"+
			"<page url=\"{{https://www.notion.so/Background-"+a+"}}\">Background</page>\n"+
			"<page url=\"https://app.notion.com/p/"+b+"?pvs=204\">Specs &amp; more</page>\n"+
			"<database url=\"{{https://www.notion.so/"+db+"}}\" inline=\"false\">Launch tracker</database>\n"+
			"<page url=\"https://www.notion.so/"+gone+"\">Private notes</page>\n"+
			"![diagram](notion-file-block://abc123/diagram.png)"),
		a:  fetchDoc(a, "Background", "<page url=\"https://www.notion.so/"+a1+"\">Research</page>\n<page url=\"https://www.notion.so/"+root+"\">Product (cycle)</page>"),
		b:  fetchDoc(b, "Specs & more", "Long spec… <truncated reason=\"length\"/>"),
		a1: fetchDoc(a1, "Research", "<page url=\"https://www.notion.so/"+a2+"\">Interviews</page>"),
		a2: fetchDoc(a2, "Interviews", "leaf"),
	}
	f.tool(toolFetch, func(args map[string]any) map[string]any {
		id, _ := NormalizeID(fmt.Sprint(args["id"]))
		if doc, ok := pages[id]; ok {
			return doc
		}
		return toolError(map[string]any{"error": map[string]any{"code": "object_not_found", "status": 404, "message": "Could not find page"}}, "Could not find page with ID "+id)
	})
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)

	tree, err := p.InspectTree(context.Background(), "https://app.notion.com/p/"+root+"?pvs=204", datasource.TreeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if tree.Method != datasource.MethodMCPOAuth || tree.MaxDepth != 6 || tree.MaxNodes != 150 {
		t.Errorf("tree meta = %+v", tree)
	}
	r := tree.Root
	if r.Item.Title != "Product" || r.Item.ID != root || !r.Item.EditedAt.Equal(time.Date(2026, 12, 19, 8, 30, 0, 0, time.UTC)) {
		t.Fatalf("root = %+v", r.Item)
	}
	if got := titles(r.Children); got != "Background|Specs & more|Launch tracker|Private notes" {
		t.Fatalf("children = %s (mention-page and ancestor must not be children)", got)
	}
	bg, specs, tracker, private := r.Children[0], r.Children[1], r.Children[2], r.Children[3]
	if bg.Item.URL != "https://www.notion.so/Background-"+a || specs.Item.URL != "https://app.notion.com/p/"+b+"?pvs=204" {
		t.Errorf("child URLs = %q, %q", bg.Item.URL, specs.Item.URL)
	}
	if !tracker.ReadOnly || tracker.Item.Kind != "database" || len(tracker.Children) != 0 {
		t.Errorf("database should be a read-only leaf: %+v", tracker)
	}
	if !private.Inaccessible || tree.InaccessibleCount != 1 {
		t.Errorf("inaccessible child not marked: %+v, count %d", private, tree.InaccessibleCount)
	}
	if specs.TruncatedBy != datasource.TruncatedRemote || !tree.Truncated {
		t.Errorf("remote truncation not reported: %+v", specs)
	}
	if got := titles(bg.Children); got != "Research" {
		t.Errorf("cycle back to root must be dropped, got %s", got)
	}
	if got := titles(bg.Children[0].Children); got != "Interviews" {
		t.Errorf("third level = %s", got)
	}
	if tree.NodeCount != 7 {
		t.Errorf("node count = %d, want 7", tree.NodeCount)
	}
	if f.count(toolFetch) != 6 { // root, background, specs, private, research, interviews; the database is not fetched
		t.Errorf("fetch calls = %d, want 6", f.count(toolFetch))
	}

	// maxDepth 1: children listed, grandchildren cut and reported.
	shallow, err := p.InspectTree(context.Background(), root, datasource.TreeOptions{MaxDepth: 1})
	if err != nil {
		t.Fatal(err)
	}
	if shallow.Root.Children[0].TruncatedBy != datasource.TruncatedMaxDepth || len(shallow.Root.Children[0].Children) != 0 {
		t.Errorf("depth limit not applied: %+v", shallow.Root.Children[0])
	}

	// An inaccessible root is an error, not an empty tree.
	if _, err := p.InspectTree(context.Background(), nid(77), datasource.TreeOptions{}); !errors.Is(err, ErrInaccessible) {
		t.Errorf("inaccessible root: %v", err)
	}
	if _, err := p.InspectTree(context.Background(), "not a page", datasource.TreeOptions{}); err == nil {
		t.Error("invalid id accepted")
	}
}

func titles(nodes []*datasource.TreeNode) string {
	var out []string
	for _, n := range nodes {
		out = append(out, n.Item.Title)
	}
	return strings.Join(out, "|")
}

func TestMCPFetchParsingVariants(t *testing.T) {
	id := nid(10)
	// Plain-text answer (no JSON envelope) without a <content> section.
	res := &mcpclient.CallToolResult{Content: []mcpclient.Content{{Type: "text", Text: "<page url=\"https://www.notion.so/" + id + "\" title=\"Bare\" page_last_edited_at=\"2026-11-01T10:00:00Z\">\n" +
		"<page url=\"https://www.notion.so/" + nid(11) + "\">First child</page>\n" +
		"<page url=\"https://www.notion.so/" + nid(12) + "\"/>\n" +
		"Body with notion-file-block://f1/a.png and notion-file-block://f1/a.png again\n</page>"}}}
	f, err := parseMCPFetch(id, res)
	if err != nil {
		t.Fatal(err)
	}
	if f.Item.Title != "Bare" || f.Item.EditedAt.IsZero() {
		t.Errorf("item = %+v", f.Item)
	}
	if len(f.Children) != 2 || f.Children[0].Title != "First child" || f.Children[1].ID != nid(12) {
		t.Errorf("children = %+v (the wrapper must not swallow the first child)", f.Children)
	}
	if len(f.Assets) != 1 || f.Assets[0].URL != "notion-file-block://f1/a.png" {
		t.Errorf("assets = %+v", f.Assets)
	}

	// Database result: kind from metadata.type.
	db := toolResult(map[string]any{"metadata": map[string]any{"type": "database"}, "title": "Tasks", "url": "https://www.notion.so/" + nid(13),
		"text": "<database url=\"https://www.notion.so/" + nid(13) + "\"><data-source url=\"collection://" + dashedID(nid(14)) + "\"/></database>"})
	raw, _ := json.Marshal(db)
	var dbRes mcpclient.CallToolResult
	_ = json.Unmarshal(raw, &dbRes)
	g, err := parseMCPFetch(nid(13), &dbRes)
	if err != nil || g.Item.Kind != "database" || g.Item.Title != "Tasks" {
		t.Errorf("database fetch = %+v, %v", g.Item, err)
	}

	if _, err := parseMCPFetch(id, &mcpclient.CallToolResult{}); !errors.Is(err, ErrUnexpected) {
		t.Errorf("empty result: %v", err)
	}
}

func TestMCPFetchPageReturnsMarkdownAndAssets(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	id := nid(20)
	f.tool(toolFetch, func(map[string]any) map[string]any {
		return fetchDoc(id, "Doc", "# Heading\n![img](notion-file-block://blk/one.png)")
	})
	store := newMemStore()
	f.connectedMCP(t, store)
	page, err := f.provider(t, store).FetchPage(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(page.Markdown, "# Heading") || len(page.Assets) != 1 || page.Meta.Title != "Doc" {
		t.Errorf("page = %+v", page)
	}
}

func TestMCPRateLimitHonorsRetryAfterSeconds(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	var n atomic.Int32
	f.tool(toolSearch, func(map[string]any) map[string]any {
		if n.Add(1) == 1 {
			return toolError(map[string]any{"error": map[string]any{"code": "rate_limited", "status": 429, "retry_after_seconds": 2.5}}, "Rate limited")
		}
		return toolResult(map[string]any{"results": []any{}})
	})
	store := newMemStore()
	f.connectedMCP(t, store)
	var mu sync.Mutex
	var slept []time.Duration
	p := f.provider(t, store, func(o *Options) {
		o.Limiter.Sleep = func(ctx context.Context, d time.Duration) error {
			mu.Lock()
			slept = append(slept, d)
			mu.Unlock()
			return ctx.Err()
		}
	})
	if _, err := p.Search(context.Background(), datasource.SearchRequest{Query: "x"}); err != nil {
		t.Fatal(err)
	}
	if n.Load() != 2 {
		t.Fatalf("search attempts = %d, want 2", n.Load())
	}
	mu.Lock()
	var max time.Duration
	for _, d := range slept {
		max = maxDur(max, d)
	}
	mu.Unlock()
	if max < 2400*time.Millisecond || max > 2600*time.Millisecond {
		t.Errorf("waited %v (all %v), want the server's 2.5s", max, slept)
	}

	// A pause longer than MaxWait fails fast with the server's hint.
	f.tool(toolSearch, func(map[string]any) map[string]any {
		return toolError(map[string]any{"error": map[string]any{"code": "rate_limited", "retry_after_seconds": 120}}, "Rate limited")
	})
	start := time.Now()
	_, err := p.Search(context.Background(), datasource.SearchRequest{Query: "y"})
	var rl *datasource.RateLimitError
	if !errors.As(err, &rl) || rl.RetryAfter != 120*time.Second || time.Since(start) > time.Second {
		t.Fatalf("long retry_after: %v (%v)", err, time.Since(start))
	}
	if !strings.Contains(err.Error(), "120") {
		t.Errorf("message should tell the wait: %q", err.Error())
	}
}

func maxDur(a, b time.Duration) time.Duration {
	if a > b {
		return a
	}
	return b
}

func TestMCPConnectValidatesBeforeStoring(t *testing.T) {
	f := newFakeNotion(t)
	f.tool(toolSearch, func(map[string]any) map[string]any { return toolResult(map[string]any{"results": []any{}}) })
	// notion-fetch missing: the grant must be revoked, not stored.
	store := newMemStore()
	var opened string
	p := f.provider(t, store, func(o *Options) {
		o.Login = func(ctx context.Context, cfg *mcpclient.OAuthConfig) (*mcpclient.Grant, error) {
			if err := cfg.OpenBrowser(ctx, "https://mcp.example/authorize?x=1"); err != nil {
				return nil, err
			}
			return f.testGrant(), nil
		}
	})
	_, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: func(_ context.Context, u string) error { opened = u; return nil }})
	if !errors.Is(err, ErrMissingTools) {
		t.Fatalf("connect: %v", err)
	}
	if opened == "" || store.has(mcpCredentialKey) || f.revoked.Load() == 0 {
		t.Errorf("opened=%q stored=%v revoked=%d", opened, store.has(mcpCredentialKey), f.revoked.Load())
	}
	st, _ := p.AuthStatus(context.Background())
	if st.State != datasource.AuthDisconnected {
		t.Errorf("status after failed connect = %+v", st)
	}
}

// ---- REST driver ----

type restFake struct {
	f        *fakeNotion
	mu       sync.Mutex
	tokens   map[string]string // token -> workspace
	pages    map[string]string // id -> title
	children map[string][]map[string]any
	denied   map[string]bool
	hits     map[string]int
}

func newRESTFake(t *testing.T) *restFake {
	r := &restFake{f: newFakeNotion(t), tokens: map[string]string{}, pages: map[string]string{}, children: map[string][]map[string]any{}, denied: map[string]bool{}, hits: map[string]int{}}
	mux := r.f.mux
	mux.HandleFunc("GET /v1/users/me", func(w http.ResponseWriter, req *http.Request) {
		ws, ok := r.auth(w, req)
		if !ok {
			return
		}
		r.hit("users/me")
		writeJSON(w, 200, map[string]any{"object": "user", "type": "bot", "name": "Iris Importer", "bot": map[string]any{"workspace_name": ws, "owner": map[string]any{"type": "workspace"}}})
	})
	mux.HandleFunc("POST /v1/search", func(w http.ResponseWriter, req *http.Request) {
		if _, ok := r.auth(w, req); !ok {
			return
		}
		r.hit("search")
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		writeJSON(w, 200, map[string]any{"object": "list", "results": []any{
			map[string]any{"object": "page", "id": dashedID(nid(1)), "url": "https://www.notion.so/Product-" + nid(1), "last_edited_time": "2026-12-20T10:00:00.000Z",
				"parent":     map[string]any{"type": "workspace", "workspace": true},
				"properties": map[string]any{"Name": map[string]any{"type": "title", "title": []any{map[string]any{"plain_text": "Prod"}, map[string]any{"plain_text": "uct"}}}}},
			map[string]any{"object": "data_source", "id": dashedID(nid(4)), "title": []any{map[string]any{"plain_text": "Tracker"}}, "parent": map[string]any{"type": "database_id", "database_id": nid(40)}},
			map[string]any{"object": "page", "id": nid(9), "in_trash": true, "properties": map[string]any{}},
		}})
	})
	mux.HandleFunc("GET /v1/pages/{id}", func(w http.ResponseWriter, req *http.Request) {
		if _, ok := r.auth(w, req); !ok {
			return
		}
		id, _ := NormalizeID(req.PathValue("id"))
		r.hit("page:" + id)
		title, ok := r.pages[id]
		if !ok || r.denied[id] {
			writeJSON(w, 404, map[string]any{"object": "error", "status": 404, "code": "object_not_found", "message": "Could not find page"})
			return
		}
		writeJSON(w, 200, map[string]any{"object": "page", "id": dashedID(id), "url": "https://www.notion.so/" + id, "last_edited_time": "2026-12-18T09:00:00.000Z",
			"properties": map[string]any{"title": map[string]any{"type": "title", "title": []any{map[string]any{"plain_text": title}}}}})
	})
	mux.HandleFunc("GET /v1/blocks/{id}/children", func(w http.ResponseWriter, req *http.Request) {
		if _, ok := r.auth(w, req); !ok {
			return
		}
		id, _ := NormalizeID(req.PathValue("id"))
		r.hit("children:" + id)
		if r.denied[id] {
			writeJSON(w, 404, map[string]any{"object": "error", "status": 404, "code": "object_not_found", "message": "Could not find block"})
			return
		}
		all := r.children[id]
		// Two results per page to exercise pagination.
		start := 0
		if c := req.URL.Query().Get("start_cursor"); c != "" {
			fmt.Sscan(c, &start)
		}
		end := min(start+2, len(all))
		resp := map[string]any{"object": "list", "results": all[start:end], "has_more": end < len(all)}
		if end < len(all) {
			resp["next_cursor"] = fmt.Sprint(end)
		}
		writeJSON(w, 200, resp)
	})
	return r
}

func (r *restFake) hit(k string) {
	r.mu.Lock()
	r.hits[k]++
	r.mu.Unlock()
}

func (r *restFake) hitCount(k string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.hits[k]
}

func (r *restFake) auth(w http.ResponseWriter, req *http.Request) (string, bool) {
	if req.Header.Get("Notion-Version") != NotionVersion {
		writeJSON(w, 400, map[string]any{"object": "error", "status": 400, "code": "missing_version"})
		return "", false
	}
	tok := strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer ")
	r.mu.Lock()
	ws, ok := r.tokens[tok]
	r.mu.Unlock()
	if !ok {
		writeJSON(w, 401, map[string]any{"object": "error", "status": 401, "code": "unauthorized", "message": "API token is invalid."})
		return "", false
	}
	return ws, true
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func childPage(id, title string) map[string]any {
	return map[string]any{"object": "block", "id": dashedID(id), "type": "child_page", "has_children": true, "last_edited_time": "2026-12-17T12:00:00.000Z", "child_page": map[string]any{"title": title}}
}

func childDB(id, title string) map[string]any {
	return map[string]any{"object": "block", "id": id, "type": "child_database", "has_children": false, "child_database": map[string]any{"title": title}}
}

func para(id string) map[string]any {
	return map[string]any{"object": "block", "id": id, "type": "paragraph", "has_children": false, "paragraph": map[string]any{}}
}

const (
	tokenA = "ntn_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1"
	tokenB = "ntn_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2"
	tokenC = "secret_CCCCCCCCCCCCCCCCCCCCCCCCCCCC3"
)

func TestRESTConnectSearchAndStatus(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	store := newMemStore()
	p := r.f.provider(t, store)

	info, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: "  " + tokenA + "\n"})
	if err != nil {
		t.Fatal(err)
	}
	if info.State != datasource.AuthConnected || info.Method != "rest-token" || info.WorkspaceName != "Acme" || info.AccountLabel != "Iris Importer" {
		t.Fatalf("info = %+v", info)
	}
	if info.Features[datasource.FeatureSemanticSearch] || info.Features[datasource.FeatureWorkspaceWide] || info.Features[datasource.FeatureRemoteRevocation] || !info.Features[datasource.FeatureWorkspaceIdentity] {
		t.Errorf("REST features must state its limits: %v", info.Features)
	}
	items, err := p.Search(context.Background(), datasource.SearchRequest{Query: "prod", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 || items[0].Title != "Product" || items[0].ID != nid(1) || items[1].Kind != "database" || items[1].Title != "Tracker" || items[1].ParentID != nid(40) {
		t.Fatalf("items = %+v", items)
	}
	// The status is served from the validated session (no extra /users/me).
	before := r.hitCount("users/me")
	if st, _ := p.AuthStatus(context.Background()); st.WorkspaceName != "Acme" || r.hitCount("users/me") != before {
		t.Errorf("status = %+v, users/me %d→%d", st, before, r.hitCount("users/me"))
	}
	if !info.Features[datasource.FeatureFetchMarkdown] {
		t.Errorf("REST renders pages as Markdown now: %v", info.Features)
	}
	r.pages[nid(1)] = "Product"
	page, err := p.FetchPage(context.Background(), nid(1))
	if err != nil || page.Meta.Title != "Product" {
		t.Errorf("REST FetchPage = %+v, %v", page, err)
	}
}

func TestRESTInspectTree(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	root, bg, research, specs, hidden, toggle := nid(1), nid(2), nid(3), nid(4), nid(5), nid(6)
	r.pages[root] = "Product"
	r.children[root] = []map[string]any{
		para(nid(100)),
		childPage(bg, "Background"),
		childPage(specs, "Specs"),
		childDB(dashedID(nid(7)), "Tracker"),
		{"object": "block", "id": toggle, "type": "toggle", "has_children": true, "toggle": map[string]any{}},
		childPage(hidden, "Hidden"),
		{"object": "block", "id": nid(101), "type": "child_page", "in_trash": true, "child_page": map[string]any{"title": "Trashed"}},
	}
	r.children[toggle] = []map[string]any{childPage(research, "Research (in toggle)")}
	r.children[bg] = []map[string]any{childPage(root, "Product (cycle)"), childPage(nid(8), "Deep")}
	r.children[nid(8)] = []map[string]any{childPage(nid(9), "Deeper")}
	r.denied[hidden] = true
	store := newMemStore()
	p := r.f.provider(t, store)
	if _, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
		t.Fatal(err)
	}

	tree, err := p.InspectTree(context.Background(), "https://www.notion.so/Product-"+root, datasource.TreeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if tree.Root.Item.Title != "Product" || tree.Method != "rest-token" {
		t.Fatalf("root = %+v", tree.Root.Item)
	}
	if got := titles(tree.Root.Children); got != "Background|Specs|Tracker|Hidden|Research (in toggle)" {
		t.Fatalf("children = %s", got)
	}
	if !tree.Root.Children[2].ReadOnly || tree.Root.Children[2].Item.ID != nid(7) {
		t.Errorf("database leaf = %+v", tree.Root.Children[2])
	}
	if !tree.Root.Children[3].Inaccessible || tree.InaccessibleCount != 1 {
		t.Errorf("hidden page should be inaccessible: %+v", tree.Root.Children[3])
	}
	if tree.Root.Children[0].Item.EditedAt.IsZero() {
		t.Error("child edit time from block not kept")
	}
	if got := titles(tree.Root.Children[0].Children); got != "Deep" {
		t.Errorf("cycle not dropped: %s", got)
	}
	if tree.NodeCount != 8 || tree.Truncated {
		t.Errorf("nodeCount=%d truncated=%v", tree.NodeCount, tree.Truncated)
	}

	// maxNodes cut: the root has more children than the budget.
	small, err := p.InspectTree(context.Background(), root, datasource.TreeOptions{MaxNodes: 3})
	if err != nil {
		t.Fatal(err)
	}
	if small.NodeCount != 3 || !small.Truncated || small.Root.TruncatedBy != datasource.TruncatedMaxNodes {
		t.Errorf("maxNodes: count=%d truncated=%v by=%q", small.NodeCount, small.Truncated, small.Root.TruncatedBy)
	}
	// maxDepth 2: Deep (depth 2) has a child that is cut and reported.
	d2, err := p.InspectTree(context.Background(), root, datasource.TreeOptions{MaxDepth: 2})
	if err != nil {
		t.Fatal(err)
	}
	deep := d2.Root.Children[0].Children[0]
	if deep.Item.Title != "Deep" || deep.TruncatedBy != datasource.TruncatedMaxDepth || len(deep.Children) != 0 {
		t.Errorf("maxDepth: %+v", deep)
	}
}

func TestRESTRetryAfterBackoffAndCancellation(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	var n atomic.Int32
	store := newMemStore()
	var mu sync.Mutex
	var slept []time.Duration
	virtual := time.Now()
	p := r.f.provider(t, store, func(o *Options) {
		// Virtual time: sleeping advances the clock the limiter reads.
		o.Limiter.Now = func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return virtual
		}
		o.Limiter.Sleep = func(ctx context.Context, d time.Duration) error {
			mu.Lock()
			slept = append(slept, d)
			if d > 0 {
				virtual = virtual.Add(d)
			}
			mu.Unlock()
			return ctx.Err()
		}
	})
	if _, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
		t.Fatal(err)
	}
	// Replace search with one that rate limits twice.
	r.f.replace(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/v1/search" {
			if n.Add(1) <= 2 {
				w.Header().Set("Retry-After", "3")
				writeJSON(w, 429, map[string]any{"object": "error", "status": 429, "code": "rate_limited", "message": "slow down"})
				return
			}
			writeJSON(w, 200, map[string]any{"results": []any{}})
			return
		}
		http.NotFound(w, req)
	})
	if _, err := p.Search(context.Background(), datasource.SearchRequest{Query: "q"}); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	var threes int
	for _, d := range slept {
		if d >= 2900*time.Millisecond && d <= 3*time.Second {
			threes++
		}
	}
	mu.Unlock()
	if n.Load() != 3 || threes != 2 {
		t.Fatalf("attempts=%d, Retry-After waits=%d (%v)", n.Load(), threes, slept)
	}

	// Cancellation during a server-mandated pause returns promptly.
	r.f.replace(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "20")
		writeJSON(w, 429, map[string]any{"object": "error", "status": 429, "code": "rate_limited"})
	})
	i18n.SetLocale("en")
	defer i18n.SetLocale("zh-CN")
	real := r.f.provider(t, store, func(o *Options) { o.Limiter.MaxWait = time.Minute })
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(80*time.Millisecond, cancel)
	start := time.Now()
	// The session must open first; users/me is rate limited too, so the
	// cancel lands inside the 20s pause.
	_, err := real.Search(ctx, datasource.SearchRequest{Query: "q"})
	if !errors.Is(err, context.Canceled) || time.Since(start) > 3*time.Second {
		t.Fatalf("cancel: %v after %v", err, time.Since(start))
	}
	if err.Error() != "Cancelled" {
		t.Errorf("localized cancel = %q", friendly(err).Error())
	}
}

func TestRESTStatusReauthAndInvalidToken(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	store := newMemStore()
	p := r.f.provider(t, store)
	// Malformed tokens never reach the network.
	before := r.hitCount("users/me")
	for _, bad := range []string{"", "hello", "ntn_short", "Bearer " + tokenA, tokenA + " extra"} {
		if _, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: bad}); !errors.Is(err, ErrInvalidToken) {
			t.Errorf("token %q: %v", bad, err)
		}
	}
	if r.hitCount("users/me") != before {
		t.Error("malformed token was sent to Notion")
	}
	// A well-formed but rejected token is not stored.
	if _, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenB}); !errors.Is(err, ErrReauthRequired) {
		t.Errorf("rejected token: %v", err)
	}
	if store.has(restCredentialKey) {
		t.Error("rejected token was stored")
	}
	// A stored token that Notion later rejects shows as reauth-required.
	if _, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	delete(r.tokens, tokenA)
	r.mu.Unlock()
	if _, err := p.Search(context.Background(), datasource.SearchRequest{Query: "q"}); !errors.Is(err, ErrReauthRequired) {
		t.Fatalf("search with revoked token: %v", err)
	}
	st, err := p.AuthStatus(context.Background())
	if err != nil || st.State != datasource.AuthReauth || st.Method != "rest-token" {
		t.Errorf("status = %+v, %v", st, err)
	}
}

// ---- driver switching ----

func TestSwitchingDriversAndCredentialsRevalidates(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA], r.tokens[tokenB], r.tokens[tokenC] = "Workspace A", "Workspace B", "Workspace C"
	r.f.defaultTools()
	r.f.tool(toolGetSelf, func(map[string]any) map[string]any {
		return toolResult(map[string]any{"type": "bot", "name": "Notion MCP", "bot": map[string]any{"workspace_name": "Workspace M", "owner": map[string]any{"type": "user", "user": map[string]any{"name": "Morgan"}}}})
	})
	store := newMemStore()
	p := r.f.provider(t, store, func(o *Options) {
		o.Login = func(context.Context, *mcpclient.OAuthConfig) (*mcpclient.Grant, error) { return r.f.testGrant(), nil }
	})
	ctx := context.Background()

	if info, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil || info.WorkspaceName != "Workspace A" {
		t.Fatalf("connect A: %+v, %v", info, err)
	}
	if info, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenB}); err != nil || info.WorkspaceName != "Workspace B" {
		t.Fatalf("connect B: %+v, %v", info, err)
	}
	if st, _ := p.AuthStatus(ctx); st.WorkspaceName != "Workspace B" {
		t.Fatalf("status after switching token = %+v", st)
	}
	// Another process replaces the stored token: the next call revalidates.
	data, _ := json.Marshal(restSecret{Token: tokenC})
	_ = store.Set(restCredentialKey, data)
	if st, _ := p.AuthStatus(ctx); st.WorkspaceName != "Workspace C" {
		t.Fatalf("external credential change not revalidated: %+v", st)
	}

	// Switch to MCP: features change, the integration token is removed.
	info, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: func(context.Context, string) error { return nil }})
	if err != nil {
		t.Fatal(err)
	}
	if info.Method != "mcp-oauth" || info.WorkspaceName != "Workspace M" || info.AccountLabel != "Morgan" || !info.Features[datasource.FeatureSemanticSearch] || !info.Features[datasource.FeatureWorkspaceWide] {
		t.Fatalf("mcp info = %+v", info)
	}
	if store.has(restCredentialKey) || !store.has(mcpCredentialKey) {
		t.Fatalf("after switching to MCP: rest=%v mcp=%v", store.has(restCredentialKey), store.has(mcpCredentialKey))
	}
	if st, _ := p.AuthStatus(ctx); st.Method != "mcp-oauth" || st.WorkspaceName != "Workspace M" {
		t.Fatalf("status = %+v", st)
	}
	listed := r.f.count("tools/list")

	// Back to REST: the OAuth grant is revoked remotely and deleted.
	if _, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
		t.Fatal(err)
	}
	if store.has(mcpCredentialKey) || r.f.revoked.Load() == 0 {
		t.Fatalf("grant not cleared: stored=%v revoked=%d", store.has(mcpCredentialKey), r.f.revoked.Load())
	}
	if st, _ := p.AuthStatus(ctx); st.Method != "rest-token" || st.WorkspaceName != "Workspace A" || st.Features[datasource.FeatureSemanticSearch] {
		t.Fatalf("status = %+v", st)
	}
	if r.f.count("tools/list") != listed {
		t.Error("REST session should not touch MCP")
	}
}

func TestDisconnect(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)
	if st, _ := p.AuthStatus(context.Background()); st.State != datasource.AuthConnected || st.Method != "mcp-oauth" {
		t.Fatalf("status = %+v", st)
	}
	res, err := p.Disconnect(context.Background())
	if err != nil || !res.LocalCleared || !res.RemoteRevoked || f.revoked.Load() == 0 || store.has(mcpCredentialKey) {
		t.Fatalf("mcp disconnect = %+v, %v (revoked %d)", res, err, f.revoked.Load())
	}
	if st, _ := p.AuthStatus(context.Background()); st.State != datasource.AuthDisconnected {
		t.Errorf("status after disconnect = %+v", st)
	}
	if _, err := p.Search(context.Background(), datasource.SearchRequest{Query: "x"}); !errors.Is(err, ErrNotConnected) {
		t.Errorf("search after disconnect: %v", err)
	}

	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	store2 := newMemStore()
	p2 := r.f.provider(t, store2)
	if _, err := p2.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
		t.Fatal(err)
	}
	res, err = p2.Disconnect(context.Background())
	if err != nil || !res.LocalCleared || res.RemoteRevoked || res.RemoteDetail == "" || store2.has(restCredentialKey) {
		t.Fatalf("rest disconnect = %+v, %v", res, err)
	}
}

// ---- secrets ----

func TestNoCredentialLeakage(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	store := newMemStore()
	p := r.f.provider(t, store)
	info, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA})
	if err != nil {
		t.Fatal(err)
	}
	tree := datasource.RemoteTree{}
	r.pages[nid(1)] = "Product"
	if tree, err = p.InspectTree(context.Background(), nid(1), datasource.TreeOptions{}); err != nil {
		t.Fatal(err)
	}
	items, _ := p.Search(context.Background(), datasource.SearchRequest{Query: "q"})
	out, _ := json.Marshal([]any{info, tree, items, datasource.ConnectOptions{Method: "rest-token", Token: tokenA}})
	if strings.Contains(string(out), tokenA) {
		t.Fatalf("token serialized: %s", out)
	}

	// A hostile or buggy server echoing the Authorization header into errors.
	r.f.replace(func(w http.ResponseWriter, req *http.Request) {
		auth := req.Header.Get("Authorization")
		status := 400
		switch {
		case strings.Contains(req.URL.Path, "search"):
			status = 500
		case strings.Contains(req.URL.Path, "users/me"):
			status = 401
		}
		writeJSON(w, status, map[string]any{"object": "error", "status": status, "code": "validation_error", "message": "bad header " + auth + " token=" + strings.TrimPrefix(auth, "Bearer ")})
	})
	for _, call := range []func() error{
		func() error {
			_, err := p.Search(context.Background(), datasource.SearchRequest{Query: "q"})
			return err
		},
		func() error {
			_, err := p.InspectTree(context.Background(), nid(1), datasource.TreeOptions{})
			return err
		},
		func() error {
			_, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenB})
			return err
		},
	} {
		err := call()
		if err == nil {
			t.Fatal("expected an error")
		}
		assertNoSecret(t, err, tokenA, tokenB, "bad header")
	}
	// Invalid token errors never echo the input.
	_, err = p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: "ntn_x" + tokenA[5:] + "!"})
	if err == nil {
		t.Fatal("invalid token accepted")
	}
	assertNoSecret(t, err, tokenA[5:])
}

// assertNoSecret walks every layer of err (Unwrap() error and
// Unwrap() []error) and fails if any layer's text contains a secret.
func assertNoSecret(t *testing.T, err error, secrets ...string) {
	t.Helper()
	var walk func(e error, depth int)
	walk = func(e error, depth int) {
		if e == nil || depth > 20 {
			return
		}
		for _, s := range secrets {
			low := strings.ToLower(s)
			if s != "" && (strings.Contains(strings.ToLower(e.Error()), low) || strings.Contains(strings.ToLower(fmt.Sprintf("%+v", e)), low)) {
				t.Fatalf("secret %q leaked at depth %d (%T): %q", s, depth, e, e.Error())
			}
		}
		switch u := e.(type) {
		case interface{ Unwrap() error }:
			walk(u.Unwrap(), depth+1)
		case interface{ Unwrap() []error }:
			for _, c := range u.Unwrap() {
				walk(c, depth+1)
			}
		}
	}
	walk(err, 0)
}

// MCP failures whose remote text echoes the access token: tool error output,
// an HTTP error body, a JSON-RPC error message, and an OAuth error
// description during sign-in.
func TestMCPErrorChainsNeverCarryRemoteText(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	g := f.testGrant()
	secret := g.AccessToken
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)
	if _, err := p.AuthStatus(context.Background()); err != nil {
		t.Fatal(err)
	}

	f.tool(toolSearch, func(map[string]any) map[string]any {
		return toolError(map[string]any{"error": map[string]any{"code": "validation_error", "status": 400, "message": "bad token " + secret}}, "Bearer "+secret+" rejected")
	})
	_, err := p.Search(context.Background(), datasource.SearchRequest{Query: "q"})
	if err == nil {
		t.Fatal("expected a tool error")
	}
	assertNoSecret(t, err, secret, "bad token")

	for _, status := range []int{400, 401, 500} {
		f.replace(func(w http.ResponseWriter, req *http.Request) {
			http.Error(w, "echo "+req.Header.Get("Authorization"), status)
		})
		_, err := p.Search(context.Background(), datasource.SearchRequest{Query: "q"})
		if err == nil {
			t.Fatalf("HTTP %d: expected an error", status)
		}
		assertNoSecret(t, err, secret, "echo")
	}

	f.replace(func(w http.ResponseWriter, req *http.Request) {
		var msg struct {
			ID json.RawMessage `json:"id"`
		}
		_ = json.NewDecoder(req.Body).Decode(&msg)
		writeJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": msg.ID, "error": map[string]any{"code": -32000, "message": "denied for " + secret}})
	})
	if _, err := p.Search(context.Background(), datasource.SearchRequest{Query: "q"}); err == nil {
		t.Fatal("expected an RPC error")
	} else {
		assertNoSecret(t, err, secret, "denied for")
	}

	oauthSecret := "rt-SECRET-from-description"
	p2 := f.provider(t, newMemStore(), func(o *Options) {
		o.Login = func(context.Context, *mcpclient.OAuthConfig) (*mcpclient.Grant, error) {
			return nil, fmt.Errorf("exchange authorization code: %w", &mcpclient.OAuthError{StatusCode: 400, Code: "invalid_grant", Description: "refresh_token=" + oauthSecret})
		}
	})
	_, err = p2.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: func(context.Context, string) error { return nil }})
	if err == nil {
		t.Fatal("expected the OAuth error")
	}
	assertNoSecret(t, err, oauthSecret, "exchange authorization code")
	var ae *apiError
	if !errors.As(err, &ae) || ae.Code != "invalid_grant" || ae.Status != 400 {
		t.Errorf("OAuth class lost: %#v", ae)
	}
}

func TestMCPCredentialsNeverInResults(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	f.tool(toolSearch, func(map[string]any) map[string]any {
		return map[string]any{"content": []any{map[string]any{"type": "text", "text": liveSearchText}}}
	})
	store := newMemStore()
	f.connectedMCP(t, store)
	p := f.provider(t, store)
	st, _ := p.AuthStatus(context.Background())
	items, _ := p.Search(context.Background(), datasource.SearchRequest{Query: "q"})
	out, _ := json.Marshal([]any{st, items})
	g := f.testGrant()
	for _, secret := range []string{g.AccessToken, g.RefreshToken, g.ClientID} {
		if strings.Contains(string(out), secret) {
			t.Fatalf("%q leaked into results: %s", secret, out)
		}
	}
	if !strings.Contains(store.dump(), g.AccessToken) {
		t.Fatal("grant should live in the credential store")
	}
}

// ---- explorer unit tests ----

type fakeReader struct {
	mu     sync.Mutex
	nodes  map[string][]childRef
	denied map[string]bool
	fail   map[string]error
	reads  []string
}

func (r *fakeReader) readNode(ctx context.Context, ref childRef, root bool) (nodeData, error) {
	r.mu.Lock()
	r.reads = append(r.reads, ref.ID)
	r.mu.Unlock()
	if err := r.fail[ref.ID]; err != nil {
		return nodeData{}, err
	}
	if r.denied[ref.ID] {
		return nodeData{}, &apiError{Status: 404, kind: ErrInaccessible}
	}
	return nodeData{Item: datasource.RemoteItem{ID: ref.ID, Kind: kindPage, Title: "T" + ref.ID[28:]}, Children: r.nodes[ref.ID]}, ctx.Err()
}

func pageRefs(ids ...string) []childRef {
	var out []childRef
	for _, id := range ids {
		out = append(out, childRef{ID: id, Kind: kindPage})
	}
	return out
}

func TestExploreLimitsBreadthFirst(t *testing.T) {
	// root → 1,2 ; 1 → 3,4 ; 2 → 5 ; 3 → 6 ; 6 → root (cycle)
	r := &fakeReader{nodes: map[string][]childRef{
		nid(0): pageRefs(nid(1), nid(2)),
		nid(1): pageRefs(nid(3), nid(4)),
		nid(2): pageRefs(nid(5), nid(1)),
		nid(3): pageRefs(nid(6)),
		nid(6): pageRefs(nid(0)),
	}}
	tree, err := explore(context.Background(), r, nid(0), datasource.TreeOptions{MaxNodes: 5}, "test")
	if err != nil {
		t.Fatal(err)
	}
	// Breadth first: the whole second level survives the node budget.
	if tree.NodeCount != 5 || !tree.Truncated {
		t.Fatalf("count=%d truncated=%v", tree.NodeCount, tree.Truncated)
	}
	if len(tree.Root.Children[0].Children) != 2 || tree.Root.Children[1].TruncatedBy != datasource.TruncatedMaxNodes {
		t.Errorf("level 2 = %d nodes, node 2 truncatedBy=%q", len(tree.Root.Children[0].Children), tree.Root.Children[1].TruncatedBy)
	}

	full, err := explore(context.Background(), r, nid(0), datasource.TreeOptions{}, "test")
	if err != nil {
		t.Fatal(err)
	}
	if full.NodeCount != 7 || full.Truncated {
		t.Errorf("full: count=%d truncated=%v (cycle and duplicate must be dropped)", full.NodeCount, full.Truncated)
	}
}

func TestExploreAbortsOnHardErrors(t *testing.T) {
	boom := &datasource.RateLimitError{RetryAfter: time.Minute}
	r := &fakeReader{
		nodes:  map[string][]childRef{nid(0): pageRefs(nid(1), nid(2), nid(3))},
		denied: map[string]bool{nid(1): true},
		fail:   map[string]error{nid(2): boom},
	}
	if _, err := explore(context.Background(), r, nid(0), datasource.TreeOptions{}, "test"); !errors.Is(err, datasource.ErrRateLimited) {
		t.Fatalf("want rate limit to abort, got %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := explore(ctx, &fakeReader{nodes: map[string][]childRef{}}, nid(0), datasource.TreeOptions{}, "test"); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled explore: %v", err)
	}
}

func TestFriendlyMessagesAreLocalized(t *testing.T) {
	i18n.SetLocale("en")
	defer i18n.SetLocale("zh-CN")
	cases := map[error]string{
		ErrInvalidToken: "Invalid token format",
		&datasource.RateLimitError{RetryAfter: 1500 * time.Millisecond}: "2 seconds",
		mcpclient.ErrReauthRequired:                                     "authorization expired",
		datasource.ErrKeychainLocked:                                    "Keychain",
		&apiError{Status: 502}:                                          "HTTP 502",
		io.ErrUnexpectedEOF:                                             "Notion request failed",
	}
	for err, want := range cases {
		if got := friendly(err).Error(); !strings.Contains(got, want) {
			t.Errorf("friendly(%v) = %q, want it to contain %q", err, got, want)
		}
	}
}
