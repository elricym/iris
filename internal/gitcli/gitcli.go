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
	"strconv"
	"strings"
	"time"

	"iris/internal/i18n"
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
}

// ProviderStatus reports installed tools independently of Git and GitHub.
type ProviderStatus struct {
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
	Number         int    `json:"number"`
	URL            string `json:"url"`
	Title          string `json:"title"`
	State          string `json:"state"` // OPEN, MERGED, CLOSED
	Mergeable      string `json:"mergeable"`
	IsDraft        bool   `json:"isDraft,omitempty"`
	ReviewDecision string `json:"reviewDecision,omitempty"` // APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED
	HeadRefName    string `json:"headRefName,omitempty"`
	BaseRefName    string `json:"baseRefName,omitempty"`
	UpdatedAt      string `json:"updatedAt,omitempty"`
	MergedAt       string `json:"mergedAt,omitempty"`
	ClosedAt       string `json:"closedAt,omitempty"`
}

// WorktreeGitStats captures local Git commit/push/merge telemetry for a single worktree.
type WorktreeGitStats struct {
	HeadSHA           string `json:"headSha"`
	CommitsAhead      int    `json:"commitsAhead"`
	CommitsBehind     int    `json:"commitsBehind"`
	HasRemoteBranch   bool   `json:"hasRemoteBranch"`
	UnpushedCommits   int    `json:"unpushedCommits"`
	IsAncestorOfBase  bool   `json:"isAncestorOfBase"`
	LastCommitSHA     string `json:"lastCommitSha"`
	LastCommitMessage string `json:"lastCommitMessage"`
	LastCommitAt      string `json:"lastCommitAt"`
}

// SyncResult describes the result of synchronizing the main repository view.
type SyncResult struct {
	Failed    bool   `json:"failed"`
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
		return "", fmt.Errorf(i18n.T("未找到命令 %s。请确认已安装对应工具并将其添加至 PATH。"), name)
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
			return outStr, fmt.Errorf(i18n.T("%s %s 执行失败：%s"), name, strings.Join(args, " "), errStr)
		}
		return outStr, fmt.Errorf(i18n.T("%s %s 执行失败：%w"), name, strings.Join(args, " "), err)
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

// CheckProviders locates enabled commands without executing them.
func CheckProviders(enabled map[string]bool) ProviderStatus {
	provider := func(name string) ToolStatus {
		if !enabled[name] {
			return ToolStatus{}
		}
		path := LookBinary(name)
		return ToolStatus{Available: path != "", Path: path}
	}
	return ProviderStatus{Agy: provider("agy"), Claude: provider("claude"), Codex: provider("codex"), Gemini: provider("gemini")}
}

// CheckEnv inspects availability of git and gh.
func CheckEnv(ctx context.Context) EnvStatus {
	st := EnvStatus{Git: probeTool(ctx, "git", "--version"), GH: probeTool(ctx, "gh", "--version")}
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
		return "", errors.New(i18n.T("所选文件夹不是有效的 Git 仓库"))
	}
	resolved, err := filepath.EvalSymlinks(out)
	if err != nil {
		return out, nil
	}
	return resolved, nil
}

// MainRepoRoot returns the main checkout of the repository dir belongs to. Unlike RepoRoot,
// a linked worktree resolves to the checkout that owns the shared .git directory.
func MainRepoRoot(ctx context.Context, dir string) (string, error) {
	out, err := RunGit(ctx, dir, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return "", errors.New(i18n.T("所选文件夹不是有效的 Git 仓库"))
	}
	if filepath.Base(out) != ".git" {
		// Bare or non-standard layout: fall back to the current worktree's top level.
		return RepoRoot(ctx, dir)
	}
	root := filepath.Dir(out)
	if resolved, err := filepath.EvalSymlinks(root); err == nil {
		return resolved, nil
	}
	return root, nil
}

// BranchMergedInto reports whether the changes on branch have landed on target, either via a
// regular or fast-forward merge (branch tip is an ancestor of target) or via a squash merge
// (every file the branch touched since its merge base is identical on target).
func BranchMergedInto(ctx context.Context, repoRoot, branch, target string) (bool, error) {
	if _, err := RunGit(ctx, repoRoot, "rev-parse", "--verify", "--quiet", target+"^{commit}"); err != nil {
		return false, fmt.Errorf(i18n.T("未找到目标分支 %s"), target)
	}
	if _, err := RunGit(ctx, repoRoot, "merge-base", "--is-ancestor", branch, target); err == nil {
		return true, nil
	}
	base, err := RunGit(ctx, repoRoot, "merge-base", branch, target)
	if err != nil {
		return false, err
	}
	// -z keeps non-ASCII (e.g. Chinese) file names unquoted.
	out, err := runCmdRaw(ctx, repoRoot, "git", "diff", "--name-only", "-z", "--no-renames", base, branch)
	if err != nil {
		return false, err
	}
	var files []string
	for _, f := range strings.Split(out, "\x00") {
		if f != "" {
			files = append(files, f)
		}
	}
	if len(files) == 0 {
		return false, nil
	}
	args := append([]string{"--literal-pathspecs", "diff", "--quiet", target, branch, "--"}, files...)
	// `git diff --quiet` exits 1 when the files still differ.
	_, err = RunGit(ctx, repoRoot, args...)
	return err == nil, nil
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
		res.Message = i18n.T("本地仓库（未配置 origin 远程仓库）")
		return res
	}

	if _, err := RunGit(ctx, repoRoot, "fetch", "--prune", "origin"); err != nil {
		res.Failed = true
		res.Message = fmt.Sprintf(i18n.T("远程仓库同步失败：%v"), err)
		return res
	}
	res.Fetched = true

	if res.MainDirty {
		res.Message = i18n.T("已获取远程更新。主分支存在未提交变更，本地文件已保留。")
		return res
	}

	curBranch, _ := RunGit(ctx, repoRoot, "rev-parse", "--abbrev-ref", "HEAD")
	if curBranch == defaultBranch {
		if out, err := RunGit(ctx, repoRoot, "merge", "--ff-only", "origin/"+defaultBranch); err == nil {
			res.Updated = !strings.Contains(out, "Already up to date")
			if res.Updated {
				res.Message = fmt.Sprintf(i18n.T("已同步分支 %s"), defaultBranch)
			} else {
				res.Message = i18n.T("已是最新版本")
			}
			return res
		}
	}
	res.Message = fmt.Sprintf(i18n.T("已获取远程更新。新草稿将基于 origin/%s 创建。"), defaultBranch)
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

// ResolveRefSHA resolves ref to a full commit SHA inside dir, or empty string if unavailable.
func ResolveRefSHA(ctx context.Context, dir, ref string) string {
	if strings.TrimSpace(ref) == "" {
		return ""
	}
	out, err := RunGit(ctx, dir, "rev-parse", "--verify", ref)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

// PruneWorktrees cleans stale Git worktree administrative metadata.
func PruneWorktrees(ctx context.Context, repoRoot string) error {
	_, err := RunGit(ctx, repoRoot, "worktree", "prune")
	return err
}

// RemoveWorktree removes a worktree directory and deletes its local branch.
func RemoveWorktree(ctx context.Context, repoRoot, worktreePath, branchName string, force bool) error {
	return RemoveWorktreeWithOptions(ctx, repoRoot, worktreePath, branchName, force, true)
}

// RemoveWorktreeWithOptions removes a worktree directory and optionally deletes its local branch.
func RemoveWorktreeWithOptions(ctx context.Context, repoRoot, worktreePath, branchName string, force, deleteBranch bool) error {
	cleanRoot, _ := filepath.Abs(repoRoot)
	cleanWT, _ := filepath.Abs(worktreePath)
	if cleanRoot != "" && cleanWT == cleanRoot {
		return errors.New(i18n.T("禁止删除主仓库根目录"))
	}
	if realRoot, err1 := filepath.EvalSymlinks(cleanRoot); err1 == nil {
		if realWT, err2 := filepath.EvalSymlinks(cleanWT); err2 == nil && realRoot == realWT {
			return errors.New(i18n.T("禁止删除主仓库根目录"))
		}
	}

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
	if deleteBranch && branchName != "" {
		_, _ = RunGit(ctx, repoRoot, "branch", "-D", branchName)
	}
	return nil
}

// InspectWorktreeGitStatus gathers local ahead/behind, push, ancestor-merge, and latest commit telemetry.
func InspectWorktreeGitStatus(ctx context.Context, repoRoot, worktreePath, branchName, baseBranch string) WorktreeGitStats {
	var stats WorktreeGitStats
	if _, err := os.Stat(worktreePath); err != nil {
		return stats
	}

	// 1. Latest commit metadata inside the worktree
	if out, err := RunGit(ctx, worktreePath, "log", "-1", "--format=%H%x1f%h%x1f%s%x1f%cI"); err == nil && out != "" {
		parts := strings.Split(out, "\x1f")
		if len(parts) >= 4 {
			stats.HeadSHA = strings.TrimSpace(parts[0])
			stats.LastCommitSHA = strings.TrimSpace(parts[1])
			stats.LastCommitMessage = strings.TrimSpace(parts[2])
			stats.LastCommitAt = strings.TrimSpace(parts[3])
		}
	}

	// 2. Resolve available base refs (both origin/<base> and local <base>)
	var remoteBase, localBase string
	if baseBranch != "" {
		if _, err := RunGit(ctx, repoRoot, "show-ref", "--verify", "--quiet", "refs/remotes/origin/"+baseBranch); err == nil {
			remoteBase = "origin/" + baseBranch
		}
		if _, err := RunGit(ctx, repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/"+baseBranch); err == nil {
			localBase = baseBranch
		}
	}

	compareBase := remoteBase
	if compareBase == "" {
		compareBase = localBase
	}
	if compareBase != "" {
		if out, err := RunGit(ctx, worktreePath, "rev-list", "--left-right", "--count", compareBase+"...HEAD"); err == nil {
			fields := strings.Fields(out)
			if len(fields) == 2 {
				stats.CommitsBehind, _ = strconv.Atoi(fields[0])
				stats.CommitsAhead, _ = strconv.Atoi(fields[1])
			}
		}
	}

	// 3. Check whether HEAD is already reachable from remote or local base branch
	for _, ref := range []string{remoteBase, localBase} {
		if ref == "" {
			continue
		}
		if _, err := RunGit(ctx, worktreePath, "merge-base", "--is-ancestor", "HEAD", ref); err == nil {
			stats.IsAncestorOfBase = true
			break
		}
	}

	// 4. Remote tracking branch and unpushed commit count
	if branchName != "" {
		remoteRef := "refs/remotes/origin/" + branchName
		if _, err := RunGit(ctx, repoRoot, "show-ref", "--verify", "--quiet", remoteRef); err == nil {
			stats.HasRemoteBranch = true
			if out, err := RunGit(ctx, worktreePath, "rev-list", "--count", "origin/"+branchName+"..HEAD"); err == nil {
				stats.UnpushedCommits, _ = strconv.Atoi(strings.TrimSpace(out))
			}
		}
	}

	return stats
}

// RecentMergedTipSHAs returns commit SHAs that were merged as non-first parents into baseBranch (local or origin).
// This reliably identifies merged branches without false-positiving on untouched worktrees created from older base commits.
func RecentMergedTipSHAs(ctx context.Context, repoRoot, baseBranch string) map[string]bool {
	merged := make(map[string]bool)
	if baseBranch == "" {
		return merged
	}
	refs := make([]string, 0, 2)
	if _, err := RunGit(ctx, repoRoot, "show-ref", "--verify", "--quiet", "refs/remotes/origin/"+baseBranch); err == nil {
		refs = append(refs, "origin/"+baseBranch)
	}
	if _, err := RunGit(ctx, repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/"+baseBranch); err == nil {
		refs = append(refs, baseBranch)
	}
	for _, ref := range refs {
		out, err := RunGit(ctx, repoRoot, "log", "--first-parent", "--merges", "-n", "80", "--format=%P", ref)
		if err != nil || out == "" {
			continue
		}
		for _, line := range strings.Split(out, "\n") {
			parents := strings.Fields(line)
			for i := 1; i < len(parents); i++ {
				merged[parents[i]] = true
			}
		}
	}
	return merged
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
	if strings.HasPrefix(baseRef, "-") || relPath != "" && !filepath.IsLocal(filepath.FromSlash(relPath)) {
		return "", errors.New(i18n.T("文件路径无效"))
	}
	// Trimming whitespace from a patch loses a final empty context line
	// (" ") and makes its hunk lengths invalid for strict consumers.
	diff := func(ref string) (string, error) {
		args := append([]string{"diff"}, patchArgs...)
		if ref != "" {
			args = append(args, ref)
		}
		args = append(args, "--")
		if relPath != "" {
			args = append(args, relPath)
		}
		return historyGit(ctx, worktreePath, args...)
	}
	out, err := diff(baseRef)
	if err != nil && baseRef != "HEAD" {
		out, err = diff("HEAD")
	}
	if err != nil || out != "" || relPath == "" {
		return out, err
	}
	// --no-index lets Git produce the right hunk counts, binary marker and
	// missing-final-newline marker. Its exit code 1 means differences.
	untracked, err := historyGit(ctx, worktreePath, "ls-files", "--others", "--exclude-standard", "--", relPath)
	if err != nil || untracked == "" {
		return "", err
	}
	args := append([]string{"diff", "--no-index"}, patchArgs...)
	out, err = historyGit(ctx, worktreePath, append(args, "--", os.DevNull, relPath)...)
	if strings.HasPrefix(out, "diff --git ") {
		return out, nil
	}
	return out, err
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

// CurrentBranch returns the currently checked-out branch name in dir (empty if detached).
func CurrentBranch(ctx context.Context, dir string) string {
	out, err := RunGit(ctx, dir, "symbolic-ref", "--short", "HEAD")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

// UnpushedCount returns the number of local commits ahead of the upstream tracking branch (or origin/<branch>).
func UnpushedCount(ctx context.Context, dir, branch string) int {
	if out, err := RunGit(ctx, dir, "rev-list", "--count", "@{u}..HEAD"); err == nil {
		if n, parseErr := strconv.Atoi(strings.TrimSpace(out)); parseErr == nil && n >= 0 {
			return n
		}
	}
	if branch != "" {
		if out, err := RunGit(ctx, dir, "rev-list", "--count", "origin/"+branch+"..HEAD"); err == nil {
			if n, parseErr := strconv.Atoi(strings.TrimSpace(out)); parseErr == nil && n >= 0 {
				return n
			}
		}
	}
	return 0
}

// DiscardWorkingTreeChanges reverts all tracked and untracked uncommitted changes in dir without touching commits.
func DiscardWorkingTreeChanges(ctx context.Context, dir string) error {
	if _, err := RunGit(ctx, dir, "reset", "--hard", "HEAD"); err != nil {
		return err
	}
	if _, err := RunGit(ctx, dir, "clean", "-fd"); err != nil {
		return err
	}
	return nil
}

const prJSONFields = "number,url,title,state,mergeable,isDraft,reviewDecision,headRefName,baseRefName,updatedAt,mergedAt,closedAt"

// GetPRStatus fetches PR metadata for branchName using `gh pr view`.
func GetPRStatus(ctx context.Context, dir, branchName string) (*PRInfo, error) {
	out, err := RunGH(ctx, dir, "pr", "view", branchName, "--json", prJSONFields)
	if err != nil {
		return nil, err
	}
	var pr PRInfo
	if err := json.Unmarshal([]byte(out), &pr); err != nil {
		return nil, err
	}
	return &pr, nil
}

func prStatePriority(state string) int {
	switch strings.ToUpper(state) {
	case "OPEN":
		return 3
	case "MERGED":
		return 2
	case "CLOSED":
		return 1
	default:
		return 0
	}
}

func shouldPreferPR(cand, cur *PRInfo) bool {
	if cur == nil {
		return true
	}
	pCand := prStatePriority(cand.State)
	pCur := prStatePriority(cur.State)
	if pCand != pCur {
		return pCand > pCur
	}
	if cand.UpdatedAt != cur.UpdatedAt {
		return cand.UpdatedAt > cur.UpdatedAt
	}
	return cand.Number > cur.Number
}

// ListPRsByBranch fetches up to 100 recent PRs (open, merged, closed) in a single `gh pr list` call
// and indexes the best PR per headRefName.
func ListPRsByBranch(ctx context.Context, dir string) (map[string]*PRInfo, error) {
	out, err := RunGH(ctx, dir, "pr", "list", "--state", "all", "--limit", "100", "--json", prJSONFields)
	if err != nil {
		return nil, err
	}
	var list []PRInfo
	if strings.TrimSpace(out) != "" {
		if err := json.Unmarshal([]byte(out), &list); err != nil {
			return nil, err
		}
	}
	byBranch := make(map[string]*PRInfo, len(list))
	for i := range list {
		pr := list[i]
		if pr.HeadRefName == "" {
			continue
		}
		if cur, ok := byBranch[pr.HeadRefName]; !ok || shouldPreferPR(&pr, cur) {
			cp := pr
			byBranch[pr.HeadRefName] = &cp
		}
	}
	return byBranch, nil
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
