package notion

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"iris/internal/datasource"
)

// NotionVersion is the REST API version the fallback driver speaks (data
// sources era: search returns "page" and "data_source" objects).
const NotionVersion = "2025-09-03"

const (
	restMaxResponseBytes = 8 << 20
	// Per page: how many pages of block children, and how many nested
	// container blocks (toggles, columns, callouts …) are scanned for child
	// pages before the node is reported as TruncatedScanLimit.
	restMaxChildPages      = 10
	restMaxContainerScans  = 25
	restMaxContainerNest   = 4
	restSearchMaxPageSize  = 100
	restDefaultSearchLimit = 25
)

// Internal integration tokens: "ntn_…" (current) and "secret_…" (legacy).
var tokenPattern = regexp.MustCompile(`^(?:ntn|secret)_[A-Za-z0-9]{20,200}$`)

// validToken trims surrounding whitespace and checks the token's shape
// without ever echoing it.
func validToken(raw string) (string, error) {
	t := strings.TrimSpace(raw)
	if !tokenPattern.MatchString(t) {
		return "", ErrInvalidToken
	}
	return t, nil
}

// restDriver is the enterprise fallback: a Notion Internal Integration Token
// against api.notion.com. It only sees pages explicitly shared with the
// integration, search matches titles only and has no snippets or breadcrumbs,
// and the token cannot be revoked remotely.
type restDriver struct {
	base    string
	token   string
	hc      *http.Client
	limiter *datasource.Limiter
	now     func() time.Time
}

func newRESTDriver(base, token string, hc *http.Client, limiter *datasource.Limiter) *restDriver {
	return &restDriver{base: strings.TrimRight(base, "/"), token: token, hc: hc, limiter: limiter, now: time.Now}
}

func (d *restDriver) method() string { return datasource.MethodRESTToken }

func restFeatures(identity bool) map[string]bool {
	return map[string]bool{
		datasource.FeatureSemanticSearch:    false,
		datasource.FeatureSearchSnippets:    false,
		datasource.FeatureBreadcrumbs:       false,
		datasource.FeatureFetchMarkdown:     true,
		datasource.FeatureWorkspaceWide:     false,
		datasource.FeatureRemoteRevocation:  false,
		datasource.FeatureWorkspaceIdentity: identity,
	}
}

type restError struct {
	Code string `json:"code"`
}

// do sends one API request under the connection limiter. The token travels
// only in the Authorization header; every error is redacted.
func (d *restDriver) do(ctx context.Context, method, path string, query url.Values, body, out any) error {
	var payload []byte
	if body != nil {
		var err error
		if payload, err = json.Marshal(body); err != nil {
			return err
		}
	}
	u := d.base + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	return d.limiter.Do(ctx, func(ctx context.Context) error {
		var rd io.Reader
		if payload != nil {
			rd = bytes.NewReader(payload)
		}
		req, err := http.NewRequestWithContext(ctx, method, u, rd)
		if err != nil {
			return fmt.Errorf("%w: cannot build request", ErrUnexpected)
		}
		req.Header.Set("Authorization", "Bearer "+d.token)
		req.Header.Set("Notion-Version", NotionVersion)
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "Iris")
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := d.hc.Do(req)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return transportError(err)
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(io.LimitReader(resp.Body, restMaxResponseBytes+1))
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return transportError(err)
		}
		if len(data) > restMaxResponseBytes {
			return fmt.Errorf("%w: response larger than %d bytes", ErrUnexpected, restMaxResponseBytes)
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			if out == nil {
				return nil
			}
			if err := json.Unmarshal(data, out); err != nil {
				return fmt.Errorf("%w: undecodable %s %s response", ErrUnexpected, method, path)
			}
			return nil
		}
		// Only the status and a validated code are kept: the message (which a
		// misbehaving server could fill with anything) never leaves here.
		var re restError
		_ = json.Unmarshal(data, &re)
		ae := &apiError{Status: resp.StatusCode, Code: safeCode(re.Code)}
		switch {
		case resp.StatusCode == http.StatusTooManyRequests:
			return &datasource.RetryableError{RateLimited: true, RetryAfter: datasource.ParseRetryAfter(resp.Header.Get("Retry-After"), d.now()), Err: ae}
		case resp.StatusCode >= 500:
			return &datasource.RetryableError{RetryAfter: datasource.ParseRetryAfter(resp.Header.Get("Retry-After"), d.now()), Err: ae}
		case resp.StatusCode == http.StatusUnauthorized:
			ae.kind = ErrReauthRequired
		case resp.StatusCode == http.StatusNotFound, resp.StatusCode == http.StatusForbidden:
			ae.kind = ErrInaccessible
		}
		return ae
	})
}

// transportError keeps only the class of a transport failure.
func transportError(err error) error {
	var ne net.Error
	return &netError{timeout: errors.As(err, &ne) && ne.Timeout()}
}

// validate checks the token and reads the bot's workspace. /v1/users/me
// needs no extra capability; if it is refused, a one-result search proves
// the token works but the workspace stays unknown.
func (d *restDriver) validate(ctx context.Context) (identity, error) {
	var me struct {
		Object string `json:"object"`
		Name   string `json:"name"`
		Type   string `json:"type"`
		Bot    struct {
			WorkspaceName string `json:"workspace_name"`
			Owner         struct {
				Type string `json:"type"`
				User struct {
					Name   string `json:"name"`
					Person struct {
						Email string `json:"email"`
					} `json:"person"`
				} `json:"user"`
			} `json:"owner"`
		} `json:"bot"`
	}
	err := d.do(ctx, http.MethodGet, "/v1/users/me", nil, nil, &me)
	if errors.Is(err, ErrInaccessible) {
		err = d.do(ctx, http.MethodPost, "/v1/search", nil, map[string]any{"page_size": 1}, nil)
		return identity{}, err
	}
	if err != nil {
		return identity{}, err
	}
	return identity{Workspace: strings.TrimSpace(me.Bot.WorkspaceName), Account: strings.TrimSpace(me.Name)}, nil
}

type richText struct {
	PlainText string `json:"plain_text"`
}

// richTextOf reads a rich-text array; anything else (e.g. the "{}" a title
// property definition holds on a database or data source) yields "".
func richTextOf(raw json.RawMessage) string {
	var rt []richText
	if json.Unmarshal(raw, &rt) != nil {
		return ""
	}
	var b strings.Builder
	for _, r := range rt {
		b.WriteString(r.PlainText)
	}
	return strings.TrimSpace(b.String())
}

type restParent struct {
	Type         string `json:"type"`
	PageID       string `json:"page_id"`
	DatabaseID   string `json:"database_id"`
	DataSourceID string `json:"data_source_id"`
	BlockID      string `json:"block_id"`
}

func (p restParent) id() string {
	id, _ := NormalizeID(firstNonEmpty(p.PageID, p.DataSourceID, p.DatabaseID, p.BlockID))
	return id
}

// restObject is a page, database or data source. Properties stay raw: on a
// page a title property holds a rich-text array, on a database / data source
// it is a schema definition ("title": {}), whose title lives in the top-level
// "title" array instead.
type restObject struct {
	Object         string                     `json:"object"`
	ID             string                     `json:"id"`
	URL            string                     `json:"url"`
	LastEditedTime string                     `json:"last_edited_time"`
	Archived       bool                       `json:"archived"`
	InTrash        bool                       `json:"in_trash"`
	Parent         restParent                 `json:"parent"`
	Title          json.RawMessage            `json:"title"`
	Properties     map[string]json.RawMessage `json:"properties"`
}

// pageTitle finds the page's title property.
func (o restObject) pageTitle() string {
	for _, raw := range o.Properties {
		var prop struct {
			Type  string          `json:"type"`
			Title json.RawMessage `json:"title"`
		}
		if json.Unmarshal(raw, &prop) == nil && prop.Type == "title" {
			return richTextOf(prop.Title)
		}
	}
	return ""
}

func (o restObject) item() (datasource.RemoteItem, bool) {
	id, ok := NormalizeID(o.ID)
	if !ok || o.Archived || o.InTrash {
		return datasource.RemoteItem{}, false
	}
	it := datasource.RemoteItem{ID: id, Kind: kindPage, URL: cleanURL(o.URL, id), ParentID: o.Parent.id()}
	switch o.Object {
	case "database", "data_source":
		it.Kind = kindDatabase
		it.Title = richTextOf(o.Title)
	default:
		it.Title = o.pageTitle()
	}
	it.EditedAt, it.EditedLabel = parseTimeString(o.LastEditedTime)
	return it, true
}

func (d *restDriver) search(ctx context.Context, query string, limit int) ([]datasource.RemoteItem, error) {
	if limit <= 0 {
		limit = restDefaultSearchLimit
	}
	var res struct {
		Results []restObject `json:"results"`
	}
	body := map[string]any{"query": query, "page_size": min(limit, restSearchMaxPageSize)}
	if err := d.do(ctx, http.MethodPost, "/v1/search", nil, body, &res); err != nil {
		return nil, err
	}
	items := make([]datasource.RemoteItem, 0, len(res.Results))
	for _, o := range res.Results {
		if it, ok := o.item(); ok {
			items = append(items, it)
		}
		if len(items) >= limit {
			break
		}
	}
	return items, nil
}

// readNode reads the root's metadata (page, else database / data source) and
// lists a page's child pages and databases from its block children, looking
// inside container blocks (toggles, columns, callouts …) as well.
func (d *restDriver) readNode(ctx context.Context, ref childRef, root bool) (nodeData, error) {
	var nd nodeData
	if root {
		it, err := d.readRoot(ctx, ref.ID)
		if err != nil {
			return nodeData{}, err
		}
		nd.Item = it
		if it.Kind == kindDatabase {
			return nd, nil
		}
	} else {
		nd.Item = datasource.RemoteItem{ID: ref.ID, Kind: ref.Kind, Title: ref.Title, EditedAt: ref.EditedAt, EditedLabel: ref.EditedLabel}
	}
	children, truncated, err := d.listChildPages(ctx, ref.ID)
	if err != nil {
		return nodeData{}, err
	}
	nd.Children = children
	if truncated {
		nd.TruncatedBy = datasource.TruncatedScanLimit
	}
	return nd, nil
}

func (d *restDriver) readRoot(ctx context.Context, id string) (datasource.RemoteItem, error) {
	var o restObject
	err := d.do(ctx, http.MethodGet, "/v1/pages/"+dashedID(id), nil, nil, &o)
	if errors.Is(err, ErrInaccessible) || isValidation(err) {
		// Not a page: try a database, then a data source.
		if err = d.do(ctx, http.MethodGet, "/v1/databases/"+dashedID(id), nil, nil, &o); errors.Is(err, ErrInaccessible) || isValidation(err) {
			err = d.do(ctx, http.MethodGet, "/v1/data_sources/"+dashedID(id), nil, nil, &o)
		}
		if isValidation(err) {
			err = &apiError{Status: http.StatusNotFound, Code: "object_not_found", kind: ErrInaccessible}
		}
	}
	if err != nil {
		return datasource.RemoteItem{}, err
	}
	if o.Object == "" {
		o.Object = "page"
	}
	if o.ID == "" {
		o.ID = id
	}
	it, ok := o.item()
	if !ok {
		return datasource.RemoteItem{}, &apiError{Status: http.StatusNotFound, Code: "archived", kind: ErrInaccessible}
	}
	return it, nil
}

func isValidation(err error) bool {
	var ae *apiError
	return errors.As(err, &ae) && ae.Status == http.StatusBadRequest && ae.Code == "validation_error"
}

type restBlock struct {
	ID             string `json:"id"`
	Type           string `json:"type"`
	HasChildren    bool   `json:"has_children"`
	LastEditedTime string `json:"last_edited_time"`
	InTrash        bool   `json:"in_trash"`
	Archived       bool   `json:"archived"`
	ChildPage      *struct {
		Title string `json:"title"`
	} `json:"child_page"`
	ChildDatabase *struct {
		Title string `json:"title"`
	} `json:"child_database"`
}

// Blocks whose nested children may hold child pages or databases.
var containerBlocks = map[string]bool{
	"paragraph": true, "toggle": true, "column_list": true, "column": true, "callout": true, "quote": true,
	"synced_block": true, "bulleted_list_item": true, "numbered_list_item": true, "to_do": true,
	"heading_1": true, "heading_2": true, "heading_3": true, "tab": true, "template": true,
}

// Blocks whose children are known never to include pages or databases.
var pageFreeChildren = map[string]bool{"table": true, "table_row": true}

type scanItem struct {
	blockID string
	nest    int
}

func (d *restDriver) listChildPages(ctx context.Context, pageID string) ([]childRef, bool, error) {
	var out []childRef
	truncated := false
	queue := []scanItem{{blockID: pageID}}
	scans := 0
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		cursor := ""
		for page := 0; ; page++ {
			if page >= restMaxChildPages {
				truncated = true
				break
			}
			q := url.Values{"page_size": {"100"}}
			if cursor != "" {
				q.Set("start_cursor", cursor)
			}
			var res struct {
				Results    []restBlock `json:"results"`
				HasMore    bool        `json:"has_more"`
				NextCursor string      `json:"next_cursor"`
			}
			err := d.do(ctx, http.MethodGet, "/v1/blocks/"+dashedID(cur.blockID)+"/children", q, nil, &res)
			if err != nil {
				if cur.blockID != pageID && errors.Is(err, ErrInaccessible) {
					truncated = true // a nested block we may not read
					break
				}
				return nil, false, err
			}
			for _, b := range res.Results {
				if b.InTrash || b.Archived {
					continue
				}
				id, ok := NormalizeID(b.ID)
				if !ok {
					continue
				}
				edited, label := parseTimeString(b.LastEditedTime)
				switch {
				case b.Type == "child_page" && b.ChildPage != nil:
					out = append(out, childRef{ID: id, Kind: kindPage, Title: strings.TrimSpace(b.ChildPage.Title), EditedAt: edited, EditedLabel: label})
				case b.Type == "child_database" && b.ChildDatabase != nil:
					out = append(out, childRef{ID: id, Kind: kindDatabase, Title: strings.TrimSpace(b.ChildDatabase.Title), EditedAt: edited, EditedLabel: label})
				case b.HasChildren && containerBlocks[b.Type]:
					if cur.nest+1 > restMaxContainerNest || scans >= restMaxContainerScans {
						truncated = true
						continue
					}
					scans++
					queue = append(queue, scanItem{blockID: id, nest: cur.nest + 1})
				case b.HasChildren && !pageFreeChildren[b.Type]:
					// Nested content of a kind we do not scan: it could hide a
					// child page, so the node is reported as incomplete.
					truncated = true
				}
			}
			if !res.HasMore || res.NextCursor == "" {
				break
			}
			cursor = res.NextCursor
		}
	}
	return out, truncated, nil
}

// fetchPage renders the page's blocks as Markdown (see renderPage).
func (d *restDriver) fetchPage(ctx context.Context, id string) (datasource.RemotePage, error) {
	snap, err := d.refresh(ctx, id, time.Time{}, refreshWant{content: true})
	if err != nil {
		return datasource.RemotePage{}, err
	}
	if snap.Page == nil {
		return datasource.RemotePage{}, ErrNotAPage
	}
	return *snap.Page, nil
}

func (d *restDriver) close() {}
