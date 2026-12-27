package notion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"iris/internal/datasource"
	"iris/internal/mcpclient"
)

func storedREST(t *testing.T, s datasource.CredentialStore) string {
	t.Helper()
	data, err := s.Get(restCredentialKey)
	if err != nil {
		return ""
	}
	var sec restSecret
	_ = json.Unmarshal(data, &sec)
	return sec.Token
}

func storedGrant(t *testing.T, s datasource.CredentialStore, locks string) *mcpclient.Grant {
	t.Helper()
	g, err := datasource.GrantStore{Store: s, Key: mcpCredentialKey, LockDir: locks}.Load(context.Background())
	if err != nil {
		return nil
	}
	return g
}

// grantNamed returns a grant for the fake server with its own tokens and
// authorization generation.
func grantNamed(f *fakeNotion, name string) *mcpclient.Grant {
	g := f.testGrant()
	g.GrantID = "gen-" + name
	g.AccessToken = "access-" + name
	g.RefreshToken = "refresh-" + name
	return g
}

// (a) REST A → REST B: a failure before the switch leaves A connected.
func TestRESTReconnectFailureKeepsPreviousToken(t *testing.T) {
	r := newRESTFake(t)
	r.tokens[tokenA], r.tokens[tokenB] = "Workspace A", "Workspace B"
	ctx := context.Background()

	t.Run("active record cannot be written", func(t *testing.T) {
		// A stored before the active record existed: B needs the record written.
		store := newFaultyStore()
		data, _ := json.Marshal(restSecret{Token: tokenA})
		_ = store.Set(restCredentialKey, data)
		locks := realTempDir(t)
		p := twin(t, r.f, store, locks)
		store.setFault(activeKey, false, true)
		if _, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenB}); !errors.Is(err, datasource.ErrKeychainDenied) {
			t.Fatalf("want the record failure, got %v", err)
		}
		if got := storedREST(t, store); got != tokenA {
			t.Fatal("token A was not restored")
		}
		store.setFault(activeKey, false, false)
		if st, _ := twin(t, r.f, store, locks).AuthStatus(ctx); st.WorkspaceName != "Workspace A" || st.State != datasource.AuthConnected {
			t.Fatalf("A not connected after the failed switch: %+v", st)
		}
	})

	t.Run("new token cannot be stored", func(t *testing.T) {
		store := newFaultyStore()
		locks := realTempDir(t)
		p := twin(t, r.f, store, locks)
		if _, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
			t.Fatal(err)
		}
		store.setFault(restCredentialKey, false, true)
		if _, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenB}); err == nil {
			t.Fatal("expected the store failure")
		}
		store.setFault(restCredentialKey, false, false)
		if storedREST(t, store) != tokenA || activeMethod(t, store) != "rest-token" {
			t.Fatal("A disturbed by a failed reconnect")
		}
		if st, _ := p.AuthStatus(ctx); st.WorkspaceName != "Workspace A" {
			t.Fatalf("status = %+v", st)
		}
	})

	t.Run("success replaces A without rewriting the record", func(t *testing.T) {
		store := newFaultyStore()
		p := twin(t, r.f, store, realTempDir(t))
		if _, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
			t.Fatal(err)
		}
		store.setFault(activeKey, false, true) // the record is already "rest-token"
		info, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenB})
		if err != nil || info.WorkspaceName != "Workspace B" || storedREST(t, store) != tokenB {
			t.Fatalf("same-method reconnect: %+v, %v", info, err)
		}
	})
}

// (b) OAuth A → OAuth B: A is revoked only after B is committed; a failure
// restores A and revokes B instead.
func TestOAuthReconnectRevokesOldOnlyAfterCommit(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	ctx := context.Background()
	setup := func(t *testing.T, withRecord bool) (*faultyStore, string, *Provider, *mcpclient.Grant, *mcpclient.Grant) {
		store := newFaultyStore()
		locks := realTempDir(t)
		a, b := grantNamed(f, "A"+t.Name()), grantNamed(f, "B"+t.Name())
		if err := (datasource.GrantStore{Store: store, Key: mcpCredentialKey, LockDir: locks}).Save(ctx, a); err != nil {
			t.Fatal(err)
		}
		if withRecord {
			_ = setActive(store, datasource.MethodMCPOAuth)
		}
		p := twin(t, f, store, locks, func(o *Options) {
			o.Login = func(context.Context, *mcpclient.OAuthConfig) (*mcpclient.Grant, error) { return b, nil }
		})
		return store, locks, p, a, b
	}
	connect := func(p *Provider) (datasource.AuthInfo, error) {
		return p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: noBrowser})
	}

	t.Run("saving B fails", func(t *testing.T) {
		store, locks, p, a, b := setup(t, true)
		store.setFault(mcpCredentialKey, false, true)
		if _, err := connect(p); err == nil {
			t.Fatal("expected the save failure")
		}
		store.setFault(mcpCredentialKey, false, false)
		if g := storedGrant(t, store, locks); g == nil || g.GrantID != a.GrantID {
			t.Fatalf("A lost: %+v", g)
		}
		if f.wasRevoked(a.AccessToken) || f.wasRevoked(a.RefreshToken) {
			t.Fatal("A was revoked although B never got committed")
		}
		if !f.wasRevoked(b.AccessToken) && !f.wasRevoked(b.RefreshToken) {
			t.Fatal("the uncommitted grant B must be revoked")
		}
	})

	t.Run("active record cannot be written", func(t *testing.T) {
		store, locks, p, a, b := setup(t, false) // no record yet: the switch must write one
		store.setFault(activeKey, false, true)
		if _, err := connect(p); !errors.Is(err, datasource.ErrKeychainDenied) {
			t.Fatalf("want the record failure, got %v", err)
		}
		if g := storedGrant(t, store, locks); g == nil || g.GrantID != a.GrantID {
			t.Fatalf("A not restored: %+v", g)
		}
		if f.wasRevoked(a.AccessToken) || f.wasRevoked(a.RefreshToken) {
			t.Fatal("A was revoked")
		}
		if !f.wasRevoked(b.AccessToken) && !f.wasRevoked(b.RefreshToken) {
			t.Fatal("B must be revoked")
		}
	})

	t.Run("success revokes A afterwards", func(t *testing.T) {
		store, locks, p, a, b := setup(t, true)
		info, err := connect(p)
		if err != nil || info.State != datasource.AuthConnected {
			t.Fatalf("connect: %+v, %v", info, err)
		}
		if g := storedGrant(t, store, locks); g == nil || g.GrantID != b.GrantID {
			t.Fatalf("B not stored: %+v", g)
		}
		if !f.wasRevoked(a.AccessToken) && !f.wasRevoked(a.RefreshToken) {
			t.Fatal("A must be revoked once B is committed")
		}
		if f.wasRevoked(b.AccessToken) || f.wasRevoked(b.RefreshToken) {
			t.Fatal("B must stay valid")
		}
	})
}

// Another process replaces grant A with B while a subtree is being read: the
// traversal aborts instead of continuing (and mixing results) under B.
func TestGrantReplacedMidInspectAborts(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	store := newMemStore()
	locks := realTempDir(t)
	gs := datasource.GrantStore{Store: store, Key: mcpCredentialKey, LockDir: locks}
	a, b := grantNamed(f, "A"), grantNamed(f, "B")
	if err := gs.Save(context.Background(), a); err != nil {
		t.Fatal(err)
	}
	_ = setActive(store, datasource.MethodMCPOAuth)

	// root → six children, each pointing at one shared grandchild (a third
	// level); the first fetch of the second child swaps the grant to B.
	root, grandchild := nid(1), nid(100)
	var swapped atomic.Bool
	f.tool(toolFetch, func(args map[string]any) map[string]any {
		id, _ := NormalizeID(fmt.Sprint(args["id"]))
		var kids []string
		switch id {
		case root:
			for i := 2; i <= 7; i++ {
				kids = append(kids, fmt.Sprintf("<page url=\"https://www.notion.so/%s\">Child %d</page>", nid(i), i))
			}
		case grandchild:
		default:
			if id == nid(3) && swapped.CompareAndSwap(false, true) {
				if err := gs.Save(context.Background(), b); err != nil {
					t.Error(err)
				}
			}
			kids = append(kids, fmt.Sprintf("<page url=\"https://www.notion.so/%s\">Grandchild</page>", grandchild))
		}
		return fetchDoc(id, "Page "+id[28:], strings.Join(kids, "\n"))
	})
	p := twin(t, f, store, locks)
	if _, err := p.AuthStatus(context.Background()); err != nil {
		t.Fatal(err)
	}
	before := len(f.bearerLog())
	tree, err := p.InspectTree(context.Background(), root, datasource.TreeOptions{})
	if !errors.Is(err, mcpclient.ErrGrantReplaced) || tree.Root != nil {
		t.Fatalf("want an aborted traversal, got tree=%v err=%v", tree.Root != nil, err)
	}
	// The HTTP client can return on cancellation before the fake server's
	// handler has finished recording the aborted request. Drain those handlers
	// before taking the baseline for the replacement session.
	f.waitIdle()
	for _, bearer := range f.bearerLog()[before:] {
		if bearer == b.AccessToken {
			t.Fatal("a request of the A traversal was sent with B's token")
		}
	}
	// The next call opens a fresh session for B and revalidates.
	listed := f.count("tools/list")
	before = len(f.bearerLog())
	if _, err := p.InspectTree(context.Background(), root, datasource.TreeOptions{MaxDepth: 1}); err != nil {
		t.Fatalf("fresh session for B: %v", err)
	}
	if f.count("tools/list") != listed+1 {
		t.Fatal("B was not revalidated")
	}
	for _, bearer := range f.bearerLog()[before:] {
		if bearer != b.AccessToken {
			t.Fatalf("B session sent %q", bearer)
		}
	}
}

// A server echoing a token in the error *code* field (REST and OAuth): codes
// are allow-listed, so the token never survives.
func TestEchoedTokenInErrorCodeIsDropped(t *testing.T) {
	const lower = "ntn_abcdefghijklmnopqrstuvwxyz0123"
	r := newRESTFake(t)
	r.tokens[tokenA] = "Acme"
	p := twin(t, r.f, newMemStore(), realTempDir(t))
	if _, err := p.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodRESTToken, Token: tokenA}); err != nil {
		t.Fatal(err)
	}
	for _, status := range []int{400, 401, 404, 500} {
		r.f.replace(func(w http.ResponseWriter, req *http.Request) {
			tok := strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer ")
			writeJSON(w, status, map[string]any{"object": "error", "status": status, "code": strings.ToLower(tok), "message": "x"})
		})
		_, err := p.Search(context.Background(), datasource.SearchRequest{Query: "q"})
		if err == nil {
			t.Fatalf("HTTP %d: expected an error", status)
		}
		assertNoSecret(t, err, tokenA)
		r.f.replace(func(w http.ResponseWriter, req *http.Request) {
			writeJSON(w, status, map[string]any{"object": "error", "code": lower})
		})
		_, err = p.Search(context.Background(), datasource.SearchRequest{Query: "q"})
		assertNoSecret(t, err, lower)
	}

	p2 := twin(t, r.f, newMemStore(), realTempDir(t), func(o *Options) {
		o.Login = func(context.Context, *mcpclient.OAuthConfig) (*mcpclient.Grant, error) {
			return nil, &mcpclient.OAuthError{StatusCode: 400, Code: lower, Description: "x"}
		}
	})
	_, err := p2.Connect(context.Background(), datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: noBrowser})
	if err == nil {
		t.Fatal("expected the OAuth error")
	}
	assertNoSecret(t, err, lower)
	var ae *apiError
	if !errors.As(err, &ae) || ae.Status != 400 || ae.Code != "" {
		t.Fatalf("status kept, unknown code dropped: %#v", ae)
	}

	// Known codes still survive.
	if safeCode("object_not_found") != "object_not_found" || safeCode("invalid_grant") != "invalid_grant" || safeCode(lower) != "" || safeCode("OBJECT_NOT_FOUND") != "" {
		t.Fatal("allow-list mismatch")
	}
}

// lockProbeStore records, for every grant / active-record access made while
// probing is on, whether the grant lock was held by someone else (the
// reconnect) at that moment.
type lockProbeStore struct {
	*faultyStore
	locks   string
	probing atomic.Bool
	mu      sync.Mutex
	free    []string // accesses that found the grant lock free
	checked int
}

func (s *lockProbeStore) probe(op string, k datasource.CredentialKey) {
	if !s.probing.Load() || (k != mcpCredentialKey && k != activeKey) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	unlock, err := datasource.CredentialLocker(s.locks, mcpCredentialKey).Lock(ctx)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.checked++
	if err == nil {
		unlock()
		s.free = append(s.free, op+" "+k.Account)
	}
}

func (s *lockProbeStore) Get(k datasource.CredentialKey) ([]byte, error) {
	s.probe("get", k)
	return s.faultyStore.Get(k)
}

func (s *lockProbeStore) Set(k datasource.CredentialKey, v []byte) error {
	s.probe("set", k)
	return s.faultyStore.Set(k, v)
}

// A concurrent refresh takes the grant lock; the OAuth A → B reconnect holds
// that same lock from reading A through writing B, the active record and any
// rollback, so no refresh can slip in between.
func TestOAuthReconnectHoldsGrantLock(t *testing.T) {
	f := newFakeNotion(t)
	f.defaultTools()
	ctx := context.Background()
	for _, fail := range []bool{false, true} {
		t.Run(fmt.Sprintf("record write fails=%v", fail), func(t *testing.T) {
			locks := realTempDir(t)
			store := &lockProbeStore{faultyStore: newFaultyStore(), locks: locks}
			a, b := grantNamed(f, "A-lock"), grantNamed(f, "B-lock")
			if err := (datasource.GrantStore{Store: store, Key: mcpCredentialKey, LockDir: locks}).Save(ctx, a); err != nil {
				t.Fatal(err)
			}
			if !fail {
				_ = setActive(store, datasource.MethodRESTToken) // forces a record write on success too
			}
			store.setFault(activeKey, false, fail)
			p := twin(t, f, store, locks, func(o *Options) {
				o.Login = func(context.Context, *mcpclient.OAuthConfig) (*mcpclient.Grant, error) { return b, nil }
				o.beforeCommit = func(context.Context) { store.probing.Store(true) }
			})
			_, err := p.Connect(ctx, datasource.ConnectOptions{Method: datasource.MethodMCPOAuth, OpenBrowser: noBrowser})
			store.probing.Store(false)
			if fail != (err != nil) {
				t.Fatalf("connect err = %v", err)
			}
			store.mu.Lock()
			checked, free := store.checked, store.free
			store.mu.Unlock()
			// snapshot get(active), get(mcp), set(mcp B), set(active) [+ set(mcp A) on rollback]
			if checked < 4 || len(free) != 0 {
				t.Fatalf("grant lock not held across the switch: %d accesses, free during %v", checked, free)
			}
			// Released afterwards: a refresh can proceed.
			lctx, cancel := context.WithTimeout(ctx, time.Second)
			defer cancel()
			unlock, err := datasource.CredentialLocker(locks, mcpCredentialKey).Lock(lctx)
			if err != nil {
				t.Fatalf("grant lock still held after Connect: %v", err)
			}
			unlock()
			want := b.GrantID
			if fail {
				want = a.GrantID
			}
			if g := storedGrant(t, store, locks); g == nil || g.GrantID != want {
				t.Fatalf("stored grant = %+v, want %s", g, want)
			}
		})
	}
}
