package notionimport

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode"

	"iris/internal/i18n"
)

// maxNameRunes bounds a file or folder name made from a page title.
const maxNameRunes = 80

// windowsReserved are device names no file may be called on Windows; a
// repository checked out there would break on them.
var windowsReserved = map[string]bool{
	"CON": true, "PRN": true, "AUX": true, "NUL": true,
	"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true, "COM6": true, "COM7": true, "COM8": true, "COM9": true,
	"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true, "LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
}

// SanitizeName turns a page title into a file or folder name that is valid on
// every platform and can never leave its directory: path separators and
// characters Windows rejects become "-", control characters become spaces,
// runs of whitespace collapse, leading and trailing dots and spaces are
// dropped (no hidden files, no "." or ".."), and the name is capped at 80
// runes. Readable titles (Chinese, English, emoji) are kept as they are.
func SanitizeName(title string) string {
	s := strings.Map(func(r rune) rune {
		switch r {
		case '/', '\\', ':', '*', '?', '"', '<', '>', '|':
			return '-'
		}
		if r < 0x20 || r == 0x7f || unicode.Is(unicode.Cf, r) || r == unicode.ReplacementChar {
			return ' '
		}
		return r
	}, title)
	s = strings.Join(strings.Fields(s), " ")
	s = strings.Trim(s, " .")
	if r := []rune(s); len(r) > maxNameRunes {
		s = strings.Trim(string(r[:maxNameRunes]), " .")
	}
	if s == "" {
		return i18n.T("无标题")
	}
	if windowsReserved[strings.ToUpper(strings.SplitN(s, ".", 2)[0])] {
		s = "_" + s
	}
	return s
}

// CleanTargetDir normalizes the target directory typed by the user: a path
// relative to the repository root ("" for the root itself), with forward
// slashes. Absolute paths, ".." and the Git directory are refused.
func CleanTargetDir(raw string) (string, error) {
	s := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if strings.HasPrefix(s, "/") || strings.HasPrefix(s, "~") || (len(s) >= 2 && s[1] == ':') {
		return "", errors.New(i18n.T("请填写仓库内的相对路径"))
	}
	var parts []string
	for _, seg := range strings.Split(s, "/") {
		seg = strings.TrimSpace(seg)
		switch {
		case seg == "" || seg == ".":
			continue
		case seg == "..":
			return "", errors.New(i18n.T("目标目录不能包含 .."))
		case strings.EqualFold(seg, ".git"):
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

// resolveRoot checks the repository (or draft worktree) root: an existing
// directory, given as an absolute path.
func resolveRoot(root string) (string, error) {
	if strings.TrimSpace(root) == "" || !filepath.IsAbs(root) {
		return "", errors.New(i18n.T("请先打开一个本地知识库"))
	}
	abs := filepath.Clean(root)
	fi, err := os.Stat(abs)
	if err != nil || !fi.IsDir() {
		return "", errors.New(i18n.T("请先打开一个本地知识库"))
	}
	return abs, nil
}

// abs maps a slash path relative to root onto the filesystem.
func abs(root, rel string) string {
	if rel == "" {
		return root
	}
	return filepath.Join(root, filepath.FromSlash(rel))
}

// checkDir verifies that every existing component of rel (a directory below
// root) is a real directory: never a symlink that could lead outside the
// repository, never a file. Components that do not exist yet are fine.
func checkDir(root, rel string) error {
	cur := root
	if rel == "" {
		return nil
	}
	for _, seg := range strings.Split(rel, "/") {
		cur = filepath.Join(cur, seg)
		fi, err := os.Lstat(cur)
		switch {
		case errors.Is(err, os.ErrNotExist):
			return nil
		case err != nil:
			return err
		case fi.Mode()&os.ModeSymlink != 0:
			return fmt.Errorf(i18n.T("「%s」是符号链接，不能导入到这里"), rel)
		case !fi.IsDir():
			return fmt.Errorf(i18n.T("「%s」不是文件夹"), rel)
		}
	}
	return nil
}

// joinRel joins slash path segments, ignoring empty ones.
func joinRel(parts ...string) string {
	var keep []string
	for _, p := range parts {
		if p != "" {
			keep = append(keep, p)
		}
	}
	return path.Join(keep...)
}

// relLink is the Markdown link from a file in fromDir to target (both slash
// paths relative to the root).
func relLink(fromDir, target string) string {
	r, err := filepath.Rel(filepath.FromSlash("/"+fromDir), filepath.FromSlash("/"+target))
	if err != nil {
		return target
	}
	return filepath.ToSlash(r)
}

// namer hands out names inside one import: unique among each other
// (case-insensitively, as on macOS) and, unless overwriting, unused on disk.
type namer struct {
	root      string
	overwrite bool
	taken     map[string]bool // lower-cased rel paths already planned
}

func (n *namer) claim(rel string) { n.taken[strings.ToLower(rel)] = true }

func (n *namer) planned(rel string) bool { return n.taken[strings.ToLower(rel)] }

func candidate(base string, i int) string {
	if i == 1 {
		return base
	}
	return fmt.Sprintf("%s (%d)", base, i)
}

// file picks the stem of dir/<stem>.md for a page. withFolder reserves the
// sibling folder dir/<stem>/ for its subpages too. overwrite reports that an
// existing file is replaced; renamed that a suffix was needed.
func (n *namer) file(dir, base string, withFolder bool) (stem string, overwrite, renamed bool) {
	for i := 1; ; i++ {
		stem = candidate(base, i)
		rel := joinRel(dir, stem+".md")
		if n.planned(rel) || (withFolder && n.planned(joinRel(dir, stem)+"/")) {
			continue
		}
		replace := false
		if fi, err := os.Lstat(abs(n.root, rel)); err == nil {
			if !n.overwrite || !fi.Mode().IsRegular() {
				continue
			}
			replace = true
		} else if !errors.Is(err, os.ErrNotExist) {
			continue
		}
		if withFolder {
			if fi, err := os.Lstat(abs(n.root, joinRel(dir, stem))); err == nil && (!fi.IsDir() || fi.Mode()&os.ModeSymlink != 0) {
				continue
			}
			n.claim(joinRel(dir, stem) + "/")
		}
		n.claim(rel)
		return stem, replace, i > 1
	}
}

// folder picks a folder dir/<name>/ for a database's entries. An existing
// real folder is reused (entries are named one by one inside it).
func (n *namer) folder(dir, base string) string {
	for i := 1; ; i++ {
		name := candidate(base, i)
		rel := joinRel(dir, name)
		if n.planned(rel+"/") || n.planned(rel+".md") {
			continue
		}
		if fi, err := os.Lstat(abs(n.root, rel)); err == nil && (!fi.IsDir() || fi.Mode()&os.ModeSymlink != 0) {
			continue
		}
		n.claim(rel + "/")
		return rel
	}
}
