package mcpclient

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const grantVersion = 1

// Token lifecycle errors.
var (
	// ErrNoGrant is returned by TokenStore.Load when nothing is stored.
	ErrNoGrant = errors.New("mcpclient: no stored grant")
	// ErrReauthRequired means the grant is unusable (invalid_grant, no refresh
	// token, an uncertain refresh outcome, or cleared by another process); the
	// user must sign in again.
	ErrReauthRequired = errors.New("mcpclient: re-authorization required")
	// ErrRevoked is returned once the TokenManager has been disconnected.
	ErrRevoked = errors.New("mcpclient: connection was disconnected")
	// ErrPersistFailed means a rotated token pair could not be saved. The new
	// pair is kept in memory and saving is retried before any further use; the
	// old refresh token is never replayed.
	ErrPersistFailed = errors.New("mcpclient: could not persist rotated tokens")
	// ErrRevocationUnsupported means the server advertises no revocation_endpoint.
	ErrRevocationUnsupported = errors.New("mcpclient: authorization server has no revocation_endpoint")
	// ErrResourceMismatch means credentials were issued for a different MCP
	// server than the one they would be sent to.
	ErrResourceMismatch = errors.New("mcpclient: credentials belong to a different MCP server")
)

// Grant is everything needed to use and refresh one authorization. It is
// stored as a single secret so the access/refresh pair is always replaced
// atomically. ClientID is the dynamically registered client and is preserved
// across refreshes. Resource binds the grant to exactly one MCP server.
type Grant struct {
	Version            int       `json:"version"`
	Issuer             string    `json:"issuer"`
	Resource           string    `json:"resource"`
	ClientID           string    `json:"client_id"`
	RedirectURI        string    `json:"redirect_uri,omitempty"`
	TokenEndpoint      string    `json:"token_endpoint"`
	RevocationEndpoint string    `json:"revocation_endpoint,omitempty"`
	AccessToken        string    `json:"access_token"`
	RefreshToken       string    `json:"refresh_token,omitempty"`
	TokenType          string    `json:"token_type,omitempty"`
	Scope              string    `json:"scope,omitempty"`
	Expiry             time.Time `json:"expiry,omitzero"`
	ObtainedAt         time.Time `json:"obtained_at,omitzero"`
	// RefreshInFlight is persisted before a refresh request is sent and
	// cleared only once its outcome is known. Finding it set means a refresh
	// crashed or lost its answer: RefreshToken may already be consumed, so it
	// must never be replayed and the user has to sign in again.
	RefreshInFlight bool `json:"refresh_in_flight,omitempty"`
	// RotationID is a random nonce written with the marker; it identifies
	// which refresh the marker belongs to.
	RotationID string `json:"rotation_id,omitempty"`
}

func (g *Grant) clone() *Grant {
	if g == nil {
		return nil
	}
	c := *g
	return &c
}

func (g *Grant) applyTokenResponse(tok *tokenResponse, now time.Time) {
	g.AccessToken = tok.AccessToken
	if tok.RefreshToken != "" {
		g.RefreshToken = tok.RefreshToken // rotated
	}
	g.TokenType = "Bearer"
	if tok.Scope != "" {
		g.Scope = tok.Scope
	}
	if tok.ExpiresIn > 0 {
		g.Expiry = now.Add(time.Duration(tok.ExpiresIn) * time.Second)
	} else {
		g.Expiry = time.Time{}
	}
	g.ObtainedAt = now
	g.RefreshInFlight = false
	g.RotationID = ""
}

// Validate checks that a stored grant is structurally usable and that its
// endpoints are still trustworthy (a tampered store cannot redirect refresh
// tokens to plain-http hosts).
func (g *Grant) Validate() error { return g.validate(false) }

func (g *Grant) validate(allowHTTPLoopback bool) error {
	if g == nil {
		return ErrNoGrant
	}
	if g.ClientID == "" || g.AccessToken == "" {
		return errors.New("mcpclient: stored grant is incomplete")
	}
	if _, err := validateEndpoint(g.TokenEndpoint, allowHTTPLoopback); err != nil {
		return fmt.Errorf("mcpclient: stored token_endpoint: %w", err)
	}
	if g.RevocationEndpoint != "" {
		if _, err := validateEndpoint(g.RevocationEndpoint, allowHTTPLoopback); err != nil {
			return fmt.Errorf("mcpclient: stored revocation_endpoint: %w", err)
		}
	}
	return nil
}

// BoundTo reports whether the grant was issued for the MCP server whose
// canonical resource identifier is resource (exact match after canonicalization).
func (g *Grant) BoundTo(resource string) bool {
	if g == nil || g.Resource == "" {
		return false
	}
	gr, err1 := CanonicalResource(g.Resource)
	want, err2 := CanonicalResource(resource)
	return err1 == nil && err2 == nil && gr == want
}

// TokenStore persists one grant. Save must replace the whole grant atomically.
type TokenStore interface {
	Load(ctx context.Context) (*Grant, error) // ErrNoGrant when absent
	Save(ctx context.Context, g *Grant) error
	Delete(ctx context.Context) error // nil when already absent
}

// MemoryTokenStore keeps a grant in memory (tests and the throwaway PoC mode).
type MemoryTokenStore struct {
	mu   sync.Mutex
	data []byte
}

func (s *MemoryTokenStore) Load(context.Context) (*Grant, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data == nil {
		return nil, ErrNoGrant
	}
	var g Grant
	if err := json.Unmarshal(s.data, &g); err != nil {
		return nil, err
	}
	return &g, nil
}

func (s *MemoryTokenStore) Save(_ context.Context, g *Grant) error {
	data, err := json.Marshal(g)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.data = data
	s.mu.Unlock()
	return nil
}

func (s *MemoryTokenStore) Delete(context.Context) error {
	s.mu.Lock()
	s.data = nil
	s.mu.Unlock()
	return nil
}

// TokenSource supplies bearer tokens to Client.
type TokenSource interface {
	// Resource is the canonical MCP server URI the tokens are bound to.
	// Client refuses to attach tokens to any other endpoint.
	Resource() string
	// Token returns a usable access token, refreshing it when it is about to expire.
	Token(ctx context.Context) (string, error)
	// ForceRefresh is called after the server rejected `rejected` with 401.
	ForceRefresh(ctx context.Context, rejected string) (string, error)
}

// TokenManagerOptions tunes a TokenManager.
type TokenManagerOptions struct {
	// Resource is the MCP server URL the grant must belong to. Required: a
	// stored grant whose Resource differs is never loaded, refreshed or used.
	Resource   string
	HTTPClient *http.Client
	// RefreshSkew refreshes this long before expiry (default 60s).
	RefreshSkew time.Duration
	// RefreshTimeout bounds lock acquisition plus one refresh round trip
	// (default 30s). Refreshes are deliberately not cancelled by the caller's
	// context: once a rotation is in flight its answer must be received and
	// persisted.
	RefreshTimeout time.Duration
	Now            func() time.Time
	// Locker coordinates managers and processes sharing the stored grant.
	// Default: the store's own Locker (LockerProvider), else an in-process
	// lock private to this manager.
	Locker Locker

	allowHTTPLoopback bool
}

// TokenManager hands out access tokens for one grant and owns its refresh and
// revocation. Guarantees:
//
//   - Exact resource binding: a grant issued for another MCP server is
//     rejected on every load and reload and never sent anywhere.
//   - Reload, rotation, persistence and disconnect run under Locker, so
//     managers in other processes never redeem the same refresh token twice
//     or resurrect a disconnected grant.
//   - Before refreshing, the grant is re-read under the lock so a rotation
//     done elsewhere is adopted instead of replaying a stale refresh token.
//   - A RefreshInFlight marker is persisted before the refresh request. Only
//     a definitive outcome clears it: success, a parsed OAuth error, 429, or a
//     request that provably never left (dial/DNS/TLS-verification failure).
//     A lost, truncated or otherwise ambiguous answer — or a marker found
//     after a crash — ends the grant with ErrReauthRequired.
//   - The rotated pair is saved before the new access token is handed out. If
//     saving fails the pair stays in memory, the caller gets
//     ErrPersistFailed, and saving is retried (under the lock, only if the
//     store still holds the marker this refresh wrote) before any further use.
//   - invalid_grant clears the stored grant and ends the manager.
//   - Revoke ends the manager, clears the stored grant under the lock, and a
//     refresh that completes afterwards revokes (never persists) its tokens.
type TokenManager struct {
	store    TokenStore
	hc       *http.Client
	opts     TokenManagerOptions
	resource string
	locker   Locker

	refreshMu sync.Mutex // in-process single flight; held for the whole refresh

	mu          sync.Mutex // guards the fields below
	grant       *Grant
	loaded      bool
	pending     bool   // grant is newer than the store (save failed)
	pendingFrom *Grant // the marker this refresh persisted before its request
	generation  uint64 // bumped whenever the manager is closed
	closed      error  // terminal error once revoked or invalid
	lateRevoke  []error
}

// NewTokenManager returns a manager reading its grant lazily from store.
func NewTokenManager(store TokenStore, opts TokenManagerOptions) (*TokenManager, error) {
	if store == nil {
		return nil, errors.New("mcpclient: TokenManager needs a TokenStore")
	}
	if opts.Resource == "" {
		return nil, errors.New("mcpclient: TokenManagerOptions.Resource is required")
	}
	resource, err := CanonicalResource(opts.Resource)
	if err != nil {
		return nil, err
	}
	if opts.RefreshSkew <= 0 {
		opts.RefreshSkew = 60 * time.Second
	}
	if opts.RefreshTimeout <= 0 {
		opts.RefreshTimeout = 30 * time.Second
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	locker := opts.Locker
	if locker == nil {
		if lp, ok := store.(LockerProvider); ok {
			locker = lp.Locker()
		}
	}
	if locker == nil {
		locker = NewMutexLocker()
	}
	base := opts.HTTPClient
	if base == nil {
		base = &http.Client{Timeout: defaultHTTPTimeout}
	}
	return &TokenManager{store: store, hc: noRedirectClient(base), opts: opts, resource: resource, locker: locker}, nil
}

// Resource implements TokenSource.
func (m *TokenManager) Resource() string { return m.resource }

// checkGrant validates a grant and its exact resource binding.
func (m *TokenManager) checkGrant(g *Grant) error {
	if err := g.validate(m.opts.allowHTTPLoopback); err != nil {
		return err
	}
	if !g.BoundTo(m.resource) {
		return fmt.Errorf("%w: grant is for %q, not %q", ErrResourceMismatch, g.Resource, m.resource)
	}
	return nil
}

// GrantInfo is non-secret status about the current grant.
type GrantInfo struct {
	Issuer     string
	Resource   string
	ClientID   string
	Scope      string
	Expiry     time.Time
	HasRefresh bool
}

// Info reports non-secret details about the current grant without refreshing it.
func (m *TokenManager) Info(ctx context.Context) (GrantInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed != nil {
		return GrantInfo{}, m.closed
	}
	if !m.loaded {
		g, err := m.store.Load(ctx)
		if errors.Is(err, ErrNoGrant) {
			return GrantInfo{}, ErrReauthRequired
		}
		if err != nil {
			return GrantInfo{}, fmt.Errorf("mcpclient: load grant: %w", err)
		}
		if err := m.checkGrant(g); err != nil {
			return GrantInfo{}, err
		}
		if g.RefreshInFlight {
			// Never cache a grant whose refresh outcome is unknown: Token
			// must go through the locked path that ends it.
			return GrantInfo{Issuer: g.Issuer, Resource: g.Resource, ClientID: g.ClientID, Scope: g.Scope, Expiry: g.Expiry, HasRefresh: g.RefreshToken != ""}, nil
		}
		m.grant, m.loaded = g, true
	}
	g := m.grant
	return GrantInfo{Issuer: g.Issuer, Resource: g.Resource, ClientID: g.ClientID, Scope: g.Scope, Expiry: g.Expiry, HasRefresh: g.RefreshToken != ""}, nil
}

// SetGrant validates and persists a freshly obtained grant (e.g. from Login)
// under the lock and makes it current.
func (m *TokenManager) SetGrant(ctx context.Context, g *Grant) error {
	if err := m.checkGrant(g); err != nil {
		return err
	}
	m.refreshMu.Lock()
	defer m.refreshMu.Unlock()
	unlock, err := m.locker.Lock(ctx)
	if err != nil {
		return fmt.Errorf("mcpclient: acquire credential lock: %w", err)
	}
	defer unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed != nil {
		return m.closed
	}
	clean := g.clone()
	clean.RefreshInFlight = false
	if err := m.store.Save(ctx, clean); err != nil {
		return err
	}
	m.grant, m.loaded, m.pending = clean, true, false
	return nil
}

func (m *TokenManager) fresh(g *Grant) bool {
	return g != nil && g.AccessToken != "" && (g.Expiry.IsZero() || m.opts.Now().Add(m.opts.RefreshSkew).Before(g.Expiry))
}

// Token implements TokenSource.
func (m *TokenManager) Token(ctx context.Context) (string, error) {
	m.mu.Lock()
	if m.closed != nil {
		err := m.closed
		m.mu.Unlock()
		return "", err
	}
	if m.loaded && !m.pending && m.fresh(m.grant) {
		tok := m.grant.AccessToken
		m.mu.Unlock()
		return tok, nil
	}
	stale := "" // "" never matches a token: return any fresh grant found
	if m.loaded && m.grant != nil && !m.fresh(m.grant) {
		stale = m.grant.AccessToken
	}
	m.mu.Unlock()
	return m.slow(ctx, stale)
}

// ForceRefresh implements TokenSource.
func (m *TokenManager) ForceRefresh(ctx context.Context, rejected string) (string, error) {
	return m.slow(ctx, rejected)
}

type refreshResult struct {
	token string
	err   error
}

// slow runs sync in the background so a cancelled caller cannot abandon a
// rotation half way; the caller just stops waiting.
func (m *TokenManager) slow(ctx context.Context, stale string) (string, error) {
	ch := make(chan refreshResult, 1)
	go func() {
		tok, err := m.sync(stale)
		ch <- refreshResult{tok, err}
	}()
	select {
	case r := <-ch:
		return r.token, r.err
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

// sync loads/adopts the stored grant under the lock and refreshes it unless a
// fresh token other than stale is available.
func (m *TokenManager) sync(stale string) (string, error) {
	m.refreshMu.Lock()
	defer m.refreshMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), m.opts.RefreshTimeout)
	defer cancel()
	unlock, err := m.locker.Lock(ctx)
	if err != nil {
		return "", fmt.Errorf("mcpclient: acquire credential lock: %w", err)
	}
	defer unlock()

	tok, cur, gen, err := m.prepare(ctx, stale)
	if err != nil || tok != "" {
		return tok, err
	}
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {cur.RefreshToken},
		"client_id":     {cur.ClientID},
		"resource":      {cur.Resource},
	}
	resp, rerr := postTokenForm(ctx, m.hc, cur.TokenEndpoint, form)
	return m.finish(ctx, cur, gen, resp, rerr)
}

// prepare runs under the lock before any network I/O. It returns a token when
// no refresh is needed, or the grant to refresh after persisting its marker.
func (m *TokenManager) prepare(ctx context.Context, stale string) (string, *Grant, uint64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed != nil {
		return "", nil, 0, m.closed
	}
	if m.pending {
		if err := m.flushPendingLocked(ctx); err != nil {
			return "", nil, 0, err
		}
	}
	stored, err := m.store.Load(ctx)
	if errors.Is(err, ErrNoGrant) {
		m.closeLocked(ErrReauthRequired)
		return "", nil, 0, ErrReauthRequired
	}
	if err != nil {
		return "", nil, 0, fmt.Errorf("mcpclient: load grant: %w", err)
	}
	if err := m.checkGrant(stored); err != nil {
		return "", nil, 0, err
	}
	if stored.RefreshInFlight {
		m.abandonLocked(ctx, stored)
		return "", nil, 0, fmt.Errorf("%w: an earlier token refresh never recorded its outcome", ErrReauthRequired)
	}
	if !m.loaded || m.grant == nil || stored.AccessToken != m.grant.AccessToken || stored.RefreshToken != m.grant.RefreshToken {
		m.grant, m.loaded = stored, true // adopt (possibly rotated by another process)
	}
	if m.grant.AccessToken != stale && m.fresh(m.grant) {
		return m.grant.AccessToken, nil, 0, nil
	}
	if m.grant.RefreshToken == "" {
		return "", nil, 0, fmt.Errorf("%w: grant has no refresh token", ErrReauthRequired)
	}
	cur := m.grant.clone()
	nonce, err := randomToken(16)
	if err != nil {
		return "", nil, 0, err
	}
	marked := cur.clone()
	marked.RefreshInFlight = true
	marked.RotationID = nonce
	m.pendingFrom = marked
	if err := m.store.Save(ctx, marked); err != nil {
		// Nothing was sent; the refresh token is still unused.
		return "", nil, 0, fmt.Errorf("mcpclient: record refresh in flight: %w", err)
	}
	return "", cur, m.generation, nil
}

// finish records a refresh outcome, still under the lock.
func (m *TokenManager) finish(ctx context.Context, cur *Grant, gen uint64, resp *tokenResponse, rerr error) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.generation != gen || m.closed != nil {
		// Disconnected while the refresh was in flight: never persist; revoke
		// whatever was just minted.
		if rerr == nil {
			next := cur.clone()
			next.applyTokenResponse(resp, m.opts.Now())
			if err := revokeGrant(ctx, m.hc, next); err != nil {
				m.lateRevoke = append(m.lateRevoke, err)
			}
		}
		if m.closed != nil {
			return "", m.closed
		}
		return "", ErrRevoked
	}
	if rerr != nil {
		switch classifyRefreshError(rerr) {
		case refreshInvalidGrant:
			m.closeLocked(ErrReauthRequired)
			err := fmt.Errorf("%w: %v", ErrReauthRequired, rerr)
			if derr := m.store.Delete(ctx); derr != nil {
				return "", errors.Join(err, fmt.Errorf("clear stored grant: %w", derr))
			}
			return "", err
		case refreshRejected:
			// The server answered definitively without rotating: the refresh
			// token is still valid, so clear the marker.
			err := fmt.Errorf("mcpclient: refresh token: %w", rerr)
			if serr := m.store.Save(ctx, cur); serr != nil {
				return "", errors.Join(err, fmt.Errorf("clear refresh marker: %w", serr))
			}
			return "", err
		default:
			m.abandonLocked(ctx, cur)
			return "", fmt.Errorf("%w: refresh outcome unknown, the refresh token may already be consumed: %v", ErrReauthRequired, rerr)
		}
	}
	next := cur.clone()
	next.applyTokenResponse(resp, m.opts.Now())
	m.grant, m.pending = next, true
	if err := m.store.Save(ctx, next); err != nil {
		return "", fmt.Errorf("%w: %v", ErrPersistFailed, err)
	}
	m.pending = false
	return next.AccessToken, nil
}

// flushPendingLocked saves a rotated pair whose earlier save failed. It only
// overwrites the store if it still holds the marker written for this very
// refresh; otherwise the grant changed or was disconnected elsewhere and the
// pending pair is revoked instead of resurrected. Caller holds the lock and m.mu.
func (m *TokenManager) flushPendingLocked(ctx context.Context) error {
	stored, err := m.store.Load(ctx)
	if err != nil && !errors.Is(err, ErrNoGrant) {
		return fmt.Errorf("%w: %v", ErrPersistFailed, err)
	}
	if err != nil || !sameMarker(stored, m.pendingFrom) {
		pend := m.grant
		m.closeLocked(ErrReauthRequired)
		if rerr := revokeGrant(ctx, m.hc, pend); rerr != nil {
			m.lateRevoke = append(m.lateRevoke, rerr)
		}
		return fmt.Errorf("%w: stored credentials changed while rotated tokens were unsaved", ErrReauthRequired)
	}
	if err := m.store.Save(ctx, m.grant); err != nil {
		return fmt.Errorf("%w: %v", ErrPersistFailed, err)
	}
	m.pending = false
	return nil
}

// sameMarker reports whether stored is exactly the in-flight marker written
// by this refresh: same resource, client, refresh token and rotation nonce.
func sameMarker(stored, marker *Grant) bool {
	return stored != nil && marker != nil && stored.RefreshInFlight && marker.RotationID != "" &&
		stored.RotationID == marker.RotationID && stored.RefreshToken == marker.RefreshToken &&
		stored.ClientID == marker.ClientID && stored.Resource == marker.Resource && stored.Issuer == marker.Issuer
}

// abandonLocked ends a grant whose refresh token may be consumed: the stored
// grant is deleted and the tokens are revoked best-effort.
func (m *TokenManager) abandonLocked(ctx context.Context, g *Grant) {
	m.closeLocked(ErrReauthRequired)
	_ = m.store.Delete(ctx)
	_ = revokeGrant(ctx, m.hc, g)
}

func (m *TokenManager) closeLocked(err error) {
	m.closed, m.grant, m.pending = err, nil, false
	m.generation++
}

type refreshOutcome int

const (
	refreshUnknown      refreshOutcome = iota // may have rotated server-side
	refreshRejected                           // definitively not rotated
	refreshInvalidGrant                       // refresh token is dead
)

// classifyRefreshError decides whether a failed refresh could have consumed
// the refresh token on the server.
func classifyRefreshError(err error) refreshOutcome {
	var he *HTTPError
	if errors.As(err, &he) && he.StatusCode >= 500 {
		return refreshUnknown // gateways and crashes say nothing about rotation
	}
	var oe *OAuthError
	if errors.As(err, &oe) && oe.StatusCode >= 400 && oe.StatusCode < 500 {
		if oe.Code == "invalid_grant" {
			return refreshInvalidGrant
		}
		return refreshRejected
	}
	if errors.As(err, &he) && he.StatusCode == http.StatusTooManyRequests {
		return refreshRejected
	}
	if requestNeverSent(err) {
		return refreshRejected
	}
	return refreshUnknown
}

// requestNeverSent reports failures that happen before any request byte
// reaches the server (connection, DNS, certificate verification).
func requestNeverSent(err error) bool {
	var op *net.OpError
	if errors.As(err, &op) && op.Op == "dial" {
		return true
	}
	var dns *net.DNSError
	var cv *tls.CertificateVerificationError
	var ua x509.UnknownAuthorityError
	var hn x509.HostnameError
	var ci x509.CertificateInvalidError
	return errors.As(err, &dns) || errors.As(err, &cv) || errors.As(err, &ua) || errors.As(err, &hn) || errors.As(err, &ci)
}

// RevokeResult discloses how far a disconnect got.
type RevokeResult struct {
	// LocalCleared is true when the stored grant was deleted.
	LocalCleared bool
	// LoadErr is a failure to read the stored grant (e.g. a locked Keychain).
	// The stored tokens could then not be revoked remotely.
	LoadErr error
	// RemoteAttempted is true when a revocation request was sent.
	RemoteAttempted bool
	// RemoteRevoked is true only when every remote revocation succeeded.
	RemoteRevoked bool
	// RemoteErr explains an incomplete remote revocation (tokens may stay
	// valid on the server until they expire); surface it to the user.
	RemoteErr error
	// ForeignGrantKept is true when the stored grant belonged to a different
	// MCP server and was therefore neither deleted nor revoked.
	ForeignGrantKept bool
}

// Revoke disconnects: it ends this manager, then under the lock reads and
// deletes the stored grant (even if remote revocation later fails), and
// finally revokes the refresh and access tokens at the advertised
// revocation_endpoint. The returned error is non-nil only when local
// credentials could not be cleared.
func (m *TokenManager) Revoke(ctx context.Context) (RevokeResult, error) {
	m.mu.Lock()
	mem := m.grant.clone()
	m.closed, m.grant, m.loaded, m.pending = ErrRevoked, nil, true, false
	m.generation++
	m.mu.Unlock()

	var res RevokeResult
	// Waits for any in-flight refresh (this or another process); that refresh
	// sees the closed manager / missing grant and never re-persists.
	unlock, err := m.locker.Lock(ctx)
	if err != nil {
		return res, fmt.Errorf("mcpclient: acquire credential lock: %w", err)
	}
	stored, loadErr := m.store.Load(ctx)
	if errors.Is(loadErr, ErrNoGrant) {
		stored, loadErr = nil, nil
	}
	res.LoadErr = loadErr
	if stored != nil && !stored.BoundTo(m.resource) {
		// Another process replaced this profile with a grant for a different
		// MCP server: it is not ours to delete or revoke.
		unlock()
		res.ForeignGrantKept = true
		if mem != nil && mem.RevocationEndpoint != "" && mem.validate(m.opts.allowHTTPLoopback) == nil {
			res.RemoteAttempted = true
			res.RemoteErr = revokeGrant(ctx, m.hc, mem)
			res.RemoteRevoked = res.RemoteErr == nil
		}
		return res, fmt.Errorf("%w: the stored grant is for %q and was left untouched", ErrResourceMismatch, stored.Resource)
	}
	// An unreadable item (corrupt, or a locked Keychain whose delete may
	// still succeed) is cleared too: disconnecting must not leave it behind.
	delErr := m.store.Delete(ctx)
	unlock()
	res.LocalCleared = delErr == nil

	m.mu.Lock()
	late := m.lateRevoke
	m.lateRevoke = nil
	m.mu.Unlock()

	var targets []*Grant
	if stored != nil {
		targets = append(targets, stored)
	}
	if mem != nil && (stored == nil || mem.RefreshToken != stored.RefreshToken || mem.AccessToken != stored.AccessToken) {
		targets = append(targets, mem)
	}
	var remoteErrs []error
	if loadErr != nil {
		// Only a cached copy (if any) could be revoked; a newer stored pair
		// may still be valid, so remote revocation is never reported complete.
		remoteErrs = append(remoteErrs, fmt.Errorf("stored credentials could not be read, so they were not revoked remotely: %w", loadErr))
	}
	for _, g := range targets {
		if g.RevocationEndpoint == "" {
			remoteErrs = append(remoteErrs, ErrRevocationUnsupported)
			continue
		}
		if err := g.validate(m.opts.allowHTTPLoopback); err != nil {
			remoteErrs = append(remoteErrs, err)
			continue
		}
		res.RemoteAttempted = true
		if err := revokeGrant(ctx, m.hc, g); err != nil {
			remoteErrs = append(remoteErrs, err)
		}
	}
	remoteErrs = append(remoteErrs, late...)
	res.RemoteErr = errors.Join(remoteErrs...)
	res.RemoteRevoked = res.RemoteAttempted && res.RemoteErr == nil
	if delErr != nil {
		return res, fmt.Errorf("mcpclient: clear local credentials: %w", delErr)
	}
	return res, nil
}

// revokeGrant revokes the refresh token (which also invalidates derived access
// tokens on most servers) and then the access token.
func revokeGrant(ctx context.Context, hc *http.Client, g *Grant) error {
	if g == nil {
		return nil
	}
	if g.RevocationEndpoint == "" {
		return ErrRevocationUnsupported
	}
	var errs []error
	if g.RefreshToken != "" {
		if err := revokeToken(ctx, hc, g.RevocationEndpoint, g.ClientID, g.RefreshToken, "refresh_token"); err != nil {
			errs = append(errs, fmt.Errorf("revoke refresh token: %w", err))
		}
	}
	if g.AccessToken != "" {
		if err := revokeToken(ctx, hc, g.RevocationEndpoint, g.ClientID, g.AccessToken, "access_token"); err != nil {
			errs = append(errs, fmt.Errorf("revoke access token: %w", err))
		}
	}
	return errors.Join(errs...)
}

func revokeToken(ctx context.Context, hc *http.Client, endpoint, clientID, token, hint string) error {
	form := url.Values{"token": {token}, "token_type_hint": {hint}, "client_id": {clientID}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", userAgent)
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := readBounded(resp.Body, maxErrorBodyBytes)
	if resp.StatusCode == http.StatusOK {
		return nil
	}
	if oe := parseOAuthError(resp.StatusCode, body); oe != nil {
		return oe
	}
	return &HTTPError{Op: "revocation endpoint", StatusCode: resp.StatusCode, Body: snippet(body)}
}
