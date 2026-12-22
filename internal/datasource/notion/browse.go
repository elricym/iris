package notion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	// browse lists mountable pages and databases (query "" = a default list).
	browse(ctx context.Context, query string) ([]datasource.RemoteItem, error)
	// entries lists a database's pages.
	entries(ctx context.Context, dbID string) ([]datasource.RemoteItem, bool, error)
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

// Browse lists pages and databases the user can mount: matches for query,
// or (query "") a default list of favorite, private and recent pages plus
// databases. Database entries are included, marked by ParentID.
func (p *Provider) Browse(ctx context.Context, query string) ([]datasource.RemoteItem, error) {
	var items []datasource.RemoteItem
	_, err := p.browse(ctx, func(d driver, _ datasource.AuthInfo) error {
		var err error
		items, err = d.browse(ctx, query)
		return err
	})
	if items == nil {
		items = []datasource.RemoteItem{}
	}
	return items, err
}

// DatabaseEntries lists the pages of a database (or data source).
func (p *Provider) DatabaseEntries(ctx context.Context, rawID string) ([]datasource.RemoteItem, bool, error) {
	id, ok := NormalizeID(rawID)
	if !ok {
		return nil, false, userErr(ErrInaccessible, i18n.T("无效的 Notion 页面 ID 或链接"))
	}
	var items []datasource.RemoteItem
	var truncated bool
	_, err := p.browse(ctx, func(d driver, _ datasource.AuthInfo) error {
		var err error
		items, truncated, err = d.entries(ctx, id)
		return err
	})
	if items == nil {
		items = []datasource.RemoteItem{}
	}
	return items, truncated, err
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

// Root listing over MCP. When the server offers notion-list-pages it is used
// first (it lists pages without needing a query). Otherwise, or when it
// returns nothing, notion-search is asked for everything (an empty query)
// and then for broader probes; a query the server rejects or that returns no
// results moves on to the next one. Results are a sample (search is semantic
// and capped), so the listing is never treated as exhaustive.
var mcpRootQueries = []string{"", " ", "notion"}

const (
	toolListPages       = "notion-list-pages"
	mcpRootSearchLimit  = 100
	mcpListPagesMaxRuns = 5
)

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
	if d.has(toolListPages) {
		roots, err := d.listPages(ctx, workspace)
		switch {
		case err == nil && len(roots) > 0:
			return roots, false, nil
		case err != nil && !queryRejected(err):
			return nil, false, err
		case err != nil:
			lastErr = err
		}
	}
	for _, q := range mcpRootQueries {
		hits, err := d.search(ctx, q, mcpRootSearchLimit)
		if err != nil {
			if !queryRejected(err) {
				return nil, false, err
			}
			lastErr = err
			continue
		}
		if roots := organizeRoots(hits, workspace); len(roots) > 0 {
			return roots, false, nil
		}
		// An empty answer is not proof that the workspace is empty: try the
		// next query before giving up.
		lastErr = nil
	}
	if lastErr != nil {
		return nil, false, lastErr
	}
	return []datasource.RemoteItem{}, false, nil
}

// mcpListedPage is one page of a notion-list-pages result. The parent may be
// an object ({"type":"workspace"} / {"type":"page_id","page_id":…}) or an id
// or URL string.
type mcpListedPage struct {
	mcpSearchHit
	Object         string          `json:"object"`
	Parent         json.RawMessage `json:"parent"`
	ParentID       string          `json:"parent_id"`
	ParentURL      string          `json:"parent_url"`
	LastEditedTime json.RawMessage `json:"last_edited_time"`
}

// parent returns the parent kind ("workspace", "page", "database", "") and id.
func (p mcpListedPage) parent() (kind, id string) {
	if ref := firstNonEmpty(p.ParentID, p.ParentURL); ref != "" {
		pid, _ := NormalizeID(ref)
		return "page", pid
	}
	if len(p.Parent) == 0 {
		return "", ""
	}
	var s string
	if json.Unmarshal(p.Parent, &s) == nil {
		if strings.EqualFold(strings.TrimSpace(s), "workspace") {
			return "workspace", ""
		}
		pid, _ := NormalizeID(s)
		return "page", pid
	}
	var rp restParent
	var obj struct {
		Workspace bool   `json:"workspace"`
		URL       string `json:"url"`
		ID        string `json:"id"`
	}
	_ = json.Unmarshal(p.Parent, &obj)
	if json.Unmarshal(p.Parent, &rp) != nil {
		return "", ""
	}
	switch {
	case rp.Type == "workspace" || obj.Workspace:
		return "workspace", ""
	case rp.Type == "data_source_id" || rp.Type == "database_id":
		return "database", rp.id()
	}
	if id := rp.id(); id != "" {
		return "page", id
	}
	pid, _ := NormalizeID(firstNonEmpty(obj.URL, obj.ID))
	return "page", pid
}

// item converts a listed page (live results carry url, title, type and,
// for database entries, parent_data_source_url, but no id or edit time).
func (p mcpListedPage) item() (datasource.RemoteItem, bool) {
	id, ok := NormalizeID(p.ID)
	if !ok {
		id, ok = NormalizeID(p.URL)
	}
	if !ok {
		return datasource.RemoteItem{}, false
	}
	kind := kindPage
	switch strings.ToLower(firstNonEmpty(p.Type, p.Object)) {
	case "database", "data_source", "data-source", "collection":
		kind = kindDatabase
	}
	it := datasource.RemoteItem{ID: id, Kind: kind, Title: strings.TrimSpace(p.Title), URL: cleanURL(p.URL, id), Path: parsePath(p.Path, p.Title)}
	it.EditedAt, it.EditedLabel = parseTimestamp(p.Timestamp)
	if it.EditedAt.IsZero() && len(p.LastEditedTime) > 0 {
		it.EditedAt, it.EditedLabel = parseTimestamp(p.LastEditedTime)
	}
	if ds, ok := NormalizeID(p.ParentDataSourceURL); ok {
		it.ParentID = ds
	}
	return it, true
}

func parseMCPListPages(res *mcpclient.CallToolResult) ([]mcpListedPage, string, error) {
	for _, p := range toolPayloads(res) {
		var doc map[string]json.RawMessage
		if json.Unmarshal(p, &doc) != nil {
			continue
		}
		for _, key := range []string{"results", "pages", "items"} {
			raw, ok := doc[key]
			if !ok {
				continue
			}
			var pages []mcpListedPage
			if json.Unmarshal(raw, &pages) != nil {
				continue
			}
			var next string
			for _, k := range []string{"nextCursor", "next_cursor", "cursor"} {
				if json.Unmarshal(doc[k], &next) == nil && next != "" {
					break
				}
			}
			var hasMore bool
			if raw, ok := doc["has_more"]; ok && json.Unmarshal(raw, &hasMore) == nil && !hasMore {
				next = ""
			}
			return pages, next, nil
		}
	}
	return nil, "", fmt.Errorf("%w: notion-list-pages result has no page list", ErrUnexpected)
}

// listPages lists pages with notion-list-pages (following its cursor a few
// times) and picks the top-level ones: pages whose parent is the workspace,
// else pages whose parent is not listed, else (no parent information) the
// breadcrumb rules of organizeRoots.
func (d *mcpDriver) listPages(ctx context.Context, workspace string) ([]datasource.RemoteItem, error) {
	schema := d.tools[toolListPages].InputSchema
	cursorArg := ""
	for _, k := range []string{"start_cursor", "cursor"} {
		if schemaHasProperty(schema, k) {
			cursorArg = k
			break
		}
	}
	var pages []mcpListedPage
	// The live tool requires a "source"; the private section holds the
	// user's own top-level pages, favorites the pages they care about.
	sources := []string{""}
	if schemaHasProperty(schema, "source") {
		sources = []string{"private", "favorites"}
	}
	for _, source := range sources {
		cursor := ""
		for run := 0; run < mcpListPagesMaxRuns; run++ {
			args := map[string]any{}
			if source != "" {
				args["source"] = source
			}
			switch {
			case schemaHasProperty(schema, "limit"):
				args["limit"] = mcpRootSearchLimit
			case schemaHasProperty(schema, "page_size"):
				args["page_size"] = mcpRootSearchLimit
			}
			if cursor != "" && cursorArg != "" {
				args[cursorArg] = cursor
			}
			res, err := d.call(ctx, toolListPages, args)
			if err != nil {
				return nil, err
			}
			batch, next, err := parseMCPListPages(res)
			if err != nil {
				return nil, err
			}
			pages = append(pages, batch...)
			if next == "" || cursorArg == "" || next == cursor {
				break
			}
			cursor = next
		}
	}

	type entry struct {
		item       datasource.RemoteItem
		parentKind string
		parentID   string
	}
	var entries []entry
	ids := map[string]bool{}
	hasParentInfo := false
	for _, p := range pages {
		id, ok := NormalizeID(p.ID)
		if !ok {
			id, ok = NormalizeID(p.URL)
		}
		if !ok || ids[id] {
			continue
		}
		ids[id] = true
		kind := kindPage
		switch strings.ToLower(firstNonEmpty(p.Type, p.Object)) {
		case "database", "data_source", "data-source", "collection":
			kind = kindDatabase
		}
		it := datasource.RemoteItem{ID: id, Kind: kind, Title: strings.TrimSpace(p.Title), URL: cleanURL(p.URL, id), Path: parsePath(p.Path, p.Title)}
		it.EditedAt, it.EditedLabel = parseTimestamp(p.Timestamp)
		if it.EditedAt.IsZero() && len(p.LastEditedTime) > 0 {
			it.EditedAt, it.EditedLabel = parseTimestamp(p.LastEditedTime)
		}
		pk, pid := p.parent()
		if pk != "" {
			hasParentInfo = true
		}
		if dsID, ok := NormalizeID(p.ParentDataSourceURL); ok {
			// A database row; organizeRoots skips items with a ParentID.
			pk, pid, it.ParentID = "database", dsID, dsID
		}
		entries = append(entries, entry{item: it, parentKind: pk, parentID: pid})
	}
	if !hasParentInfo {
		items := make([]datasource.RemoteItem, len(entries))
		for i, e := range entries {
			items[i] = e.item
		}
		return organizeRoots(items, workspace), nil
	}
	var workspaceRoots, topmost []datasource.RemoteItem
	for _, e := range entries {
		it := e.item
		it.Path, it.ParentID = nil, ""
		switch {
		case e.parentKind == "workspace":
			workspaceRoots = append(workspaceRoots, it)
		case e.parentKind == "database":
			// A database row: shown inside its database, never as a root.
		case e.parentID == "" || !ids[e.parentID]:
			topmost = append(topmost, it)
		}
	}
	roots := workspaceRoots
	if len(roots) == 0 {
		roots = topmost
	}
	sortItems(roots)
	return roots, nil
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
func (d *mcpDriver) refresh(ctx context.Context, id string, known time.Time, want refreshWant) (nodeSnapshot, error) {
	f, err := d.fetchParsed(ctx, id)
	if err != nil {
		return nodeSnapshot{}, err
	}
	if f.Item.Kind == kindDatabase {
		// A database is a container: its children are its entries and it
		// has no page content.
		snap := nodeSnapshot{Item: f.Item, Changed: true}
		if want.children {
			entries, truncated, err := d.databaseEntries(ctx, id, f.DataSources)
			if err != nil {
				return nodeSnapshot{}, err
			}
			snap.ChildrenKnown, snap.Children, snap.Truncated = true, entries, truncated
		}
		return snap, nil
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
		// A database is a container: its children are its entries and it
		// has no page content.
		if want.children {
			entries, truncated, err := d.databaseEntries(ctx, id)
			if err != nil {
				return nodeSnapshot{}, err
			}
			snap.ChildrenKnown, snap.Children, snap.Truncated = true, entries, truncated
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
