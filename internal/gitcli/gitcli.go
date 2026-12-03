package gitcli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// ToolStatus describes availability of an external CLI binary.
type ToolStatus struct {
	Available bool   `json:"available"`
	Path      string `json:"path"`
	Version   string `json:"version"`
}

// EnvStatus reports local CLI environment readiness.
type EnvStatus struct {
	Git    ToolStatus `json:"git"`
	GH     ToolStatus `json:"gh"`
	GHAuth bool       `json:"ghAuth"`
	GHUser string     `json:"ghUser"`
	Agy    ToolStatus `json:"agy"`
	Claude ToolStatus `json:"claude"`
	Codex  ToolStatus `json:"codex"`
	Gemini ToolStatus `json:"gemini"`
}

// RawWorktree represents an entry from `git worktree list --porcelain`.
type RawWorktree struct {
	Path       string `json:"path"`
	Head       string `json:"head"`
	Branch     string `json:"branch"`
	IsBare     bool   `json:"isBare"`
	IsDetached bool   `json:"isDetached"`
	IsLocked   bool   `json:"isLocked"`
	IsPrunable bool   `json:"isPrunable"`
}

// ChangedFile represents a file modified inside a worktree.
type ChangedFile struct {
	Path      string `json:"path"`
	Status    string `json:"status"` // added, modified, deleted, renamed
	Committed bool   `json:"committed"`
}

// PRInfo describes a GitHub Pull Request.
type PRInfo struct {
	Number    int    `json:"number"`
	URL       string `json:"url"`
	Title     string `json:"title"`
	State     string `json:"state"` // OPEN, MERGED, CLOSED
	Mergeable string `json:"mergeable"`
}

// SyncResult describes the result of synchronizing the main repository view.
type SyncResult struct {
	Fetched   bool   `json:"fetched"`
	Updated   bool   `json:"updated"`
	MainDirty bool   `json:"mainDirty"`
	Message   string `json:"message"`
	SyncedAt  string `json:"syncedAt"`
}

// AugmentedEnv ensures common macOS/Homebrew/Bun/NVM/local tool paths are on PATH
// when launched as a bundled macOS .app where login shell PATH may be minimal.
func AugmentedEnv() []string {
	env := os.Environ()
	home, _ := os.UserHomeDir()
	extra := []string{
		"/opt/homebrew/bin",
		"/usr/local/bin",
		filepath.Join(home, ".bun", "bin"),
		filepath.Join(home, ".local", "bin"),
		filepath.Join(home, "go", "bin"),
	}

	// Include active nvm node bins if present
	nvmDir := filepath.Join(home, ".nvm", "versions", "node")
	if entries, err := os.ReadDir(nvmDir); err == nil && len(entries) > 0 {
		// Append newest directory name last-first
		for i := len(entries) - 1; i >= 0; i-- {
			if entries[i].IsDir() {
				extra = append(extra, filepath.Join(nvmDir, entries[i].Name(), "bin"))
				break
			}
		}
	}

	pathIdx := -1
	curPath := ""
	for i, kv := range env {
		if strings.HasPrefix(kv, "PATH=") {
			pathIdx = i
			curPath = strings.TrimPrefix(kv, "PATH=")
			break
		}
	}

	parts := strings.Split(curPath, string(os.PathListSeparator))
	seen := make(map[string]bool, len(parts))
	for _, p := range parts {
		if p != "" {
			seen[p] = true
		}
	}
	for _, p := range extra {
		if p != "" && !seen[p] {
			parts = append(parts, p)
			seen[p] = true
		}
	}
	newPath := "PATH=" + strings.Join(parts, string(os.PathListSeparator))
	if pathIdx >= 0 {
		env[pathIdx] = newPath
	} else {
		env = append(env, newPath)
	}
	return env
}

// LookBinary locates a binary using the augmented PATH.
func LookBinary(name string) string {
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	for _, kv := range AugmentedEnv() {
		if strings.HasPrefix(kv, "PATH=") {
			for _, dir := range strings.Split(strings.TrimPrefix(kv, "PATH="), string(os.PathListSeparator)) {
				cand := filepath.Join(dir, name)
				if info, err := os.Stat(cand); err == nil && !info.IsDir() && info.Mode()&0111 != 0 {
					return cand
				}
			}
		}
	}
	return ""
}

func runCmdRaw(ctx context.Context, dir string, name string, args ...string) (string, error) {
	bin := LookBinary(name)
	if bin == "" {
		return "", fmt.Errorf("未找到命令 %s，请先安装并确保其在 PATH 中", name)
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = AugmentedEnv()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	outStr := strings.TrimRight(stdout.String(), "\r\n")
	errStr := strings.TrimSpace(stderr.String())
	if err != nil {
		if errStr != "" {
			return outStr, fmt.Errorf("%s %s 失败: %s", name, strings.Join(args, " "), errStr)
		}
		return outStr, fmt.Errorf("%s %s 失败: %w", name, strings.Join(args, " "), err)
	}
	return outStr, nil
}

// RunCmd executes an external CLI command with a timeout context and augmented PATH.
func RunCmd(ctx context.Context, dir string, name string, args ...string) (string, error) {
	out, err := runCmdRaw(ctx, dir, name, args...)
	return strings.TrimSpace(out), err
}

// RunGit runs a git subcommand inside dir.
func RunGit(ctx context.Context, dir string, args ...string) (string, error) {
	return RunCmd(ctx, dir, "git", args...)
}

// RunGH runs a GitHub CLI subcommand inside dir.
func RunGH(ctx context.Context, dir string, args ...string) (string, error) {
	return RunCmd(ctx, dir, "gh", args...)
}

func probeTool(ctx context.Context, name string, versionArgs ...string) ToolStatus {
	p := LookBinary(name)
	if p == "" {
		return ToolStatus{}
	}
	tctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, _ := RunCmd(tctx, "", name, versionArgs...)
	firstLine := strings.Split(out, "\n")[0]
	return ToolStatus{
		Available: true,
		Path:      p,
		Version:   strings.TrimSpace(firstLine),
	}
}

// CheckEnv inspects availability of git, gh, and local AI coding agents.
func CheckEnv(ctx context.Context) EnvStatus {
	st := EnvStatus{
		Git:    probeTool(ctx, "git", "--version"),
		GH:     probeTool(ctx, "gh", "--version"),
		Agy:    probeTool(ctx, "agy", "--version"),
		Claude: probeTool(ctx, "claude", "--version"),
		Codex:  probeTool(ctx, "codex", "--version"),
		Gemini: probeTool(ctx, "gemini", "--version"),
	}
	if st.GH.Available {
		tctx, cancel := context.WithTimeout(ctx, 4*time.Second)
		defer cancel()
		if out, err := RunGH(tctx, "", "api", "user", "--jq", ".login"); err == nil && out != "" {
			st.GHAuth = true
			st.GHUser = strings.TrimSpace(out)
		} else if _, err := RunGH(tctx, "", "auth", "status"); err == nil {
			st.GHAuth = true
		}
	}
	return st
}

// RepoRoot returns the top-level Git repository directory for dir.
func RepoRoot(ctx context.Context, dir string) (string, error) {
	out, err := RunGit(ctx, dir, "rev-parse", "--show-toplevel")
	if err != nil {
		return "", errors.New("所选目录不是有效的 Git 仓库")
	}
	resolved, err := filepath.EvalSymlinks(out)
	if err != nil {
		return out, nil
	}
	return resolved, nil
}

// HasCommits reports whether the repository has at least one commit (HEAD resolves).
func HasCommits(ctx context.Context, dir string) bool {
	_, err := RunGit(ctx, dir, "rev-parse", "--verify", "HEAD")
	return err == nil
}

// InitRepo initializes a new Git repository with default branch "main".
func InitRepo(ctx context.Context, dir string) error {
	if _, err := RunGit(ctx, dir, "init", "-b", "main"); err != nil {
		if _, err2 := RunGit(ctx, dir, "init"); err2 != nil {
			return err2
		}
		_, _ = RunGit(ctx, dir, "checkout", "-b", "main")
	}
	return nil
}

// EnsureGitIdentity configures a repo-local fallback user.name/user.email only when unset.
func EnsureGitIdentity(ctx context.Context, dir string) {
	if out, err := RunGit(ctx, dir, "config", "--get", "user.name"); err != nil || strings.TrimSpace(out) == "" {
		_, _ = RunGit(ctx, dir, "config", "user.name", "Iris User")
	}
	if out, err := RunGit(ctx, dir, "config", "--get", "user.email"); err != nil || strings.TrimSpace(out) == "" {
		_, _ = RunGit(ctx, dir, "config", "user.email", "user@iris.local")
	}
}

// EnsureInitialCommit creates an initial baseline commit when a Git repository has no commits yet.
// This ensures `git worktree add` can branch immediately, even on empty folders.
func EnsureInitialCommit(ctx context.Context, dir, message string) error {
	if HasCommits(ctx, dir) {
		return nil
	}
	EnsureGitIdentity(ctx, dir)
	if _, err := RunGit(ctx, dir, "add", "-A"); err != nil {
		return err
	}
	_, err := RunGit(ctx, dir, "commit", "--allow-empty", "-m", message)
	return err
}

// RemoteURL returns the origin remote URL if configured.
func RemoteURL(ctx context.Context, dir string) string {
	out, err := RunGit(ctx, dir, "remote", "get-url", "origin")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

// DefaultBranch determines the primary branch (e.g., main or master).
func DefaultBranch(ctx context.Context, dir string) string {
	if out, err := RunGit(ctx, dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"); err == nil && out != "" {
		return strings.TrimPrefix(out, "origin/")
	}
	for _, cand := range []string{"main", "master"} {
		if _, err := RunGit(ctx, dir, "show-ref", "--verify", "--quiet", "refs/heads/"+cand); err == nil {
			return cand
		}
		if _, err := RunGit(ctx, dir, "show-ref", "--verify", "--quiet", "refs/remotes/origin/"+cand); err == nil {
			return cand
		}
	}
	if out, err := RunGit(ctx, dir, "rev-parse", "--abbrev-ref", "HEAD"); err == nil && out != "" && out != "HEAD" {
		return out
	}
	return "main"
}

// IsDirty checks whether a working tree has uncommitted changes.
func IsDirty(ctx context.Context, dir string) bool {
	out, err := RunGit(ctx, dir, "status", "--porcelain")
	if err != nil {
		return false
	}
	return strings.TrimSpace(out) != ""
}

// SyncReadOnlyView fetches origin and safely fast-forwards the main checkout if clean.
func SyncReadOnlyView(ctx context.Context, repoRoot string, defaultBranch string) SyncResult {
	res := SyncResult{
		SyncedAt: time.Now().Format(time.RFC3339),
	}
	remote := RemoteURL(ctx, repoRoot)
	res.MainDirty = IsDirty(ctx, repoRoot)

	if remote == "" {
		res.Message = "本地仓库模式（未配置 origin 远端）"
		return res
	}

	if _, err := RunGit(ctx, repoRoot, "fetch", "--prune", "origin"); err != nil {
		res.Message = fmt.Sprintf("同步远端失败: %v", err)
		return res
	}
	res.Fetched = true

	if res.MainDirty {
		res.Message = "已拉取远端更新；主目录存在未提交改动，已保留原状未覆盖"
		return res
	}

	curBranch, _ := RunGit(ctx, repoRoot, "rev-parse", "--abbrev-ref", "HEAD")
	if curBranch == defaultBranch {
		if out, err := RunGit(ctx, repoRoot, "merge", "--ff-only", "origin/"+defaultBranch); err == nil {
			res.Updated = !strings.Contains(out, "Already up to date")
			if res.Updated {
				res.Message = "已更新至最新 " + defaultBranch
			} else {
				res.Message = "已是最新版本"
			}
			return res
		}
	}
	res.Message = "已拉取远端最新记录（新任务将基于最新 origin/" + defaultBranch + " 创建）"
	return res
}

// ListWorktrees parses `git worktree list --porcelain`.
func ListWorktrees(ctx context.Context, repoRoot string) ([]RawWorktree, error) {
	out, err := RunGit(ctx, repoRoot, "worktree", "list", "--porcelain")
	if err != nil {
		return nil, err
	}
	var list []RawWorktree
	var cur *RawWorktree
	lines := strings.Split(out, "\n")
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" {
			if cur != nil {
				list = append(list, *cur)
				cur = nil
			}
			continue
		}
		if strings.HasPrefix(line, "worktree ") {
			if cur != nil {
				list = append(list, *cur)
			}
			p := strings.TrimPrefix(line, "worktree ")
			if resolved, err := filepath.EvalSymlinks(p); err == nil {
				p = resolved
			}
			cur = &RawWorktree{Path: p}
		} else if cur != nil {
			switch {
			case strings.HasPrefix(line, "HEAD "):
				cur.Head = strings.TrimPrefix(line, "HEAD ")
			case strings.HasPrefix(line, "branch "):
				cur.Branch = strings.TrimPrefix(strings.TrimPrefix(line, "branch "), "refs/heads/")
			case line == "bare":
				cur.IsBare = true
			case line == "detached":
				cur.IsDetached = true
			case strings.HasPrefix(line, "locked"):
				cur.IsLocked = true
			case strings.HasPrefix(line, "prunable"):
				cur.IsPrunable = true
			}
		}
	}
	if cur != nil {
		list = append(list, *cur)
	}
	return list, nil
}

// ResolveStartPoint chooses the freshest ref to branch a new worktree from.
func ResolveStartPoint(ctx context.Context, repoRoot string, defaultBranch string) string {
	if _, err := RunGit(ctx, repoRoot, "show-ref", "--verify", "--quiet", "refs/remotes/origin/"+defaultBranch); err == nil {
		return "origin/" + defaultBranch
	}
	if _, err := RunGit(ctx, repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/"+defaultBranch); err == nil {
		return defaultBranch
	}
	return "HEAD"
}

// CreateWorktree creates an isolated git worktree on a new branch.
func CreateWorktree(ctx context.Context, repoRoot, worktreePath, branchName, startPoint string) error {
	if err := os.MkdirAll(filepath.Dir(worktreePath), 0o755); err != nil {
		return err
	}
	_, err := RunGit(ctx, repoRoot, "worktree", "add", "-b", branchName, worktreePath, startPoint)
	return err
}

// RemoveWorktree removes a worktree directory and deletes its local branch.
func RemoveWorktree(ctx context.Context, repoRoot, worktreePath, branchName string, force bool) error {
	args := []string{"worktree", "remove"}
	if force {
		args = append(args, "--force")
	}
	args = append(args, worktreePath)
	if _, err := RunGit(ctx, repoRoot, args...); err != nil {
		// If directory was already removed externally, prune instead.
		if _, statErr := os.Stat(worktreePath); os.IsNotExist(statErr) {
			_, _ = RunGit(ctx, repoRoot, "worktree", "prune")
		} else {
			return err
		}
	}
	_, _ = RunGit(ctx, repoRoot, "worktree", "prune")
	if branchName != "" {
		_, _ = RunGit(ctx, repoRoot, "branch", "-D", branchName)
	}
	return nil
}

// WorktreeChangedFiles lists both committed (relative to baseRef) and uncommitted changes in a worktree.
func WorktreeChangedFiles(ctx context.Context, worktreePath, baseRef string) ([]ChangedFile, error) {
	seen := make(map[string]ChangedFile)

	// 1. Committed changes relative to baseRef (if baseRef resolves)
	if baseRef != "" {
		if out, err := RunGit(ctx, worktreePath, "diff", "--name-status", baseRef+"...HEAD"); err == nil && out != "" {
			for _, line := range strings.Split(out, "\n") {
				parts := strings.Fields(line)
				if len(parts) < 2 {
					continue
				}
				code := parts[0]
				filePath := parts[len(parts)-1]
				seen[filePath] = ChangedFile{
					Path:      filePath,
					Status:    mapStatusCode(code),
					Committed: true,
				}
			}
		}
	}

	// 2. Uncommitted working-tree changes (preserve leading porcelain column whitespace)
	if out, err := runCmdRaw(ctx, worktreePath, "git", "status", "--porcelain", "-uall"); err == nil && out != "" {
		for _, line := range strings.Split(out, "\n") {
			if len(line) < 4 {
				continue
			}
			xy := strings.TrimSpace(line[:2])
			filePath := strings.TrimSpace(line[3:])
			if idx := strings.Index(filePath, " -> "); idx >= 0 {
				filePath = filePath[idx+4:]
			}
			filePath = strings.Trim(filePath, `"`)
			seen[filePath] = ChangedFile{
				Path:      filePath,
				Status:    mapStatusCode(xy),
				Committed: false,
			}
		}
	}

	result := make([]ChangedFile, 0, len(seen))
	for _, f := range seen {
		result = append(result, f)
	}
	return result, nil
}

func mapStatusCode(code string) string {
	switch {
	case strings.Contains(code, "?") || strings.HasPrefix(code, "A"):
		return "added"
	case strings.HasPrefix(code, "D"):
		return "deleted"
	case strings.HasPrefix(code, "R"):
		return "renamed"
	default:
		return "modified"
	}
}

// WorktreeDiff returns a unified diff for the worktree against baseRef (including uncommitted edits).
func WorktreeDiff(ctx context.Context, worktreePath, baseRef, relPath string) (string, error) {
	args := []string{"diff"}
	if baseRef != "" {
		args = append(args, baseRef)
	}
	if relPath != "" {
		args = append(args, "--", relPath)
	}
	out, err := RunGit(ctx, worktreePath, args...)
	if err != nil {
		// Fallback to diff against HEAD
		fallback := []string{"diff", "HEAD"}
		if relPath != "" {
			fallback = append(fallback, "--", relPath)
		}
		out, err = RunGit(ctx, worktreePath, fallback...)
	}
	if err != nil {
		return "", err
	}
	// If file is untracked, show its content as added lines
	if out == "" && relPath != "" {
		full := filepath.Join(worktreePath, filepath.FromSlash(relPath))
		if data, readErr := os.ReadFile(full); readErr == nil {
			var b strings.Builder
			fmt.Fprintf(&b, "--- /dev/null\n+++ b/%s\n", relPath)
			for _, l := range strings.Split(string(data), "\n") {
				b.WriteString("+" + l + "\n")
			}
			return b.String(), nil
		}
	}
	return out, nil
}

// CommitAll stages all changes in worktreePath and creates a commit if dirty.
func CommitAll(ctx context.Context, worktreePath, message string) (bool, error) {
	if !IsDirty(ctx, worktreePath) {
		return false, nil
	}
	EnsureGitIdentity(ctx, worktreePath)
	if _, err := RunGit(ctx, worktreePath, "add", "-A"); err != nil {
		return false, err
	}
	if _, err := RunGit(ctx, worktreePath, "commit", "-m", message); err != nil {
		return false, err
	}
	return true, nil
}

// PushBranch pushes the branch to origin with upstream tracking.
func PushBranch(ctx context.Context, worktreePath, branchName string) error {
	_, err := RunGit(ctx, worktreePath, "push", "-u", "origin", branchName)
	return err
}

// GetPRStatus fetches PR metadata for branchName using `gh pr view`.
func GetPRStatus(ctx context.Context, dir, branchName string) (*PRInfo, error) {
	out, err := RunGH(ctx, dir, "pr", "view", branchName, "--json", "number,url,title,state,mergeable")
	if err != nil {
		return nil, err
	}
	var pr PRInfo
	if err := json.Unmarshal([]byte(out), &pr); err != nil {
		return nil, err
	}
	return &pr, nil
}

// CreateOrGetPR ensures a GitHub PR exists for branchName and returns its PRInfo.
func CreateOrGetPR(ctx context.Context, worktreePath, baseBranch, branchName, title, body string) (*PRInfo, error) {
	if existing, err := GetPRStatus(ctx, worktreePath, branchName); err == nil && existing != nil && existing.State == "OPEN" {
		return existing, nil
	}
	_, err := RunGH(ctx, worktreePath, "pr", "create",
		"--base", baseBranch,
		"--head", branchName,
		"--title", title,
		"--body", body,
	)
	if err != nil {
		return nil, err
	}
	return GetPRStatus(ctx, worktreePath, branchName)
}
