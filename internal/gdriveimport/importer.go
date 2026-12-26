// Package gdriveimport turns Google Drive files and folders into local files
// inside a repository: Google Docs as Markdown (extracting inline base64 and
// optionally localizing external images into assets/), Google Sheets as CSV,
// Google Slides as PDF, and uploaded files verbatim. It validates paths,
// refuses symlinks/path traversal, reads everything before writing, resolves
// conflicts via rename or overwrite, and writes every file atomically.
package gdriveimport

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"

	"iris/internal/datasource/gdrive"
	"iris/internal/i18n"
	"iris/internal/notionimport"
	"iris/internal/securefs"
)

const (
	ConflictRename    = "rename"
	ConflictOverwrite = "overwrite"

	DefaultMaxDepth  = 5
	DefaultMaxFiles  = 50
	DefaultMaxImages = 100
	DefaultMaxBytes  = 100 << 20 // 100 MB total per import
)

var ErrInaccessible = errors.New("gdriveimport: file is not accessible")

// Ref is a child of a Google Drive folder.
type Ref struct {
	ID    string
	Kind  string
	Title string
}

// Node is one Google Drive file or folder read fresh for import.
type Node struct {
	ID         string
	Title      string
	Kind       string
	MimeType   string
	URL        string
	Extension  string
	IsMarkdown bool
	Markdown   string
	RawBytes   []byte
	Children   []Ref
	Truncated  bool
}

// Source fetches nodes from Google Drive.
type Source interface {
	Fetch(ctx context.Context, id string) (Node, error)
}

// GDriveImportRequest configures a Google Drive import into a repository.
type GDriveImportRequest struct {
	ID              string `json:"id"`
	TargetDir       string `json:"targetDir"`
	IncludeChildren bool   `json:"includeChildren"`
	Frontmatter     bool   `json:"frontmatter"`
	DownloadImages  bool   `json:"downloadImages"`
	Conflict        string `json:"conflict"`
}

// GDriveImportResult reports what was written into the repository.
type GDriveImportResult struct {
	Title           string   `json:"title"`
	Kind            string   `json:"kind"`
	MainPath        string   `json:"mainPath"`
	Files           []string `json:"files"`
	Assets          []string `json:"assets"`
	Items           int      `json:"items"`
	ImagesLocalized int      `json:"imagesLocalized"`
	ImagesFailed    int      `json:"imagesFailed"`
	Renamed         int      `json:"renamed"`
	Overwritten     int      `json:"overwritten"`
	Skipped         []string `json:"skipped"`
	Warnings        []string `json:"warnings"`
	Truncated       bool     `json:"truncated"`
}

// Options tunes an import. Zero values pick defaults.
type Options struct {
	MaxDepth  int
	MaxFiles  int
	MaxImages int
	MaxBytes  int64
	Images    notionimport.Images
	Now       func() time.Time
}

func (o Options) normalized() Options {
	if o.MaxDepth <= 0 {
		o.MaxDepth = DefaultMaxDepth
	}
	if o.MaxFiles <= 0 {
		o.MaxFiles = DefaultMaxFiles
	}
	if o.MaxImages <= 0 {
		o.MaxImages = DefaultMaxImages
	}
	if o.MaxBytes <= 0 {
		o.MaxBytes = DefaultMaxBytes
	}
	if o.Images == nil {
		o.Images = notionimport.NewImageFetcher()
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return o
}

type plannedFile struct {
	node    Node
	dir     string
	stem    string
	ext     string
	replace bool
	data    []byte
}

func (f *plannedFile) rel() string {
	return joinRel(f.dir, f.stem+f.ext)
}

type plannedAsset struct {
	rel  string
	data []byte
}

// Import fetches Google Drive content into rootDir atomically.
func Import(ctx context.Context, src Source, rootDir string, req GDriveImportRequest, opts Options) (GDriveImportResult, error) {
	if src == nil {
		return GDriveImportResult{}, errors.New(i18n.T("Google Drive 未连接"))
	}
	opts = opts.normalized()
	absRoot, err := verifyRootDir(rootDir)
	if err != nil {
		return GDriveImportResult{}, err
	}
	targetDir, err := normalizeTargetDir(req.TargetDir)
	if err != nil {
		return GDriveImportResult{}, err
	}
	conflict := req.Conflict
	if conflict == "" {
		conflict = ConflictRename
	}
	if conflict != ConflictRename && conflict != ConflictOverwrite {
		return GDriveImportResult{}, errors.New(i18n.T("无效的文件冲突处理方式"))
	}

	rootNode, err := src.Fetch(ctx, req.ID)
	if err != nil {
		return GDriveImportResult{}, err
	}

	res := GDriveImportResult{
		Title:    displayTitle(rootNode.Title),
		Kind:     rootNode.Kind,
		Files:    []string{},
		Assets:   []string{},
		Skipped:  []string{},
		Warnings: []string{},
	}

	var files []*plannedFile
	var totalBytes int64
	seen := map[string]bool{}
	depthWarned := false
	countWarned := false
	sizeWarned := false

	var collect func(n Node, dir string, depth int) error
	collect = func(n Node, dir string, depth int) error {
		if n.ID != "" {
			if seen[n.ID] {
				return nil
			}
			seen[n.ID] = true
		}
		if n.Truncated {
			res.Truncated = true
		}
		if n.Kind == gdrive.KindFolder {
			if depth >= opts.MaxDepth {
				if !depthWarned {
					depthWarned = true
					res.Truncated = true
					res.Warnings = append(res.Warnings, fmt.Sprintf(i18n.T("文件夹层级超过 %d 层，更深层的文件未导入"), opts.MaxDepth))
				}
				return nil
			}
			subDir := joinRel(dir, sanitizeFilename(n.Title))
			for _, ref := range n.Children {
				if len(files) >= opts.MaxFiles {
					if !countWarned {
						countWarned = true
						res.Truncated = true
						res.Warnings = append(res.Warnings, fmt.Sprintf(i18n.T("已达到单次最多导入 %d 个文件的上限"), opts.MaxFiles))
					}
					break
				}
				child, ferr := src.Fetch(ctx, ref.ID)
				if errors.Is(ferr, ErrInaccessible) {
					res.Skipped = append(res.Skipped, fmt.Sprintf(i18n.T("「%s」无法访问，已跳过"), displayTitle(ref.Title)))
					continue
				}
				if ferr != nil {
					return ferr
				}
				if child.Title == "" {
					child.Title = ref.Title
				}
				if child.Kind == gdrive.KindFolder && !req.IncludeChildren {
					res.Skipped = append(res.Skipped, fmt.Sprintf(i18n.T("已跳过子文件夹「%s」"), displayTitle(child.Title)))
					continue
				}
				if err := collect(child, subDir, depth+1); err != nil {
					return err
				}
			}
			return nil
		}

		if len(files) >= opts.MaxFiles {
			if !countWarned {
				countWarned = true
				res.Truncated = true
				res.Warnings = append(res.Warnings, fmt.Sprintf(i18n.T("已达到单次最多导入 %d 个文件的上限"), opts.MaxFiles))
			}
			return nil
		}

		var size int64
		if n.IsMarkdown {
			size = int64(len(n.Markdown))
		} else {
			size = int64(len(n.RawBytes))
		}
		if totalBytes+size > opts.MaxBytes {
			if !sizeWarned {
				sizeWarned = true
				res.Truncated = true
				res.Warnings = append(res.Warnings, i18n.T("已达到单次导入总大小上限（100 MB），其余文件已跳过"))
			}
			return nil
		}
		totalBytes += size

		ext := gdrive.SafeBlobExt(n.Extension)
		if n.IsMarkdown {
			ext = ".md"
		}
		stem := sanitizeStem(n.Title, ext)
		files = append(files, &plannedFile{
			node: n,
			dir:  dir,
			stem: stem,
			ext:  ext,
		})
		return nil
	}

	if rootNode.Kind == gdrive.KindFolder {
		// Folders always import at least their immediate files; IncludeChildren recurses into subfolders.
		if err := collect(rootNode, targetDir, 0); err != nil {
			return GDriveImportResult{}, err
		}
	} else {
		if err := collect(rootNode, targetDir, 0); err != nil {
			return GDriveImportResult{}, err
		}
	}

	if len(files) == 0 {
		return GDriveImportResult{}, errors.New(i18n.T("没有可导入的文件"))
	}

	// Plan conflict-free filenames up front (case-insensitive to protect macOS APFS).
	claimed := map[string]bool{}
	for _, f := range files {
		baseStem := f.stem
		for i := 1; ; i++ {
			candidate := baseStem
			if i > 1 {
				candidate = fmt.Sprintf("%s (%d)", baseStem, i)
			}
			rel := joinRel(f.dir, candidate+f.ext)
			low := strings.ToLower(rel)
			if claimed[low] {
				continue
			}
			exists, err := fileExistsSafe(absRoot, rel)
			if err != nil {
				return GDriveImportResult{}, err
			}
			if exists {
				if conflict == ConflictOverwrite {
					f.stem = candidate
					f.replace = true
					claimed[low] = true
					res.Overwritten++
					break
				}
				continue
			}
			f.stem = candidate
			if i > 1 {
				res.Renamed++
			}
			claimed[low] = true
			break
		}
	}

	// Process Markdown content: extract base64 images & optionally localize remote images, add frontmatter.
	var assets []plannedAsset
	assetsByHash := map[string]string{} // sha256 -> rel path inside repo
	assetsDir := joinRel(targetDir, "assets")
	importedAt := opts.Now().UTC().Format(time.RFC3339)

	for _, f := range files {
		if !f.node.IsMarkdown {
			f.data = f.node.RawBytes
			continue
		}
		body := f.node.Markdown
		if req.DownloadImages {
			// 1. Extract inline/reference base64 images emitted by Google Docs export.
			body = gdrive.CleanDocsMarkdown("", body, func(imgExt string, data []byte) (string, error) {
				if len(assets) >= opts.MaxImages {
					res.ImagesFailed++
					return "", errors.New("image limit reached")
				}
				rel, err := stageAsset(assetsDir, imgExt, data, assetsByHash, &assets)
				if err != nil {
					res.ImagesFailed++
					return "", err
				}
				res.ImagesLocalized++
				return relLink(f.dir, rel), nil
			})
			// 2. Localize remote https image URLs via public-IP-checked fetcher.
			body = localizeRemoteImages(ctx, body, f.dir, assetsDir, opts, assetsByHash, &assets, &res)
		}
		if req.Frontmatter {
			body = prependFrontmatter(f.node, importedAt, body)
		}
		f.data = []byte(body)
	}

	// Verify target directories contain no symlinks before writing anything.
	dirsToMake := map[string]bool{}
	for _, a := range assets {
		if d := filepath.Dir(filepath.FromSlash(a.rel)); d != "." {
			dirsToMake[d] = true
		}
	}
	for _, f := range files {
		if d := filepath.Dir(filepath.FromSlash(f.rel())); d != "." {
			dirsToMake[d] = true
		}
	}
	for d := range dirsToMake {
		if err := ensureDirInsideRoot(absRoot, d); err != nil {
			return GDriveImportResult{}, err
		}
	}

	// Write assets first, then files atomically.
	for _, a := range assets {
		full := filepath.Join(absRoot, filepath.FromSlash(a.rel))
		if err := writeFileAtomic(filepath.Dir(full), filepath.Base(full), a.data); err != nil {
			return GDriveImportResult{}, err
		}
		res.Assets = append(res.Assets, a.rel)
	}
	for _, f := range files {
		rel := f.rel()
		full := filepath.Join(absRoot, filepath.FromSlash(rel))
		if err := writeFileAtomic(filepath.Dir(full), filepath.Base(full), f.data); err != nil {
			return GDriveImportResult{}, err
		}
		res.Files = append(res.Files, rel)
	}
	res.Items = len(res.Files)
	if len(res.Files) > 0 {
		res.MainPath = res.Files[0]
	}
	return res, nil
}

func stageAsset(assetsDir, ext string, data []byte, byHash map[string]string, out *[]plannedAsset) (string, error) {
	safeExt := gdrive.SafeBlobExt(ext)
	if safeExt == "" {
		safeExt = ".png"
	}
	sum := sha256.Sum256(data)
	key := hex.EncodeToString(sum[:8]) + safeExt
	if existing, ok := byHash[key]; ok {
		return existing, nil
	}
	rel := joinRel(assetsDir, key)
	byHash[key] = rel
	*out = append(*out, plannedAsset{rel: rel, data: data})
	return rel, nil
}

var mdRemoteImgRe = regexp.MustCompile(`(!\[[^\]]*\]\()(https://[^)\s]+)(\))`)

func localizeRemoteImages(ctx context.Context, md, fileDir, assetsDir string, opts Options, byHash map[string]string, assets *[]plannedAsset, res *GDriveImportResult) string {
	return mdRemoteImgRe.ReplaceAllStringFunc(md, func(match string) string {
		m := mdRemoteImgRe.FindStringSubmatch(match)
		if len(m) != 4 {
			return match
		}
		if len(*assets) >= opts.MaxImages {
			res.ImagesFailed++
			return match
		}
		data, ext, err := opts.Images.Fetch(ctx, m[2])
		if err != nil || len(data) == 0 {
			res.ImagesFailed++
			return match
		}
		rel, err := stageAsset(assetsDir, ext, data, byHash, assets)
		if err != nil {
			res.ImagesFailed++
			return match
		}
		res.ImagesLocalized++
		return m[1] + relLink(fileDir, rel) + m[3]
	})
}

func relLink(fromDir, targetRel string) string {
	from := fromDir
	if from == "" {
		from = "."
	}
	r, err := filepath.Rel(filepath.FromSlash(from), filepath.FromSlash(targetRel))
	if err != nil {
		return targetRel
	}
	return filepath.ToSlash(r)
}

func prependFrontmatter(n Node, importedAt, body string) string {
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("source: gdrive\n")
	if n.ID != "" {
		b.WriteString("gdrive_id: ")
		b.WriteString(yamlQuote(n.ID))
		b.WriteByte('\n')
	}
	if u := gdrive.CleanURL(n.URL, n.ID, n.Kind); u != "" {
		b.WriteString("gdrive_url: ")
		b.WriteString(yamlQuote(u))
		b.WriteByte('\n')
	}
	b.WriteString("imported_at: ")
	b.WriteString(yamlQuote(importedAt))
	b.WriteByte('\n')
	b.WriteString("---\n\n")
	b.WriteString(body)
	return b.String()
}

func yamlQuote(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", "")
	return `"` + s + `"`
}

func displayTitle(t string) string {
	if t = strings.TrimSpace(t); t != "" {
		return t
	}
	return i18n.T("无标题")
}

func sanitizeFilename(raw string) string {
	s := strings.TrimSpace(raw)
	var b strings.Builder
	for _, r := range s {
		switch {
		case r < 0x20 || r == 0x7f:
			continue
		case r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			b.WriteByte('-')
		case unicode.IsSpace(r):
			b.WriteByte(' ')
		default:
			b.WriteRune(r)
		}
	}
	out := strings.TrimSpace(strings.Trim(b.String(), "."))
	if out == "" || out == "." || out == ".." || strings.EqualFold(out, ".git") {
		return "untitled"
	}
	if runes := []rune(out); len(runes) > 120 {
		out = strings.TrimSpace(string(runes[:120]))
	}
	return out
}

func sanitizeStem(title, ext string) string {
	s := strings.TrimSpace(title)
	if ext != "" && strings.HasSuffix(strings.ToLower(s), strings.ToLower(ext)) {
		s = s[:len(s)-len(ext)]
	}
	return sanitizeFilename(s)
}

func joinRel(parts ...string) string {
	var clean []string
	for _, p := range parts {
		p = strings.Trim(p, "/")
		if p != "" && p != "." {
			clean = append(clean, p)
		}
	}
	return strings.Join(clean, "/")
}

func normalizeTargetDir(raw string) (string, error) {
	s := strings.TrimSpace(strings.ReplaceAll(raw, `\`, "/"))
	if strings.HasPrefix(s, "/") || strings.HasPrefix(s, "~") || (len(s) >= 2 && s[1] == ':') {
		return "", errors.New(i18n.T("请填写仓库内的相对路径"))
	}
	var parts []string
	for _, seg := range strings.Split(s, "/") {
		seg = strings.TrimSpace(seg)
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			return "", errors.New(i18n.T("路径中不能包含 .."))
		}
		if strings.EqualFold(seg, ".git") {
			return "", errors.New(i18n.T("不能导入到 .git 目录"))
		}
		for _, r := range seg {
			if r < 0x20 || r == 0x7f {
				return "", errors.New(i18n.T("目标目录包含无效字符"))
			}
		}
		parts = append(parts, seg)
	}
	return strings.Join(parts, "/"), nil
}

func verifyRootDir(rootDir string) (string, error) {
	if strings.TrimSpace(rootDir) == "" {
		return "", errors.New(i18n.T("缺少目标仓库路径"))
	}
	abs, err := filepath.Abs(rootDir)
	if err != nil {
		return "", err
	}
	realRoot, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(realRoot)
	if err != nil || !info.IsDir() {
		return "", errors.New(i18n.T("目标仓库目录不存在"))
	}
	return realRoot, nil
}

func fileExistsSafe(absRoot, rel string) (bool, error) {
	full := filepath.Join(absRoot, filepath.FromSlash(rel))
	if err := securefs.RejectSymlinkComponents(filepath.Dir(full)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	info, err := os.Lstat(full)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return false, securefs.ErrInsecurePath
	}
	return true, nil
}

func ensureDirInsideRoot(absRoot, relDir string) error {
	cur := absRoot
	for _, seg := range strings.Split(filepath.ToSlash(relDir), "/") {
		if seg == "" || seg == "." {
			continue
		}
		cur = filepath.Join(cur, seg)
		info, err := os.Lstat(cur)
		if errors.Is(err, os.ErrNotExist) {
			if err := os.Mkdir(cur, 0o755); err != nil {
				return err
			}
			continue
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return securefs.ErrInsecurePath
		}
	}
	return nil
}

func writeFileAtomic(dir, name string, data []byte) error {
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
