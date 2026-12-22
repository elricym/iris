package notion

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"iris/internal/datasource"
	"iris/internal/i18n"
	"iris/internal/mcpclient"
)

// Lazy browsing for the sidebar: the root listing, one level of children at
// a time, and a change-aware refresh used by the incremental sync. Nothing
// here walks the whole workspace.

var _ datasource.TreeBrowser = (*Provider)(nil)

// refreshWant says what a refresh should return when the node changed.
type refreshWant struct {
	children bool
	content  bool
}

// nodeSnapshot is a node's current remote state.
type nodeSnapshot struct {
	Item datasource.RemoteItem
	// Changed: the node was edited since the known version (always true when
	// the known version or the remote edit time is unknown).
	Changed bool
	// ChildrenKnown: Children is the node's complete child list as far as
	// the driver can see (see Truncated).
	ChildrenKnown bool
	Children      []datasource.RemoteItem
	Truncated     bool
	// Page is the node's content when requested (or free, as with MCP).
	Page *datasource.RemotePage
}

// browser is the driver part behind lazy browsing.
type browser interface {
	// listRoots returns the top-level items; complete reports whether the
	// listing is exhaustive (REST) or a best-effort sample (MCP search).
	listRoots(ctx context.Context, workspace string) (roots []datasource.RemoteItem, complete bool, err error)
	refresh(ctx context.Context, id string, known time.Time, want refreshWant) (nodeSnapshot, error)
}

// cacheScope derives the local cache directory name for one stored
// credential. It changes with every new sign-in or token, so a cache can
// never be shown under another account.
func cacheScope(credentialFingerprint string) string {
	return fingerprint("iris-sidebar-cache", credentialFingerprint)
}

// activeScope returns the cache scope of the active credential without
// contacting Notion (only the credential store is read), so the cached tree
// stays readable offline. ErrNotConnected when no credential is active.
func (p *Provider) activeScope(ctx context.Context) (scope, method string, err error) {
	store, err := p.credStore()
	if err != nil {
		return "", "", friendly(err)
	}
	p.openMu.Lock()
	defer p.openMu.Unlock()
	st, err := p.resolveActive(ctx, store)
	if err != nil {
		return "", "", friendly(err)
	}
	if st == nil {
		return "", "", ErrNotConnected
	}
	return cacheScope(st.fingerprint), st.method, nil
}

// knownInfo returns the validated connection info for scope, if a session
// for it is open.
func (p *Provider) knownInfo(scope string) (datasource.AuthInfo, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.sess == nil || cacheScope(p.sess.fingerprint) != scope {
		return datasource.AuthInfo{}, false
	}
	return p.sess.info, true
}

// browse runs fn against the active session's driver and returns the scope
// it ran under, so callers can drop results that belong to a connection that
// was replaced meanwhile.
func (p *Provider) browse(ctx context.Context, fn func(d driver, info datasource.AuthInfo) error) (string, error) {
	s, _, err := p.session(ctx)
	if err != nil {
		return "", friendly(err)
	}
	scope := cacheScope(s.fingerprint)
	if err := fn(s.drv, s.info); err != nil {
		p.forget(s, err)
		return scope, friendly(err)
	}
	return scope, nil
}

func (p *Provider) listRoots(ctx context.Context) ([]datasource.RemoteItem, bool, string, error) {
	var roots []datasource.RemoteItem
	var complete bool
	scope, err := p.browse(ctx, func(d driver, info datasource.AuthInfo) error {
		var err error
		roots, complete, err = d.listRoots(ctx, info.WorkspaceName)
		return err
	})
	if roots == nil {
		roots = []datasource.RemoteItem{}
	}
	return roots, complete, scope, err
}

func (p *Provider) refreshNode(ctx context.Context, rawID string, known time.Time, want refreshWant) (nodeSnapshot, string, error) {
	id, ok := NormalizeID(rawID)
	if !ok {
		return nodeSnapshot{}, "", userErr(ErrInaccessible, i18n.T("无效的 Notion 页面 ID 或链接"))
	}
	var snap nodeSnapshot
	scope, err := p.browse(ctx, func(d driver, _ datasource.AuthInfo) error {
		var err error
		snap, err = d.refresh(ctx, id, known, want)
		return err
	})
	if err == nil {
		snap.Item.ID = id
	}
	return snap, scope, err
}

// ListRoots returns the top-level pages and databases of the workspace.
func (p *Provider) ListRoots(ctx context.Context) ([]datasource.RemoteItem, error) {
	roots, _, _, err := p.listRoots(ctx)
	return roots, err
}

// ListChildren returns the immediate child pages and databases of a page.
func (p *Provider) ListChildren(ctx context.Context, remoteID string) (datasource.RemoteChildren, error) {
	snap, _, err := p.refreshNode(ctx, remoteID, time.Time{}, refreshWant{children: true})
	if err != nil {
		return datasource.RemoteChildren{}, err
	}
	items := snap.Children
	if items == nil {
		items = []datasource.RemoteItem{}
	}
	return datasource.RemoteChildren{Parent: snap.Item, Items: items, Truncated: snap.Truncated, Page: snap.Page}, nil
}

// ---- root organization ----

// organizeRoots picks the top of the hierarchy from search hits that only
// carry their ancestors' titles: a hit is a root when it has no ancestors, or
// when none of its ancestors is among the hits and it is the shallowest such
// hit of its branch. Database rows are never roots. A leading breadcrumb
// shared by every hit (the workspace or teamspace label) is ignored.
func organizeRoots(hits []datasource.RemoteItem, workspace string) []datasource.RemoteItem {
	norm := func(s string) string { return strings.ToLower(strings.TrimSpace(s)) }
	titles := map[string]bool{}
	for _, h := range hits {
		if t := norm(h.Title); t != "" {
			titles[t] = true
		}
	}
	// A breadcrumb every hit starts with, that no hit is titled with, is a
	// container label rather than a page.
	shared := ""
	for i, h := range hits {
		first := ""
		if len(h.Path) > 0 {
			first = norm(h.Path[0])
		}
		if i == 0 {
			shared = first
		} else if first != shared {
			shared = ""
			break
		}
	}
	if titles[shared] {
		shared = ""
	}
	ws := norm(workspace)

	type cand struct {
		item  datasource.RemoteItem
		anc   []string
		depth int
	}
	var direct []datasource.RemoteItem
	orphans := map[string][]cand{}
	var order []string
	seen := map[string]bool{}
	for _, h := range hits {
		if h.ID == "" || seen[h.ID] || h.ParentID != "" {
			continue
		}
		seen[h.ID] = true
		anc := make([]string, 0, len(h.Path))
		for i, a := range h.Path {
			a = norm(a)
			if a == "" || (i == 0 && (a == shared || a == ws)) {
				continue
			}
			anc = append(anc, a)
		}
		it := h
		it.Path, it.Snippet, it.ParentID = nil, "", ""
		if len(anc) == 0 {
			direct = append(direct, it)
			continue
		}
		visibleAncestor := false
		for _, a := range anc {
			if titles[a] {
				visibleAncestor = true
				break
			}
		}
		if visibleAncestor {
			continue
		}
		if _, ok := orphans[anc[0]]; !ok {
			order = append(order, anc[0])
		}
		orphans[anc[0]] = append(orphans[anc[0]], cand{item: it, anc: anc, depth: len(anc)})
	}
	roots := direct
	for _, key := range order {
		group := orphans[key]
		minDepth := group[0].depth
		for _, c := range group {
			minDepth = min(minDepth, c.depth)
		}
		for _, c := range group {
			if c.depth == minDepth {
				roots = append(roots, c.item)
			}
		}
	}
	sortItems(roots)
	return roots
}

func sortItems(items []datasource.RemoteItem) {
	sort.SliceStable(items, func(i, j int) bool {
		a, b := strings.ToLower(items[i].Title), strings.ToLower(items[j].Title)
		if a != b {
			return a < b
		}
		return items[i].ID < items[j].ID
	})
}

func refItems(parentID string, refs []childRef) []datasource.RemoteItem {
	items := make([]datasource.RemoteItem, 0, len(refs))
	for _, c := range refs {
		u := c.URL
		if u == "" {
			u = PageURL(c.ID)
		}
		items = append(items, datasource.RemoteItem{ID: c.ID, Kind: c.Kind, Title: c.Title, URL: u, ParentID: parentID, EditedAt: c.EditedAt, EditedLabel: c.EditedLabel})
	}
	return items
}

func changedSince(known, remote time.Time) bool {
	return known.IsZero() || remote.IsZero() || !remote.Equal(known)
}

// ---- MCP driver ----

// Notion's notion-search tool needs a query. Iris first asks for everything
// (an empty query); if the server rejects that, it falls back to broader
// probes. Results are a sample (search is semantic and capped), so the
// listing is never treated as exhaustive.
var mcpRootQueries = []string{"", " ", "notion"}

const mcpRootSearchLimit = 100

// queryRejected reports a search refused for its arguments (as opposed to
// auth, rate limits, network failures or cancellation).
func queryRejected(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, datasource.ErrRateLimited) {
		return false
	}
	var re *datasource.RetryableError
	if errors.As(err, &re) {
		return false
	}
	var ae *apiError
	if errors.As(err, &ae) {
		return ae.kind == nil
	}
	return errors.Is(err, ErrUnexpected)
}

func (d *mcpDriver) listRoots(ctx context.Context, workspace string) ([]datasource.RemoteItem, bool, error) {
	var lastErr error
	for _, q := range mcpRootQueries {
		hits, err := d.search(ctx, q, mcpRootSearchLimit)
		if err == nil {
			return organizeRoots(hits, workspace), false, nil
		}
		if !queryRejected(err) {
			return nil, false, err
		}
		lastErr = err
	}
	return nil, false, lastErr
}

func (d *mcpDriver) fetchParsed(ctx context.Context, id string) (mcpFetched, error) {
	res, err := d.call(ctx, toolFetch, map[string]any{"id": id})
	if err != nil {
		return mcpFetched{}, err
	}
	return parseMCPFetch(id, res)
}

// refresh fetches the page: with MCP one notion-fetch returns metadata,
// children and content together, so all of it is returned.
func (d *mcpDriver) refresh(ctx context.Context, id string, known time.Time, _ refreshWant) (nodeSnapshot, error) {
	f, err := d.fetchParsed(ctx, id)
	if err != nil {
		return nodeSnapshot{}, err
	}
	page := mcpPage(id, f)
	return nodeSnapshot{
		Item:          f.Item,
		Changed:       changedSince(known, f.Item.EditedAt),
		ChildrenKnown: true,
		Children:      page.Children,
		Truncated:     f.Truncated,
		Page:          &page,
	}, nil
}

func mcpPage(id string, f mcpFetched) datasource.RemotePage {
	var children []datasource.RemoteItem
	if f.Item.Kind != kindDatabase {
		children = refItems(id, f.Children)
	}
	return datasource.RemotePage{
		Meta:      datasource.RemotePageMeta{ID: f.Item.ID, Title: f.Item.Title, URL: f.Item.URL, EditedAt: f.Item.EditedAt},
		Markdown:  normalizeMCPMarkdown(f.Markdown),
		Assets:    f.Assets,
		Children:  children,
		Truncated: f.Truncated,
	}
}

// ---- REST driver ----

const restRootSearchPages = 5

// listRoots pages through /v1/search. Pages whose parent is the workspace
// are the roots; an integration that was only added to nested pages sees
// none of those, so the topmost shared pages (whose parent is not visible)
// are used instead.
func (d *restDriver) listRoots(ctx context.Context, _ string) ([]datasource.RemoteItem, bool, error) {
	var objs []restObject
	cursor := ""
	complete := false
	for page := 0; page < restRootSearchPages; page++ {
		body := map[string]any{"page_size": restSearchMaxPageSize}
		if cursor != "" {
			body["start_cursor"] = cursor
		}
		var res struct {
			Results    []restObject `json:"results"`
			HasMore    bool         `json:"has_more"`
			NextCursor string       `json:"next_cursor"`
		}
		if err := d.do(ctx, http.MethodPost, "/v1/search", nil, body, &res); err != nil {
			return nil, false, err
		}
		objs = append(objs, res.Results...)
		if !res.HasMore || res.NextCursor == "" {
			complete = true
			break
		}
		cursor = res.NextCursor
	}
	ids := map[string]bool{}
	for _, o := range objs {
		if id, ok := NormalizeID(o.ID); ok {
			ids[id] = true
		}
	}
	var workspaceRoots, topmost []datasource.RemoteItem
	seen := map[string]bool{}
	for _, o := range objs {
		it, ok := o.item()
		if !ok || seen[it.ID] {
			continue
		}
		seen[it.ID] = true
		parentID := it.ParentID
		it.ParentID = ""
		switch {
		case o.Parent.Type == "workspace":
			workspaceRoots = append(workspaceRoots, it)
		case o.Parent.Type == "data_source_id" || o.Parent.Type == "database_id" && o.Object == "page":
			// A database row: shown inside its database, never as a root.
		case parentID == "" || !ids[parentID]:
			topmost = append(topmost, it)
		}
	}
	roots := workspaceRoots
	if len(roots) == 0 {
		roots = topmost
	}
	sortItems(roots)
	return roots, complete, nil
}

func (d *restDriver) refresh(ctx context.Context, id string, known time.Time, want refreshWant) (nodeSnapshot, error) {
	item, err := d.readRoot(ctx, id)
	if err != nil {
		return nodeSnapshot{}, err
	}
	snap := nodeSnapshot{Item: item, Changed: changedSince(known, item.EditedAt)}
	if !snap.Changed {
		return snap, nil
	}
	if item.Kind == kindDatabase {
		// Database entries are not listed yet: the database is a leaf.
		snap.ChildrenKnown = true
		if want.content {
			snap.Page = &datasource.RemotePage{Meta: datasource.RemotePageMeta{ID: id, Title: item.Title, URL: item.URL, EditedAt: item.EditedAt}}
		}
		return snap, nil
	}
	switch {
	case want.content:
		md, refs, truncated, err := d.renderPage(ctx, id)
		if err != nil {
			return nodeSnapshot{}, err
		}
		snap.ChildrenKnown, snap.Children, snap.Truncated = true, refItems(id, refs), truncated
		snap.Page = &datasource.RemotePage{
			Meta:      datasource.RemotePageMeta{ID: id, Title: item.Title, URL: item.URL, EditedAt: item.EditedAt},
			Markdown:  md,
			Children:  snap.Children,
			Truncated: truncated,
		}
	case want.children:
		refs, truncated, err := d.listChildPages(ctx, id)
		if err != nil {
			return nodeSnapshot{}, err
		}
		snap.ChildrenKnown, snap.Children, snap.Truncated = true, refItems(id, refs), truncated
	}
	return snap, nil
}

// notionHref turns a rich-text link into an absolute link: Notion's own
// "/<id>" links become page links, http(s) and mailto links are kept,
// anything else is dropped.
func notionHref(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if strings.HasPrefix(s, "/") {
		path := strings.TrimPrefix(s, "/")
		if i := strings.IndexAny(path, "?#"); i >= 0 {
			path = path[:i]
		}
		if id, ok := bareID(path); ok {
			return PageURL(id)
		}
		if m := trailingHexID.FindStringSubmatch(path); m != nil {
			return PageURL(strings.ToLower(m[1]))
		}
		return ""
	}
	u, err := url.Parse(s)
	if err != nil {
		return ""
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "mailto":
		return u.String()
	}
	return ""
}

// errIsAuth reports failures that mean the connection itself is unusable.
func errIsAuth(err error) bool {
	return errors.Is(err, ErrReauthRequired) || errors.Is(err, mcpclient.ErrReauthRequired) ||
		errors.Is(err, mcpclient.ErrUnauthorized) || errors.Is(err, mcpclient.ErrRevoked) ||
		errors.Is(err, ErrNotConnected) || errors.Is(err, mcpclient.ErrGrantReplaced)
}
