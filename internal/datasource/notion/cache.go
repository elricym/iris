package notion

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"iris/internal/datasource"
	"iris/internal/securefs"
)

// The sidebar cache lives under ~/.iris/sources/notion/<scope>/, never inside
// a Git work tree (so `git status` of a knowledge base is never touched):
//
//	index.json       the tree index (titles, hierarchy, sync times)
//	pages/<id>.md    cached page Markdown
//
// <scope> is derived from the active credential (cacheScope), so another
// account or a new sign-in starts from an empty cache, and every other scope
// is deleted when one becomes active or Notion is disconnected. Nothing
// secret is stored: no tokens, only page content the user can already read.

// cacheIndexVersion 2 added mounts. Older indexes (whose roots were guessed
// from a search sample, and which could hold a database's schema cached as a
// page) are discarded with their pages, so the user picks what to mount.
const cacheIndexVersion = 2

var scopePattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// cacheNode is a NotionNode plus sync bookkeeping.
type cacheNode struct {
	datasource.NotionNode
	// RemoteEditedAt is the edit time reported by the latest root listing,
	// which lets the sync skip roots that did not change.
	RemoteEditedAt time.Time `json:"remoteEditedAt,omitzero"`
}

type cacheIndex struct {
	Version       int                      `json:"version"`
	Method        string                   `json:"method,omitempty"`
	WorkspaceName string                   `json:"workspaceName,omitempty"`
	AccountLabel  string                   `json:"accountLabel,omitempty"`
	LastSyncedAt  time.Time                `json:"lastSyncedAt,omitzero"`
	RootsLoaded   bool                     `json:"rootsLoaded"`
	RootIDs       []string                 `json:"rootIds"`
	Mounts        []datasource.NotionMount `json:"mounts"`
	Nodes         map[string]*cacheNode    `json:"nodes"`
}

func newCacheIndex() *cacheIndex {
	return &cacheIndex{Version: cacheIndexVersion, RootIDs: []string{}, Mounts: []datasource.NotionMount{}, Nodes: map[string]*cacheNode{}}
}

// diskCache stores cache scopes under root.
type diskCache struct {
	root string
}

// DefaultCacheDir is ~/.iris/sources/notion.
func DefaultCacheDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".iris", "sources", "notion"), nil
}

func (c *diskCache) scopeDir(scope string) (string, error) {
	if !scopePattern.MatchString(scope) {
		return "", fmt.Errorf("notion cache: invalid scope")
	}
	return filepath.Join(c.root, scope), nil
}

// prepare creates (or verifies) the scope's private directories outside any
// Git work tree.
func (c *diskCache) prepare(scope string) (string, error) {
	dir, err := c.scopeDir(scope)
	if err != nil {
		return "", err
	}
	if _, err := securefs.PrepareDir(c.root); err != nil {
		return "", err
	}
	if _, err := securefs.PrepareDir(dir); err != nil {
		return "", err
	}
	if _, err := securefs.PrepareDir(filepath.Join(dir, "pages")); err != nil {
		return "", err
	}
	return dir, nil
}

// load reads the scope's index; a missing or unreadable index is an empty one.
func (c *diskCache) load(scope string) (*cacheIndex, error) {
	dir, err := c.prepare(scope)
	if err != nil {
		return newCacheIndex(), err
	}
	data, err := os.ReadFile(filepath.Join(dir, "index.json"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return newCacheIndex(), nil
		}
		return newCacheIndex(), err
	}
	var idx cacheIndex
	if json.Unmarshal(data, &idx) != nil || idx.Version != cacheIndexVersion {
		// Unreadable or from an older version: start over, pages included.
		pages := filepath.Join(dir, "pages")
		_ = os.RemoveAll(pages)
		if _, err := securefs.PrepareDir(pages); err != nil {
			return newCacheIndex(), err
		}
		return newCacheIndex(), nil
	}
	return sanitizeIndex(&idx), nil
}

// sanitizeIndex drops anything that is not a canonical id, so a damaged or
// edited index can never name a path outside pages/.
func sanitizeIndex(idx *cacheIndex) *cacheIndex {
	out := newCacheIndex()
	out.Method, out.WorkspaceName, out.AccountLabel = idx.Method, idx.WorkspaceName, idx.AccountLabel
	out.LastSyncedAt, out.RootsLoaded = idx.LastSyncedAt, idx.RootsLoaded
	valid := func(id string) bool { got, ok := bareID(id); return ok && got == id }
	for id, n := range idx.Nodes {
		if n == nil || !valid(id) {
			continue
		}
		n.ID = id
		if n.ParentID != "" && !valid(n.ParentID) {
			n.ParentID = ""
		}
		kids := n.ChildIDs[:0:0]
		for _, k := range n.ChildIDs {
			if valid(k) {
				kids = append(kids, k)
			}
		}
		n.ChildIDs = kids
		if n.Kind != kindDatabase {
			n.Kind = kindPage
		}
		if n.Kind == kindDatabase {
			n.Cached = false // a database is never a cached page
		}
		out.Nodes[id] = n
	}
	seen := map[string]bool{}
	for _, m := range idx.Mounts {
		if !valid(m.ID) || seen[m.ID] {
			continue
		}
		seen[m.ID] = true
		if m.Kind != kindDatabase {
			m.Kind = kindPage
		}
		out.Mounts = append(out.Mounts, m)
	}
	for _, id := range idx.RootIDs {
		if valid(id) && out.Nodes[id] != nil && seen[id] {
			out.RootIDs = append(out.RootIDs, id)
		}
	}
	return out
}

func (c *diskCache) save(scope string, data []byte) error {
	dir, err := c.prepare(scope)
	if err != nil {
		return err
	}
	return writeAtomic(dir, "index.json", data)
}

func (c *diskCache) pagePath(scope, id string) (string, error) {
	dir, err := c.scopeDir(scope)
	if err != nil {
		return "", err
	}
	if got, ok := bareID(id); !ok || got != id {
		return "", fmt.Errorf("notion cache: invalid page id")
	}
	return filepath.Join(dir, "pages", id+".md"), nil
}

func (c *diskCache) readPage(scope, id, title string) (string, string, error) {
	path, err := c.pagePath(scope, id)
	if err != nil {
		return "", "", err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", path, err
	}
	// Older versions added a plain title before a matching bold H1. Drop
	// just that prefix for both search and preview, without rewriting disk.
	md := string(data)
	title = pageTitleLine(title)
	if body, ok := strings.CutPrefix(md, "# "+title+"\n\n"); ok && title != "" && startsWithBoldTitle(body, title) {
		md = body
	}
	return md, path, nil
}

// writePage stores a page, skipping the write when nothing changed.
func (c *diskCache) writePage(scope, id, markdown string) (string, error) {
	path, err := c.pagePath(scope, id)
	if err != nil {
		return "", err
	}
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, []byte(markdown)) {
		return path, nil
	}
	if _, err := c.prepare(scope); err != nil {
		return "", err
	}
	return path, writeAtomic(filepath.Dir(path), id+".md", []byte(markdown))
}

func (c *diskCache) deletePage(scope, id string) {
	if path, err := c.pagePath(scope, id); err == nil {
		_ = os.Remove(path)
	}
}

// removeScopesExcept deletes every cache scope other than keep ("" deletes all).
func (c *diskCache) removeScopesExcept(keep string) error {
	entries, err := os.ReadDir(c.root)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := securefs.RejectSymlinkComponents(c.root); err != nil {
		return err
	}
	var firstErr error
	for _, e := range entries {
		name := e.Name()
		if name == keep || !scopePattern.MatchString(name) || !e.IsDir() || e.Type()&os.ModeSymlink != 0 {
			continue
		}
		if err := os.RemoveAll(filepath.Join(c.root, name)); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// writeAtomic replaces dir/name with data (0600) via a synced temp file.
func writeAtomic(dir, name string, data []byte) error {
	f, err := os.CreateTemp(dir, "."+name+".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmp)
		}
	}()
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, filepath.Join(dir, name)); err != nil {
		return err
	}
	ok = true
	return nil
}
