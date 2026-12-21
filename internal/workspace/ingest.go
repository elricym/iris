package workspace

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"iris/internal/i18n"
)

// Inbox ingestion: material dropped or pasted anywhere in Iris (files, folders, links, text)
// is staged inside a fresh draft worktree under InboxStagingDir/<batch>/, an Agent decides where
// each item belongs and writes a move plan, and Iris applies the plan itself. Agents therefore
// never need shell access to move binary files, and nothing outside the draft is touched.

// InboxStagingDir is the hidden staging directory inside a draft worktree. The file tree
// always skips it, and the directory is removed once the plan has been applied.
const InboxStagingDir = ".iris-inbox"

// InboxFallbackDir is where staged items the Agent did not place end up, so nothing is lost.
const InboxFallbackDir = "inbox"

const (
	maxInboxFileBytes  = 200 << 20 // per dropped file
	maxInboxTotalBytes = 1 << 30   // per batch
	maxInboxEntries    = 2000      // files per batch, folders included
)

// IngestBlob is in-memory file content (e.g. a pasted screenshot) that has no path on disk.
type IngestBlob struct {
	Name   string `json:"name"`
	Base64 string `json:"base64"`
}

// IngestInput is everything the user handed to the inbox agent in one drop or paste.
type IngestInput struct {
	Paths []string     `json:"paths"`
	Blobs []IngestBlob `json:"blobs"`
	URLs  []string     `json:"urls"`
	Texts []string     `json:"texts"`
	Note  string       `json:"note"`
}

// InboxBatch describes staged material inside a draft worktree.
type InboxBatch struct {
	ID string `json:"id"`
	// Dir is the staging directory relative to the worktree root (slash-separated).
	Dir string `json:"dir"`
	// Items are staged files relative to the worktree root (slash-separated).
	Items []string `json:"items"`
	URLs  []string `json:"urls"`
	// Skipped lists inputs that could not be staged, with a short reason.
	Skipped []string `json:"skipped"`
}

// PlanPath is where the Agent must write its move plan, relative to the worktree root.
func (b InboxBatch) PlanPath() string { return b.Dir + "/plan.json" }

// InboxPlan is the JSON move plan written by the Agent.
type InboxPlan struct {
	Moves []InboxMove `json:"moves"`
	// Consumed lists staged files whose content the Agent fully merged into notes it wrote,
	// so their staged copies are deleted instead of being dumped into InboxFallbackDir.
	Consumed []string `json:"consumed"`
	Summary  string   `json:"summary"`
}

// InboxMove moves one staged file (From) to its final place in the project (To).
type InboxMove struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// InboxApplyResult reports what applying a plan did.
type InboxApplyResult struct {
	Placed    []InboxMove `json:"placed"`
	Consumed  []string    `json:"consumed"`
	Leftovers []string    `json:"leftovers"`
	Rejected  []string    `json:"rejected"`
	Summary   string      `json:"summary"`
	HadPlan   bool        `json:"hadPlan"`
}

// IsEmpty reports whether the input carries nothing to ingest.
func (in IngestInput) IsEmpty() bool {
	for _, t := range in.Texts {
		if strings.TrimSpace(t) != "" {
			return false
		}
	}
	return len(in.Paths) == 0 && len(in.Blobs) == 0 && len(normalizeURLs(in.URLs)) == 0
}

func normalizeURLs(raw []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, u := range raw {
		u = strings.TrimSpace(u)
		lower := strings.ToLower(u)
		if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
			continue
		}
		if seen[u] {
			continue
		}
		seen[u] = true
		out = append(out, u)
	}
	return out
}

// sanitizeFileName keeps a file name usable on every platform and inside a worktree.
func sanitizeFileName(name string) string {
	name = strings.TrimSpace(filepath.Base(strings.ReplaceAll(name, "\\", "/")))
	name = strings.Map(func(r rune) rune {
		switch r {
		case '/', '\\', ':', '*', '?', '"', '<', '>', '|', 0:
			return '-'
		}
		if r < 0x20 {
			return -1
		}
		return r
	}, name)
	name = strings.TrimLeft(name, ".")
	if name == "" {
		return "untitled"
	}
	return name
}

// uniquePath returns full, or full with " (2)", " (3)", ... before the extension if it exists.
func uniquePath(full string) string {
	if _, err := os.Lstat(full); os.IsNotExist(err) {
		return full
	}
	dir, base := filepath.Split(full)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for n := 2; n < 10000; n++ {
		cand := filepath.Join(dir, fmt.Sprintf("%s (%d)%s", stem, n, ext))
		if _, err := os.Lstat(cand); os.IsNotExist(err) {
			return cand
		}
	}
	return filepath.Join(dir, fmt.Sprintf("%s-%d%s", stem, time.Now().UnixNano(), ext))
}

type stager struct {
	worktree string
	filesDir string
	total    int64
	count    int
	items    []string
	skipped  []string
}

func (s *stager) rel(full string) string {
	r, _ := filepath.Rel(s.worktree, full)
	return filepath.ToSlash(r)
}

func (s *stager) reserve(size int64, label string) bool {
	if s.count >= maxInboxEntries {
		s.skipped = append(s.skipped, label+i18n.T("（超出单次导入文件数量上限）"))
		return false
	}
	if size > maxInboxFileBytes {
		s.skipped = append(s.skipped, label+i18n.T("（文件大小超过 200 MB）"))
		return false
	}
	if s.total+size > maxInboxTotalBytes {
		s.skipped = append(s.skipped, label+i18n.T("（本次导入总大小超过 1 GB）"))
		return false
	}
	s.total += size
	s.count++
	return true
}

func copyFile(src, dst string, mode fs.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode.Perm()|0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

func (s *stager) addPath(src string) {
	src = filepath.Clean(strings.TrimSpace(src))
	label := filepath.Base(src)
	info, err := os.Stat(src)
	if err != nil {
		s.skipped = append(s.skipped, label+i18n.T("（无法读取）"))
		return
	}
	if !info.IsDir() {
		if !info.Mode().IsRegular() || !s.reserve(info.Size(), label) {
			return
		}
		dst := uniquePath(filepath.Join(s.filesDir, sanitizeFileName(info.Name())))
		if err := copyFile(src, dst, info.Mode()); err != nil {
			s.skipped = append(s.skipped, fmt.Sprintf(i18n.T("%s（复制失败：%v）"), label, err))
			return
		}
		s.items = append(s.items, s.rel(dst))
		return
	}

	// Folders keep their inner structure under a unique top-level name.
	root := uniquePath(filepath.Join(s.filesDir, sanitizeFileName(info.Name())))
	_ = filepath.WalkDir(src, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		name := d.Name()
		if p != src && (strings.HasPrefix(name, ".") || ignoredDirs[name]) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() || !d.Type().IsRegular() {
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return nil
		}
		relInSrc, err := filepath.Rel(src, p)
		if err != nil {
			return nil
		}
		if !s.reserve(fi.Size(), filepath.Join(label, relInSrc)) {
			if s.count >= maxInboxEntries {
				return filepath.SkipAll
			}
			return nil
		}
		dst := filepath.Join(root, relInSrc)
		if err := copyFile(p, dst, fi.Mode()); err != nil {
			s.skipped = append(s.skipped, fmt.Sprintf(i18n.T("%s（复制失败：%v）"), filepath.Join(label, relInSrc), err))
			return nil
		}
		s.items = append(s.items, s.rel(dst))
		return nil
	})
}

func (s *stager) addBytes(name string, data []byte) {
	name = sanitizeFileName(name)
	if !s.reserve(int64(len(data)), name) {
		return
	}
	dst := uniquePath(filepath.Join(s.filesDir, name))
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		s.skipped = append(s.skipped, fmt.Sprintf(i18n.T("%s（写入失败：%v）"), name, err))
		return
	}
	if err := os.WriteFile(dst, data, 0o644); err != nil {
		s.skipped = append(s.skipped, fmt.Sprintf(i18n.T("%s（写入失败：%v）"), name, err))
		return
	}
	s.items = append(s.items, s.rel(dst))
}

// StageInbox copies everything in `in` into a new staging batch inside worktreePath.
// Pasted texts become pasted-N.md files; links are returned for the Agent to fetch.
func (m *Manager) StageInbox(worktreePath string, in IngestInput) (InboxBatch, error) {
	if strings.TrimSpace(worktreePath) == "" {
		return InboxBatch{}, errors.New(i18n.T("缺少草稿目录"))
	}
	if in.IsEmpty() {
		return InboxBatch{}, errors.New(i18n.T("请添加需要整理的资料"))
	}
	batchID := time.Now().Format("20060102-150405.000")
	batchID = strings.ReplaceAll(batchID, ".", "-")
	batchDir := filepath.Join(worktreePath, InboxStagingDir, batchID)
	s := &stager{worktree: worktreePath, filesDir: filepath.Join(batchDir, "files")}
	if err := os.MkdirAll(s.filesDir, 0o755); err != nil {
		return InboxBatch{}, err
	}

	for _, p := range in.Paths {
		if strings.TrimSpace(p) != "" {
			s.addPath(p)
		}
	}
	for _, b := range in.Blobs {
		data, err := base64.StdEncoding.DecodeString(b.Base64)
		if err != nil {
			s.skipped = append(s.skipped, sanitizeFileName(b.Name)+i18n.T("（数据无法解码）"))
			continue
		}
		s.addBytes(b.Name, data)
	}
	n := 0
	for _, t := range in.Texts {
		if strings.TrimSpace(t) == "" {
			continue
		}
		n++
		s.addBytes(fmt.Sprintf("pasted-%d.md", n), []byte(t))
	}

	urls := normalizeURLs(in.URLs)
	if len(s.items) == 0 && len(urls) == 0 {
		_ = os.RemoveAll(batchDir)
		cleanupEmptyStaging(worktreePath)
		msg := i18n.T("请添加需要整理的资料")
		if len(s.skipped) > 0 {
			msg += ": " + strings.Join(s.skipped, "; ")
		}
		return InboxBatch{}, errors.New(msg)
	}

	return InboxBatch{
		ID:      batchID,
		Dir:     InboxStagingDir + "/" + batchID,
		Items:   s.items,
		URLs:    urls,
		Skipped: s.skipped,
	}, nil
}

func cleanupEmptyStaging(worktreePath string) {
	staging := filepath.Join(worktreePath, InboxStagingDir)
	entries, err := os.ReadDir(staging)
	if err == nil && len(entries) == 0 {
		_ = os.Remove(staging)
	}
}

// cleanRel normalizes an Agent-supplied project path and rejects anything that escapes the
// worktree or lands in Git internals or the staging area.
func cleanRel(p string) (string, error) {
	p = strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	if p == "" || strings.HasPrefix(p, "/") {
		return "", errors.New(i18n.T("路径无效"))
	}
	c := path.Clean(p)
	if c == "." || c == ".." || strings.HasPrefix(c, "../") {
		return "", errors.New(i18n.T("路径无效"))
	}
	first := strings.SplitN(c, "/", 2)[0]
	if first == ".git" || first == InboxStagingDir {
		return "", errors.New(i18n.T("目标位于受保护目录"))
	}
	return c, nil
}

// ApplyInboxPlan reads the Agent's plan for batchID, moves each staged file into place, moves
// anything left into InboxFallbackDir, and removes the staging directory.
func (m *Manager) ApplyInboxPlan(worktreePath, batchID string) (InboxApplyResult, error) {
	var res InboxApplyResult
	if batchID == "" || strings.ContainsAny(batchID, `/\`) || strings.HasPrefix(batchID, ".") {
		return res, errors.New(i18n.T("导入批次无效"))
	}
	batchRel := InboxStagingDir + "/" + batchID
	batchDir := filepath.Join(worktreePath, InboxStagingDir, batchID)
	if _, err := os.Stat(batchDir); err != nil {
		return res, fmt.Errorf(i18n.T("未找到导入暂存区：%w"), err)
	}
	filesPrefix := batchRel + "/files/"

	if raw, err := os.ReadFile(filepath.Join(batchDir, "plan.json")); err == nil {
		var plan InboxPlan
		if err := json.Unmarshal(raw, &plan); err != nil {
			res.Rejected = append(res.Rejected, fmt.Sprintf(i18n.T("无法解析 plan.json：%v"), err))
		} else {
			res.HadPlan = true
			res.Summary = strings.TrimSpace(plan.Summary)
			for _, mv := range plan.Moves {
				placed, err := applyInboxMove(worktreePath, filesPrefix, mv)
				if err != nil {
					res.Rejected = append(res.Rejected, fmt.Sprintf("%s → %s: %v", mv.From, mv.To, err))
					continue
				}
				res.Placed = append(res.Placed, placed)
			}
			for _, c := range plan.Consumed {
				rel, err := stagedRel(filesPrefix, c)
				if err != nil {
					res.Rejected = append(res.Rejected, fmt.Sprintf("consumed %s: %v", c, err))
					continue
				}
				full := filepath.Join(worktreePath, filepath.FromSlash(rel))
				if fi, err := os.Lstat(full); err != nil || !fi.Mode().IsRegular() {
					continue
				}
				if err := os.Remove(full); err == nil {
					res.Consumed = append(res.Consumed, rel)
				}
			}
		}
	}

	// Whatever is still staged goes to the visible fallback folder.
	filesDir := filepath.Join(batchDir, "files")
	_ = filepath.WalkDir(filesDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		rel, rerr := filepath.Rel(filesDir, p)
		if rerr != nil {
			return nil
		}
		dst := uniquePath(filepath.Join(worktreePath, InboxFallbackDir, rel))
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return nil
		}
		if err := os.Rename(p, dst); err != nil {
			return nil
		}
		r, _ := filepath.Rel(worktreePath, dst)
		res.Leftovers = append(res.Leftovers, filepath.ToSlash(r))
		return nil
	})

	if err := os.RemoveAll(batchDir); err != nil {
		return res, err
	}
	cleanupEmptyStaging(worktreePath)
	return res, nil
}

func applyInboxMove(worktreePath, filesPrefix string, mv InboxMove) (InboxMove, error) {
	from, err := stagedRel(filesPrefix, mv.From)
	if err != nil {
		return InboxMove{}, err
	}
	to, err := cleanRel(mv.To)
	if err != nil {
		return InboxMove{}, err
	}
	src := filepath.Join(worktreePath, filepath.FromSlash(from))
	info, err := os.Lstat(src)
	if err != nil {
		return InboxMove{}, errors.New(i18n.T("源文件不存在，可能已移动"))
	}
	if !info.Mode().IsRegular() {
		return InboxMove{}, errors.New(i18n.T("仅支持移动普通文件"))
	}
	dst, err := safeJoin(worktreePath, to)
	if err != nil {
		return InboxMove{}, err
	}
	if fi, err := os.Stat(dst); err == nil && fi.IsDir() {
		dst = filepath.Join(dst, filepath.Base(src))
	}
	dst = uniquePath(dst)
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return InboxMove{}, err
	}
	if err := os.Rename(src, dst); err != nil {
		return InboxMove{}, err
	}
	r, _ := filepath.Rel(worktreePath, dst)
	return InboxMove{From: from, To: filepath.ToSlash(r)}, nil
}

// stagedRel resolves an Agent-supplied staged path to a path relative to the worktree root that
// must lie inside this batch's files/ directory.
func stagedRel(filesPrefix, p string) (string, error) {
	from, err := cleanRelAllowStaging(p)
	if err != nil {
		return "", err
	}
	// Tolerate paths given relative to the batch directory ("files/x.pdf").
	if strings.HasPrefix(from, "files/") {
		from = strings.TrimSuffix(filesPrefix, "files/") + from
	}
	if !strings.HasPrefix(from, filesPrefix) {
		return "", errors.New(i18n.T("源文件不在本次导入的暂存区内"))
	}
	return from, nil
}

func cleanRelAllowStaging(p string) (string, error) {
	p = strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	if p == "" || strings.HasPrefix(p, "/") {
		return "", errors.New(i18n.T("路径无效"))
	}
	c := path.Clean(p)
	if c == "." || c == ".." || strings.HasPrefix(c, "../") {
		return "", errors.New(i18n.T("路径无效"))
	}
	return c, nil
}
