package gdrive

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"iris/internal/datasource"
	"iris/internal/i18n"
)

// Library is the read-only Google Drive mirror behind Iris's sidebar: mounted
// files/folders, local text & LRU-capped blob cache (outside every Git repo),
// and a 15-minute incremental background sync powered by Drive Changes API.
type Library struct {
	p     *Provider
	opts  LibraryOptions
	cache *diskCache
	base  context.Context

	persistMu sync.Mutex

	mu          sync.Mutex
	started     bool
	scope       string
	method      string
	idx         *cacheIndex
	gen         uint64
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

// LibraryOptions configures a Library. Zero values select production defaults.
type LibraryOptions struct {
	Dir               string
	MaxBlobBytes      int64
	Interval          time.Duration
	InitialDelay      time.Duration
	SyncTimeout       time.Duration
	MaxRefreshPerSync int
	OnChange          func(datasource.GDriveSyncEvent)
	// AssetURL turns a local cached blob path into a loopback assetserver URL.
	AssetURL func(rootDir, relPath string) (string, error)
	// OnScopeDropped is called when a cache scope directory is deleted/dropped so
	// assetserver can unregister its root immediately.
	OnScopeDropped func(scopeDir string)
	Now            func() time.Time
}

// DefaultSyncInterval is the background incremental sync period.
const DefaultSyncInterval = 15 * time.Minute

const (
	maxCachedNodes     = 5000
	maxChildrenPerNode = 500
	stateTimeout       = 20 * time.Second
	expandTimeout      = 90 * time.Second
	readTimeout        = 2 * time.Minute
	browseTimeout      = 45 * time.Second
	maxTextReadBytes   = 2 << 20  // 2 MB text/code/CSV/MD preview cap
	maxBlobReadBytes   = 50 << 20 // 50 MB PDF/media preview cap
)

var errStale = errors.New("gdrive: result belongs to a replaced connection")

// NewLibrary returns a Google Drive sidebar Library on top of p.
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
	return &Library{
		p:     p,
		opts:  opts,
		cache: &diskCache{root: opts.Dir, maxBlobBytes: opts.MaxBlobBytes},
		base:  base,
		kick:  make(chan struct{}, 1),
	}, nil
}

// Start enables the background sync loop if connected. Calling twice is a no-op.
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

// Pause stops background sync without deleting credentials, mounts, or cache.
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

// OnConnected adopts the active connection scope, mounts any files chosen during
// a Desktop OnePick sign-in, and kicks off an immediate sync.
func (l *Library) OnConnected() {
	ctx, cancel := context.WithTimeout(l.base, expandTimeout)
	defer cancel()
	if l.resolveScope(ctx) != nil {
		return
	}
	l.ensureLoop()
	if picked := l.p.takePendingPicked(); len(picked) > 0 {
		_, _ = l.AddPickedMounts(ctx, picked)
		return
	}
	l.Kick()
}

// OnDisconnected stops syncing and deletes every local cache scope (pages + blobs).
func (l *Library) OnDisconnected() { l.dropScope() }

// Kick triggers an incremental sync soon.
func (l *Library) Kick() {
	select {
	case l.kick <- struct{}{}:
	default:
	}
}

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

	removed, _ := l.cache.removeScopesExcept(scope)
	if l.opts.OnScopeDropped != nil {
		for _, dir := range removed {
			l.opts.OnScopeDropped(dir)
		}
	}
	if started {
		l.ensureLoop()
		if switched {
			l.Kick()
		}
	}
	l.emit(datasource.GDriveSyncUpdated)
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
		removed, _ := l.cache.removeScopesExcept("")
		if l.opts.OnScopeDropped != nil {
			for _, dir := range removed {
				l.opts.OnScopeDropped(dir)
			}
		}
		l.emit(datasource.GDriveSyncDisconnected)
	}
}

func staleErr() error {
	return userErr(errStale, i18n.T("Google Drive 连接已更换，请重试"))
}

func cacheErrorText(err error) string {
	return fmt.Sprintf(i18n.T("无法使用 Google Drive 本地缓存：%v"), err)
}

func (l *Library) current() (uint64, string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.gen, l.scope
}

func (l *Library) connected(ctx context.Context) error {
	if err := l.resolveScope(ctx); err != nil {
		return friendly(err)
	}
	return nil
}

// State returns the sidebar state from the local cache without network calls.
func (l *Library) State(ctx context.Context) (datasource.GDriveSidebarState, error) {
	ctx, done := l.scoped(ctx, stateTimeout)
	defer done()
	if err := l.resolveScope(ctx); err != nil && !errors.Is(err, ErrNotConnected) {
		st := l.snapshot()
		st.LastError = friendly(err).Error()
		return st, nil
	}
	return l.snapshot(), nil
}

func (l *Library) snapshot() datasource.GDriveSidebarState {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.snapshotLocked()
}

func (l *Library) snapshotLocked() datasource.GDriveSidebarState {
	st := datasource.GDriveSidebarState{
		Connected:       l.scope != "",
		ScopeKey:        uiScopeKey(l.scope),
		NeedsReauth:     l.needsReauth,
		Method:          l.method,
		PickerOnly:      l.method == datasource.MethodGooglePicker,
		Syncing:         l.syncing,
		LastError:       l.lastError,
		RootIDs:         []string{},
		Mounts:          []datasource.GDriveMount{},
		Nodes:           map[string]datasource.GDriveNode{},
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
	st.RootIDs = append(st.RootIDs, l.visibleRootsLocked()...)
	st.Mounts = append([]datasource.GDriveMount{}, l.idx.Mounts...)
	for id, n := range l.idx.Nodes {
		node := n.GDriveNode
		node.ChildIDs = append([]string(nil), n.ChildIDs...)
		st.Nodes[id] = node
	}
	return st
}

func (l *Library) visibleRootsLocked() []string {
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

func uiScopeKey(scope string) string {
	if scope == "" {
		return ""
	}
	return fingerprint("iris-gdrive-ui", scope)[:16]
}

func (l *Library) emit(kind string) {
	if l.opts.OnChange == nil {
		return
	}
	st := l.snapshot()
	l.opts.OnChange(datasource.GDriveSyncEvent{Kind: kind, ScopeKey: st.ScopeKey, State: st})
}

func (l *Library) persist() {
	l.persistMu.Lock()
	defer l.persistMu.Unlock()
	l.mu.Lock()
	scope := l.scope
	if l.idx == nil || scope == "" {
		l.mu.Unlock()
		return
	}
	if info, ok := l.p.knownInfo(scope); ok {
		l.idx.WorkspaceName = info.WorkspaceName
		l.idx.AccountLabel = info.AccountLabel
		l.idx.Method = l.method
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

func (l *Library) ensureNodeLocked(id string) *cacheNode {
	n := l.idx.Nodes[id]
	if n == nil {
		if len(l.idx.Nodes) >= maxCachedNodes {
			return nil
		}
		n = &cacheNode{GDriveNode: datasource.GDriveNode{ID: id, Kind: KindFile, URL: FileURL(id, KindFile)}}
		l.idx.Nodes[id] = n
	}
	return n
}

func applyDriveMeta(n *cacheNode, f driveFile, resolved driveFile, isShortcut bool, targetID string) {
	kind := ClassifyKind(resolved.MimeType)
	if kind == KindShortcut {
		kind = KindFile
	}
	title := strings.TrimSpace(f.Name)
	if title == "" {
		title = strings.TrimSpace(resolved.Name)
	}
	if title != "" {
		n.Title = title
	}
	n.Kind = kind
	n.MimeType = resolved.MimeType
	n.URL = CleanURL(f.WebViewLink, n.ID, kind)
	n.Size = resolved.sizeBytes()
	n.IsShortcut = isShortcut
	n.TargetID = targetID
	if !resolved.editedAt().IsZero() {
		n.LastEditedAt = resolved.editedAt()
	} else if !f.editedAt().IsZero() {
		n.LastEditedAt = f.editedAt()
	}
	if resolved.MD5Checksum != "" {
		n.MD5Checksum = resolved.MD5Checksum
	}
	if kind == KindFolder {
		if !n.ChildrenLoaded {
			n.HasChildren = true
		}
		n.Cached = false
	} else {
		n.HasChildren = false
	}
	n.Inaccessible = false
}

func (l *Library) setChildrenLocked(parent *cacheNode, files []driveFile) {
	ids := make([]string, 0, len(files))
	seen := map[string]bool{parent.ID: true}
	for _, f := range files {
		if f.Trashed || len(ids) >= maxChildrenPerNode {
			continue
		}
		id, ok := NormalizeID(f.ID)
		if !ok || seen[id] {
			continue
		}
		seen[id] = true
		c := l.ensureNodeLocked(id)
		if c == nil {
			break
		}
		kind := ClassifyKind(f.MimeType)
		isShortcut := kind == KindShortcut
		targetID := ""
		effectiveMime := f.MimeType
		if isShortcut && f.ShortcutDetails != nil {
			targetID = f.ShortcutDetails.TargetID
			effectiveMime = f.ShortcutDetails.TargetMimeType
			kind = ClassifyKind(effectiveMime)
		}
		if kind == KindShortcut {
			kind = KindFile
		}
		if t := strings.TrimSpace(f.Name); t != "" {
			c.Title = t
		}
		c.Kind = kind
		c.MimeType = effectiveMime
		c.URL = CleanURL(f.WebViewLink, id, kind)
		c.Size = f.sizeBytes()
		c.ParentID = parent.ID
		c.IsShortcut = isShortcut
		c.TargetID = targetID
		if !f.editedAt().IsZero() {
			c.LastEditedAt = f.editedAt()
		}
		if f.MD5Checksum != "" {
			c.MD5Checksum = f.MD5Checksum
		}
		if kind == KindFolder {
			if !c.ChildrenLoaded {
				c.HasChildren = true
			}
		} else {
			c.HasChildren = false
		}
		c.Inaccessible = false
		ids = append(ids, id)
	}
	parent.ChildIDs = ids
	parent.ChildrenLoaded = true
	parent.HasChildren = len(ids) > 0
}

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
		l.cache.deleteNodeFiles(l.scope, n)
		delete(l.idx.Nodes, id)
	}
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
	l.cache.deleteNodeFiles(scope, n)
	n.Inaccessible = true
	n.Cached = false
	n.BlobFile = ""
	n.BlobAssets = nil
	n.HasSearchText = false
	n.HasChildren = false
	n.ChildrenLoaded = false
	n.ChildIDs = nil
	n.SyncedAt = l.opts.Now().UTC()
}

// SetMounts replaces the sidebar's mounted files/folders. Removed mounts are
// purged from the local cache; new mounts trigger an incremental sync.
func (l *Library) SetMounts(ctx context.Context, mounts []datasource.GDriveMount) (datasource.GDriveSidebarState, error) {
	ctx, done := l.scoped(ctx, stateTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return l.snapshot(), err
	}

	l.mu.Lock()
	if l.idx == nil {
		l.mu.Unlock()
		return l.snapshot(), staleErr()
	}
	clean := make([]datasource.GDriveMount, 0, len(mounts))
	roots := make([]string, 0, len(mounts))
	seen := map[string]bool{}
	for _, m := range mounts {
		id, ok := NormalizeID(m.ID)
		if !ok || seen[id] {
			continue
		}
		seen[id] = true
		m.ID = id
		m.Kind = validKind(m.Kind)
		if m.URL == "" {
			m.URL = FileURL(id, m.Kind)
		}
		clean = append(clean, m)
		roots = append(roots, id)
		n := l.ensureNodeLocked(id)
		if n != nil {
			if t := strings.TrimSpace(m.Title); t != "" && n.Title == "" {
				n.Title = t
			}
			if n.Kind == "" || n.Kind == KindFile {
				n.Kind = m.Kind
			}
			if m.MimeType != "" && n.MimeType == "" {
				n.MimeType = m.MimeType
			}
			n.URL = CleanURL(m.URL, id, n.Kind)
			if n.Kind == KindFolder && !n.ChildrenLoaded {
				n.HasChildren = true
			}
		}
	}
	l.idx.Mounts = clean
	l.idx.RootIDs = roots
	l.idx.RootsLoaded = true
	l.gcLocked()
	l.mu.Unlock()

	l.persist()
	l.emit(datasource.GDriveSyncUpdated)
	if len(clean) > 0 {
		l.Kick()
	}
	return l.snapshot(), nil
}

// AddPickedMounts fetches metadata for files returned by Google's Desktop
// OnePick flow and merges them additively into the current mounts.
func (l *Library) AddPickedMounts(ctx context.Context, pickedIDs []string) (datasource.GDriveSidebarState, error) {
	ctx, done := l.scoped(ctx, expandTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return l.snapshot(), err
	}
	c, _, scope, err := l.p.ensureClient(ctx)
	if err != nil {
		return l.snapshot(), friendly(err)
	}
	gen, curScope := l.current()
	if curScope != scope {
		return l.snapshot(), staleErr()
	}

	type fetched struct {
		id         string
		meta       driveFile
		resolved   driveFile
		isShortcut bool
		targetID   string
	}
	var items []fetched
	seen := map[string]bool{}
	for _, raw := range pickedIDs {
		id, ok := NormalizeID(raw)
		if !ok || seen[id] {
			continue
		}
		seen[id] = true
		meta, err := c.GetFileMeta(ctx, id)
		if err != nil {
			if errors.Is(err, ErrReauth) {
				return l.snapshot(), friendly(err)
			}
			continue
		}
		resolved, isSc, tid, rerr := c.ResolveShortcut(ctx, meta)
		if rerr != nil {
			continue
		}
		items = append(items, fetched{id: id, meta: meta, resolved: resolved, isShortcut: isSc, targetID: tid})
	}

	l.mu.Lock()
	if gen != l.gen || scope != l.scope || l.idx == nil {
		l.mu.Unlock()
		return l.snapshot(), staleErr()
	}
	existing := map[string]bool{}
	for _, m := range l.idx.Mounts {
		existing[m.ID] = true
	}
	for _, it := range items {
		n := l.ensureNodeLocked(it.id)
		if n == nil {
			continue
		}
		applyDriveMeta(n, it.meta, it.resolved, it.isShortcut, it.targetID)
		n.SyncedAt = l.opts.Now().UTC()
		if !existing[it.id] {
			existing[it.id] = true
			l.idx.Mounts = append(l.idx.Mounts, datasource.GDriveMount{
				ID:       it.id,
				Kind:     n.Kind,
				MimeType: n.MimeType,
				Title:    n.Title,
				URL:      n.URL,
			})
			l.idx.RootIDs = append(l.idx.RootIDs, it.id)
		} else {
			for i := range l.idx.Mounts {
				if l.idx.Mounts[i].ID == it.id {
					l.idx.Mounts[i].Title = n.Title
					l.idx.Mounts[i].Kind = n.Kind
					l.idx.Mounts[i].MimeType = n.MimeType
					l.idx.Mounts[i].URL = n.URL
					break
				}
			}
		}
	}
	l.idx.RootsLoaded = true
	l.mu.Unlock()

	l.persist()
	l.emit(datasource.GDriveSyncUpdated)
	if len(items) > 0 {
		l.Kick()
	}
	return l.snapshot(), nil
}

// Expand loads a folder's immediate children once; later expansions come from
// the local cache (kept fresh by Changes API sync).
func (l *Library) Expand(ctx context.Context, rawID string) (datasource.GDriveSidebarState, error) {
	id, ok := NormalizeID(rawID)
	if !ok {
		return l.snapshot(), userErr(ErrInaccessible, i18n.T("无效的 Google Drive 文件 ID 或链接"))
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

	c, _, sc, err := l.p.ensureClient(ctx)
	if err != nil {
		return l.snapshot(), friendly(err)
	}
	if sc != scope {
		return l.snapshot(), staleErr()
	}
	meta, err := c.GetFileMeta(ctx, id)
	if err != nil {
		if errors.Is(err, ErrInaccessible) {
			l.markInaccessible(gen, scope, id)
			l.persist()
			l.emit(datasource.GDriveSyncUpdated)
		}
		return l.snapshot(), friendly(err)
	}
	resolved, isSc, tid, err := c.ResolveShortcut(ctx, meta)
	if err != nil {
		if errors.Is(err, ErrInaccessible) {
			l.markInaccessible(gen, scope, id)
			l.persist()
			l.emit(datasource.GDriveSyncUpdated)
		}
		return l.snapshot(), friendly(err)
	}
	var kids []driveFile
	if resolved.MimeType == MimeFolder {
		driveQ := fmt.Sprintf("trashed = false and '%s' in parents", escapeDriveQuery(resolved.ID))
		list, err := c.ListFiles(ctx, driveQ, 100, "", "folder,name_natural")
		if err != nil {
			return l.snapshot(), friendly(err)
		}
		kids = list.Files
	}

	l.mu.Lock()
	if gen != l.gen || scope != l.scope || l.idx == nil {
		l.mu.Unlock()
		return l.snapshot(), staleErr()
	}
	n := l.ensureNodeLocked(id)
	if n == nil {
		l.mu.Unlock()
		return l.snapshot(), friendly(ErrUnexpected)
	}
	applyDriveMeta(n, meta, resolved, isSc, tid)
	if resolved.MimeType == MimeFolder {
		l.setChildrenLocked(n, kids)
	}
	n.SyncedAt = l.opts.Now().UTC()
	l.mu.Unlock()

	l.persist()
	l.emit(datasource.GDriveSyncUpdated)
	return l.snapshot(), nil
}

// Read returns a Google Drive file for the read-only viewer: from the local
// cache unless forceRefresh is true or the file is not cached yet.
func (l *Library) Read(ctx context.Context, rawID string, forceRefresh bool) (datasource.GDriveFile, error) {
	id, ok := NormalizeID(rawID)
	if !ok {
		return datasource.GDriveFile{}, userErr(ErrInaccessible, i18n.T("无效的 Google Drive 文件 ID 或链接"))
	}
	ctx, done := l.scoped(ctx, readTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return datasource.GDriveFile{}, err
	}

	l.mu.Lock()
	gen, scope := l.gen, l.scope
	var cachedNode *cacheNode
	if l.idx != nil {
		if n := l.idx.Nodes[id]; n != nil {
			cp := *n
			cp.BlobAssets = append([]string(nil), n.BlobAssets...)
			cachedNode = &cp
		}
	}
	l.mu.Unlock()

	if cachedNode != nil && cachedNode.Kind == KindFolder {
		return datasource.GDriveFile{}, friendly(ErrNotAFile)
	}
	if !forceRefresh && cachedNode != nil && cachedNode.Cached && !cachedNode.Inaccessible {
		if gf, ok := l.buildCachedFile(scope, cachedNode, true); ok {
			return gf, nil
		}
	}

	c, _, sc, err := l.p.ensureClient(ctx)
	if err != nil {
		return datasource.GDriveFile{}, friendly(err)
	}
	if sc != scope {
		return datasource.GDriveFile{}, staleErr()
	}

	meta, err := c.GetFileMeta(ctx, id)
	if err != nil {
		if errors.Is(err, ErrInaccessible) {
			l.markInaccessible(gen, scope, id)
			l.persist()
			l.emit(datasource.GDriveSyncUpdated)
		}
		return datasource.GDriveFile{}, friendly(err)
	}
	resolved, isSc, tid, err := c.ResolveShortcut(ctx, meta)
	if err != nil {
		if errors.Is(err, ErrInaccessible) {
			l.markInaccessible(gen, scope, id)
			l.persist()
			l.emit(datasource.GDriveSyncUpdated)
		}
		return datasource.GDriveFile{}, friendly(err)
	}
	kind := ClassifyKind(resolved.MimeType)
	if kind == KindFolder {
		return datasource.GDriveFile{}, friendly(ErrNotAFile)
	}

	title := strings.TrimSpace(meta.Name)
	if title == "" {
		title = strings.TrimSpace(resolved.Name)
	}
	mode, ext := renderModeFor(kind, title, resolved.MimeType, resolved.sizeBytes())

	var (
		textContent string
		blobFile    string
		blobAssets  []string
		searchText  string
		note        string
		truncated   bool
		cached      bool
	)

	switch mode {
	case "markdown":
		var raw []byte
		if kind == KindDoc {
			raw, truncated, err = c.ExportFile(ctx, resolved.ID, "text/markdown", maxExportDocBytes)
			if errors.Is(err, ErrExportTooLarge) {
				mode = "unsupported"
				note = i18n.T("该 Google 文档超过 10 MB 导出上限，请在 Google Drive 网页中打开查看")
				err = nil
			}
		} else {
			raw, truncated, err = c.DownloadFile(ctx, resolved.ID, maxTextReadBytes)
		}
		if err != nil {
			return datasource.GDriveFile{}, friendly(err)
		}
		if mode == "markdown" {
			if kind == KindDoc {
				imgIdx := 0
				textContent = CleanDocsMarkdown(title, string(raw), func(imgExt string, data []byte) (string, error) {
					imgIdx++
					safeExt := SafeBlobExt(imgExt)
					if safeExt == "" {
						safeExt = ".png"
					}
					fname := fmt.Sprintf("%s-img%d%s", id, imgIdx, safeExt)
					if _, werr := l.cache.writeBlob(scope, fname, data, blobAssets...); werr != nil {
						return "", werr
					}
					blobAssets = append(blobAssets, fname)
					return BlobPlaceholderPrefix + fname, nil
				})
			} else {
				textContent = string(raw)
			}
			if _, werr := l.cache.writePage(scope, id, textContent); werr != nil {
				return datasource.GDriveFile{}, werr
			}
			cached = true
		}

	case "csv":
		var raw []byte
		if kind == KindSheet {
			raw, truncated, err = c.ExportFile(ctx, resolved.ID, "text/csv", maxExportDocBytes)
			if errors.Is(err, ErrExportTooLarge) {
				mode = "unsupported"
				note = i18n.T("该 Google 表格超过 10 MB 导出上限，请在 Google Drive 网页中打开查看")
				err = nil
			} else {
				note = i18n.T("当前展示首个工作表；完整多工作表请在 Google Sheets 中查看")
			}
		} else {
			raw, truncated, err = c.DownloadFile(ctx, resolved.ID, maxTextReadBytes)
		}
		if err != nil {
			return datasource.GDriveFile{}, friendly(err)
		}
		if mode == "csv" {
			textContent = string(raw)
			if _, werr := l.cache.writePage(scope, id, textContent); werr != nil {
				return datasource.GDriveFile{}, werr
			}
			cached = true
		}

	case "code":
		raw, trunc, derr := c.DownloadFile(ctx, resolved.ID, maxTextReadBytes)
		if derr != nil {
			return datasource.GDriveFile{}, friendly(derr)
		}
		textContent = string(raw)
		truncated = trunc
		if _, werr := l.cache.writePage(scope, id, textContent); werr != nil {
			return datasource.GDriveFile{}, werr
		}
		cached = true

	case "pdf", "image", "media", "html":
		var raw []byte
		if kind == KindSlide {
			raw, truncated, err = c.ExportFile(ctx, resolved.ID, "application/pdf", maxExportDocBytes)
			if errors.Is(err, ErrExportTooLarge) {
				mode = "unsupported"
				note = i18n.T("该 Google 幻灯片超过 10 MB 导出上限，请在 Google Drive 网页中打开查看")
				err = nil
			}
		} else {
			raw, truncated, err = c.DownloadFile(ctx, resolved.ID, maxBlobReadBytes)
		}
		if err != nil {
			return datasource.GDriveFile{}, friendly(err)
		}
		if mode != "unsupported" {
			safeExt := SafeBlobExt(ext)
			if safeExt == "" {
				safeExt = ".bin"
			}
			fname := id + safeExt
			if _, werr := l.cache.writeBlob(scope, fname, raw); werr != nil {
				return datasource.GDriveFile{}, werr
			}
			blobFile = fname
			cached = true
			// Best-effort plain-text extract for Google Slides so ⌘K search finds slide text.
			if kind == KindSlide {
				if txt, _, terr := c.ExportFile(ctx, resolved.ID, "text/plain", maxTextReadBytes); terr == nil && len(txt) > 0 {
					searchText = string(txt)
					_ = l.cache.writeSearchText(scope, id, searchText)
				}
			}
		}

	default:
		if resolved.sizeBytes() > maxBlobReadBytes {
			note = i18n.T("文件体积较大，暂不支持内置预览，请在 Google Drive 网页中打开")
		} else {
			note = i18n.T("暂不支持此文件格式的内置预览，可在 Google Drive 中打开或直接导入到仓库")
		}
	}

	l.mu.Lock()
	if gen != l.gen || scope != l.scope || l.idx == nil {
		l.mu.Unlock()
		return datasource.GDriveFile{}, staleErr()
	}
	n := l.ensureNodeLocked(id)
	if n == nil {
		l.mu.Unlock()
		return datasource.GDriveFile{}, friendly(ErrUnexpected)
	}
	applyDriveMeta(n, meta, resolved, isSc, tid)
	n.RenderMode = mode
	n.DocsTitleNormalized = kind == KindDoc && mode == "markdown"
	n.BlobFile = blobFile
	n.BlobAssets = blobAssets
	n.HasSearchText = searchText != ""
	n.Note = note
	n.Truncated = truncated
	n.Cached = cached
	n.SyncedAt = l.opts.Now().UTC()
	snapshotNode := *n
	snapshotNode.BlobAssets = append([]string(nil), n.BlobAssets...)
	l.mu.Unlock()

	l.persist()
	l.emit(datasource.GDriveSyncUpdated)

	gf, ok := l.buildCachedFile(scope, &snapshotNode, false)
	if !ok {
		// Unsupported or non-cached metadata card.
		return datasource.GDriveFile{
			ID:           snapshotNode.ID,
			Title:        snapshotNode.Title,
			Kind:         snapshotNode.Kind,
			MimeType:     snapshotNode.MimeType,
			URL:          snapshotNode.URL,
			RenderMode:   "unsupported",
			Extension:    ext,
			Size:         snapshotNode.Size,
			LastEditedAt: snapshotNode.LastEditedAt,
			SyncedAt:     snapshotNode.SyncedAt,
			FromCache:    false,
			Note:         note,
		}, nil
	}
	return gf, nil
}

func (l *Library) buildCachedFile(scope string, n *cacheNode, fromCache bool) (datasource.GDriveFile, bool) {
	scopeDir, err := l.cache.scopeDir(scope)
	if err != nil {
		return datasource.GDriveFile{}, false
	}
	ext := ExtensionFromNameOrMime(n.Title, n.MimeType)
	gf := datasource.GDriveFile{
		ID:           n.ID,
		Title:        n.Title,
		Kind:         n.Kind,
		MimeType:     n.MimeType,
		URL:          CleanURL(n.URL, n.ID, n.Kind),
		RenderMode:   n.RenderMode,
		Extension:    ext,
		Size:         n.Size,
		LastEditedAt: n.LastEditedAt,
		SyncedAt:     n.SyncedAt,
		FromCache:    fromCache,
		Truncated:    n.Truncated,
		Note:         n.Note,
	}
	switch n.RenderMode {
	case "markdown", "csv", "code":
		txt, p, err := l.cache.readPage(scope, n.ID, n.legacyDocsTitle())
		if err != nil {
			return datasource.GDriveFile{}, false
		}
		if n.RenderMode == "markdown" && strings.Contains(txt, BlobPlaceholderPrefix) && l.opts.AssetURL != nil {
			txt = ResolveBlobPlaceholders(txt, func(fname string) (string, bool) {
				if _, ok := l.cache.blobExists(scope, fname); !ok {
					return "", false
				}
				u, err := l.opts.AssetURL(scopeDir, filepath.ToSlash(filepath.Join("blobs", fname)))
				return u, err == nil && u != ""
			})
		}
		gf.Content = txt
		gf.CachePath = p
		return gf, true

	case "pdf", "image", "media", "html":
		if n.BlobFile == "" {
			return datasource.GDriveFile{}, false
		}
		p, ok := l.cache.blobExists(scope, n.BlobFile)
		if !ok {
			return datasource.GDriveFile{}, false
		}
		gf.CachePath = p
		if l.opts.AssetURL != nil {
			u, err := l.opts.AssetURL(scopeDir, filepath.ToSlash(filepath.Join("blobs", n.BlobFile)))
			if err != nil {
				return datasource.GDriveFile{}, false
			}
			gf.AssetURL = u
		}
		return gf, true

	default:
		return gf, false
	}
}

// Browse lists Google Drive items for the mount picker.
// scope: "my-drive" | "shared-with-me" | "shared-drives" | "search".
func (l *Library) Browse(ctx context.Context, browseScope, parentID, query, mimeFilter string) ([]datasource.GDriveBrowseItem, error) {
	ctx, done := l.scoped(ctx, browseTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return nil, err
	}
	c, g, _, err := l.p.ensureClient(ctx)
	if err != nil {
		return nil, friendly(err)
	}

	if browseScope == "shared-drives" && parentID == "" {
		drives, err := c.ListSharedDrives(ctx)
		if err != nil {
			return nil, friendly(err)
		}
		out := make([]datasource.GDriveBrowseItem, 0, len(drives))
		for _, d := range drives {
			out = append(out, datasource.GDriveBrowseItem{
				ID:            d.ID,
				Kind:          KindFolder,
				MimeType:      MimeFolder,
				Title:         d.Name,
				URL:           FileURL(d.ID, KindFolder),
				IsSharedDrive: true,
			})
		}
		return out, nil
	}

	var clauses []string
	clauses = append(clauses, "trashed = false")

	q := strings.TrimSpace(query)
	if q != "" {
		esc := escapeDriveQuery(q)
		clauses = append(clauses, fmt.Sprintf("(name contains '%s' or fullText contains '%s')", esc, esc))
	} else if parentID != "" {
		pid, ok := NormalizeID(parentID)
		if !ok {
			return nil, userErr(ErrInaccessible, i18n.T("无效的 Google Drive 文件 ID 或链接"))
		}
		clauses = append(clauses, fmt.Sprintf("'%s' in parents", escapeDriveQuery(pid)))
	} else if g.Method != datasource.MethodGooglePicker {
		switch browseScope {
		case "shared-with-me":
			clauses = append(clauses, "sharedWithMe = true")
		case "my-drive", "":
			clauses = append(clauses, "'root' in parents")
		}
	}

	switch mimeFilter {
	case "folder":
		clauses = append(clauses, fmt.Sprintf("mimeType = '%s'", MimeFolder))
	case "doc":
		clauses = append(clauses, fmt.Sprintf("mimeType = '%s'", MimeDoc))
	case "sheet":
		clauses = append(clauses, fmt.Sprintf("mimeType = '%s'", MimeSheet))
	case "slide":
		clauses = append(clauses, fmt.Sprintf("mimeType = '%s'", MimeSlide))
	case "pdf":
		clauses = append(clauses, "mimeType = 'application/pdf'")
	}

	orderBy := "folder,modifiedTime desc"
	if q != "" {
		orderBy = "modifiedTime desc"
	}
	list, err := c.ListFiles(ctx, strings.Join(clauses, " and "), 50, "", orderBy)
	if err != nil {
		return nil, friendly(err)
	}
	out := make([]datasource.GDriveBrowseItem, 0, len(list.Files))
	for _, f := range list.Files {
		if f.Trashed || f.ID == "" {
			continue
		}
		kind := ClassifyKind(f.MimeType)
		effMime := f.MimeType
		if kind == KindShortcut && f.ShortcutDetails != nil {
			effMime = f.ShortcutDetails.TargetMimeType
			kind = ClassifyKind(effMime)
		}
		if kind == KindShortcut {
			kind = KindFile
		}
		pid := ""
		if len(f.Parents) > 0 {
			pid = f.Parents[0]
		}
		out = append(out, datasource.GDriveBrowseItem{
			ID:       f.ID,
			Kind:     kind,
			MimeType: effMime,
			Title:    strings.TrimSpace(f.Name),
			URL:      CleanURL(f.WebViewLink, f.ID, kind),
			ParentID: pid,
			Size:     f.sizeBytes(),
			EditedAt: f.editedAt(),
		})
	}
	return out, nil
}

// ---- Background incremental sync (Changes API) ----

func (l *Library) ensureLoop() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.started || l.scope == "" || l.loopCancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(l.base)
	l.loopID++
	id := l.loopID
	l.loopCancel = cancel
	go l.runLoop(ctx, id)
}

func (l *Library) runLoop(ctx context.Context, id uint64) {
	defer func() {
		l.mu.Lock()
		if l.loopID == id {
			l.loopCancel = nil
		}
		l.mu.Unlock()
	}()
	initial := time.NewTimer(l.opts.InitialDelay)
	defer initial.Stop()
	select {
	case <-ctx.Done():
		return
	case <-initial.C:
	case <-l.kick:
	}
	l.syncOnce(ctx)

	ticker := time.NewTicker(l.opts.Interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			l.syncOnce(ctx)
		case <-l.kick:
			l.syncOnce(ctx)
		}
	}
}

// SyncNow triggers an incremental sync immediately (joining an active sync).
func (l *Library) SyncNow(ctx context.Context) (datasource.GDriveSidebarState, error) {
	ctx, done := l.scoped(ctx, l.opts.SyncTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return l.snapshot(), err
	}
	l.syncOnce(ctx)
	return l.snapshot(), nil
}

func (l *Library) syncOnce(parent context.Context) {
	l.mu.Lock()
	if l.scope == "" || l.idx == nil {
		l.mu.Unlock()
		return
	}
	if l.syncing {
		done := l.syncDone
		l.mu.Unlock()
		select {
		case <-done:
		case <-parent.Done():
		}
		return
	}
	ctx, cancel := context.WithTimeout(parent, l.opts.SyncTimeout)
	stopBase := context.AfterFunc(l.base, cancel)
	gen, scope := l.gen, l.scope
	done := make(chan struct{})
	l.syncing = true
	l.syncDone = done
	l.syncCancel = cancel
	l.lastError = ""
	l.mu.Unlock()

	l.emit(datasource.GDriveSyncStarted)

	err := l.performIncrementalSync(ctx, gen, scope)

	stopBase()
	cancel()

	l.mu.Lock()
	l.syncing = false
	l.syncCancel = nil
	if gen == l.gen && scope == l.scope && l.idx != nil {
		if err != nil {
			if errors.Is(err, ErrReauth) {
				l.needsReauth = true
			}
			l.lastError = friendly(err).Error()
		} else {
			l.needsReauth = false
			l.lastError = ""
			l.idx.LastSyncedAt = l.opts.Now().UTC()
		}
	}
	close(done)
	l.mu.Unlock()

	l.persist()
	if err != nil {
		l.emit(datasource.GDriveSyncFailed)
	} else {
		l.emit(datasource.GDriveSyncFinished)
	}
}

func (l *Library) performIncrementalSync(ctx context.Context, gen uint64, scope string) error {
	c, _, sc, err := l.p.ensureClient(ctx)
	if err != nil {
		return err
	}
	if sc != scope {
		return errStale
	}

	l.mu.Lock()
	if gen != l.gen || scope != l.scope || l.idx == nil {
		l.mu.Unlock()
		return errStale
	}
	token := l.idx.ChangePageToken
	mounts := append([]datasource.GDriveMount(nil), l.idx.Mounts...)
	knownIDs := make(map[string]bool, len(l.idx.Nodes))
	expandedFolders := make(map[string]bool)
	for id, n := range l.idx.Nodes {
		knownIDs[id] = true
		if n.Kind == KindFolder && n.ChildrenLoaded {
			expandedFolders[id] = true
		}
	}
	l.mu.Unlock()

	// If no token yet, grab startPageToken and reconcile mounted roots & expanded folders.
	if token == "" {
		if startTok, terr := c.GetStartPageToken(ctx); terr == nil {
			l.mu.Lock()
			if gen == l.gen && scope == l.scope && l.idx != nil {
				l.idx.ChangePageToken = startTok
			}
			l.mu.Unlock()
		}
		return l.reconcileMountedNodes(ctx, c, gen, scope, mounts, expandedFolders)
	}

	// Incremental Changes API sync!
	changedFiles := map[string]changeEntry{}
	dirtyFolders := map[string]bool{}
	curTok := token
	for page := 0; page < 10; page++ {
		resp, err := c.ListChanges(ctx, curTok)
		if errors.Is(err, ErrChangeTokenExpired) {
			// Reset token and do a clean mounted reconciliation.
			if startTok, terr := c.GetStartPageToken(ctx); terr == nil {
				l.mu.Lock()
				if gen == l.gen && scope == l.scope && l.idx != nil {
					l.idx.ChangePageToken = startTok
				}
				l.mu.Unlock()
			}
			return l.reconcileMountedNodes(ctx, c, gen, scope, mounts, expandedFolders)
		}
		if err != nil {
			return err
		}
		for _, ch := range resp.Changes {
			if knownIDs[ch.FileID] {
				changedFiles[ch.FileID] = ch
			}
			if ch.File != nil {
				for _, pid := range ch.File.Parents {
					if expandedFolders[pid] {
						dirtyFolders[pid] = true
					}
				}
			}
		}
		if resp.NewStartPageToken != "" {
			l.mu.Lock()
			if gen == l.gen && scope == l.scope && l.idx != nil {
				l.idx.ChangePageToken = resp.NewStartPageToken
			}
			l.mu.Unlock()
			break
		}
		if resp.NextPageToken == "" {
			break
		}
		curTok = resp.NextPageToken
	}

	refreshed := 0
	for id, ch := range changedFiles {
		if refreshed >= l.opts.MaxRefreshPerSync {
			break
		}
		if ch.Removed || (ch.File != nil && ch.File.Trashed) {
			l.markInaccessible(gen, scope, id)
			refreshed++
			continue
		}
		if ch.File == nil {
			continue
		}
		if ch.File.MimeType == MimeFolder && expandedFolders[id] {
			dirtyFolders[id] = true
		}
		l.mu.Lock()
		if gen != l.gen || scope != l.scope || l.idx == nil {
			l.mu.Unlock()
			return errStale
		}
		n := l.idx.Nodes[id]
		wasCached := n != nil && n.Cached
		oldEdited := time.Time{}
		if n != nil {
			oldEdited = n.LastEditedAt
			applyDriveMeta(n, *ch.File, *ch.File, n.IsShortcut, n.TargetID)
			// Invalidate cached binary/text if remote modified time advanced.
			if wasCached && !ch.File.editedAt().IsZero() && !ch.File.editedAt().Equal(oldEdited) {
				l.cache.deleteNodeFiles(scope, n)
				n.Cached = false
				n.BlobFile = ""
				n.BlobAssets = nil
				n.HasSearchText = false
			}
			n.SyncedAt = l.opts.Now().UTC()
		}
		l.mu.Unlock()
		// Re-cache Docs/text files that the user had already opened so search stays fresh.
		if wasCached && ch.File.MimeType != MimeFolder && !ch.File.editedAt().Equal(oldEdited) {
			if _, rerr := l.Read(ctx, id, true); rerr != nil && errors.Is(rerr, ErrReauth) {
				return rerr
			}
		}
		refreshed++
	}

	for fid := range dirtyFolders {
		if refreshed >= l.opts.MaxRefreshPerSync {
			break
		}
		if err := l.refreshFolderChildren(ctx, c, gen, scope, fid); err != nil {
			if errors.Is(err, ErrReauth) {
				return err
			}
		}
		refreshed++
	}
	return nil
}

func (l *Library) reconcileMountedNodes(ctx context.Context, c *apiClient, gen uint64, scope string, mounts []datasource.GDriveMount, expandedFolders map[string]bool) error {
	refreshed := 0
	for _, m := range mounts {
		if refreshed >= l.opts.MaxRefreshPerSync {
			break
		}
		meta, err := c.GetFileMeta(ctx, m.ID)
		if errors.Is(err, ErrInaccessible) {
			l.markInaccessible(gen, scope, m.ID)
			refreshed++
			continue
		}
		if err != nil {
			if errors.Is(err, ErrReauth) {
				return err
			}
			continue
		}
		resolved, isSc, tid, rerr := c.ResolveShortcut(ctx, meta)
		if errors.Is(rerr, ErrInaccessible) {
			l.markInaccessible(gen, scope, m.ID)
			refreshed++
			continue
		}
		if rerr != nil {
			continue
		}
		l.mu.Lock()
		if gen != l.gen || scope != l.scope || l.idx == nil {
			l.mu.Unlock()
			return errStale
		}
		n := l.ensureNodeLocked(m.ID)
		wasCached := n != nil && n.Cached
		changed := n != nil && !resolved.editedAt().IsZero() && !resolved.editedAt().Equal(n.LastEditedAt)
		if n != nil {
			applyDriveMeta(n, meta, resolved, isSc, tid)
			n.SyncedAt = l.opts.Now().UTC()
			for i := range l.idx.Mounts {
				if l.idx.Mounts[i].ID == m.ID {
					l.idx.Mounts[i].Title = n.Title
					l.idx.Mounts[i].Kind = n.Kind
					l.idx.Mounts[i].MimeType = n.MimeType
					l.idx.Mounts[i].URL = n.URL
					break
				}
			}
		}
		l.mu.Unlock()
		if wasCached && changed && resolved.MimeType != MimeFolder {
			if _, rerr := l.Read(ctx, m.ID, true); rerr != nil && errors.Is(rerr, ErrReauth) {
				return rerr
			}
		}
		refreshed++
	}

	for fid := range expandedFolders {
		if refreshed >= l.opts.MaxRefreshPerSync {
			break
		}
		if err := l.refreshFolderChildren(ctx, c, gen, scope, fid); err != nil && errors.Is(err, ErrReauth) {
			return err
		}
		refreshed++
	}
	return nil
}

func (l *Library) refreshFolderChildren(ctx context.Context, c *apiClient, gen uint64, scope, folderID string) error {
	meta, err := c.GetFileMeta(ctx, folderID)
	if errors.Is(err, ErrInaccessible) {
		l.markInaccessible(gen, scope, folderID)
		return nil
	}
	if err != nil {
		return err
	}
	resolved, isSc, tid, err := c.ResolveShortcut(ctx, meta)
	if errors.Is(err, ErrInaccessible) {
		l.markInaccessible(gen, scope, folderID)
		return nil
	}
	if err != nil || resolved.MimeType != MimeFolder {
		return err
	}
	driveQ := fmt.Sprintf("trashed = false and '%s' in parents", escapeDriveQuery(resolved.ID))
	list, err := c.ListFiles(ctx, driveQ, 100, "", "folder,name_natural")
	if err != nil {
		return err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if gen != l.gen || scope != l.scope || l.idx == nil {
		return errStale
	}
	n := l.ensureNodeLocked(folderID)
	if n != nil {
		applyDriveMeta(n, meta, resolved, isSc, tid)
		l.setChildrenLocked(n, list.Files)
		n.SyncedAt = l.opts.Now().UTC()
	}
	return nil
}
