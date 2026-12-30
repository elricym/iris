package gdrive

import (
	"context"
	"strings"

	"iris/internal/i18n"
)

// SearchDoc is a mounted Google Drive file offered to Iris's global search.
type SearchDoc struct {
	ID    string
	Title string
	Path  []string
	// Load returns cached searchable text (Markdown, CSV, code, or Slides plain
	// text extract), or ok=false when nothing is cached or the connection changed.
	Load func() (text string, ok bool)
}

// SearchDocs lists mounted, accessible Google Drive files from the local cache
// without contacting Google. Folders are containers and are omitted; their
// loaded children carry the folder titles in Path.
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
		if n.Kind != KindFolder {
			doc := SearchDoc{ID: id, Title: title, Path: path}
			if n.Cached && (n.RenderMode == "markdown" || n.RenderMode == "csv" || n.RenderMode == "code") {
				doc.Load = l.searchPageLoader(gen, scope, id, n.legacyDocsTitle())
			} else if n.HasSearchText {
				doc.Load = l.searchTextLoader(gen, scope, id)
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
	for _, id := range l.visibleRootsLocked() {
		var path []string
		if p := parentOf[id]; p != "" {
			path = []string{p}
		}
		walk(id, path)
	}
	return docs, current
}

func (l *Library) searchPageLoader(gen uint64, scope, id, legacyTitle string) func() (string, bool) {
	return func() (string, bool) {
		l.mu.Lock()
		ok := gen == l.gen && scope == l.scope
		l.mu.Unlock()
		if !ok {
			return "", false
		}
		txt, _, err := l.cache.readPage(scope, id, legacyTitle)
		if err != nil {
			return "", false
		}
		return txt, true
	}
}

func (l *Library) searchTextLoader(gen uint64, scope, id string) func() (string, bool) {
	return func() (string, bool) {
		l.mu.Lock()
		ok := gen == l.gen && scope == l.scope
		l.mu.Unlock()
		if !ok {
			return "", false
		}
		txt, err := l.cache.readSearchText(scope, id)
		if err != nil {
			return "", false
		}
		return txt, true
	}
}
