package mcpclient

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestLoginAndSetGrantAssignGrantID(t *testing.T) {
	fa := newFakeAS(t)
	g1, g2 := fa.login(t), fa.login(t)
	if g1.GrantID == "" || g1.GrantID == g2.GrantID {
		t.Fatalf("each sign-in needs its own GrantID: %q %q", g1.GrantID, g2.GrantID)
	}
	st := &MemoryTokenStore{}
	m := newManager(t, fa, st, nil)
	legacy := g1.clone()
	legacy.GrantID = ""
	if err := m.SetGrant(context.Background(), legacy); err != nil {
		t.Fatal(err)
	}
	if storedGrant(t, st).GrantID == "" {
		t.Fatal("SetGrant must assign a GrantID to a grant without one")
	}
}

// Another process signs in again (same DCR client id, new grant): the cached
// token of the old authorization must not be handed out any more.
func TestCrossProcessGrantReplacementIsAdopted(t *testing.T) {
	fa := newFakeAS(t)
	first := fa.login(t)
	st := &MemoryTokenStore{}
	_ = st.Save(context.Background(), first)
	m := newManager(t, fa, st, nil)
	if tok, err := m.Token(context.Background()); err != nil || tok != first.AccessToken {
		t.Fatalf("Token = %q, %v", tok, err)
	}

	second := fa.login(t)
	second.ClientID = first.ClientID // same client, new authorization
	_ = st.Save(context.Background(), second)
	tok, err := m.Token(context.Background())
	if err != nil || tok != second.AccessToken {
		t.Fatalf("after replacement Token = %q, %v; want the new grant's token", tok, err)
	}
	if fa.refreshCount() != 0 {
		t.Fatal("adopting a fresh grant must not refresh")
	}
}

// A refresh rotation by another process keeps the GrantID: the manager keeps
// its warm token instead of reloading.
func TestRotationKeepsGrantIDAndCache(t *testing.T) {
	fa := newFakeAS(t)
	m1, st, g := expiredSetup(t, fa)
	tok, err := m1.Token(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	rotated := storedGrant(t, st)
	if rotated.GrantID != g.GrantID || rotated.AccessToken == g.AccessToken || tok != rotated.AccessToken {
		t.Fatalf("rotation must preserve GrantID: before %q after %q", g.GrantID, rotated.GrantID)
	}
	// Simulate a later rotation elsewhere: same GrantID, new tokens.
	again := rotated.clone()
	again.AccessToken = "rotated-elsewhere"
	_ = st.MemoryTokenStore.Save(context.Background(), again)
	if tok2, err := m1.Token(context.Background()); err != nil || tok2 != tok {
		t.Fatalf("warm token dropped on same-generation rotation: %q, %v", tok2, err)
	}
}

func TestCrossProcessDisconnectEndsCachedToken(t *testing.T) {
	fa := newFakeAS(t)
	g := fa.login(t)
	st := &recordingStore{}
	_ = st.MemoryTokenStore.Save(context.Background(), g)
	m := newManager(t, fa, st, nil)
	if _, err := m.Token(context.Background()); err != nil {
		t.Fatal(err)
	}
	// An unreadable store keeps the cached token (nothing is known).
	st.mu.Lock()
	st.loadErr = errors.New("keychain locked")
	st.mu.Unlock()
	if tok, err := m.Token(context.Background()); err != nil || tok != g.AccessToken {
		t.Fatalf("locked store: %q, %v", tok, err)
	}
	st.mu.Lock()
	st.loadErr = nil
	st.mu.Unlock()
	_ = st.MemoryTokenStore.Delete(context.Background())
	if _, err := m.Token(context.Background()); !errors.Is(err, ErrReauthRequired) {
		t.Fatalf("after another process disconnected: %v", err)
	}
}

func TestHTTPErrorKeepsRetryAfter(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", " 7 ")
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer srv.Close()
	c, err := NewClient(srv.URL+"/mcp", ClientOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err = c.Initialize(ctx)
	var he *HTTPError
	if !errors.As(err, &he) || he.StatusCode != 429 || he.RetryAfter != "7" {
		t.Fatalf("err = %#v", err)
	}
}

// A pinned manager refuses a replaced grant instead of adopting it, while
// still adopting refresh rotations of its own authorization.
func TestPinnedManagerRefusesReplacedGrant(t *testing.T) {
	fa := newFakeAS(t)
	first := fa.login(t)
	st := &MemoryTokenStore{}
	_ = st.Save(context.Background(), first)
	m, err := NewTokenManager(st, TokenManagerOptions{Resource: fa.mcpURL(), HTTPClient: fa.srv.Client(), PinGrantID: true, GrantID: first.GrantID})
	if err != nil {
		t.Fatal(err)
	}
	if tok, err := m.Token(context.Background()); err != nil || tok != first.AccessToken {
		t.Fatalf("Token = %q, %v", tok, err)
	}
	rotated := first.clone()
	rotated.AccessToken = "rotated-same-generation"
	_ = st.Save(context.Background(), rotated)
	if tok, err := m.Token(context.Background()); err != nil || tok != first.AccessToken {
		t.Fatalf("same generation must stay usable: %q, %v", tok, err)
	}

	second := fa.login(t)
	_ = st.Save(context.Background(), second)
	if tok, err := m.Token(context.Background()); !errors.Is(err, ErrGrantReplaced) || tok != "" {
		t.Fatalf("pinned manager adopted the replacement: %q, %v", tok, err)
	}
	if _, err := m.Token(context.Background()); !errors.Is(err, ErrGrantReplaced) {
		t.Fatalf("refusal must be terminal: %v", err)
	}
	if _, err := m.ForceRefresh(context.Background(), first.AccessToken); !errors.Is(err, ErrGrantReplaced) {
		t.Fatalf("ForceRefresh after replacement: %v", err)
	}

	// Pinned to another generation from the start: never loads it.
	m2, _ := NewTokenManager(st, TokenManagerOptions{Resource: fa.mcpURL(), HTTPClient: fa.srv.Client(), PinGrantID: true, GrantID: first.GrantID})
	if _, err := m2.Token(context.Background()); !errors.Is(err, ErrGrantReplaced) {
		t.Fatalf("fresh pinned manager: %v", err)
	}
}

// A pinned manager whose rotated pair could not be saved finds another
// authorization in the store: it reports ErrGrantReplaced (not a generic
// re-auth), for good, revokes only its own orphaned pair and leaves the new
// grant alone.
func TestPinnedPendingRotationMeetsReplacedGrant(t *testing.T) {
	fa := newFakeAS(t)
	g := fa.login(t)
	g.Expiry = time.Now().Add(-time.Minute)
	st := &recordingStore{}
	_ = st.MemoryTokenStore.Save(context.Background(), g)
	m, err := NewTokenManager(st, TokenManagerOptions{Resource: fa.mcpURL(), HTTPClient: fa.srv.Client(), PinGrantID: true, GrantID: g.GrantID})
	if err != nil {
		t.Fatal(err)
	}
	st.failNth = 2 // save 1 = marker, save 2 = rotated pair
	if _, err := m.Token(context.Background()); !errors.Is(err, ErrPersistFailed) {
		t.Fatalf("first Token = %v, want ErrPersistFailed (pair pending)", err)
	}

	other := fa.login(t) // another process signs in again
	_ = st.MemoryTokenStore.Save(context.Background(), other)
	for i := 0; i < 2; i++ {
		if tok, err := m.Token(context.Background()); !errors.Is(err, ErrGrantReplaced) || tok != "" {
			t.Fatalf("call %d: %q, %v; want ErrGrantReplaced", i, tok, err)
		}
	}
	if s := storedGrant(t, st); s.GrantID != other.GrantID || s.AccessToken != other.AccessToken {
		t.Fatalf("the new grant was touched: %+v", s)
	}
	if fa.reused() {
		t.Fatal("stale refresh token was replayed")
	}
}
