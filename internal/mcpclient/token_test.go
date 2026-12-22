package mcpclient

import (
	"context"
	"errors"
	"sync"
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
	return NewTokenManager(st, TokenManagerOptions{HTTPClient: fa.srv.Client()}), st, g
}

func storedGrant(t *testing.T, st TokenStore) *Grant {
	t.Helper()
	g, err := st.Load(context.Background())
	if err != nil {
		t.Fatalf("load stored grant: %v", err)
	}
	return g
}

func (fa *fakeAS) refreshCount() int {
	fa.mu.Lock()
	defer fa.mu.Unlock()
	return len(fa.refreshForms)
}

func TestFreshTokenNeedsNoRefresh(t *testing.T) {
	fa := newFakeAS(t)
	g := fa.login(t)
	st := &MemoryTokenStore{}
	_ = st.Save(context.Background(), g)
	m := NewTokenManager(st, TokenManagerOptions{HTTPClient: fa.srv.Client()})
	tok, err := m.Token(context.Background())
	if err != nil || tok != g.AccessToken {
		t.Fatalf("Token = %q, %v", tok, err)
	}
	if fa.refreshCount() != 0 {
		t.Fatal("unexpected refresh")
	}
}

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
	reuse := fa.reuseDetected
	fa.mu.Unlock()
	if form.Get("refresh_token") != g.RefreshToken || form.Get("client_id") != g.ClientID || form.Get("resource") != fa.mcpURL() {
		t.Fatalf("refresh form %v", form)
	}
	if reuse {
		t.Fatal("server detected refresh token reuse")
	}
	s := storedGrant(t, st)
	if s.AccessToken != tokens[0] || s.RefreshToken == g.RefreshToken || s.ClientID != g.ClientID || s.RevocationEndpoint != g.RevocationEndpoint {
		t.Fatalf("stored grant not rotated atomically: %+v", s)
	}
}

func TestStorageFailureDuringRefreshNeverReplaysStaleToken(t *testing.T) {
	fa := newFakeAS(t)
	m, st, g := expiredSetup(t, fa)
	st.failSaves = 1

	if _, err := m.Token(context.Background()); !errors.Is(err, ErrPersistFailed) {
		t.Fatalf("first Token err = %v, want ErrPersistFailed", err)
	}
	if s := storedGrant(t, st); s.RefreshToken != g.RefreshToken {
		t.Fatal("store changed despite failed save")
	}
	// The next call persists the in-memory rotated pair first and does not
	// refresh again with the consumed token.
	tok, err := m.Token(context.Background())
	if err != nil || tok == g.AccessToken {
		t.Fatalf("second Token = %q, %v", tok, err)
	}
	if c := fa.refreshCount(); c != 1 {
		t.Fatalf("refresh round trips = %d, want 1", c)
	}
	if s := storedGrant(t, st); s.AccessToken != tok || s.RefreshToken == g.RefreshToken {
		t.Fatalf("rotated pair not persisted: %+v", s)
	}
	fa.mu.Lock()
	defer fa.mu.Unlock()
	if fa.reuseDetected {
		t.Fatal("stale refresh token was replayed")
	}
}

func TestInvalidGrantTerminatesCleanly(t *testing.T) {
	fa := newFakeAS(t)
	m, st, _ := expiredSetup(t, fa)
	fa.failRefreshWith = "invalid_grant"

	if _, err := m.Token(context.Background()); !errors.Is(err, ErrReauthRequired) {
		t.Fatalf("err = %v, want ErrReauthRequired", err)
	}
	if _, err := st.Load(context.Background()); !errors.Is(err, ErrNoGrant) {
		t.Fatalf("stored grant not cleared: %v", err)
	}
	if _, err := m.Token(context.Background()); !errors.Is(err, ErrReauthRequired) {
		t.Fatalf("second err = %v", err)
	}
	if c := fa.refreshCount(); c != 1 {
		t.Fatalf("refresh retried after invalid_grant: %d", c)
	}
}

func TestRefreshAdoptsRotationByAnotherProcess(t *testing.T) {
	fa := newFakeAS(t)
	m1, st, g := expiredSetup(t, fa)
	m2 := NewTokenManager(st, TokenManagerOptions{HTTPClient: fa.srv.Client()})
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
	if c := fa.refreshCount(); c != 1 {
		t.Fatalf("refresh round trips = %d", c)
	}
	fa.mu.Lock()
	defer fa.mu.Unlock()
	if fa.reuseDetected {
		t.Fatal("m2 replayed the stale refresh token")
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

func TestRevokeRacingRefreshNeverRepersists(t *testing.T) {
	fa := newFakeAS(t)
	m, st, _ := expiredSetup(t, fa)
	if _, err := m.Info(context.Background()); err != nil {
		t.Fatal(err)
	}
	fa.refreshGate = make(chan struct{})
	fa.refreshStarted = make(chan struct{}, 1)
	deleted := make(chan struct{})
	var once sync.Once
	st.onDelete = func() { once.Do(func() { close(deleted) }) }

	tokErr := make(chan error, 1)
	go func() { _, err := m.Token(context.Background()); tokErr <- err }()
	<-fa.refreshStarted

	type revokeOut struct {
		res RevokeResult
		err error
	}
	revc := make(chan revokeOut, 1)
	go func() { r, err := m.Revoke(context.Background()); revc <- revokeOut{r, err} }()
	<-deleted // local credentials cleared while the refresh is still in flight
	close(fa.refreshGate)

	out := <-revc
	if out.err != nil || !out.res.LocalCleared || !out.res.RemoteRevoked || out.res.RemoteErr != nil {
		t.Fatalf("revoke = %+v, %v", out.res, out.err)
	}
	if err := <-tokErr; !errors.Is(err, ErrRevoked) {
		t.Fatalf("in-flight Token err = %v, want ErrRevoked", err)
	}
	if _, err := st.Load(context.Background()); !errors.Is(err, ErrNoGrant) {
		t.Fatalf("revoked credentials were re-persisted: %v", err)
	}
	if st.saveCount() != 0 {
		t.Fatalf("store saved %d times after revoke", st.saveCount())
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
	m := NewTokenManager(st, TokenManagerOptions{HTTPClient: fa.srv.Client()}) // never loaded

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
	if _, err := st.Load(context.Background()); !errors.Is(err, ErrNoGrant) {
		t.Fatal("local credentials kept after failed remote revocation")
	}
}

func TestRevokeWithoutRevocationEndpoint(t *testing.T) {
	fa := newFakeAS(t)
	fa.noRevocationEndpoint = true
	_, st, _ := expiredSetup(t, fa)
	m := NewTokenManager(st, TokenManagerOptions{HTTPClient: fa.srv.Client()})
	res, err := m.Revoke(context.Background())
	if err != nil || !res.LocalCleared || res.RemoteAttempted || !errors.Is(res.RemoteErr, ErrRevocationUnsupported) {
		t.Fatalf("result %+v, %v", res, err)
	}
}

func TestStoredGrantWithInsecureEndpointIsRejected(t *testing.T) {
	st := &MemoryTokenStore{}
	_ = st.Save(context.Background(), &Grant{ClientID: "c", AccessToken: "a", RefreshToken: "r", TokenEndpoint: "http://evil.example/token"})
	m := NewTokenManager(st, TokenManagerOptions{})
	if _, err := m.Token(context.Background()); err == nil {
		t.Fatal("insecure stored token_endpoint accepted")
	}
}

func TestStoreLoadErrorIsNotTreatedAsLoggedOut(t *testing.T) {
	st := &recordingStore{loadErr: errors.New("keychain locked")}
	m := NewTokenManager(st, TokenManagerOptions{})
	_, err := m.Token(context.Background())
	if err == nil || errors.Is(err, ErrReauthRequired) {
		t.Fatalf("err = %v", err)
	}
}
