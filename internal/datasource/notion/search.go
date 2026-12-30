package notion

import (
	"context"
	"strings"

	"iris/internal/i18n"
)

// SearchDoc is a mounted Notion page offered to Iris's global search.
type SearchDoc struct {
	ID    string
	Title string
	// Path holds the titles from the mount down to the page's parent
	// (databases included); an entry mounted on its own starts with the
	// name of its database.
	Path []string
	// Load returns the cached Markdown, or ok=false when the page is not
	// cached or the connection changed since the list was taken.
	Load func() (markdown string, ok bool)
}

// SearchDocs lists, from the local cache and without contacting Notion, the
// pages the sidebar shows: every accessible mount and the loaded pages below
// it. Databases are containers (their entries are listed, never the database
// itself); inaccessible nodes and anything no longer mounted are left out.
//
// current reports whether the connection the list was taken under is still
// the active one: results built from it must be dropped once it is false
// (another account, or Notion disconnected).
func (l *Library) SearchDocs(ctx context.Context) (docs []SearchDoc, current func() bool) {
	l.mu.Lock()
	resolved := l.resolved
	l.mu.Unlock()
	if !resolved {
		ctx, done := l.scoped(ctx, stateTimeout)
		_ = l.resolveScope(ctx)
		done()
	}

	l.mu.Lock()
	defer l.mu.Unlock()
	gen, scope := l.gen, l.scope
	current = func() bool {
		l.mu.Lock()
		defer l.mu.Unlock()
		return gen == l.gen && scope == l.scope && scope != ""
	}
	if l.idx == nil || scope == "" {
		return nil, current
	}

	parentOf := map[string]string{}
	for _, m := range l.idx.Mounts {
		if m.ParentTitle != "" {
			parentOf[m.ID] = m.ParentTitle
		}
	}
	untitled := i18n.T("无标题")
	seen := map[string]bool{}
	var walk func(id string, path []string)
	walk = func(id string, path []string) {
		n := l.idx.Nodes[id]
		if n == nil || seen[id] || n.Inaccessible {
			return
		}
		seen[id] = true
		title := strings.TrimSpace(n.Title)
		if title == "" {
			title = untitled
		}
		if n.Kind != kindDatabase {
			doc := SearchDoc{ID: id, Title: title, Path: path}
			if n.Cached {
				doc.Load = l.searchLoader(gen, scope, id, n.Title)
			}
			docs = append(docs, doc)
		}
		if n.ChildrenLoaded && len(n.ChildIDs) > 0 {
			child := append(append(make([]string, 0, len(path)+1), path...), title)
			for _, c := range n.ChildIDs {
				walk(c, child)
			}
		}
	}
	for _, id := range l.visibleRoots() {
		var path []string
		if p := parentOf[id]; p != "" {
			path = []string{p}
		}
		walk(id, path)
	}
	return docs, current
}

// searchLoader reads a cached page for search, only while the connection it
// was listed under is still active.
func (l *Library) searchLoader(gen uint64, scope, id, title string) func() (string, bool) {
	return func() (string, bool) {
		l.mu.Lock()
		ok := gen == l.gen && scope == l.scope
		l.mu.Unlock()
		if !ok {
			return "", false
		}
		md, _, err := l.cache.readPage(scope, id, title)
		if err != nil {
			return "", false
		}
		return md, true
	}
}
