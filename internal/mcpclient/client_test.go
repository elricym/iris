package mcpclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func newTestClient(t *testing.T, h http.Handler, opts ClientOptions) (*Client, *httptest.Server) {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	if st, ok := opts.TokenSource.(*staticTokens); ok {
		st.resource, _ = CanonicalResource(srv.URL + "/mcp")
	}
	c, err := NewClient(srv.URL+"/mcp", opts)
	if err != nil {
		t.Fatal(err)
	}
	return c, srv
}

func TestNewClientRejectsInsecureRemote(t *testing.T) {
	if _, err := NewClient("http://mcp.notion.com/mcp", ClientOptions{}); err == nil {
		t.Fatal("plain http remote accepted")
	}
	if _, err := NewClient("https://mcp.notion.com/mcp", ClientOptions{}); err != nil {
		t.Fatal(err)
	}
}

func TestInitializeHandshakeAndHeaders(t *testing.T) {
	f := newFakeMCP(t)
	f.toolPages = [][]Tool{{{Name: "notion-search"}}}
	c, _ := newTestClient(t, f, ClientOptions{})
	tools, err := c.ListTools(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(tools) != 1 || tools[0].Name != "notion-search" {
		t.Fatalf("tools %+v", tools)
	}
	reqs := f.recorded()
	if len(reqs) != 3 || reqs[0].Method != "initialize" || reqs[1].Method != "notifications/initialized" || reqs[2].Method != "tools/list" {
		t.Fatalf("request sequence %+v", reqs)
	}
	if reqs[0].Session != "" || reqs[0].Header.Get("MCP-Protocol-Version") != "" {
		t.Fatal("initialize must not carry session or version headers")
	}
	for _, r := range reqs[1:] {
		if r.Session != "sess-1" || r.Header.Get("MCP-Protocol-Version") != ProtocolVersion {
			t.Fatalf("%s headers: session %q version %q", r.Method, r.Session, r.Header.Get("MCP-Protocol-Version"))
		}
	}
	if c.SessionID() != "sess-1" || c.ServerInfo().ServerInfo.Name != "fake" {
		t.Fatalf("session %q info %+v", c.SessionID(), c.ServerInfo())
	}
}

func TestStatelessServerAndOlderRevision(t *testing.T) {
	f := newFakeMCP(t)
	f.stateless = true
	f.version = "2025-03-26"
	c, _ := newTestClient(t, f, ClientOptions{})
	if _, err := c.ListTools(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, r := range f.recorded()[1:] {
		if r.Session != "" || r.Header.Get("MCP-Protocol-Version") != "2025-03-26" {
			t.Fatalf("headers %+v", r)
		}
	}
}

func TestUnsupportedProtocolVersionRejected(t *testing.T) {
	f := newFakeMCP(t)
	f.version = "2024-11-05"
	c, _ := newTestClient(t, f, ClientOptions{})
	if _, err := c.Initialize(context.Background()); err == nil || !strings.Contains(err.Error(), "unsupported protocol version") {
		t.Fatalf("err = %v", err)
	}
}

func TestPaginatedToolsList(t *testing.T) {
	f := newFakeMCP(t)
	f.sse = true
	for p := 0; p < 3; p++ {
		var page []Tool
		for i := 0; i < 2; i++ {
			page = append(page, Tool{Name: fmt.Sprintf("tool-%d-%d", p, i)})
		}
		f.toolPages = append(f.toolPages, page)
	}
	c, _ := newTestClient(t, f, ClientOptions{})
	tools, err := c.ListTools(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(tools) != 6 || tools[5].Name != "tool-2-1" {
		t.Fatalf("tools %+v", tools)
	}
}

func TestPaginationRepeatedCursorStops(t *testing.T) {
	mux := http.NewServeMux()
	f := newFakeMCP(t)
	mux.Handle("/mcp", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Mcp-Session-Id") == "" {
			f.ServeHTTP(w, r)
			return
		}
		var msg rpcMessage
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &msg)
		if len(msg.ID) == 0 {
			w.WriteHeader(202)
			return
		}
		writeJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": map[string]any{"tools": []Tool{{Name: "x"}}, "nextCursor": "same"}})
	}))
	c, _ := newTestClient(t, mux, ClientOptions{})
	if _, err := c.ListTools(context.Background()); err == nil || !strings.Contains(err.Error(), "repeated cursor") {
		t.Fatalf("err = %v", err)
	}
}

func TestSSEResponseLargeMultilineCRLFInterleaved(t *testing.T) {
	big := strings.Repeat("页面内容 Notion ✓ ", 12000) // ~250 KB, far beyond bufio.Scanner's 64 KB
	f := newFakeMCP(t)
	var notes []string
	var notesMu sync.Mutex
	f.callHandler = func(name string, _ json.RawMessage) (any, *RPCError) {
		return map[string]any{"content": []map[string]any{{"type": "text", "text": big}}}, nil
	}
	f.sseWriter = func(w http.ResponseWriter, id json.RawMessage, result any) {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.WriteHeader(200)
		fl := w.(http.Flusher)
		resp, _ := json.MarshalIndent(map[string]any{"jsonrpc": "2.0", "id": id, "result": result}, "", "  ")
		// comment + keep-alive, interleaved notification, a stale response for
		// another id, a server ping request, then the real response split over
		// many data: lines with CRLF line endings.
		io.WriteString(w, ": keep-alive\r\n\r\n")
		io.WriteString(w, "event: message\r\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progress\":1}}\r\n\r\n")
		fl.Flush()
		io.WriteString(w, "data: {\"jsonrpc\":\"2.0\",\"id\":999,\"result\":{}}\r\n\r\n")
		io.WriteString(w, "event: other\r\ndata: not json at all\r\n\r\n")
		io.WriteString(w, "id: 7\r\ndata: {\"jsonrpc\":\"2.0\",\"id\":\"srv-1\",\"method\":\"ping\"}\r\n\r\n")
		io.WriteString(w, "id: 8\r\nevent: message\r\n")
		for _, line := range strings.Split(string(resp), "\n") {
			io.WriteString(w, "data: "+line+"\r\n")
		}
		io.WriteString(w, "\r\n")
	}
	c, _ := newTestClient(t, f, ClientOptions{OnNotification: func(method string, _ json.RawMessage) {
		notesMu.Lock()
		notes = append(notes, method)
		notesMu.Unlock()
	}})
	res, err := c.CallTool(context.Background(), "notion-fetch", map[string]any{"id": "x"})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Content) != 1 || res.Content[0].Text != big {
		t.Fatalf("large payload corrupted (len %d)", len(res.Content[0].Text))
	}
	if len(res.Raw) < len(big) {
		t.Fatal("raw result not kept")
	}
	notesMu.Lock()
	defer notesMu.Unlock()
	if len(notes) != 1 || notes[0] != "notifications/progress" {
		t.Fatalf("notifications %v", notes)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.clientReplies) != 1 || string(f.clientReplies[0].ID) != `"srv-1"` || f.clientReplies[0].Result == nil {
		t.Fatalf("ping reply %+v", f.clientReplies)
	}
}

func TestResponseSizeLimit(t *testing.T) {
	for _, sse := range []bool{false, true} {
		f := newFakeMCP(t)
		f.sse = sse
		f.callHandler = func(string, json.RawMessage) (any, *RPCError) {
			return map[string]any{"content": []map[string]any{{"type": "text", "text": strings.Repeat("x", 4096)}}}, nil
		}
		c, _ := newTestClient(t, f, ClientOptions{MaxResponseBytes: 1024})
		if _, err := c.CallTool(context.Background(), "t", nil); !errors.Is(err, ErrResponseTooLarge) {
			t.Fatalf("sse=%v err = %v", sse, err)
		}
	}
}

func TestSSEStreamEndsWithoutResponse(t *testing.T) {
	f := newFakeMCP(t)
	f.callHandler = func(string, json.RawMessage) (any, *RPCError) { return map[string]any{}, nil }
	f.sseWriter = func(w http.ResponseWriter, _ json.RawMessage, _ any) {
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\"}\n\n")
	}
	c, _ := newTestClient(t, f, ClientOptions{})
	if _, err := c.CallTool(context.Background(), "t", nil); !errors.Is(err, ErrNoResponse) {
		t.Fatalf("err = %v", err)
	}
}

func TestErrorSeparation(t *testing.T) {
	f := newFakeMCP(t)
	f.callHandler = func(name string, _ json.RawMessage) (any, *RPCError) {
		switch name {
		case "rpc-fail":
			return nil, &RPCError{Code: -32602, Message: "invalid params"}
		case "tool-fail":
			return map[string]any{"isError": true, "content": []map[string]any{{"type": "text", "text": "page not found"}}}, nil
		}
		return map[string]any{"content": []map[string]any{{"type": "text", "text": "ok"}}}, nil
	}
	mux := http.NewServeMux()
	var fail500 atomic.Bool
	mux.Handle("/mcp", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fail500.Load() {
			http.Error(w, "boom", http.StatusInternalServerError)
			return
		}
		f.ServeHTTP(w, r)
	}))
	c, _ := newTestClient(t, mux, ClientOptions{})
	ctx := context.Background()

	var rpcErr *RPCError
	if _, err := c.CallTool(ctx, "rpc-fail", nil); !errors.As(err, &rpcErr) || rpcErr.Code != -32602 {
		t.Fatalf("rpc err = %v", err)
	}
	res, err := c.CallTool(ctx, "tool-fail", nil)
	var toolErr *ToolError
	if !errors.As(err, &toolErr) || res == nil || !res.IsError || !strings.Contains(err.Error(), "page not found") {
		t.Fatalf("tool err = %v, res %+v", err, res)
	}
	if errors.As(err, &rpcErr) {
		t.Fatal("tool error must not look like an RPC error")
	}
	fail500.Store(true)
	var httpErr *HTTPError
	if _, err := c.CallTool(ctx, "ok", nil); !errors.As(err, &httpErr) || httpErr.StatusCode != 500 {
		t.Fatalf("http err = %v", err)
	}
}

func TestSessionExpiryRecovery(t *testing.T) {
	f := newFakeMCP(t)
	f.toolPages = [][]Tool{{{Name: "a"}}}
	c, _ := newTestClient(t, f, ClientOptions{})
	ctx := context.Background()
	if _, err := c.ListTools(ctx); err != nil {
		t.Fatal(err)
	}
	f.expireSessions()
	if _, err := c.ListTools(ctx); err != nil {
		t.Fatalf("after expiry: %v", err)
	}
	if c.SessionID() != "sess-2" {
		t.Fatalf("session = %q, want re-initialized sess-2", c.SessionID())
	}
	var methods []string
	for _, r := range f.recorded() {
		methods = append(methods, r.Method+"@"+r.Session)
	}
	want := "initialize@ notifications/initialized@sess-1 tools/list@sess-1 tools/list@sess-1 initialize@ notifications/initialized@sess-2 tools/list@sess-2"
	if got := strings.Join(methods, " "); got != want {
		t.Fatalf("sequence\n got %s\nwant %s", got, want)
	}
}

func TestSessionExpiryRetriesOnlyOnce(t *testing.T) {
	f := newFakeMCP(t)
	mux := http.NewServeMux()
	mux.Handle("/mcp", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var msg rpcMessage
		_ = json.Unmarshal(body, &msg)
		if msg.Method == "tools/list" {
			http.Error(w, "gone", http.StatusNotFound)
			return
		}
		r.Body = io.NopCloser(strings.NewReader(string(body)))
		f.ServeHTTP(w, r)
	}))
	c, _ := newTestClient(t, mux, ClientOptions{})
	if _, err := c.ListTools(context.Background()); !errors.Is(err, ErrSessionExpired) {
		t.Fatalf("err = %v", err)
	}
}

func TestCloseDeletesSession(t *testing.T) {
	f := newFakeMCP(t)
	c, _ := newTestClient(t, f, ClientOptions{})
	if _, err := c.Initialize(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := c.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	n := len(f.sessions)
	f.mu.Unlock()
	if n != 0 || c.SessionID() != "" {
		t.Fatal("session not terminated")
	}
}

func TestInvalidSessionIDRejected(t *testing.T) {
	c, _ := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var msg rpcMessage
		_ = json.NewDecoder(r.Body).Decode(&msg)
		w.Header().Set("Mcp-Session-Id", "bad id\x7f")
		writeJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": map[string]any{"protocolVersion": ProtocolVersion}})
	}), ClientOptions{})
	if _, err := c.Initialize(context.Background()); err == nil {
		t.Fatal("invalid session id accepted")
	}
}

// staticTokens is a TokenSource whose first token is rejected by the server.
type staticTokens struct {
	resource  string
	mu        sync.Mutex
	current   string
	refreshes int
	rejected  []string
}

func (s *staticTokens) Resource() string { return s.resource }

func (s *staticTokens) Token(context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.current, nil
}

func (s *staticTokens) ForceRefresh(_ context.Context, rejected string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refreshes++
	s.rejected = append(s.rejected, rejected)
	s.current = "good"
	return s.current, nil
}

func TestUnauthorizedRefreshAndRetry(t *testing.T) {
	f := newFakeMCP(t)
	f.toolPages = [][]Tool{{{Name: "a"}}}
	mux := http.NewServeMux()
	mux.Handle("/mcp", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer good" {
			w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
			http.Error(w, "nope", http.StatusUnauthorized)
			return
		}
		f.ServeHTTP(w, r)
	}))
	ts := &staticTokens{current: "expired"}
	c, _ := newTestClient(t, mux, ClientOptions{TokenSource: ts})
	if _, err := c.ListTools(context.Background()); err != nil {
		t.Fatal(err)
	}
	if ts.refreshes != 1 || ts.rejected[0] != "expired" {
		t.Fatalf("refreshes %d rejected %v", ts.refreshes, ts.rejected)
	}
}

func TestUnauthorizedTwiceSurfacesChallenge(t *testing.T) {
	c, _ := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token", resource_metadata="https://x/.well-known/oauth-protected-resource/mcp"`)
		http.Error(w, "nope", http.StatusUnauthorized)
	}), ClientOptions{TokenSource: &staticTokens{current: "bad"}})
	_, err := c.Initialize(context.Background())
	var he *HTTPError
	if !errors.Is(err, ErrUnauthorized) || !errors.As(err, &he) || he.WWWAuthenticate == nil || he.WWWAuthenticate.ResourceMetadata == "" {
		t.Fatalf("err = %v", err)
	}
}

// TestEndToEndOAuthAndMCP wires Login → TokenManager → Client against the fake
// authorization server whose /mcp endpoint enforces bearer tokens, including a
// server-side token expiry that forces a 401 → refresh → retry.
func TestEndToEndOAuthAndMCP(t *testing.T) {
	fa := newFakeAS(t)
	fa.challengeMetadata = true
	f := newFakeMCP(t)
	f.toolPages = [][]Tool{{{Name: "notion-search"}, {Name: "notion-fetch"}}}
	fa.mcp = f

	g := fa.login(t)
	st := &MemoryTokenStore{}
	if err := st.Save(context.Background(), g); err != nil {
		t.Fatal(err)
	}
	tm := newManager(t, fa, st, nil)
	c, err := NewClient(fa.mcpURL(), ClientOptions{HTTPClient: fa.srv.Client(), TokenSource: tm})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if tools, err := c.ListTools(ctx); err != nil || len(tools) != 2 {
		t.Fatalf("ListTools = %v, %v", tools, err)
	}
	// Server invalidates the access token early (still unexpired locally).
	fa.mu.Lock()
	delete(fa.access, g.AccessToken)
	fa.mu.Unlock()
	if _, err := c.ListTools(ctx); err != nil {
		t.Fatalf("after server-side expiry: %v", err)
	}
	if fa.refreshCount() != 1 {
		t.Fatalf("refreshes = %d", fa.refreshCount())
	}
	res, err := tm.Revoke(ctx)
	if err != nil || !res.RemoteRevoked {
		t.Fatalf("revoke %+v %v", res, err)
	}
	if _, err := c.ListTools(ctx); !errors.Is(err, ErrRevoked) {
		t.Fatalf("after revoke err = %v", err)
	}
}

func TestConcurrentSessionRecovery(t *testing.T) {
	f := newFakeMCP(t)
	f.toolPages = [][]Tool{{{Name: "a"}}}
	c, _ := newTestClient(t, f, ClientOptions{})
	ctx := context.Background()
	if _, err := c.ListTools(ctx); err != nil {
		t.Fatal(err)
	}
	for round := 0; round < 3; round++ {
		f.expireSessions()
		var wg sync.WaitGroup
		errs := make(chan error, 16)
		for i := 0; i < 16; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, err := c.ListTools(ctx); err != nil {
					errs <- err
				}
			}()
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			t.Fatalf("round %d: %v", round, err)
		}
	}
	for _, r := range f.recorded() {
		if r.Method == "tools/list" && r.Session == "" {
			t.Fatal("a request went out without a session after concurrent recovery")
		}
	}
}

func TestJSONRPCEnvelopeValidation(t *testing.T) {
	cases := map[string]string{
		"wrong version":         `{"jsonrpc":"1.0","id":%s,"result":{}}`,
		"result and error":      `{"jsonrpc":"2.0","id":%s,"result":{},"error":{"code":1,"message":"x"}}`,
		"neither":               `{"jsonrpc":"2.0","id":%s}`,
		"result and null error": `{"jsonrpc":"2.0","id":%s,"result":{},"error":null}`,
		"only null error":       `{"jsonrpc":"2.0","id":%s,"error":null}`,
		"non-object error":      `{"jsonrpc":"2.0","id":%s,"error":"boom"}`,
	}
	for name, tmpl := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFakeMCP(t)
			mux := http.NewServeMux()
			mux.Handle("/mcp", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				var msg rpcMessage
				_ = json.Unmarshal(body, &msg)
				if msg.Method == "tools/list" {
					w.Header().Set("Content-Type", "application/json")
					fmt.Fprintf(w, tmpl, msg.ID)
					return
				}
				r.Body = io.NopCloser(strings.NewReader(string(body)))
				f.ServeHTTP(w, r)
			}))
			c, _ := newTestClient(t, mux, ClientOptions{})
			if _, err := c.ListTools(context.Background()); err == nil {
				t.Fatal("malformed JSON-RPC response accepted")
			}
		})
	}
}
