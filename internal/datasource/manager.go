package datasource

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"iris/internal/i18n"
)

// Connection methods accepted by Manager.Connect.
const (
	MethodMCPOAuth     = "mcp-oauth"
	MethodRESTToken    = "rest-token"
	MethodGooglePicker = "google-picker"
	MethodGoogleOAuth  = "google-oauth"
)

// Time budgets for the operations the UI waits on.
const (
	statusTimeout  = 20 * time.Second
	connectTimeout = 6 * time.Minute // covers the 5-minute browser sign-in
	searchTimeout  = 45 * time.Second
	inspectTimeout = 4 * time.Minute
	disconnectTO   = 30 * time.Second
	maxQueryRunes  = 500
	searchLimit    = 25
)

// ErrAuthCancelled is returned by Connect when CancelAuth (or a newer Connect)
// stopped the sign-in.
var ErrAuthCancelled = errors.New("datasource: sign-in cancelled")

// Manager is the application-facing entry point to the registered providers.
// Every operation runs under both the caller's context (a MyGo call, which the
// page can abort) and the manager's base context (the app lifetime), so
// quitting Iris stops in-flight sign-ins and requests.
//
// Only one sign-in per provider runs at a time, and a newer search or tree
// inspection for a provider cancels the previous one: the UI only ever shows
// the latest answer.
type Manager struct {
	base        context.Context
	reg         *Registry
	openBrowser func(ctx context.Context, url string) error

	mu      sync.Mutex
	auth    map[string]*flight
	latest  map[string]*flight
	counter uint64
}

type flight struct {
	id     uint64
	cancel context.CancelCauseFunc
}

// NewManager returns a manager. openBrowser opens OAuth consent pages (the
// app's external browser helper).
func NewManager(base context.Context, reg *Registry, openBrowser func(ctx context.Context, url string) error) *Manager {
	if base == nil {
		base = context.Background()
	}
	return &Manager{base: base, reg: reg, openBrowser: openBrowser, auth: map[string]*flight{}, latest: map[string]*flight{}}
}

// scoped derives a context cancelled by the caller, the app, or the timeout.
func (m *Manager) scoped(ctx context.Context, timeout time.Duration) (context.Context, context.CancelCauseFunc, func()) {
	if ctx == nil {
		ctx = context.Background()
	}
	c, cancel := context.WithCancelCause(ctx)
	stop := context.AfterFunc(m.base, func() { cancel(context.Cause(m.base)) })
	tc, tcancel := context.WithTimeout(c, timeout)
	return tc, cancel, func() {
		tcancel()
		stop()
		cancel(nil)
	}
}

func (m *Manager) provider(id string) (Provider, error) {
	if p, ok := m.reg.Get(id); ok {
		return p, nil
	}
	return nil, fmt.Errorf(i18n.T("未知的数据源：%s"), id)
}

// AuthStatus reports the provider's connection state.
func (m *Manager) AuthStatus(ctx context.Context, providerID string) (AuthInfo, error) {
	p, err := m.provider(providerID)
	if err != nil {
		return AuthInfo{}, err
	}
	ctx, _, done := m.scoped(ctx, statusTimeout)
	defer done()
	return p.AuthStatus(ctx)
}

// Connect signs in with method ("mcp-oauth" opens the browser; "rest-token"
// validates and stores token). A newer Connect for the same provider cancels
// the previous one.
func (m *Manager) Connect(ctx context.Context, providerID, method, token string) (AuthInfo, error) {
	p, err := m.provider(providerID)
	if err != nil {
		return AuthInfo{}, err
	}
	switch method {
	case "":
		method = MethodMCPOAuth
	case MethodMCPOAuth, MethodRESTToken, MethodGooglePicker, MethodGoogleOAuth:
	default:
		return AuthInfo{}, fmt.Errorf(i18n.T("不支持的连接方式：%s"), method)
	}
	needsBrowser := method == MethodMCPOAuth || method == MethodGooglePicker || method == MethodGoogleOAuth
	if needsBrowser && m.openBrowser == nil {
		return AuthInfo{}, errors.New(i18n.T("无法打开浏览器完成授权"))
	}
	ctx, cancel, done := m.scoped(ctx, connectTimeout)
	defer done()
	f := m.begin(m.auth, providerID, cancel, ErrAuthCancelled)
	defer m.end(m.auth, providerID, f)
	cancelled := func() error {
		if errors.Is(context.Cause(ctx), ErrAuthCancelled) {
			return &UserError{Msg: i18n.T("已取消连接"), Err: ErrAuthCancelled}
		}
		return ctx.Err()
	}
	// Never start a sign-in for a caller that is already gone.
	if ctx.Err() != nil {
		return AuthInfo{}, cancelled()
	}
	info, err := p.Connect(ctx, ConnectOptions{Method: method, Token: token, OpenBrowser: m.openBrowser})
	if err != nil {
		if ctx.Err() != nil {
			return AuthInfo{}, cancelled()
		}
		return AuthInfo{}, err
	}
	// A nil error means the provider committed the credentials before the
	// cancel landed (providers check ctx under their commit lock), so the
	// connection is real and is reported as such.
	return info, nil
}

// UserError carries a localized, secret-free message for the UI while keeping
// the underlying error for errors.Is / errors.As.
type UserError struct {
	Msg string
	Err error
}

func (e *UserError) Error() string { return e.Msg }
func (e *UserError) Unwrap() error { return e.Err }

// CancelAuth stops an in-flight sign-in. It reports whether one was running.
func (m *Manager) CancelAuth(providerID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	f := m.auth[providerID]
	if f == nil {
		return false
	}
	f.cancel(ErrAuthCancelled)
	delete(m.auth, providerID)
	return true
}

// Disconnect clears the provider's stored credentials (revoking them remotely
// where the provider supports it). A pending sign-in is cancelled first.
func (m *Manager) Disconnect(ctx context.Context, providerID string) (DisconnectResult, error) {
	p, err := m.provider(providerID)
	if err != nil {
		return DisconnectResult{}, err
	}
	m.CancelAuth(providerID)
	ctx, _, done := m.scoped(ctx, disconnectTO)
	defer done()
	return p.Disconnect(ctx)
}

// Search runs a query; a newer Search for the provider cancels this one.
func (m *Manager) Search(ctx context.Context, providerID, query string) ([]RemoteItem, error) {
	p, err := m.provider(providerID)
	if err != nil {
		return nil, err
	}
	s, err := Capability[Searcher](p)
	if err != nil {
		return nil, errors.New(i18n.T("该数据源不支持搜索"))
	}
	query = strings.TrimSpace(query)
	if query == "" {
		return []RemoteItem{}, nil
	}
	if utf8.RuneCountInString(query) > maxQueryRunes {
		query = string([]rune(query)[:maxQueryRunes])
	}
	ctx, cancel, done := m.scoped(ctx, searchTimeout)
	defer done()
	f := m.begin(m.latest, providerID+"\x00search", cancel, errSuperseded)
	defer m.end(m.latest, providerID+"\x00search", f)
	items, err := s.Search(ctx, SearchRequest{Query: query, Limit: searchLimit})
	if err != nil {
		return nil, err
	}
	if items == nil {
		items = []RemoteItem{}
	}
	return items, nil
}

// InspectTree explores the subtree under rootID down to maxDepth levels
// (DefaultTreeMaxDepth when <= 0). A newer call for the provider cancels this one.
func (m *Manager) InspectTree(ctx context.Context, providerID, rootID string, maxDepth int) (RemoteTree, error) {
	p, err := m.provider(providerID)
	if err != nil {
		return RemoteTree{}, err
	}
	tr, err := Capability[TreeReader](p)
	if err != nil {
		return RemoteTree{}, errors.New(i18n.T("该数据源不支持子树预览"))
	}
	rootID = strings.TrimSpace(rootID)
	if rootID == "" {
		return RemoteTree{}, errors.New(i18n.T("缺少页面 ID"))
	}
	ctx, cancel, done := m.scoped(ctx, inspectTimeout)
	defer done()
	f := m.begin(m.latest, providerID+"\x00inspect", cancel, errSuperseded)
	defer m.end(m.latest, providerID+"\x00inspect", f)
	return tr.InspectTree(ctx, rootID, TreeOptions{MaxDepth: maxDepth}.Normalized())
}

// errSuperseded is the cancel cause for an operation replaced by a newer one.
var errSuperseded = errors.New("datasource: superseded by a newer request")

func (m *Manager) begin(table map[string]*flight, key string, cancel context.CancelCauseFunc, cause error) *flight {
	m.mu.Lock()
	defer m.mu.Unlock()
	if prev := table[key]; prev != nil {
		prev.cancel(cause)
	}
	m.counter++
	f := &flight{id: m.counter, cancel: cancel}
	table[key] = f
	return f
}

func (m *Manager) end(table map[string]*flight, key string, f *flight) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cur := table[key]; cur != nil && cur.id == f.id {
		delete(table, key)
	}
}
