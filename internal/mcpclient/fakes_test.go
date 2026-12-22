package mcpclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeAS is a TLS OAuth 2.1 authorization server + protected MCP resource that
// enforces the same rules as mcp.notion.com: DCR public clients, PKCE S256,
// resource indicators, rotating refresh tokens with reuse detection (reusing
// a consumed refresh token revokes the whole token family).
type fakeAS struct {
	t   *testing.T
	srv *httptest.Server

	mu            sync.Mutex
	seq           int
	clients       map[string][]string // client_id -> redirect_uris
	codes         map[string]authCode
	refresh       map[string]*refreshState
	access        map[string]int // access token -> family
	revokedFamily map[int]bool
	revokedTokens []string
	refreshForms  []url.Values
	tokenForms    []url.Values
	authParams    url.Values
	reuseDetected bool

	// knobs
	expiresIn            int
	prmPath              string // where protected resource metadata is served
	prmResource          string // overrides the "resource" in that document
	challengeMetadata    bool   // put resource_metadata in WWW-Authenticate
	issuerOverride       string
	noRevocationEndpoint bool
	failRevoke           bool
	sendIss              bool
	issValue             string
	refreshGate          chan struct{}
	refreshStarted       chan struct{}
	failRefreshWith      string
	// refreshMode simulates an answer lost after the server already rotated:
	// "drop" (connection closed), "truncate" (partial body), "502" (gateway error).
	refreshMode  string
	registerHook func(redirectURIs []string)
	mcp          http.Handler // handler for /mcp after the bearer check
}

type authCode struct {
	clientID, redirectURI, challenge, resource string
}

type refreshState struct {
	clientID string
	family   int
	used     bool
}

func newFakeAS(t *testing.T) *fakeAS {
	t.Helper()
	fa := &fakeAS{
		t:             t,
		clients:       map[string][]string{},
		codes:         map[string]authCode{},
		refresh:       map[string]*refreshState{},
		access:        map[string]int{},
		revokedFamily: map[int]bool{},
		expiresIn:     3600,
		prmPath:       "/.well-known/oauth-protected-resource/mcp",
		sendIss:       true,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", fa.wellKnown)
	mux.HandleFunc("/mcp", fa.handleMCP)
	mux.HandleFunc("/register", fa.handleRegister)
	mux.HandleFunc("/token", fa.handleToken)
	mux.HandleFunc("/revoke", fa.handleRevoke)
	fa.srv = httptest.NewTLSServer(mux)
	t.Cleanup(fa.srv.Close)
	return fa
}

func (fa *fakeAS) issuer() string { return fa.srv.URL }
func (fa *fakeAS) mcpURL() string { return fa.srv.URL + "/mcp" }

func (fa *fakeAS) next(prefix string) string {
	fa.seq++
	return fmt.Sprintf("%s-%d", prefix, fa.seq)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (fa *fakeAS) wellKnown(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case fa.prmPath:
		res := fa.mcpURL()
		if fa.prmResource != "" {
			res = fa.prmResource
		}
		writeJSON(w, 200, map[string]any{"resource": res, "authorization_servers": []string{fa.issuer()}})
	case "/.well-known/oauth-authorization-server":
		iss := fa.issuer()
		if fa.issuerOverride != "" {
			iss = fa.issuerOverride
		}
		meta := map[string]any{
			"issuer":                                iss,
			"authorization_endpoint":                fa.srv.URL + "/authorize",
			"token_endpoint":                        fa.srv.URL + "/token",
			"registration_endpoint":                 fa.srv.URL + "/register",
			"response_types_supported":              []string{"code"},
			"grant_types_supported":                 []string{"authorization_code", "refresh_token"},
			"code_challenge_methods_supported":      []string{"S256"},
			"token_endpoint_auth_methods_supported": []string{"client_secret_basic", "none"},
		}
		if !fa.noRevocationEndpoint {
			meta["revocation_endpoint"] = fa.srv.URL + "/revoke"
		}
		writeJSON(w, 200, meta)
	default:
		http.NotFound(w, r)
	}
}

func (fa *fakeAS) handleMCP(w http.ResponseWriter, r *http.Request) {
	tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	fa.mu.Lock()
	fam, ok := fa.access[tok]
	valid := ok && !fa.revokedFamily[fam]
	fa.mu.Unlock()
	if !valid {
		ch := `Bearer error="invalid_token"`
		if fa.challengeMetadata {
			ch += `, resource_metadata="` + fa.srv.URL + fa.prmPath + `"`
		}
		w.Header().Set("WWW-Authenticate", ch)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if fa.mcp != nil {
		fa.mcp.ServeHTTP(w, r)
		return
	}
	http.Error(w, "no mcp handler", http.StatusNotImplemented)
}

func (fa *fakeAS) handleRegister(w http.ResponseWriter, r *http.Request) {
	var req struct {
		RedirectURIs            []string `json:"redirect_uris"`
		RedirectURI             string   `json:"redirect_uri"`
		TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
		GrantTypes              []string `json:"grant_types"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, 400, map[string]string{"error": "invalid_client_metadata"})
		return
	}
	if req.RedirectURI != "" || len(req.RedirectURIs) != 1 || req.TokenEndpointAuthMethod != "none" {
		writeJSON(w, 400, map[string]string{"error": "invalid_client_metadata", "error_description": "need plural redirect_uris and auth method none"})
		return
	}
	if fa.registerHook != nil {
		fa.registerHook(req.RedirectURIs)
	}
	fa.mu.Lock()
	id := fa.next("client")
	fa.clients[id] = req.RedirectURIs
	fa.mu.Unlock()
	writeJSON(w, 201, map[string]any{"client_id": id, "redirect_uris": req.RedirectURIs, "token_endpoint_auth_method": "none"})
}

// approve simulates the user's browser: it validates the authorization
// request, mints a code bound to the PKCE challenge and follows the redirect.
// mutate may alter the callback query before it is sent.
func (fa *fakeAS) approve(authURL string, mutate func(q url.Values)) (int, error) {
	u, err := url.Parse(authURL)
	if err != nil {
		return 0, err
	}
	q := u.Query()
	fa.mu.Lock()
	fa.authParams = q
	redirects := fa.clients[q.Get("client_id")]
	fa.mu.Unlock()
	switch {
	case q.Get("response_type") != "code":
		return 0, errors.New("bad response_type")
	case q.Get("code_challenge_method") != "S256" || len(q.Get("code_challenge")) != 43:
		return 0, errors.New("PKCE S256 missing")
	case q.Get("resource") != fa.mcpURL():
		return 0, fmt.Errorf("resource = %q", q.Get("resource"))
	case len(redirects) != 1 || redirects[0] != q.Get("redirect_uri"):
		return 0, fmt.Errorf("redirect_uri %q not registered (%v)", q.Get("redirect_uri"), redirects)
	case q.Get("state") == "":
		return 0, errors.New("missing state")
	}
	fa.mu.Lock()
	code := fa.next("code")
	fa.codes[code] = authCode{clientID: q.Get("client_id"), redirectURI: q.Get("redirect_uri"), challenge: q.Get("code_challenge"), resource: q.Get("resource")}
	fa.mu.Unlock()
	cb := url.Values{"code": {code}, "state": {q.Get("state")}}
	if fa.sendIss {
		iss := fa.issuer()
		if fa.issValue != "" {
			iss = fa.issValue
		}
		cb.Set("iss", iss)
	}
	if mutate != nil {
		mutate(cb)
	}
	resp, err := http.Get(q.Get("redirect_uri") + "?" + cb.Encode())
	if err != nil {
		return 0, err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	return resp.StatusCode, nil
}

func (fa *fakeAS) issuePairLocked(clientID string, family int) map[string]any {
	at := fa.next("access")
	rt := fa.next("refresh")
	fa.access[at] = family
	fa.refresh[rt] = &refreshState{clientID: clientID, family: family}
	return map[string]any{"access_token": at, "refresh_token": rt, "token_type": "bearer", "expires_in": fa.expiresIn}
}

func (fa *fakeAS) handleToken(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		writeJSON(w, 400, map[string]string{"error": "invalid_request"})
		return
	}
	form := r.PostForm
	switch form.Get("grant_type") {
	case "authorization_code":
		fa.mu.Lock()
		defer fa.mu.Unlock()
		fa.tokenForms = append(fa.tokenForms, form)
		c, ok := fa.codes[form.Get("code")]
		delete(fa.codes, form.Get("code"))
		switch {
		case !ok:
			writeJSON(w, 400, map[string]string{"error": "invalid_grant"})
		case c.clientID != form.Get("client_id") || c.redirectURI != form.Get("redirect_uri"):
			writeJSON(w, 400, map[string]string{"error": "invalid_grant", "error_description": "client/redirect mismatch"})
		case S256Challenge(form.Get("code_verifier")) != c.challenge:
			writeJSON(w, 400, map[string]string{"error": "invalid_grant", "error_description": "PKCE verification failed"})
		case form.Get("resource") != c.resource:
			writeJSON(w, 400, map[string]string{"error": "invalid_target"})
		default:
			fa.seq++
			writeJSON(w, 200, fa.issuePairLocked(c.clientID, fa.seq))
		}
	case "refresh_token":
		if fa.refreshStarted != nil {
			select {
			case fa.refreshStarted <- struct{}{}:
			default:
			}
		}
		if fa.refreshGate != nil {
			<-fa.refreshGate
		}
		fa.mu.Lock()
		defer fa.mu.Unlock()
		fa.refreshForms = append(fa.refreshForms, form)
		if fa.failRefreshWith != "" {
			writeJSON(w, 400, map[string]string{"error": fa.failRefreshWith})
			return
		}
		st, ok := fa.refresh[form.Get("refresh_token")]
		switch {
		case !ok || fa.revokedFamily[st.family]:
			writeJSON(w, 400, map[string]string{"error": "invalid_grant"})
		case st.clientID != form.Get("client_id"):
			writeJSON(w, 400, map[string]string{"error": "invalid_client"})
		case form.Get("resource") != fa.mcpURL():
			writeJSON(w, 400, map[string]string{"error": "invalid_target"})
		case st.used:
			fa.reuseDetected = true
			fa.revokedFamily[st.family] = true
			writeJSON(w, 400, map[string]string{"error": "invalid_grant", "error_description": "refresh token reuse"})
		default:
			st.used = true
			pair := fa.issuePairLocked(st.clientID, st.family)
			switch fa.refreshMode {
			case "drop":
				if hj, ok := w.(http.Hijacker); ok {
					conn, _, _ := hj.Hijack()
					conn.Close()
					return
				}
			case "truncate":
				body, _ := json.Marshal(pair)
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Content-Length", fmt.Sprint(len(body)))
				w.WriteHeader(200)
				_, _ = w.Write(body[:len(body)/2])
				if hj, ok := w.(http.Hijacker); ok {
					if conn, buf, err := hj.Hijack(); err == nil {
						_ = buf.Flush()
						conn.Close()
					}
				}
				return
			case "502":
				http.Error(w, "<html>bad gateway</html>", http.StatusBadGateway)
				return
			case "502json":
				// A gateway error that looks like an OAuth error body.
				writeJSON(w, http.StatusBadGateway, map[string]string{"error": "bad_gateway"})
				return
			}
			writeJSON(w, 200, pair)
		}
	default:
		writeJSON(w, 400, map[string]string{"error": "unsupported_grant_type"})
	}
}

func (fa *fakeAS) handleRevoke(w http.ResponseWriter, r *http.Request) {
	_ = r.ParseForm()
	fa.mu.Lock()
	defer fa.mu.Unlock()
	if fa.failRevoke {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
		return
	}
	tok := r.PostForm.Get("token")
	fa.revokedTokens = append(fa.revokedTokens, tok)
	if st, ok := fa.refresh[tok]; ok {
		fa.revokedFamily[st.family] = true
	}
	if fam, ok := fa.access[tok]; ok {
		fa.revokedFamily[fam] = true
	}
	w.WriteHeader(http.StatusOK)
}

func (fa *fakeAS) oauthConfig(browser func(ctx context.Context, authURL string) error) *OAuthConfig {
	return &OAuthConfig{
		ServerURL:       fa.mcpURL(),
		HTTPClient:      fa.srv.Client(),
		OpenBrowser:     browser,
		CallbackTimeout: 5 * time.Second,
	}
}

// login runs a complete happy-path login and returns the grant.
func (fa *fakeAS) login(t *testing.T) *Grant {
	t.Helper()
	cfg := fa.oauthConfig(func(_ context.Context, authURL string) error {
		_, err := fa.approve(authURL, nil)
		return err
	})
	g, err := Login(context.Background(), cfg)
	if err != nil {
		t.Fatalf("Login: %v", err)
	}
	return g
}

// recordingStore wraps MemoryTokenStore with fault injection and hooks.
type recordingStore struct {
	MemoryTokenStore
	mu               sync.Mutex
	failSaves        int // fail the next N saves
	failNth          int // fail exactly the Nth save (1-based)
	saves            int
	deleted          bool
	savesAfterDelete int
	onDelete         func()
	loadErr          error
}

func (s *recordingStore) Load(ctx context.Context) (*Grant, error) {
	s.mu.Lock()
	err := s.loadErr
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return s.MemoryTokenStore.Load(ctx)
}

func (s *recordingStore) Save(ctx context.Context, g *Grant) error {
	s.mu.Lock()
	s.saves++
	if s.deleted {
		s.savesAfterDelete++
	}
	if s.failSaves > 0 || s.saves == s.failNth {
		if s.failSaves > 0 {
			s.failSaves--
		}
		s.mu.Unlock()
		return errors.New("keychain write failed")
	}
	s.mu.Unlock()
	return s.MemoryTokenStore.Save(ctx, g)
}

func (s *recordingStore) Delete(ctx context.Context) error {
	err := s.MemoryTokenStore.Delete(ctx)
	s.mu.Lock()
	s.deleted = true
	s.mu.Unlock()
	if s.onDelete != nil {
		s.onDelete()
	}
	return err
}

func (s *recordingStore) afterDeleteSaves() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.savesAfterDelete
}

// observedLocker reports (by name) every Lock call before it starts waiting,
// so tests can line up overlapping managers deterministically.
type observedLocker struct {
	inner   Locker
	name    string
	waiting chan string
}

func (o *observedLocker) Lock(ctx context.Context) (func(), error) {
	o.waiting <- o.name
	return o.inner.Lock(ctx)
}

// newManager builds a TokenManager for the fake server's resource.
func newManager(t *testing.T, fa *fakeAS, st TokenStore, locker Locker) *TokenManager {
	t.Helper()
	m, err := NewTokenManager(st, TokenManagerOptions{Resource: fa.mcpURL(), HTTPClient: fa.srv.Client(), Locker: locker})
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func (s *recordingStore) saveCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saves
}

// fakeMCP is a Streamable HTTP MCP server with sessions, pagination and
// switchable JSON / SSE responses.
type fakeMCP struct {
	t  *testing.T
	mu sync.Mutex

	sessions      map[string]bool
	sessionSeq    int
	stateless     bool
	version       string
	sse           bool
	toolPages     [][]Tool
	callHandler   func(name string, args json.RawMessage) (result any, rpcErr *RPCError)
	requests      []recordedRequest
	sseWriter     func(w http.ResponseWriter, id json.RawMessage, result any)
	clientReplies []rpcMessage
}

type recordedRequest struct {
	Method  string
	Header  http.Header
	Session string
}

func newFakeMCP(t *testing.T) *fakeMCP {
	return &fakeMCP{t: t, sessions: map[string]bool{}, version: ProtocolVersion}
}

func (f *fakeMCP) expireSessions() {
	f.mu.Lock()
	f.sessions = map[string]bool{}
	f.mu.Unlock()
}

func (f *fakeMCP) recorded() []recordedRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]recordedRequest(nil), f.requests...)
}

func (f *fakeMCP) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodDelete {
		f.mu.Lock()
		delete(f.sessions, r.Header.Get("Mcp-Session-Id"))
		f.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	var msg rpcMessage
	if err := json.NewDecoder(r.Body).Decode(&msg); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	sid := r.Header.Get("Mcp-Session-Id")
	f.mu.Lock()
	f.requests = append(f.requests, recordedRequest{Method: msg.Method, Header: r.Header.Clone(), Session: sid})
	f.mu.Unlock()

	if !strings.Contains(r.Header.Get("Accept"), "application/json") || !strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
		http.Error(w, "bad accept", http.StatusNotAcceptable)
		return
	}
	if msg.Method == "initialize" {
		if r.Header.Get("MCP-Protocol-Version") != "" {
			http.Error(w, "version header on initialize", http.StatusBadRequest)
			return
		}
		f.mu.Lock()
		newSID := ""
		if !f.stateless {
			f.sessionSeq++
			newSID = fmt.Sprintf("sess-%d", f.sessionSeq)
			f.sessions[newSID] = true
			w.Header().Set("Mcp-Session-Id", newSID)
		}
		version := f.version
		f.mu.Unlock()
		f.replyInit(w, msg.ID, map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "fake", "version": "1"},
		})
		return
	}
	if !f.stateless {
		f.mu.Lock()
		ok := f.sessions[sid]
		f.mu.Unlock()
		if !ok {
			http.Error(w, "unknown session", http.StatusNotFound)
			return
		}
	}
	if r.Header.Get("MCP-Protocol-Version") == "" {
		http.Error(w, "missing MCP-Protocol-Version", http.StatusBadRequest)
		return
	}
	if msg.Method == "" { // a client reply to a server request
		f.mu.Lock()
		f.clientReplies = append(f.clientReplies, msg)
		f.mu.Unlock()
		w.WriteHeader(http.StatusAccepted)
		return
	}
	if len(msg.ID) == 0 { // notification
		w.WriteHeader(http.StatusAccepted)
		return
	}
	switch msg.Method {
	case "tools/list":
		var p struct {
			Cursor string `json:"cursor"`
		}
		_ = json.Unmarshal(msg.Params, &p)
		page := 0
		if p.Cursor != "" {
			fmt.Sscanf(p.Cursor, "page-%d", &page)
		}
		res := map[string]any{"tools": []Tool{}}
		if page < len(f.toolPages) {
			res["tools"] = f.toolPages[page]
			if page+1 < len(f.toolPages) {
				res["nextCursor"] = fmt.Sprintf("page-%d", page+1)
			}
		}
		f.reply(w, msg.ID, res, nil)
	case "tools/call":
		var p struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		_ = json.Unmarshal(msg.Params, &p)
		if f.callHandler == nil {
			f.reply(w, msg.ID, nil, &RPCError{Code: -32601, Message: "no tools"})
			return
		}
		res, rerr := f.callHandler(p.Name, p.Arguments)
		f.reply(w, msg.ID, res, rerr)
	default:
		f.reply(w, msg.ID, nil, &RPCError{Code: -32601, Message: "method not found"})
	}
}

// replyInit answers initialize with a plain JSON body (never the custom SSE writer).
func (f *fakeMCP) replyInit(w http.ResponseWriter, id json.RawMessage, result any) {
	writeJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
}

func (f *fakeMCP) reply(w http.ResponseWriter, id json.RawMessage, result any, rerr *RPCError) {
	resp := map[string]any{"jsonrpc": "2.0", "id": id}
	if rerr != nil {
		resp["error"] = rerr
	} else {
		resp["result"] = result
	}
	f.mu.Lock()
	sse, custom := f.sse, f.sseWriter
	f.mu.Unlock()
	if custom != nil {
		custom(w, id, result)
		return
	}
	if !sse {
		writeJSON(w, 200, resp)
		return
	}
	data, _ := json.Marshal(resp)
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(200)
	fmt.Fprintf(w, "event: message\ndata: %s\n\n", data)
}

// dialable reports whether something is listening at the host:port of rawURL.
func dialable(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	c, err := net.DialTimeout("tcp", u.Host, time.Second)
	if err != nil {
		return false
	}
	c.Close()
	return true
}
