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
// being papered over.
//
// # One active connection, across processes
//
// A non-secret "active" record in the credential store names the active
// method ("mcp-oauth", "rest-token" or "none"). Connect, Disconnect and the
// cleanup of leftovers run under an interprocess file lock, and a switch is
// committed in this order: write the new credential, flip the active record
// (the switch point), then revoke and delete the old credential. A crash or a
// failed delete therefore never leaves two usable connections: whatever the
// record does not name is stale, ignored, and deleted on the next operation;
// failures are reported as AuthInfo.Warnings instead of being dropped.
//
// Any change of the stored credential (method, token, or OAuth authorization
// generation) revalidates workspace identity and capabilities before the next
// request; an OAuth refresh rotation (same generation) does not.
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

// methodNone is the active record after an explicit disconnect.
const methodNone = "none"

var (
	mcpCredentialKey  = datasource.ProviderCredentialKey(ProviderID, datasource.MethodMCPOAuth)
	restCredentialKey = datasource.ProviderCredentialKey(ProviderID, datasource.MethodRESTToken)
	// activeKey holds the active-method record (not a secret).
	activeKey = datasource.ProviderCredentialKey(ProviderID, "active")
	// connectionLockKey names the interprocess lock around switching.
	connectionLockKey = datasource.ProviderCredentialKey(ProviderID, "connection")
)

// identity is the workspace / account behind a credential (best effort).
type identity struct {
	Workspace string
	Account   string
}

// driver is one way of talking to Notion.
type driver interface {
	nodeReader
	browser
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
	// LockDir overrides the lock directory (tests).
	LockDir string
	// Limiter tunes the per-connection rate limiter.
	Limiter datasource.LimiterOptions
	// Login runs the browser sign-in; default mcpclient.Login (tests replace it).
	Login func(ctx context.Context, cfg *mcpclient.OAuthConfig) (*mcpclient.Grant, error)

	// beforeCommit runs under the connection lock just before a connect
	// commits (tests use it to cancel at the last moment).
	beforeCommit func(ctx context.Context)
}

// Provider is the Notion data source.
type Provider struct {
	opts Options

	storeMu sync.Mutex
	store   datasource.CredentialStore

	// Lock order: connectMu → openMu → connection file lock → grant lock.
	connectMu sync.Mutex
	openMu    sync.Mutex

	mu       sync.Mutex
	sess     *session
	warnings []datasource.Warning // from the latest cleanup attempt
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

// Capabilities: search, subtree reading and lazy browsing. Writing pages and
// uploading assets arrive with publishing.
func (p *Provider) Capabilities() datasource.Capabilities {
	return datasource.Capabilities{Search: true, ReadTree: true, BrowseTree: true}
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

// sessionTokenManager is pinned to one authorization: if another process
// replaces the grant mid-operation, requests fail with ErrGrantReplaced
// instead of silently continuing under the new account.
func (p *Provider) sessionTokenManager(store datasource.CredentialStore, grantID string) (*mcpclient.TokenManager, error) {
	return mcpclient.NewTokenManager(p.grantStore(store), mcpclient.TokenManagerOptions{
		Resource: p.opts.MCPEndpoint, HTTPClient: p.opts.HTTPClient, PinGrantID: true, GrantID: grantID,
	})
}

// lockConnection takes the interprocess lock that serializes switching.
func (p *Provider) lockConnection(ctx context.Context) (func(), error) {
	unlock, err := datasource.CredentialLocker(p.opts.LockDir, connectionLockKey).Lock(ctx)
	if err != nil {
		return nil, fmt.Errorf("notion: acquire connection lock: %w", err)
	}
	return unlock, nil
}

func fingerprint(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(sum[:16])
}

// grantFingerprint identifies one authorization: a new sign-in (new GrantID)
// changes it, a refresh rotation does not.
func grantFingerprint(g *mcpclient.Grant) string {
	return fingerprint(datasource.MethodMCPOAuth, g.Issuer, g.Resource, g.ClientID, g.GrantID)
}

type restSecret struct {
	Token string `json:"token"`
}

type activeRecord struct {
	Method string `json:"method"`
}

func setActive(store datasource.CredentialStore, method string) error {
	data, err := json.Marshal(activeRecord{Method: method})
	if err != nil {
		return err
	}
	return store.Set(activeKey, data)
}

// storedCredential is a credential found in the store.
type storedCredential struct {
	method      string
	fingerprint string
	token       string
	canRevoke   bool
	grantID     string // OAuth authorization generation the session pins
}

// snapshot is what the store holds right now.
type snapshot struct {
	active string // "" when no record exists (before M1 or never connected)
	mcp    *storedCredential
	rest   *storedCredential
}

func (p *Provider) readSnapshot(ctx context.Context, store datasource.CredentialStore) (snapshot, error) {
	var s snapshot
	data, err := store.Get(activeKey)
	switch {
	case errors.Is(err, datasource.ErrCredentialNotFound):
	case err != nil:
		return s, err
	default:
		var rec activeRecord
		if json.Unmarshal(data, &rec) == nil {
			s.active = rec.Method
		}
	}
	g, err := p.grantStore(store).Load(ctx)
	switch {
	case errors.Is(err, mcpclient.ErrNoGrant):
	case err != nil:
		return s, err
	case g.BoundTo(p.opts.MCPEndpoint):
		s.mcp = &storedCredential{method: datasource.MethodMCPOAuth, fingerprint: grantFingerprint(g), canRevoke: g.RevocationEndpoint != "", grantID: g.GrantID}
	}
	data, err = store.Get(restCredentialKey)
	switch {
	case errors.Is(err, datasource.ErrCredentialNotFound):
	case err != nil:
		return s, err
	default:
		var sec restSecret
		if json.Unmarshal(data, &sec) == nil && sec.Token != "" {
			s.rest = &storedCredential{method: datasource.MethodRESTToken, fingerprint: fingerprint(datasource.MethodRESTToken, sec.Token), token: sec.Token}
		}
	}
	return s, nil
}

// resolve returns the active credential and the methods whose stored
// credentials are stale (not named by the active record).
func (s snapshot) resolve() (*storedCredential, []string) {
	var stale []string
	switch s.active {
	case datasource.MethodMCPOAuth:
		if s.rest != nil {
			stale = append(stale, datasource.MethodRESTToken)
		}
		return s.mcp, stale
	case datasource.MethodRESTToken:
		if s.mcp != nil {
			stale = append(stale, datasource.MethodMCPOAuth)
		}
		return s.rest, stale
	case methodNone:
		if s.mcp != nil {
			stale = append(stale, datasource.MethodMCPOAuth)
		}
		if s.rest != nil {
			stale = append(stale, datasource.MethodRESTToken)
		}
		return nil, stale
	}
	// No record (credentials stored before M1): the OAuth grant wins.
	if s.mcp != nil {
		if s.rest != nil {
			stale = append(stale, datasource.MethodRESTToken)
		}
		return s.mcp, stale
	}
	return s.rest, nil
}

func warnRemoteRevoke() datasource.Warning {
	return datasource.Warning{Code: datasource.WarnRemoteRevokeFailed, Message: i18n.T("Notion 未确认撤销旧的授权，它将在过期后失效")}
}

func warnCleanupPending() datasource.Warning {
	return datasource.Warning{Code: datasource.WarnCleanupPending, Message: i18n.T("未能删除不再使用的 Notion 凭证，Iris 会在下次操作时重试")}
}

// mcpRemoval is the outcome of revoking and deleting the stored OAuth grant.
type mcpRemoval struct {
	hadGrant      bool
	remoteRevoked bool  // the authorization server confirmed (or nothing was stored)
	remoteFailed  bool  // a revocation was needed but did not complete
	localErr      error // the grant could not be deleted locally
}

// removeMCP revokes and deletes the stored OAuth grant. Caller holds the
// connection lock.
func (p *Provider) removeMCP(ctx context.Context, store datasource.CredentialStore) mcpRemoval {
	gs := p.grantStore(store)
	if _, err := gs.Load(ctx); errors.Is(err, mcpclient.ErrNoGrant) {
		return mcpRemoval{remoteRevoked: true}
	}
	r := mcpRemoval{hadGrant: true}
	tm, err := p.tokenManager(gs)
	if err != nil {
		r.localErr = err
		return r
	}
	res, err := tm.Revoke(ctx)
	if errors.Is(err, mcpclient.ErrResourceMismatch) {
		// Our key holds a grant for another server: not ours to revoke, but
		// it must not linger under the Notion key.
		r.remoteRevoked = true
		r.localErr = store.Delete(mcpCredentialKey)
		return r
	}
	r.remoteRevoked = res.RemoteRevoked
	r.remoteFailed = (res.RemoteAttempted && !res.RemoteRevoked) || res.LoadErr != nil
	switch {
	case err != nil:
		r.localErr = err
	case !res.LocalCleared:
		r.localErr = store.Delete(mcpCredentialKey)
	}
	return r
}

// cleanup removes stale credentials. Caller holds the connection lock.
func (p *Provider) cleanup(ctx context.Context, store datasource.CredentialStore, stale []string) []datasource.Warning {
	var warns []datasource.Warning
	for _, method := range stale {
		switch method {
		case datasource.MethodMCPOAuth:
			r := p.removeMCP(ctx, store)
			if r.remoteFailed {
				warns = append(warns, warnRemoteRevoke())
			}
			if r.localErr != nil {
				warns = append(warns, warnCleanupPending())
			}
		case datasource.MethodRESTToken:
			if err := store.Delete(restCredentialKey); err != nil {
				warns = append(warns, warnCleanupPending())
			}
		}
	}
	return warns
}

func (p *Provider) setWarnings(w []datasource.Warning) {
	p.mu.Lock()
	p.warnings = w
	p.mu.Unlock()
}

func (p *Provider) currentWarnings() []datasource.Warning {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]datasource.Warning(nil), p.warnings...)
}

// resolveActive reads the store under the connection lock, cleans up stale
// credentials, and returns the active one (nil when disconnected).
func (p *Provider) resolveActive(ctx context.Context, store datasource.CredentialStore) (*storedCredential, error) {
	unlock, err := p.lockConnection(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	snap, err := p.readSnapshot(ctx, store)
	if err != nil {
		return nil, err
	}
	active, stale := snap.resolve()
	var warns []datasource.Warning
	if len(stale) > 0 {
		warns = p.cleanup(ctx, store, stale)
	}
	p.setWarnings(warns)
	return active, nil
}

// session returns the validated session for the active credential, opening
// (and revalidating) one when the credential changed since the last check.
// It also returns the active credential (nil when disconnected).
func (p *Provider) session(ctx context.Context) (*session, *storedCredential, error) {
	store, err := p.credStore()
	if err != nil {
		return nil, nil, err
	}
	p.openMu.Lock()
	defer p.openMu.Unlock()
	st, err := p.resolveActive(ctx, store)
	if err != nil {
		return nil, nil, err
	}
	if st == nil {
		p.install(nil)
		return nil, nil, ErrNotConnected
	}
	p.mu.Lock()
	cur := p.sess
	p.mu.Unlock()
	if cur != nil && cur.method == st.method && cur.fingerprint == st.fingerprint {
		return cur, st, nil
	}
	s, err := p.open(ctx, store, st)
	if err != nil {
		return nil, st, err
	}
	p.install(s)
	return s, st, nil
}

// open builds a driver for st and validates it (identity + capabilities).
func (p *Provider) open(ctx context.Context, store datasource.CredentialStore, st *storedCredential) (*session, error) {
	limiter := datasource.NewLimiter(p.opts.Limiter)
	var drv driver
	switch st.method {
	case datasource.MethodMCPOAuth:
		tm, err := p.sessionTokenManager(store, st.grantID)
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
	return &session{method: st.method, fingerprint: st.fingerprint, drv: drv, info: p.authInfo(st.method, id, store, st.canRevoke)}, nil
}

func (p *Provider) authInfo(method string, id identity, store datasource.CredentialStore, canRevoke bool) datasource.AuthInfo {
	known := id.Workspace != "" || id.Account != ""
	features := restFeatures(known)
	if method == datasource.MethodMCPOAuth {
		features = mcpFeatures(known, canRevoke)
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
// Caller holds openMu.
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
		!errors.Is(err, mcpclient.ErrRevoked) && !errors.Is(err, mcpclient.ErrUnauthorized) &&
		!errors.Is(err, mcpclient.ErrGrantReplaced) {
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
	base.Backend = store.Backend()
	s, st, err := p.session(ctx)
	warns := p.currentWarnings()
	switch {
	case err == nil:
		info := s.info
		info.Warnings = warns
		return info, nil
	case errors.Is(err, ErrNotConnected):
		base.Warnings = warns
		return base, nil
	case errors.Is(err, context.Canceled):
		return base, friendly(err)
	case st == nil:
		// The store itself could not be read (e.g. a locked Keychain).
		base.State, base.Detail = datasource.AuthError, friendly(err).Error()
		return base, nil
	}
	info := p.authInfo(st.method, identity{}, store, st.canRevoke)
	info.Warnings = warns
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

// commit makes method the active connection, under the connection lock:
// write the new credential, flip the active record (only if it changes),
// run afterCommit, then remove the other method's credentials. write must
// leave the store unchanged when it fails and return an undo that restores
// the previous credential of the same method; undo runs if the record
// cannot be written. Nothing is written once ctx is done.
//
// For OAuth the grant lock (the one TokenManager holds around refresh and
// revocation) is held from the snapshot through the write, the active record
// and any rollback, so a concurrent refresh can neither rotate the grant
// being replaced in between nor be overwritten by a stale restore. It is
// released before afterCommit (remote revocation) and cleanup. Lock order
// everywhere: connection lock → grant lock; nothing under the grant lock goes
// through a TokenManager of the stored grant.
func (p *Provider) commit(ctx context.Context, store datasource.CredentialStore, method string,
	write func() (undo func(), err error), afterCommit func() []datasource.Warning) ([]datasource.Warning, error) {
	unlock, err := p.lockConnection(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	if p.opts.beforeCommit != nil {
		p.opts.beforeCommit(ctx)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	releaseGrant := func() {}
	if method == datasource.MethodMCPOAuth {
		unlockGrant, err := p.grantStore(store).Locker().Lock(ctx)
		if err != nil {
			return nil, fmt.Errorf("notion: acquire grant lock: %w", err)
		}
		var once sync.Once
		releaseGrant = func() { once.Do(unlockGrant) }
		defer releaseGrant()
	}
	snap, err := p.readSnapshot(ctx, store)
	if err != nil {
		return nil, err
	}
	undo, err := write()
	if err != nil {
		return nil, err
	}
	if snap.active != method {
		if err := setActive(store, method); err != nil {
			undo()
			return nil, err
		}
	}
	releaseGrant()
	var warns []datasource.Warning
	if afterCommit != nil {
		warns = afterCommit()
	}
	other := datasource.MethodMCPOAuth
	if method == datasource.MethodMCPOAuth {
		other = datasource.MethodRESTToken
	}
	return append(warns, p.cleanup(ctx, store, []string{other})...), nil
}

// Connect signs in with opts.Method. Nothing is stored unless the new
// credential validates and ctx is still live at commit time.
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

func (p *Provider) finishConnect(s *session, warns []datasource.Warning) datasource.AuthInfo {
	p.openMu.Lock()
	p.install(s)
	p.openMu.Unlock()
	p.setWarnings(nil)
	info := s.info
	info.Warnings = warns
	return info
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
	warns, err := p.commit(ctx, store, datasource.MethodRESTToken,
		func() (func(), error) {
			// Keep the token being replaced: a failed switch restores it.
			prev, err := store.Get(restCredentialKey)
			switch {
			case errors.Is(err, datasource.ErrCredentialNotFound):
				prev = nil
			case err != nil:
				return nil, err
			}
			if err := store.Set(restCredentialKey, data); err != nil {
				return nil, err
			}
			return func() {
				if prev != nil {
					_ = store.Set(restCredentialKey, prev)
				} else {
					_ = store.Delete(restCredentialKey)
				}
			}, nil
		}, nil)
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	s := &session{method: datasource.MethodRESTToken, fingerprint: fingerprint(datasource.MethodRESTToken, token), drv: drv, info: p.authInfo(datasource.MethodRESTToken, id, store, false)}
	return p.finishConnect(s, warns), nil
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
		revokeGrantQuietly(p, grant)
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
	tm, err := p.sessionTokenManager(store, latest.GrantID)
	if err != nil {
		revokeQuietly(tmp)
		return datasource.AuthInfo{}, friendly(err)
	}
	gs := p.grantStore(store)
	var prev *mcpclient.Grant
	warns, err := p.commit(ctx, store, datasource.MethodMCPOAuth,
		func() (func(), error) {
			// The grant being replaced stays untouched until the new one is
			// committed: it is restored if the switch fails, and revoked only
			// afterwards.
			old, err := gs.Load(ctx)
			switch {
			case errors.Is(err, mcpclient.ErrNoGrant):
			case err != nil:
				return nil, err
			default:
				prev = old
			}
			// Saved directly: commit holds the grant lock, which SetGrant
			// would take again. latest was validated by tmp.SetGrant.
			if err := gs.Save(ctx, latest); err != nil {
				return nil, err
			}
			return func() {
				rctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				if prev != nil {
					_ = gs.Save(rctx, prev)
				} else {
					_ = store.Delete(mcpCredentialKey)
				}
			}, nil
		},
		func() []datasource.Warning {
			if prev == nil || prev.GrantID == latest.GrantID {
				return nil
			}
			if !p.revokeOld(prev) {
				return []datasource.Warning{warnRemoteRevoke()}
			}
			return nil
		})
	if err != nil {
		// Cancelled or failed before the switch: the fresh grant is revoked.
		revokeQuietly(tmp)
		return datasource.AuthInfo{}, friendly(err)
	}
	drv, err := newMCPDriver(p.opts.MCPEndpoint, p.opts.HTTPClient, tm, limiter)
	if err != nil {
		return datasource.AuthInfo{}, friendly(err)
	}
	drv.tools = probe.tools
	canRevoke := latest.RevocationEndpoint != ""
	s := &session{method: datasource.MethodMCPOAuth, fingerprint: grantFingerprint(latest), drv: drv, info: p.authInfo(datasource.MethodMCPOAuth, id, store, canRevoke)}
	return p.finishConnect(s, warns), nil
}

// revokeOld revokes a replaced grant that is no longer in the store. It
// reports false when a needed revocation did not complete.
func (p *Provider) revokeOld(g *mcpclient.Grant) bool {
	mem := &mcpclient.MemoryTokenStore{}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := mem.Save(ctx, g); err != nil {
		return false
	}
	tm, err := p.tokenManager(mem)
	if err != nil {
		return false
	}
	res, _ := tm.Revoke(ctx)
	return !res.RemoteAttempted || res.RemoteRevoked
}

func revokeQuietly(tm *mcpclient.TokenManager) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, _ = tm.Revoke(ctx)
}

// revokeGrantQuietly revokes a grant that never made it into a manager.
func revokeGrantQuietly(p *Provider, g *mcpclient.Grant) {
	mem := &mcpclient.MemoryTokenStore{}
	if err := mem.Save(context.Background(), g); err != nil {
		return
	}
	if tm, err := p.tokenManager(mem); err == nil {
		revokeQuietly(tm)
	}
}

// Disconnect makes "none" the active record (so no credential is usable from
// then on, in any process), then revokes the OAuth grant remotely where
// possible and deletes every stored Notion credential. Integration tokens
// cannot be revoked by API; the result says so.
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

	unlock, err := p.lockConnection(ctx)
	if err != nil {
		return datasource.DisconnectResult{}, friendly(err)
	}
	defer unlock()
	if err := setActive(store, methodNone); err != nil {
		return datasource.DisconnectResult{}, friendly(err)
	}
	_, restErr := store.Get(restCredentialKey)
	hadREST := restErr == nil
	mcp := p.removeMCP(ctx, store)
	delErr := store.Delete(restCredentialKey)

	res := datasource.DisconnectResult{LocalCleared: mcp.localErr == nil && delErr == nil, RemoteRevoked: mcp.remoteRevoked && !hadREST}
	switch {
	case mcp.hadGrant && !mcp.remoteRevoked:
		res.RemoteDetail = i18n.T("Notion 未确认撤销授权，令牌将在过期后失效")
	case hadREST:
		res.RemoteDetail = i18n.T("Internal Integration Token 无法远程撤销。如需彻底停用，请在 Notion 集成设置中重新生成或删除该 Token。")
	}
	if !res.LocalCleared {
		// Disconnected all the same (the active record says "none"); the
		// leftovers are deleted on the next operation.
		res.Warnings = append(res.Warnings, warnCleanupPending())
	}
	p.setWarnings(res.Warnings)
	return res, nil
}

// Search finds pages and databases.
func (p *Provider) Search(ctx context.Context, req datasource.SearchRequest) ([]datasource.RemoteItem, error) {
	s, _, err := p.session(ctx)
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
	s, _, err := p.session(ctx)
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

// FetchPage returns a page as clean Markdown with its child references.
func (p *Provider) FetchPage(ctx context.Context, remoteID string) (datasource.RemotePage, error) {
	id, ok := NormalizeID(remoteID)
	if !ok {
		return datasource.RemotePage{}, userErr(ErrInaccessible, i18n.T("无效的 Notion 页面 ID 或链接"))
	}
	s, _, err := p.session(ctx)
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
