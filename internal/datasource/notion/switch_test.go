package notion

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"iris/internal/datasource"
	"iris/internal/mcpclient"
)

// faultyStore injects Set / Delete failures per key.
type faultyStore struct {
	*memStore
	mu         sync.Mutex
	failDelete map[datasource.CredentialKey]bool
	failSet    map[datasource.CredentialKey]bool
}

func newFaultyStore() *faultyStore {
	return &faultyStore{memStore: newMemStore(), failDelete: map[datasource.CredentialKey]bool{}, failSet: map[datasource.CredentialKey]bool{}}
}

func (s *faultyStore) setFault(key datasource.CredentialKey, del, set bool) {
	s.mu.Lock()
	s.failDelete[key], s.failSet[key] = del, set
	s.mu.Unlock()
}

func (s *faultyStore) Delete(k datasource.CredentialKey) error {
	s.mu.Lock()
	fail := s.failDelete[k]
	s.mu.Unlock()
	if fail {
		return datasource.ErrKeychainDenied
	}
	return s.memStore.Delete(k)
}

func (s *faultyStore) Set(k datasource.CredentialKey, v []byte) error {
	s.mu.Lock()
	fail := s.failSet[k]
	s.mu.Unlock()
	if fail {
		return datasource.ErrKeychainDenied
	}
	return s.memStore.Set(k, v)
}

// twin returns a second provider on the same store and lock directory, as a
// second Iris process (or a restart) would see it.
func twin(t *testing.T, f *fakeNotion, store datasource.CredentialStore, lockDir string, mutate ...func(*Options)) *Provider {
	t.Helper()
	opts := Options{
		MCPEndpoint: f.srv.URL + "/mcp",
		RESTBaseURL: f.srv.URL,
		HTTPClient:  f.srv.Client(),
		OpenStore:   func() (datasource.CredentialStore, error) { return store, nil },
		LockDir:     lockDir,
		Limiter:     fastLimiter(),
		Login:       func(context.Context, *mcpclient.OAuthConfig) (*mcpclient.Grant, error) { return f.testGrant(), nil },
	}
	for _, m := range mutate {
		m(&opts)
	}
	return New(opts)
}

func hasWarning(ws []datasource.Warning, code string) bool {
	for _, w := range ws {
		if w.Code == code && w.Message != "" {
			return true
		}
	}
	return false
}

func noBrowser(context.Context, string) error { return nil }

func activeMethod(t *testing.T, s datasource.CredentialStore) string {
	t.Helper()
	data, err := s.Get(activeKey)
	if err != nil {
		return ""
	}
	var rec activeRecord
	_ = json.Unmarshal(data, &rec)
	return rec.Method
}

// Two processes share one Keychain: a switch made in one is what the other
// (and a restart) uses, never a leftover of the previous method.
func TestSwitchIsSharedAcrossProcesses(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Workspace A"
	r.f.defaultTools()
	store := newMemStore()
	locks := realTempDir(t)
	a, b := twin(t, r.f, store, locks), twin(t, r.f, store, locks)
	ctx := context.Background()

	if _, err := a.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
		t.Fatal(err)
	}
	if st, _ := b.AuthStatus(ctx); st.Method != "rest-token" || st.WorkspaceName != "Workspace A" {
		t.Fatalf("process B sees %+v", st)
	}
	if _, err := b.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: noBrowser}); err != nil {
		t.Fatal(err)
	}
	if st, _ := a.AuthStatus(ctx); st.Method != "mcp-oauth" {
		t.Fatalf("process A still uses its old session: %+v", st)
	}
	if _, err := a.Search(ctx, datasource.SearchRequest{Query: "q"}); err != nil {
		t.Fatalf("process A search after B switched: %v", err)
	}
	restart := twin(t, r.f, store, locks)
	if st, _ := restart.AuthStatus(ctx); st.Method != "mcp-oauth" || store.has(restCredentialKey) || activeMethod(t, store) != "mcp-oauth" {
		t.Fatalf("restart: %+v rest=%v active=%q", st, store.has(restCredentialKey), activeMethod(t, store))
	}
}

// The old credential cannot be deleted: the switch still holds (the active
// record decides), the failure is reported, and cleanup is retried.
func TestSwitchWithKeychainDeleteFailure(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	r.f.defaultTools()
	store := newFaultyStore()
	locks := realTempDir(t)
	p := twin(t, r.f, store, locks)
	ctx := context.Background()
	if _, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
		t.Fatal(err)
	}
	store.setFault(restCredentialKey, true, false)
	info, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: noBrowser})
	if err != nil {
		t.Fatal(err)
	}
	if info.Method != "mcp-oauth" || !hasWarning(info.Warnings, datasource.WarnCleanupPending) {
		t.Fatalf("connect info = %+v", info)
	}
	// A restart uses MCP even though the REST token is still stored.
	restart := twin(t, r.f, store, locks)
	st, _ := restart.AuthStatus(ctx)
	if st.Method != "mcp-oauth" || !store.has(restCredentialKey) || !hasWarning(st.Warnings, datasource.WarnCleanupPending) {
		t.Fatalf("restart status = %+v (rest stored %v)", st, store.has(restCredentialKey))
	}
	// Once the Keychain cooperates the leftover goes away on its own.
	store.setFault(restCredentialKey, false, false)
	st, _ = restart.AuthStatus(ctx)
	if store.has(restCredentialKey) || len(st.Warnings) != 0 || st.Method != "mcp-oauth" {
		t.Fatalf("cleanup not retried: %+v", st)
	}
}

// Switching away from OAuth while Notion refuses the revocation: the local
// grant is gone, REST is active, and the user is told the old grant may live on.
func TestSwitchWithRemoteRevocationFailure(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	r.f.defaultTools()
	store := newMemStore()
	locks := realTempDir(t)
	p := twin(t, r.f, store, locks)
	ctx := context.Background()
	if _, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: noBrowser}); err != nil {
		t.Fatal(err)
	}
	r.f.revokeStatus.Store(http.StatusInternalServerError)
	info, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA})
	if err != nil {
		t.Fatal(err)
	}
	if info.Method != "rest-token" || !hasWarning(info.Warnings, datasource.WarnRemoteRevokeFailed) || store.has(mcpCredentialKey) {
		t.Fatalf("info = %+v, grant stored %v", info, store.has(mcpCredentialKey))
	}
	if st, _ := twin(t, r.f, store, locks).AuthStatus(ctx); st.Method != "rest-token" {
		t.Fatalf("restart = %+v", st)
	}

	// Disconnecting with a failing revocation endpoint reports it too.
	if _, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: noBrowser}); err != nil {
		t.Fatal(err)
	}
	res, err := p.Disconnect(ctx)
	if err != nil || res.RemoteRevoked || res.RemoteDetail == "" || !res.LocalCleared {
		t.Fatalf("disconnect = %+v, %v", res, err)
	}
}

// A crash at any point of a switch leaves one well-defined connection.
func TestInterruptedSwitchRecovery(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	r.f.defaultTools()
	ctx := context.Background()
	restData, _ := json.Marshal(restSecret{Token: tokenA})
	seed := func(t *testing.T, active string, mcp, rest bool) (*memStore, *Provider) {
		store := newMemStore()
		locks := realTempDir(t)
		if mcp {
			gs := datasource.GrantStore{Store: store, Key: mcpCredentialKey, LockDir: locks}
			if err := gs.Save(ctx, r.f.testGrant()); err != nil {
				t.Fatal(err)
			}
		}
		if rest {
			_ = store.Set(restCredentialKey, restData)
		}
		if active != "" {
			_ = setActive(store, active)
		}
		return store, twin(t, r.f, store, locks)
	}
	cases := []struct {
		name       string
		active     string
		mcp, rest  bool
		wantMethod string
		wantMCP    bool
		wantREST   bool
	}{
		{"flipped to REST, old grant not yet removed", "rest-token", true, true, "rest-token", false, true},
		{"new REST token written, record not flipped", "mcp-oauth", true, true, "mcp-oauth", true, false},
		{"stored before M1 (no record), both present", "", true, true, "mcp-oauth", true, false},
		{"stored before M1, REST only", "", false, true, "rest-token", false, true},
		{"disconnected, leftovers present", "none", true, true, "", false, false},
		{"record names a method whose credential is gone", "mcp-oauth", false, true, "", false, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := r.f.revoked.Load()
			store, p := seed(t, tc.active, tc.mcp, tc.rest)
			st, err := p.AuthStatus(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if tc.wantMethod == "" && st.State != datasource.AuthDisconnected {
				t.Fatalf("want disconnected, got %+v", st)
			}
			if tc.wantMethod != "" && (st.State != datasource.AuthConnected || st.Method != tc.wantMethod) {
				t.Fatalf("want %s, got %+v", tc.wantMethod, st)
			}
			if store.has(mcpCredentialKey) != tc.wantMCP || store.has(restCredentialKey) != tc.wantREST {
				t.Fatalf("stored mcp=%v rest=%v, want %v %v", store.has(mcpCredentialKey), store.has(restCredentialKey), tc.wantMCP, tc.wantREST)
			}
			if tc.mcp && !tc.wantMCP && r.f.revoked.Load() == before {
				t.Error("a stale grant must be revoked, not just deleted")
			}
		})
	}
}

// If the active record cannot be written, the half-written new credential is
// rolled back and the previous connection is untouched.
func TestActiveRecordWriteFailureRollsBack(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA], r.tokens[tokenB] = "A", "B"
	r.f.defaultTools()
	store := newFaultyStore()
	p := twin(t, r.f, store, realTempDir(t))
	ctx := context.Background()
	if _, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: noBrowser}); err != nil {
		t.Fatal(err)
	}
	store.setFault(activeKey, false, true)
	if _, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); !errors.Is(err, datasource.ErrKeychainDenied) {
		t.Fatalf("want the Keychain failure, got %v", err)
	}
	if store.has(restCredentialKey) || !store.has(mcpCredentialKey) || activeMethod(t, store) != "mcp-oauth" {
		t.Fatalf("not rolled back: rest=%v mcp=%v active=%q", store.has(restCredentialKey), store.has(mcpCredentialKey), activeMethod(t, store))
	}
	// Disconnect cannot even record "none": nothing changes and it says so.
	if _, err := p.Disconnect(ctx); err == nil || !store.has(mcpCredentialKey) {
		t.Fatalf("disconnect with an unwritable record: %v", err)
	}
	store.setFault(activeKey, false, false)
	store.setFault(mcpCredentialKey, true, false)
	res, err := p.Disconnect(ctx)
	if err != nil || res.LocalCleared || !hasWarning(res.Warnings, datasource.WarnCleanupPending) {
		t.Fatalf("disconnect with a stuck grant = %+v, %v", res, err)
	}
	if st, _ := p.AuthStatus(ctx); st.State != datasource.AuthDisconnected {
		t.Fatalf("must be disconnected regardless: %+v", st)
	}
}

// A cancel that lands after validation but before the commit writes nothing,
// and a freshly minted OAuth grant is revoked.
func TestCancelBeforeCommitWritesNothing(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	r.f.defaultTools()
	for _, method := range []string{datasource.MethodRESTToken, datasource.MethodMCPOAuth} {
		t.Run(method, func(t *testing.T) {
			store := newMemStore()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			before := r.f.revoked.Load()
			p := twin(t, r.f, store, realTempDir(t), func(o *Options) {
				o.beforeCommit = func(context.Context) { cancel() }
			})
			_, err := p.Connect(ctx, datasource.ConnectOptions{Method: method, Token: tokenA, OpenBrowser: noBrowser})
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("want cancellation, got %v", err)
			}
			if store.has(restCredentialKey) || store.has(mcpCredentialKey) || store.has(activeKey) {
				t.Fatal("credentials written after cancel")
			}
			if method == datasource.MethodMCPOAuth && r.f.revoked.Load() == before {
				t.Error("the fresh grant was not revoked")
			}
		})
	}
}

// Re-login in another process (same DCR client, new authorization) must drop
// the cached session and token; a refresh rotation must not.
func TestCrossProcessOAuthReplacementRevalidates(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	workspaceFor := map[string]string{"access-ONE": "Workspace One", "access-TWO": "Workspace Two", "access-TWO-rotated": "Workspace Two"}
	var seen []string
	var mu sync.Mutex
	f.tool(toolGetSelf, func(map[string]any) map[string]any {
		b, _ := f.bearer.Load().(string)
		return toolResult(map[string]any{"bot": map[string]any{"workspace_name": workspaceFor[b]}})
	})
	f.tool(toolSearch, func(map[string]any) map[string]any {
		b, _ := f.bearer.Load().(string)
		mu.Lock()
		seen = append(seen, b)
		mu.Unlock()
		return toolResult(map[string]any{"results": []any{}})
	})
	store := newMemStore()
	locks := realTempDir(t)
	gs := datasource.GrantStore{Store: store, Key: mcpCredentialKey, LockDir: locks}
	save := func(grantID, access string) {
		g := f.testGrant()
		g.GrantID, g.AccessToken = grantID, access
		if err := gs.Save(context.Background(), g); err != nil {
			t.Fatal(err)
		}
	}
	save("gen-1", "access-ONE")
	_ = setActive(store, datasource.MethodMCPOAuth)
	p := twin(t, f, store, locks)
	ctx := context.Background()
	if st, _ := p.AuthStatus(ctx); st.WorkspaceName != "Workspace One" {
		t.Fatalf("status = %+v", st)
	}
	listed := f.count("tools/list")

	save("gen-2", "access-TWO") // another process signed in again
	if _, err := p.Search(ctx, datasource.SearchRequest{Query: "q"}); err != nil {
		t.Fatal(err)
	}
	if st, _ := p.AuthStatus(ctx); st.WorkspaceName != "Workspace Two" {
		t.Fatalf("identity not revalidated: %+v", st)
	}
	if f.count("tools/list") != listed+1 {
		t.Fatalf("capabilities not revalidated: tools/list %d → %d", listed, f.count("tools/list"))
	}
	mu.Lock()
	last := seen[len(seen)-1]
	mu.Unlock()
	if last != "access-TWO" {
		t.Fatalf("request used %q, want the new grant's token", last)
	}

	listed = f.count("tools/list")
	save("gen-2", "access-TWO-rotated") // refresh rotation elsewhere: same generation
	if _, err := p.Search(ctx, datasource.SearchRequest{Query: "q"}); err != nil {
		t.Fatal(err)
	}
	if f.count("tools/list") != listed {
		t.Fatal("a refresh rotation must keep the session warm")
	}
}

func TestRemoteRevocationFeatureFollowsGrant(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	for _, endpoint := range []string{"", "revoke"} {
		store := newMemStore()
		p := twin(t, f, store, realTempDir(t), func(o *Options) {
			o.Login = func(context.Context, *mcpclient.OAuthConfig) (*mcpclient.Grant, error) {
				g := f.testGrant()
				if endpoint == "" {
					g.RevocationEndpoint = ""
				}
				return g, nil
			}
		})
		info, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: noBrowser})
		if err != nil {
			t.Fatal(err)
		}
		if got := info.Features[datasource.FeatureRemoteRevocation]; got != (endpoint != "") {
			t.Errorf("endpoint %q: remoteRevocation = %v", endpoint, got)
		}
		if st, _ := twin(t, f, store, realTempDir(t)).AuthStatus(context.Background()); st.Features[datasource.FeatureRemoteRevocation] != (endpoint != "") {
			t.Errorf("endpoint %q after restart: %v", endpoint, st.Features)
		}
	}
}

// Real Notion database / data source objects carry title property
// *definitions* ("title": {}); their name is the top-level title array.
func TestRESTSearchDecodesDatabaseAndDataSourceObjects(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	p := twin(t, r.f, newMemStore(), realTempDir(t))
	if _, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
		t.Fatal(err)
	}
	r.f.replace(func(w http.ResponseWriter, req *http.Request) {
		writeJSON(w, 200, map[string]any{"object": "list", "results": []any{
			map[string]any{"object": "page", "id": nid(1), "properties": map[string]any{
				"Status": map[string]any{"type": "status", "status": map[string]any{"name": "Done"}},
				"Name":   map[string]any{"type": "title", "title": []any{map[string]any{"plain_text": "Spec"}}},
			}},
			map[string]any{"object": "database", "id": nid(2), "title": []any{map[string]any{"plain_text": "Roadmap DB"}},
				"properties": map[string]any{"Name": map[string]any{"id": "title", "type": "title", "title": map[string]any{}}}},
			map[string]any{"object": "data_source", "id": nid(3), "title": []any{map[string]any{"plain_text": "Tasks"}},
				"properties": map[string]any{"Task": map[string]any{"id": "title", "name": "Task", "type": "title", "title": map[string]any{}}}},
		}})
	})
	items, err := p.Search(context.Background(), datasource.SearchRequest{Query: "x"})
	if err != nil {
		t.Fatalf("mixed results must decode: %v", err)
	}
	if len(items) != 3 || items[0].Title != "Spec" || items[1].Title != "Roadmap DB" || items[1].Kind != "database" || items[2].Title != "Tasks" || items[2].Kind != "database" {
		t.Fatalf("items = %+v", items)
	}
}

// Child pages nested under paragraphs are found; any other nested content we
// do not scan marks the page incomplete instead of silently missing pages.
func TestRESTNestedParagraphsAndSkippedChildren(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	root, para1, hidden, tbl, embed := nid(1), nid(2), nid(3), nid(4), nid(5)
	r.pages[root] = "Root"
	r.children[root] = []map[string]any{
		{"object": "block", "id": para1, "type": "paragraph", "has_children": true, "paragraph": map[string]any{}},
		{"object": "block", "id": tbl, "type": "table", "has_children": true, "table": map[string]any{}},
	}
	r.children[para1] = []map[string]any{childPage(hidden, "Under a paragraph")}
	p := twin(t, r.f, newMemStore(), realTempDir(t))
	if _, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
		t.Fatal(err)
	}
	tree, err := p.InspectTree(context.Background(), root, datasource.TreeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if titles(tree.Root.Children) != "Under a paragraph" || tree.Truncated {
		t.Fatalf("children=%s truncated=%v (tables never hold pages)", titles(tree.Root.Children), tree.Truncated)
	}

	r.children[root] = append(r.children[root], map[string]any{"object": "block", "id": embed, "type": "unsupported_future_block", "has_children": true})
	tree, err = p.InspectTree(context.Background(), root, datasource.TreeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if tree.Root.TruncatedBy != datasource.TruncatedScanLimit || !tree.Truncated {
		t.Fatalf("skipped nested content must mark the node incomplete: %+v", tree.Root)
	}
}

// An MCP HTTP 429 carries Retry-After in a header; it is honored.
func TestMCPHTTP429HonorsRetryAfterHeader(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	store := newMemStore()
	f.connectedMCP(t, store)
	var mu sync.Mutex
	var slept []time.Duration
	virtual := time.Now()
	p := f.provider(t, store, func(o *Options) {
		o.Limiter.Now = func() time.Time { mu.Lock(); defer mu.Unlock(); return virtual }
		o.Limiter.Sleep = func(ctx context.Context, d time.Duration) error {
			mu.Lock()
			slept = append(slept, d)
			virtual = virtual.Add(max(d, 0))
			mu.Unlock()
			return ctx.Err()
		}
	})
	if _, err := p.AuthStatus(context.Background()); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	f.replace(func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		var msg struct {
			Method string `json:"method"`
		}
		_ = json.Unmarshal(body, &msg)
		if msg.Method == "tools/call" && calls.Add(1) == 1 {
			w.Header().Set("Retry-After", "4")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		req.Body = io.NopCloser(bytes.NewReader(body))
		f.mux.ServeHTTP(w, req)
	})
	_, err := p.Search(context.Background(), datasource.SearchRequest{Query: "q"})
	if err != nil || calls.Load() != 2 {
		t.Fatalf("search after a 429: %v (tool calls %d)", err, calls.Load())
	}
	mu.Lock()
	defer mu.Unlock()
	var four bool
	for _, d := range slept {
		if d >= 3900*time.Millisecond && d <= 4*time.Second {
			four = true
		}
	}
	if !four {
		t.Fatalf("Retry-After: 4 not honored, slept %v", slept)
	}
}
