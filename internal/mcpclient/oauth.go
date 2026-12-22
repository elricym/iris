package mcpclient

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Errors returned by the authorization flow.
var (
	ErrStateMismatch          = errors.New("mcpclient: OAuth callback state mismatch")
	ErrIssuerMismatch         = errors.New("mcpclient: OAuth issuer mismatch")
	ErrCallbackTimeout        = errors.New("mcpclient: timed out waiting for the OAuth browser callback")
	ErrRegistrationNotOffered = errors.New("mcpclient: authorization server does not offer dynamic client registration")
	ErrPKCEUnsupported        = errors.New("mcpclient: authorization server does not advertise PKCE S256")
	ErrPublicClientRejected   = errors.New("mcpclient: authorization server does not accept public clients (token_endpoint_auth_method \"none\")")
)

// ProtectedResourceMetadata is the RFC 9728 document describing the MCP server.
type ProtectedResourceMetadata struct {
	Resource             string   `json:"resource"`
	AuthorizationServers []string `json:"authorization_servers"`
	ScopesSupported      []string `json:"scopes_supported,omitempty"`
}

// AuthServerMetadata is the subset of RFC 8414 metadata the client relies on.
type AuthServerMetadata struct {
	Issuer                                     string   `json:"issuer"`
	AuthorizationEndpoint                      string   `json:"authorization_endpoint"`
	TokenEndpoint                              string   `json:"token_endpoint"`
	RegistrationEndpoint                       string   `json:"registration_endpoint,omitempty"`
	RevocationEndpoint                         string   `json:"revocation_endpoint,omitempty"`
	ResponseTypesSupported                     []string `json:"response_types_supported,omitempty"`
	GrantTypesSupported                        []string `json:"grant_types_supported,omitempty"`
	CodeChallengeMethodsSupported              []string `json:"code_challenge_methods_supported,omitempty"`
	TokenEndpointAuthMethodsSupported          []string `json:"token_endpoint_auth_methods_supported,omitempty"`
	ScopesSupported                            []string `json:"scopes_supported,omitempty"`
	AuthorizationResponseIssParameterSupported bool     `json:"authorization_response_iss_parameter_supported,omitempty"`
}

// Discovery is the validated result of protected resource and authorization server discovery.
type Discovery struct {
	// Resource is the canonical MCP server URI sent as the RFC 8707 "resource" parameter.
	Resource string
	// ResourceMetadataURL is where the protected resource metadata was found ("" in legacy fallback).
	ResourceMetadataURL string
	ProtectedResource   *ProtectedResourceMetadata
	AuthServer          AuthServerMetadata
	// ChallengeScope is the "scope" from the server's 401 challenge, if any.
	ChallengeScope string
}

// OAuthConfig configures the browser login flow against one MCP server.
type OAuthConfig struct {
	// ServerURL is the MCP endpoint, e.g. https://mcp.notion.com/mcp.
	ServerURL string
	// ClientName is shown on the consent screen (DCR client_name). Defaults to "Iris".
	ClientName string
	// Scopes requested; when empty the 401 challenge scope (if any) is used.
	Scopes []string
	// HTTPClient is used for every OAuth round trip; redirects are never followed.
	HTTPClient *http.Client
	// OpenBrowser opens the authorization URL in the user's browser. Required.
	OpenBrowser func(ctx context.Context, authURL string) error
	// CallbackTimeout bounds the wait for the browser redirect (default 5 minutes).
	CallbackTimeout time.Duration
	// CallbackPath is the loopback redirect path (default "/callback").
	CallbackPath string

	// allowHTTPLoopback lets tests use http:// loopback OAuth endpoints.
	allowHTTPLoopback bool
}

func (c *OAuthConfig) httpClient() *http.Client {
	base := c.HTTPClient
	if base == nil {
		base = &http.Client{Timeout: defaultHTTPTimeout}
	}
	return noRedirectClient(base)
}

// Discover resolves the authorization server for cfg.ServerURL. It first
// probes the MCP endpoint without credentials to read the 401
// WWW-Authenticate challenge, then falls back to the well-known URIs.
func Discover(ctx context.Context, cfg *OAuthConfig) (*Discovery, error) {
	ch, err := probeChallenge(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return DiscoverWithChallenge(ctx, cfg, ch)
}

func probeChallenge(ctx context.Context, cfg *OAuthConfig) (*BearerChallenge, error) {
	if _, err := validateEndpoint(cfg.ServerURL, true); err != nil {
		return nil, fmt.Errorf("MCP server: %w", err)
	}
	body, _ := json.Marshal(newInitializeRequest(0, Implementation{Name: "iris-discovery", Version: "0"}))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.ServerURL, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("User-Agent", userAgent)
	resp, err := cfg.httpClient().Do(req)
	if err != nil {
		return nil, fmt.Errorf("probe MCP server: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxErrorBodyBytes))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return ParseBearerChallenge(resp.Header.Values("WWW-Authenticate")), nil
	}
	return nil, nil
}

// DiscoverWithChallenge runs discovery using an already received 401 challenge (may be nil).
func DiscoverWithChallenge(ctx context.Context, cfg *OAuthConfig, ch *BearerChallenge) (*Discovery, error) {
	if _, err := validateEndpoint(cfg.ServerURL, true); err != nil {
		return nil, fmt.Errorf("MCP server: %w", err)
	}
	resource, err := CanonicalResource(cfg.ServerURL)
	if err != nil {
		return nil, err
	}
	d := &Discovery{Resource: resource}
	if ch != nil {
		d.ChallengeScope = ch.Scope
	}
	hc := cfg.httpClient()

	var lastErr error
	for _, c := range prmCandidates(resource, ch) {
		if _, err := validateEndpoint(c.url, cfg.allowHTTPLoopback); err != nil {
			lastErr = fmt.Errorf("protected resource metadata: %w", err)
			continue
		}
		var prm ProtectedResourceMetadata
		found, err := getJSON(ctx, hc, c.url, &prm)
		if err != nil {
			lastErr = err
			continue
		}
		if !found {
			continue
		}
		if err := validateProtectedResource(&prm, c.expect); err != nil {
			return nil, err
		}
		d.ProtectedResource = &prm
		d.ResourceMetadataURL = c.url
		break
	}

	var issuer string
	if d.ProtectedResource != nil {
		issuer = d.ProtectedResource.AuthorizationServers[0]
	} else {
		// 2025-03-26 fallback: the MCP server origin is the authorization server.
		su, _ := url.Parse(resource)
		issuer = su.Scheme + "://" + su.Host
	}
	if _, err := validateEndpoint(issuer, cfg.allowHTTPLoopback); err != nil {
		return nil, fmt.Errorf("authorization server issuer: %w", err)
	}

	meta, err := discoverAuthServer(ctx, hc, issuer, d.ProtectedResource == nil)
	if err != nil {
		if lastErr != nil && d.ProtectedResource == nil {
			return nil, fmt.Errorf("%w (protected resource metadata: %v)", err, lastErr)
		}
		return nil, err
	}
	if err := validateAuthServer(meta, issuer, cfg.allowHTTPLoopback); err != nil {
		return nil, err
	}
	d.AuthServer = *meta
	return d, nil
}

// wellKnownCandidates builds RFC 8414 / RFC 9728 well-known URLs: the suffix is
// inserted between the origin and the path, and the root form is the fallback.
func wellKnownCandidates(rawURL, suffix string, oidc bool) []string {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil
	}
	origin := u.Scheme + "://" + u.Host
	path := strings.TrimSuffix(u.EscapedPath(), "/")
	var out []string
	if path != "" {
		out = append(out, origin+"/.well-known/"+suffix+path)
	}
	out = append(out, origin+"/.well-known/"+suffix)
	if oidc {
		if path != "" {
			out = append(out, origin+"/.well-known/openid-configuration"+path, origin+path+"/.well-known/openid-configuration")
		} else {
			out = append(out, origin+"/.well-known/openid-configuration")
		}
	}
	return out
}

// prmCandidate is a protected resource metadata URL together with the
// resource identifiers its document may legitimately describe (RFC 9728 §3.3).
type prmCandidate struct {
	url    string
	expect []string
}

// prmCandidates lists where to look for protected resource metadata:
//   - the 401 challenge's resource_metadata URL, which must describe exactly
//     the requested resource (RFC 9728 §5.1);
//   - the path-inserted well-known URL, derived from (and so bound to) exactly
//     the requested resource;
//   - the root well-known URL, whose own identifier is the origin; it is also
//     accepted when it names the MCP endpoint itself (common for MCP servers).
//
// No other same-origin path is ever accepted.
func prmCandidates(resource string, ch *BearerChallenge) []prmCandidate {
	var out []prmCandidate
	if ch != nil && ch.ResourceMetadata != "" {
		out = append(out, prmCandidate{url: ch.ResourceMetadata, expect: []string{resource}})
	}
	u, err := url.Parse(resource)
	if err != nil {
		return out
	}
	origin := u.Scheme + "://" + u.Host
	if path := strings.TrimSuffix(u.EscapedPath(), "/"); path != "" {
		out = append(out, prmCandidate{url: origin + "/.well-known/oauth-protected-resource" + path, expect: []string{resource}})
		out = append(out, prmCandidate{url: origin + "/.well-known/oauth-protected-resource", expect: []string{origin, resource}})
	} else {
		out = append(out, prmCandidate{url: origin + "/.well-known/oauth-protected-resource", expect: []string{resource}})
	}
	return out
}

func validateProtectedResource(prm *ProtectedResourceMetadata, expect []string) error {
	if prm.Resource == "" {
		return errors.New("protected resource metadata has no \"resource\"")
	}
	got, err := CanonicalResource(prm.Resource)
	if err != nil || !contains(expect, got) {
		return fmt.Errorf("protected resource metadata is for %q, expected one of %q", prm.Resource, expect)
	}
	if len(prm.AuthorizationServers) == 0 {
		return errors.New("protected resource metadata lists no authorization_servers")
	}
	return nil
}

func discoverAuthServer(ctx context.Context, hc *http.Client, issuer string, legacy bool) (*AuthServerMetadata, error) {
	var lastErr error
	for _, u := range wellKnownCandidates(issuer, "oauth-authorization-server", true) {
		var meta AuthServerMetadata
		found, err := getJSON(ctx, hc, u, &meta)
		if err != nil {
			lastErr = err
			continue
		}
		if found {
			return &meta, nil
		}
	}
	if legacy && lastErr == nil {
		// 2025-03-26 default endpoints when the server publishes no metadata.
		base := strings.TrimSuffix(issuer, "/")
		return &AuthServerMetadata{
			Issuer:                        issuer,
			AuthorizationEndpoint:         base + "/authorize",
			TokenEndpoint:                 base + "/token",
			RegistrationEndpoint:          base + "/register",
			CodeChallengeMethodsSupported: []string{"S256"},
		}, nil
	}
	if lastErr != nil {
		return nil, fmt.Errorf("authorization server metadata: %w", lastErr)
	}
	return nil, fmt.Errorf("authorization server metadata not found for issuer %q", issuer)
}

// sameIssuer compares issuer identifiers exactly (RFC 8414 §3.3, RFC 9207 §2.4):
// no trailing-slash or case normalization.
func sameIssuer(a, b string) bool {
	return a != "" && a == b
}

func validateAuthServer(m *AuthServerMetadata, issuer string, allowHTTPLoopback bool) error {
	if !sameIssuer(m.Issuer, issuer) {
		return fmt.Errorf("%w: metadata issuer %q, expected %q", ErrIssuerMismatch, m.Issuer, issuer)
	}
	if _, err := validateEndpoint(m.AuthorizationEndpoint, allowHTTPLoopback); err != nil {
		return fmt.Errorf("authorization_endpoint: %w", err)
	}
	if _, err := validateEndpoint(m.TokenEndpoint, allowHTTPLoopback); err != nil {
		return fmt.Errorf("token_endpoint: %w", err)
	}
	if m.RegistrationEndpoint != "" {
		if _, err := validateEndpoint(m.RegistrationEndpoint, allowHTTPLoopback); err != nil {
			return fmt.Errorf("registration_endpoint: %w", err)
		}
	}
	if m.RevocationEndpoint != "" {
		if _, err := validateEndpoint(m.RevocationEndpoint, allowHTTPLoopback); err != nil {
			return fmt.Errorf("revocation_endpoint: %w", err)
		}
	}
	if !contains(m.CodeChallengeMethodsSupported, "S256") {
		return ErrPKCEUnsupported
	}
	if len(m.ResponseTypesSupported) > 0 && !contains(m.ResponseTypesSupported, "code") {
		return errors.New("authorization server does not support response_type \"code\"")
	}
	if len(m.TokenEndpointAuthMethodsSupported) > 0 && !contains(m.TokenEndpointAuthMethodsSupported, "none") {
		return ErrPublicClientRejected
	}
	return nil
}

func contains(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

// getJSON GETs a metadata document. found is false on 404/405/410.
func getJSON(ctx context.Context, hc *http.Client, rawURL string, out any) (found bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("MCP-Protocol-Version", ProtocolVersion)
	resp, err := hc.Do(req)
	if err != nil {
		return false, fmt.Errorf("GET %s: %w", rawURL, err)
	}
	defer resp.Body.Close()
	body, err := readBounded(resp.Body, maxMetadataBytes)
	if err != nil {
		return false, fmt.Errorf("GET %s: %w", rawURL, err)
	}
	switch {
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed || resp.StatusCode == http.StatusGone:
		return false, nil
	case resp.StatusCode != http.StatusOK:
		return false, &HTTPError{Op: "GET " + rawURL, StatusCode: resp.StatusCode, Body: snippet(body)}
	}
	if err := json.Unmarshal(body, out); err != nil {
		return false, fmt.Errorf("GET %s: decode metadata: %w", rawURL, err)
	}
	return true, nil
}

// ClientRegistration is the RFC 7591 response the client keeps.
type ClientRegistration struct {
	ClientID                string   `json:"client_id"`
	ClientSecret            string   `json:"client_secret,omitempty"`
	RedirectURIs            []string `json:"redirect_uris,omitempty"`
	TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method,omitempty"`
}

// RegisterClient performs RFC 7591 dynamic registration of a public native client.
func RegisterClient(ctx context.Context, hc *http.Client, d *Discovery, clientName, redirectURI, scope string) (*ClientRegistration, error) {
	if d.AuthServer.RegistrationEndpoint == "" {
		return nil, ErrRegistrationNotOffered
	}
	payload := map[string]any{
		"client_name":                clientName,
		"redirect_uris":              []string{redirectURI},
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"token_endpoint_auth_method": "none",
	}
	if scope != "" {
		payload["scope"] = scope
	}
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.AuthServer.RegistrationEndpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgent)
	resp, err := hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("client registration: %w", err)
	}
	defer resp.Body.Close()
	data, err := readBounded(resp.Body, maxMetadataBytes)
	if err != nil {
		return nil, fmt.Errorf("client registration: %w", err)
	}
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		if oe := parseOAuthError(resp.StatusCode, data); oe != nil {
			return nil, fmt.Errorf("client registration: %w", oe)
		}
		return nil, &HTTPError{Op: "client registration", StatusCode: resp.StatusCode, Body: snippet(data)}
	}
	var reg ClientRegistration
	if err := json.Unmarshal(data, &reg); err != nil {
		return nil, fmt.Errorf("client registration: decode: %w", err)
	}
	if reg.ClientID == "" {
		return nil, errors.New("client registration: response has no client_id")
	}
	if reg.TokenEndpointAuthMethod != "" && reg.TokenEndpointAuthMethod != "none" {
		return nil, fmt.Errorf("%w: server assigned %q", ErrPublicClientRejected, reg.TokenEndpointAuthMethod)
	}
	if len(reg.RedirectURIs) > 0 && !contains(reg.RedirectURIs, redirectURI) {
		return nil, errors.New("client registration: server did not register our redirect_uri")
	}
	return &reg, nil
}

// OAuthError is an RFC 6749 §5.2 error response or an authorization callback error.
type OAuthError struct {
	StatusCode  int
	Code        string
	Description string
}

func (e *OAuthError) Error() string {
	msg := "oauth error " + e.Code
	if e.Description != "" {
		msg += ": " + e.Description
	}
	if e.StatusCode != 0 {
		msg += " (HTTP " + strconv.Itoa(e.StatusCode) + ")"
	}
	return msg
}

// parseOAuthError parses an RFC 6749 §5.2 error. Only 4xx responses qualify:
// a 5xx (e.g. a gateway answering {"error":"bad_gateway"}) says nothing about
// whether the authorization server processed the request.
func parseOAuthError(status int, body []byte) *OAuthError {
	if status < 400 || status >= 500 {
		return nil
	}
	var e struct {
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	if json.Unmarshal(body, &e) != nil || e.Error == "" {
		return nil
	}
	return &OAuthError{StatusCode: status, Code: e.Error, Description: e.ErrorDescription}
}

// PKCE holds an RFC 7636 verifier and its S256 challenge.
type PKCE struct {
	Verifier  string
	Challenge string
}

// NewPKCE creates a 256-bit random verifier with an S256 challenge.
func NewPKCE() (PKCE, error) {
	v, err := randomToken(32)
	if err != nil {
		return PKCE{}, err
	}
	return PKCE{Verifier: v, Challenge: S256Challenge(v)}, nil
}

// S256Challenge returns BASE64URL(SHA256(verifier)) without padding.
func S256Challenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func randomToken(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("generate random token: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// Login runs the full browser authorization flow and returns a fresh grant.
// The caller must persist the grant (TokenStore.Save) before using it.
func Login(ctx context.Context, cfg *OAuthConfig) (*Grant, error) {
	if cfg.OpenBrowser == nil {
		return nil, errors.New("mcpclient: OAuthConfig.OpenBrowser is required")
	}
	d, err := Discover(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return LoginWithDiscovery(ctx, cfg, d)
}

// LoginWithDiscovery runs the browser flow against an already validated discovery result.
func LoginWithDiscovery(ctx context.Context, cfg *OAuthConfig, d *Discovery) (*Grant, error) {
	if cfg.OpenBrowser == nil {
		return nil, errors.New("mcpclient: OAuthConfig.OpenBrowser is required")
	}
	hc := cfg.httpClient()
	path := cfg.CallbackPath
	if path == "" {
		path = "/callback"
	}
	clientName := cfg.ClientName
	if clientName == "" {
		clientName = "Iris"
	}
	scope := strings.Join(cfg.Scopes, " ")
	if scope == "" {
		scope = d.ChallengeScope
	}

	// Bind the loopback port before registering so the registered redirect URI
	// is guaranteed to stay ours for the whole flow.
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("bind loopback callback: %w", err)
	}
	srv := &http.Server{ReadHeaderTimeout: 10 * time.Second}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
		_ = ln.Close()
	}()
	redirectURI := fmt.Sprintf("http://127.0.0.1:%d%s", ln.Addr().(*net.TCPAddr).Port, path)

	reg, err := RegisterClient(ctx, hc, d, clientName, redirectURI, scope)
	if err != nil {
		return nil, err
	}
	pkce, err := NewPKCE()
	if err != nil {
		return nil, err
	}
	state, err := randomToken(32)
	if err != nil {
		return nil, err
	}
	authURL, err := buildAuthorizeURL(d, reg.ClientID, redirectURI, state, pkce.Challenge, scope)
	if err != nil {
		return nil, err
	}

	cb := newCallbackHandler(path, state, d.AuthServer.Issuer, d.AuthServer.AuthorizationResponseIssParameterSupported)
	srv.Handler = cb
	go func() { _ = srv.Serve(ln) }()

	if err := cfg.OpenBrowser(ctx, authURL); err != nil {
		return nil, fmt.Errorf("open browser: %w", err)
	}

	timeout := cfg.CallbackTimeout
	if timeout <= 0 {
		timeout = 5 * time.Minute
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	var res callbackResult
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		return nil, ErrCallbackTimeout
	case res = <-cb.results:
	}
	if res.err != nil {
		return nil, res.err
	}

	form := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {res.code},
		"redirect_uri":  {redirectURI},
		"client_id":     {reg.ClientID},
		"code_verifier": {pkce.Verifier},
		"resource":      {d.Resource},
	}
	tok, err := postTokenForm(ctx, hc, d.AuthServer.TokenEndpoint, form)
	if err != nil {
		return nil, fmt.Errorf("exchange authorization code: %w", err)
	}
	grantID, err := NewGrantID()
	if err != nil {
		return nil, err
	}
	g := &Grant{
		Version:            grantVersion,
		GrantID:            grantID,
		Issuer:             d.AuthServer.Issuer,
		Resource:           d.Resource,
		ClientID:           reg.ClientID,
		RedirectURI:        redirectURI,
		TokenEndpoint:      d.AuthServer.TokenEndpoint,
		RevocationEndpoint: d.AuthServer.RevocationEndpoint,
	}
	g.applyTokenResponse(tok, time.Now())
	return g, nil
}

func buildAuthorizeURL(d *Discovery, clientID, redirectURI, state, challenge, scope string) (string, error) {
	u, err := url.Parse(d.AuthServer.AuthorizationEndpoint)
	if err != nil {
		return "", err
	}
	q := u.Query()
	q.Set("response_type", "code")
	q.Set("client_id", clientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("state", state)
	q.Set("code_challenge", challenge)
	q.Set("code_challenge_method", "S256")
	q.Set("resource", d.Resource)
	if scope != "" {
		q.Set("scope", scope)
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

type callbackResult struct {
	code string
	err  error
}

// callbackHandler serves the loopback redirect. The state is compared in
// constant time and consumed exactly once: callbacks with a wrong or missing
// state are rejected without ending the flow (so a stray or forged request
// cannot abort a legitimate login), and every callback after the first valid
// one is rejected as a duplicate.
type callbackHandler struct {
	path       string
	state      string
	issuer     string
	requireIss bool
	consumed   atomic.Bool
	results    chan callbackResult
}

func newCallbackHandler(path, state, issuer string, requireIss bool) *callbackHandler {
	return &callbackHandler{path: path, state: state, issuer: issuer, requireIss: requireIss, results: make(chan callbackResult, 1)}
}

func (h *callbackHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != h.path {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		renderCallbackPage(w, http.StatusMethodNotAllowed, false, "Unsupported request.")
		return
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		renderCallbackPage(w, http.StatusBadRequest, false, "This sign-in link is malformed. Return to Iris and try connecting again.")
		return
	}
	states := q["state"]
	if len(states) != 1 || subtle.ConstantTimeCompare([]byte(states[0]), []byte(h.state)) != 1 {
		renderCallbackPage(w, http.StatusBadRequest, false, "This sign-in link is invalid or has expired. Return to Iris and try connecting again.")
		return
	}
	if !h.consumed.CompareAndSwap(false, true) {
		renderCallbackPage(w, http.StatusConflict, false, "This sign-in response was already used. You can close this tab.")
		return
	}
	res := h.evaluate(q)
	if res.err != nil {
		renderCallbackPage(w, http.StatusBadRequest, false, "Authorization did not complete. Return to Iris for details.")
	} else {
		renderCallbackPage(w, http.StatusOK, true, "Connected. You can close this tab and return to Iris.")
	}
	h.results <- res
}

func (h *callbackHandler) evaluate(q url.Values) callbackResult {
	isses, present := q["iss"]
	if present {
		// RFC 9207 §2.4: a present iss must be exactly the issuer — never
		// duplicated, never empty, even when the server does not require it.
		if len(isses) != 1 || !sameIssuer(isses[0], h.issuer) {
			return callbackResult{err: fmt.Errorf("%w: callback iss %q, expected %q", ErrIssuerMismatch, isses, h.issuer)}
		}
	} else if h.requireIss {
		return callbackResult{err: fmt.Errorf("%w: callback is missing iss", ErrIssuerMismatch)}
	}
	if code := q.Get("error"); code != "" {
		return callbackResult{err: &OAuthError{Code: code, Description: q.Get("error_description")}}
	}
	codes := q["code"]
	if len(codes) != 1 || codes[0] == "" {
		return callbackResult{err: errors.New("mcpclient: OAuth callback carried no authorization code")}
	}
	return callbackResult{code: codes[0]}
}

var callbackPage = template.Must(template.New("cb").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Iris · {{if .OK}}Connected{{else}}Sign-in problem{{end}}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:Canvas;color:CanvasText}
main{max-width:28rem;padding:2rem;text-align:center}
h1{font-size:1.25rem;margin:0 0 .5rem}
p{margin:0;opacity:.75}
</style></head>
<body><main><h1>{{if .OK}}Connected to Iris{{else}}Could not finish sign-in{{end}}</h1><p>{{.Message}}</p></main></body></html>`))

func renderCallbackPage(w http.ResponseWriter, status int, ok bool, message string) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
	w.WriteHeader(status)
	_ = callbackPage.Execute(w, struct {
		OK      bool
		Message string
	}{ok, message})
}

// tokenResponse is an RFC 6749 §5.1 token response.
type tokenResponse struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int64  `json:"expires_in"`
	RefreshToken string `json:"refresh_token"`
	Scope        string `json:"scope"`
}

func postTokenForm(ctx context.Context, hc *http.Client, endpoint string, form url.Values) (*tokenResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgent)
	resp, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := readBounded(resp.Body, maxMetadataBytes)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		if oe := parseOAuthError(resp.StatusCode, data); oe != nil {
			return nil, oe
		}
		return nil, &HTTPError{Op: "token endpoint", StatusCode: resp.StatusCode, Body: snippet(data)}
	}
	if ct, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type")); ct != "" && ct != "application/json" {
		return nil, fmt.Errorf("token endpoint returned %q, want application/json", ct)
	}
	var tok tokenResponse
	if err := json.Unmarshal(data, &tok); err != nil {
		return nil, fmt.Errorf("decode token response: %w", err)
	}
	if tok.AccessToken == "" {
		return nil, errors.New("token response has no access_token")
	}
	if tok.TokenType != "" && !strings.EqualFold(tok.TokenType, "bearer") {
		return nil, fmt.Errorf("unsupported token_type %q", tok.TokenType)
	}
	return &tok, nil
}
