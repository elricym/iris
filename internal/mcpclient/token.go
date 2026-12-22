package mcpclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	// token, or cleared by another process); the user must sign in again.
	ErrReauthRequired = errors.New("mcpclient: re-authorization required")
	// ErrRevoked is returned once the TokenManager has been disconnected.
	ErrRevoked = errors.New("mcpclient: connection was disconnected")
	// ErrPersistFailed means a rotated token pair could not be saved. The new
	// pair is kept in memory and saving is retried before any further use; the
	// old refresh token is never replayed.
	ErrPersistFailed = errors.New("mcpclient: could not persist rotated tokens")
	// ErrRevocationUnsupported means the server advertises no revocation_endpoint.
	ErrRevocationUnsupported = errors.New("mcpclient: authorization server has no revocation_endpoint")
)

// Grant is everything needed to use and refresh one authorization. It is
// stored as a single secret so the access/refresh pair is always replaced
// atomically. ClientID is the dynamically registered client and is preserved
// across refreshes.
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
	// Token returns a usable access token, refreshing it when it is about to expire.
	Token(ctx context.Context) (string, error)
	// ForceRefresh is called after the server rejected `rejected` with 401.
	ForceRefresh(ctx context.Context, rejected string) (string, error)
}

// TokenManagerOptions tunes a TokenManager.
type TokenManagerOptions struct {
	HTTPClient *http.Client
	// RefreshSkew refreshes this long before expiry (default 60s).
	RefreshSkew time.Duration
	// RefreshTimeout bounds one refresh round trip (default 30s). Refresh
	// requests are deliberately not cancelled by the caller's context: once a
	// rotation is in flight its answer must be received and persisted.
	RefreshTimeout time.Duration
	Now            func() time.Time

	allowHTTPLoopback bool
}

// TokenManager hands out access tokens for one grant and owns its refresh and
// revocation. Guarantees:
//
//   - Refreshes are serialized: concurrent callers share one refresh round trip.
//   - Before refreshing, the grant is re-read from the store so a rotation done
//     by another process is adopted instead of replaying a stale refresh token.
//   - The rotated pair is saved before the new access token is handed out. If
//     saving fails the pair stays in memory, the caller gets ErrPersistFailed,
//     and saving is retried before any further use; the old refresh token is
//     never sent again.
//   - invalid_grant clears the stored grant and ends the manager with
//     ErrReauthRequired.
//   - Revoke clears local credentials first, waits for an in-flight refresh,
//     and a refresh that completes after Revoke never re-persists its tokens
//     (it revokes them remotely instead).
type TokenManager struct {
	store TokenStore
	hc    *http.Client
	opts  TokenManagerOptions

	refreshMu sync.Mutex // serializes refreshes; held for the whole round trip

	mu         sync.Mutex // guards the fields below
	grant      *Grant
	loaded     bool
	pending    bool   // grant is newer than the store (save failed)
	generation uint64 // bumped on revoke / invalid_grant
	closed     error  // terminal error once revoked or invalid
	lateRevoke []error
}

// NewTokenManager returns a manager reading its grant lazily from store.
func NewTokenManager(store TokenStore, opts TokenManagerOptions) *TokenManager {
	if opts.RefreshSkew <= 0 {
		opts.RefreshSkew = 60 * time.Second
	}
	if opts.RefreshTimeout <= 0 {
		opts.RefreshTimeout = 30 * time.Second
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	base := opts.HTTPClient
	if base == nil {
		base = &http.Client{Timeout: defaultHTTPTimeout}
	}
	return &TokenManager{store: store, hc: noRedirectClient(base), opts: opts}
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

// Info reports non-secret details about the current grant.
func (m *TokenManager) Info(ctx context.Context) (GrantInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.readyLocked(ctx); err != nil {
		return GrantInfo{}, err
	}
	g := m.grant
	return GrantInfo{Issuer: g.Issuer, Resource: g.Resource, ClientID: g.ClientID, Scope: g.Scope, Expiry: g.Expiry, HasRefresh: g.RefreshToken != ""}, nil
}

func (m *TokenManager) fresh(g *Grant) bool {
	return g != nil && g.AccessToken != "" && (g.Expiry.IsZero() || m.opts.Now().Add(m.opts.RefreshSkew).Before(g.Expiry))
}

// readyLocked loads the grant and flushes a pending save. Callers hold m.mu.
func (m *TokenManager) readyLocked(ctx context.Context) error {
	if m.closed != nil {
		return m.closed
	}
	if !m.loaded {
		g, err := m.store.Load(ctx)
		if errors.Is(err, ErrNoGrant) {
			return ErrReauthRequired
		}
		if err != nil {
			return fmt.Errorf("mcpclient: load grant: %w", err)
		}
		if err := g.validate(m.opts.allowHTTPLoopback); err != nil {
			return err
		}
		m.grant, m.loaded = g, true
	}
	if m.pending {
		if err := m.store.Save(ctx, m.grant); err != nil {
			return fmt.Errorf("%w: %v", ErrPersistFailed, err)
		}
		m.pending = false
	}
	return nil
}

// Token implements TokenSource.
func (m *TokenManager) Token(ctx context.Context) (string, error) {
	m.mu.Lock()
	if err := m.readyLocked(ctx); err != nil {
		m.mu.Unlock()
		return "", err
	}
	if m.fresh(m.grant) {
		tok := m.grant.AccessToken
		m.mu.Unlock()
		return tok, nil
	}
	stale := m.grant.AccessToken
	m.mu.Unlock()
	return m.refresh(ctx, stale)
}

// ForceRefresh implements TokenSource.
func (m *TokenManager) ForceRefresh(ctx context.Context, rejected string) (string, error) {
	return m.refresh(ctx, rejected)
}

type refreshResult struct {
	token string
	err   error
}

func (m *TokenManager) refresh(ctx context.Context, stale string) (string, error) {
	ch := make(chan refreshResult, 1)
	go func() {
		tok, err := m.refreshSerialized(stale)
		ch <- refreshResult{tok, err}
	}()
	select {
	case r := <-ch:
		return r.token, r.err
	case <-ctx.Done():
		// The refresh keeps running so a rotated pair is still persisted.
		return "", ctx.Err()
	}
}

func (m *TokenManager) refreshSerialized(stale string) (string, error) {
	m.refreshMu.Lock()
	defer m.refreshMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), m.opts.RefreshTimeout)
	defer cancel()

	m.mu.Lock()
	if err := m.readyLocked(ctx); err != nil {
		m.mu.Unlock()
		return "", err
	}
	if m.grant.AccessToken != stale {
		// Another caller refreshed while we waited.
		tok := m.grant.AccessToken
		m.mu.Unlock()
		return tok, nil
	}
	// Adopt a rotation done by another process instead of replaying our copy.
	stored, err := m.store.Load(ctx)
	switch {
	case errors.Is(err, ErrNoGrant):
		m.closed, m.grant = ErrReauthRequired, nil
		m.generation++
		m.mu.Unlock()
		return "", ErrReauthRequired
	case err != nil:
		m.mu.Unlock()
		return "", fmt.Errorf("mcpclient: reload grant before refresh: %w", err)
	}
	if stored.RefreshToken != m.grant.RefreshToken || stored.AccessToken != m.grant.AccessToken {
		if err := stored.validate(m.opts.allowHTTPLoopback); err != nil {
			m.mu.Unlock()
			return "", err
		}
		m.grant = stored
		if stored.AccessToken != stale && m.fresh(stored) {
			m.mu.Unlock()
			return stored.AccessToken, nil
		}
	}
	cur := m.grant.clone()
	gen := m.generation
	m.mu.Unlock()

	if cur.RefreshToken == "" {
		return "", fmt.Errorf("%w: grant has no refresh token", ErrReauthRequired)
	}
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {cur.RefreshToken},
		"client_id":     {cur.ClientID},
	}
	if cur.Resource != "" {
		form.Set("resource", cur.Resource)
	}
	tok, rerr := postTokenForm(ctx, m.hc, cur.TokenEndpoint, form)

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.generation != gen || m.closed != nil {
		// Revoked (or invalidated) while the refresh was in flight: never
		// persist; revoke whatever was just minted.
		if rerr == nil {
			next := cur.clone()
			next.applyTokenResponse(tok, m.opts.Now())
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
		var oe *OAuthError
		if errors.As(rerr, &oe) && oe.Code == "invalid_grant" {
			m.closed, m.grant = ErrReauthRequired, nil
			m.generation++
			if derr := m.store.Delete(ctx); derr != nil {
				return "", errors.Join(fmt.Errorf("%w: %v", ErrReauthRequired, oe), fmt.Errorf("clear stored grant: %w", derr))
			}
			return "", fmt.Errorf("%w: %v", ErrReauthRequired, oe)
		}
		return "", fmt.Errorf("mcpclient: refresh token: %w", rerr)
	}
	next := cur.clone()
	next.applyTokenResponse(tok, m.opts.Now())
	m.grant, m.pending = next, true
	if err := m.store.Save(ctx, next); err != nil {
		return "", fmt.Errorf("%w: %v", ErrPersistFailed, err)
	}
	m.pending = false
	return next.AccessToken, nil
}

// RevokeResult discloses how far a disconnect got.
type RevokeResult struct {
	// LocalCleared is true when the stored grant was deleted.
	LocalCleared bool
	// RemoteAttempted is true when a revocation request was sent.
	RemoteAttempted bool
	// RemoteRevoked is true only when every remote revocation succeeded.
	RemoteRevoked bool
	// RemoteErr explains an incomplete remote revocation (tokens may stay
	// valid on the server until they expire); surface it to the user.
	RemoteErr error
}

// Revoke disconnects: it ends this manager, deletes the stored grant (even if
// remote revocation later fails), waits for any in-flight refresh, then
// revokes the refresh and access tokens at the advertised revocation_endpoint.
// The returned error is non-nil only when local credentials could not be cleared.
func (m *TokenManager) Revoke(ctx context.Context) (RevokeResult, error) {
	m.mu.Lock()
	g := m.grant.clone()
	if !m.loaded && g == nil {
		if stored, err := m.store.Load(ctx); err == nil {
			g = stored
		}
	}
	m.generation++
	m.closed, m.grant, m.loaded, m.pending = ErrRevoked, nil, true, false
	delErr := m.store.Delete(ctx)
	m.mu.Unlock()

	res := RevokeResult{LocalCleared: delErr == nil}

	// An in-flight refresh finishes now; it sees the bumped generation and
	// revokes (instead of saving) anything it obtained.
	m.refreshMu.Lock()
	m.mu.Lock()
	late := m.lateRevoke
	m.lateRevoke = nil
	m.mu.Unlock()
	m.refreshMu.Unlock()

	var remoteErrs []error
	switch {
	case g == nil:
		// Nothing stored, nothing to revoke remotely.
	case g.RevocationEndpoint == "":
		remoteErrs = append(remoteErrs, ErrRevocationUnsupported)
	default:
		if err := g.validate(m.opts.allowHTTPLoopback); err != nil {
			remoteErrs = append(remoteErrs, err)
			break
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
