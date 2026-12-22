package notion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"iris/internal/datasource"
)

// A Notion database is a container, never a page: what a reader wants are
// its entries (pages). This file lists them.
//
// Live mcp.notion.com (checked against a real workspace): notion-fetch on a
// database returns its data sources as
//
//	<data-source url="collection://<uuid>"> … <data-source-state>{"schema":{"Task name":{"type":"title",…},…}}</data-source-state> …
//
// and notion-query-data-sources in rows mode,
//
//	{"data":{"mode":"rows","data_source_url":"collection://…","limit":100,"start_cursor":…}}
//
// returns {"results":[{"url":"https://app.notion.com/p/<id>","Task name":"…",…}],"has_more":…,"next_cursor":…}:
// rows carry their page URL and their properties by name, but no id or edit
// time. The title column is the schema property of type "title".

// ErrNotAPage: a database was asked for as a page.
var ErrNotAPage = errors.New("notion: a database is a collection of pages, not a page")

const (
	toolQueryDataSources = "notion-query-data-sources"
	maxDataSources       = 3
	maxEntryRequests     = 5 // per data source, 100 rows each
	entryPageSize        = 100
	searchMaxPageSize    = 50
)

// mcpDataSource is one data source of a database.
type mcpDataSource struct {
	URL       string // collection://<uuid>
	TitleProp string // name of the title property, "" if unknown
}

var (
	dataSourceOpen  = regexp.MustCompile(`<data-source\s+url="([^"]+)"[^>]*>`)
	dataSourceState = regexp.MustCompile(`(?s)<data-source-state>(.*?)</data-source-state>`)
)

// parseDataSources reads the data sources (and their title property) from a
// database's notion-fetch text.
func parseDataSources(text string) []mcpDataSource {
	var out []mcpDataSource
	seen := map[string]bool{}
	locs := dataSourceOpen.FindAllStringSubmatchIndex(text, -1)
	for i, loc := range locs {
		raw := unwrapRef(htmlUnescape(text[loc[2]:loc[3]]))
		if !strings.HasPrefix(raw, "collection://") || seen[raw] {
			continue
		}
		seen[raw] = true
		end := len(text)
		if i+1 < len(locs) {
			end = locs[i+1][0]
		}
		if close := strings.Index(text[loc[1]:end], "</data-source>"); close >= 0 {
			end = loc[1] + close
		}
		ds := mcpDataSource{URL: raw}
		if m := dataSourceState.FindStringSubmatch(text[loc[1]:end]); m != nil {
			ds.TitleProp = titleProperty([]byte(strings.TrimSpace(m[1])))
		}
		out = append(out, ds)
	}
	return out
}

func titleProperty(state []byte) string {
	var st struct {
		Schema map[string]struct {
			Name string `json:"name"`
			Type string `json:"type"`
		} `json:"schema"`
	}
	if json.Unmarshal(state, &st) != nil {
		return ""
	}
	for key, prop := range st.Schema {
		if prop.Type == "title" {
			return firstNonEmpty(prop.Name, key)
		}
	}
	return ""
}

// rowTitle picks a row's title: the title property, else a few usual names.
func rowTitle(row map[string]json.RawMessage, titleProp string) string {
	for _, k := range []string{titleProp, "title", "Title", "Name", "name"} {
		if k == "" {
			continue
		}
		var s string
		if json.Unmarshal(row[k], &s) == nil && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(htmlUnescape(tagPattern.ReplaceAllString(s, "")))
		}
	}
	return ""
}

func (d *mcpDriver) queryRows(ctx context.Context, dbID string, ds mcpDataSource) ([]datasource.RemoteItem, bool, error) {
	var items []datasource.RemoteItem
	cursor := ""
	for req := 0; ; req++ {
		if req >= maxEntryRequests {
			return items, true, nil
		}
		data := map[string]any{"mode": "rows", "data_source_url": ds.URL, "limit": entryPageSize}
		if cursor != "" {
			data["start_cursor"] = cursor
		}
		res, err := d.call(ctx, toolQueryDataSources, map[string]any{"data": data})
		if err != nil {
			return nil, false, err
		}
		var doc struct {
			Results    []map[string]json.RawMessage `json:"results"`
			HasMore    bool                         `json:"has_more"`
			NextCursor string                       `json:"next_cursor"`
		}
		found := false
		for _, p := range toolPayloads(res) {
			if json.Unmarshal(p, &doc) == nil && doc.Results != nil {
				found = true
				break
			}
		}
		if !found {
			return nil, false, fmt.Errorf("%w: notion-query-data-sources result has no rows", ErrUnexpected)
		}
		for _, row := range doc.Results {
			var u string
			_ = json.Unmarshal(row["url"], &u)
			id, ok := NormalizeID(u)
			if !ok {
				continue
			}
			items = append(items, datasource.RemoteItem{ID: id, Kind: kindPage, Title: rowTitle(row, ds.TitleProp), URL: cleanURL(u, id), ParentID: dbID})
		}
		if !doc.HasMore || doc.NextCursor == "" || doc.NextCursor == cursor {
			return items, false, nil
		}
		cursor = doc.NextCursor
	}
}

// entries lists a database's pages (notion-fetch for its data sources first).
func (d *mcpDriver) entries(ctx context.Context, dbID string) ([]datasource.RemoteItem, bool, error) {
	f, err := d.fetchParsed(ctx, dbID)
	if err != nil {
		return nil, false, err
	}
	if f.Item.Kind != kindDatabase {
		return nil, false, fmt.Errorf("%w: not a database", ErrUnexpected)
	}
	return d.databaseEntries(ctx, dbID, f.DataSources)
}

// databaseEntries lists the pages of a database (all its data sources).
func (d *mcpDriver) databaseEntries(ctx context.Context, dbID string, sources []mcpDataSource) ([]datasource.RemoteItem, bool, error) {
	var items []datasource.RemoteItem
	truncated := len(sources) > maxDataSources
	seen := map[string]bool{}
	for i, ds := range sources {
		if i >= maxDataSources {
			break
		}
		var rows []datasource.RemoteItem
		var cut bool
		var err error
		if d.has(toolQueryDataSources) {
			rows, cut, err = d.queryRows(ctx, dbID, ds)
		}
		if !d.has(toolQueryDataSources) || queryRejected(err) {
			// Fallback: search scoped to the data source.
			rows, err = d.searchScoped(ctx, ds.URL)
			cut = len(rows) >= searchMaxPageSize
			for j := range rows {
				rows[j].ParentID = dbID
			}
		}
		if err != nil {
			return nil, false, err
		}
		truncated = truncated || cut
		for _, r := range rows {
			if !seen[r.ID] && r.ID != dbID {
				seen[r.ID] = true
				r.Kind = kindPage
				items = append(items, r)
			}
		}
	}
	return items, truncated, nil
}

func (d *mcpDriver) searchArgs(query string) map[string]any {
	args := map[string]any{"query": query}
	t := d.tools[toolSearch]
	if schemaHasProperty(t.InputSchema, "query_type") {
		args["query_type"] = "internal"
	}
	if schemaHasProperty(t.InputSchema, "page_size") {
		args["page_size"] = searchMaxPageSize
	}
	return args
}

func (d *mcpDriver) searchScoped(ctx context.Context, dataSourceURL string) ([]datasource.RemoteItem, error) {
	args := d.searchArgs("")
	args["data_source_url"] = dataSourceURL
	res, err := d.call(ctx, toolSearch, args)
	if err != nil {
		return nil, err
	}
	return parseMCPSearch(res, 0)
}

// browse lists mountable candidates: for a query, a search; without one,
// the user's favorites, private and recent pages (notion-list-pages) plus a
// broad search, which also surfaces databases. Database entries are kept
// (marked by ParentID).
func (d *mcpDriver) browse(ctx context.Context, query string) ([]datasource.RemoteItem, error) {
	query = strings.TrimSpace(query)
	var items []datasource.RemoteItem
	seen := map[string]bool{}
	add := func(list []datasource.RemoteItem) {
		for _, it := range list {
			if !seen[it.ID] {
				seen[it.ID] = true
				it.Snippet = ""
				items = append(items, it)
			}
		}
	}
	if query == "" && d.has(toolListPages) {
		for _, source := range []string{"favorites", "private", "recent"} {
			list, err := d.listPagesFrom(ctx, source, 1)
			if err != nil && !queryRejected(err) {
				return nil, err
			}
			add(list)
		}
	}
	res, err := d.call(ctx, toolSearch, d.searchArgs(query))
	if err != nil {
		if len(items) > 0 && queryRejected(err) {
			return items, nil
		}
		return nil, err
	}
	hits, err := parseMCPSearch(res, 0)
	if err != nil {
		return nil, err
	}
	add(hits)
	return items, nil
}

// listPagesFrom runs notion-list-pages for one source ("recent",
// "favorites", "shared", "private"), following its cursor up to runs times.
func (d *mcpDriver) listPagesFrom(ctx context.Context, source string, runs int) ([]datasource.RemoteItem, error) {
	var items []datasource.RemoteItem
	cursor := ""
	for run := 0; run < runs; run++ {
		args := map[string]any{"source": source, "limit": 100}
		if cursor != "" {
			args["cursor"] = cursor
		}
		res, err := d.call(ctx, toolListPages, args)
		if err != nil {
			return nil, err
		}
		pages, next, err := parseMCPListPages(res)
		if err != nil {
			return nil, err
		}
		for _, p := range pages {
			if it, ok := p.item(); ok {
				items = append(items, it)
			}
		}
		if next == "" || next == cursor {
			break
		}
		cursor = next
	}
	return items, nil
}

// ---- REST ----

// databaseEntries lists a database's pages: its data sources are queried
// (POST /v1/data_sources/{id}/query, the 2025-09-03 API); an id that is
// itself a data source is queried directly; a database without listed data
// sources falls back to POST /v1/databases/{id}/query.
func (d *restDriver) databaseEntries(ctx context.Context, dbID string) ([]datasource.RemoteItem, bool, error) {
	var db struct {
		DataSources []struct {
			ID string `json:"id"`
		} `json:"data_sources"`
	}
	var sources []string
	err := d.do(ctx, http.MethodGet, "/v1/databases/"+dashedID(dbID), nil, nil, &db)
	switch {
	case err == nil:
		for _, ds := range db.DataSources {
			if id, ok := NormalizeID(ds.ID); ok {
				sources = append(sources, id)
			}
		}
	case errors.Is(err, ErrInaccessible) || isValidation(err):
		sources = []string{dbID} // maybe a data source id
	default:
		return nil, false, err
	}
	var items []datasource.RemoteItem
	truncated := len(sources) > maxDataSources
	seen := map[string]bool{}
	query := func(path string) error {
		cursor := ""
		for req := 0; ; req++ {
			if req >= maxEntryRequests {
				truncated = true
				return nil
			}
			body := map[string]any{"page_size": entryPageSize}
			if cursor != "" {
				body["start_cursor"] = cursor
			}
			var res struct {
				Results    []restObject `json:"results"`
				HasMore    bool         `json:"has_more"`
				NextCursor string       `json:"next_cursor"`
			}
			if err := d.do(ctx, http.MethodPost, path, nil, body, &res); err != nil {
				return err
			}
			for _, o := range res.Results {
				if it, ok := o.item(); ok && !seen[it.ID] && it.Kind == kindPage {
					seen[it.ID] = true
					it.ParentID = dbID
					items = append(items, it)
				}
			}
			if !res.HasMore || res.NextCursor == "" {
				return nil
			}
			cursor = res.NextCursor
		}
	}
	if len(sources) == 0 {
		if err := query("/v1/databases/" + dashedID(dbID) + "/query"); err != nil {
			return nil, false, err
		}
		return items, truncated, nil
	}
	for i, ds := range sources {
		if i >= maxDataSources {
			break
		}
		if err := query("/v1/data_sources/" + dashedID(ds) + "/query"); err != nil {
			return nil, false, err
		}
	}
	return items, truncated, nil
}

func (d *restDriver) entries(ctx context.Context, dbID string) ([]datasource.RemoteItem, bool, error) {
	return d.databaseEntries(ctx, dbID)
}

// browse searches pages and databases shared with the integration.
func (d *restDriver) browse(ctx context.Context, query string) ([]datasource.RemoteItem, error) {
	return d.search(ctx, strings.TrimSpace(query), restSearchMaxPageSize)
}
