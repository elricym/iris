package notion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"iris/internal/datasource"
	"iris/internal/i18n"
)

// Library is the read-only Notion mirror behind Iris's sidebar: a lazily
// expanded tree and cached Markdown pages (see cache.go), kept fresh by an
// incremental background sync.
//
// The sync never crawls the workspace. Each run refreshes the root listing,
// then re-reads only nodes the user already expanded or read, skipping roots
// whose edit time did not change, oldest first and at most MaxRefreshPerSync
// per run, all through the connection's shared rate limiter.
//
// Every result is tagged with the cache scope it was fetched under; results
// that arrive after the account changed or Notion was disconnected are
// dropped, so pages of one account never show up under another.
type Library struct {
	p     *Provider
	opts  LibraryOptions
	cache *diskCache
	base  context.Context

	// persistMu orders index writes (marshal and write happen under it).
	persistMu sync.Mutex

	mu          sync.Mutex
	started     bool
	scope       string // "" when disconnected or not yet resolved
	method      string
	idx         *cacheIndex
	gen         uint64 // bumped whenever the scope changes
	resolved    bool
	syncing     bool
	syncDone    chan struct{}
	syncCancel  context.CancelFunc
	lastError   string
	needsReauth bool
	loopCancel  context.CancelFunc
	loopID      uint64
	kick        chan struct{}
}

// LibraryOptions configures a Library. Zero values select the defaults.
type LibraryOptions struct {
	// Dir is the cache root (default ~/.iris/sources/notion).
	Dir string
	// Interval is the background sync period (default 15 minutes).
	Interval time.Duration
	// InitialDelay is the wait before the first background sync after the
	// loop starts (default 20 seconds).
	InitialDelay time.Duration
	// SyncTimeout bounds one sync run (default 10 minutes).
	SyncTimeout time.Duration
	// MaxRefreshPerSync caps the nodes re-read per run (default 60).
	MaxRefreshPerSync int
	// OnChange receives sync transitions and cache updates.
	OnChange func(datasource.NotionSyncEvent)
	Now      func() time.Time
}

// DefaultSyncInterval is the background sync period.
const DefaultSyncInterval = 15 * time.Minute

const (
	maxCachedNodes     = 5000
	maxChildrenPerNode = 500
	stateTimeout       = 20 * time.Second
	expandTimeout      = 90 * time.Second
	readTimeout        = 2 * time.Minute
)

// errStale marks a result fetched for a scope that is no longer active.
var errStale = errors.New("notion: result belongs to a replaced connection")

// NewLibrary returns a library on top of p. base is the app lifetime: when it
// ends, syncs and the background loop stop.
func NewLibrary(base context.Context, p *Provider, opts LibraryOptions) (*Library, error) {
	if base == nil {
		base = context.Background()
	}
	if opts.Dir == "" {
		dir, err := DefaultCacheDir()
		if err != nil {
			return nil, err
		}
		opts.Dir = dir
	}
	if opts.Interval <= 0 {
		opts.Interval = DefaultSyncInterval
	}
	if opts.InitialDelay <= 0 {
		opts.InitialDelay = 20 * time.Second
	}
	if opts.SyncTimeout <= 0 {
		opts.SyncTimeout = 10 * time.Minute
	}
	if opts.MaxRefreshPerSync <= 0 {
		opts.MaxRefreshPerSync = 60
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Library{p: p, opts: opts, cache: &diskCache{root: opts.Dir}, base: base, kick: make(chan struct{}, 1)}, nil
}

// Start enables the background sync: if Notion is connected, the loop starts
// now; otherwise it starts on the next connect. Calling it twice is a no-op.
func (l *Library) Start() {
	l.mu.Lock()
	if l.started {
		l.mu.Unlock()
		return
	}
	l.started = true
	l.mu.Unlock()
	go func() {
		ctx, cancel := context.WithTimeout(l.base, stateTimeout)
		defer cancel()
		if l.resolveScope(ctx) == nil {
			l.ensureLoop()
		}
	}()
}

// Pause stops background work without deleting credentials, mounts or cached pages.
func (l *Library) Pause() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.started = false
	if l.loopCancel != nil {
		l.loopCancel()
		l.loopCancel = nil
	}
	if l.syncCancel != nil {
		l.syncCancel()
	}
}

// OnConnected adopts a new connection (its scope) and syncs right away.
func (l *Library) OnConnected() {
	ctx, cancel := context.WithTimeout(l.base, stateTimeout)
	defer cancel()
	if l.resolveScope(ctx) == nil {
		l.ensureLoop()
		l.Kick()
	}
}

// OnDisconnected stops syncing and deletes every cached page.
func (l *Library) OnDisconnected() { l.dropScope() }

// Kick requests a background sync as soon as possible.
func (l *Library) Kick() {
	select {
	case l.kick <- struct{}{}:
	default:
	}
}

// scoped derives a context ended by the caller, the app or the timeout.
func (l *Library) scoped(ctx context.Context, timeout time.Duration) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	c, cancel := context.WithTimeout(ctx, timeout)
	stop := context.AfterFunc(l.base, cancel)
	return c, func() {
		stop()
		cancel()
	}
}

// ---- scope ----

// resolveScope follows the active credential: a new one switches to (and
// loads) its cache scope, none drops and deletes the cache. Only the
// credential store is read, so the cached tree stays usable offline.
func (l *Library) resolveScope(ctx context.Context) error {
	scope, method, err := l.p.activeScope(ctx)
	switch {
	case errors.Is(err, ErrNotConnected):
		l.dropScope()
		return err
	case err != nil:
		return err
	}
	l.useScope(scope, method)
	return nil
}

func (l *Library) useScope(scope, method string) {
	l.mu.Lock()
	l.resolved = true
	if l.scope == scope {
		l.method = method
		l.mu.Unlock()
		return
	}
	l.gen++
	if l.syncCancel != nil {
		l.syncCancel()
	}
	switched := l.scope != ""
	idx, err := l.cache.load(scope)
	l.scope, l.method, l.idx = scope, method, idx
	l.lastError, l.needsReauth = "", false
	if err != nil {
		l.lastError = cacheErrorText(err)
	}
	started := l.started
	l.mu.Unlock()
	_ = l.cache.removeScopesExcept(scope)
	if started {
		l.ensureLoop()
		if switched {
			l.Kick()
		}
	}
	l.emit(datasource.NotionSyncUpdated)
}

func (l *Library) dropScope() {
	l.mu.Lock()
	had := l.scope != "" || !l.resolved
	l.resolved = true
	if had {
		l.gen++
		if l.syncCancel != nil {
			l.syncCancel()
		}
		if l.loopCancel != nil {
			l.loopCancel()
			l.loopCancel = nil
		}
		l.scope, l.method, l.idx = "", "", nil
		l.lastError, l.needsReauth = "", false
	}
	l.mu.Unlock()
	if had {
		_ = l.cache.removeScopesExcept("")
		l.emit(datasource.NotionSyncDisconnected)
	}
}

func staleErr() error {
	return userErr(errStale, i18n.T("Notion 连接已更换，请重试"))
}

func cacheErrorText(err error) string {
	return fmt.Sprintf(i18n.T("无法使用 Notion 本地缓存：%v"), err)
}

// ---- state ----

// State returns the sidebar state from the cache, without contacting Notion.
func (l *Library) State(ctx context.Context) (datasource.NotionSidebarState, error) {
	ctx, done := l.scoped(ctx, stateTimeout)
	defer done()
	if err := l.resolveScope(ctx); err != nil && !errors.Is(err, ErrNotConnected) {
		st := l.snapshot()
		st.LastError = friendly(err).Error()
		return st, nil
	}
	return l.snapshot(), nil
}

func (l *Library) snapshot() datasource.NotionSidebarState {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.snapshotLocked()
}

func (l *Library) snapshotLocked() datasource.NotionSidebarState {
	st := datasource.NotionSidebarState{
		Connected:       l.scope != "",
		ScopeKey:        uiScopeKey(l.scope),
		NeedsReauth:     l.needsReauth,
		Method:          l.method,
		Syncing:         l.syncing,
		LastError:       l.lastError,
		RootIDs:         []string{},
		Mounts:          []datasource.NotionMount{},
		Nodes:           map[string]datasource.NotionNode{},
		IntervalMinutes: int(l.opts.Interval / time.Minute),
	}
	if l.idx == nil {
		return st
	}
	if info, ok := l.p.knownInfo(l.scope); ok {
		st.WorkspaceName, st.AccountLabel = info.WorkspaceName, info.AccountLabel
	} else {
		st.WorkspaceName, st.AccountLabel = l.idx.WorkspaceName, l.idx.AccountLabel
	}
	st.LastSyncedAt, st.RootsLoaded = l.idx.LastSyncedAt, true
	st.RootIDs = append(st.RootIDs, l.visibleRoots()...)
	st.Mounts = append([]datasource.NotionMount{}, l.idx.Mounts...)
	for id, n := range l.idx.Nodes {
		node := n.NotionNode
		node.ChildIDs = append([]string(nil), n.ChildIDs...)
		st.Nodes[id] = node
	}
	return st
}

// visibleRoots drops mounts that are also shown inside another loaded node
// (an entry mounted on its own whose whole database is mounted too).
func (l *Library) visibleRoots() []string {
	nested := map[string]bool{}
	for _, n := range l.idx.Nodes {
		if n.ChildrenLoaded {
			for _, c := range n.ChildIDs {
				nested[c] = true
			}
		}
	}
	out := make([]string, 0, len(l.idx.RootIDs))
	for _, id := range l.idx.RootIDs {
		if n := l.idx.Nodes[id]; n != nil && !nested[id] {
			out = append(out, id)
		}
	}
	return out
}

func (l *Library) emit(kind string) {
	if l.opts.OnChange == nil {
		return
	}
	st := l.snapshot()
	l.opts.OnChange(datasource.NotionSyncEvent{Kind: kind, ScopeKey: st.ScopeKey, State: st})
}

// uiScopeKey is the opaque connection key shown to the UI: derived from the
// cache scope (itself a hash of the credential fingerprint), never reversible
// to a credential.
func uiScopeKey(scope string) string {
	if scope == "" {
		return ""
	}
	return fingerprint("iris-sidebar-ui", scope)[:16]
}

// persist writes the index. Marshal and write happen under persistMu so
// writes land in the order the snapshots were taken.
func (l *Library) persist() {
	l.persistMu.Lock()
	defer l.persistMu.Unlock()
	l.mu.Lock()
	scope := l.scope
	if l.idx == nil || scope == "" {
		l.mu.Unlock()
		return
	}
	data, err := json.Marshal(l.idx)
	l.mu.Unlock()
	if err == nil {
		err = l.cache.save(scope, data)
	}
	if err != nil {
		l.mu.Lock()
		if l.scope == scope {
			l.lastError = cacheErrorText(err)
		}
		l.mu.Unlock()
	}
}

// ---- tree mutations (caller holds l.mu) ----

func (l *Library) ensureNode(id string) *cacheNode {
	n := l.idx.Nodes[id]
	if n == nil {
		if len(l.idx.Nodes) >= maxCachedNodes {
			return nil
		}
		n = &cacheNode{NotionNode: datasource.NotionNode{ID: id, Kind: kindPage, HasChildren: true, URL: PageURL(id)}}
		l.idx.Nodes[id] = n
	}
	return n
}

func mergeMeta(n *cacheNode, it datasource.RemoteItem) {
	if t := strings.TrimSpace(it.Title); t != "" {
		n.Title = t
	}
	if it.Kind == kindDatabase || it.Kind == kindPage {
		n.Kind = it.Kind
	}
	if it.URL != "" {
		n.URL = cleanURL(it.URL, n.ID)
	}
	if n.Kind == kindDatabase && !n.ChildrenLoaded {
		// A database is a container: expanding it lists its entries.
		n.HasChildren = true
	}
}

func (l *Library) setChildren(parent *cacheNode, items []datasource.RemoteItem) {
	ids := make([]string, 0, len(items))
	seen := map[string]bool{parent.ID: true}
	for _, it := range items {
		if len(ids) >= maxChildrenPerNode {
			break
		}
		if seen[it.ID] {
			continue
		}
		seen[it.ID] = true
		c := l.ensureNode(it.ID)
		if c == nil {
			break
		}
		mergeMeta(c, it)
		c.ParentID = parent.ID
		ids = append(ids, it.ID)
	}
	parent.ChildIDs, parent.ChildrenLoaded, parent.HasChildren = ids, true, len(ids) > 0
}

func pageTitleLine(title string) string {
	return strings.ReplaceAll(strings.TrimSpace(title), "\n", " ")
}

// A Notion page title is separate from its blocks. The first H1 can be
// a real section (e.g. "Overview"), so only fold a matching title.
func startsWithBoldTitle(body, title string) bool {
	first, _, _ := strings.Cut(body, "\n")
	first = strings.TrimSpace(first)
	return first == "# **"+title+"**" || first == "# __"+title+"__"
}

// pageMarkdown is the cached document: the title as a heading, then the
// body, normalized to clean GFM whichever driver produced it.
func pageMarkdown(title, body string) string {
	body = normalizeMCPMarkdown(body)
	title = pageTitleLine(title)
	if title == "" {
		return body + "\n"
	}
	head := "# " + title
	if first, _, _ := strings.Cut(body, "\n"); strings.TrimSpace(first) == head || startsWithBoldTitle(body, title) {
		return body + "\n"
	}
	if body == "" {
		return head + "\n"
	}
	return head + "\n\n" + body + "\n"
}

// apply stores a refreshed node. storeContent caches the page even if it was
// not cached before (the user opened it).
func (l *Library) apply(gen uint64, scope, id string, snap nodeSnapshot, storeContent bool) (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if gen != l.gen || scope != l.scope || l.idx == nil {
		return "", errStale
	}
	n := l.ensureNode(id)
	if n == nil {
		return "", fmt.Errorf("%w: too many cached Notion pages", ErrUnexpected)
	}
	mergeMeta(n, snap.Item)
	if snap.ChildrenKnown && (snap.Changed || !n.ChildrenLoaded) {
		l.setChildren(n, snap.Children)
	}
	path := ""
	if n.Kind == kindDatabase {
		// Never a page: drop anything an older version cached for it.
		if n.Cached {
			l.cache.deletePage(scope, id)
			n.Cached = false
		}
	} else if snap.Page != nil && (storeContent || (n.Cached && snap.Changed)) {
		p, err := l.cache.writePage(scope, id, pageMarkdown(n.Title, snap.Page.Markdown))
		if err != nil {
			l.lastError = cacheErrorText(err)
			return "", err
		}
		path, n.Cached = p, true
	}
	if snap.Changed {
		n.LastEditedAt = snap.Item.EditedAt
		if n.LastEditedAt.IsZero() {
			n.LastEditedAt = n.RemoteEditedAt
		}
	}
	n.SyncedAt = l.opts.Now().UTC()
	n.Inaccessible = false
	return path, nil
}

func (l *Library) markInaccessible(gen uint64, scope, id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if gen != l.gen || scope != l.scope || l.idx == nil {
		return
	}
	n := l.idx.Nodes[id]
	if n == nil {
		return
	}
	if n.Cached {
		l.cache.deletePage(scope, id)
	}
	n.Inaccessible, n.Cached = true, false
	n.HasChildren, n.ChildrenLoaded, n.ChildIDs = false, false, nil
	n.SyncedAt = l.opts.Now().UTC()
}

// gc drops nodes no longer reachable from the mounts and deletes their
// cached Markdown (pages opened through links are re-fetched when needed).
func (l *Library) gcLocked() {
	reach := map[string]bool{}
	var walk func(id string)
	walk = func(id string) {
		n := l.idx.Nodes[id]
		if n == nil || reach[id] {
			return
		}
		reach[id] = true
		if n.ChildrenLoaded {
			for _, c := range n.ChildIDs {
				walk(c)
			}
		}
	}
	for _, id := range l.idx.RootIDs {
		walk(id)
	}
	for id, n := range l.idx.Nodes {
		if reach[id] {
			continue
		}
		if n.Cached {
			l.cache.deletePage(l.scope, id)
		}
		delete(l.idx.Nodes, id)
	}
}

// ---- user operations ----

func (l *Library) current() (uint64, string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.gen, l.scope
}

func normalizeNodeID(raw string) (string, error) {
	id, ok := NormalizeID(raw)
	if !ok {
		return "", userErr(ErrInaccessible, i18n.T("无效的 Notion 页面 ID 或链接"))
	}
	return id, nil
}

// connected resolves the scope for a user operation.
func (l *Library) connected(ctx context.Context) error {
	if err := l.resolveScope(ctx); err != nil {
		return friendly(err)
	}
	return nil
}

// Expand lists a page's children once; later expansions are served from
// the cache (the background sync keeps them fresh).
func (l *Library) Expand(ctx context.Context, rawID string) (datasource.NotionSidebarState, error) {
	id, err := normalizeNodeID(rawID)
	if err != nil {
		return l.snapshot(), err
	}
	ctx, done := l.scoped(ctx, expandTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return l.snapshot(), err
	}
	l.mu.Lock()
	if n := l.idx.Nodes[id]; n != nil && n.ChildrenLoaded {
		st := l.snapshotLocked()
		l.mu.Unlock()
		return st, nil
	}
	gen, scope := l.gen, l.scope
	l.mu.Unlock()

	snap, sc, err := l.p.refreshNode(ctx, id, time.Time{}, refreshWant{children: true})
	if sc != "" && sc != scope {
		return l.snapshot(), staleErr()
	}
	if err != nil {
		if errors.Is(err, ErrInaccessible) {
			l.markInaccessible(gen, scope, id)
			l.persist()
			l.emit(datasource.NotionSyncUpdated)
		}
		return l.snapshot(), err
	}
	// MCP returns the page with its children: it is cached for free.
	if _, err := l.apply(gen, scope, id, snap, snap.Page != nil); err != nil {
		if errors.Is(err, errStale) {
			return l.snapshot(), staleErr()
		}
		return l.snapshot(), friendly(err)
	}
	l.persist()
	l.emit(datasource.NotionSyncUpdated)
	return l.snapshot(), nil
}

// Read returns a page for the reader: the cached copy unless forceRefresh
// (or none exists), else a fresh fetch, which is cached.
func (l *Library) Read(ctx context.Context, rawID string, forceRefresh bool) (datasource.NotionPage, error) {
	id, err := normalizeNodeID(rawID)
	if err != nil {
		return datasource.NotionPage{}, err
	}
	ctx, done := l.scoped(ctx, readTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return datasource.NotionPage{}, err
	}
	l.mu.Lock()
	gen, scope := l.gen, l.scope
	if n := l.idx.Nodes[id]; n != nil && n.Kind == kindDatabase {
		l.mu.Unlock()
		return datasource.NotionPage{}, friendly(ErrNotAPage)
	}
	var cached *cacheNode
	if n := l.idx.Nodes[id]; n != nil && n.Cached && !forceRefresh {
		c := *n
		cached = &c
	}
	l.mu.Unlock()
	if cached != nil {
		if md, path, err := l.cache.readPage(scope, id, cached.Title); err == nil {
			// Pages cached by older versions may still hold Notion tags.
			return pageOf(&cached.NotionNode, normalizeMCPMarkdown(md)+"\n", path, true), nil
		}
	}

	snap, sc, err := l.p.refreshNode(ctx, id, time.Time{}, refreshWant{content: true})
	if sc != "" && sc != scope {
		return datasource.NotionPage{}, staleErr()
	}
	if err != nil {
		if errors.Is(err, ErrInaccessible) {
			l.markInaccessible(gen, scope, id)
			l.persist()
			l.emit(datasource.NotionSyncUpdated)
		}
		return datasource.NotionPage{}, err
	}
	if snap.Item.Kind == kindDatabase || snap.Page == nil {
		// Record that it is a database (so the sidebar treats it as one) but
		// never cache or show its schema as a page.
		if snap.Item.Kind == kindDatabase {
			_, _ = l.apply(gen, scope, id, nodeSnapshot{Item: snap.Item}, false)
			l.persist()
			l.emit(datasource.NotionSyncUpdated)
			return datasource.NotionPage{}, friendly(ErrNotAPage)
		}
		return datasource.NotionPage{}, friendly(ErrUnexpected)
	}
	path, err := l.apply(gen, scope, id, snap, true)
	if errors.Is(err, errStale) {
		return datasource.NotionPage{}, staleErr()
	}
	if err != nil {
		return datasource.NotionPage{}, friendly(err)
	}
	l.persist()
	l.emit(datasource.NotionSyncUpdated)
	var node datasource.NotionNode
	l.mu.Lock()
	if l.idx != nil && l.idx.Nodes[id] != nil {
		node = l.idx.Nodes[id].NotionNode
	}
	l.mu.Unlock()
	if node.ID == "" {
		return datasource.NotionPage{}, staleErr()
	}
	page := pageOf(&node, pageMarkdown(node.Title, snap.Page.Markdown), path, false)
	page.Truncated = snap.Page.Truncated
	return page, nil
}

func pageOf(n *datasource.NotionNode, md, path string, fromCache bool) datasource.NotionPage {
	return datasource.NotionPage{
		ID: n.ID, Title: n.Title, Kind: n.Kind, URL: n.URL, Markdown: md,
		LastEditedAt: n.LastEditedAt, SyncedAt: n.SyncedAt, CachePath: path, FromCache: fromCache,
	}
}

// SyncNow runs an incremental sync (joining one already running) and
// returns the resulting state. Sync failures are reported in LastError.
func (l *Library) SyncNow(ctx context.Context) (datasource.NotionSidebarState, error) {
	ctx, done := l.scoped(ctx, l.opts.SyncTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return l.snapshot(), err
	}
	select {
	case <-l.startSync(ctx):
		return l.snapshot(), nil
	case <-ctx.Done():
		return l.snapshot(), friendly(ctx.Err())
	}
}

// ---- sync ----

func (l *Library) startSync(caller context.Context) <-chan struct{} {
	l.mu.Lock()
	if caller.Err() != nil {
		l.mu.Unlock()
		return nil
	}
	if l.syncing {
		ch := l.syncDone
		l.mu.Unlock()
		return ch
	}
	ch := make(chan struct{})
	ctx, cancel := context.WithTimeout(l.base, l.opts.SyncTimeout)
	l.syncing, l.syncDone, l.syncCancel = true, ch, cancel
	gen := l.gen
	l.mu.Unlock()
	l.emit(datasource.NotionSyncStarted)
	go func() {
		err := l.runSync(ctx, gen)
		cancel()
		kind := datasource.NotionSyncFinished
		l.mu.Lock()
		l.syncing, l.syncCancel = false, nil
		if gen == l.gen {
			switch {
			case err == nil:
				l.lastError, l.needsReauth = "", false
			case errors.Is(err, context.Canceled), errors.Is(err, errStale), errors.Is(err, ErrNotConnected):
			default:
				l.lastError, l.needsReauth = friendly(err).Error(), errIsAuth(err)
				kind = datasource.NotionSyncFailed
			}
		}
		close(ch)
		l.mu.Unlock()
		l.emit(kind)
	}()
	return ch
}

type syncTarget struct {
	id       string
	known    time.Time
	children bool
	content  bool
}

func (l *Library) runSync(ctx context.Context, gen uint64) error {
	if err := l.resolveScope(ctx); err != nil {
		return err
	}
	l.mu.Lock()
	stale := gen != l.gen
	scope := l.scope
	l.mu.Unlock()
	if stale {
		// The connection changed after this run was scheduled; useScope
		// requested a sync of the new one.
		return errStale
	}

	var firstErr error
	for _, t := range l.refreshTargets(gen) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		snap, sc, err := l.p.refreshNode(ctx, t.id, t.known, refreshWant{children: t.children, content: t.content})
		if sc != "" && sc != scope {
			return errStale
		}
		switch {
		case err == nil:
			if _, err := l.apply(gen, scope, t.id, snap, false); errors.Is(err, errStale) {
				return err
			}
		case errors.Is(err, ErrInaccessible):
			l.markInaccessible(gen, scope, t.id)
		case errIsAuth(err), ctx.Err() != nil:
			return err
		default:
			if firstErr == nil {
				firstErr = err
			}
		}
	}
	l.mu.Lock()
	if gen == l.gen && scope == l.scope && l.idx != nil {
		// A mount Notion no longer lets us read stays listed (greyed, so the
		// user can remove it) but its cached content is gone.
		l.gcLocked()
		if firstErr == nil {
			l.idx.LastSyncedAt = l.opts.Now().UTC()
		}
	}
	l.mu.Unlock()
	l.persist()
	return firstErr
}

// refreshTargets lists what a sync re-reads: every mount first (verifying
// access; an expanded one re-lists its children), then the nodes the user
// expanded or read, least recently synced first, capped per run. Nothing
// else is crawled.
func (l *Library) refreshTargets(gen uint64) []syncTarget {
	l.mu.Lock()
	defer l.mu.Unlock()
	if gen != l.gen || l.idx == nil {
		return nil
	}
	target := func(id string, n *cacheNode) syncTarget {
		t := syncTarget{id: id, known: n.LastEditedAt, children: n.ChildrenLoaded, content: n.Cached && n.Kind != kindDatabase}
		if n.Kind == kindDatabase {
			// Adding an entry does not change the database's own edit time:
			// an expanded database is always re-listed.
			t.known = time.Time{}
		}
		return t
	}
	var out []syncTarget
	mounted := map[string]bool{}
	for _, m := range l.idx.Mounts {
		n := l.idx.Nodes[m.ID]
		if n == nil {
			n = l.ensureNode(m.ID)
		}
		if n == nil || mounted[m.ID] {
			continue
		}
		mounted[m.ID] = true
		t := target(m.ID, n)
		if n.Inaccessible {
			t.known = time.Time{}
		}
		out = append(out, t)
	}
	type cand struct {
		syncTarget
		synced time.Time
	}
	var cands []cand
	for id, n := range l.idx.Nodes {
		if mounted[id] || n.Inaccessible || !(n.ChildrenLoaded || n.Cached) {
			continue
		}
		cands = append(cands, cand{target(id, n), n.SyncedAt})
	}
	sort.Slice(cands, func(i, j int) bool {
		if !cands[i].synced.Equal(cands[j].synced) {
			return cands[i].synced.Before(cands[j].synced)
		}
		return cands[i].id < cands[j].id
	})
	for _, c := range cands {
		if len(out) >= l.opts.MaxRefreshPerSync {
			break
		}
		out = append(out, c.syncTarget)
	}
	return out
}

// ---- mounts ----

const maxMounts = 200

// SetMounts replaces what the sidebar shows: pages (with their subpages),
// whole databases (their entries), or single database entries. Content of
// anything no longer mounted is deleted; new mounts are synced right away.
func (l *Library) SetMounts(ctx context.Context, mounts []datasource.NotionMount) (datasource.NotionSidebarState, error) {
	ctx, done := l.scoped(ctx, stateTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return l.snapshot(), err
	}
	clean := make([]datasource.NotionMount, 0, len(mounts))
	seen := map[string]bool{}
	for _, m := range mounts {
		id, ok := NormalizeID(m.ID)
		if !ok || seen[id] {
			continue
		}
		if len(clean) >= maxMounts {
			break
		}
		seen[id] = true
		kind := kindPage
		if m.Kind == kindDatabase {
			kind = kindDatabase
		}
		u := cleanURL(m.URL, id)
		clean = append(clean, datasource.NotionMount{ID: id, Kind: kind, Title: strings.TrimSpace(m.Title), URL: u, ParentTitle: strings.TrimSpace(m.ParentTitle)})
	}
	l.mu.Lock()
	if l.idx == nil {
		l.mu.Unlock()
		return l.snapshot(), staleErr()
	}
	l.idx.Mounts = clean
	ids := make([]string, 0, len(clean))
	for _, m := range clean {
		n := l.ensureNode(m.ID)
		if n == nil {
			break
		}
		mergeMeta(n, datasource.RemoteItem{Kind: m.Kind, Title: m.Title, URL: m.URL})
		if m.Kind == kindDatabase && n.Cached {
			l.cache.deletePage(l.scope, m.ID)
			n.Cached = false
		}
		ids = append(ids, m.ID)
	}
	sort.SliceStable(ids, func(i, j int) bool {
		a, b := strings.ToLower(l.idx.Nodes[ids[i]].Title), strings.ToLower(l.idx.Nodes[ids[j]].Title)
		if a != b {
			return a < b
		}
		return ids[i] < ids[j]
	})
	l.idx.RootIDs, l.idx.RootsLoaded = ids, true
	l.gcLocked()
	l.mu.Unlock()
	l.persist()
	l.emit(datasource.NotionSyncUpdated)
	l.Kick()
	return l.snapshot(), nil
}

// Browse lists pages and databases to choose mounts from (see Provider.Browse).
func (l *Library) Browse(ctx context.Context, query string) ([]datasource.RemoteItem, error) {
	ctx, done := l.scoped(ctx, expandTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return []datasource.RemoteItem{}, err
	}
	return l.p.Browse(ctx, query)
}

// DatabaseEntries lists a database's pages for choosing single entries.
func (l *Library) DatabaseEntries(ctx context.Context, rawID string) ([]datasource.RemoteItem, error) {
	ctx, done := l.scoped(ctx, expandTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return []datasource.RemoteItem{}, err
	}
	items, _, err := l.p.DatabaseEntries(ctx, rawID)
	return items, err
}

// ---- background loop ----

func (l *Library) ensureLoop() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.started || l.loopCancel != nil || l.scope == "" || l.base.Err() != nil {
		return
	}
	ctx, cancel := context.WithCancel(l.base)
	l.loopID++
	l.loopCancel = cancel
	go l.loop(ctx, cancel, l.loopID)
}

func (l *Library) loop(ctx context.Context, cancel context.CancelFunc, id uint64) {
	defer func() {
		cancel()
		l.mu.Lock()
		if l.loopID == id {
			l.loopCancel = nil
		}
		l.mu.Unlock()
	}()
	timer := time.NewTimer(l.opts.InitialDelay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		case <-l.kick:
		}
		select {
		case <-l.startSync(ctx):
		case <-ctx.Done():
			return
		}
		l.mu.Lock()
		connected := l.scope != ""
		l.mu.Unlock()
		if !connected {
			return
		}
		timer.Reset(l.opts.Interval)
	}
}
