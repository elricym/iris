package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"iris/internal/agent"
	"iris/internal/gitcli"
)

// RepoInfo summarizes an opened local knowledge-base folder or Git repository.
type RepoInfo struct {
	Path          string            `json:"path"`
	Name          string            `json:"name"`
	RepoHash      string            `json:"repoHash"`
	IsGitRepo     bool              `json:"isGitRepo"`
	DefaultBranch string            `json:"defaultBranch"`
	RemoteURL     string            `json:"remoteUrl"`
	HasRemote     bool              `json:"hasRemote"`
	MainDirty     bool              `json:"mainDirty"`
	LastSync      gitcli.SyncResult `json:"lastSync"`
}

// ResolvedLink describes how an internal project file link resolves inside rootDir.
type ResolvedLink struct {
	Path     string `json:"path"`
	IsDir    bool   `json:"isDir"`
	Fragment string `json:"fragment,omitempty"`
	Line     int    `json:"line,omitempty"`
}

// RecentRepo records recently opened repositories.
type RecentRepo struct {
	Path     string `json:"path"`
	Name     string `json:"name"`
	OpenedAt string `json:"openedAt"`
}

// FileNode represents a file or directory in the knowledge base tree.
type FileNode struct {
	Name     string     `json:"name"`
	Path     string     `json:"path"` // forward-slash relative path
	IsDir    bool       `json:"isDir"`
	IsMd     bool       `json:"isMd"`
	Ext      string     `json:"ext,omitempty"`
	Kind     string     `json:"kind,omitempty"` // markdown, code, html, pdf, image, media, table, binary
	Children []FileNode `json:"children,omitempty"`
}

// FileStat summarizes file metadata so the UI can pick the right renderer safely.
type FileStat struct {
	Path     string `json:"path"`
	Name     string `json:"name"`
	Ext      string `json:"ext"`
	Kind     string `json:"kind"` // markdown, code, html, pdf, image, media, table, binary, folder
	Size     int64  `json:"size"`
	IsBinary bool   `json:"isBinary"`
	IsDir    bool   `json:"isDir"`
}

// TaskMeta is persisted locally in ~/.iris/state.json.
type TaskMeta struct {
	ID           string         `json:"id"`
	RepoHash     string         `json:"repoHash"`
	Title        string         `json:"title"`
	Note         string         `json:"note"`
	Branch       string         `json:"branch"`
	BaseBranch   string         `json:"baseBranch"`
	BaseHead     string         `json:"baseHead,omitempty"`
	WorktreePath string         `json:"worktreePath"`
	Status       string         `json:"status"` // draft, submitted, merged, closed
	CreatedAt    string         `json:"createdAt"`
	UpdatedAt    string         `json:"updatedAt"`
	PR           *gitcli.PRInfo `json:"pr,omitempty"`
}

// TaskInfo is the enriched view sent to the frontend for both user Tasks and external Agent worktrees.
type TaskInfo struct {
	ID           string               `json:"id"`
	Title        string               `json:"title"`
	Note         string               `json:"note"`
	Owner        string               `json:"owner"` // "user" or "external"
	Branch       string               `json:"branch"`
	BaseBranch   string               `json:"baseBranch"`
	WorktreePath string               `json:"worktreePath"`
	Status       string               `json:"status"` // draft, submitted, merged, closed, external
	CreatedAt    string               `json:"createdAt"`
	UpdatedAt    string               `json:"updatedAt"`
	ChangedFiles []gitcli.ChangedFile `json:"changedFiles"`
	PR           *gitcli.PRInfo       `json:"pr,omitempty"`
}

// SubmitResult is returned when a user finishes and submits a Task.
type SubmitResult struct {
	Task        TaskInfo       `json:"task"`
	Committed   bool           `json:"committed"`
	Pushed      bool           `json:"pushed"`
	PR          *gitcli.PRInfo `json:"pr,omitempty"`
	Prompt      string         `json:"prompt"`
	Warning     string         `json:"warning,omitempty"`
	HasRemotePR bool           `json:"hasRemotePr"`
}

type persistedState struct {
	RecentRepos []RecentRepo             `json:"recentRepos"`
	Tasks       map[string]TaskMeta      `json:"tasks"` // keyed by task ID
	CachedPRs   map[string]gitcli.PRInfo `json:"cachedPrs,omitempty"`
}

// Manager coordinates repositories, worktree tasks, files, and persisted metadata.
type Manager struct {
	mu      sync.RWMutex
	dataDir string
	state   persistedState
}

// NewManager creates a workspace Manager backed by baseDir (defaults to ~/.iris).
func NewManager(baseDir string) (*Manager, error) {
	if baseDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, err
		}
		baseDir = filepath.Join(home, ".iris")
	}
	m := &Manager{
		dataDir: baseDir,
		state: persistedState{
			RecentRepos: []RecentRepo{},
			Tasks:       make(map[string]TaskMeta),
			CachedPRs:   make(map[string]gitcli.PRInfo),
		},
	}
	_ = m.loadState()
	return m, nil
}

func (m *Manager) statePath() string {
	return filepath.Join(m.dataDir, "state.json")
}

func (m *Manager) worktreesRoot(repoHash string) string {
	return filepath.Join(m.dataDir, "worktrees", repoHash)
}

func (m *Manager) loadState() error {
	data, err := os.ReadFile(m.statePath())
	if err != nil {
		return err
	}
	var st persistedState
	if err := json.Unmarshal(data, &st); err != nil {
		return err
	}
	if st.Tasks == nil {
		st.Tasks = make(map[string]TaskMeta)
	}
	if st.CachedPRs == nil {
		st.CachedPRs = make(map[string]gitcli.PRInfo)
	}
	m.state = st
	return nil
}

func (m *Manager) saveStateLocked() error {
	if err := os.MkdirAll(m.dataDir, 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(m.state, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(m.statePath(), data, 0o644)
}

func hashRepoPath(repoPath string) string {
	sum := sha256.Sum256([]byte(repoPath))
	return hex.EncodeToString(sum[:6])
}

func normalizeDir(dir string) (string, error) {
	if strings.TrimSpace(dir) == "" {
		return "", errors.New("目录路径不能为空")
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	st, err := os.Stat(absDir)
	if err != nil {
		return "", fmt.Errorf("无法访问所选目录: %w", err)
	}
	if !st.IsDir() {
		return "", errors.New("所选路径不是有效文件夹")
	}
	if resolved, err := filepath.EvalSymlinks(absDir); err == nil {
		return resolved, nil
	}
	return absDir, nil
}

// OpenRepo opens any local folder (Git repository or plain directory) immediately
// without blocking on network fetch, and records it in recents.
// Call SyncRepo asynchronously after opening to fetch remote updates when IsGitRepo is true.
func (m *Manager) OpenRepo(ctx context.Context, dir string) (RepoInfo, error) {
	normDir, err := normalizeDir(dir)
	if err != nil {
		return RepoInfo{}, err
	}

	root := normDir
	isGitRepo := false
	defBranch := ""
	remote := ""
	mainDirty := false
	syncMsg := "普通文件夹模式（未初始化 Git）"

	if gitRoot, gitErr := gitcli.RepoRoot(ctx, normDir); gitErr == nil {
		root = gitRoot
		isGitRepo = true
		defBranch = gitcli.DefaultBranch(ctx, root)
		remote = gitcli.RemoteURL(ctx, root)
		mainDirty = gitcli.IsDirty(ctx, root)
		if remote != "" {
			syncMsg = "正在后台同步云端…"
		} else {
			syncMsg = "本地知识库已打开"
		}
	}

	name := filepath.Base(root)
	repoHash := hashRepoPath(root)

	info := RepoInfo{
		Path:          root,
		Name:          name,
		RepoHash:      repoHash,
		IsGitRepo:     isGitRepo,
		DefaultBranch: defBranch,
		RemoteURL:     remote,
		HasRemote:     remote != "",
		MainDirty:     mainDirty,
		LastSync: gitcli.SyncResult{
			MainDirty: mainDirty,
			Message:   syncMsg,
			SyncedAt:  time.Now().Format(time.RFC3339),
		},
	}

	m.mu.Lock()
	var next []RecentRepo
	next = append(next, RecentRepo{Path: root, Name: name, OpenedAt: time.Now().Format(time.RFC3339)})
	for _, r := range m.state.RecentRepos {
		if r.Path != root {
			next = append(next, r)
		}
		if len(next) >= 8 {
			break
		}
	}
	m.state.RecentRepos = next
	_ = m.saveStateLocked()
	m.mu.Unlock()

	return info, nil
}

// InitRepo initializes Git version control (branch main + initial baseline commit) inside an opened folder.
func (m *Manager) InitRepo(ctx context.Context, dir string) (RepoInfo, error) {
	normDir, err := normalizeDir(dir)
	if err != nil {
		return RepoInfo{}, err
	}

	root := normDir
	if gitRoot, gitErr := gitcli.RepoRoot(ctx, normDir); gitErr == nil {
		root = gitRoot
	} else {
		if err := gitcli.InitRepo(ctx, normDir); err != nil {
			return RepoInfo{}, err
		}
		if gitRoot2, err2 := gitcli.RepoRoot(ctx, normDir); err2 == nil {
			root = gitRoot2
		}
	}

	if err := gitcli.EnsureInitialCommit(ctx, root, "chore: 初始化 Iris 知识库"); err != nil {
		return RepoInfo{}, err
	}

	return m.OpenRepo(ctx, root)
}

// GetRecentRepos returns recently opened repositories that still exist on disk.
func (m *Manager) GetRecentRepos() []RecentRepo {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]RecentRepo, 0, len(m.state.RecentRepos))
	for _, r := range m.state.RecentRepos {
		if st, err := os.Stat(r.Path); err == nil && st.IsDir() {
			out = append(out, r)
		}
	}
	return out
}

// SyncRepo runs a safe read-only fetch/fast-forward on the main repo.
func (m *Manager) SyncRepo(ctx context.Context, repoPath string) (RepoInfo, error) {
	info, err := m.OpenRepo(ctx, repoPath)
	if err != nil {
		return RepoInfo{}, err
	}
	if !info.IsGitRepo {
		info.LastSync = gitcli.SyncResult{
			Message:  "普通文件夹模式（未初始化 Git，已刷新本地目录）",
			SyncedAt: time.Now().Format(time.RFC3339),
		}
		return info, nil
	}
	syncRes := gitcli.SyncReadOnlyView(ctx, info.Path, info.DefaultBranch)
	info.MainDirty = syncRes.MainDirty
	info.LastSync = syncRes
	return info, nil
}

// CreateDemoRepo creates a ready-to-explore sample Git knowledge base inside ~/.iris/demo-vault.
func (m *Manager) CreateDemoRepo(ctx context.Context) (RepoInfo, error) {
	demoDir := filepath.Join(m.dataDir, "demo-vault")
	if _, err := os.Stat(filepath.Join(demoDir, ".git")); err == nil {
		return m.OpenRepo(ctx, demoDir)
	}
	if err := os.MkdirAll(filepath.Join(demoDir, "项目规划"), 0o755); err != nil {
		return RepoInfo{}, err
	}
	if err := os.MkdirAll(filepath.Join(demoDir, "团队笔记"), 0o755); err != nil {
		return RepoInfo{}, err
	}

	files := map[string]string{
		"README.md": `# 欢迎来到 Iris 知识库

这是一个无需懂 Git 也能与 **AI Agents 并行协作**的文档空间。

## 核心工作方式

1. **默认只读主视图**：你现在看到的是干净、实时同步的正式版内容。
2. **点编辑 = 自动开启 Task**：点击右上角 **「开始编辑」**，应用会在后台自动创建一个隔离的 Git Worktree 草稿沙盒，完全不会和正在干活的 AI Agent 互相覆盖。
3. **完成任务 = 提交 PR + AI 合并**：写完后点击 **「完成并提交」**，一键生成 PR 与结构化 Merge Prompt，或直接唤起本机 Claude / Codex 帮你检查格式并合并。

## 快速跳转

- 查看 [[产品路线图]]
- 查看 [[人机协作规范]]
- 查看 [[每周同步纪要]]
`,
		"项目规划/产品路线图.md": `# 产品路线图

> 本文档演示 **Live Preview** 实时排版与双链跳转，返回 [[README]]。

## Phase 1：最小可用闭环

- [x] 只读主视图自动同步主干
- [x] 点击编辑自动创建 Worktree Task 沙盒
- [x] 侧边栏并行展示个人 Tasks 与外部 Agent Worktrees
- [x] 提交 PR + 一键复制 Merge Prompt / 唤起本地 Agent CLI

## Phase 2：深度人机协作

- [ ] 富文本级文档 Diff 对比
- [ ] 自动清理已合并的 Worktree
- [ ] 粘贴图片自动归档至相对路径

` + "```mermaid\n" + `flowchart LR
  Read[只读正式版] --> Task[Worktree 草稿任务]
  Task --> PR[自动提交 PR]
  PR --> Agent[Agent 智能合并]
  Agent --> Read
` + "```\n",
		"团队笔记/人机协作规范.md": `# 人机协作规范

当人类和多个 AI Agent 同时编辑同一个知识库时，遵循以下三条约定：

1. **永远不直接改主工作区**：每个独立主题开一个 Task，互不干扰。
2. **语义冲突交给人类拍板**：排版、空行、不同段落由 Agent 自动合并；同一句话或数据指标冲突时，Agent 必须暂停并给出中文对比。
3. **保持双链有效**：文档之间优先使用 ` + "`[[文档名]]`" + ` 互链，例如回到 [[产品路线图]]。
`,
		"团队笔记/每周同步纪要.md": `# 每周同步纪要

## 2026-11-30

### 进展
- 完成 Iris 核心 Worktree 抽象设计
- 确定使用 MyGo + CodeMirror 6 构建轻量桌面端

### 待办
- 试着点击右上角 **「开始编辑」**，修改本段内容并体验完整的 Task 提交流程！
`,
	}

	for rel, content := range files {
		full := filepath.Join(demoDir, filepath.FromSlash(rel))
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			return RepoInfo{}, err
		}
	}

	if _, err := gitcli.RunGit(ctx, demoDir, "init", "-b", "main"); err != nil {
		// Fallback for older git init without -b
		if _, err2 := gitcli.RunGit(ctx, demoDir, "init"); err2 != nil {
			return RepoInfo{}, err2
		}
		_, _ = gitcli.RunGit(ctx, demoDir, "checkout", "-b", "main")
	}
	_, _ = gitcli.RunGit(ctx, demoDir, "config", "user.name", "Iris User")
	_, _ = gitcli.RunGit(ctx, demoDir, "config", "user.email", "user@iris.local")
	if _, err := gitcli.RunGit(ctx, demoDir, "add", "-A"); err != nil {
		return RepoInfo{}, err
	}
	if _, err := gitcli.RunGit(ctx, demoDir, "commit", "-m", "chore: 初始化示例知识库"); err != nil {
		return RepoInfo{}, err
	}

	return m.OpenRepo(ctx, demoDir)
}

var slugRe = regexp.MustCompile(`[^a-zA-Z0-9]+`)

func makeSlug(title string) string {
	s := strings.ToLower(slugRe.ReplaceAllString(title, "-"))
	s = strings.Trim(s, "-")
	if len(s) > 24 {
		s = strings.TrimRight(s[:24], "-")
	}
	if s == "" {
		s = "note"
	}
	return s
}

// CreateTask creates a new isolated git worktree under ~/.iris/worktrees/<repoHash>/<taskId>.
func (m *Manager) CreateTask(ctx context.Context, repoPath, title string) (TaskInfo, error) {
	return m.createTask(ctx, repoPath, title, "")
}

// createTask creates a user draft. The worktree starts at fromRef when given (to continue
// someone else's branch), otherwise at the freshest main; BaseHead always records main so
// merge verification still compares against the main version.
func (m *Manager) createTask(ctx context.Context, repoPath, title, fromRef string) (TaskInfo, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return TaskInfo{}, errors.New("当前目录尚未初始化 Git，请先点击「初始化 Git」后再开启独立草稿")
	}
	if err := gitcli.EnsureInitialCommit(ctx, root, "chore: 初始化基线快照"); err != nil {
		return TaskInfo{}, err
	}
	repoHash := hashRepoPath(root)
	defBranch := gitcli.DefaultBranch(ctx, root)

	// Silently fetch origin so the new worktree starts from the freshest main when possible
	if gitcli.RemoteURL(ctx, root) != "" {
		tctx, cancel := context.WithTimeout(ctx, 8*time.Second)
		_, _ = gitcli.RunGit(tctx, root, "fetch", "--prune", "origin")
		cancel()
	}

	title = strings.TrimSpace(title)
	if title == "" {
		title = "草稿任务 " + time.Now().Format("01-02 15:04")
	}

	now := time.Now()
	stamp := now.Format("0102-150405")
	slug := makeSlug(title)
	baseSuffix := fmt.Sprintf("%s-%s", stamp, slug)
	taskID := "task-" + baseSuffix
	branchName := "task/" + baseSuffix
	wtPath := filepath.Join(m.worktreesRoot(repoHash), taskID)
	for n := 2; n < 100; n++ {
		_, branchErr := gitcli.RunGit(ctx, root, "show-ref", "--verify", "--quiet", "refs/heads/"+branchName)
		_, statErr := os.Stat(wtPath)
		if branchErr != nil && os.IsNotExist(statErr) {
			break
		}
		suffix := fmt.Sprintf("%s-%d", baseSuffix, n)
		taskID = "task-" + suffix
		branchName = "task/" + suffix
		wtPath = filepath.Join(m.worktreesRoot(repoHash), taskID)
	}
	startPoint := gitcli.ResolveStartPoint(ctx, root, defBranch)
	baseHead := gitcli.ResolveRefSHA(ctx, root, startPoint)
	if fromRef != "" {
		startPoint = fromRef
	}

	if err := gitcli.CreateWorktree(ctx, root, wtPath, branchName, startPoint); err != nil {
		return TaskInfo{}, err
	}

	if resolved, err := filepath.EvalSymlinks(wtPath); err == nil {
		wtPath = resolved
	}

	meta := TaskMeta{
		ID:           taskID,
		RepoHash:     repoHash,
		Title:        title,
		Branch:       branchName,
		BaseBranch:   defBranch,
		BaseHead:     baseHead,
		WorktreePath: wtPath,
		Status:       "draft",
		CreatedAt:    now.Format(time.RFC3339),
		UpdatedAt:    now.Format(time.RFC3339),
	}

	m.mu.Lock()
	m.state.Tasks[taskID] = meta
	_ = m.saveStateLocked()
	m.mu.Unlock()

	return TaskInfo{
		ID:           meta.ID,
		Title:        meta.Title,
		Owner:        "user",
		Branch:       meta.Branch,
		BaseBranch:   meta.BaseBranch,
		WorktreePath: meta.WorktreePath,
		Status:       meta.Status,
		CreatedAt:    meta.CreatedAt,
		UpdatedAt:    meta.UpdatedAt,
		ChangedFiles: []gitcli.ChangedFile{},
	}, nil
}

// adoptHookAfterStatus is a test seam: it runs between reading the agent's status and
// re-reading its HEAD, so tests can simulate an agent committing at that moment.
var adoptHookAfterStatus func()

// AdoptAgentDraft copies a draft an external agent created into a new user draft, so it can
// be edited and merged in Iris without touching the agent's own worktree. The new branch
// starts at the agent branch's tip (its commits come along) and the agent's uncommitted
// changes are copied over as uncommitted changes.
//
// The source is pinned: HEAD is read before and after the status scan (and again after the
// copy), so a commit the agent makes meanwhile is never silently left out.
func (m *Manager) AdoptAgentDraft(ctx context.Context, repoPath, taskID, title string) (TaskInfo, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return TaskInfo{}, err
	}
	tasks, err := m.ListTasks(ctx, root)
	if err != nil {
		return TaskInfo{}, err
	}
	var src *TaskInfo
	for i := range tasks {
		if tasks[i].ID == taskID {
			src = &tasks[i]
			break
		}
	}
	if src == nil {
		return TaskInfo{}, errors.New("没有找到这份 Agent 草稿，可能已被清理")
	}
	if src.Owner == "user" {
		return TaskInfo{}, errors.New("这已经是你的草稿，可以直接编辑和合并")
	}

	tip, entries, err := pinAgentSnapshot(ctx, src.WorktreePath)
	if err != nil {
		return TaskInfo{}, err
	}
	title = strings.TrimSpace(title)
	if title == "" {
		title = "继续 " + src.Title
	}
	created, err := m.createTask(ctx, root, title, tip)
	if err != nil {
		return TaskInfo{}, err
	}
	fail := func(cause error) (TaskInfo, error) {
		// Roll back on a fresh context: the caller's may already be cancelled or expired.
		rbCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if rbErr := m.DiscardTask(rbCtx, root, created.ID); rbErr != nil {
			return TaskInfo{}, fmt.Errorf("%w（清理未完成的草稿 %s 也失败了：%v）", cause, created.WorktreePath, rbErr)
		}
		return TaskInfo{}, cause
	}
	if err := applyStatusEntries(src.WorktreePath, created.WorktreePath, entries); err != nil {
		return fail(fmt.Errorf("复制 Agent 草稿里尚未提交的改动失败：%w", err))
	}
	if now := gitcli.ResolveRefSHA(ctx, src.WorktreePath, "HEAD"); now != tip {
		return fail(errors.New("Agent 正在往这份草稿里提交，复制已取消，请稍后再试"))
	}
	changed, _ := gitcli.WorktreeChangedFiles(ctx, created.WorktreePath, created.BaseBranch)
	if changed == nil {
		changed = []gitcli.ChangedFile{}
	}
	created.ChangedFiles = changed
	return created, nil
}

// statusEntry is one path from `git status --porcelain=v1 -z`.
type statusEntry struct {
	XY       string
	Path     string
	OrigPath string // set for renames / copies
}

func parsePorcelainZ(out string) []statusEntry {
	parts := strings.Split(out, "\x00")
	var entries []statusEntry
	for i := 0; i < len(parts); i++ {
		p := parts[i]
		if len(p) < 4 {
			continue
		}
		e := statusEntry{XY: p[:2], Path: p[3:]}
		if (e.XY[0] == 'R' || e.XY[0] == 'C') && i+1 < len(parts) {
			e.OrigPath = parts[i+1]
			i++
		}
		entries = append(entries, e)
	}
	return entries
}

// pinAgentSnapshot reads HEAD and the uncommitted changes as one consistent snapshot:
// HEAD is read before and after the status scan, and the scan is retried if it moved.
func pinAgentSnapshot(ctx context.Context, srcDir string) (string, []statusEntry, error) {
	for attempt := 0; attempt < 3; attempt++ {
		before := gitcli.ResolveRefSHA(ctx, srcDir, "HEAD")
		if before == "" {
			return "", nil, fmt.Errorf("读取 Agent 草稿的最新提交失败：%s", srcDir)
		}
		out, err := gitcli.RunGitRaw(ctx, srcDir, "-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "-uall")
		if err != nil {
			return "", nil, err
		}
		if adoptHookAfterStatus != nil {
			adoptHookAfterStatus()
		}
		if after := gitcli.ResolveRefSHA(ctx, srcDir, "HEAD"); after == before {
			return before, parsePorcelainZ(out), nil
		}
	}
	return "", nil, errors.New("Agent 正在往这份草稿里提交，暂时无法复制，请稍后再试")
}

// applyStatusEntries mirrors the source's uncommitted edits into dstDir (checked out at the
// same commit). Symlinks are copied as symlinks and never followed on either side, file
// modes (e.g. the exec bit) are kept, and anything else (sockets, devices, …) is refused.
func applyStatusEntries(srcDir, dstDir string, entries []statusEntry) error {
	for _, e := range entries {
		if e.XY[0] == 'R' && e.OrigPath != "" {
			if err := removeEntry(dstDir, e.OrigPath); err != nil {
				return err
			}
		}
		if err := copyEntry(srcDir, dstDir, e.Path); err != nil {
			return err
		}
	}
	return nil
}

// copyEntry makes dstDir/rel match srcDir/rel exactly (or removes it if it's gone at the source).
func copyEntry(srcDir, dstDir, rel string) error {
	srcPath, err := safeJoin(srcDir, rel)
	if err != nil {
		return err
	}
	if err := ensureNoSymlinkParents(srcDir, rel); err != nil {
		return err
	}
	info, statErr := os.Lstat(srcPath)
	if os.IsNotExist(statErr) {
		return removeEntry(dstDir, rel)
	}
	if statErr != nil {
		return statErr
	}
	mode := info.Mode()
	switch {
	case mode.IsDir():
		// An untracked directory itself (status lists its files) or a nested repository.
		return nil
	case mode&os.ModeSymlink == 0 && !mode.IsRegular():
		return fmt.Errorf("不支持复制特殊文件「%s」（%s）", rel, mode.Type())
	}

	dstPath, err := safeJoin(dstDir, rel)
	if err != nil {
		return err
	}
	if err := ensureRealDirs(dstDir, filepath.Dir(filepath.FromSlash(rel))); err != nil {
		return err
	}
	// Remove whatever is there first so a tracked symlink at the target is replaced, not followed.
	if existing, err := os.Lstat(dstPath); err == nil {
		if existing.IsDir() {
			return fmt.Errorf("「%s」在草稿里是文件夹，在 Agent 草稿里是文件，无法自动复制", rel)
		}
		if err := os.Remove(dstPath); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}

	if mode&os.ModeSymlink != 0 {
		target, err := os.Readlink(srcPath)
		if err != nil {
			return err
		}
		return os.Symlink(target, dstPath)
	}
	data, err := os.ReadFile(srcPath)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(dstPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode.Perm())
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	// The umask may have masked bits off at create time.
	return os.Chmod(dstPath, mode.Perm())
}

// removeEntry deletes dstDir/rel (a file or a symlink itself, never what a link points to).
func removeEntry(dstDir, rel string) error {
	p, err := safeJoin(dstDir, rel)
	if err != nil {
		return err
	}
	if err := ensureNoSymlinkParents(dstDir, rel); err != nil {
		return err
	}
	info, err := os.Lstat(p)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.IsDir() {
		return nil
	}
	return os.Remove(p)
}

// ensureNoSymlinkParents refuses paths whose parent folders are symlinks: going through one
// would read or write outside the worktree.
func ensureNoSymlinkParents(root, rel string) error {
	dir := filepath.Dir(filepath.FromSlash(rel))
	if dir == "." {
		return nil
	}
	cur := root
	for _, part := range strings.Split(dir, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("「%s」位于符号链接文件夹之下，出于安全不自动复制", filepath.ToSlash(rel))
		}
	}
	return nil
}

// ensureRealDirs creates dstDir/relDir as real directories. A component that is a symlink in
// the target (but a real folder in the source, since a file lives under it) is replaced.
func ensureRealDirs(root, relDir string) error {
	if relDir == "." || relDir == "" {
		return nil
	}
	cur := root
	for _, part := range strings.Split(relDir, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		switch {
		case os.IsNotExist(err):
			if err := os.Mkdir(cur, 0o755); err != nil {
				return err
			}
		case err != nil:
			return err
		case info.Mode()&os.ModeSymlink != 0:
			if err := os.Remove(cur); err != nil {
				return err
			}
			if err := os.Mkdir(cur, 0o755); err != nil {
				return err
			}
		case !info.IsDir():
			return fmt.Errorf("「%s」在草稿里是文件，在 Agent 草稿里是文件夹，无法自动复制", filepath.ToSlash(cur[len(root)+1:]))
		}
	}
	return nil
}

// ListWorktreeRefs returns lightweight active worktree metadata (Path, Branch, TaskID, Owner)
// without running per-worktree `git status` or `git diff`, making session discovery near-instant.
func (m *Manager) ListWorktreeRefs(ctx context.Context, repoPath string) ([]agent.WorktreeRef, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return []agent.WorktreeRef{}, nil
	}
	repoHash := hashRepoPath(root)
	wtRootPrefix := m.worktreesRoot(repoHash)
	if resolved, err := filepath.EvalSymlinks(wtRootPrefix); err == nil {
		wtRootPrefix = resolved
	}

	raws, err := gitcli.ListWorktrees(ctx, root)
	if err != nil {
		return nil, err
	}

	m.mu.RLock()
	metaByPath := make(map[string]TaskMeta)
	for _, tm := range m.state.Tasks {
		if tm.RepoHash == repoHash {
			metaByPath[tm.WorktreePath] = tm
		}
	}
	m.mu.RUnlock()

	refs := make([]agent.WorktreeRef, 0, len(raws))
	for _, rw := range raws {
		if rw.Path == root || rw.IsBare || rw.IsPrunable {
			continue
		}
		if meta, ok := metaByPath[rw.Path]; ok {
			refs = append(refs, agent.WorktreeRef{
				Path:   rw.Path,
				Branch: firstNonEmpty(rw.Branch, meta.Branch),
				TaskID: meta.ID,
				Owner:  "user",
			})
			continue
		}
		owner := "external"
		if strings.HasPrefix(rw.Path, wtRootPrefix) {
			owner = "user"
		}
		refs = append(refs, agent.WorktreeRef{
			Path:   rw.Path,
			Branch: rw.Branch,
			TaskID: "wt-" + hashRepoPath(rw.Path),
			Owner:  owner,
		})
	}
	return refs, nil
}

var conventionalPrefixRe = regexp.MustCompile(`^[A-Za-z]+(\([^)]*\))?!?:\s*`)

// agentDraftTitle is the human title of a worktree an agent created outside Iris: the first
// commit subject (without a "docs:" style prefix), falling back to the branch / folder name.
// The branch name stays available as secondary information.
func agentDraftTitle(firstSubject, branch, wtPath string) string {
	if t := strings.TrimSpace(conventionalPrefixRe.ReplaceAllString(firstSubject, "")); t != "" {
		return t
	}
	if branch != "" {
		return branch
	}
	return filepath.Base(wtPath)
}

// ListTasks discovers all active worktrees for repoPath: both app-managed user Tasks
// and external Agent worktrees created outside Iris.
func (m *Manager) ListTasks(ctx context.Context, repoPath string) ([]TaskInfo, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return []TaskInfo{}, nil
	}
	repoHash := hashRepoPath(root)
	defBranch := gitcli.DefaultBranch(ctx, root)
	wtRootPrefix := m.worktreesRoot(repoHash)
	if resolved, err := filepath.EvalSymlinks(wtRootPrefix); err == nil {
		wtRootPrefix = resolved
	}

	raws, err := gitcli.ListWorktrees(ctx, root)
	if err != nil {
		return nil, err
	}

	m.mu.RLock()
	metaByPath := make(map[string]TaskMeta)
	for _, tm := range m.state.Tasks {
		if tm.RepoHash == repoHash {
			metaByPath[tm.WorktreePath] = tm
		}
	}
	m.mu.RUnlock()

	active := make([]gitcli.RawWorktree, 0, len(raws))
	for _, rw := range raws {
		if rw.Path == root || rw.IsBare || rw.IsPrunable {
			continue
		}
		active = append(active, rw)
	}

	// Inspect changed files concurrently with a bounded semaphore to keep large multi-worktree repos snappy.
	changedByIdx := make([][]gitcli.ChangedFile, len(active))
	subjectByIdx := make([]string, len(active))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 6)
	for i, rw := range active {
		_, hasMeta := metaByPath[rw.Path]
		external := !hasMeta && !strings.HasPrefix(rw.Path, wtRootPrefix)
		wg.Add(1)
		go func(idx int, wtPath string, external bool) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			changed, _ := gitcli.WorktreeChangedFiles(ctx, wtPath, defBranch)
			if changed == nil {
				changed = []gitcli.ChangedFile{}
			}
			changedByIdx[idx] = changed
			if external {
				subjectByIdx[idx] = gitcli.FirstCommitSubject(ctx, wtPath, defBranch)
			}
		}(i, rw.Path, external)
	}
	wg.Wait()

	tasks := make([]TaskInfo, 0, len(active))
	for i, rw := range active {
		changed := changedByIdx[i]
		if changed == nil {
			changed = []gitcli.ChangedFile{}
		}

		if meta, ok := metaByPath[rw.Path]; ok {
			tasks = append(tasks, TaskInfo{
				ID:           meta.ID,
				Title:        meta.Title,
				Note:         meta.Note,
				Owner:        "user",
				Branch:       firstNonEmpty(rw.Branch, meta.Branch),
				BaseBranch:   firstNonEmpty(meta.BaseBranch, defBranch),
				WorktreePath: rw.Path,
				Status:       meta.Status,
				CreatedAt:    meta.CreatedAt,
				UpdatedAt:    meta.UpdatedAt,
				ChangedFiles: changed,
				PR:           meta.PR,
			})
			continue
		}

		// Determine if inside our managed directory or an external Agent worktree
		isManaged := strings.HasPrefix(rw.Path, wtRootPrefix)
		owner := "external"
		status := "external"
		title := agentDraftTitle(subjectByIdx[i], rw.Branch, rw.Path)
		if isManaged {
			owner = "user"
			status = "draft"
			title = firstNonEmpty(rw.Branch, filepath.Base(rw.Path))
		}

		tasks = append(tasks, TaskInfo{
			ID:           "wt-" + hashRepoPath(rw.Path),
			Title:        title,
			Owner:        owner,
			Branch:       rw.Branch,
			BaseBranch:   defBranch,
			WorktreePath: rw.Path,
			Status:       status,
			ChangedFiles: changed,
		})
	}

	// Sort: user tasks first (newest first), then external worktrees
	sort.Slice(tasks, func(i, j int) bool {
		if tasks[i].Owner != tasks[j].Owner {
			return tasks[i].Owner == "user"
		}
		return tasks[i].CreatedAt > tasks[j].CreatedAt
	})

	return tasks, nil
}

// SubmitTask commits all worktree changes, pushes + opens GitHub PR if possible,
// and generates a structured Agent Merge Prompt.
func (m *Manager) SubmitTask(ctx context.Context, repoPath, taskID, title, note string) (SubmitResult, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return SubmitResult{}, err
	}
	defBranch := gitcli.DefaultBranch(ctx, root)

	tasks, err := m.ListTasks(ctx, root)
	if err != nil {
		return SubmitResult{}, err
	}
	var target *TaskInfo
	for i := range tasks {
		if tasks[i].ID == taskID {
			target = &tasks[i]
			break
		}
	}
	if target == nil {
		return SubmitResult{}, errors.New("未找到指定的草稿任务")
	}

	if strings.TrimSpace(title) != "" {
		target.Title = strings.TrimSpace(title)
	}
	target.Note = strings.TrimSpace(note)

	commitMsg := fmt.Sprintf("docs: %s", target.Title)
	if target.Note != "" {
		commitMsg = commitMsg + "\n\n" + target.Note
	}

	committed, err := gitcli.CommitAll(ctx, target.WorktreePath, commitMsg)
	if err != nil {
		return SubmitResult{}, err
	}

	changed, _ := gitcli.WorktreeChangedFiles(ctx, target.WorktreePath, target.BaseBranch)
	filePaths := make([]string, 0, len(changed))
	for _, f := range changed {
		filePaths = append(filePaths, f.Path)
	}

	res := SubmitResult{
		Committed: committed,
	}

	hasRemote := gitcli.RemoteURL(ctx, root) != ""
	if hasRemote {
		if pushErr := gitcli.PushBranch(ctx, target.WorktreePath, target.Branch); pushErr != nil {
			res.Warning = fmt.Sprintf("本地已提交，但推送远端失败（仍可使用本地 Agent 合并）: %v", pushErr)
		} else {
			res.Pushed = true
			prBody := buildPRBody(target.Title, target.Note, filePaths)
			pr, prErr := gitcli.CreateOrGetPR(ctx, target.WorktreePath, firstNonEmpty(target.BaseBranch, defBranch), target.Branch, target.Title, prBody)
			if prErr != nil {
				res.Warning = fmt.Sprintf("分支已推送到远端，但自动创建 PR 失败（请检查 `gh auth status`）: %v", prErr)
			} else if pr != nil {
				res.PR = pr
				res.HasRemotePR = true
				target.PR = pr
			}
		}
	} else {
		res.Warning = "当前为纯本地 Git 仓库（未配置 GitHub 远端），已为你提交到独立任务分支并生成本地 Agent 合并 Prompt。"
	}

	target.Status = "submitted"
	target.UpdatedAt = time.Now().Format(time.RFC3339)
	target.ChangedFiles = changed

	m.mu.Lock()
	if meta, ok := m.state.Tasks[taskID]; ok {
		meta.Title = target.Title
		meta.Note = target.Note
		meta.Status = "submitted"
		meta.UpdatedAt = target.UpdatedAt
		meta.PR = target.PR
		m.state.Tasks[taskID] = meta
		_ = m.saveStateLocked()
	}
	m.mu.Unlock()

	promptIn := agent.PromptInput{
		RepoPath:     root,
		WorktreePath: target.WorktreePath,
		BranchName:   target.Branch,
		BaseBranch:   firstNonEmpty(target.BaseBranch, defBranch),
		TaskTitle:    target.Title,
		UserNote:     target.Note,
		HasRemotePR:  res.HasRemotePR,
	}
	if res.PR != nil {
		promptIn.PRNumber = res.PR.Number
	}
	res.Prompt = agent.BuildMergePrompt(promptIn)
	res.Task = *target

	return res, nil
}

// GenerateMergePrompt builds a fresh Agent Merge Prompt for any task (even before or after submit).
func (m *Manager) GenerateMergePrompt(ctx context.Context, repoPath, taskID string) (string, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return "", err
	}
	tasks, err := m.ListTasks(ctx, root)
	if err != nil {
		return "", err
	}
	for _, t := range tasks {
		if t.ID == taskID {
			in := agent.PromptInput{
				RepoPath:     root,
				WorktreePath: t.WorktreePath,
				BranchName:   t.Branch,
				BaseBranch:   t.BaseBranch,
				TaskTitle:    t.Title,
				UserNote:     t.Note,
				HasRemotePR:  t.PR != nil && t.PR.Number > 0,
			}
			if t.PR != nil {
				in.PRNumber = t.PR.Number
			}
			return agent.BuildMergePrompt(in), nil
		}
	}
	return "", errors.New("未找到任务")
}

// MergeCheck reports whether a draft task's changes have actually landed on its base branch.
type MergeCheck struct {
	Merged  bool   `json:"merged"`
	Message string `json:"message"`
}

// VerifyTaskMerged inspects the real GitHub PR / Git state after a merge agent finishes,
// instead of trusting the agent's exit code, and marks the task merged once its changes landed.
func (m *Manager) VerifyTaskMerged(ctx context.Context, repoRoot, taskID string) (MergeCheck, error) {
	m.mu.RLock()
	meta, ok := m.state.Tasks[taskID]
	m.mu.RUnlock()
	if !ok {
		return MergeCheck{}, errors.New("未找到任务")
	}
	base := firstNonEmpty(meta.BaseBranch, gitcli.DefaultBranch(ctx, repoRoot))
	hint := "常见原因：Agent 遇到需要你确认的冲突而主动停下，或合并命令执行失败。请查看上方日志后再试。"

	prNote := ""
	hasRemote := gitcli.RemoteURL(ctx, repoRoot) != ""
	if hasRemote && meta.PR != nil && meta.PR.Number > 0 {
		pr, err := gitcli.GetPRStatus(ctx, repoRoot, meta.Branch)
		switch {
		case err != nil:
			prNote = fmt.Sprintf("无法读取 PR #%d 的状态（%v）。", meta.PR.Number, err)
		case pr.State == "MERGED":
			m.markTaskMerged(taskID, pr)
			return MergeCheck{Merged: true, Message: fmt.Sprintf("已确认 GitHub PR #%d 已合并到 %s。", pr.Number, base)}, nil
		default:
			prNote = fmt.Sprintf("GitHub PR #%d 仍未合并（当前状态：%s）。", pr.Number, pr.State)
		}
	}

	tip := gitcli.ResolveRefSHA(ctx, repoRoot, meta.Branch)
	if tip == "" {
		return MergeCheck{Message: prNote + fmt.Sprintf("找不到草稿分支 %s，无法确认合并结果。", meta.Branch)}, nil
	}
	if meta.BaseHead != "" && tip == meta.BaseHead {
		return MergeCheck{Message: "这份草稿还没有任何已提交的改动，没有可合并的内容。"}, nil
	}
	targets := []string{base}
	if hasRemote {
		targets = append(targets, "origin/"+base)
	}
	for _, target := range targets {
		if merged, _ := gitcli.BranchMergedInto(ctx, repoRoot, meta.Branch, target); merged {
			m.markTaskMerged(taskID, nil)
			return MergeCheck{Merged: true, Message: fmt.Sprintf("已确认草稿改动已合并到 %s。", target)}, nil
		}
	}
	return MergeCheck{Message: prNote + fmt.Sprintf("Agent 已结束，但草稿改动还没有合并到 %s。", base) + hint}, nil
}

func (m *Manager) markTaskMerged(taskID string, pr *gitcli.PRInfo) {
	m.mu.Lock()
	defer m.mu.Unlock()
	meta, ok := m.state.Tasks[taskID]
	if !ok {
		return
	}
	if pr != nil {
		meta.PR = pr
	}
	meta.Status = "merged"
	meta.UpdatedAt = time.Now().Format(time.RFC3339)
	m.state.Tasks[taskID] = meta
	_ = m.saveStateLocked()
}

// DiscardTask deletes a worktree and its branch and removes its metadata.
func (m *Manager) DiscardTask(ctx context.Context, repoPath, taskID string) error {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return err
	}
	tasks, err := m.ListTasks(ctx, root)
	if err != nil {
		return err
	}
	var target *TaskInfo
	for i := range tasks {
		if tasks[i].ID == taskID {
			target = &tasks[i]
			break
		}
	}
	if target == nil {
		return errors.New("任务不存在或已清理")
	}
	if target.Owner != "user" {
		return errors.New("安全保护：不能直接删除外部 Agent 创建的 Worktree")
	}

	if err := gitcli.RemoveWorktree(ctx, root, target.WorktreePath, target.Branch, true); err != nil {
		return err
	}

	m.mu.Lock()
	delete(m.state.Tasks, taskID)
	_ = m.saveStateLocked()
	m.mu.Unlock()

	return nil
}

// DraftCleanupCheck says whether a merged draft can be cleaned up without losing work.
// It is computed fresh from Git, never from a remembered "merged" status.
type DraftCleanupCheck struct {
	Safe             bool   `json:"safe"`
	Merged           bool   `json:"merged"`
	UncommittedCount int    `json:"uncommittedCount"`
	Reason           string `json:"reason"`
}

// CheckDraftCleanup re-checks, right now, that a draft's branch has landed on the main
// version and that nothing was changed in it afterwards.
func (m *Manager) CheckDraftCleanup(ctx context.Context, repoPath, taskID string) (DraftCleanupCheck, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return DraftCleanupCheck{}, err
	}
	m.mu.RLock()
	meta, ok := m.state.Tasks[taskID]
	m.mu.RUnlock()
	if !ok {
		return DraftCleanupCheck{}, errors.New("未找到这份草稿，可能已经清理过了")
	}
	var res DraftCleanupCheck
	if changed, err := gitcli.WorktreeChangedFiles(ctx, meta.WorktreePath, ""); err == nil {
		for _, f := range changed {
			if !f.Committed {
				res.UncommittedCount++
			}
		}
	}
	base := firstNonEmpty(meta.BaseBranch, gitcli.DefaultBranch(ctx, root))
	targets := []string{base}
	if gitcli.RemoteURL(ctx, root) != "" {
		targets = append(targets, "origin/"+base)
	}
	for _, target := range targets {
		if merged, _ := gitcli.BranchMergedInto(ctx, root, meta.Branch, target); merged {
			res.Merged = true
			break
		}
	}
	switch {
	case !res.Merged:
		res.Reason = "这份草稿里还有没进入正式版的提交（可能是合并之后又改过），清理会丢掉它们。"
	case res.UncommittedCount > 0:
		res.Reason = fmt.Sprintf("合并之后这份草稿里又有 %d 个文件的改动还没提交，清理会丢掉它们。", res.UncommittedCount)
	default:
		res.Safe = true
	}
	return res, nil
}

// CleanupMergedDraft removes a merged draft after re-checking it on the spot, and never
// forces: a draft with unmerged commits or uncommitted edits is refused, not deleted.
func (m *Manager) CleanupMergedDraft(ctx context.Context, repoPath, taskID string) error {
	check, err := m.CheckDraftCleanup(ctx, repoPath, taskID)
	if err != nil {
		return err
	}
	if !check.Safe {
		return errors.New(check.Reason)
	}
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return err
	}
	m.mu.RLock()
	meta := m.state.Tasks[taskID]
	m.mu.RUnlock()
	// The merge was just verified (squash merges included), so the branch may go; the
	// worktree removal itself is not forced and fails if something changed meanwhile.
	if err := gitcli.RemoveWorktreeWithOptions(ctx, root, meta.WorktreePath, meta.Branch, false, true); err != nil {
		return err
	}
	m.mu.Lock()
	delete(m.state.Tasks, taskID)
	if m.state.CachedPRs != nil && meta.Branch != "" {
		delete(m.state.CachedPRs, prCacheKey(meta.RepoHash, meta.Branch))
	}
	_ = m.saveStateLocked()
	m.mu.Unlock()
	return nil
}

// ReconcileTasks refreshes GitHub PR status for submitted tasks and marks merged/closed tasks.
func (m *Manager) ReconcileTasks(ctx context.Context, repoPath string) ([]TaskInfo, error) {
	root, err := gitcli.RepoRoot(ctx, repoPath)
	if err != nil {
		return []TaskInfo{}, nil
	}
	tasks, err := m.ListTasks(ctx, root)
	if err != nil {
		return nil, err
	}
	hasRemote := gitcli.RemoteURL(ctx, root) != ""
	if hasRemote {
		m.mu.Lock()
		changed := false
		for _, t := range tasks {
			if t.Owner == "user" && t.Branch != "" && (t.Status == "submitted" || t.PR != nil) {
				if pr, err := gitcli.GetPRStatus(ctx, root, t.Branch); err == nil && pr != nil {
					if meta, ok := m.state.Tasks[t.ID]; ok {
						meta.PR = pr
						switch pr.State {
						case "MERGED":
							meta.Status = "merged"
						case "CLOSED":
							meta.Status = "closed"
						}
						meta.UpdatedAt = time.Now().Format(time.RFC3339)
						m.state.Tasks[t.ID] = meta
						changed = true
					}
				}
			}
		}
		if changed {
			_ = m.saveStateLocked()
		}
		m.mu.Unlock()
	}
	return m.ListTasks(ctx, root)
}

func buildPRBody(title, note string, files []string) string {
	var b strings.Builder
	b.WriteString("## 变更说明\n\n")
	if note != "" {
		b.WriteString(note + "\n\n")
	} else {
		b.WriteString(title + "\n\n")
	}
	if len(files) > 0 {
		b.WriteString("## 涉及文件\n\n")
		for _, f := range files {
			fmt.Fprintf(&b, "- `%s`\n", f)
		}
		b.WriteString("\n")
	}
	b.WriteString("_由 Iris 独立草稿自动创建_\n")
	return b.String()
}

// --- File Operations ---

var ignoredDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	".obsidian":    true,
	".DS_Store":    true,
	"dist":         true,
	"build":        true,
	".next":        true,
	".mygo":        true,
}

// ListFiles builds a sorted file tree rooted at rootDir.
func (m *Manager) ListFiles(rootDir string) ([]FileNode, error) {
	return buildTree(rootDir, "")
}

func buildTree(baseDir, relDir string) ([]FileNode, error) {
	fullDir := baseDir
	if relDir != "" {
		fullDir = filepath.Join(baseDir, filepath.FromSlash(relDir))
	}
	entries, err := os.ReadDir(fullDir)
	if err != nil {
		return nil, err
	}

	var dirs, files []FileNode
	for _, e := range entries {
		name := e.Name()
		if ignoredDirs[name] || strings.HasPrefix(name, ".") {
			continue
		}
		relPath := name
		if relDir != "" {
			relPath = relDir + "/" + name
		}
		if e.IsDir() {
			children, err := buildTree(baseDir, relPath)
			if err != nil {
				continue
			}
			dirs = append(dirs, FileNode{
				Name:     name,
				Path:     relPath,
				IsDir:    true,
				Children: children,
			})
		} else {
			kind, ext := ClassifyFile(name)
			files = append(files, FileNode{
				Name:  name,
				Path:  relPath,
				IsDir: false,
				IsMd:  kind == "markdown",
				Ext:   ext,
				Kind:  kind,
			})
		}
	}

	sort.Slice(dirs, func(i, j int) bool { return strings.ToLower(dirs[i].Name) < strings.ToLower(dirs[j].Name) })
	sort.Slice(files, func(i, j int) bool { return strings.ToLower(files[i].Name) < strings.ToLower(files[j].Name) })

	return append(dirs, files...), nil
}

func safeJoin(rootDir, relPath string) (string, error) {
	cleaned := filepath.Clean(filepath.FromSlash(relPath))
	if filepath.IsAbs(cleaned) || strings.HasPrefix(cleaned, "..") {
		return "", errors.New("非法文件路径")
	}
	full := filepath.Join(rootDir, cleaned)
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", err
	}
	absFull, err := filepath.Abs(full)
	if err != nil {
		return "", err
	}
	if absFull != absRoot && !strings.HasPrefix(absFull, absRoot+string(os.PathSeparator)) {
		return "", errors.New("路径超出仓库边界")
	}
	return absFull, nil
}

// ClassifyFile determines the renderer kind and normalized extension for a filename.
func ClassifyFile(name string) (kind string, ext string) {
	lowerName := strings.ToLower(filepath.Base(name))
	ext = strings.ToLower(filepath.Ext(lowerName))

	switch ext {
	case ".md", ".markdown", ".mdx":
		return "markdown", ext
	case ".html", ".htm":
		return "html", ext
	case ".pdf":
		return "pdf", ext
	case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg", ".ico", ".bmp":
		return "image", ext
	case ".mp4", ".mov", ".webm", ".m4v", ".mp3", ".wav", ".m4a", ".ogg", ".flac":
		return "media", ext
	case ".csv", ".tsv":
		return "table", ext
	case ".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
		".py", ".rs", ".java", ".kt", ".kts", ".swift", ".m", ".mm",
		".c", ".h", ".cpp", ".hpp", ".cc", ".cxx", ".cs",
		".rb", ".php", ".lua", ".pl", ".r", ".dart", ".zig", ".ex", ".exs", ".erl", ".hs", ".scala",
		".sh", ".bash", ".zsh", ".fish", ".ps1",
		".sql", ".graphql", ".gql", ".proto",
		".json", ".jsonc", ".yaml", ".yml", ".toml", ".xml", ".plist",
		".css", ".scss", ".sass", ".less", ".vue", ".svelte", ".astro",
		".tf", ".hcl", ".ini", ".cfg", ".conf", ".env", ".properties",
		".txt", ".log", ".diff", ".patch", ".dockerfile", ".makefile", ".cmake", ".nix":
		return "code", ext
	}

	switch lowerName {
	case "makefile", "dockerfile", "jenkinsfile", "vagrantfile", "procfile",
		"gemfile", "rakefile", "podfile", "license", "readme", "changelog",
		".gitignore", ".gitattributes", ".editorconfig", ".npmrc", ".prettierrc", ".eslintrc":
		return "code", ext
	}

	return "binary", ext
}

// StatFile inspects a file inside rootDir, checking extension and sniffing binary bytes.
func (m *Manager) StatFile(rootDir, relPath string) (FileStat, error) {
	full, err := safeJoin(rootDir, relPath)
	if err != nil {
		return FileStat{}, err
	}
	info, err := os.Stat(full)
	if err != nil {
		return FileStat{}, err
	}
	if info.IsDir() {
		return FileStat{
			Path:  filepath.ToSlash(filepath.Clean(filepath.FromSlash(relPath))),
			Name:  info.Name(),
			Kind:  "folder",
			IsDir: true,
		}, nil
	}
	kind, ext := ClassifyFile(info.Name())
	isBin := kind == "pdf" || kind == "image" || kind == "media" || kind == "binary"

	// Sniff unknown files: if small and UTF-8 text without NUL bytes, allow viewing as code/text.
	if kind == "binary" && info.Size() > 0 && info.Size() <= 2*1024*1024 {
		if f, openErr := os.Open(full); openErr == nil {
			buf := make([]byte, 4096)
			n, _ := f.Read(buf)
			_ = f.Close()
			if n > 0 && !bytesContainsZero(buf[:n]) {
				kind = "code"
				isBin = false
			}
		}
	}

	return FileStat{
		Path:     filepath.ToSlash(filepath.Clean(filepath.FromSlash(relPath))),
		Name:     info.Name(),
		Ext:      ext,
		Kind:     kind,
		Size:     info.Size(),
		IsBinary: isBin,
	}, nil
}

func bytesContainsZero(b []byte) bool {
	for _, c := range b {
		if c == 0 {
			return true
		}
	}
	return false
}

// ResolveFullPath returns the validated absolute path for relPath inside rootDir.
func (m *Manager) ResolveFullPath(rootDir, relPath string) (string, error) {
	return safeJoin(rootDir, relPath)
}

// ReadFile reads a text file safely inside rootDir.
func (m *Manager) ReadFile(rootDir, relPath string) (string, error) {
	full, err := safeJoin(rootDir, relPath)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(full)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// WriteFile writes content to relPath inside an active task worktree.
func (m *Manager) WriteFile(worktreePath, relPath, content string) error {
	full, err := safeJoin(worktreePath, relPath)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return err
	}
	return os.WriteFile(full, []byte(content), 0o644)
}

// CreateFile creates a new file inside worktreePath.
// Paths without an extension default to `.md` and receive an H1 heading template;
// non-Markdown files are created with initialContent (empty by default).
func (m *Manager) CreateFile(worktreePath, relPath, initialContent string) (string, error) {
	relPath = strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")
	if relPath == "" {
		return "", errors.New("文件名不能为空")
	}
	if strings.HasSuffix(relPath, "/") {
		return "", errors.New("请输入具体文件名，不能以目录结尾")
	}
	if strings.HasPrefix(relPath, "/") {
		return "", errors.New("非法文件路径")
	}
	cleaned := path.Clean(relPath)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", errors.New("非法文件路径")
	}
	base := path.Base(cleaned)
	if base == "" || base == "." || base == ".." {
		return "", errors.New("非法文件名")
	}
	if !strings.Contains(base, ".") {
		cleaned += ".md"
	}
	full, err := safeJoin(worktreePath, cleaned)
	if err != nil {
		return "", err
	}
	if info, err := os.Stat(full); err == nil {
		if info.IsDir() {
			return "", errors.New("存在同名文件夹，请换一个文件名")
		}
		return "", errors.New("同名文件已存在")
	}
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return "", err
	}
	if initialContent == "" {
		kind, _ := ClassifyFile(cleaned)
		if kind == "markdown" {
			stem := strings.TrimSuffix(path.Base(cleaned), path.Ext(cleaned))
			initialContent = "# " + stem + "\n\n"
		}
	}
	if err := os.WriteFile(full, []byte(initialContent), 0o644); err != nil {
		return "", err
	}
	return cleaned, nil
}

// CreateDir creates a new directory (and missing parent directories) inside worktreePath.
func (m *Manager) CreateDir(worktreePath, relPath string) (string, error) {
	relPath = strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")
	relPath = strings.TrimRight(relPath, "/")
	if relPath == "" {
		return "", errors.New("文件夹名不能为空")
	}
	if strings.HasPrefix(relPath, "/") {
		return "", errors.New("非法文件夹路径")
	}
	cleaned := path.Clean(relPath)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", errors.New("非法文件夹路径")
	}
	base := path.Base(cleaned)
	if base == "" || base == "." || base == ".." {
		return "", errors.New("非法文件夹名")
	}
	full, err := safeJoin(worktreePath, cleaned)
	if err != nil {
		return "", err
	}
	if info, err := os.Stat(full); err == nil {
		if info.IsDir() {
			return "", errors.New("同名文件夹已存在")
		}
		return "", errors.New("存在同名文件，请换一个名称")
	}
	if err := os.MkdirAll(full, 0o755); err != nil {
		return "", err
	}
	return cleaned, nil
}

// ResolveWikiLink resolves an Obsidian-style [[Target]] link to a relative path inside rootDir.
func (m *Manager) ResolveWikiLink(rootDir, target string) (string, error) {
	target = strings.TrimSpace(target)
	if idx := strings.Index(target, "|"); idx >= 0 {
		target = strings.TrimSpace(target[:idx])
	}
	if idx := strings.Index(target, "#"); idx >= 0 {
		target = strings.TrimSpace(target[:idx])
	}
	if target == "" {
		return "", errors.New("空链接")
	}

	targetLower := strings.ToLower(target)
	targetWithExt := targetLower
	if !strings.HasSuffix(targetWithExt, ".md") {
		targetWithExt += ".md"
	}

	var matched string
	_ = filepath.WalkDir(rootDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if path != rootDir && (ignoredDirs[d.Name()] || strings.HasPrefix(d.Name(), ".")) {
				return filepath.SkipDir
			}
			return nil
		}
		rel, _ := filepath.Rel(rootDir, path)
		relSlash := filepath.ToSlash(rel)
		relLower := strings.ToLower(relSlash)
		baseLower := strings.ToLower(d.Name())
		stemLower := strings.TrimSuffix(baseLower, filepath.Ext(baseLower))

		if relLower == targetLower || relLower == targetWithExt || baseLower == targetWithExt || stemLower == targetLower {
			matched = relSlash
			return filepath.SkipAll
		}
		return nil
	})

	if matched == "" {
		return "", fmt.Errorf("未找到文档 [[%s]]", target)
	}
	return matched, nil
}

var lineFragRe = regexp.MustCompile(`(?i)^L(\d+)(?:-L?\d+)?$`)

// ResolveLocalLink resolves a relative path, repo-root path, or in-repo file:// / absolute path
// to a concrete file (or directory) inside rootDir, preserving any #heading or #L<n> fragment.
func (m *Manager) ResolveLocalLink(rootDir, repoRoot, currentFile, rawHref string) (ResolvedLink, error) {
	trimmed := strings.TrimSpace(rawHref)
	if trimmed == "" {
		return ResolvedLink{}, errors.New("空的链接地址")
	}

	pathPart := trimmed
	frag := ""
	if idx := strings.Index(pathPart, "#"); idx >= 0 {
		frag = pathPart[idx+1:]
		pathPart = pathPart[:idx]
	}
	if idx := strings.Index(pathPart, "?"); idx >= 0 {
		pathPart = pathPart[:idx]
	}
	if decodedFrag, err := url.PathUnescape(frag); err == nil {
		frag = decodedFrag
	}
	frag = strings.TrimSpace(frag)
	lineNum := 0
	if m := lineFragRe.FindStringSubmatch(frag); len(m) >= 2 {
		if n, err := strconv.Atoi(m[1]); err == nil && n > 0 {
			lineNum = n
		}
	}

	isFileScheme := strings.HasPrefix(strings.ToLower(pathPart), "file://")
	decodedPath := pathPart
	if isFileScheme {
		u, err := url.Parse(pathPart)
		if err != nil {
			return ResolvedLink{}, fmt.Errorf("无效的本地文件链接: %w", err)
		}
		decodedPath = u.Path
	} else {
		if unescaped, err := url.PathUnescape(pathPart); err == nil {
			decodedPath = unescaped
		}
	}
	decodedPath = strings.TrimSpace(decodedPath)
	if decodedPath == "" {
		return ResolvedLink{}, errors.New("空的文件路径")
	}

	var candidates []string
	seen := make(map[string]struct{})
	addCandidate := func(rel string) {
		rel = strings.TrimSpace(rel)
		if rel == "" {
			return
		}
		clean := path.Clean(filepath.ToSlash(rel))
		if clean == ".." || strings.HasPrefix(clean, "../") {
			return
		}
		if _, ok := seen[clean]; ok {
			return
		}
		seen[clean] = struct{}{}
		candidates = append(candidates, clean)
	}

	if isFileScheme {
		if rel, ok := relInsideRoot(rootDir, decodedPath); ok {
			addCandidate(rel)
		} else if rel, ok := relInsideRoot(repoRoot, decodedPath); ok {
			addCandidate(rel)
		} else {
			return ResolvedLink{}, errors.New("链接路径超出当前项目目录")
		}
	} else if strings.HasPrefix(decodedPath, "/") {
		// Try as an OS absolute path inside rootDir/repoRoot first, then as a repo-root-relative path.
		if rel, ok := relInsideRoot(rootDir, decodedPath); ok {
			addCandidate(rel)
		} else if rel, ok := relInsideRoot(repoRoot, decodedPath); ok {
			addCandidate(rel)
		}
		addCandidate(strings.TrimPrefix(decodedPath, "/"))
	} else {
		// Relative to the directory of currentFile first, then fallback to repo root.
		slashPath := filepath.ToSlash(decodedPath)
		if currentFile != "" {
			curDir := path.Dir(filepath.ToSlash(currentFile))
			if curDir != "" && curDir != "." {
				addCandidate(path.Join(curDir, slashPath))
			}
		}
		addCandidate(slashPath)
	}

	var dirFallback string
	for _, cand := range candidates {
		full, err := safeJoin(rootDir, cand)
		if err != nil {
			continue
		}
		info, statErr := os.Stat(full)
		if statErr == nil {
			if !info.IsDir() {
				return ResolvedLink{
					Path:     cand,
					IsDir:    false,
					Fragment: frag,
					Line:     lineNum,
				}, nil
			}
			for _, idxName := range []string{"README.md", "readme.md", "index.md", "INDEX.md"} {
				idxRel := idxName
				if cand != "." {
					idxRel = path.Join(cand, idxName)
				}
				if idxFull, jErr := safeJoin(rootDir, idxRel); jErr == nil {
					if idxInfo, sErr := os.Stat(idxFull); sErr == nil && !idxInfo.IsDir() {
						return ResolvedLink{
							Path:     idxRel,
							IsDir:    false,
							Fragment: frag,
							Line:     lineNum,
						}, nil
					}
				}
			}
			if dirFallback == "" {
				dirFallback = cand
			}
			continue
		}

		// If the link omits the Markdown extension (e.g. ./guide), try standard Markdown extensions.
		if path.Ext(cand) == "" {
			for _, ext := range []string{".md", ".markdown", ".mdx"} {
				withExt := cand + ext
				if extFull, jErr := safeJoin(rootDir, withExt); jErr == nil {
					if extInfo, sErr := os.Stat(extFull); sErr == nil && !extInfo.IsDir() {
						return ResolvedLink{
							Path:     withExt,
							IsDir:    false,
							Fragment: frag,
							Line:     lineNum,
						}, nil
					}
				}
			}
		}
	}

	if dirFallback != "" {
		return ResolvedLink{
			Path:     dirFallback,
			IsDir:    true,
			Fragment: frag,
		}, nil
	}

	if !isFileScheme {
		if resolved, err := m.ResolveWikiLink(rootDir, strings.TrimPrefix(decodedPath, "/")); err == nil {
			return ResolvedLink{
				Path:     resolved,
				IsDir:    false,
				Fragment: frag,
				Line:     lineNum,
			}, nil
		}
	}

	return ResolvedLink{}, fmt.Errorf("未找到项目内文件：%s", decodedPath)
}

func relInsideRoot(rootDir, absCandidate string) (string, bool) {
	if rootDir == "" || absCandidate == "" {
		return "", false
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", false
	}
	absTarget, err := filepath.Abs(absCandidate)
	if err != nil {
		return "", false
	}
	if rel, ok := strictRel(absRoot, absTarget); ok {
		return rel, true
	}
	if realRoot, err1 := filepath.EvalSymlinks(absRoot); err1 == nil {
		if realTarget, err2 := filepath.EvalSymlinks(absTarget); err2 == nil {
			if rel, ok := strictRel(realRoot, realTarget); ok {
				return rel, true
			}
		}
	}
	return "", false
}

func strictRel(base, target string) (string, bool) {
	rel, err := filepath.Rel(base, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}
