package notion

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"iris/internal/datasource"
	"iris/internal/mcpclient"
)

// Tools of Notion's hosted MCP server (https://mcp.notion.com/mcp) used here.
const (
	toolSearch   = "notion-search"
	toolFetch    = "notion-fetch"
	toolGetSelf  = "notion-get-self"
	toolGetUsers = "notion-get-users"
)

// mcpDriver is the primary driver: one browser sign-in (OAuth 2.1 + PKCE +
// DCR via internal/mcpclient) covers every page the user can see, search is
// semantic, and pages come back as Notion-flavored Markdown.
type mcpDriver struct {
	client  *mcpclient.Client
	limiter *datasource.Limiter
	tools   map[string]mcpclient.Tool
}

func newMCPDriver(endpoint string, hc *http.Client, ts mcpclient.TokenSource, limiter *datasource.Limiter) (*mcpDriver, error) {
	c, err := mcpclient.NewClient(endpoint, mcpclient.ClientOptions{
		HTTPClient:  hc,
		TokenSource: ts,
		ClientInfo:  mcpclient.Implementation{Name: "iris", Title: "Iris", Version: "0.1"},
	})
	if err != nil {
		return nil, err
	}
	return &mcpDriver{client: c, limiter: limiter}, nil
}

func (d *mcpDriver) method() string { return datasource.MethodMCPOAuth }

// mcpFeatures: canRevoke is whether the grant names a revocation endpoint.
func mcpFeatures(identity, canRevoke bool) map[string]bool {
	return map[string]bool{
		datasource.FeatureSemanticSearch:    true,
		datasource.FeatureSearchSnippets:    true,
		datasource.FeatureBreadcrumbs:       true,
		datasource.FeatureFetchMarkdown:     true,
		datasource.FeatureWorkspaceWide:     true,
		datasource.FeatureRemoteRevocation:  canRevoke,
		datasource.FeatureWorkspaceIdentity: identity,
	}
}

// validate (re)discovers the tools and the identity behind the grant. It is
// run on every connect and whenever the stored credential changes.
func (d *mcpDriver) validate(ctx context.Context) (identity, error) {
	var tools []mcpclient.Tool
	err := d.limiter.Do(ctx, func(ctx context.Context) error {
		var err error
		tools, err = d.client.ListTools(ctx)
		return classifyMCP(err, nil)
	})
	if err != nil {
		return identity{}, err
	}
	d.tools = map[string]mcpclient.Tool{}
	for _, t := range tools {
		d.tools[t.Name] = t
	}
	if _, ok := d.tools[toolSearch]; !ok {
		return identity{}, fmt.Errorf("%w: %s", ErrMissingTools, toolSearch)
	}
	if _, ok := d.tools[toolFetch]; !ok {
		return identity{}, fmt.Errorf("%w: %s", ErrMissingTools, toolFetch)
	}
	// Identity is best effort: the tool set differs between server versions.
	var id identity
	switch {
	case d.has(toolGetSelf):
		id = d.identityFrom(ctx, toolGetSelf, map[string]any{})
	case d.has(toolGetUsers):
		id = d.identityFrom(ctx, toolGetUsers, map[string]any{"user_id": "self"})
	}
	return id, ctx.Err()
}

func (d *mcpDriver) has(tool string) bool { _, ok := d.tools[tool]; return ok }

func (d *mcpDriver) identityFrom(ctx context.Context, tool string, args map[string]any) identity {
	res, err := d.call(ctx, tool, args)
	if err != nil {
		return identity{}
	}
	var id identity
	for _, p := range toolPayloads(res) {
		var v any
		if json.Unmarshal(p, &v) != nil {
			continue
		}
		if id.Workspace == "" {
			id.Workspace = findString(v, "workspace_name", "workspaceName")
		}
		// For a bot, the person who authorized it is the useful label.
		if id.Account == "" {
			id.Account = findString(findValue(v, "owner"), "name", "email")
		}
		if id.Account == "" {
			id.Account = findString(v, "name", "email")
		}
	}
	return id
}

// call invokes a tool under the connection's limiter and classifies failures.
func (d *mcpDriver) call(ctx context.Context, tool string, args map[string]any) (*mcpclient.CallToolResult, error) {
	var res *mcpclient.CallToolResult
	err := d.limiter.Do(ctx, func(ctx context.Context) error {
		r, err := d.client.CallTool(ctx, tool, args)
		res = r
		return classifyMCP(err, r)
	})
	return res, err
}

func (d *mcpDriver) search(ctx context.Context, query string, limit int) ([]datasource.RemoteItem, error) {
	args := map[string]any{"query": query}
	if t, ok := d.tools[toolSearch]; ok && schemaHasProperty(t.InputSchema, "query_type") {
		args["query_type"] = "internal"
	}
	res, err := d.call(ctx, toolSearch, args)
	if err != nil {
		return nil, err
	}
	return parseMCPSearch(res, limit)
}

func (d *mcpDriver) readNode(ctx context.Context, ref childRef, root bool) (nodeData, error) {
	res, err := d.call(ctx, toolFetch, map[string]any{"id": ref.ID})
	if err != nil {
		return nodeData{}, err
	}
	f, err := parseMCPFetch(ref.ID, res)
	if err != nil {
		return nodeData{}, err
	}
	nd := nodeData{Item: f.Item, Children: f.Children}
	if f.Truncated {
		nd.TruncatedBy = datasource.TruncatedRemote
	}
	if f.Item.Kind == kindDatabase {
		// Database entries are not expanded yet: the database is a read-only leaf.
		nd.Children = nil
	}
	return nd, nil
}

func (d *mcpDriver) fetchPage(ctx context.Context, id string) (datasource.RemotePage, error) {
	f, err := d.fetchParsed(ctx, id)
	if err != nil {
		return datasource.RemotePage{}, err
	}
	if f.Item.Kind == kindDatabase {
		return datasource.RemotePage{}, ErrNotAPage
	}
	return mcpPage(id, f), nil
}

func (d *mcpDriver) close() {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = d.client.Close(ctx)
}

// ---- failure classification ----

// mcpErrorInfo is the error shape Notion's MCP server reports in a tool
// result: structuredContent.error (or the JSON text content) with a code, an
// HTTP-like status and, for rate limits, retry_after_seconds.
type mcpErrorInfo struct {
	Code              string   `json:"code"`
	Status            int      `json:"status"`
	Message           string   `json:"message"`
	RetryAfterSeconds *float64 `json:"retry_after_seconds"`
}

func toolErrorInfo(res *mcpclient.CallToolResult) (info mcpErrorInfo, text string) {
	if res == nil {
		return
	}
	for _, p := range toolPayloads(res) {
		var wrapped struct {
			Error json.RawMessage `json:"error"`
		}
		if json.Unmarshal(p, &wrapped) == nil && len(wrapped.Error) > 0 && wrapped.Error[0] == '{' {
			_ = json.Unmarshal(wrapped.Error, &info)
		} else {
			_ = json.Unmarshal(p, &info)
		}
		if info.Code != "" || info.Status != 0 || info.RetryAfterSeconds != nil {
			break
		}
	}
	for _, c := range res.Content {
		if c.Type == "text" {
			text += c.Text + "\n"
		}
	}
	return info, text
}

var (
	rateLimitText    = regexp.MustCompile(`(?i)rate[_ -]?limit|too many requests|\b429\b`)
	inaccessibleText = regexp.MustCompile(`(?i)object_not_found|could not find|not found|restricted_resource|not shared|do(?:es)? not have access|don't have access|no access|\b40[34]\b`)
	unauthorizedText = regexp.MustCompile(`(?i)\bunauthori[sz]ed\b|\b401\b|invalid[_ ]token`)
)

// classifyMCP maps a CallTool / ListTools failure to the driver error model:
// *datasource.RetryableError for rate limits and transient HTTP failures,
// ErrReauthRequired, ErrInaccessible, or an *apiError. Tool output, HTTP
// bodies and JSON-RPC messages are only inspected here and never kept in the
// returned error.
func classifyMCP(err error, res *mcpclient.CallToolResult) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	var te *mcpclient.ToolError
	if errors.As(err, &te) {
		info, text := toolErrorInfo(res)
		probe := strings.ToLower(info.Code) + " " + firstNonEmpty(info.Message, strings.TrimSpace(text))
		code, status := safeCode(info.Code), info.Status
		switch {
		case info.RetryAfterSeconds != nil || status == 429 || code == "rate_limited" || rateLimitText.MatchString(probe):
			var after time.Duration
			if info.RetryAfterSeconds != nil && *info.RetryAfterSeconds > 0 {
				after = time.Duration(*info.RetryAfterSeconds * float64(time.Second))
			}
			return &datasource.RetryableError{RateLimited: true, RetryAfter: after, Err: &apiError{Status: 429, Code: code}}
		case status == 401 || code == "unauthorized" || unauthorizedText.MatchString(probe):
			return &apiError{Status: status, Code: code, kind: ErrReauthRequired}
		case status == 404 || status == 403 || code == "object_not_found" || code == "restricted_resource" || inaccessibleText.MatchString(probe):
			return &apiError{Status: status, Code: code, kind: ErrInaccessible}
		case status >= 500:
			return &datasource.RetryableError{Err: &apiError{Status: status, Code: code}}
		}
		return &apiError{Status: status, Code: code}
	}
	var he *mcpclient.HTTPError
	if errors.As(err, &he) {
		ae := &apiError{Status: he.StatusCode}
		switch he.StatusCode {
		case http.StatusTooManyRequests:
			return &datasource.RetryableError{RateLimited: true, RetryAfter: datasource.ParseRetryAfter(he.RetryAfter, time.Now()), Err: ae}
		case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout, http.StatusInternalServerError:
			return &datasource.RetryableError{RetryAfter: datasource.ParseRetryAfter(he.RetryAfter, time.Now()), Err: ae}
		case http.StatusUnauthorized:
			ae.kind = ErrReauthRequired
		}
		return ae
	}
	var rpc *mcpclient.RPCError
	if errors.As(err, &rpc) {
		return &apiError{Code: "rpc_error"}
	}
	// Remaining failures (transport, token refresh, session) are reduced to
	// their classes by sanitize before leaving the provider.
	return err
}

func firstNonEmpty(vs ...string) string {
	for _, v := range vs {
		if v != "" {
			return v
		}
	}
	return ""
}

// ---- result parsing ----

// toolPayloads returns the JSON documents of a tool result: structuredContent
// when present, then every text block that holds JSON. Notion's server puts a
// JSON document *as a string* in result.content[0].text.
func toolPayloads(res *mcpclient.CallToolResult) []json.RawMessage {
	var out []json.RawMessage
	if sc := bytes.TrimSpace(res.StructuredContent); len(sc) > 0 && sc[0] == '{' {
		out = append(out, sc)
	}
	for _, c := range res.Content {
		if c.Type != "text" {
			continue
		}
		t := strings.TrimSpace(c.Text)
		if strings.HasPrefix(t, "{") && json.Valid([]byte(t)) {
			out = append(out, json.RawMessage(t))
		}
	}
	return out
}

func toolText(res *mcpclient.CallToolResult) string {
	var b strings.Builder
	for _, c := range res.Content {
		if c.Type == "text" {
			if b.Len() > 0 {
				b.WriteByte('\n')
			}
			b.WriteString(c.Text)
		}
	}
	return b.String()
}

func schemaHasProperty(schema json.RawMessage, name string) bool {
	var s struct {
		Properties map[string]json.RawMessage `json:"properties"`
	}
	if json.Unmarshal(schema, &s) != nil {
		return false
	}
	_, ok := s.Properties[name]
	return ok
}

// findString returns the first non-empty string value under one of keys,
// searching objects depth first.
func findString(v any, keys ...string) string {
	switch t := v.(type) {
	case map[string]any:
		for _, k := range keys {
			if s, ok := t[k].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
		for _, child := range t {
			if s := findString(child, keys...); s != "" {
				return s
			}
		}
	case []any:
		for _, child := range t {
			if s := findString(child, keys...); s != "" {
				return s
			}
		}
	}
	return ""
}

// findValue returns the first value stored under key, searching depth first.
func findValue(v any, key string) any {
	switch t := v.(type) {
	case map[string]any:
		if val, ok := t[key]; ok {
			return val
		}
		for _, child := range t {
			if val := findValue(child, key); val != nil {
				return val
			}
		}
	case []any:
		for _, child := range t {
			if val := findValue(child, key); val != nil {
				return val
			}
		}
	}
	return nil
}

type mcpSearchHit struct {
	ID                  string          `json:"id"`
	Title               string          `json:"title"`
	URL                 string          `json:"url"`
	Type                string          `json:"type"`
	Highlight           string          `json:"highlight"`
	Path                json.RawMessage `json:"path"`
	Timestamp           json.RawMessage `json:"timestamp"`
	ParentDataSourceURL string          `json:"parent_data_source_url"`
}

func parseMCPSearch(res *mcpclient.CallToolResult, limit int) ([]datasource.RemoteItem, error) {
	var hits []mcpSearchHit
	found := false
	for _, p := range toolPayloads(res) {
		var doc struct {
			Results *[]mcpSearchHit `json:"results"`
		}
		if json.Unmarshal(p, &doc) == nil && doc.Results != nil {
			hits, found = *doc.Results, true
			break
		}
	}
	if !found {
		return nil, fmt.Errorf("%w: notion-search result has no results list", ErrUnexpected)
	}
	items := make([]datasource.RemoteItem, 0, len(hits))
	seen := map[string]bool{}
	for _, h := range hits {
		id, ok := NormalizeID(h.ID)
		if !ok {
			id, ok = NormalizeID(h.URL)
		}
		if !ok || seen[id] {
			continue
		}
		seen[id] = true
		kind := kindPage
		switch strings.ToLower(h.Type) {
		case "database", "data_source", "data-source", "collection":
			kind = kindDatabase
		}
		item := datasource.RemoteItem{
			ID:      id,
			Kind:    kind,
			Title:   strings.TrimSpace(h.Title),
			URL:     cleanURL(h.URL, id),
			Path:    parsePath(h.Path, h.Title),
			Snippet: cleanSnippet(h.Highlight),
		}
		if pid, ok := NormalizeID(h.ParentDataSourceURL); ok {
			item.ParentID = pid
		}
		item.EditedAt, item.EditedLabel = parseTimestamp(h.Timestamp)
		items = append(items, item)
		if limit > 0 && len(items) >= limit {
			break
		}
	}
	return items, nil
}

var pathSeparators = []string{" › ", " > ", " / ", " → "}

// parsePath accepts a breadcrumb array or a single separated string, and
// drops the hit's own title from the end.
func parsePath(raw json.RawMessage, title string) []string {
	var parts []string
	var arr []string
	var s string
	switch {
	case json.Unmarshal(raw, &arr) == nil:
		parts = arr
	case json.Unmarshal(raw, &s) == nil && strings.TrimSpace(s) != "":
		parts = []string{s}
		for _, sep := range pathSeparators {
			if strings.Contains(s, sep) {
				parts = strings.Split(s, sep)
				break
			}
		}
	}
	out := parts[:0:0]
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	if n := len(out); n > 0 && out[n-1] == strings.TrimSpace(title) {
		out = out[:n-1]
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

var tagPattern = regexp.MustCompile(`<[^>]{1,200}>`)

func cleanSnippet(s string) string {
	s = tagPattern.ReplaceAllString(s, "")
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > 280 {
		s = string(r[:280]) + "…"
	}
	return s
}

var timeLayouts = []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05", "2006-01-02 15:04:05", "2006-01-02"}

// parseTimestamp accepts an RFC 3339 / date string or Unix seconds or
// milliseconds; any other text (e.g. "2 days ago") is returned as a label.
func parseTimestamp(raw json.RawMessage) (time.Time, string) {
	var s string
	if json.Unmarshal(raw, &s) != nil {
		var n float64
		if json.Unmarshal(raw, &n) == nil && n > 0 {
			if n > 1e12 {
				return time.UnixMilli(int64(n)).UTC(), ""
			}
			return time.Unix(int64(n), 0).UTC(), ""
		}
		return time.Time{}, ""
	}
	return parseTimeString(s)
}

func parseTimeString(s string) (time.Time, string) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, ""
	}
	for _, layout := range timeLayouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), ""
		}
	}
	if r := []rune(s); len(r) > 40 {
		s = string(r[:40])
	}
	return time.Time{}, s
}

// mcpFetched is a parsed notion-fetch result.
type mcpFetched struct {
	Item      datasource.RemoteItem
	Markdown  string
	Children  []childRef
	Assets    []datasource.RemoteAsset
	Truncated bool
	// DataSources of a database (collection:// URLs and title properties).
	DataSources []mcpDataSource
}

var (
	ancestorBlock = regexp.MustCompile(`(?s)<ancestor-path>.*?</ancestor-path>`)
	contentBlock  = regexp.MustCompile(`(?s)<content>(.*)</content>`)
	propsBlock    = regexp.MustCompile(`(?s)<properties>(.*?)</properties>`)
	// Child pages and databases appear as <page url="…">Title</page> and
	// <database url="…" inline="…">Title</database> (or self-closing).
	// <mention-page …> is a link, not a child, and never matches.
	childTag   = regexp.MustCompile(`(?s)<(page|database)((?:\s[^>]*?)?)\s*(?:/>|>(.*?)</(?:page|database)>)`)
	rootTag    = regexp.MustCompile(`(?s)^\s*(?:[^<]*?)<(page|database|data-source)((?:\s[^>]*?)?)\s*>`)
	attrRe     = regexp.MustCompile(`([A-Za-z_][\w-]*)\s*=\s*"([^"]*)"`)
	fileBlock  = regexp.MustCompile(`notion-file-block://[^\s)"'<>\]]+`)
	editedAttr = regexp.MustCompile(`(?i)(?:page_)?last_edited_(?:at|time)\s*[=:]\s*"?([0-9][0-9T:.\-+Z ]{9,34})`)
	truncMark  = regexp.MustCompile(`(?i)<truncated\b|\btruncated\s*=\s*"true"|"truncated"\s*:\s*true|"has_more"\s*:\s*true|\[(?:content )?truncated[^\]]*\]|<omitted\b`)
)

func attrs(s string) map[string]string {
	m := map[string]string{}
	for _, a := range attrRe.FindAllStringSubmatch(s, -1) {
		m[strings.ToLower(a[1])] = unwrapRef(htmlUnescape(a[2]))
	}
	return m
}

var htmlEntities = strings.NewReplacer("&amp;", "&", "&lt;", "<", "&gt;", ">", "&quot;", `"`, "&#39;", "'", "&apos;", "'")

func htmlUnescape(s string) string { return htmlEntities.Replace(s) }

// parseMCPFetch parses a notion-fetch result: a JSON document (title, url,
// metadata.type, text, timestamps) whose "text" is Notion-flavored Markdown
// wrapped in <page>/<database> tags, or that text directly.
func parseMCPFetch(id string, res *mcpclient.CallToolResult) (mcpFetched, error) {
	var doc struct {
		Title    string `json:"title"`
		URL      string `json:"url"`
		Text     string `json:"text"`
		Metadata struct {
			Type string `json:"type"`
		} `json:"metadata"`
		Type             string          `json:"type"`
		PageLastEditedAt json.RawMessage `json:"page_last_edited_at"`
		LastEditedTime   json.RawMessage `json:"last_edited_time"`
		Truncated        bool            `json:"truncated"`
	}
	text := ""
	gotDoc := false
	for _, p := range toolPayloads(res) {
		if json.Unmarshal(p, &doc) == nil && (doc.Text != "" || doc.Title != "" || doc.URL != "") {
			text, gotDoc = doc.Text, true
			break
		}
	}
	if !gotDoc {
		text = toolText(res)
	}
	if strings.TrimSpace(text) == "" && !gotDoc {
		return mcpFetched{}, fmt.Errorf("%w: empty notion-fetch result", ErrUnexpected)
	}

	f := mcpFetched{Item: datasource.RemoteItem{ID: id, Kind: kindPage}}
	body := ancestorBlock.ReplaceAllString(text, "")
	// The wrapper tag describes this node only if it names it (or nothing):
	// a bare Markdown body may start with a child's <page> tag instead.
	rootAttrs := map[string]string{}
	rootEnd := 0
	if m := rootTag.FindStringSubmatchIndex(body); m != nil {
		a := attrs(body[m[4]:m[5]])
		ref := firstNonEmpty(a["url"], a["id"])
		if rid, ok := NormalizeID(ref); ref == "" || (ok && rid == id) {
			rootAttrs, rootEnd = a, m[1]
			if body[m[2]:m[3]] != kindPage {
				f.Item.Kind = kindDatabase
			}
		}
	}
	switch strings.ToLower(firstNonEmpty(doc.Metadata.Type, doc.Type)) {
	case "database", "data_source", "data-source", "collection":
		f.Item.Kind = kindDatabase
	case "page":
		f.Item.Kind = kindPage
	}

	// Title: JSON title, then the root tag, then the title property.
	f.Item.Title = strings.TrimSpace(doc.Title)
	if f.Item.Title == "" {
		f.Item.Title = rootAttrs["title"]
	}
	if f.Item.Title == "" {
		if m := propsBlock.FindStringSubmatch(body); m != nil {
			var props map[string]any
			if json.Unmarshal([]byte(strings.TrimSpace(m[1])), &props) == nil {
				if t, ok := props["title"].(string); ok {
					f.Item.Title = strings.TrimSpace(t)
				}
			}
		}
	}
	f.Item.URL = cleanURL(firstNonEmpty(doc.URL, rootAttrs["url"]), id)

	// Edited time: JSON field, root attribute, then an inline marker.
	for _, raw := range []json.RawMessage{doc.PageLastEditedAt, doc.LastEditedTime} {
		if len(raw) > 0 && f.Item.EditedAt.IsZero() {
			f.Item.EditedAt, f.Item.EditedLabel = parseTimestamp(raw)
		}
	}
	if f.Item.EditedAt.IsZero() {
		if v := firstNonEmpty(rootAttrs["page_last_edited_at"], rootAttrs["last_edited_time"]); v != "" {
			f.Item.EditedAt, f.Item.EditedLabel = parseTimeString(v)
		} else if m := editedAttr.FindStringSubmatch(body); m != nil {
			f.Item.EditedAt, _ = parseTimeString(m[1])
		}
	}

	content := body
	if m := contentBlock.FindStringSubmatch(body); m != nil {
		content = m[1]
	} else if rootEnd > 0 {
		// No <content> section: drop the wrapper so it is not read as a child.
		content = strings.TrimSpace(body[rootEnd:])
		for _, closing := range []string{"</page>", "</database>", "</data-source>"} {
			content = strings.TrimSuffix(content, closing)
		}
	}
	f.Markdown = strings.TrimSpace(content)
	if f.Item.Kind == kindDatabase {
		f.DataSources = parseDataSources(text)
		f.Markdown = "" // the schema text is for agents, not a page
	}
	f.Truncated = doc.Truncated || truncMark.MatchString(text)

	seen := map[string]bool{id: true}
	for _, m := range childTag.FindAllStringSubmatch(content, -1) {
		a := attrs(m[2])
		cid, ok := NormalizeID(firstNonEmpty(a["url"], a["id"], a["page-id"]))
		if !ok || seen[cid] {
			continue
		}
		seen[cid] = true
		title := strings.TrimSpace(htmlUnescape(tagPattern.ReplaceAllString(m[3], "")))
		if title == "" {
			title = a["title"]
		}
		kind := kindPage
		if m[1] == "database" {
			kind = kindDatabase
		}
		f.Children = append(f.Children, childRef{ID: cid, Kind: kind, Title: title, URL: cleanURL(a["url"], cid)})
	}

	assetSeen := map[string]bool{}
	for _, ref := range fileBlock.FindAllString(content, -1) {
		if !assetSeen[ref] {
			assetSeen[ref] = true
			f.Assets = append(f.Assets, datasource.RemoteAsset{URL: ref})
		}
	}
	return f, nil
}
