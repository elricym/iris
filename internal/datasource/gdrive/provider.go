package gdrive

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"iris/internal/datasource"
	"iris/internal/i18n"
)

var (
	grantCredentialKey  = datasource.ProviderCredentialKey(ProviderID, "grant")
	clientCredentialKey = datasource.ProviderCredentialKey(ProviderID, "oauth-client")
	connectionLockKey   = datasource.ProviderCredentialKey(ProviderID, "connection")
)

// Options configures a Google Drive Provider. Zero values select production defaults.
type Options struct {
	APIBaseURL  string
	HTTPClient  *http.Client
	OpenStore   func() (datasource.CredentialStore, error)
	LockDir     string
	Limiter     datasource.LimiterOptions
	Login       func(ctx context.Context, cfg LoginConfig) (*Grant, error)
	OpenBrowser func(ctx context.Context, url string) error
	// DefaultClient overrides compile-time DefaultClientID/Secret (useful in tests).
	DefaultClient     OAuthClientConfig
	AllowHTTPLoopback bool
	Getenv            func(string) string
}

// Provider is the Google Drive data source.
type Provider struct {
	opts Options

	storeMu sync.Mutex
	store   datasource.CredentialStore

	connectMu sync.Mutex
	mu        sync.Mutex
	grant     *Grant
	client    *apiClient
	info      datasource.AuthInfo
	scope     string
	// pendingPicked holds file IDs chosen during the latest OnePick login so
	// Library.OnConnected can mount them immediately.
	pendingPicked []string
}

var (
	_ datasource.Provider    = (*Provider)(nil)
	_ datasource.Searcher    = (*Provider)(nil)
	_ datasource.TreeBrowser = (*Provider)(nil)
)

// New returns a Google Drive provider.
func New(opts Options) *Provider {
	if opts.APIBaseURL == "" {
		opts.APIBaseURL = DefaultAPIBaseURL
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: 45 * time.Second}
	}
	if opts.OpenStore == nil {
		opts.OpenStore = func() (datasource.CredentialStore, error) {
			return datasource.OpenCredentialStore(datasource.StoreOptions{Backend: datasource.BackendAuto})
		}
	}
	if opts.Login == nil {
		opts.Login = Login
	}
	if opts.Getenv == nil {
		opts.Getenv = os.Getenv
	}
	return &Provider{opts: opts}
}

func (p *Provider) ID() string          { return ProviderID }
func (p *Provider) DisplayName() string { return "Google Drive" }

func (p *Provider) Capabilities() datasource.Capabilities {
	return datasource.Capabilities{Search: true, BrowseTree: true}
}

func (p *Provider) credStore() (datasource.CredentialStore, error) {
	p.storeMu.Lock()
	defer p.storeMu.Unlock()
	if p.store != nil {
		return p.store, nil
	}
	s, err := p.opts.OpenStore()
	if err != nil {
		return nil, err
	}
	p.store = s
	return s, nil
}

func (p *Provider) lockConnection(ctx context.Context) (func(), error) {
	unlock, err := datasource.CredentialLocker(p.opts.LockDir, connectionLockKey).Lock(ctx)
	if err != nil {
		return nil, fmt.Errorf("gdrive: acquire connection lock: %w", err)
	}
	return unlock, nil
}

func fingerprint(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(sum[:16])
}

// grantScope derives the local cache scope from the Google account identity
// (permissionId or email) + method. Re-authenticating the SAME Google account
// (e.g. after 7-day Testing token expiry) preserves the user's mounts and cache,
// while switching to a different Google account or disconnecting starts clean.
func grantScope(g *Grant) string {
	if g == nil {
		return ""
	}
	acct := g.AccountID
	if acct == "" {
		acct = strings.ToLower(strings.TrimSpace(g.AccountEmail))
	}
	if acct == "" {
		acct = g.GrantID
	}
	return fingerprint("gdrive", g.Method, g.ClientID, acct)
}

func (p *Provider) resolveOAuthClient(store datasource.CredentialStore) (OAuthClientConfig, string, error) {
	// 1. User-configured custom client in CredentialStore.
	if store != nil {
		if raw, err := store.Get(clientCredentialKey); err == nil {
			var cfg OAuthClientConfig
			if json.Unmarshal(raw, &cfg) == nil {
				cfg = cfg.normalized()
				if cfg.valid() {
					return cfg, "custom", nil
				}
			}
		} else if !errors.Is(err, datasource.ErrCredentialNotFound) {
			return OAuthClientConfig{}, "", err
		}
	}
	// 2. Environment variables.
	if cid, sec := strings.TrimSpace(p.opts.Getenv("IRIS_GDRIVE_CLIENT_ID")), strings.TrimSpace(p.opts.Getenv("IRIS_GDRIVE_CLIENT_SECRET")); cid != "" && sec != "" {
		cfg := OAuthClientConfig{ClientID: cid, ClientSecret: sec}.normalized()
		return cfg, "env", nil
	}
	// 3. Explicit test/runtime override or compile-time built-in official client.
	if p.opts.DefaultClient.valid() {
		return p.opts.DefaultClient.normalized(), "builtin", nil
	}
	if DefaultClientID != "" && DefaultClientSecret != "" {
		cfg := OAuthClientConfig{ClientID: DefaultClientID, ClientSecret: DefaultClientSecret}.normalized()
		return cfg, "builtin", nil
	}
	return OAuthClientConfig{}, "", nil
}

// OAuthClientStatus reports whether an OAuth Desktop client is available,
// without revealing any client secret.
func (p *Provider) OAuthClientStatus(_ context.Context) (datasource.GDriveOAuthClientStatus, error) {
	store, err := p.credStore()
	if err != nil {
		return datasource.GDriveOAuthClientStatus{}, friendly(err)
	}
	cfg, src, err := p.resolveOAuthClient(store)
	if err != nil {
		return datasource.GDriveOAuthClientStatus{}, friendly(err)
	}
	if !cfg.valid() {
		return datasource.GDriveOAuthClientStatus{Configured: false}, nil
	}
	return datasource.GDriveOAuthClientStatus{
		Configured:   true,
		Source:       src,
		ClientIDHint: MaskClientID(cfg.ClientID),
	}, nil
}

// ConfigureOAuthClient stores a user-supplied Desktop OAuth client (either from
// Google Cloud credentials.json or explicit clientId + clientSecret).
func (p *Provider) ConfigureOAuthClient(_ context.Context, rawJSON, clientID, clientSecret string) (datasource.GDriveOAuthClientStatus, error) {
	var cfg OAuthClientConfig
	var err error
	if strings.TrimSpace(rawJSON) != "" {
		cfg, err = ParseCredentialsJSON([]byte(rawJSON))
		if err != nil {
			return datasource.GDriveOAuthClientStatus{}, friendly(err)
		}
	} else {
		cfg = OAuthClientConfig{ClientID: clientID, ClientSecret: clientSecret}.normalized()
		if !cfg.valid() {
			return datasource.GDriveOAuthClientStatus{}, friendly(ErrInvalidOAuthClient)
		}
	}
	if err := validateEndpointURL(cfg.AuthURI, p.opts.AllowHTTPLoopback); err != nil {
		return datasource.GDriveOAuthClientStatus{}, friendly(err)
	}
	if err := validateEndpointURL(cfg.TokenURI, p.opts.AllowHTTPLoopback); err != nil {
		return datasource.GDriveOAuthClientStatus{}, friendly(err)
	}
	store, err := p.credStore()
	if err != nil {
		return datasource.GDriveOAuthClientStatus{}, friendly(err)
	}
	data, err := json.Marshal(cfg)
	if err != nil {
		return datasource.GDriveOAuthClientStatus{}, err
	}
	if err := store.Set(clientCredentialKey, data); err != nil {
		return datasource.GDriveOAuthClientStatus{}, friendly(err)
	}
	return datasource.GDriveOAuthClientStatus{
		Configured:   true,
		Source:       "custom",
		ClientIDHint: MaskClientID(cfg.ClientID),
	}, nil
}

// ClearOAuthClient removes any user-configured custom OAuth client.
func (p *Provider) ClearOAuthClient(ctx context.Context) (datasource.GDriveOAuthClientStatus, error) {
	store, err := p.credStore()
	if err != nil {
		return datasource.GDriveOAuthClientStatus{}, friendly(err)
	}
	_ = store.Delete(clientCredentialKey)
	return p.OAuthClientStatus(ctx)
}

func (p *Provider) loadGrantLocked(store datasource.CredentialStore) (*Grant, error) {
	raw, err := store.Get(grantCredentialKey)
	if errors.Is(err, datasource.ErrCredentialNotFound) {
		return nil, ErrNotConnected
	}
	if err != nil {
		return nil, err
	}
	var g Grant
	if err := json.Unmarshal(raw, &g); err != nil {
		return nil, fmt.Errorf("%w: decode grant", ErrReauth)
	}
	if g.AccessToken == "" && g.RefreshToken == "" {
		return nil, ErrNotConnected
	}
	if g.Method == "" {
		g.Method = datasource.MethodGooglePicker
	}
	return &g, nil
}

func (p *Provider) saveGrant(store datasource.CredentialStore, g *Grant) error {
	data, err := json.Marshal(g)
	if err != nil {
		return err
	}
	return store.Set(grantCredentialKey, data)
}

func featuresForMethod(method string) map[string]bool {
	picker := method != datasource.MethodGoogleOAuth
	return map[string]bool{
		datasource.FeatureFetchMarkdown:     true,
		datasource.FeatureWorkspaceWide:     !picker,
		datasource.FeaturePickerAuth:        picker,
		datasource.FeatureRemoteRevocation:  true,
		datasource.FeatureWorkspaceIdentity: true,
		datasource.FeatureIncrementalSync:   true,
		datasource.FeatureSearchSnippets:    false,
		datasource.FeatureBreadcrumbs:       true,
	}
}

func (p *Provider) buildAuthInfo(g *Grant, backend datasource.Backend, state datasource.AuthState, detail string) datasource.AuthInfo {
	if g == nil {
		return datasource.AuthInfo{Provider: ProviderID, State: state, Backend: backend, Detail: detail}
	}
	ws := g.AccountName
	if ws == "" {
		ws = g.AccountEmail
	}
	return datasource.AuthInfo{
		Provider:      ProviderID,
		State:         state,
		Method:        g.Method,
		WorkspaceName: ws,
		AccountLabel:  g.AccountEmail,
		ExpiresAt:     g.ExpiresAt,
		Detail:        detail,
		Backend:       backend,
		Features:      featuresForMethod(g.Method),
	}
}

func (p *Provider) makeClient(g *Grant) *apiClient {
	lim := datasource.NewLimiter(p.opts.Limiter)
	return &apiClient{
		baseURL: p.opts.APIBaseURL,
		hc:      p.opts.HTTPClient,
		limiter: lim,
		token: func(ctx context.Context, forceRefresh bool) (string, error) {
			return p.accessToken(ctx, g.GrantID, forceRefresh)
		},
	}
}

// accessToken returns a valid access token for expectedGrantID, refreshing under
// the interprocess connection lock when expired or forceRefresh is true.
func (p *Provider) accessToken(ctx context.Context, expectedGrantID string, forceRefresh bool) (string, error) {
	p.mu.Lock()
	if !forceRefresh && p.grant != nil && p.grant.GrantID == expectedGrantID && !p.grant.isExpired(time.Now().UTC()) {
		tok := p.grant.AccessToken
		p.mu.Unlock()
		return tok, nil
	}
	p.mu.Unlock()

	unlock, err := p.lockConnection(ctx)
	if err != nil {
		return "", err
	}
	defer unlock()

	store, err := p.credStore()
	if err != nil {
		return "", err
	}
	g, err := p.loadGrantLocked(store)
	if err != nil {
		return "", err
	}
	if expectedGrantID != "" && g.GrantID != expectedGrantID {
		return "", ErrNotConnected
	}
	if !forceRefresh && !g.isExpired(time.Now().UTC()) {
		p.mu.Lock()
		p.grant = g
		p.mu.Unlock()
		return g.AccessToken, nil
	}
	refreshed, err := RefreshGrant(ctx, p.opts.HTTPClient, g)
	if err != nil {
		return "", err
	}
	if err := p.saveGrant(store, refreshed); err != nil {
		return "", err
	}
	p.mu.Lock()
	p.grant = refreshed
	p.info = p.buildAuthInfo(refreshed, store.Backend(), datasource.AuthConnected, "")
	p.mu.Unlock()
	return refreshed.AccessToken, nil
}

// ensureClient loads the active credential and returns its API client + scope.
func (p *Provider) ensureClient(ctx context.Context) (*apiClient, *Grant, string, error) {
	store, err := p.credStore()
	if err != nil {
		return nil, nil, "", err
	}
	g, err := p.loadGrantLocked(store)
	if err != nil {
		p.mu.Lock()
		p.grant, p.client, p.scope = nil, nil, ""
		p.mu.Unlock()
		return nil, nil, "", err
	}
	sc := grantScope(g)
	p.mu.Lock()
	if p.grant != nil && p.grant.GrantID == g.GrantID && p.client != nil && p.scope == sc {
		c := p.client
		p.mu.Unlock()
		return c, g, sc, nil
	}
	c := p.makeClient(g)
	p.grant = g
	p.client = c
	p.scope = sc
	p.info = p.buildAuthInfo(g, store.Backend(), datasource.AuthConnected, "")
	p.mu.Unlock()
	return c, g, sc, nil
}

func (p *Provider) activeScope(_ context.Context) (scope, method string, err error) {
	store, err := p.credStore()
	if err != nil {
		return "", "", err
	}
	g, err := p.loadGrantLocked(store)
	if err != nil {
		return "", "", err
	}
	sc := grantScope(g)
	p.mu.Lock()
	p.info = p.buildAuthInfo(g, store.Backend(), datasource.AuthConnected, "")
	p.mu.Unlock()
	return sc, g.Method, nil
}

func (p *Provider) knownInfo(scope string) (datasource.AuthInfo, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.scope == scope && p.info.State == datasource.AuthConnected {
		return p.info, true
	}
	if p.info.State == datasource.AuthConnected && p.info.AccountLabel != "" {
		return p.info, true
	}
	return datasource.AuthInfo{}, false
}

// takePendingPicked drains file IDs chosen during the most recent OnePick login.
func (p *Provider) takePendingPicked() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := p.pendingPicked
	p.pendingPicked = nil
	return out
}

// AuthStatus reports the current Google Drive connection status without side effects.
func (p *Provider) AuthStatus(ctx context.Context) (datasource.AuthInfo, error) {
	store, err := p.credStore()
	if err != nil {
		return datasource.AuthInfo{Provider: ProviderID, State: datasource.AuthError, Detail: friendly(err).Error()}, nil
	}
	g, err := p.loadGrantLocked(store)
	if errors.Is(err, ErrNotConnected) {
		return datasource.AuthInfo{Provider: ProviderID, State: datasource.AuthDisconnected, Backend: store.Backend()}, nil
	}
	if err != nil {
		return datasource.AuthInfo{Provider: ProviderID, State: datasource.AuthReauth, Backend: store.Backend(), Detail: friendly(err).Error()}, nil
	}
	c, _, _, err := p.ensureClient(ctx)
	if err != nil {
		return p.buildAuthInfo(g, store.Backend(), datasource.AuthReauth, friendly(err).Error()), nil
	}
	about, err := c.About(ctx)
	if err != nil {
		if errors.Is(err, ErrReauth) {
			return p.buildAuthInfo(g, store.Backend(), datasource.AuthReauth, friendly(err).Error()), nil
		}
		// Keep offline cached status usable when network is temporarily unavailable.
		return p.buildAuthInfo(g, store.Backend(), datasource.AuthConnected, ""), nil
	}
	if about.User.EmailAddress != "" || about.User.DisplayName != "" || about.User.PermissionID != "" {
		changed := g.AccountEmail != about.User.EmailAddress || g.AccountName != about.User.DisplayName || g.AccountID != about.User.PermissionID
		if changed {
			g.AccountEmail = about.User.EmailAddress
			g.AccountName = about.User.DisplayName
			g.AccountID = about.User.PermissionID
			_ = p.saveGrant(store, g)
		}
	}
	info := p.buildAuthInfo(g, store.Backend(), datasource.AuthConnected, "")
	p.mu.Lock()
	p.grant = g
	p.scope = grantScope(g)
	p.info = info
	p.mu.Unlock()
	return info, nil
}

// Connect runs the Google Desktop OAuth 2.0 browser flow and persists the new grant.
func (p *Provider) Connect(ctx context.Context, opts datasource.ConnectOptions) (datasource.AuthInfo, error) {
	p.connectMu.Lock()
	defer p.connectMu.Unlock()

	method := opts.Method
	if method == "" || method == datasource.MethodMCPOAuth {
		method = datasource.MethodGooglePicker
	}
	if method != datasource.MethodGooglePicker && method != datasource.MethodGoogleOAuth {
		return datasource.AuthInfo{}, fmt.Errorf(i18n.T("不支持的连接方式：%s"), method)
	}

	store, err := p.credStore()
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	oauthClient, _, err := p.resolveOAuthClient(store)
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	if !oauthClient.valid() {
		return datasource.AuthInfo{}, friendly(ErrOAuthClientNotReady)
	}
	openBrowser := opts.OpenBrowser
	if openBrowser == nil {
		openBrowser = p.opts.OpenBrowser
	}

	// Preserve email hint if re-authenticating or adding files.
	var loginHint string
	if prev, err := p.loadGrantLocked(store); err == nil && prev != nil {
		loginHint = prev.AccountEmail
	}

	grant, err := p.opts.Login(ctx, LoginConfig{
		Client:            oauthClient,
		Method:            method,
		LoginHint:         loginHint,
		HTTPClient:        p.opts.HTTPClient,
		OpenBrowser:       openBrowser,
		AllowHTTPLoopback: p.opts.AllowHTTPLoopback,
	})
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	if ctx.Err() != nil {
		return datasource.AuthInfo{}, friendly(ctx.Err())
	}

	// Fetch account identity with the new access token before committing.
	tmpClient := &apiClient{
		baseURL: p.opts.APIBaseURL,
		hc:      p.opts.HTTPClient,
		token:   func(context.Context, bool) (string, error) { return grant.AccessToken, nil },
	}
	if about, err := tmpClient.About(ctx); err == nil {
		grant.AccountID = about.User.PermissionID
		grant.AccountEmail = about.User.EmailAddress
		grant.AccountName = about.User.DisplayName
	}

	unlock, err := p.lockConnection(ctx)
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	defer unlock()

	if ctx.Err() != nil {
		return datasource.AuthInfo{}, friendly(ctx.Err())
	}

	prev, _ := p.loadGrantLocked(store)
	// Preserve existing refresh token if Google omitted refresh_token on re-consent for same account.
	if grant.RefreshToken == "" && prev != nil && prev.RefreshToken != "" && prev.AccountEmail != "" && prev.AccountEmail == grant.AccountEmail && prev.ClientID == grant.ClientID {
		grant.RefreshToken = prev.RefreshToken
	}

	if err := p.saveGrant(store, grant); err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}

	// If switching to a different account, revoke the old grant best-effort.
	var warnings []datasource.Warning
	if prev != nil && prev.RefreshToken != "" && prev.RefreshToken != grant.RefreshToken && (prev.AccountID != grant.AccountID || prev.Method != grant.Method) {
		rctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		if err := RevokeGrant(rctx, p.opts.HTTPClient, prev); err != nil {
			warnings = append(warnings, datasource.Warning{
				Code:    datasource.WarnRemoteRevokeFailed,
				Message: i18n.T("已切换到新的 Google 账号，但旧授权的远程撤销未完成"),
			})
		}
		cancel()
	}

	info := p.buildAuthInfo(grant, store.Backend(), datasource.AuthConnected, "")
	info.Warnings = warnings

	p.mu.Lock()
	p.grant = grant
	p.client = p.makeClient(grant)
	p.scope = grantScope(grant)
	p.info = info
	if len(grant.PickedFileIDs) > 0 {
		p.pendingPicked = append([]string(nil), grant.PickedFileIDs...)
	}
	p.mu.Unlock()

	return info, nil
}

// PickFiles triggers Google's Desktop OnePick flow to authorize additional files
// for an active google-picker connection, returning the newly picked file IDs.
func (p *Provider) PickFiles(ctx context.Context) ([]string, error) {
	p.connectMu.Lock()
	defer p.connectMu.Unlock()

	store, err := p.credStore()
	if err != nil {
		return nil, friendly(err)
	}
	oauthClient, _, err := p.resolveOAuthClient(store)
	if err != nil {
		return nil, friendly(err)
	}
	if !oauthClient.valid() {
		return nil, friendly(ErrOAuthClientNotReady)
	}
	if p.opts.OpenBrowser == nil {
		return nil, userErr(errors.New("no browser"), i18n.T("无法打开浏览器完成授权"))
	}

	prev, _ := p.loadGrantLocked(store)
	hint := ""
	if prev != nil {
		hint = prev.AccountEmail
	}

	grant, err := p.opts.Login(ctx, LoginConfig{
		Client:            oauthClient,
		Method:            datasource.MethodGooglePicker,
		LoginHint:         hint,
		HTTPClient:        p.opts.HTTPClient,
		OpenBrowser:       p.opts.OpenBrowser,
		AllowHTTPLoopback: p.opts.AllowHTTPLoopback,
	})
	if err != nil {
		return nil, friendly(err)
	}

	tmpClient := &apiClient{
		baseURL: p.opts.APIBaseURL,
		hc:      p.opts.HTTPClient,
		token:   func(context.Context, bool) (string, error) { return grant.AccessToken, nil },
	}
	if about, err := tmpClient.About(ctx); err == nil {
		grant.AccountID = about.User.PermissionID
		grant.AccountEmail = about.User.EmailAddress
		grant.AccountName = about.User.DisplayName
	}

	unlock, err := p.lockConnection(ctx)
	if err != nil {
		return nil, friendly(err)
	}
	defer unlock()

	if grant.RefreshToken == "" && prev != nil && prev.RefreshToken != "" && prev.AccountEmail == grant.AccountEmail {
		grant.RefreshToken = prev.RefreshToken
	}
	if err := p.saveGrant(store, grant); err != nil {
		return nil, friendly(err)
	}

	p.mu.Lock()
	p.grant = grant
	p.client = p.makeClient(grant)
	p.scope = grantScope(grant)
	p.info = p.buildAuthInfo(grant, store.Backend(), datasource.AuthConnected, "")
	p.mu.Unlock()

	return append([]string(nil), grant.PickedFileIDs...), nil
}

// Disconnect revokes the stored Google OAuth grant remotely (best effort) and
// deletes it locally.
func (p *Provider) Disconnect(ctx context.Context) (datasource.DisconnectResult, error) {
	p.connectMu.Lock()
	defer p.connectMu.Unlock()

	unlock, err := p.lockConnection(ctx)
	if err != nil {
		return datasource.DisconnectResult{}, friendly(err)
	}
	defer unlock()

	store, err := p.credStore()
	if err != nil {
		return datasource.DisconnectResult{}, friendly(err)
	}
	prev, _ := p.loadGrantLocked(store)

	res := datasource.DisconnectResult{LocalCleared: true}
	if prev != nil {
		if err := RevokeGrant(ctx, p.opts.HTTPClient, prev); err == nil {
			res.RemoteRevoked = true
		} else {
			res.RemoteDetail = i18n.T("无法连接 Google 撤销授权，令牌在过期或手动撤销前仍可能有效")
			res.Warnings = append(res.Warnings, datasource.Warning{
				Code:    datasource.WarnRemoteRevokeFailed,
				Message: res.RemoteDetail,
			})
		}
	}

	if err := store.Delete(grantCredentialKey); err != nil && !errors.Is(err, datasource.ErrCredentialNotFound) {
		res.LocalCleared = false
		return res, friendly(err)
	}

	p.mu.Lock()
	p.grant, p.client, p.scope, p.pendingPicked = nil, nil, "", nil
	p.info = datasource.AuthInfo{Provider: ProviderID, State: datasource.AuthDisconnected, Backend: store.Backend()}
	p.mu.Unlock()

	return res, nil
}

// Search implements datasource.Searcher over accessible Google Drive files.
func (p *Provider) Search(ctx context.Context, req datasource.SearchRequest) ([]datasource.RemoteItem, error) {
	c, _, _, err := p.ensureClient(ctx)
	if err != nil {
		return nil, friendly(err)
	}
	q := strings.TrimSpace(req.Query)
	if q == "" {
		return []datasource.RemoteItem{}, nil
	}
	limit := req.Limit
	if limit <= 0 || limit > 50 {
		limit = 25
	}
	esc := escapeDriveQuery(q)
	driveQ := fmt.Sprintf("trashed = false and (name contains '%s' or fullText contains '%s')", esc, esc)
	list, err := c.ListFiles(ctx, driveQ, limit, "", "modifiedTime desc")
	if err != nil {
		return nil, friendly(err)
	}
	return filesToRemoteItems(list.Files), nil
}

// ListRoots implements datasource.TreeBrowser (top-level accessible files).
func (p *Provider) ListRoots(ctx context.Context) ([]datasource.RemoteItem, error) {
	c, g, _, err := p.ensureClient(ctx)
	if err != nil {
		return nil, friendly(err)
	}
	driveQ := "trashed = false and 'root' in parents"
	if g.Method == datasource.MethodGooglePicker {
		driveQ = "trashed = false"
	}
	list, err := c.ListFiles(ctx, driveQ, 50, "", "folder,modifiedTime desc")
	if err != nil {
		return nil, friendly(err)
	}
	return filesToRemoteItems(list.Files), nil
}

// ListChildren implements datasource.TreeBrowser for a folder.
func (p *Provider) ListChildren(ctx context.Context, remoteID string) (datasource.RemoteChildren, error) {
	id, ok := NormalizeID(remoteID)
	if !ok {
		return datasource.RemoteChildren{}, userErr(ErrInaccessible, i18n.T("无效的 Google Drive 文件 ID 或链接"))
	}
	c, _, _, err := p.ensureClient(ctx)
	if err != nil {
		return datasource.RemoteChildren{}, friendly(err)
	}
	meta, err := c.GetFileMeta(ctx, id)
	if err != nil {
		return datasource.RemoteChildren{}, friendly(err)
	}
	resolved, _, _, err := c.ResolveShortcut(ctx, meta)
	if err != nil {
		return datasource.RemoteChildren{}, friendly(err)
	}
	parentItem := fileToRemoteItem(meta)
	if resolved.MimeType != MimeFolder {
		return datasource.RemoteChildren{Parent: parentItem, Items: []datasource.RemoteItem{}}, nil
	}
	driveQ := fmt.Sprintf("trashed = false and '%s' in parents", escapeDriveQuery(resolved.ID))
	list, err := c.ListFiles(ctx, driveQ, 100, "", "folder,name_natural")
	if err != nil {
		return datasource.RemoteChildren{}, friendly(err)
	}
	return datasource.RemoteChildren{
		Parent:    parentItem,
		Items:     filesToRemoteItems(list.Files),
		Truncated: list.NextPageToken != "",
	}, nil
}

func fileToRemoteItem(f driveFile) datasource.RemoteItem {
	kind := ClassifyKind(f.MimeType)
	if kind == KindShortcut && f.ShortcutDetails != nil {
		kind = ClassifyKind(f.ShortcutDetails.TargetMimeType)
	}
	parentID := ""
	if len(f.Parents) > 0 {
		parentID = f.Parents[0]
	}
	return datasource.RemoteItem{
		ID:       f.ID,
		Kind:     kind,
		Title:    strings.TrimSpace(f.Name),
		URL:      CleanURL(f.WebViewLink, f.ID, kind),
		ParentID: parentID,
		EditedAt: f.editedAt(),
	}
}

func filesToRemoteItems(files []driveFile) []datasource.RemoteItem {
	out := make([]datasource.RemoteItem, 0, len(files))
	for _, f := range files {
		if f.Trashed || f.ID == "" {
			continue
		}
		out = append(out, fileToRemoteItem(f))
	}
	return out
}
