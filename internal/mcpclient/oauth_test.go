package mcpclient

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseBearerChallenge(t *testing.T) {
	cases := []struct {
		name   string
		in     []string
		wantRM string
		wantEr string
		wantSc string
		isNil  bool
	}{
		{name: "notion style", in: []string{`Bearer realm="OAuth", resource_metadata="https://mcp.notion.com/.well-known/oauth-protected-resource/mcp", error="invalid_token"`}, wantRM: "https://mcp.notion.com/.well-known/oauth-protected-resource/mcp", wantEr: "invalid_token"},
		{name: "case and token values", in: []string{`bearer error=insufficient_scope, scope="read write"`}, wantEr: "insufficient_scope", wantSc: "read write"},
		{name: "after basic challenge", in: []string{`Basic realm="a, b", Bearer resource_metadata="https://x/m"`}, wantRM: "https://x/m"},
		{name: "second header", in: []string{`Basic realm="x"`, `Bearer error="invalid_token"`}, wantEr: "invalid_token"},
		{name: "escaped quote", in: []string{`Bearer error_description="say \"hi\"", error="e"`}, wantEr: "e"},
		{name: "none", in: []string{`Basic realm="x"`}, isNil: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ch := ParseBearerChallenge(tc.in)
			if tc.isNil {
				if ch != nil {
					t.Fatalf("want nil, got %+v", ch)
				}
				return
			}
			if ch == nil {
				t.Fatal("nil challenge")
			}
			if ch.ResourceMetadata != tc.wantRM || ch.Error != tc.wantEr || ch.Scope != tc.wantSc {
				t.Fatalf("got %+v", ch)
			}
		})
	}
	if ch := ParseBearerChallenge([]string{`Bearer error_description="say \"hi\""`}); ch.ErrorDescription != `say "hi"` {
		t.Fatalf("escaped description = %q", ch.ErrorDescription)
	}
}

func TestCanonicalResource(t *testing.T) {
	cases := map[string]string{
		"https://MCP.Notion.com/mcp":      "https://mcp.notion.com/mcp",
		"https://mcp.notion.com:443/mcp/": "https://mcp.notion.com/mcp",
		"https://mcp.notion.com/mcp#frag": "https://mcp.notion.com/mcp",
		"http://127.0.0.1:8080/mcp":       "http://127.0.0.1:8080/mcp",
	}
	for in, want := range cases {
		got, err := CanonicalResource(in)
		if err != nil || got != want {
			t.Errorf("CanonicalResource(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	// Escaped separators stay escaped and distinct; escape case is normalized.
	escaped, _ := CanonicalResource("https://mcp.example/tenant%2Fadmin/mcp")
	plain, _ := CanonicalResource("https://mcp.example/tenant/admin/mcp")
	lower, _ := CanonicalResource("https://MCP.example/tenant%2fadmin/mcp/")
	if escaped == plain {
		t.Fatalf("%%2F and / canonicalize alike: %q", escaped)
	}
	if escaped != "https://mcp.example/tenant%2Fadmin/mcp" || lower != escaped {
		t.Fatalf("escaped = %q, lower-hex = %q", escaped, lower)
	}
}

func TestValidateEndpoint(t *testing.T) {
	if _, err := validateEndpoint("https://mcp.notion.com/token", false); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"http://mcp.notion.com/token", "http://127.0.0.1/token", "https://user:pw@x/t", "https://x/t#f", "ftp://x", "/relative"} {
		if _, err := validateEndpoint(bad, false); err == nil {
			t.Errorf("validateEndpoint(%q) accepted", bad)
		}
	}
	if _, err := validateEndpoint("http://127.0.0.1:9/t", true); err != nil {
		t.Errorf("loopback http with allow: %v", err)
	}
	if _, err := validateEndpoint("http://example.com/t", true); err == nil {
		t.Error("non-loopback http accepted with allowHTTPLoopback")
	}
}

func TestDiscoveryViaWWWAuthenticate(t *testing.T) {
	fa := newFakeAS(t)
	// Serve metadata at a non-standard path that is only reachable through the
	// challenge's resource_metadata parameter.
	fa.prmPath = "/custom/prm"
	fa.challengeMetadata = true
	d, err := Discover(context.Background(), fa.oauthConfig(nil))
	if err != nil {
		t.Fatal(err)
	}
	if d.ResourceMetadataURL != fa.srv.URL+"/custom/prm" {
		t.Fatalf("metadata URL = %q", d.ResourceMetadataURL)
	}
	if d.Resource != fa.mcpURL() || d.AuthServer.Issuer != fa.issuer() || d.AuthServer.RegistrationEndpoint == "" {
		t.Fatalf("discovery = %+v", d)
	}
}

func TestDiscoveryWellKnownFallbacks(t *testing.T) {
	for _, path := range []string{"/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"} {
		t.Run(path, func(t *testing.T) {
			fa := newFakeAS(t)
			fa.prmPath = path
			d, err := Discover(context.Background(), fa.oauthConfig(nil))
			if err != nil {
				t.Fatal(err)
			}
			if d.ResourceMetadataURL != fa.srv.URL+path {
				t.Fatalf("metadata URL = %q", d.ResourceMetadataURL)
			}
		})
	}
}

func TestDiscoveryRejectsIssuerMismatch(t *testing.T) {
	fa := newFakeAS(t)
	fa.issuerOverride = "https://evil.example"
	_, err := Discover(context.Background(), fa.oauthConfig(nil))
	if !errors.Is(err, ErrIssuerMismatch) {
		t.Fatalf("err = %v, want ErrIssuerMismatch", err)
	}
}

func TestDiscoveryValidation(t *testing.T) {
	good := func() *AuthServerMetadata {
		return &AuthServerMetadata{
			Issuer: "https://as.example", AuthorizationEndpoint: "https://as.example/authorize",
			TokenEndpoint: "https://as.example/token", CodeChallengeMethodsSupported: []string{"S256"},
		}
	}
	if err := validateAuthServer(good(), "https://as.example", false); err != nil {
		t.Fatalf("good metadata rejected: %v", err)
	}
	// RFC 8414 §3.3: identical strings only — no trailing-slash normalization.
	if err := validateAuthServer(good(), "https://as.example/", false); !errors.Is(err, ErrIssuerMismatch) {
		t.Fatalf("trailing-slash issuer accepted: %v", err)
	}
	cases := map[string]func(m *AuthServerMetadata){
		"http token endpoint":   func(m *AuthServerMetadata) { m.TokenEndpoint = "http://as.example/token" },
		"http revocation":       func(m *AuthServerMetadata) { m.RevocationEndpoint = "http://as.example/revoke" },
		"no S256":               func(m *AuthServerMetadata) { m.CodeChallengeMethodsSupported = []string{"plain"} },
		"no PKCE advertised":    func(m *AuthServerMetadata) { m.CodeChallengeMethodsSupported = nil },
		"confidential only":     func(m *AuthServerMetadata) { m.TokenEndpointAuthMethodsSupported = []string{"client_secret_basic"} },
		"no code response":      func(m *AuthServerMetadata) { m.ResponseTypesSupported = []string{"token"} },
		"issuer mismatch":       func(m *AuthServerMetadata) { m.Issuer = "https://other.example" },
		"http authorize":        func(m *AuthServerMetadata) { m.AuthorizationEndpoint = "http://as.example/authorize" },
		"registration has frag": func(m *AuthServerMetadata) { m.RegistrationEndpoint = "https://as.example/r#x" },
	}
	for name, mutate := range cases {
		m := good()
		mutate(m)
		if err := validateAuthServer(m, "https://as.example", false); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}

	const res = "https://mcp.example/mcp"
	cands := prmCandidates(res, &BearerChallenge{ResourceMetadata: "https://mcp.example/meta"})
	if len(cands) != 3 {
		t.Fatalf("candidates %+v", cands)
	}
	challenge, inserted, root := cands[0], cands[1], cands[2]
	check := func(c prmCandidate, resource string, ok bool) {
		t.Helper()
		err := validateProtectedResource(&ProtectedResourceMetadata{Resource: resource, AuthorizationServers: []string{"https://as"}}, c.expect)
		if (err == nil) != ok {
			t.Errorf("%s with resource %q: err=%v, want ok=%v", c.url, resource, err, ok)
		}
	}
	check(challenge, res, true)
	check(challenge, "https://mcp.example", false) // origin is not the requested resource
	check(inserted, res, true)
	check(inserted, "https://mcp.example", false)
	check(inserted, "https://mcp.example/m", false)         // same-origin prefix
	check(inserted, "https://mcp.example/mcp/extra", false) // same-origin longer path
	check(root, "https://mcp.example", true)
	check(root, res, true)
	check(root, "https://mcp.example/other", false)
	check(root, "https://evil.example", false)
}

func TestDiscoveryRejectsSameOriginOtherResource(t *testing.T) {
	fa := newFakeAS(t)
	fa.prmResource = fa.srv.URL + "/other"
	if _, err := Discover(context.Background(), fa.oauthConfig(nil)); err == nil {
		t.Fatal("protected resource metadata for another same-origin path was accepted")
	}
}

func TestDiscoveryRejectsTrailingSlashIssuer(t *testing.T) {
	fa := newFakeAS(t)
	fa.issuerOverride = fa.srv.URL + "/"
	if _, err := Discover(context.Background(), fa.oauthConfig(nil)); !errors.Is(err, ErrIssuerMismatch) {
		t.Fatalf("err = %v, want ErrIssuerMismatch", err)
	}
}

func TestPKCES256(t *testing.T) {
	// RFC 7636 Appendix B test vector.
	if got := S256Challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"); got != "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" {
		t.Fatalf("S256Challenge = %q", got)
	}
	p, err := NewPKCE()
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Verifier) != 43 || p.Challenge != S256Challenge(p.Verifier) {
		t.Fatalf("bad PKCE %+v", p)
	}
	q, _ := NewPKCE()
	if q.Verifier == p.Verifier {
		t.Fatal("verifiers are not random")
	}
}

func TestLoginFullFlow(t *testing.T) {
	fa := newFakeAS(t)
	var boundAtRegistration atomic.Bool
	fa.registerHook = func(uris []string) {
		u, _ := url.Parse(uris[0])
		boundAtRegistration.Store(u.Hostname() == "127.0.0.1" && u.Scheme == "http" && dialable(uris[0]))
	}
	var callbackStatus int
	cfg := fa.oauthConfig(func(_ context.Context, authURL string) error {
		var err error
		callbackStatus, err = fa.approve(authURL, nil)
		return err
	})
	g, err := Login(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if !boundAtRegistration.Load() {
		t.Fatal("loopback listener was not bound before dynamic client registration")
	}
	if callbackStatus != http.StatusOK {
		t.Fatalf("callback page status = %d", callbackStatus)
	}
	if g.ClientID == "" || g.AccessToken == "" || g.RefreshToken == "" || g.Expiry.IsZero() {
		t.Fatalf("incomplete grant %+v", g)
	}
	if g.Resource != fa.mcpURL() || g.Issuer != fa.issuer() || g.RevocationEndpoint == "" {
		t.Fatalf("grant metadata %+v", g)
	}
	fa.mu.Lock()
	defer fa.mu.Unlock()
	auth := fa.authParams
	if len(fa.tokenForms) != 1 {
		t.Fatalf("token exchanges = %d", len(fa.tokenForms))
	}
	tf := fa.tokenForms[0]
	if tf.Get("redirect_uri") != auth.Get("redirect_uri") || tf.Get("redirect_uri") != g.RedirectURI {
		t.Fatalf("redirect_uri drift: auth %q token %q grant %q", auth.Get("redirect_uri"), tf.Get("redirect_uri"), g.RedirectURI)
	}
	if tf.Get("resource") != fa.mcpURL() || tf.Get("client_secret") != "" {
		t.Fatalf("token form %v", tf)
	}
}

func TestLoginStateMismatchDoesNotAbortFlow(t *testing.T) {
	fa := newFakeAS(t)
	var forgedStatus int
	cfg := fa.oauthConfig(func(_ context.Context, authURL string) error {
		// A forged callback with a wrong state is rejected...
		u, _ := url.Parse(authURL)
		redirect := u.Query().Get("redirect_uri")
		resp, err := http.Get(redirect + "?code=attacker&state=wrong")
		if err != nil {
			return err
		}
		resp.Body.Close()
		forgedStatus = resp.StatusCode
		// ...and the genuine one still completes the login.
		_, err = fa.approve(authURL, nil)
		return err
	})
	if _, err := Login(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	if forgedStatus != http.StatusBadRequest {
		t.Fatalf("forged callback status = %d", forgedStatus)
	}
}

func TestLoginIssuerMismatchInCallback(t *testing.T) {
	fa := newFakeAS(t)
	fa.issValue = "https://mix-up.example"
	cfg := fa.oauthConfig(func(_ context.Context, authURL string) error {
		_, err := fa.approve(authURL, nil)
		return err
	})
	if _, err := Login(context.Background(), cfg); !errors.Is(err, ErrIssuerMismatch) {
		t.Fatalf("err = %v, want ErrIssuerMismatch", err)
	}
}

func TestLoginAccessDenied(t *testing.T) {
	fa := newFakeAS(t)
	cfg := fa.oauthConfig(func(_ context.Context, authURL string) error {
		_, err := fa.approve(authURL, func(q url.Values) {
			q.Del("code")
			q.Set("error", "access_denied")
			q.Set("error_description", "<script>alert(1)</script>")
		})
		return err
	})
	_, err := Login(context.Background(), cfg)
	var oe *OAuthError
	if !errors.As(err, &oe) || oe.Code != "access_denied" {
		t.Fatalf("err = %v", err)
	}
}

func TestLoginTimeoutAndCancel(t *testing.T) {
	fa := newFakeAS(t)
	cfg := fa.oauthConfig(func(context.Context, string) error { return nil })
	cfg.CallbackTimeout = 100 * time.Millisecond
	if _, err := Login(context.Background(), cfg); !errors.Is(err, ErrCallbackTimeout) {
		t.Fatalf("timeout err = %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cfg.CallbackTimeout = time.Minute
	cfg.OpenBrowser = func(context.Context, string) error {
		go func() { time.Sleep(50 * time.Millisecond); cancel() }()
		return nil
	}
	if _, err := Login(ctx, cfg); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel err = %v", err)
	}
}

func TestLoginRequiresBrowserOpener(t *testing.T) {
	fa := newFakeAS(t)
	if _, err := Login(context.Background(), fa.oauthConfig(nil)); err == nil {
		t.Fatal("expected error without OpenBrowser")
	}
}

func TestCallbackHandler(t *testing.T) {
	get := func(h *callbackHandler, query string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/callback?"+query, nil))
		return rec
	}

	t.Run("csrf state mismatch is rejected and not consumed", func(t *testing.T) {
		h := newCallbackHandler("/callback", "good-state", "https://as", false)
		for _, q := range []string{"code=x&state=bad", "code=x", "code=x&state=good-state&state=bad"} {
			if rec := get(h, q); rec.Code != http.StatusBadRequest {
				t.Fatalf("%q: status %d", q, rec.Code)
			}
		}
		if len(h.results) != 0 || h.consumed.Load() {
			t.Fatal("invalid state consumed the flow")
		}
		rec := get(h, "code=abc&state=good-state&iss=https://as")
		if rec.Code != http.StatusOK {
			t.Fatalf("valid callback status %d", rec.Code)
		}
		if r := <-h.results; r.err != nil || r.code != "abc" {
			t.Fatalf("result %+v", r)
		}
	})

	t.Run("duplicate callback", func(t *testing.T) {
		h := newCallbackHandler("/callback", "s", "https://as", false)
		if rec := get(h, "code=a&state=s"); rec.Code != http.StatusOK {
			t.Fatalf("first %d", rec.Code)
		}
		if rec := get(h, "code=b&state=s"); rec.Code != http.StatusConflict {
			t.Fatalf("duplicate %d", rec.Code)
		}
		if r := <-h.results; r.code != "a" {
			t.Fatalf("result %+v", r)
		}
		select {
		case r := <-h.results:
			t.Fatalf("duplicate produced a second result %+v", r)
		default:
		}
	})

	t.Run("malformed query rejected without consuming", func(t *testing.T) {
		h := newCallbackHandler("/callback", "s", "https://as", false)
		if rec := get(h, "state=s&code=%zz"); rec.Code != http.StatusBadRequest || h.consumed.Load() {
			t.Fatalf("status %d consumed %v", rec.Code, h.consumed.Load())
		}
		if rec := get(h, "state=s;code=a"); rec.Code != http.StatusBadRequest || h.consumed.Load() {
			t.Fatalf("semicolon query: status %d", rec.Code)
		}
	})

	t.Run("present empty iss rejected", func(t *testing.T) {
		h := newCallbackHandler("/callback", "s", "https://as", false)
		get(h, "code=a&state=s&iss=")
		if r := <-h.results; !errors.Is(r.err, ErrIssuerMismatch) {
			t.Fatalf("err %v", r.err)
		}
	})

	t.Run("duplicate iss rejected", func(t *testing.T) {
		h := newCallbackHandler("/callback", "s", "https://as", false)
		get(h, "code=a&state=s&iss=https://as&iss=https://evil")
		if r := <-h.results; !errors.Is(r.err, ErrIssuerMismatch) {
			t.Fatalf("err %v", r.err)
		}
	})

	t.Run("iss trailing slash rejected", func(t *testing.T) {
		h := newCallbackHandler("/callback", "s", "https://as", false)
		get(h, "code=a&state=s&iss=https://as/")
		if r := <-h.results; !errors.Is(r.err, ErrIssuerMismatch) {
			t.Fatalf("err %v", r.err)
		}
	})

	t.Run("iss required", func(t *testing.T) {
		h := newCallbackHandler("/callback", "s", "https://as", true)
		get(h, "code=a&state=s")
		if r := <-h.results; !errors.Is(r.err, ErrIssuerMismatch) {
			t.Fatalf("err %v", r.err)
		}
	})

	t.Run("page is safe and uncached", func(t *testing.T) {
		h := newCallbackHandler("/callback", "s", "https://as", false)
		rec := get(h, "state=s&error=%3Cscript%3E&error_description=%3Cscript%3Ealert(1)%3C/script%3E")
		body := rec.Body.String()
		if strings.Contains(body, "<script>") {
			t.Fatal("callback page reflects attacker input")
		}
		hdr := rec.Header()
		if hdr.Get("Cache-Control") != "no-store" || hdr.Get("Referrer-Policy") != "no-referrer" || !strings.HasPrefix(hdr.Get("Content-Type"), "text/html") {
			t.Fatalf("headers %v", hdr)
		}
		var oe *OAuthError
		if r := <-h.results; !errors.As(r.err, &oe) {
			t.Fatalf("err %v", r.err)
		}
	})

	t.Run("other paths and methods", func(t *testing.T) {
		h := newCallbackHandler("/callback", "s", "https://as", false)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/favicon.ico", nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("favicon %d", rec.Code)
		}
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/callback?state=s&code=x", nil))
		if rec.Code != http.StatusMethodNotAllowed || h.consumed.Load() {
			t.Fatalf("POST %d consumed=%v", rec.Code, h.consumed.Load())
		}
	})
}

func TestRegisterClientRejectsConfidentialAssignment(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 201, map[string]any{"client_id": "c", "client_secret": "s", "token_endpoint_auth_method": "client_secret_basic"})
	}))
	defer srv.Close()
	d := &Discovery{AuthServer: AuthServerMetadata{RegistrationEndpoint: srv.URL}}
	_, err := RegisterClient(context.Background(), srv.Client(), d, "Iris", "http://127.0.0.1:1/callback", "")
	if !errors.Is(err, ErrPublicClientRejected) {
		t.Fatalf("err = %v", err)
	}
}

func TestOAuthClientDoesNotFollowRedirects(t *testing.T) {
	var hit atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hit.Store(true) }))
	defer target.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	defer srv.Close()
	_, err := postTokenForm(context.Background(), noRedirectClient(nil), srv.URL, url.Values{"refresh_token": {"secret"}})
	if err == nil || hit.Load() {
		t.Fatalf("redirect followed: err=%v hit=%v", err, hit.Load())
	}
}
