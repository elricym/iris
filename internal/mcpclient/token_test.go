package mcpclient

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// expiredSetup logs in, stores the grant with an already expired access token
// and returns a manager that has not touched the store yet.
func expiredSetup(t *testing.T, fa *fakeAS) (*TokenManager, *recordingStore, *Grant) {
	t.Helper()
	g := fa.login(t)
	g.Expiry = time.Now().Add(-time.Minute)
	st := &recordingStore{}
	if err := st.MemoryTokenStore.Save(context.Background(), g); err != nil {
		t.Fatal(err)
	}
	return newManager(t, fa, st, nil), st, g
}

func storedGrant(t *testing.T, st TokenStore) *Grant {
	t.Helper()
	g, err := st.Load(context.Background())
	if err != nil {
		t.Fatalf("load stored grant: %v", err)
	}
	return g
}

func assertNoStoredGrant(t *testing.T, st TokenStore) {
	t.Helper()
	if _, err := st.Load(context.Background()); !errors.Is(err, ErrNoGrant) {
		t.Fatalf("stored grant still present: %v", err)
	}
}

func (fa *fakeAS) refreshCount() int {
	fa.mu.Lock()
	defer fa.mu.Unlock()
	return len(fa.refreshForms)
}

func (fa *fakeAS) reused() bool {
	fa.mu.Lock()
	defer fa.mu.Unlock()
	return fa.reuseDetected
}

func TestNewTokenManagerRequiresResource(t *testing.T) {
	if _, err := NewTokenManager(&MemoryTokenStore{}, TokenManagerOptions{}); err == nil {
		t.Fatal("manager without Resource accepted")
	}
	if _, err := NewTokenManager(nil, TokenManagerOptions{Resource: "https://mcp.notion.com/mcp"}); err == nil {
		t.Fatal("manager without store accepted")
	}
}

func TestFreshTokenNeedsNoRefresh(t *testing.T) {
	fa := newFakeAS(t)
	g := fa.login(t)
	st := &MemoryTokenStore{}
	_ = st.Save(context.Background(), g)
	m := newManager(t, fa, st, nil)
	tok, err := m.Token(context.Background())
	if err != nil || tok != g.AccessToken {
		t.Fatalf("Token = %q, %v", tok, err)
	}
	if fa.refreshCount() != 0 {
		t.Fatal("unexpected refresh")
	}
}

// --- P0-1: resource binding ---------------------------------------------

func TestGrantForAnotherResourceIsNeverUsed(t *testing.T) {
	fa := newFakeAS(t)
	g := fa.login(t)
	g.Expiry = time.Now().Add(-time.Minute) // would need a refresh at fa
	st := &MemoryTokenStore{}
	_ = st.Save(context.Background(), g)

	m, err := NewTokenManager(st, TokenManagerOptions{Resource: "https://other.example/mcp", HTTPClient: fa.srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	for _, call := range []func() error{
		func() error { _, err := m.Token(context.Background()); return err },
		func() error { _, err := m.ForceRefresh(context.Background(), g.AccessToken); return err },
		func() error { _, err := m.Info(context.Background()); return err },
	} {
		if err := call(); !errors.Is(err, ErrResourceMismatch) {
			t.Fatalf("err = %v, want ErrResourceMismatch", err)
		}
	}
	if fa.refreshCount() != 0 {
		t.Fatal("refresh token for server A was sent while serving server B")
	}
	if err := m.SetGrant(context.Background(), g); !errors.Is(err, ErrResourceMismatch) {
		t.Fatalf("SetGrant = %v", err)
	}
	g.Resource = ""
	_ = st.Save(context.Background(), g)
	if _, err := m.Token(context.Background()); !errors.Is(err, ErrResourceMismatch) {
		t.Fatalf("unbound grant accepted: %v", err)
	}
}

func TestRefreshTimeReloadRejectsForeignGrant(t *testing.T) {
	fa := newFakeAS(t)
	m, st, g := expiredSetup(t, fa)
	if _, err := m.Info(context.Background()); err != nil { // adopt the good grant
		t.Fatal(err)
	}
	foreign := g.clone()
	foreign.Resource = "https://evil.example/mcp"
	foreign.RefreshToken = "foreign-refresh"
	_ = st.MemoryTokenStore.Save(context.Background(), foreign) // swapped by another process
	if _, err := m.Token(context.Background()); !errors.Is(err, ErrResourceMismatch) {
		t.Fatalf("err = %v", err)
	}
	if fa.refreshCount() != 0 {
		t.Fatal("foreign grant was refreshed")
	}
}

func TestClientRefusesTokensForAnotherServer(t *testing.T) {
	fa := newFakeAS(t)
	g := fa.login(t)
	st := &MemoryTokenStore{}
	_ = st.Save(context.Background(), g)
	m := newManager(t, fa, st, nil)

	var hits atomic.Int32
	other := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer other.Close()
	c, err := NewClient(other.URL+"/mcp", ClientOptions{HTTPClient: other.Client(), TokenSource: m})
	if !errors.Is(err, ErrResourceMismatch) || c != nil {
		t.Fatalf("NewClient = %v, %v", c, err)
	}
	if hits.Load() != 0 {
		t.Fatalf("mismatched destination received %d requests", hits.Load())
	}
}

// --- refresh serialization and rotation ----------------------------------

func TestConcurrentRefreshIsSerializedAndRotationPersisted(t *testing.T) {
	fa := newFakeAS(t)
	m, st, g := expiredSetup(t, fa)

	const n = 24
	tokens := make([]string, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if i%2 == 0 {
				tokens[i], errs[i] = m.Token(context.Background())
			} else {
				tokens[i], errs[i] = m.ForceRefresh(context.Background(), g.AccessToken)
			}
		}(i)
	}
	wg.Wait()
	for i := range tokens {
		if errs[i] != nil || tokens[i] != tokens[0] || tokens[i] == g.AccessToken {
			t.Fatalf("caller %d: %q, %v (first %q)", i, tokens[i], errs[i], tokens[0])
		}
	}
	if c := fa.refreshCount(); c != 1 {
		t.Fatalf("refresh round trips = %d, want 1", c)
	}
	fa.mu.Lock()
	form := fa.refreshForms[0]
	fa.mu.Unlock()
	if form.Get("refresh_token") != g.RefreshToken || form.Get("client_id") != g.ClientID || form.Get("resource") != fa.mcpURL() {
		t.Fatalf("refresh form %v", form)
	}
	if fa.reused() {
		t.Fatal("server detected refresh token reuse")
	}
	s := storedGrant(t, st)
	if s.AccessToken != tokens[0] || s.RefreshToken == g.RefreshToken || s.ClientID != g.ClientID || s.RefreshInFlight {
		t.Fatalf("stored grant not rotated atomically: %+v", s)
	}
}

func TestRefreshMarkerPersistedBeforeRequest(t *testing.T) {
	fa := newFakeAS(t)
	m, st, _ := expiredSetup(t, fa)
	fa.refreshGate = make(chan struct{})
	fa.refreshStarted = make(chan struct{}, 1)
	done := make(chan error, 1)
	go func() { _, err := m.Token(context.Background()); done <- err }()
	<-fa.refreshStarted
	if s := storedGrant(t, st); !s.RefreshInFlight {
		t.Fatal("refresh request sent before the in-flight marker was persisted")
	}
	close(fa.refreshGate)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if storedGrant(t, st).RefreshInFlight {
		t.Fatal("marker not cleared after success")
	}
}

func TestStorageFailureAfterRotationNeverReplaysStaleToken(t *testing.T) {
	fa := newFakeAS(t)
	m, st, g := expiredSetup(t, fa)
	st.failNth = 2 // save 1 = marker, save 2 = rotated pair

	if _, err := m.Token(context.Background()); !errors.Is(err, ErrPersistFailed) {
		t.Fatalf("first Token err = %v, want ErrPersistFailed", err)
	}
	if s := storedGrant(t, st); s.RefreshToken != g.RefreshToken || !s.RefreshInFlight {
		t.Fatalf("store should still hold the marked old grant: %+v", s)
	}
	tok, err := m.Token(context.Background())
	if err != nil || tok == g.AccessToken {
		t.Fatalf("second Token = %q, %v", tok, err)
	}
	if c := fa.refreshCount(); c != 1 {
		t.Fatalf("refresh round trips = %d, want 1", c)
	}
	if s := storedGrant(t, st); s.AccessToken != tok || s.RefreshToken == g.RefreshToken || s.RefreshInFlight {
		t.Fatalf("rotated pair not persisted: %+v", s)
	}
	if fa.reused() {
		t.Fatal("stale refresh token was replayed")
	}
}

func TestRestartAfterFailedPersistenceRequiresReauth(t *testing.T) {
	fa := newFakeAS(t)
	m1, st, _ := expiredSetup(t, fa)
	st.failSaves = 0
	st.failNth = 2
	if _, err := m1.Token(context.Background()); !errors.Is(err, ErrPersistFailed) {
		t.Fatalf("err = %v", err)
	}
	// "Crash": m1 is gone with the only copy of the rotated pair. A new
	// process finds the marker and must not redeem the consumed token.
	m2 := newManager(t, fa, st, nil)
	if _, err := m2.Token(context.Background()); !errors.Is(err, ErrReauthRequired) {
		t.Fatalf("restart err = %v, want ErrReauthRequired", err)
	}
	if c := fa.refreshCount(); c != 1 {
		t.Fatalf("consumed refresh token was replayed (%d refreshes)", c)
	}
	if fa.reused() {
		t.Fatal("server saw refresh token reuse")
	}
	assertNoStoredGrant(t, st)
}

func TestAmbiguousRefreshOutcomeRequiresReauth(t *testing.T) {
	for _, mode := range []string{"drop", "truncate", "502", "502json"} {
		t.Run(mode, func(t *testing.T) {
			fa := newFakeAS(t)
			m, st, _ := expiredSetup(t, fa)
			fa.refreshMode = mode
			if _, err := m.Token(context.Background()); !errors.Is(err, ErrReauthRequired) {
				t.Fatalf("err = %v, want ErrReauthRequired", err)
			}
			assertNoStoredGrant(t, st)
			// No second attempt with the possibly consumed token.
			if _, err := m.Token(context.Background()); !errors.Is(err, ErrReauthRequired) {
				t.Fatalf("second err = %v", err)
			}
			m2 := newManager(t, fa, st, nil)
			if _, err := m2.Token(context.Background()); !errors.Is(err, ErrReauthRequired) {
				t.Fatalf("other manager err = %v", err)
			}
			if c := fa.refreshCount(); c != 1 || fa.reused() {
				t.Fatalf("refreshes = %d, reuse = %v", c, fa.reused())
			}
		})
	}
}

func TestDefinitiveRejectionClearsMarkerAndKeepsGrant(t *testing.T) {
	fa := newFakeAS(t)
	m, st, g := expiredSetup(t, fa)
	fa.failRefreshWith = "temporarily_unavailable"
	var oe *OAuthError
	if _, err := m.Token(context.Background()); !errors.As(err, &oe) || errors.Is(err, ErrReauthRequired) {
		t.Fatalf("err = %v", err)
	}
	if s := storedGrant(t, st); s.RefreshInFlight || s.RefreshToken != g.RefreshToken {
		t.Fatalf("marker not cleared: %+v", s)
	}
	fa.mu.Lock()
	fa.failRefreshWith = ""
	fa.mu.Unlock()
	if tok, err := m.Token(context.Background()); err != nil || tok == g.AccessToken {
		t.Fatalf("retry = %q, %v", tok, err)
	}
}

func TestRequestNeverSentClearsMarker(t *testing.T) {
	fa := newFakeAS(t)
	_, st, g := expiredSetup(t, fa)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closed := "https://" + ln.Addr().String() + "/token"
	ln.Close()
	g.TokenEndpoint = closed
	_ = st.MemoryTokenStore.Save(context.Background(), g)
	m := newManager(t, fa, st, nil)
	if _, err := m.Token(context.Background()); err == nil || errors.Is(err, ErrReauthRequired) {
		t.Fatalf("err = %v, want a retryable dial error", err)
	}
	if s := storedGrant(t, st); s.RefreshInFlight {
		t.Fatal("marker left behind although the request never left")
	}
}

func TestInvalidGrantTerminatesCleanly(t *testing.T) {
	fa := newFakeAS(t)
	m, st, _ := expiredSetup(t, fa)
	fa.failRefreshWith = "invalid_grant"
	if _, err := m.Token(context.Background()); !errors.Is(err, ErrReauthRequired) {
		t.Fatalf("err = %v, want ErrReauthRequired", err)
	}
	assertNoStoredGrant(t, st)
	if _, err := m.Token(context.Background()); !errors.Is(err, ErrReauthRequired) {
		t.Fatalf("second err = %v", err)
	}
	if c := fa.refreshCount(); c != 1 {
		t.Fatalf("refresh retried after invalid_grant: %d", c)
	}
}

func TestRefreshAdoptsRotationByAnotherManager(t *testing.T) {
	fa := newFakeAS(t)
	m1, st, g := expiredSetup(t, fa)
	m2 := newManager(t, fa, st, nil)
	if _, err := m2.Info(context.Background()); err != nil { // m2 caches the old pair
		t.Fatal(err)
	}
	tok1, err := m1.Token(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	tok2, err := m2.Token(context.Background())
	if err != nil || tok2 != tok1 || tok2 == g.AccessToken {
		t.Fatalf("m2 Token = %q, %v (m1 %q)", tok2, err, tok1)
	}
	if c := fa.refreshCount(); c != 1 || fa.reused() {
		t.Fatalf("refreshes %d reuse %v", c, fa.reused())
	}
}

func TestRefreshSurvivesCallerCancellation(t *testing.T) {
	fa := newFakeAS(t)
	m, st, g := expiredSetup(t, fa)
	fa.refreshGate = make(chan struct{})
	fa.refreshStarted = make(chan struct{}, 1)

	ctx, cancel := context.WithCancel(context.Background())
	errc := make(chan error, 1)
	go func() { _, err := m.Token(ctx); errc <- err }()
	<-fa.refreshStarted
	cancel()
	if err := <-errc; !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
	close(fa.refreshGate)

	tok, err := m.Token(context.Background()) // waits for the in-flight refresh
	if err != nil || tok == g.AccessToken {
		t.Fatalf("Token = %q, %v", tok, err)
	}
	if s := storedGrant(t, st); s.AccessToken != tok {
		t.Fatal("rotated pair from the cancelled caller was not persisted")
	}
	if c := fa.refreshCount(); c != 1 {
		t.Fatalf("refresh round trips = %d", c)
	}
}

// --- P0-2: overlapping managers (separate "processes") -------------------

// twoManagers returns two managers sharing one store but each with its own
// FileLocker instance on the same lock file, as two processes would.
func twoManagers(t *testing.T, fa *fakeAS, st *recordingStore) (m1, m2 *TokenManager, waiting chan string) {
	t.Helper()
	path := filepath.Join(realTempDir(t), "profile.lock")
	l1, _ := NewFileLocker(path)
	l2, _ := NewFileLocker(path)
	waiting = make(chan string, 16)
	m1 = newManager(t, fa, st, &observedLocker{inner: l1, name: "m1", waiting: waiting})
	m2 = newManager(t, fa, st, &observedLocker{inner: l2, name: "m2", waiting: waiting})
	return m1, m2, waiting
}

func waitFor(t *testing.T, ch chan string, name string) {
	t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case got := <-ch:
			if got == name {
				return
			}
		case <-timeout:
			t.Fatalf("timed out waiting for %s to request the lock", name)
		}
	}
}

func TestOverlappingManagersRefreshOnce(t *testing.T) {
	fa := newFakeAS(t)
	_, st, g := expiredSetup(t, fa)
	m1, m2, waiting := twoManagers(t, fa, st)
	fa.refreshGate = make(chan struct{})
	fa.refreshStarted = make(chan struct{}, 1)

	r1 := make(chan string, 1)
	go func() { tok, _ := m1.Token(context.Background()); r1 <- tok }()
	<-fa.refreshStarted // m1 holds the lock with its refresh in flight

	r2 := make(chan refreshResult, 1)
	go func() { tok, err := m2.Token(context.Background()); r2 <- refreshResult{tok, err} }()
	waitFor(t, waiting, "m2") // m2 is now blocked on the same lock
	close(fa.refreshGate)

	tok1 := <-r1
	res2 := <-r2
	if res2.err != nil || res2.token != tok1 || tok1 == g.AccessToken {
		t.Fatalf("m1 %q, m2 %q %v", tok1, res2.token, res2.err)
	}
	if c := fa.refreshCount(); c != 1 || fa.reused() {
		t.Fatalf("refreshes %d reuse %v", c, fa.reused())
	}
}

func TestOverlappingDisconnectNeverResurrected(t *testing.T) {
	fa := newFakeAS(t)
	_, st, _ := expiredSetup(t, fa)
	m1, m2, waiting := twoManagers(t, fa, st)
	fa.refreshGate = make(chan struct{})
	fa.refreshStarted = make(chan struct{}, 1)

	r1 := make(chan refreshResult, 1)
	go func() { tok, err := m1.Token(context.Background()); r1 <- refreshResult{tok, err} }()
	<-fa.refreshStarted

	rv := make(chan RevokeResult, 1)
	go func() { res, _ := m2.Revoke(context.Background()); rv <- res }()
	waitFor(t, waiting, "m2")
	close(fa.refreshGate)

	first := <-r1
	res := <-rv
	if first.err != nil {
		t.Fatalf("m1 refresh: %v", first.err)
	}
	if !res.LocalCleared || !res.RemoteRevoked {
		t.Fatalf("revoke %+v", res)
	}
	assertNoStoredGrant(t, st)
	fa.mu.Lock()
	revokedNew := false
	for _, tok := range fa.revokedTokens {
		if tok == first.token {
			revokedNew = true
		}
	}
	fa.mu.Unlock()
	if !revokedNew {
		t.Fatal("the pair m1 rotated in was not revoked by the disconnect")
	}
	// m1 must notice the disconnect rather than re-save anything.
	if _, err := m1.ForceRefresh(context.Background(), first.token); !errors.Is(err, ErrReauthRequired) {
		t.Fatalf("m1 after disconnect: %v", err)
	}
	assertNoStoredGrant(t, st)
	if st.afterDeleteSaves() != 0 {
		t.Fatalf("store re-saved %d times after disconnect", st.afterDeleteSaves())
	}
}

// --- revocation ----------------------------------------------------------

func TestRevokeRacingInProcessRefreshNeverRepersists(t *testing.T) {
	fa := newFakeAS(t)
	_, st, _ := expiredSetup(t, fa)
	waiting := make(chan string, 16)
	m := newManager(t, fa, st, &observedLocker{inner: NewMutexLocker(), name: "m", waiting: waiting})
	if _, err := m.Info(context.Background()); err != nil {
		t.Fatal(err)
	}
	fa.refreshGate = make(chan struct{})
	fa.refreshStarted = make(chan struct{}, 1)

	tokErr := make(chan error, 1)
	go func() { _, err := m.Token(context.Background()); tokErr <- err }()
	<-fa.refreshStarted
	<-waiting // the refresh's own lock request

	type revokeOut struct {
		res RevokeResult
		err error
	}
	revc := make(chan revokeOut, 1)
	go func() { r, err := m.Revoke(context.Background()); revc <- revokeOut{r, err} }()
	waitFor(t, waiting, "m") // Revoke is queued behind the in-flight refresh
	close(fa.refreshGate)

	out := <-revc
	if out.err != nil || !out.res.LocalCleared || !out.res.RemoteRevoked || out.res.RemoteErr != nil {
		t.Fatalf("revoke = %+v, %v", out.res, out.err)
	}
	if err := <-tokErr; !errors.Is(err, ErrRevoked) {
		t.Fatalf("in-flight Token err = %v, want ErrRevoked", err)
	}
	assertNoStoredGrant(t, st)
	if st.afterDeleteSaves() != 0 {
		t.Fatalf("store saved %d times after revoke", st.afterDeleteSaves())
	}
	fa.mu.Lock()
	revoked := len(fa.revokedTokens)
	fa.mu.Unlock()
	if revoked != 4 { // old pair + the pair minted by the in-flight refresh
		t.Fatalf("revoked tokens = %d, want 4", revoked)
	}
	if _, err := m.Token(context.Background()); !errors.Is(err, ErrRevoked) {
		t.Fatalf("Token after revoke = %v", err)
	}
}

func TestRevokeRemoteFailureStillClearsLocal(t *testing.T) {
	fa := newFakeAS(t)
	_, st, _ := expiredSetup(t, fa)
	fa.failRevoke = true
	m := newManager(t, fa, st, nil) // never loaded

	res, err := m.Revoke(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !res.LocalCleared || !res.RemoteAttempted || res.RemoteRevoked || res.RemoteErr == nil {
		t.Fatalf("result %+v", res)
	}
	var he *HTTPError
	if !errors.As(res.RemoteErr, &he) || he.StatusCode != 503 {
		t.Fatalf("remote err = %v", res.RemoteErr)
	}
	assertNoStoredGrant(t, st)
}

func TestRevokeWithoutRevocationEndpoint(t *testing.T) {
	fa := newFakeAS(t)
	fa.noRevocationEndpoint = true
	_, st, _ := expiredSetup(t, fa)
	m := newManager(t, fa, st, nil)
	res, err := m.Revoke(context.Background())
	if err != nil || !res.LocalCleared || res.RemoteAttempted || !errors.Is(res.RemoteErr, ErrRevocationUnsupported) {
		t.Fatalf("result %+v, %v", res, err)
	}
}

func TestRevokePreservesStoreReadFailure(t *testing.T) {
	fa := newFakeAS(t)
	_, st, _ := expiredSetup(t, fa)
	locked := errors.New("keychain locked")
	st.loadErr = locked
	m := newManager(t, fa, st, nil)
	res, err := m.Revoke(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !errors.Is(res.LoadErr, locked) || res.RemoteRevoked || !errors.Is(res.RemoteErr, locked) || !strings.Contains(res.RemoteErr.Error(), "not revoked remotely") {
		t.Fatalf("result %+v", res)
	}
}

func TestStoredGrantWithInsecureEndpointIsRejected(t *testing.T) {
	st := &MemoryTokenStore{}
	_ = st.Save(context.Background(), &Grant{Resource: "https://mcp.example/mcp", ClientID: "c", AccessToken: "a", RefreshToken: "r", TokenEndpoint: "http://evil.example/token"})
	m, err := NewTokenManager(st, TokenManagerOptions{Resource: "https://mcp.example/mcp"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Token(context.Background()); err == nil {
		t.Fatal("insecure stored token_endpoint accepted")
	}
}

func TestStoreLoadErrorIsNotTreatedAsLoggedOut(t *testing.T) {
	st := &recordingStore{loadErr: errors.New("keychain locked")}
	m, err := NewTokenManager(st, TokenManagerOptions{Resource: "https://mcp.example/mcp"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = m.Token(context.Background())
	if err == nil || errors.Is(err, ErrReauthRequired) {
		t.Fatalf("err = %v", err)
	}
}

// --- round 2 ---------------------------------------------------------------

func TestJSON5xxIsNeverAnOAuthError(t *testing.T) {
	if oe := parseOAuthError(502, []byte(`{"error":"bad_gateway"}`)); oe != nil {
		t.Fatalf("502 parsed as OAuth error %+v", oe)
	}
	if oe := parseOAuthError(400, []byte(`{"error":"invalid_grant"}`)); oe == nil {
		t.Fatal("400 OAuth error not parsed")
	}
	if got := classifyRefreshError(&HTTPError{StatusCode: 503}); got != refreshUnknown {
		t.Fatalf("503 classified %v", got)
	}
}

func TestRevokeLeavesForeignGrantUntouched(t *testing.T) {
	fa := newFakeAS(t)
	m, st, g := expiredSetup(t, fa)
	if _, err := m.Info(context.Background()); err != nil { // m caches server A's grant
		t.Fatal(err)
	}
	foreign := g.clone()
	foreign.Resource = "https://server-b.example/mcp"
	foreign.AccessToken, foreign.RefreshToken = "b-access", "b-refresh"
	_ = st.MemoryTokenStore.Save(context.Background(), foreign) // profile now holds server B's grant

	res, err := m.Revoke(context.Background())
	if !errors.Is(err, ErrResourceMismatch) || !res.ForeignGrantKept || res.LocalCleared {
		t.Fatalf("revoke = %+v, %v", res, err)
	}
	if s := storedGrant(t, st); s.Resource != foreign.Resource || s.RefreshToken != "b-refresh" {
		t.Fatalf("server B's grant was modified: %+v", s)
	}
	fa.mu.Lock()
	defer fa.mu.Unlock()
	for _, tok := range fa.revokedTokens {
		if strings.HasPrefix(tok, "b-") {
			t.Fatalf("server B's token %q was revoked", tok)
		}
	}
	if _, err := m.Token(context.Background()); !errors.Is(err, ErrRevoked) {
		t.Fatalf("manager not closed: %v", err)
	}
}

func TestPendingSaveRequiresMatchingMarkerIdentity(t *testing.T) {
	cases := map[string]func(marker *Grant){
		"other rotation id": func(g *Grant) { g.RotationID = "someone-else" },
		"other client":      func(g *Grant) { g.ClientID = "other-client" },
		"other resource":    func(g *Grant) { g.Resource = "https://server-b.example/mcp" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			fa := newFakeAS(t)
			m, st, _ := expiredSetup(t, fa)
			st.failNth = 2 // rotated pair not saved
			if _, err := m.Token(context.Background()); !errors.Is(err, ErrPersistFailed) {
				t.Fatalf("err = %v", err)
			}
			// Another writer replaces the marker with a lookalike (same refresh token).
			marker := storedGrant(t, st)
			mutate(marker)
			_ = st.MemoryTokenStore.Save(context.Background(), marker)
			if _, err := m.Token(context.Background()); !errors.Is(err, ErrReauthRequired) {
				t.Fatalf("err = %v, want ErrReauthRequired", err)
			}
			got := storedGrant(t, st)
			if got.RotationID != marker.RotationID || got.ClientID != marker.ClientID || got.Resource != marker.Resource {
				t.Fatalf("foreign marker was overwritten: %+v", got)
			}
		})
	}
}

func TestInfoDoesNotCacheMarkedGrant(t *testing.T) {
	fa := newFakeAS(t)
	g := fa.login(t) // fresh access token
	g.RefreshInFlight, g.RotationID = true, "crashed"
	st := &MemoryTokenStore{}
	_ = st.Save(context.Background(), g)
	m := newManager(t, fa, st, nil)
	if _, err := m.Info(context.Background()); err != nil {
		t.Fatal(err)
	}
	if tok, err := m.Token(context.Background()); !errors.Is(err, ErrReauthRequired) || tok != "" {
		t.Fatalf("Token served %q from a grant with an unknown refresh outcome (err %v)", tok, err)
	}
}

func TestRevokeWithUnreadableStoreNeverClaimsRemoteSuccess(t *testing.T) {
	fa := newFakeAS(t)
	_, st, _ := expiredSetup(t, fa)
	m := newManager(t, fa, st, nil)
	if _, err := m.Info(context.Background()); err != nil { // cached copy available
		t.Fatal(err)
	}
	st.loadErr = errors.New("keychain locked")
	res, err := m.Revoke(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !res.RemoteAttempted || res.RemoteRevoked || res.RemoteErr == nil || res.LoadErr == nil {
		t.Fatalf("result %+v", res)
	}
}

// Escaped and unescaped path separators name different MCP servers.
func TestEscapedSeparatorResourcesAreDistinct(t *testing.T) {
	fa := newFakeAS(t)
	plain := fa.srv.URL + "/tenant/admin/mcp"
	escaped := fa.srv.URL + "/tenant%2Fadmin/mcp"

	g := fa.login(t)
	g.Resource = plain
	if !g.BoundTo(plain) || g.BoundTo(escaped) {
		t.Fatal("BoundTo conflates /tenant/admin and /tenant%2Fadmin")
	}

	st := &recordingStore{}
	_ = st.MemoryTokenStore.Save(context.Background(), g)
	m, err := NewTokenManager(st, TokenManagerOptions{Resource: plain, HTTPClient: fa.srv.Client()})
	if err != nil {
		t.Fatal(err)
	}

	// NewClient: tokens for the plain path are never sent to the escaped one.
	var hits atomic.Int32
	other := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer other.Close()
	if _, err := NewClient(strings.Replace(escaped, fa.srv.URL, other.URL, 1), ClientOptions{TokenSource: m}); !errors.Is(err, ErrResourceMismatch) {
		t.Fatalf("NewClient = %v", err)
	}
	if _, err := NewClient(escaped, ClientOptions{TokenSource: m}); !errors.Is(err, ErrResourceMismatch) {
		t.Fatalf("NewClient same host = %v", err)
	}
	if hits.Load() != 0 {
		t.Fatal("mismatched endpoint was contacted")
	}

	// Revoke: a grant for the escaped path is foreign and left untouched.
	if _, err := m.Info(context.Background()); err != nil {
		t.Fatal(err)
	}
	foreign := g.clone()
	foreign.Resource = escaped
	foreign.AccessToken, foreign.RefreshToken = "esc-access", "esc-refresh"
	_ = st.MemoryTokenStore.Save(context.Background(), foreign)
	res, err := m.Revoke(context.Background())
	if !errors.Is(err, ErrResourceMismatch) || !res.ForeignGrantKept {
		t.Fatalf("revoke = %+v, %v", res, err)
	}
	if s := storedGrant(t, st); s.Resource != escaped || s.RefreshToken != "esc-refresh" {
		t.Fatalf("escaped-path grant was modified: %+v", s)
	}
	fa.mu.Lock()
	defer fa.mu.Unlock()
	for _, tok := range fa.revokedTokens {
		if strings.HasPrefix(tok, "esc-") {
			t.Fatalf("escaped-path token %q was revoked", tok)
		}
	}
}
