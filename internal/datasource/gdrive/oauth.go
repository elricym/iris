package gdrive

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"iris/internal/i18n"
)

// Compile-time injectable official Desktop OAuth Client credentials.
// Release builds set these via:
//
//	-ldflags "-X iris/internal/datasource/gdrive.DefaultClientID=... -X iris/internal/datasource/gdrive.DefaultClientSecret=..."
//
// Per Google's OAuth 2.0 for Desktop Apps specification, installed app client
// secrets are not treated as confidential secrets and are paired with PKCE.
var (
	DefaultClientID     = ""
	DefaultClientSecret = ""
)

// Default Google OAuth endpoints and scopes.
const (
	DefaultAuthEndpoint   = "https://accounts.google.com/o/oauth2/v2/auth"
	DefaultTokenEndpoint  = "https://oauth2.googleapis.com/token"
	DefaultRevokeEndpoint = "https://oauth2.googleapis.com/revoke"

	ScopeDriveFile     = "https://www.googleapis.com/auth/drive.file"
	ScopeDriveReadonly = "https://www.googleapis.com/auth/drive.readonly"

	defaultCallbackTimeout = 5 * time.Minute
	maxOAuthResponseBytes  = 1 << 20
)

// OAuthClientConfig identifies a Google Cloud Desktop OAuth client.
type OAuthClientConfig struct {
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret"`
	AuthURI      string `json:"authUri,omitempty"`
	TokenURI     string `json:"tokenUri,omitempty"`
	RevokeURI    string `json:"revokeUri,omitempty"`
}

func (c OAuthClientConfig) normalized() OAuthClientConfig {
	c.ClientID = strings.TrimSpace(c.ClientID)
	c.ClientSecret = strings.TrimSpace(c.ClientSecret)
	if c.AuthURI == "" {
		c.AuthURI = DefaultAuthEndpoint
	}
	if c.TokenURI == "" {
		c.TokenURI = DefaultTokenEndpoint
	}
	if c.RevokeURI == "" {
		c.RevokeURI = DefaultRevokeEndpoint
	}
	return c
}

func (c OAuthClientConfig) valid() bool {
	return c.ClientID != "" && c.ClientSecret != ""
}

// MaskClientID returns a non-sensitive hint for the UI, e.g. "123456…googleusercontent.com".
func MaskClientID(id string) string {
	id = strings.TrimSpace(id)
	if id == "" {
		return ""
	}
	if len(id) <= 16 {
		if len(id) <= 6 {
			return "…"
		}
		return id[:3] + "…" + id[len(id)-3:]
	}
	if strings.HasSuffix(id, ".apps.googleusercontent.com") {
		prefix := id[:min(8, len(id))]
		return prefix + "….apps.googleusercontent.com"
	}
	return id[:8] + "…" + id[len(id)-6:]
}

// ParseCredentialsJSON parses a Google Cloud Desktop OAuth credentials.json
// (supporting "installed", "web", or flat JSON shapes).
func ParseCredentialsJSON(raw []byte) (OAuthClientConfig, error) {
	type credBody struct {
		ClientID     string `json:"client_id"`
		ClientSecret string `json:"client_secret"`
		AuthURI      string `json:"auth_uri"`
		TokenURI     string `json:"token_uri"`
	}
	type wrapper struct {
		Installed *credBody `json:"installed"`
		Web       *credBody `json:"web"`
		ClientID  string    `json:"client_id"`
		Secret    string    `json:"client_secret"`
		ClientID2 string    `json:"clientId"`
		Secret2   string    `json:"clientSecret"`
		AuthURI   string    `json:"auth_uri"`
		TokenURI  string    `json:"token_uri"`
	}
	var w wrapper
	if err := json.Unmarshal(raw, &w); err != nil {
		return OAuthClientConfig{}, fmt.Errorf("%w: %v", ErrInvalidOAuthClient, err)
	}
	var cfg OAuthClientConfig
	switch {
	case w.Installed != nil:
		cfg = OAuthClientConfig{
			ClientID:     w.Installed.ClientID,
			ClientSecret: w.Installed.ClientSecret,
			AuthURI:      w.Installed.AuthURI,
			TokenURI:     w.Installed.TokenURI,
		}
	case w.Web != nil:
		cfg = OAuthClientConfig{
			ClientID:     w.Web.ClientID,
			ClientSecret: w.Web.ClientSecret,
			AuthURI:      w.Web.AuthURI,
			TokenURI:     w.Web.TokenURI,
		}
	default:
		cid := w.ClientID
		if cid == "" {
			cid = w.ClientID2
		}
		sec := w.Secret
		if sec == "" {
			sec = w.Secret2
		}
		cfg = OAuthClientConfig{
			ClientID:     cid,
			ClientSecret: sec,
			AuthURI:      w.AuthURI,
			TokenURI:     w.TokenURI,
		}
	}
	cfg = cfg.normalized()
	if !cfg.valid() {
		return OAuthClientConfig{}, ErrInvalidOAuthClient
	}
	return cfg, nil
}

// Grant is the persisted OAuth credential for one Google Drive connection.
// Never log or serialize into non-secret files.
type Grant struct {
	AccessToken  string    `json:"access_token"`
	RefreshToken string    `json:"refresh_token,omitempty"`
	TokenType    string    `json:"token_type,omitempty"`
	Scope        string    `json:"scope,omitempty"`
	ExpiresAt    time.Time `json:"expires_at,omitzero"`
	Method       string    `json:"method"` // "google-picker" | "google-oauth"
	ClientID     string    `json:"client_id"`
	ClientSecret string    `json:"client_secret"`
	TokenURI     string    `json:"token_uri,omitempty"`
	RevokeURI    string    `json:"revoke_uri,omitempty"`
	GrantID      string    `json:"grant_id"`
	AccountID    string    `json:"account_id,omitempty"`
	AccountEmail string    `json:"account_email,omitempty"`
	AccountName  string    `json:"account_name,omitempty"`
	// PickedFileIDs carries the files chosen during a Desktop OnePick sign-in
	// (transient; consumed when mounting after Login).
	PickedFileIDs []string `json:"-"`
}

func (g *Grant) isExpired(now time.Time) bool {
	if g == nil || g.AccessToken == "" {
		return true
	}
	if g.ExpiresAt.IsZero() {
		return false
	}
	return !now.Add(60 * time.Second).Before(g.ExpiresAt)
}

// LoginConfig configures a browser OAuth 2.0 loopback PKCE flow with Google.
type LoginConfig struct {
	Client          OAuthClientConfig
	Method          string // datasource.MethodGooglePicker | datasource.MethodGoogleOAuth
	LoginHint       string // optional email hint when adding more files via Picker
	HTTPClient      *http.Client
	OpenBrowser     func(ctx context.Context, authURL string) error
	CallbackTimeout time.Duration
	// AllowHTTPLoopback lets unit tests point Auth/Token/Revoke endpoints at httptest.Server.
	AllowHTTPLoopback bool
}

func randomURLSafe(nBytes int) (string, error) {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func randomHex(nBytes int) (string, error) {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func pkceChallenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func noRedirectHTTPClient(base *http.Client) *http.Client {
	cp := http.Client{Timeout: 30 * time.Second}
	if base != nil {
		cp = *base
	}
	cp.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &cp
}

func validateEndpointURL(raw string, allowLoopback bool) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return fmt.Errorf("%w: invalid endpoint URL", ErrInvalidOAuthClient)
	}
	if strings.EqualFold(u.Scheme, "https") {
		return nil
	}
	if allowLoopback && strings.EqualFold(u.Scheme, "http") {
		host := u.Hostname()
		if host == "127.0.0.1" || host == "localhost" || host == "::1" {
			return nil
		}
	}
	return fmt.Errorf("%w: endpoint must use https", ErrInvalidOAuthClient)
}

// Login runs Google's Desktop OAuth 2.0 loopback PKCE flow in the system browser.
// In MethodGooglePicker mode, it sets trigger_onepick=true&allow_multiple=true
// so Google renders its native Drive file picker inside the browser and returns
// both picked_file_ids and code on the loopback callback.
func Login(ctx context.Context, cfg LoginConfig) (*Grant, error) {
	client := cfg.Client.normalized()
	if !client.valid() {
		return nil, ErrOAuthClientNotReady
	}
	for _, ep := range []string{client.AuthURI, client.TokenURI, client.RevokeURI} {
		if err := validateEndpointURL(ep, cfg.AllowHTTPLoopback); err != nil {
			return nil, err
		}
	}
	if cfg.OpenBrowser == nil {
		return nil, errors.New("gdrive: missing OpenBrowser callback")
	}

	verifier, err := randomURLSafe(32)
	if err != nil {
		return nil, err
	}
	state, err := randomURLSafe(24)
	if err != nil {
		return nil, err
	}
	grantID, err := randomHex(16)
	if err != nil {
		return nil, err
	}

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("gdrive: listen loopback callback: %w", err)
	}
	defer ln.Close()

	redirectURI := fmt.Sprintf("http://127.0.0.1:%d/callback", ln.Addr().(*net.TCPAddr).Port)

	type callbackResult struct {
		code          string
		pickedFileIDs []string
		err           error
	}
	resCh := make(chan callbackResult, 1)
	var handled atomic.Bool

	mux := http.NewServeMux()
	mux.HandleFunc("/callback", func(w http.ResponseWriter, r *http.Request) {
		if !handled.CompareAndSwap(false, true) {
			http.Error(w, "already handled", http.StatusGone)
			return
		}
		q := r.URL.Query()
		gotState := q.Get("state")
		if subtle.ConstantTimeCompare([]byte(gotState), []byte(state)) != 1 {
			writeCallbackHTML(w, http.StatusBadRequest, i18n.T("授权校验失败"), i18n.T("状态参数不匹配，请返回 Iris 重试。"))
			resCh <- callbackResult{err: errors.New("gdrive: OAuth callback state mismatch")}
			return
		}
		if errCode := strings.TrimSpace(q.Get("error")); errCode != "" {
			desc := strings.TrimSpace(q.Get("error_description"))
			msg := errCode
			if desc != "" {
				msg = desc
			}
			writeCallbackHTML(w, http.StatusOK, i18n.T("已取消 Google Drive 授权"), i18n.T("你可以关闭此页面并返回 Iris。"))
			resCh <- callbackResult{err: fmt.Errorf("gdrive: OAuth error %s: %s", errCode, msg)}
			return
		}
		code := strings.TrimSpace(q.Get("code"))
		if code == "" {
			writeCallbackHTML(w, http.StatusBadRequest, i18n.T("授权未完成"), i18n.T("未收到授权码，请返回 Iris 重试。"))
			resCh <- callbackResult{err: errors.New("gdrive: missing authorization code")}
			return
		}
		var picked []string
		if rawPicked := strings.TrimSpace(q.Get("picked_file_ids")); rawPicked != "" {
			seen := map[string]bool{}
			for _, part := range strings.Split(rawPicked, ",") {
				if id, ok := NormalizeID(part); ok && !seen[id] {
					seen[id] = true
					picked = append(picked, id)
				}
			}
		}
		writeCallbackHTML(w, http.StatusOK, i18n.T("Google Drive 授权成功"), i18n.T("你可以关闭此标签页并返回 Iris。"))
		resCh <- callbackResult{code: code, pickedFileIDs: picked}
	})

	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	isPicker := cfg.Method != "google-oauth"
	scope := ScopeDriveFile
	if !isPicker {
		scope = ScopeDriveReadonly
	}

	params := url.Values{
		"client_id":             {client.ClientID},
		"redirect_uri":          {redirectURI},
		"response_type":         {"code"},
		"scope":                 {scope},
		"access_type":           {"offline"},
		"prompt":                {"consent"},
		"code_challenge":        {pkceChallenge(verifier)},
		"code_challenge_method": {"S256"},
		"state":                 {state},
	}
	if isPicker {
		params.Set("trigger_onepick", "true")
		params.Set("allow_multiple", "true")
	}
	if hint := strings.TrimSpace(cfg.LoginHint); hint != "" {
		params.Set("login_hint", hint)
	}

	authURL := client.AuthURI + "?" + params.Encode()
	if err := cfg.OpenBrowser(ctx, authURL); err != nil {
		return nil, fmt.Errorf("gdrive: open browser: %w", err)
	}

	timeout := cfg.CallbackTimeout
	if timeout <= 0 {
		timeout = defaultCallbackTimeout
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()

	var cb callbackResult
	select {
	case cb = <-resCh:
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		return nil, context.DeadlineExceeded
	}
	if cb.err != nil {
		return nil, cb.err
	}

	// Exchange authorization code for access + refresh tokens.
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {cb.code},
		"redirect_uri":  {redirectURI},
		"client_id":     {client.ClientID},
		"client_secret": {client.ClientSecret},
		"code_verifier": {verifier},
	}
	tok, err := exchangeToken(ctx, noRedirectHTTPClient(cfg.HTTPClient), client.TokenURI, form)
	if err != nil {
		return nil, err
	}

	method := cfg.Method
	if method == "" {
		method = "google-picker"
	}
	var exp time.Time
	if tok.ExpiresIn > 0 {
		exp = time.Now().UTC().Add(time.Duration(tok.ExpiresIn) * time.Second)
	}
	gotScope := strings.TrimSpace(tok.Scope)
	if gotScope == "" {
		gotScope = scope
	}
	return &Grant{
		AccessToken:   tok.AccessToken,
		RefreshToken:  tok.RefreshToken,
		TokenType:     tok.TokenType,
		Scope:         gotScope,
		ExpiresAt:     exp,
		Method:        method,
		ClientID:      client.ClientID,
		ClientSecret:  client.ClientSecret,
		TokenURI:      client.TokenURI,
		RevokeURI:     client.RevokeURI,
		GrantID:       grantID,
		PickedFileIDs: cb.pickedFileIDs,
	}, nil
}

type tokenResponse struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	ExpiresIn    int64  `json:"expires_in"`
	TokenType    string `json:"token_type"`
	Scope        string `json:"scope"`
	Error        string `json:"error"`
	ErrorDesc    string `json:"error_description"`
}

func exchangeToken(ctx context.Context, hc *http.Client, tokenURI string, form url.Values) (tokenResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenURI, strings.NewReader(form.Encode()))
	if err != nil {
		return tokenResponse{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := hc.Do(req)
	if err != nil {
		return tokenResponse{}, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOAuthResponseBytes))
	if err != nil {
		return tokenResponse{}, err
	}
	var tr tokenResponse
	_ = json.Unmarshal(body, &tr)
	if resp.StatusCode != http.StatusOK {
		if tr.Error == "invalid_grant" || resp.StatusCode == http.StatusUnauthorized {
			return tokenResponse{}, fmt.Errorf("%w: %s", ErrReauth, tr.ErrorDesc)
		}
		return tokenResponse{}, fmt.Errorf("%w: token endpoint %d (%s)", ErrUnexpected, resp.StatusCode, tr.Error)
	}
	if tr.AccessToken == "" {
		return tokenResponse{}, fmt.Errorf("%w: empty access_token", ErrUnexpected)
	}
	return tr, nil
}

// RefreshGrant refreshes an expired access token using the stored refresh token.
func RefreshGrant(ctx context.Context, httpClient *http.Client, g *Grant) (*Grant, error) {
	if g == nil || g.RefreshToken == "" {
		return nil, ErrReauth
	}
	tokenURI := g.TokenURI
	if tokenURI == "" {
		tokenURI = DefaultTokenEndpoint
	}
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {g.RefreshToken},
		"client_id":     {g.ClientID},
		"client_secret": {g.ClientSecret},
	}
	tr, err := exchangeToken(ctx, noRedirectHTTPClient(httpClient), tokenURI, form)
	if err != nil {
		return nil, err
	}
	next := *g
	next.AccessToken = tr.AccessToken
	if tr.RefreshToken != "" {
		next.RefreshToken = tr.RefreshToken
	}
	if tr.TokenType != "" {
		next.TokenType = tr.TokenType
	}
	if tr.Scope != "" {
		next.Scope = tr.Scope
	}
	if tr.ExpiresIn > 0 {
		next.ExpiresAt = time.Now().UTC().Add(time.Duration(tr.ExpiresIn) * time.Second)
	}
	return &next, nil
}

// RevokeGrant revokes a grant remotely via Google's revocation endpoint.
func RevokeGrant(ctx context.Context, httpClient *http.Client, g *Grant) error {
	if g == nil {
		return nil
	}
	tok := g.RefreshToken
	if tok == "" {
		tok = g.AccessToken
	}
	if tok == "" {
		return nil
	}
	revokeURI := g.RevokeURI
	if revokeURI == "" {
		revokeURI = DefaultRevokeEndpoint
	}
	form := url.Values{"token": {tok}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, revokeURI, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := noRedirectHTTPClient(httpClient).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	// Google returns 200 on success, and 400 when already revoked/expired.
	if resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusBadRequest {
		return nil
	}
	return fmt.Errorf("gdrive: revoke returned %d", resp.StatusCode)
}

func writeCallbackHTML(w http.ResponseWriter, status int, title, body string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, `<!doctype html><html><head><meta charset="utf-8"><title>%s</title><style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f7f8;color:#1f2328}.card{max-width:420px;padding:28px 32px;border-radius:12px;background:#fff;border:1px solid #e5e7eb;text-align:center}h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#57606a;margin:0}</style></head><body><div class="card"><h1>%s</h1><p>%s</p></div></body></html>`,
		html.EscapeString(title), html.EscapeString(title), html.EscapeString(body))
}
