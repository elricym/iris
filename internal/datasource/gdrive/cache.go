package gdrive

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"iris/internal/datasource"
	"iris/internal/securefs"
)

// The Google Drive sidebar cache lives under ~/.iris/sources/gdrive/<scope>/,
// never inside any Git repository:
//
//	index.json          tree index, mounts, changePageToken, sync bookkeeping
//	pages/<id>.md       cached text (Google Docs Markdown, CSV, code/text)
//	blobs/<id>.<ext>    cached binary files (PDF, Slides PDF, images, media)
//	blobs/<id>-imgN.ext extracted inline images from Google Docs Markdown
//	search/<id>.txt     optional plain-text search extract (e.g. Google Slides)
//
// Binary blobs are bounded by an LRU disk quota (DefaultMaxBlobBytes = 200 MB).
const (
	cacheIndexVersion   = 1
	DefaultMaxBlobBytes = 200 << 20 // 200 MB
)

var (
	scopePattern    = regexp.MustCompile(`^[0-9a-f]{32}$`)
	blobNamePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{10,128}(?:-img[0-9]{1,4})?\.[a-z0-9]{1,9}$`)
)

type cacheNode struct {
	datasource.GDriveNode
	// RenderMode records the cached rendering mode ("markdown"|"csv"|"code"|"pdf"|...).
	RenderMode string `json:"renderMode,omitempty"`
	// Older Docs exports may have an extra filename heading before the author's H1.
	DocsTitleNormalized bool `json:"docsTitleNormalized,omitempty"`
	// BlobFile is the relative filename inside blobs/ (e.g. "<id>.pdf").
	BlobFile string `json:"blobFile,omitempty"`
	// BlobAssets lists extracted inline image filenames inside blobs/.
	BlobAssets []string `json:"blobAssets,omitempty"`
	// HasSearchText indicates search/<id>.txt exists for full-text search.
	HasSearchText bool `json:"hasSearchText,omitempty"`
	// Note is an optional cached notice (e.g. first-sheet CSV export note).
	Note string `json:"note,omitempty"`
	// Truncated records whether cached content was truncated at the size cap.
	Truncated bool `json:"truncated,omitempty"`
}

type cacheIndex struct {
	Version         int                      `json:"version"`
	Method          string                   `json:"method,omitempty"`
	WorkspaceName   string                   `json:"workspaceName,omitempty"`
	AccountLabel    string                   `json:"accountLabel,omitempty"`
	ChangePageToken string                   `json:"changePageToken,omitempty"`
	LastSyncedAt    time.Time                `json:"lastSyncedAt,omitzero"`
	RootsLoaded     bool                     `json:"rootsLoaded"`
	RootIDs         []string                 `json:"rootIds"`
	Mounts          []datasource.GDriveMount `json:"mounts"`
	Nodes           map[string]*cacheNode    `json:"nodes"`
}

func newCacheIndex() *cacheIndex {
	return &cacheIndex{
		Version: cacheIndexVersion,
		RootIDs: []string{},
		Mounts:  []datasource.GDriveMount{},
		Nodes:   map[string]*cacheNode{},
	}
}

type diskCache struct {
	root         string
	maxBlobBytes int64
}

// DefaultCacheDir is ~/.iris/sources/gdrive.
func DefaultCacheDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".iris", "sources", "gdrive"), nil
}

func (c *diskCache) blobCap() int64 {
	if c.maxBlobBytes > 0 {
		return c.maxBlobBytes
	}
	return DefaultMaxBlobBytes
}

func (c *diskCache) scopeDir(scope string) (string, error) {
	if !scopePattern.MatchString(scope) {
		return "", errors.New("gdrive cache: invalid scope")
	}
	return filepath.Join(c.root, scope), nil
}

func (c *diskCache) prepare(scope string) (string, error) {
	dir, err := c.scopeDir(scope)
	if err != nil {
		return "", err
	}
	for _, d := range []string{c.root, dir, filepath.Join(dir, "pages"), filepath.Join(dir, "blobs"), filepath.Join(dir, "search")} {
		if _, err := securefs.PrepareDir(d); err != nil {
			return "", err
		}
	}
	return dir, nil
}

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
		for _, sub := range []string{"pages", "blobs", "search"} {
			p := filepath.Join(dir, sub)
			_ = os.RemoveAll(p)
			_, _ = securefs.PrepareDir(p)
		}
		return newCacheIndex(), nil
	}
	return sanitizeIndex(&idx), nil
}

func validKind(k string) string {
	switch k {
	case KindFolder, KindDoc, KindSheet, KindSlide, KindFile:
		return k
	default:
		return KindFile
	}
}

func sanitizeIndex(idx *cacheIndex) *cacheIndex {
	out := newCacheIndex()
	out.Method = idx.Method
	out.WorkspaceName = idx.WorkspaceName
	out.AccountLabel = idx.AccountLabel
	out.ChangePageToken = idx.ChangePageToken
	out.LastSyncedAt = idx.LastSyncedAt
	out.RootsLoaded = idx.RootsLoaded

	validID := func(id string) bool {
		got, ok := NormalizeID(id)
		return ok && got == id
	}
	for id, n := range idx.Nodes {
		if n == nil || !validID(id) {
			continue
		}
		n.ID = id
		n.Kind = validKind(n.Kind)
		if n.ParentID != "" && !validID(n.ParentID) {
			n.ParentID = ""
		}
		if n.TargetID != "" && !validID(n.TargetID) {
			n.TargetID = ""
		}
		kids := n.ChildIDs[:0:0]
		for _, k := range n.ChildIDs {
			if validID(k) {
				kids = append(kids, k)
			}
		}
		n.ChildIDs = kids
		if n.BlobFile != "" && !blobNamePattern.MatchString(n.BlobFile) {
			n.BlobFile = ""
		}
		assets := n.BlobAssets[:0:0]
		for _, a := range n.BlobAssets {
			if blobNamePattern.MatchString(a) {
				assets = append(assets, a)
			}
		}
		n.BlobAssets = assets
		if n.Kind == KindFolder {
			n.Cached = false
			n.BlobFile = ""
		}
		out.Nodes[id] = n
	}
	seen := map[string]bool{}
	for _, m := range idx.Mounts {
		if !validID(m.ID) || seen[m.ID] {
			continue
		}
		seen[m.ID] = true
		m.Kind = validKind(m.Kind)
		out.Mounts = append(out.Mounts, m)
	}
	for _, id := range idx.RootIDs {
		if validID(id) && out.Nodes[id] != nil && seen[id] {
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
	if got, ok := NormalizeID(id); !ok || got != id {
		return "", errors.New("gdrive cache: invalid file id")
	}
	return filepath.Join(dir, "pages", id+".md"), nil
}

func (n *cacheNode) legacyDocsTitle() string {
	if n.Kind == KindDoc && n.RenderMode == "markdown" && !n.DocsTitleNormalized {
		return strings.TrimSpace(n.Title)
	}
	return ""
}

func (c *diskCache) readPage(scope, id, legacyTitle string) (string, string, error) {
	p, err := c.pagePath(scope, id)
	if err != nil {
		return "", "", err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return "", p, err
	}
	// Apply the same correction for search and preview so line numbers agree.
	// Leave the disk copy alone until a normal refresh replaces it.
	text := string(data)
	if legacyTitle != "" {
		prefix := "# " + strings.ReplaceAll(legacyTitle, "\n", " ") + "\n\n"
		if body, ok := strings.CutPrefix(text, prefix); ok && startsWithH1(body) {
			text = body
		}
	}
	return text, p, nil
}

func (c *diskCache) writePage(scope, id, content string) (string, error) {
	p, err := c.pagePath(scope, id)
	if err != nil {
		return "", err
	}
	if old, err := os.ReadFile(p); err == nil && bytes.Equal(old, []byte(content)) {
		return p, nil
	}
	if _, err := c.prepare(scope); err != nil {
		return "", err
	}
	return p, writeAtomic(filepath.Dir(p), id+".md", []byte(content))
}

func (c *diskCache) searchPath(scope, id string) (string, error) {
	dir, err := c.scopeDir(scope)
	if err != nil {
		return "", err
	}
	if got, ok := NormalizeID(id); !ok || got != id {
		return "", errors.New("gdrive cache: invalid file id")
	}
	return filepath.Join(dir, "search", id+".txt"), nil
}

func (c *diskCache) readSearchText(scope, id string) (string, error) {
	p, err := c.searchPath(scope, id)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func (c *diskCache) writeSearchText(scope, id, text string) error {
	p, err := c.searchPath(scope, id)
	if err != nil {
		return err
	}
	if _, err := c.prepare(scope); err != nil {
		return err
	}
	return writeAtomic(filepath.Dir(p), id+".txt", []byte(text))
}

func (c *diskCache) blobPath(scope, filename string) (string, error) {
	dir, err := c.scopeDir(scope)
	if err != nil {
		return "", err
	}
	if !blobNamePattern.MatchString(filename) {
		return "", fmt.Errorf("gdrive cache: invalid blob filename %q", filename)
	}
	return filepath.Join(dir, "blobs", filename), nil
}

func (c *diskCache) blobExists(scope, filename string) (string, bool) {
	p, err := c.blobPath(scope, filename)
	if err != nil {
		return "", false
	}
	info, err := os.Stat(p)
	if err != nil || info.IsDir() {
		return "", false
	}
	// Touch mtime for LRU tracking.
	now := time.Now()
	_ = os.Chtimes(p, now, now)
	return p, true
}

func (c *diskCache) writeBlob(scope, filename string, data []byte, keep ...string) (string, error) {
	p, err := c.blobPath(scope, filename)
	if err != nil {
		return "", err
	}
	if _, err := c.prepare(scope); err != nil {
		return "", err
	}
	if err := writeAtomic(filepath.Dir(p), filename, data); err != nil {
		return "", err
	}
	protected := map[string]bool{filename: true}
	for _, k := range keep {
		if k != "" {
			protected[k] = true
		}
	}
	c.evictBlobsLRU(scope, protected)
	return p, nil
}

func (c *diskCache) evictBlobsLRU(scope string, protect map[string]bool) {
	dir, err := c.scopeDir(scope)
	if err != nil {
		return
	}
	blobDir := filepath.Join(dir, "blobs")
	entries, err := os.ReadDir(blobDir)
	if err != nil {
		return
	}
	type blobInfo struct {
		name  string
		size  int64
		mtime time.Time
	}
	var items []blobInfo
	var total int64
	for _, e := range entries {
		if e.IsDir() || e.Type()&os.ModeSymlink != 0 {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		total += info.Size()
		items = append(items, blobInfo{name: e.Name(), size: info.Size(), mtime: info.ModTime()})
	}
	capBytes := c.blobCap()
	if total <= capBytes {
		return
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].mtime.Before(items[j].mtime)
	})
	for _, it := range items {
		if total <= capBytes {
			break
		}
		if protect[it.name] {
			continue
		}
		if os.Remove(filepath.Join(blobDir, it.name)) == nil {
			total -= it.size
		}
	}
}

func (c *diskCache) deleteNodeFiles(scope string, n *cacheNode) {
	if n == nil {
		return
	}
	if p, err := c.pagePath(scope, n.ID); err == nil {
		_ = os.Remove(p)
	}
	if p, err := c.searchPath(scope, n.ID); err == nil {
		_ = os.Remove(p)
	}
	if n.BlobFile != "" {
		if p, err := c.blobPath(scope, n.BlobFile); err == nil {
			_ = os.Remove(p)
		}
	}
	for _, a := range n.BlobAssets {
		if p, err := c.blobPath(scope, a); err == nil {
			_ = os.Remove(p)
		}
	}
}

// removeScopesExcept deletes every scope dir except keep ("" deletes all) and
// returns the deleted directory paths so assetserver roots can be unregistered.
func (c *diskCache) removeScopesExcept(keep string) ([]string, error) {
	entries, err := os.ReadDir(c.root)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if err := securefs.RejectSymlinkComponents(c.root); err != nil {
		return nil, err
	}
	var removed []string
	var firstErr error
	for _, e := range entries {
		name := e.Name()
		if name == keep || !scopePattern.MatchString(name) || !e.IsDir() || e.Type()&os.ModeSymlink != 0 {
			continue
		}
		full := filepath.Join(c.root, name)
		removed = append(removed, full)
		if err := os.RemoveAll(full); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return removed, firstErr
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

// renderModeFor chooses the frontend renderer for a Drive file.
func renderModeFor(kind, name, mimeType string, size int64) (mode string, ext string) {
	ext = ExtensionFromNameOrMime(name, mimeType)
	mimeLower := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	switch kind {
	case KindDoc:
		return "markdown", ".md"
	case KindSheet:
		return "csv", ".csv"
	case KindSlide:
		return "pdf", ".pdf"
	case KindFolder:
		return "unsupported", ""
	}
	if IsGoogleWorkspaceMime(mimeType) {
		return "unsupported", ext
	}
	// Uploaded files
	switch {
	case ext == ".md" || ext == ".markdown" || ext == ".mdx" || mimeLower == "text/markdown":
		if size > 2<<20 {
			return "unsupported", ext
		}
		return "markdown", ".md"
	case ext == ".csv" || ext == ".tsv" || mimeLower == "text/csv" || mimeLower == "text/tab-separated-values":
		if size > 2<<20 {
			return "unsupported", ext
		}
		return "csv", ext
	case ext == ".pdf" || mimeLower == "application/pdf":
		if size > 50<<20 {
			return "unsupported", ".pdf"
		}
		return "pdf", ".pdf"
	case strings.HasPrefix(mimeLower, "image/") || ext == ".png" || ext == ".jpg" || ext == ".jpeg" || ext == ".gif" || ext == ".webp" || ext == ".svg":
		if size > 25<<20 {
			return "unsupported", ext
		}
		if ext == "" {
			ext = ".png"
		}
		return "image", ext
	case strings.HasPrefix(mimeLower, "video/") || strings.HasPrefix(mimeLower, "audio/") || ext == ".mp4" || ext == ".webm" || ext == ".mov" || ext == ".mp3" || ext == ".wav" || ext == ".m4a" || ext == ".ogg":
		if size > 50<<20 {
			return "unsupported", ext
		}
		if ext == "" {
			ext = ".mp4"
		}
		return "media", ext
	case ext == ".html" || ext == ".htm" || mimeLower == "text/html":
		if size > 5<<20 {
			return "unsupported", ".html"
		}
		return "html", ".html"
	case isTextOrCode(ext, mimeLower):
		if size > 2<<20 {
			return "unsupported", ext
		}
		return "code", ext
	default:
		return "unsupported", ext
	}
}

func isTextOrCode(ext, mimeLower string) bool {
	if strings.HasPrefix(mimeLower, "text/") || mimeLower == "application/json" || mimeLower == "application/xml" || mimeLower == "application/javascript" || mimeLower == "application/x-yaml" {
		return true
	}
	switch ext {
	case ".txt", ".json", ".yaml", ".yml", ".toml", ".xml", ".ini", ".env", ".log",
		".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rb", ".rs",
		".java", ".kt", ".swift", ".c", ".h", ".cpp", ".hpp", ".cs", ".php",
		".sh", ".bash", ".zsh", ".sql", ".css", ".scss", ".less", ".vue", ".svelte",
		".dockerfile", ".makefile":
		return true
	}
	return false
}
