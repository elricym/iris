package notion

import (
	"context"
	"errors"
	"strings"
	"time"

	"iris/internal/datasource"
)

// ExportNode is one page or database read fresh from Notion for an import
// into a local repository. A database carries no Markdown: its Children are
// its entries.
type ExportNode struct {
	ID    string
	Title string
	Kind  string // "page" | "database"
	URL   string
	// Markdown is the page as Iris shows it (title heading, then the body).
	Markdown string
	// Children are child pages and databases (for a database: its entries).
	Children []datasource.RemoteItem
	// Truncated: Notion returned only part of the content or child list.
	Truncated bool
}

// ExportNode reads a node fresh from Notion, with its content and children,
// for an import. It never touches the sidebar cache, and a result that
// arrives after the connection changed is refused.
func (l *Library) ExportNode(ctx context.Context, rawID string) (ExportNode, error) {
	id, err := normalizeNodeID(rawID)
	if err != nil {
		return ExportNode{}, err
	}
	ctx, done := l.scoped(ctx, readTimeout)
	defer done()
	if err := l.connected(ctx); err != nil {
		return ExportNode{}, err
	}
	_, scope := l.current()
	snap, sc, err := l.p.refreshNode(ctx, id, time.Time{}, refreshWant{children: true, content: true})
	if sc != "" && sc != scope {
		return ExportNode{}, staleErr()
	}
	if err != nil {
		return ExportNode{}, err
	}
	if _, now := l.current(); now != scope {
		return ExportNode{}, staleErr()
	}
	n := ExportNode{
		ID:        id,
		Title:     strings.TrimSpace(snap.Item.Title),
		Kind:      kindPage,
		URL:       cleanURL(snap.Item.URL, id),
		Children:  append([]datasource.RemoteItem(nil), snap.Children...),
		Truncated: snap.Truncated,
	}
	if n.URL == "" {
		n.URL = PageURL(id)
	}
	if snap.Item.Kind == kindDatabase {
		// A database is a container: never exported as a page.
		n.Kind = kindDatabase
		return n, nil
	}
	if snap.Page == nil {
		return ExportNode{}, friendly(ErrUnexpected)
	}
	n.Markdown = pageMarkdown(n.Title, snap.Page.Markdown)
	n.Truncated = n.Truncated || snap.Page.Truncated
	return n, nil
}

// IsInaccessible reports a page that was deleted or is not shared with the
// connection (it is skipped by an import instead of failing it).
func IsInaccessible(err error) bool {
	return errors.Is(err, ErrInaccessible) || errors.Is(err, ErrNotAPage)
}
