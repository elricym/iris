package workspace

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"iris/internal/gitcli"
	"iris/internal/i18n"
)

// ExternalOpenTarget describes where a file opened from macOS (Finder / Dock / CLI) should open in Iris.
type ExternalOpenTarget struct {
	Kind     string `json:"kind"`               // "active" | "main" | "repo" | "preview"
	Path     string `json:"path"`               // canonical absolute path of the opened item
	RepoPath string `json:"repoPath,omitempty"` // target knowledge base root for "active", "main", "repo"
	RelPath  string `json:"relPath,omitempty"`  // forward-slash path relative to activeRoot or RepoPath
	Dir      string `json:"dir"`                // parent directory of Path
	Name     string `json:"name"`               // basename of Path
	IsDir    bool   `json:"isDir"`              // true when Path itself is a directory
}

// ResolveExternalOpenTarget implements smart routing for externally opened files:
//  1. Directories open directly as a knowledge base ("repo", IsDir: true).
//  2. Files inside the active draft/workspace open in place ("active").
//  3. Files inside the current main repo open in the main view ("main").
//  4. Files inside a recently opened knowledge base open that knowledge base ("repo").
//  5. Files inside any Git repository (excluding $HOME dotfiles repos) open that repo ("repo").
//  6. Everything else opens in the standalone read-only preview ("preview").
func (m *Manager) ResolveExternalOpenTarget(ctx context.Context, filePath, currentRepoPath, activeRootDir string) (ExternalOpenTarget, error) {
	trimmed := strings.TrimSpace(filePath)
	if trimmed == "" {
		return ExternalOpenTarget{}, errors.New(i18n.T("文件路径为空"))
	}
	absPath, err := filepath.Abs(trimmed)
	if err != nil {
		return ExternalOpenTarget{}, fmt.Errorf(i18n.T("无法解析文件路径: %w"), err)
	}
	canonical := canonicalPath(absPath)

	info, err := os.Stat(canonical)
	if err != nil {
		return ExternalOpenTarget{}, fmt.Errorf(i18n.T("找不到文件或无法访问: %w"), err)
	}

	parentDir := filepath.Dir(canonical)
	baseName := filepath.Base(canonical)

	if info.IsDir() {
		return ExternalOpenTarget{
			Kind:     "repo",
			Path:     canonical,
			RepoPath: canonical,
			Dir:      parentDir,
			Name:     baseName,
			IsDir:    true,
		}, nil
	}

	if activeRootDir != "" {
		if rel, ok := relPathInside(activeRootDir, canonical); ok && !hasTreeHiddenSegment(rel) {
			return ExternalOpenTarget{
				Kind:     "active",
				Path:     canonical,
				RepoPath: canonicalPath(currentRepoPath),
				RelPath:  rel,
				Dir:      parentDir,
				Name:     baseName,
			}, nil
		}
	}

	if currentRepoPath != "" {
		if rel, ok := relPathInside(currentRepoPath, canonical); ok && !hasTreeHiddenSegment(rel) {
			return ExternalOpenTarget{
				Kind:     "main",
				Path:     canonical,
				RepoPath: canonicalPath(currentRepoPath),
				RelPath:  rel,
				Dir:      parentDir,
				Name:     baseName,
			}, nil
		}
	}

	// Check recently opened knowledge bases (prefer the deepest/most specific match).
	bestRepo := ""
	bestRel := ""
	for _, recent := range m.GetRecentRepos() {
		if recent.Path == "" {
			continue
		}
		if _, err := os.Stat(recent.Path); err != nil {
			continue
		}
		if rel, ok := relPathInside(recent.Path, canonical); ok && !hasTreeHiddenSegment(rel) {
			candRoot := canonicalPath(recent.Path)
			if len(candRoot) > len(bestRepo) {
				bestRepo = candRoot
				bestRel = rel
			}
		}
	}
	if bestRepo != "" {
		return ExternalOpenTarget{
			Kind:     "repo",
			Path:     canonical,
			RepoPath: bestRepo,
			RelPath:  bestRel,
			Dir:      parentDir,
			Name:     baseName,
		}, nil
	}

	// Check if the file belongs to a Git repository (skip $HOME itself to avoid dotfiles traps).
	if gitRoot, err := gitcli.RepoRoot(ctx, parentDir); err == nil && gitRoot != "" {
		canonGit := canonicalPath(gitRoot)
		homeDir, _ := os.UserHomeDir()
		canonHome := ""
		if homeDir != "" {
			canonHome = canonicalPath(homeDir)
		}
		if canonHome == "" || !samePath(canonGit, canonHome) {
			if rel, ok := relPathInside(canonGit, canonical); ok && !hasTreeHiddenSegment(rel) {
				return ExternalOpenTarget{
					Kind:     "repo",
					Path:     canonical,
					RepoPath: canonGit,
					RelPath:  rel,
					Dir:      parentDir,
					Name:     baseName,
				}, nil
			}
		}
	}

	return ExternalOpenTarget{
		Kind: "preview",
		Path: canonical,
		Dir:  parentDir,
		Name: baseName,
	}, nil
}

func canonicalPath(p string) string {
	if p == "" {
		return ""
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		abs = filepath.Clean(p)
	}
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(abs)
}

func relPathInside(root, target string) (string, bool) {
	cRoot := canonicalPath(root)
	cTarget := canonicalPath(target)
	if cRoot == "" || cTarget == "" {
		return "", false
	}
	rel, err := filepath.Rel(cRoot, cTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

func hasTreeHiddenSegment(relSlash string) bool {
	for _, seg := range strings.Split(relSlash, "/") {
		if treeHiddenNames[seg] {
			return true
		}
	}
	return false
}

func samePath(a, b string) bool {
	return filepath.Clean(a) == filepath.Clean(b)
}
