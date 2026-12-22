// Package notion is the Notion provider for external data sources. It hides
// two drivers behind the datasource capability interfaces:
//
//   - mcp-oauth (primary): Notion's hosted MCP server, browser sign-in with
//     OAuth 2.1 + PKCE + dynamic client registration, workspace-wide access,
//     semantic search, Markdown pages.
//   - rest-token (fallback): api.notion.com with an Internal Integration
//     Token, for workspaces that disable MCP. Title-only search, only pages
//     shared with the integration, no remote revocation.
//
// The differences are reported per connection in AuthInfo.Features instead of
// being papered over. Exactly one driver is active: connecting with one method
// removes the other's credentials, and any change of the stored credential
// (method, token, or OAuth client) revalidates workspace identity and
// capabilities before the next request.
package notion

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"iris/internal/datasource"
	"iris/internal/i18n"
	"iris/internal/mcpclient"
)

// Provider identity and default endpoints.
const (
	ProviderID         = "notion"
	DefaultMCPEndpoint = "https://mcp.notion.com/mcp"
	DefaultRESTBaseURL = "https://api.notion.com"
)

var (
	mcpCredentialKey  = datasource.ProviderCredentialKey(ProviderID, datasource.MethodMCPOAuth)
	restCredentialKey = datasource.ProviderCredentialKey(ProviderID, datasource.MethodRESTToken)
)

// identity is the workspace / account behind a credential (best effort).
type identity struct {
	Workspace string
	Account   string
}

// driver is one way of talking to Notion.
type driver interface {
	nodeReader
	method() string
	validate(ctx context.Context) (identity, error)
	search(ctx context.Context, query string, limit int) ([]datasource.RemoteItem, error)
	fetchPage(ctx context.Context, id string) (datasource.RemotePage, error)
	close()
}

// Options configures a Provider. Zero values select production defaults.
type Options struct {
	MCPEndpoint string
	RESTBaseURL string
	HTTPClient  *http.Client
	// OpenStore opens the credential store. The default is the platform
	// Keychain with no plaintext fallback (datasource.ErrNoSecureStore elsewhere).
	OpenStore func() (datasource.CredentialStore, error)
	// LockDir overrides the OAuth grant lock directory (tests).
	LockDir string
	// Limiter tunes the per-connection rate limiter.
	Limiter datasource.LimiterOptions
	// Login runs the browser sign-in; default mcpclient.Login (tests replace it).
	Login func(ctx context.Context, cfg *mcpclient.OAuthConfig) (*mcpclient.Grant, error)
}

// Provider is the Notion data source.
type Provider struct {
	opts Options

	storeMu sync.Mutex
	store   datasource.CredentialStore

	// connectMu serializes Connect and Disconnect; openMu serializes opening
	// a session for the stored credential.
	connectMu sync.Mutex
	openMu    sync.Mutex

	mu   sync.Mutex
	sess *session
}

// session is a validated connection for one stored credential.
type session struct {
	method      string
	fingerprint string
	drv         driver
	info        datasource.AuthInfo
}

var (
	_ datasource.Provider   = (*Provider)(nil)
	_ datasource.Searcher   = (*Provider)(nil)
	_ datasource.TreeReader = (*Provider)(nil)
)

// New returns a Notion provider.
func New(opts Options) *Provider {
	if opts.MCPEndpoint == "" {
		opts.MCPEndpoint = DefaultMCPEndpoint
	}
	if opts.RESTBaseURL == "" {
		opts.RESTBaseURL = DefaultRESTBaseURL
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: 40 * time.Second}
	}
	if opts.OpenStore == nil {
		opts.OpenStore = func() (datasource.CredentialStore, error) {
			return datasource.OpenCredentialStore(datasource.StoreOptions{Backend: datasource.BackendAuto})
		}
	}
	if opts.Login == nil {
		opts.Login = mcpclient.Login
	}
	return &Provider{opts: opts}
}

func (p *Provider) ID() string          { return ProviderID }
func (p *Provider) DisplayName() string { return "Notion" }

// Capabilities: search and subtree reading (M1). Writing pages and uploading
// assets arrive with publishing (M3).
func (p *Provider) Capabilities() datasource.Capabilities {
	return datasource.Capabilities{Search: true, ReadTree: true}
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

func (p *Provider) grantStore(store datasource.CredentialStore) datasource.GrantStore {
	return datasource.GrantStore{Store: store, Key: mcpCredentialKey, LockDir: p.opts.LockDir}
}

func (p *Provider) tokenManager(ts mcpclient.TokenStore) (*mcpclient.TokenManager, error) {
	return mcpclient.NewTokenManager(ts, mcpclient.TokenManagerOptions{Resource: p.opts.MCPEndpoint, HTTPClient: p.opts.HTTPClient})
}

func fingerprint(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(sum[:16])
}

func grantFingerprint(g *mcpclient.Grant) string {
	return fingerprint(datasource.MethodMCPOAuth, g.Issuer, g.Resource, g.ClientID)
}

type restSecret struct {
	Token string `json:"token"`
}

// storedCredential is what the credential store currently holds.
type storedCredential struct {
	method      string
	fingerprint string
	token       string
}

// stored reads the active credential without any network access. When both
// methods are present (an interrupted switch), the current session's method
// wins, else MCP.
func (p *Provider) stored(ctx context.Context, store datasource.CredentialStore) (*storedCredential, error) {
	var mcp, rest *storedCredential
	g, err := p.grantStore(store).Load(ctx)
	switch {
	case errors.Is(err, mcpclient.ErrNoGrant):
	case err != nil:
		return nil, err
	case g.BoundTo(p.opts.MCPEndpoint):
		mcp = &storedCredential{method: datasource.MethodMCPOAuth, fingerprint: grantFingerprint(g)}
	}
	data, err := store.Get(restCredentialKey)
	switch {
	case errors.Is(err, datasource.ErrCredentialNotFound):
	case err != nil:
		return nil, err
	default:
		var sec restSecret
		if json.Unmarshal(data, &sec) == nil && sec.Token != "" {
			rest = &storedCredential{method: datasource.MethodRESTToken, fingerprint: fingerprint(datasource.MethodRESTToken, sec.Token), token: sec.Token}
		}
	}
	switch {
	case mcp != nil && rest != nil:
		p.mu.Lock()
		preferREST := p.sess != nil && p.sess.method == datasource.MethodRESTToken
		p.mu.Unlock()
		if preferREST {
			return rest, nil
		}
		return mcp, nil
	case mcp != nil:
		return mcp, nil
	case rest != nil:
		return rest, nil
	}
	return nil, nil
}

// session returns the validated session for the stored credential, opening
// (and revalidating) one when the credential changed since the last check.
func (p *Provider) session(ctx context.Context) (*session, error) {
	store, err := p.credStore()
	if err != nil {
		return nil, err
	}
	p.openMu.Lock()
	defer p.openMu.Unlock()
	st, err := p.stored(ctx, store)
	if err != nil {
		return nil, err
	}
	if st == nil {
		p.install(nil)
		return nil, ErrNotConnected
	}
	p.mu.Lock()
	cur := p.sess
	p.mu.Unlock()
	if cur != nil && cur.method == st.method && cur.fingerprint == st.fingerprint {
		return cur, nil
	}
	s, err := p.open(ctx, store, st)
	if err != nil {
		return nil, err
	}
	p.install(s)
	return s, nil
}

// open builds a driver for st and validates it (identity + capabilities).
func (p *Provider) open(ctx context.Context, store datasource.CredentialStore, st *storedCredential) (*session, error) {
	limiter := datasource.NewLimiter(p.opts.Limiter)
	var drv driver
	switch st.method {
	case datasource.MethodMCPOAuth:
		tm, err := p.tokenManager(p.grantStore(store))
		if err != nil {
			return nil, err
		}
		d, err := newMCPDriver(p.opts.MCPEndpoint, p.opts.HTTPClient, tm, limiter)
		if err != nil {
			return nil, err
		}
		drv = d
	default:
		drv = newRESTDriver(p.opts.RESTBaseURL, st.token, p.opts.HTTPClient, limiter)
	}
	id, err := drv.validate(ctx)
	if err != nil {
		drv.close()
		return nil, err
	}
	return &session{method: st.method, fingerprint: st.fingerprint, drv: drv, info: p.authInfo(st.method, id, store)}, nil
}

func (p *Provider) authInfo(method string, id identity, store datasource.CredentialStore) datasource.AuthInfo {
	known := id.Workspace != "" || id.Account != ""
	features := restFeatures(known)
	if method == datasource.MethodMCPOAuth {
		features = mcpFeatures(known)
	}
	return datasource.AuthInfo{
		Provider:      ProviderID,
		State:         datasource.AuthConnected,
		Method:        method,
		WorkspaceName: id.Workspace,
		AccountLabel:  id.Account,
		Backend:       store.Backend(),
		Features:      features,
	}
}

// install makes s the current session and closes the one it replaces.
func (p *Provider) install(s *session) {
	p.mu.Lock()
	old := p.sess
	p.sess = s
	p.mu.Unlock()
	if old != nil && old != s {
		old.drv.close()
	}
}

// forget drops s if it is still current (after an auth failure), so the next
// call re-reads the store and revalidates.
func (p *Provider) forget(s *session, err error) {
	if !errors.Is(err, ErrReauthRequired) && !errors.Is(err, mcpclient.ErrReauthRequired) &&
		!errors.Is(err, mcpclient.ErrRevoked) && !errors.Is(err, mcpclient.ErrUnauthorized) {
		return
	}
	p.mu.Lock()
	if p.sess == s {
		p.sess = nil
	}
	p.mu.Unlock()
	s.drv.close()
}

// AuthStatus reports the connection. A stored credential is revalidated
// against Notion whenever it differs from the last validated one; if Notion
// cannot be reached the state stays connected with an explanatory Detail.
func (p *Provider) AuthStatus(ctx context.Context) (datasource.AuthInfo, error) {
	base := datasource.AuthInfo{Provider: ProviderID, State: datasource.AuthDisconnected}
	store, err := p.credStore()
	if err != nil {
		base.State, base.Detail = datasource.AuthError, friendly(err).Error()
		return base, nil
	}
	st, err := p.stored(ctx, store)
	if err != nil {
		base.State, base.Detail = datasource.AuthError, friendly(err).Error()
		return base, nil
	}
	if st == nil {
		p.install(nil)
		return base, nil
	}
	s, err := p.session(ctx)
	switch {
	case err == nil:
		return s.info, nil
	case errors.Is(err, ErrNotConnected):
		return base, nil
	case errors.Is(err, context.Canceled):
		return base, friendly(err)
	}
	info := p.authInfo(st.method, identity{}, store)
	info.Detail = friendly(err).Error()
	switch {
	case errors.Is(err, ErrReauthRequired), errors.Is(err, mcpclient.ErrReauthRequired), errors.Is(err, mcpclient.ErrUnauthorized), errors.Is(err, mcpclient.ErrRevoked):
		info.State = datasource.AuthReauth
	case errors.Is(err, ErrMissingTools), errors.Is(err, datasource.ErrKeychainLocked), errors.Is(err, datasource.ErrKeychainDenied), errors.Is(err, datasource.ErrKeychainCancelled):
		info.State = datasource.AuthError
	default:
		// Offline or Notion unavailable: the credential is still there.
		info.Detail = fmt.Sprintf(i18n.T("暂时无法验证 Notion 连接：%s"), info.Detail)
	}
	return info, nil
}

// Connect signs in with opts.Method. Nothing is stored unless the new
// credential validates; on success the other method's credentials are removed.
func (p *Provider) Connect(ctx context.Context, opts datasource.ConnectOptions) (datasource.AuthInfo, error) {
	p.connectMu.Lock()
	defer p.connectMu.Unlock()
	store, err := p.credStore()
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	switch opts.Method {
	case datasource.MethodRESTToken:
		return p.connectREST(ctx, store, opts.Token)
	case datasource.MethodMCPOAuth, "":
		return p.connectMCP(ctx, store, opts.OpenBrowser)
	}
	return datasource.AuthInfo{}, userErr(datasource.ErrUnsupported, fmt.Sprintf(i18n.T("不支持的连接方式：%s"), opts.Method))
}

func (p *Provider) connectREST(ctx context.Context, store datasource.CredentialStore, raw string) (datasource.AuthInfo, error) {
	token, err := validToken(raw)
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	drv := newRESTDriver(p.opts.RESTBaseURL, token, p.opts.HTTPClient, datasource.NewLimiter(p.opts.Limiter))
	id, err := drv.validate(ctx)
	if err != nil {
		if errors.Is(err, ErrReauthRequired) {
			return datasource.AuthInfo{}, userErr(err, i18n.T("Notion 拒绝了该 Token，请检查后重试"))
		}
		return datasource.AuthInfo{}, friendly(err)
	}
	data, err := json.Marshal(restSecret{Token: token})
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	if err := store.Set(restCredentialKey, data); err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	// Switching drivers: the OAuth grant is revoked and removed.
	_, _ = p.clearMCP(ctx, store)
	s := &session{method: datasource.MethodRESTToken, fingerprint: fingerprint(datasource.MethodRESTToken, token), drv: drv, info: p.authInfo(datasource.MethodRESTToken, id, store)}
	p.openMu.Lock()
	p.install(s)
	p.openMu.Unlock()
	return s.info, nil
}

func (p *Provider) connectMCP(ctx context.Context, store datasource.CredentialStore, openBrowser func(context.Context, string) error) (datasource.AuthInfo, error) {
	if openBrowser == nil {
		return datasource.AuthInfo{}, userErr(datasource.ErrUnsupported, i18n.T("无法打开浏览器完成授权"))
	}
	grant, err := p.opts.Login(ctx, &mcpclient.OAuthConfig{
		ServerURL:   p.opts.MCPEndpoint,
		ClientName:  "Iris",
		HTTPClient:  p.opts.HTTPClient,
		OpenBrowser: openBrowser,
	})
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	// Validate on an in-memory copy first: a grant that cannot search or read
	// is revoked instead of stored.
	mem := &mcpclient.MemoryTokenStore{}
	tmp, err := p.tokenManager(mem)
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	if err := tmp.SetGrant(ctx, grant); err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	limiter := datasource.NewLimiter(p.opts.Limiter)
	probe, err := newMCPDriver(p.opts.MCPEndpoint, p.opts.HTTPClient, tmp, limiter)
	if err != nil {
		revokeQuietly(tmp)
		return datasource.AuthInfo{}, friendly(err)
	}
	id, err := probe.validate(ctx)
	probe.close()
	if err != nil {
		revokeQuietly(tmp)
		return datasource.AuthInfo{}, friendly(err)
	}
	latest, err := mem.Load(ctx)
	if err != nil {
		revokeQuietly(tmp)
		return datasource.AuthInfo{}, friendly(err)
	}
	// Reconnecting replaces (and revokes) a previous grant.
	_, _ = p.clearMCP(ctx, store)
	tm, err := p.tokenManager(p.grantStore(store))
	if err == nil {
		err = tm.SetGrant(ctx, latest)
	}
	if err != nil {
		revokeQuietly(tmp)
		return datasource.AuthInfo{}, friendly(err)
	}
	drv, err := newMCPDriver(p.opts.MCPEndpoint, p.opts.HTTPClient, tm, limiter)
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	drv.tools = probe.tools
	// Switching drivers: the integration token is removed.
	_ = store.Delete(restCredentialKey)
	s := &session{method: datasource.MethodMCPOAuth, fingerprint: grantFingerprint(latest), drv: drv, info: p.authInfo(datasource.MethodMCPOAuth, id, store)}
	p.openMu.Lock()
	p.install(s)
	p.openMu.Unlock()
	return s.info, nil
}

func revokeQuietly(tm *mcpclient.TokenManager) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, _ = tm.Revoke(ctx)
}

// clearMCP revokes and deletes a stored OAuth grant. It reports whether the
// grant was revoked remotely (true when nothing was stored).
func (p *Provider) clearMCP(ctx context.Context, store datasource.CredentialStore) (revoked bool, err error) {
	gs := p.grantStore(store)
	if _, err := gs.Load(ctx); errors.Is(err, mcpclient.ErrNoGrant) {
		return true, nil
	}
	tm, err := p.tokenManager(gs)
	if err != nil {
		return false, err
	}
	res, err := tm.Revoke(ctx)
	if errors.Is(err, mcpclient.ErrResourceMismatch) {
		// Our key holds a grant for another server: not ours to revoke, but
		// it must not linger under the Notion key either.
		return false, store.Delete(mcpCredentialKey)
	}
	if err != nil {
		return false, err
	}
	if !res.LocalCleared {
		return false, store.Delete(mcpCredentialKey)
	}
	return res.RemoteRevoked, nil
}

// Disconnect revokes the OAuth grant remotely where possible and removes all
// stored Notion credentials. Integration tokens cannot be revoked by API; the
// result says so.
func (p *Provider) Disconnect(ctx context.Context) (datasource.DisconnectResult, error) {
	p.connectMu.Lock()
	defer p.connectMu.Unlock()
	store, err := p.credStore()
	if err != nil {
		return datasource.DisconnectResult{}, friendly(err)
	}
	p.openMu.Lock()
	p.install(nil)
	p.openMu.Unlock()

	_, restErr := store.Get(restCredentialKey)
	hadREST := restErr == nil
	revoked, mcpErr := p.clearMCP(ctx, store)
	delErr := store.Delete(restCredentialKey)

	res := datasource.DisconnectResult{LocalCleared: mcpErr == nil && delErr == nil, RemoteRevoked: revoked}
	switch {
	case !revoked:
		res.RemoteDetail = i18n.T("Notion 未确认撤销授权，令牌将在过期后失效")
	case hadREST:
		res.RemoteRevoked = false
		res.RemoteDetail = i18n.T("Internal Integration Token 无法远程撤销。如需彻底停用，请在 Notion 集成设置中重新生成或删除该 Token。")
	}
	if !res.LocalCleared {
		return res, friendly(errors.Join(mcpErr, delErr))
	}
	return res, nil
}

// Search finds pages and databases.
func (p *Provider) Search(ctx context.Context, req datasource.SearchRequest) ([]datasource.RemoteItem, error) {
	s, err := p.session(ctx)
	if err != nil {
		return nil, friendly(err)
	}
	items, err := s.drv.search(ctx, req.Query, req.Limit)
	if err != nil {
		p.forget(s, err)
		return nil, friendly(err)
	}
	return items, nil
}

// InspectTree explores the subtree under rootID (an id or a Notion link).
func (p *Provider) InspectTree(ctx context.Context, rootID string, opts datasource.TreeOptions) (datasource.RemoteTree, error) {
	id, ok := NormalizeID(rootID)
	if !ok {
		return datasource.RemoteTree{}, userErr(ErrInaccessible, i18n.T("无效的 Notion 页面 ID 或链接"))
	}
	s, err := p.session(ctx)
	if err != nil {
		return datasource.RemoteTree{}, friendly(err)
	}
	tree, err := explore(ctx, s.drv, id, opts, s.method)
	if err != nil {
		p.forget(s, err)
		return datasource.RemoteTree{}, friendly(err)
	}
	return tree, nil
}

// FetchPage returns a page as Markdown (mcp-oauth only for now).
func (p *Provider) FetchPage(ctx context.Context, remoteID string) (datasource.RemotePage, error) {
	id, ok := NormalizeID(remoteID)
	if !ok {
		return datasource.RemotePage{}, userErr(ErrInaccessible, i18n.T("无效的 Notion 页面 ID 或链接"))
	}
	s, err := p.session(ctx)
	if err != nil {
		return datasource.RemotePage{}, friendly(err)
	}
	page, err := s.drv.fetchPage(ctx, id)
	if err != nil {
		p.forget(s, err)
		return datasource.RemotePage{}, friendly(err)
	}
	return page, nil
}
