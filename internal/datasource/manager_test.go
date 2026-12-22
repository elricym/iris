package datasource

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"iris/internal/i18n"
)

// blockingProvider blocks Connect / Search / InspectTree until its context ends.
type blockingProvider struct {
	baseProvider
	connects atomic.Int32
	searches atomic.Int32
	started  chan string
	lastOpts atomic.Pointer[TreeOptions]
}

func newBlocking() *blockingProvider {
	return &blockingProvider{baseProvider: baseProvider{"fake", Capabilities{Search: true, ReadTree: true}}, started: make(chan string, 16)}
}

func (b *blockingProvider) Connect(ctx context.Context, opts ConnectOptions) (AuthInfo, error) {
	b.connects.Add(1)
	if opts.Method == MethodRESTToken {
		return AuthInfo{Provider: b.id, State: AuthConnected, Method: opts.Method}, nil
	}
	b.started <- "connect"
	<-ctx.Done()
	return AuthInfo{}, ctx.Err()
}

func (b *blockingProvider) Search(ctx context.Context, req SearchRequest) ([]RemoteItem, error) {
	b.searches.Add(1)
	if req.Query == "fast" {
		return nil, nil
	}
	b.started <- "search:" + req.Query
	<-ctx.Done()
	return nil, context.Cause(ctx)
}

func (b *blockingProvider) InspectTree(ctx context.Context, rootID string, opts TreeOptions) (RemoteTree, error) {
	b.lastOpts.Store(&opts)
	return RemoteTree{Root: &TreeNode{Item: RemoteItem{ID: rootID}}}, nil
}

func (b *blockingProvider) FetchPage(context.Context, string) (RemotePage, error) {
	return RemotePage{}, nil
}

func newTestManager(t *testing.T, base context.Context) (*Manager, *blockingProvider) {
	t.Helper()
	reg := NewRegistry()
	p := newBlocking()
	if err := reg.Register(p); err != nil {
		t.Fatal(err)
	}
	return NewManager(base, reg, func(context.Context, string) error { return nil }), p
}

func waitStarted(t *testing.T, p *blockingProvider, want string) {
	t.Helper()
	select {
	case got := <-p.started:
		if got != want {
			t.Fatalf("started %q, want %q", got, want)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("%s did not start", want)
	}
}

func TestManagerCancelAuth(t *testing.T) {
	m, p := newTestManager(t, context.Background())
	if m.CancelAuth("fake") {
		t.Error("nothing to cancel yet")
	}
	done := make(chan error, 1)
	go func() {
		_, err := m.Connect(context.Background(), "fake", MethodMCPOAuth, "")
		done <- err
	}()
	waitStarted(t, p, "connect")
	if !m.CancelAuth("fake") {
		t.Fatal("CancelAuth found no sign-in")
	}
	select {
	case err := <-done:
		var ue *UserError
		if !errors.Is(err, ErrAuthCancelled) || !errors.As(err, &ue) || ue.Msg != i18n.T("已取消连接") {
			t.Fatalf("connect error = %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Connect did not return after CancelAuth")
	}

	// A newer sign-in replaces a pending one.
	first := make(chan error, 1)
	go func() {
		_, err := m.Connect(context.Background(), "fake", "", "")
		first <- err
	}()
	waitStarted(t, p, "connect")
	second := make(chan error, 1)
	go func() {
		_, err := m.Connect(context.Background(), "fake", MethodMCPOAuth, "")
		second <- err
	}()
	waitStarted(t, p, "connect")
	if err := <-first; !errors.Is(err, ErrAuthCancelled) {
		t.Fatalf("superseded sign-in: %v", err)
	}
	m.CancelAuth("fake")
	<-second
}

func TestManagerLatestSearchWins(t *testing.T) {
	m, p := newTestManager(t, context.Background())
	old := make(chan error, 1)
	go func() {
		_, err := m.Search(context.Background(), "fake", "first")
		old <- err
	}()
	waitStarted(t, p, "search:first")
	newer := make(chan error, 1)
	go func() {
		_, err := m.Search(context.Background(), "fake", "second")
		newer <- err
	}()
	waitStarted(t, p, "search:second")
	select {
	case err := <-old:
		if !errors.Is(err, errSuperseded) {
			t.Fatalf("old search: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("old search was not cancelled")
	}
	// A caller-side cancel (the page aborting the MyGo call) also stops it.
	select {
	case <-newer:
		t.Fatal("newer search ended early")
	default:
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := m.Search(ctx, "fake", "third")
		done <- err
	}()
	waitStarted(t, p, "search:third")
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("caller cancel: %v", err)
	}
	<-newer
}

func TestManagerAppShutdownStopsWork(t *testing.T) {
	base, quit := context.WithCancel(context.Background())
	m, p := newTestManager(t, base)
	done := make(chan error, 1)
	go func() {
		_, err := m.Search(context.Background(), "fake", "slow")
		done <- err
	}()
	waitStarted(t, p, "search:slow")
	quit()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("after quit: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("app shutdown did not stop the search")
	}
}

func TestManagerValidation(t *testing.T) {
	m, p := newTestManager(t, context.Background())
	ctx := context.Background()
	i18n.SetLocale("en")
	defer i18n.SetLocale("zh-CN")
	if _, err := m.AuthStatus(ctx, "dropbox"); err == nil || !strings.Contains(err.Error(), "Unknown data source: dropbox") {
		t.Errorf("unknown provider: %v", err)
	}
	if _, err := m.Connect(ctx, "fake", "password", ""); err == nil || !strings.Contains(err.Error(), "Unsupported connection method") {
		t.Errorf("bad method: %v", err)
	}
	if info, err := m.Connect(ctx, "fake", MethodRESTToken, "tok"); err != nil || info.Method != MethodRESTToken {
		t.Errorf("rest connect: %+v %v", info, err)
	}
	items, err := m.Search(ctx, "fake", "   ")
	if err != nil || items == nil || len(items) != 0 || p.searches.Load() != 0 {
		t.Errorf("blank query should not reach the provider: %v %v %d", items, err, p.searches.Load())
	}
	if items, err := m.Search(ctx, "fake", "fast"); err != nil || items == nil {
		t.Errorf("nil results must become an empty list: %v %v", items, err)
	}
	if _, err := m.InspectTree(ctx, "fake", " ", 3); err == nil {
		t.Error("empty root accepted")
	}
	if _, err := m.InspectTree(ctx, "fake", "abc", 0); err != nil {
		t.Fatal(err)
	}
	if got := p.lastOpts.Load(); got.MaxDepth != DefaultTreeMaxDepth || got.MaxNodes != DefaultTreeMaxNodes {
		t.Errorf("tree options not normalized: %+v", got)
	}
	if _, err := m.InspectTree(ctx, "fake", "abc", 2); err != nil || p.lastOpts.Load().MaxDepth != 2 {
		t.Errorf("maxDepth not passed through: %+v", p.lastOpts.Load())
	}

	noBrowser := NewManager(ctx, m.reg, nil)
	if _, err := noBrowser.Connect(ctx, "fake", MethodMCPOAuth, ""); err == nil {
		t.Error("OAuth without a browser opener accepted")
	}
	if res, err := m.Disconnect(ctx, "fake"); err != nil || !res.LocalCleared {
		t.Errorf("disconnect: %+v %v", res, err)
	}
}

func TestManagerNeverStartsSignInForCancelledCaller(t *testing.T) {
	m, p := newTestManager(t, context.Background())
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := m.Connect(ctx, "fake", MethodRESTToken, "tok"); !errors.Is(err, context.Canceled) {
		t.Fatalf("pre-cancelled connect: %v", err)
	}
	if p.connects.Load() != 0 {
		t.Fatal("provider Connect was called for a cancelled caller")
	}
}
