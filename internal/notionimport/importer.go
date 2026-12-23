// Package notionimport turns Notion pages into Markdown files inside a local
// repository: a single page, a page with its subpages, or the entries of a
// database. It plans every name up front (sanitized titles, no path
// traversal, no writes through symlinks, conflicts renamed unless asked to
// overwrite), reads everything before writing anything, optionally
// downloads the pages' images into an assets/ folder (public hosts only),
// and writes each file atomically.
package notionimport

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"iris/internal/i18n"
)

// Node kinds.
const (
	KindPage     = "page"
	KindDatabase = "database"
)

// Conflict policies for a file that already exists.
const (
	ConflictRename    = "rename"
	ConflictOverwrite = "overwrite"
)

// Default limits of one import.
const (
	DefaultMaxDepth = 5
	DefaultMaxPages = 50
)

// ErrInaccessible marks a page that was deleted or is not shared with the
// connection; it is skipped instead of failing the import.
var ErrInaccessible = errors.New("notionimport: page is not accessible")

// Ref is a child a node references: a subpage, a database, or (for a
// database) one of its entries.
type Ref struct {
	ID    string
	Kind  string
	Title string
}

// Node is a page or database read from Notion.
type Node struct {
	ID    string
	Title string
	Kind  string
	URL   string
	// Markdown is the page content (empty for a database).
	Markdown string
	Children []Ref
	// Truncated: Notion returned only part of the content or child list.
	Truncated bool
}

// Source reads nodes from Notion. A node that cannot be read because it is
// gone or not shared returns an error wrapping ErrInaccessible.
type Source interface {
	Fetch(ctx context.Context, id string) (Node, error)
}

// Images downloads one image, returning its bytes and file extension.
type Images interface {
	Fetch(ctx context.Context, rawURL string) ([]byte, string, error)
}

// ImportRequest is what the user asked to import.
type ImportRequest struct {
	ID string `json:"id"`
	// TargetDir is relative to the repository root ("" = the root).
	TargetDir string `json:"targetDir"`
	// IncludeChildren imports a page's subpages too (pages only).
	IncludeChildren bool `json:"includeChildren"`
	// Frontmatter records the source (never a credential) in each file.
	Frontmatter bool `json:"frontmatter"`
	// DownloadImages stores the pages' images under <TargetDir>/assets/.
	DownloadImages bool `json:"downloadImages"`
	// Conflict is ConflictRename (default) or ConflictOverwrite.
	Conflict string `json:"conflict"`
}

// ImportResult describes what an import wrote. Paths are relative to the root.
type ImportResult struct {
	Title string `json:"title"`
	Kind  string `json:"kind"`
	// MainPath is the file to open: the page, or a database's first entry.
	MainPath        string   `json:"mainPath"`
	Files           []string `json:"files"`
	Assets          []string `json:"assets"`
	Pages           int      `json:"pages"`
	ImagesLocalized int      `json:"imagesLocalized"`
	ImagesFailed    int      `json:"imagesFailed"`
	Renamed         int      `json:"renamed"`
	Overwritten     int      `json:"overwritten"`
	// Skipped names pages and databases that were not imported, with why.
	Skipped  []string `json:"skipped"`
	Warnings []string `json:"warnings"`
	// Truncated: a depth or page limit cut the import short.
	Truncated bool `json:"truncated"`
}

// Options tunes an import; zero values select the defaults.
type Options struct {
	MaxDepth  int
	MaxPages  int
	MaxImages int
	Images    Images
	Now       func() time.Time
}

func (o Options) normalized() Options {
	if o.MaxDepth <= 0 {
		o.MaxDepth = DefaultMaxDepth
	}
	if o.MaxPages <= 0 {
		o.MaxPages = DefaultMaxPages
	}
	if o.MaxImages <= 0 {
		o.MaxImages = DefaultMaxImages
	}
	if o.Images == nil {
		o.Images = NewImageFetcher()
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return o
}

// page is one page to write.
type page struct {
	node     Node
	parent   *page
	baseDir  string // directory for pages without a parent
	children []*page
	dir      string // directory of the file
	stem     string
	replace  bool
	body     string
}

func (p *page) rel() string { return joinRel(p.dir, p.stem+".md") }

// childDir is where the page's subpages go: a folder named like its file.
func (p *page) childDir() string { return joinRel(p.dir, p.stem) }

type run struct {
	ctx    context.Context
	src    Source
	opts   Options
	res    *ImportResult
	seen   map[string]bool
	pages  []*page
	depthW bool
	countW bool
}

func displayTitle(t string) string {
	if t = strings.TrimSpace(t); t != "" {
		return t
	}
	return i18n.T("无标题")
}

func (r *run) skip(format, title string) {
	r.res.Skipped = append(r.res.Skipped, fmt.Sprintf(format, displayTitle(title)))
}

// fetch reads a child; inaccessible ones are skipped (ok == false, nil err).
func (r *run) fetch(ref Ref) (Node, bool, error) {
	n, err := r.src.Fetch(r.ctx, ref.ID)
	switch {
	case errors.Is(err, ErrInaccessible):
		r.skip(i18n.T("「%s」无法访问，已跳过"), ref.Title)
		return Node{}, false, nil
	case err != nil:
		return Node{}, false, err
	}
	if n.Title == "" {
		n.Title = ref.Title
	}
	return n, true, nil
}

func (r *run) pageLimitReached() bool {
	if len(r.pages) < r.opts.MaxPages {
		return false
	}
	r.res.Truncated = true
	if !r.countW {
		r.countW = true
		r.res.Warnings = append(r.res.Warnings, fmt.Sprintf(i18n.T("已达到单次最多导入 %d 篇页面的上限，其余页面未导入"), r.opts.MaxPages))
	}
	return true
}

// collectSubtree adds the subpages of root breadth first, up to MaxDepth
// levels below it and MaxPages pages in total. Databases inside a page are
// skipped (they are imported on their own).
func (r *run) collectSubtree(root *page) error {
	type item struct {
		p     *page
		depth int
	}
	queue := []item{{root, 0}}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, ref := range cur.p.node.Children {
			if ref.ID == "" || r.seen[ref.ID] {
				continue
			}
			if ref.Kind == KindDatabase {
				r.seen[ref.ID] = true
				r.skip(i18n.T("子数据库「%s」未导入（可在侧栏中单独导入数据库）"), ref.Title)
				continue
			}
			if cur.depth+1 > r.opts.MaxDepth {
				r.res.Truncated = true
				if !r.depthW {
					r.depthW = true
					r.res.Warnings = append(r.res.Warnings, fmt.Sprintf(i18n.T("只导入了 %d 层子页面，更深的页面未导入"), r.opts.MaxDepth))
				}
				continue
			}
			if r.pageLimitReached() {
				return nil
			}
			r.seen[ref.ID] = true
			n, ok, err := r.fetch(ref)
			if err != nil {
				return err
			}
			if !ok {
				continue
			}
			if n.Kind == KindDatabase {
				r.skip(i18n.T("子数据库「%s」未导入（可在侧栏中单独导入数据库）"), n.Title)
				continue
			}
			child := &page{node: n, parent: cur.p}
			cur.p.children = append(cur.p.children, child)
			r.pages = append(r.pages, child)
			queue = append(queue, item{child, cur.depth + 1})
		}
	}
	return nil
}

// collectEntries adds a database's entries (pages only, never the database
// itself), up to MaxPages.
func (r *run) collectEntries(db Node, dir string) error {
	for _, ref := range db.Children {
		if ref.ID == "" || r.seen[ref.ID] {
			continue
		}
		r.seen[ref.ID] = true
		if ref.Kind == KindDatabase {
			r.skip(i18n.T("子数据库「%s」未导入（可在侧栏中单独导入数据库）"), ref.Title)
			continue
		}
		if r.pageLimitReached() {
			return nil
		}
		n, ok, err := r.fetch(ref)
		if err != nil {
			return err
		}
		if !ok {
			continue
		}
		if n.Kind == KindDatabase {
			r.skip(i18n.T("子数据库「%s」未导入（可在侧栏中单独导入数据库）"), n.Title)
			continue
		}
		r.pages = append(r.pages, &page{node: n, baseDir: dir})
	}
	return nil
}

// Import imports req.ID into the repository at root (an absolute path: the
// draft worktree or the editable main checkout the UI chose).
func Import(ctx context.Context, src Source, root string, req ImportRequest, opts Options) (ImportResult, error) {
	opts = opts.normalized()
	rootAbs, err := resolveRoot(root)
	if err != nil {
		return ImportResult{}, err
	}
	target, err := CleanTargetDir(req.TargetDir)
	if err != nil {
		return ImportResult{}, err
	}
	if err := checkDir(rootAbs, target); err != nil {
		return ImportResult{}, err
	}
	if strings.TrimSpace(req.ID) == "" {
		return ImportResult{}, errors.New(i18n.T("请选择要导入的 Notion 页面"))
	}

	rootNode, err := src.Fetch(ctx, req.ID)
	if errors.Is(err, ErrInaccessible) {
		return ImportResult{}, errors.New(i18n.T("无法访问这个 Notion 页面：它可能已被删除，或未共享给当前连接"))
	}
	if err != nil {
		return ImportResult{}, err
	}
	res := &ImportResult{Title: displayTitle(rootNode.Title), Kind: rootNode.Kind, Files: []string{}, Assets: []string{}, Skipped: []string{}, Warnings: []string{}}
	if res.Kind != KindDatabase {
		res.Kind = KindPage
	}
	r := &run{ctx: ctx, src: src, opts: opts, res: res, seen: map[string]bool{rootNode.ID: true}}
	names := &namer{root: rootAbs, overwrite: req.Conflict == ConflictOverwrite, taken: map[string]bool{}}

	if rootNode.Kind == KindDatabase {
		dir := names.folder(target, SanitizeName(rootNode.Title))
		if err := r.collectEntries(rootNode, dir); err != nil {
			return ImportResult{}, err
		}
		if rootNode.Truncated {
			res.Truncated = true
			res.Warnings = append(res.Warnings, i18n.T("Notion 只返回了这个数据库的部分条目"))
		}
		if len(r.pages) == 0 {
			return ImportResult{}, errors.New(i18n.T("这个数据库里没有可以导入的页面"))
		}
	} else {
		rp := &page{node: rootNode, baseDir: target}
		r.pages = append(r.pages, rp)
		if req.IncludeChildren {
			if err := r.collectSubtree(rp); err != nil {
				return ImportResult{}, err
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return ImportResult{}, err
	}

	// Names, parents first (the slice is in breadth-first order).
	for _, p := range r.pages {
		p.dir = p.baseDir
		if p.parent != nil {
			p.dir = p.parent.childDir()
		}
		var renamed bool
		p.stem, p.replace, renamed = names.file(p.dir, SanitizeName(p.node.Title), len(p.children) > 0)
		if renamed {
			res.Renamed++
		}
		if p.node.Truncated {
			res.Warnings = append(res.Warnings, fmt.Sprintf(i18n.T("「%s」在 Notion 中只返回了部分内容"), displayTitle(p.node.Title)))
		}
		p.body = p.node.Markdown
	}

	assets := map[string][]byte{}
	if req.DownloadImages {
		localizeImages(ctx, r, target, assets)
	}

	imported := opts.Now().UTC().Format(time.RFC3339)
	for _, p := range r.pages {
		body := strings.TrimLeft(p.body, "\n")
		if !strings.HasSuffix(body, "\n") {
			body += "\n"
		}
		if req.Frontmatter {
			body = frontmatter(p.node, imported) + body
		}
		p.body = body
	}
	if err := write(rootAbs, r.pages, assets, res); err != nil {
		return ImportResult{}, err
	}
	res.Pages = len(r.pages)
	res.MainPath = r.pages[0].rel()
	return *res, nil
}

// frontmatter records where the file came from. Only the page id, its public
// Notion link (no query: nothing that could carry a credential) and the
// import time are written.
func frontmatter(n Node, importedAt string) string {
	q := func(s string) string {
		b, _ := json.Marshal(s)
		return string(b)
	}
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("title: " + q(displayTitle(n.Title)) + "\n")
	b.WriteString("source: notion\n")
	b.WriteString("notion_id: " + q(n.ID) + "\n")
	if u := publicURL(n.URL); u != "" {
		b.WriteString("notion_url: " + q(u) + "\n")
	}
	b.WriteString("imported_at: " + q(importedAt) + "\n")
	b.WriteString("---\n\n")
	return b.String()
}

func publicURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return ""
	}
	u.User, u.RawQuery, u.Fragment, u.ForceQuery = nil, "", "", false
	return u.String()
}

// localizeImages downloads the pages' images (concurrently, capped) into
// <target>/assets/ and rewrites their links. Failures keep the original link.
func localizeImages(ctx context.Context, r *run, target string, assets map[string][]byte) {
	var urls []string
	seen := map[string]bool{}
	for _, p := range r.pages {
		for _, u := range ImageURLs(p.body) {
			if !seen[u] {
				seen[u] = true
				urls = append(urls, u)
			}
		}
	}
	if len(urls) == 0 {
		return
	}
	if len(urls) > r.opts.MaxImages {
		r.res.Warnings = append(r.res.Warnings, fmt.Sprintf(i18n.T("图片超过 %d 张，其余 %d 张保留了 Notion 原始链接"), r.opts.MaxImages, len(urls)-r.opts.MaxImages))
		urls = urls[:r.opts.MaxImages]
	}

	type outcome struct {
		data []byte
		ext  string
		err  error
	}
	results := make([]outcome, len(urls))
	var wg sync.WaitGroup
	sem := make(chan struct{}, imageWorkers)
	for i, u := range urls {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			if ctx.Err() != nil {
				results[i].err = ctx.Err()
				return
			}
			data, ext, err := r.opts.Images.Fetch(ctx, u)
			results[i] = outcome{data, ext, err}
		}()
	}
	wg.Wait()

	assetDir := joinRel(target, "assets")
	local := map[string]string{} // url → asset rel path
	var firstErr error
	for i, u := range urls {
		o := results[i]
		if o.err != nil {
			r.res.ImagesFailed++
			if firstErr == nil {
				firstErr = o.err
			}
			continue
		}
		sum := sha256.Sum256(o.data)
		rel := joinRel(assetDir, hex.EncodeToString(sum[:])[:16]+o.ext)
		if _, dup := assets[rel]; !dup {
			assets[rel] = o.data
		}
		local[u] = rel
		r.res.ImagesLocalized++
	}
	if r.res.ImagesFailed > 0 {
		r.res.Warnings = append(r.res.Warnings, fmt.Sprintf(i18n.T("%d 张图片下载失败，已保留原始链接（%v）"), r.res.ImagesFailed, firstErr))
	}
	if len(local) == 0 {
		return
	}
	for _, p := range r.pages {
		rewritten := map[string]string{}
		for u, rel := range local {
			rewritten[u] = relLink(p.dir, rel)
		}
		p.body = RewriteImages(p.body, rewritten)
	}
}

// write stores assets, then pages. Directories are checked for symlinks
// before each write; each file is written to a temporary file and moved
// into place (without replacing anything unless overwriting was chosen).
// When a write fails, the files this import created are removed again.
func write(root string, pages []*page, assets map[string][]byte, res *ImportResult) (err error) {
	var created []string
	defer func() {
		if err != nil {
			for _, p := range created {
				_ = os.Remove(p)
			}
		}
	}()
	assetPaths := make([]string, 0, len(assets))
	for rel := range assets {
		assetPaths = append(assetPaths, rel)
	}
	slices.Sort(assetPaths)
	for _, rel := range assetPaths {
		full := abs(root, rel)
		if fi, statErr := os.Lstat(full); statErr == nil {
			if fi.Mode().IsRegular() && fi.Size() == int64(len(assets[rel])) {
				// The same image (the name is its content hash) is already there.
				res.Assets = append(res.Assets, rel)
				continue
			}
			return fmt.Errorf(i18n.T("无法写入图片「%s」：已存在同名文件"), rel)
		}
		made, werr := writeFile(root, rel, assets[rel], false)
		if werr != nil {
			return werr
		}
		if made {
			created = append(created, full)
		}
		res.Assets = append(res.Assets, rel)
	}
	for _, p := range pages {
		rel := p.rel()
		made, werr := writeFile(root, rel, []byte(p.body), p.replace)
		if werr != nil {
			return werr
		}
		if made {
			created = append(created, abs(root, rel))
		} else {
			res.Overwritten++
		}
		res.Files = append(res.Files, rel)
	}
	return nil
}

// writeFile writes rel atomically. created is false when an existing file
// was replaced (only when replace is set).
func writeFile(root, rel string, data []byte, replace bool) (created bool, err error) {
	dirRel := ""
	if i := strings.LastIndex(rel, "/"); i >= 0 {
		dirRel = rel[:i]
	}
	if err := checkDir(root, dirRel); err != nil {
		return false, err
	}
	dir := abs(root, dirRel)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false, err
	}
	// MkdirAll follows symlinks: check again now that every component exists.
	if err := checkDir(root, dirRel); err != nil {
		return false, err
	}
	full := abs(root, rel)
	if fi, err := os.Lstat(full); err == nil {
		if !replace || !fi.Mode().IsRegular() {
			return false, fmt.Errorf(i18n.T("「%s」已存在"), rel)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}

	tmp, err := os.CreateTemp(dir, ".iris-import-*.tmp")
	if err != nil {
		return false, err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return false, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return false, err
	}
	if err := tmp.Close(); err != nil {
		return false, err
	}
	if err := os.Chmod(tmpName, 0o644); err != nil {
		return false, err
	}
	if replace {
		if err := os.Rename(tmpName, full); err != nil {
			return false, err
		}
		return false, nil
	}
	// A hard link never replaces a file that appeared meanwhile.
	if err := os.Link(tmpName, full); err != nil {
		if errors.Is(err, os.ErrExist) {
			return false, fmt.Errorf(i18n.T("「%s」已存在"), rel)
		}
		if _, statErr := os.Lstat(full); statErr == nil {
			return false, fmt.Errorf(i18n.T("「%s」已存在"), rel)
		}
		if err := os.Rename(tmpName, full); err != nil {
			return false, err
		}
	}
	return true, nil
}
