package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	"iris/internal/agent"
	"iris/internal/assetserver"
	"iris/internal/datasource"
	"iris/internal/datasource/gdrive"
	"iris/internal/datasource/notion"
	"iris/internal/fileassoc"
	"iris/internal/gdriveimport"
	"iris/internal/gitcli"
	"iris/internal/i18n"
	"iris/internal/notionimport"
	"iris/internal/updater"
	"iris/internal/workspace"
)

// AgentLog streams stdout/stderr chunks and lifecycle status from a local Agent CLI merge run.
var AgentLog = mygo.NewEvent[agent.LogEvent]("agent:log")

// UpdateState streams auto-updater lifecycle transitions and download progress to the frontend.
var UpdateState = mygo.NewEvent[updater.State]("update:state")

// FileOpened delivers a local file path opened via macOS Finder, Dock drop, or CLI launch.
var FileOpened = mygo.NewEvent[string]("file:opened")

// NotionSync streams Notion sidebar sync transitions and cache updates (with the resulting state).
var NotionSync = mygo.NewEvent[datasource.NotionSyncEvent]("notion:sync")

// GDriveSync streams Google Drive sidebar sync transitions and cache updates (with the resulting state).
var GDriveSync = mygo.NewEvent[datasource.GDriveSyncEvent]("gdrive:sync")

// DefaultAppChanged notifies the frontend when macOS default Markdown app status changes from the native menu.
var DefaultAppChanged = mygo.NewEvent[fileassoc.DefaultAppChangeEvent]("default-app:changed")

// AppService exposes repository, worktree task, file, and Agent merge operations to the frontend.
type AppService struct {
	pluginMu sync.Mutex
	plugins  atomic.Pointer[pluginState]
	wm       *workspace.Manager
	runner   *agent.Runner
	upd      *updater.Manager
	// sources routes external data source calls (Notion, Google Drive) under appCtx.
	sources *datasource.Manager
	// notion mirrors the connected Notion workspace read-only for the sidebar.
	notion *notion.Library
	// gdriveProvider and gdrive mirror authorized Google Drive files read-only for the sidebar.
	gdriveProvider *gdrive.Provider
	gdrive         *gdrive.Library

	appCtx    context.Context
	appCancel context.CancelFunc

	assetMu sync.RWMutex
	assets  *assetserver.Server

	winMu sync.RWMutex
	win   *mygo.Window

	openFileMu       sync.Mutex
	frontendReady    bool
	pendingOpenFiles []string
}

func newAppService() (*AppService, error) {
	wm, err := workspace.NewManager("")
	if err != nil {
		return nil, err
	}
	appCtx, appCancel := context.WithCancel(context.Background())
	svc := &AppService{
		wm:        wm,
		runner:    agent.NewRunner(),
		appCtx:    appCtx,
		appCancel: appCancel,
	}
	svc.sources, svc.notion, svc.gdriveProvider, svc.gdrive, err = newSourceManager(
		appCtx,
		func(ev datasource.NotionSyncEvent) {
			if win := svc.getWindow(); win != nil {
				_ = NotionSync.Emit(win, ev)
			}
		},
		func(ev datasource.GDriveSyncEvent) {
			if win := svc.getWindow(); win != nil {
				_ = GDriveSync.Emit(win, ev)
			}
		},
		func(rootDir, relPath string) (string, error) {
			srv, err := svc.ensureAssetServer()
			if err != nil {
				return "", err
			}
			return srv.URLFor(rootDir, relPath)
		},
		func(scopeDir string) {
			svc.assetMu.RLock()
			srv := svc.assets
			svc.assetMu.RUnlock()
			if srv != nil {
				srv.UnregisterRoot(scopeDir)
			}
		},
	)
	if err != nil {
		appCancel()
		return nil, err
	}
	svc.upd = updater.NewManager(updater.Options{
		OnChange: func(st updater.State) {
			if win := svc.getWindow(); win != nil {
				_ = UpdateState.Emit(win, st)
			}
		},
	})
	return svc, nil
}

// newSourceManager registers the external data source providers and their
// sidebar libraries. OAuth consent pages open through the same external
// browser helper as links.
func newSourceManager(
	appCtx context.Context,
	onNotionSync func(datasource.NotionSyncEvent),
	onGDriveSync func(datasource.GDriveSyncEvent),
	assetURL func(rootDir, relPath string) (string, error),
	onScopeDropped func(scopeDir string),
) (*datasource.Manager, *notion.Library, *gdrive.Provider, *gdrive.Library, error) {
	reg := datasource.NewRegistry()
	openBrowser := func(_ context.Context, authURL string) error {
		return openExternalURL(authURL)
	}
	np := notion.New(notion.Options{OpenStore: openDesktopCredentialStore})
	if err := reg.Register(np); err != nil {
		return nil, nil, nil, nil, err
	}
	nlib, err := notion.NewLibrary(appCtx, np, notion.LibraryOptions{OnChange: onNotionSync})
	if err != nil {
		return nil, nil, nil, nil, err
	}
	gp := gdrive.New(gdrive.Options{OpenStore: openDesktopCredentialStore, OpenBrowser: openBrowser})
	if err := reg.Register(gp); err != nil {
		return nil, nil, nil, nil, err
	}
	glib, err := gdrive.NewLibrary(appCtx, gp, gdrive.LibraryOptions{
		OnChange:       onGDriveSync,
		AssetURL:       assetURL,
		OnScopeDropped: onScopeDropped,
	})
	if err != nil {
		return nil, nil, nil, nil, err
	}
	mgr := datasource.NewManager(appCtx, reg, openBrowser)
	return mgr, nlib, gp, glib, nil
}

// desktopStoreOptions picks the credential store: the private file store under
// ~/.iris/credentials (no Keychain access, so no login-password prompts after
// a rebuild) unless IRIS_CREDENTIAL_STORE=keychain opts in to the Keychain.
func desktopStoreOptions() datasource.StoreOptions {
	return datasource.DesktopStoreOptions(os.Getenv)
}

func openDesktopCredentialStore() (datasource.CredentialStore, error) {
	return datasource.OpenCredentialStore(desktopStoreOptions())
}

func (s *AppService) startBackgroundUpdates() {
	if s.upd != nil {
		s.upd.StartBackgroundLoop(s.appCtx)
	}
}

func (s *AppService) shutdown() {
	if s.upd != nil {
		s.upd.CancelDownload()
	}
	if s.appCancel != nil {
		s.appCancel()
	}
}

func (s *AppService) setWindow(w *mygo.Window) {
	s.winMu.Lock()
	s.win = w
	s.winMu.Unlock()
}

func (s *AppService) getWindow() *mygo.Window {
	s.winMu.RLock()
	defer s.winMu.RUnlock()
	return s.win
}

func (s *AppService) ensureAssetServer() (*assetserver.Server, error) {
	s.assetMu.RLock()
	srv := s.assets
	s.assetMu.RUnlock()
	if srv != nil {
		return srv, nil
	}
	s.assetMu.Lock()
	defer s.assetMu.Unlock()
	if s.assets != nil {
		return s.assets, nil
	}
	started, err := assetserver.Start()
	if err != nil {
		return nil, err
	}
	s.assets = started
	return started, nil
}

// CheckProviders reports local availability of enabled AI providers.
func (s *AppService) CheckProviders() gitcli.ProviderStatus {
	return gitcli.CheckProviders(s.enabledPlugins().providers)
}

// CheckEnv inspects local git and gh availability.
func (s *AppService) CheckEnv() gitcli.EnvStatus {
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	return gitcli.CheckEnv(ctx)
}

// PickRepoFolder opens a native directory picker dialog and returns the selected path (or empty string if cancelled).
func (s *AppService) PickRepoFolder() (string, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:      s.getWindow(),
		Title:       i18n.T("选择知识库文件夹"),
		ButtonLabel: i18n.T("打开文件夹"),
		Directory:   true,
	})
	if err != nil || len(paths) == 0 {
		return "", err
	}
	return paths[0], nil
}

// OpenRepo opens any local folder (Git repository or plain directory).
func (s *AppService) OpenRepo(dir string) (workspace.RepoInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return s.wm.OpenRepo(ctx, dir)
}

// InitRepo initializes a Git repository (branch main + initial baseline commit) inside dir.
func (s *AppService) InitRepo(dir string) (workspace.RepoInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return s.wm.InitRepo(ctx, dir)
}

// SyncRepo refreshes remote changes for the main read-only view.
func (s *AppService) SyncRepo(repoPath string) (workspace.RepoInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return s.wm.SyncRepo(ctx, repoPath)
}

// GetRecentRepos lists recently opened repositories.
func (s *AppService) GetRecentRepos() []workspace.RecentRepo {
	return s.wm.GetRecentRepos()
}

// CreateDemoRepo initializes or opens the built-in sample Git knowledge base.
func (s *AppService) CreateDemoRepo() (workspace.RepoInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return s.wm.CreateDemoRepo(ctx)
}

// ListFiles returns the file tree for rootDir (either main repo or an active worktree).
func (s *AppService) ListFiles(rootDir string) ([]workspace.FileNode, error) {
	return s.wm.ListFiles(rootDir)
}

// ReadFile reads a text/markdown file inside rootDir.
func (s *AppService) ReadFile(rootDir, relPath string) (string, error) {
	return s.wm.ReadFile(rootDir, relPath)
}

// StatFile inspects file extension, size, binary flag, and renderer kind inside rootDir.
func (s *AppService) StatFile(rootDir, relPath string) (workspace.FileStat, error) {
	return s.wm.StatFile(rootDir, relPath)
}

// GetFileURL returns a local loopback URL for natively rendering PDF, HTML (with relative assets), images, and media.
func (s *AppService) GetFileURL(rootDir, relPath string) (string, error) {
	srv, err := s.ensureAssetServer()
	if err != nil {
		return "", err
	}
	return srv.URLFor(rootDir, relPath)
}

// OpenFileExternal opens a file inside rootDir with the system default application.
func (s *AppService) OpenFileExternal(rootDir, relPath string) error {
	full, err := s.wm.ResolveFullPath(rootDir, relPath)
	if err != nil {
		return err
	}
	return mygo.Shell.OpenPath(full)
}

// WriteFile saves changes to relPath inside an active task worktree.
func (s *AppService) WriteFile(worktreePath, relPath, content string) error {
	return s.wm.WriteFile(worktreePath, relPath, content)
}

// CreateFile creates a new file inside an active task worktree.
func (s *AppService) CreateFile(worktreePath, relPath, initialContent string) (string, error) {
	return s.wm.CreateFile(worktreePath, relPath, initialContent)
}

// CreateDir creates a new directory inside an active task worktree.
func (s *AppService) CreateDir(worktreePath, relPath string) (string, error) {
	return s.wm.CreateDir(worktreePath, relPath)
}

// SearchFiles searches filenames and Markdown contents inside rootDir.
func (s *AppService) SearchFiles(rootDir, query string) ([]workspace.SearchHit, error) {
	return s.wm.SearchFiles(rootDir, query)
}

// SearchAll is the global search: files inside rootDir ("" for none) together with
// mounted external documents (Notion pages and Google Drive files) from their local
// caches (titles, breadcrumbs and cached text), ranked as one list. External hits
// carry source ("notion" | "gdrive"), the remote id in sourceId and the breadcrumb
// as path. Not connected or nothing mounted leaves the local results unchanged.
func (s *AppService) SearchAll(ctx context.Context, rootDir, query string) ([]workspace.SearchHit, error) {
	p := s.enabledPlugins()
	var nlib *notion.Library
	if p.notion {
		nlib = s.notion
	}
	var glib *gdrive.Library
	if p.gdrive {
		glib = s.gdrive
	}
	ndocs, nCurrent := notionSearchDocs(ctx, nlib)
	gdocs, gCurrent := gdriveSearchDocs(ctx, glib)
	docs := make([]workspace.ExternalDoc, 0, len(ndocs)+len(gdocs))
	docs = append(docs, ndocs...)
	docs = append(docs, gdocs...)

	hits, err := s.wm.SearchAll(rootDir, docs, query)
	if err != nil {
		return nil, err
	}
	after := s.enabledPlugins()
	hits = dropStaleSourceHits(hits, notionSearchSource, len(ndocs) > 0 && (!after.notion || !nCurrent()))
	hits = dropStaleSourceHits(hits, gdriveSearchSource, len(gdocs) > 0 && (!after.gdrive || !gCurrent()))
	return hits, nil
}

// External search source tags.
const (
	notionSearchSource = "notion"
	gdriveSearchSource = "gdrive"
)

// notionSearchDocs adapts the mounted Notion pages for workspace.SearchAll; current reports
// whether the connection they were listed under is still the active one.
func notionSearchDocs(ctx context.Context, lib *notion.Library) ([]workspace.ExternalDoc, func() bool) {
	if lib == nil {
		return nil, func() bool { return true }
	}
	pages, current := lib.SearchDocs(ctx)
	docs := make([]workspace.ExternalDoc, 0, len(pages))
	for _, p := range pages {
		docs = append(docs, workspace.ExternalDoc{
			Source: notionSearchSource,
			ID:     p.ID,
			Name:   p.Title,
			Dir:    strings.Join(p.Path, "/"),
			Load:   p.Load,
		})
	}
	return docs, current
}

// gdriveSearchDocs adapts the mounted Google Drive files for workspace.SearchAll.
func gdriveSearchDocs(ctx context.Context, lib *gdrive.Library) ([]workspace.ExternalDoc, func() bool) {
	if lib == nil {
		return nil, func() bool { return true }
	}
	files, current := lib.SearchDocs(ctx)
	docs := make([]workspace.ExternalDoc, 0, len(files))
	for _, f := range files {
		docs = append(docs, workspace.ExternalDoc{
			Source: gdriveSearchSource,
			ID:     f.ID,
			Name:   f.Title,
			Dir:    strings.Join(f.Path, "/"),
			Load:   f.Load,
		})
	}
	return docs, current
}

// dropStaleSourceHits removes every hit from source when its connection changed
// during the search, so documents of a previous account never show up.
func dropStaleSourceHits(hits []workspace.SearchHit, source string, stale bool) []workspace.SearchHit {
	if !stale {
		return hits
	}
	out := hits[:0]
	for _, h := range hits {
		if h.Source != source {
			out = append(out, h)
		}
	}
	return out
}

// dropStaleNotionHits is kept as a helper wrapper for existing tests.
func dropStaleNotionHits(hits []workspace.SearchHit, stale bool) []workspace.SearchHit {
	return dropStaleSourceHits(hits, notionSearchSource, stale)
}

// ResolveWikiLink resolves [[Target]] links to a file path inside rootDir.
func (s *AppService) ResolveWikiLink(rootDir, target string) (string, error) {
	return s.wm.ResolveWikiLink(rootDir, target)
}

// ResolveLocalLink resolves relative, repo-root, or in-repo file:// links inside rootDir.
func (s *AppService) ResolveLocalLink(rootDir, repoRoot, currentFile, href string) (workspace.ResolvedLink, error) {
	return s.wm.ResolveLocalLink(rootDir, repoRoot, currentFile, href)
}

// ListTasks returns all user Tasks and external Agent worktrees for repoPath.
func (s *AppService) ListTasks(repoPath string) ([]workspace.TaskInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return s.wm.ListTasks(ctx, repoPath)
}

// CreateTask spawns a fresh isolated Git worktree abstracted as a Task.
func (s *AppService) CreateTask(repoPath, title string) (workspace.TaskInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return s.wm.CreateTask(ctx, repoPath, title)
}

// GetTaskDiff returns a unified diff for a file (or all files when relPath is empty) in a worktree.
func (s *AppService) GetTaskDiff(worktreePath, baseBranch, relPath string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return gitcli.WorktreeDiff(ctx, worktreePath, baseBranch, relPath)
}

// GetRepoHistory lists the newest commits of the checkout at rootDir. baseBranch is the branch a
// draft started from ("" for the main version) and decides which commits are marked unshared.
func (s *AppService) GetRepoHistory(ctx context.Context, rootDir, baseBranch string, limit int) (gitcli.CommitPage, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return gitcli.RepoHistory(ctx, rootDir, baseBranch, limit)
}

// GetFileHistory lists the newest commits that changed relPath, following renames.
func (s *AppService) GetFileHistory(ctx context.Context, rootDir, relPath, baseBranch string, limit int) (gitcli.CommitPage, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return gitcli.FileHistory(ctx, rootDir, relPath, baseBranch, limit)
}

// GetLineHistory lists the commits that changed lines startLine..endLine (1-based, inclusive) of
// relPath as it is on disk, each with the diff of just those lines.
func (s *AppService) GetLineHistory(ctx context.Context, rootDir, relPath string, startLine, endLine, limit int) (gitcli.LineHistory, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return gitcli.GetLineHistory(ctx, rootDir, relPath, startLine, endLine, limit)
}

// GetCommitDetail returns a commit's message and changed files (merges against their first parent).
func (s *AppService) GetCommitDetail(ctx context.Context, rootDir, sha string) (gitcli.CommitDetail, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return gitcli.GetCommitDetail(ctx, rootDir, sha)
}

// GetCommitDiff returns the unified diff of one file in a commit; oldPath is its path before a rename.
// An empty sha returns the file's uncommitted changes.
func (s *AppService) GetCommitDiff(ctx context.Context, rootDir, sha, relPath, oldPath string) (gitcli.CommitDiff, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return gitcli.GetCommitDiff(ctx, rootDir, sha, relPath, oldPath)
}

// SubmitTask commits worktree changes, pushes & creates a GitHub PR (if remote exists), and builds the Agent Merge Prompt.
func (s *AppService) SubmitTask(repoPath, taskID, title, note string) (workspace.SubmitResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	return s.wm.SubmitTask(ctx, repoPath, taskID, title, note)
}

// GenerateMergePrompt returns an up-to-date structured Merge Prompt for taskID.
func (s *AppService) GenerateMergePrompt(repoPath, taskID string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return s.wm.GenerateMergePrompt(ctx, repoPath, taskID)
}

// DiscardTask deletes a user-managed worktree and its local branch.
func (s *AppService) DiscardTask(repoPath, taskID string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return s.wm.DiscardTask(ctx, repoPath, taskID)
}

// ReconcileTasks refreshes GitHub PR statuses for submitted tasks.
func (s *AppService) ReconcileTasks(repoPath string) ([]workspace.TaskInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return s.wm.ReconcileTasks(ctx, repoPath)
}

// GetWorktreeStatuses inspects all Git worktrees (user drafts, external Agent worktrees, and prunable entries)
// and computes their lifecycle progress bar states, optionally batch-refreshing GitHub PR statuses.
func (s *AppService) GetWorktreeStatuses(repoPath string, refreshRemote bool) (workspace.WorktreeStatusReport, error) {
	timeout := 15 * time.Second
	if refreshRemote {
		timeout = 30 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return s.wm.GetWorktreeStatuses(ctx, repoPath, refreshRemote)
}

// CleanupWorktree safely removes a worktree (and optionally its local branch), refusing active Agent directories.
func (s *AppService) CleanupWorktree(repoPath, worktreePath, branchName string, allowExternal, deleteBranch, force bool) error {
	if s.runner != nil && s.runner.HasActiveWorkDir(worktreePath) {
		return errors.New(i18n.T("当前文件夹中有 AI 任务正在运行。请先停止任务，再清理草稿。"))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return s.wm.CleanupWorktree(ctx, repoPath, worktreePath, branchName, allowExternal, deleteBranch, force)
}

// CleanupWorktreesBatch cleans multiple worktrees and reports per-item outcomes.
func (s *AppService) CleanupWorktreesBatch(repoPath string, items []workspace.CleanupItem) (workspace.BatchCleanupResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	var runnable []workspace.CleanupItem
	var skipped []workspace.CleanupItemResult
	for _, it := range items {
		if s.runner != nil && s.runner.HasActiveWorkDir(it.WorktreePath) {
			skipped = append(skipped, workspace.CleanupItemResult{
				WorktreePath: it.WorktreePath,
				Branch:       it.Branch,
				Success:      false,
				Error:        i18n.T("当前文件夹中有 AI 任务正在运行，已跳过清理。"),
			})
			continue
		}
		runnable = append(runnable, it)
	}
	res, err := s.wm.CleanupWorktreesBatch(ctx, repoPath, runnable)
	if err != nil {
		return res, err
	}
	res.FailedCount += len(skipped)
	res.Results = append(res.Results, skipped...)
	return res, nil
}

// GetMainBranchStatus inspects uncommitted changes and unpushed commits on the main branch.
func (s *AppService) GetMainBranchStatus(repoPath string) (workspace.MainBranchStatus, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return s.wm.GetMainBranchStatus(ctx, repoPath)
}

// CommitMain commits uncommitted changes directly on the main branch and optionally pushes to origin.
func (s *AppService) CommitMain(repoPath, message string, push bool) (workspace.CommitMainResult, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	return s.wm.CommitMain(ctx, repoPath, message, push)
}

// DiscardMainChanges reverts all uncommitted changes on the main branch without deleting the repository.
func (s *AppService) DiscardMainChanges(repoPath string) (workspace.MainBranchStatus, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return s.wm.DiscardMainChanges(ctx, repoPath)
}

// MoveMainChangesToDraft moves uncommitted main-branch changes into a fresh isolated draft worktree.
func (s *AppService) MoveMainChangesToDraft(repoPath, title string) (workspace.TaskInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	return s.wm.MoveMainChangesToDraft(ctx, repoPath, title)
}

// RunMergeAgent launches a local AI Agent CLI (agy, claude, codex, gemini) to execute the merge prompt.
func (s *AppService) RunMergeAgent(taskID, runnerName, workDir, prompt string) error {
	if !s.enabledPlugins().providers[runnerName] {
		return errPluginDisabled
	}
	if workDir == "" || prompt == "" {
		return errors.New(i18n.T("缺少任务目录或合并指令"))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	repoRoot, _ := gitcli.MainRepoRoot(ctx, workDir)
	cancel()
	var opts agent.RunOptions
	if repoRoot != "" {
		opts.ExtraDirs = []string{repoRoot}
		opts.Verify = func(ctx context.Context) agent.VerifyResult {
			res, err := s.wm.VerifyTaskMerged(ctx, repoRoot, taskID)
			if err != nil {
				return agent.VerifyResult{Message: fmt.Sprintf(i18n.T("Agent 任务已结束，无法验证合并结果：%v"), err)}
			}
			return agent.VerifyResult{OK: res.Merged, Message: res.Message}
		}
	}
	return s.runner.StartWithOptions(taskID, "merge", runnerName, workDir, prompt, opts, func(ev agent.LogEvent) {
		if win := s.getWindow(); win != nil {
			_ = AgentLog.Emit(win, ev)
		}
	})
}

// RunEditAgent launches a local AI Agent CLI (e.g. agy, claude, codex) to edit files inside a Task worktree or main branch.
func (s *AppService) RunEditAgent(taskID, runnerName, workDir, taskTitle, activeFile, instruction string) error {
	return s.runEditAgent(taskID, runnerName, workDir, taskTitle, activeFile, nil, instruction)
}

// RunEditAgentWithFocus is RunEditAgent for several documents read together
// (continuous reading): the prompt names the focus files, relative to workDir
// in file tree order, instead of a single current document.
func (s *AppService) RunEditAgentWithFocus(taskID, runnerName, workDir, taskTitle string, focusFiles []string, instruction string) error {
	return s.runEditAgent(taskID, runnerName, workDir, taskTitle, "", focusFiles, instruction)
}

func (s *AppService) runEditAgent(taskID, runnerName, workDir, taskTitle, activeFile string, focusFiles []string, instruction string) error {
	if !s.enabledPlugins().providers[runnerName] {
		return errPluginDisabled
	}
	if workDir == "" {
		return errors.New(i18n.T("缺少工作目录"))
	}
	if instruction == "" {
		return errors.New(i18n.T("请输入编辑指令"))
	}
	prompt := agent.BuildEditPrompt(agent.EditPromptInput{
		WorktreePath: workDir,
		TaskTitle:    taskTitle,
		ActiveFile:   activeFile,
		Instruction:  instruction,
		IsMainBranch: taskID == "__main__",
		FocusFiles:   focusFiles,
	})
	return s.runner.Start(taskID, "edit", runnerName, workDir, prompt, func(ev agent.LogEvent) {
		if win := s.getWindow(); win != nil {
			_ = AgentLog.Emit(win, ev)
		}
	})
}

// IngestResult is returned by IngestToProject once the inbox agent has started.
type IngestResult struct {
	Task    workspace.TaskInfo `json:"task"`
	BatchID string             `json:"batchId"`
	Items   []string           `json:"items"`
	URLs    []string           `json:"urls"`
	Skipped []string           `json:"skipped"`
}

// IngestToProject is the global inbox agent: it creates a fresh isolated draft, stages the dropped
// or pasted material (files, folders, links, text) inside it, and launches a local Agent CLI that
// decides where everything belongs. Iris then applies the Agent's move plan; anything unplaced
// lands in inbox/. Progress streams as "edit" AgentLog events for the new draft's task ID.
func (s *AppService) IngestToProject(repoPath, runnerName string, input workspace.IngestInput) (IngestResult, error) {
	if !s.enabledPlugins().providers[runnerName] {
		return IngestResult{}, errPluginDisabled
	}
	if input.IsEmpty() {
		return IngestResult{}, errors.New(i18n.T("请添加需要整理的资料"))
	}
	if gitcli.LookBinary(runnerName) == "" {
		return IngestResult{}, fmt.Errorf(i18n.T("未检测到 `%s` 命令行工具。请安装该工具或选择其他 Agent。"), runnerName)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	task, err := s.wm.CreateTask(ctx, repoPath, ingestTitle(input))
	cancel()
	if err != nil {
		return IngestResult{}, err
	}

	batch, err := s.wm.StageInbox(task.WorktreePath, input)
	if err != nil {
		dctx, dcancel := context.WithTimeout(context.Background(), 15*time.Second)
		_ = s.wm.DiscardTask(dctx, repoPath, task.ID)
		dcancel()
		return IngestResult{}, err
	}

	prompt := agent.BuildIngestPrompt(agent.IngestPromptInput{
		WorktreePath: task.WorktreePath,
		BatchDir:     batch.Dir,
		PlanPath:     batch.PlanPath(),
		FallbackDir:  workspace.InboxFallbackDir,
		Items:        batch.Items,
		URLs:         batch.URLs,
		Note:         input.Note,
	})

	// The plan is applied exactly once: after the CLI exits (Verify), or when the run is stopped
	// or fails to start, so staged files always end up somewhere visible.
	var once sync.Once
	var applied workspace.InboxApplyResult
	var applyErr error
	apply := func() {
		once.Do(func() { applied, applyErr = s.wm.ApplyInboxPlan(task.WorktreePath, batch.ID) })
	}

	opts := agent.RunOptions{
		AllowWebFetch: len(batch.URLs) > 0,
		StartMessage:  fmt.Sprintf(i18n.T("%s 已启动，正在分析 %d 个文件和 %d 个链接…\n"), runnerName, len(batch.Items), len(batch.URLs)),
		VerifyMessage: i18n.T("\n正在按导入方案移动文件…\n"),
		Verify: func(context.Context) agent.VerifyResult {
			apply()
			if applyErr != nil {
				return agent.VerifyResult{Message: fmt.Sprintf(i18n.T("移动文件失败：%v"), applyErr)}
			}
			return agent.VerifyResult{OK: true, Message: describeInboxResult(applied)}
		},
	}
	emit := func(ev agent.LogEvent) {
		if ev.Status == "stopped" || ev.StartFailed {
			apply()
			ev.Chunk += fmt.Sprintf(i18n.T("暂存文件已保留在 %s/ 目录中。\n"), workspace.InboxFallbackDir)
		}
		if win := s.getWindow(); win != nil {
			_ = AgentLog.Emit(win, ev)
		}
	}
	if err := s.runner.StartWithOptions(task.ID, "edit", runnerName, task.WorktreePath, prompt, opts, emit); err != nil {
		dctx, dcancel := context.WithTimeout(context.Background(), 15*time.Second)
		_ = s.wm.DiscardTask(dctx, repoPath, task.ID)
		dcancel()
		return IngestResult{}, err
	}

	return IngestResult{Task: task, BatchID: batch.ID, Items: batch.Items, URLs: batch.URLs, Skipped: batch.Skipped}, nil
}

func ingestTitle(in workspace.IngestInput) string {
	var first string
	switch {
	case len(in.Paths) > 0:
		first = filepath.Base(in.Paths[0])
	case len(in.Blobs) > 0:
		first = in.Blobs[0].Name
	case len(in.URLs) > 0:
		if u, err := url.Parse(strings.TrimSpace(in.URLs[0])); err == nil && u.Host != "" {
			first = u.Host
		}
	}
	total := len(in.Paths) + len(in.Blobs) + len(in.URLs)
	for _, t := range in.Texts {
		if strings.TrimSpace(t) != "" {
			total++
		}
	}
	if first == "" {
		return i18n.T("导入资料：粘贴的文本")
	}
	if r := []rune(first); len(r) > 24 {
		first = string(r[:24]) + "…"
	}
	if total > 1 {
		return fmt.Sprintf(i18n.T("导入资料：%s 等 %d 项"), first, total)
	}
	return i18n.T("导入资料：") + first
}

func describeInboxResult(r workspace.InboxApplyResult) string {
	var b strings.Builder
	b.WriteString(i18n.T("资料导入已完成。"))
	if r.Summary != "" {
		b.WriteString(r.Summary)
	}
	b.WriteString("\n")
	for _, mv := range r.Placed {
		fmt.Fprintf(&b, "  ✓ %s\n", mv.To)
	}
	if n := len(r.Consumed); n > 0 {
		fmt.Fprintf(&b, i18n.T("  ✓ 已将 %d 段粘贴文本整理为笔记\n"), n)
	}
	if !r.HadPlan && len(r.Leftovers) > 0 {
		fmt.Fprintf(&b, i18n.T("Agent 未提供移动方案。原始文件已保存至 %s/ 目录。\n"), workspace.InboxFallbackDir)
	}
	for _, l := range r.Leftovers {
		fmt.Fprintf(&b, i18n.T("  • %s（待确认存放位置）\n"), l)
	}
	for _, rej := range r.Rejected {
		fmt.Fprintf(&b, i18n.T("  ! 已忽略：%s\n"), rej)
	}
	b.WriteString(i18n.T("所有变更均已保存至独立草稿。请在提交前检查变更。"))
	return b.String()
}

// StopMergeAgent cancels an active Agent CLI run for taskID (mode: "merge", "edit", "session", or "" for all).
func (s *AppService) StopMergeAgent(taskID, mode string) bool {
	return s.runner.Stop(taskID, mode)
}

// ListAgentSessions discovers local agy, claude, and codex CLI sessions related to repoPath and its Git worktrees.
// Sessions bound to an active Git worktree are prioritized first.
func (s *AppService) ListAgentSessions(repoPath string) ([]agent.AgentSession, error) {
	enabled := s.enabledPlugins().providers
	if len(enabled) == 0 {
		return []agent.AgentSession{}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	refs, _ := s.wm.ListWorktreeRefs(ctx, repoPath)
	return agent.DiscoverSessions(ctx, repoPath, refs, agent.DiscoverOptions{Enabled: enabled}), nil
}

// GetSessionMessages loads the most recent cleaned user/assistant messages for a discovered Agent session.
func (s *AppService) GetSessionMessages(agentName, sessionID, workDir string, limit int) ([]agent.SessionMessage, error) {
	if !s.enabledPlugins().providers[agentName] {
		return nil, errPluginDisabled
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	return agent.ReadSessionMessages(ctx, agentName, sessionID, workDir, limit, agent.DiscoverOptions{})
}

// ResumeAgentSession continues an existing local Agent CLI session (agy, claude, codex, gemini) with a follow-up message.
func (s *AppService) ResumeAgentSession(sessionKey, agentName, sessionID, workDir, message string) error {
	if !s.enabledPlugins().providers[agentName] {
		return errPluginDisabled
	}
	if workDir == "" {
		return errors.New(i18n.T("缺少会话工作目录"))
	}
	if sessionID == "" {
		return errors.New(i18n.T("缺少会话 ID"))
	}
	return s.runner.ResumeSession(sessionKey, agentName, sessionID, workDir, message, func(ev agent.LogEvent) {
		if win := s.getWindow(); win != nil {
			_ = AgentLog.Emit(win, ev)
		}
	})
}

// ResumeAgentSessionWithFocus is ResumeAgentSession for a follow-up sent while
// several documents are read together: the message names the focus files first.
func (s *AppService) ResumeAgentSessionWithFocus(sessionKey, agentName, sessionID, workDir, message string, focusFiles []string) error {
	return s.ResumeAgentSession(sessionKey, agentName, sessionID, workDir, agent.WithFocusFiles(message, focusFiles))
}

// StopAgentSession cancels an active resumed Agent session turn.
func (s *AppService) StopAgentSession(sessionKey string) bool {
	return s.runner.Stop(sessionKey, "session")
}

// GetSourceAuthStatus reports whether an external data source (e.g. "notion", "gdrive") is connected,
// through which driver, and what that driver can and cannot do. Credentials are never returned.
func (s *AppService) GetSourceAuthStatus(ctx context.Context, provider string) (datasource.AuthInfo, error) {
	if !s.sourcePluginEnabled(provider) {
		return datasource.AuthInfo{}, errPluginDisabled
	}
	return s.sources.AuthStatus(ctx, provider)
}

// ConnectSource connects an external data source. mode "mcp-oauth" / "google-picker" / "google-oauth"
// opens the browser sign-in and waits for it (CancelSourceAuth stops it); mode "rest-token"
// validates and stores token securely. Tokens are never logged or returned.
func (s *AppService) ConnectSource(ctx context.Context, provider, mode, token string) (datasource.AuthInfo, error) {
	if !s.sourcePluginEnabled(provider) {
		return datasource.AuthInfo{}, errPluginDisabled
	}
	info, err := s.sources.Connect(ctx, provider, mode, token)
	if err == nil {
		switch provider {
		case notion.ProviderID:
			if s.notion != nil {
				// Adopt the new account's cache and sync it right away.
				go s.notion.OnConnected()
			}
		case gdrive.ProviderID:
			if s.gdrive != nil {
				// Adopt the new account's cache, mount OnePick files, and sync.
				go s.gdrive.OnConnected()
			}
		}
	}
	return info, err
}

// DisconnectSource revokes (where supported) and deletes the source's stored credentials.
// It also stops the background sync and deletes the local page/blob cache.
func (s *AppService) DisconnectSource(ctx context.Context, provider string) (datasource.DisconnectResult, error) {
	if !s.sourcePluginEnabled(provider) {
		return datasource.DisconnectResult{}, errPluginDisabled
	}
	res, err := s.sources.Disconnect(ctx, provider)
	if err == nil {
		switch provider {
		case notion.ProviderID:
			if s.notion != nil {
				s.notion.OnDisconnected()
			}
		case gdrive.ProviderID:
			if s.gdrive != nil {
				s.gdrive.OnDisconnected()
			}
		}
	}
	return res, err
}

// CancelSourceAuth stops a pending browser sign-in. It reports whether one was running.
func (s *AppService) CancelSourceAuth(provider string) bool {
	return s.sources.CancelAuth(provider)
}

// SearchRemoteSource searches items of a connected source. A newer search
// for the same source cancels this one.
func (s *AppService) SearchRemoteSource(ctx context.Context, provider, query string) ([]datasource.RemoteItem, error) {
	if !s.sourcePluginEnabled(provider) {
		return nil, errPluginDisabled
	}
	return s.sources.Search(ctx, provider, query)
}

// InspectRemoteTree previews the subtree under rootID (an id or link) down to maxDepth levels
// (default 6, at most 150 nodes), reporting truncation and inaccessible nodes.
func (s *AppService) InspectRemoteTree(ctx context.Context, provider, rootID string, maxDepth int) (datasource.RemoteTree, error) {
	if !s.sourcePluginEnabled(provider) {
		return datasource.RemoteTree{}, errPluginDisabled
	}
	return s.sources.InspectTree(ctx, provider, rootID, maxDepth)
}

// GetNotionSidebarState returns the Notion sidebar tree from the local cache (no network):
// connection, sync status, root ids and every cached node.
func (s *AppService) GetNotionSidebarState(ctx context.Context) (datasource.NotionSidebarState, error) {
	if !s.enabledPlugins().notion {
		return datasource.NotionSidebarState{}, errPluginDisabled
	}
	return s.notion.State(ctx)
}

// ExpandNotionNode loads a page's immediate children once (later expansions come from the
// cache, which the background sync keeps fresh) and returns the updated sidebar state.
func (s *AppService) ExpandNotionNode(ctx context.Context, pageID string) (datasource.NotionSidebarState, error) {
	if !s.enabledPlugins().notion {
		return datasource.NotionSidebarState{}, errPluginDisabled
	}
	return s.notion.Expand(ctx, pageID)
}

// ReadNotionPage returns a Notion page as Markdown for the read-only reader: the cached copy
// unless forceRefresh is set (or nothing is cached yet), otherwise a fresh fetch that is cached.
func (s *AppService) ReadNotionPage(ctx context.Context, pageID string, forceRefresh bool) (datasource.NotionPage, error) {
	if !s.enabledPlugins().notion {
		return datasource.NotionPage{}, errPluginDisabled
	}
	return s.notion.Read(ctx, pageID, forceRefresh)
}

// SyncNotionNow runs an incremental Notion sync now (joining one already running) and returns
// the resulting sidebar state; sync failures are reported in its lastError.
func (s *AppService) SyncNotionNow(ctx context.Context) (datasource.NotionSidebarState, error) {
	if !s.enabledPlugins().notion {
		return datasource.NotionSidebarState{}, errPluginDisabled
	}
	return s.notion.SyncNow(ctx)
}

// SetNotionMounts replaces what the Notion sidebar shows: pages (with their subpages), whole
// databases (their entries), or single database entries. Unmounted content is removed from
// the local cache; new mounts sync right away.
func (s *AppService) SetNotionMounts(ctx context.Context, mounts []datasource.NotionMount) (datasource.NotionSidebarState, error) {
	if !s.enabledPlugins().notion {
		return datasource.NotionSidebarState{}, errPluginDisabled
	}
	return s.notion.SetMounts(ctx, mounts)
}

// BrowseNotion lists pages and databases to mount: matches for query, or (empty query) the
// user's favorite, private and recent pages plus databases. Entries of a database carry parentId.
func (s *AppService) BrowseNotion(ctx context.Context, query string) ([]datasource.RemoteItem, error) {
	if !s.enabledPlugins().notion {
		return nil, errPluginDisabled
	}
	return s.notion.Browse(ctx, query)
}

// ListNotionDatabaseEntries lists the pages of a Notion database, to mount single entries.
func (s *AppService) ListNotionDatabaseEntries(ctx context.Context, databaseID string) ([]datasource.RemoteItem, error) {
	if !s.enabledPlugins().notion {
		return nil, errPluginDisabled
	}
	return s.notion.DatabaseEntries(ctx, databaseID)
}

// ImportNotionToRepo imports a Notion page (optionally with its subpages, at most 5 levels and 50
// pages) or the entries of a database as Markdown files into rootDir, the draft worktree or
// editable main checkout the UI chose. Pages are read fresh from Notion before anything is
// written; images are optionally downloaded into <targetDir>/assets/ from public hosts only.
func (s *AppService) ImportNotionToRepo(ctx context.Context, rootDir string, req notionimport.ImportRequest) (notionimport.ImportResult, error) {
	if !s.enabledPlugins().notion {
		return notionimport.ImportResult{}, errPluginDisabled
	}
	if s.notion == nil {
		return notionimport.ImportResult{}, errors.New(i18n.T("Notion 未连接"))
	}
	return notionimport.Import(ctx, notionImportSource{s.notion}, rootDir, req, notionimport.Options{})
}

// notionImportSource reads import nodes from the Notion library.
type notionImportSource struct{ lib *notion.Library }

func (s notionImportSource) Fetch(ctx context.Context, id string) (notionimport.Node, error) {
	n, err := s.lib.ExportNode(ctx, id)
	if err != nil {
		if notion.IsInaccessible(err) {
			return notionimport.Node{}, fmt.Errorf("%w: %w", notionimport.ErrInaccessible, err)
		}
		return notionimport.Node{}, err
	}
	out := notionimport.Node{ID: n.ID, Title: n.Title, Kind: n.Kind, URL: n.URL, Markdown: n.Markdown, Truncated: n.Truncated}
	for _, c := range n.Children {
		out.Children = append(out.Children, notionimport.Ref{ID: c.ID, Kind: c.Kind, Title: c.Title})
	}
	return out, nil
}

// ---- Google Drive bindings ----

// GetGDriveOAuthClientStatus reports whether a Google Desktop OAuth client is configured
// (built-in, env, or custom) without ever returning secrets.
func (s *AppService) GetGDriveOAuthClientStatus(ctx context.Context) (datasource.GDriveOAuthClientStatus, error) {
	if !s.enabledPlugins().gdrive {
		return datasource.GDriveOAuthClientStatus{}, errPluginDisabled
	}
	return s.gdriveProvider.OAuthClientStatus(ctx)
}

// ConfigureGDriveOAuthClient saves a custom Google Desktop OAuth client from credentials.json
// or explicit Client ID + Client Secret into the private credential store.
func (s *AppService) ConfigureGDriveOAuthClient(ctx context.Context, rawJSON, clientID, clientSecret string) (datasource.GDriveOAuthClientStatus, error) {
	if !s.enabledPlugins().gdrive {
		return datasource.GDriveOAuthClientStatus{}, errPluginDisabled
	}
	return s.gdriveProvider.ConfigureOAuthClient(ctx, rawJSON, clientID, clientSecret)
}

// ClearGDriveOAuthClient deletes any user-configured custom Google OAuth client.
func (s *AppService) ClearGDriveOAuthClient(ctx context.Context) (datasource.GDriveOAuthClientStatus, error) {
	if !s.enabledPlugins().gdrive {
		return datasource.GDriveOAuthClientStatus{}, errPluginDisabled
	}
	return s.gdriveProvider.ClearOAuthClient(ctx)
}

// PickGDriveFiles opens Google's Desktop OnePick OAuth flow in the browser to authorize and
// mount additional files additively into the Google Drive sidebar.
func (s *AppService) PickGDriveFiles(ctx context.Context) (datasource.GDriveSidebarState, error) {
	if !s.enabledPlugins().gdrive {
		return datasource.GDriveSidebarState{}, errPluginDisabled
	}
	ids, err := s.gdriveProvider.PickFiles(ctx)
	if err != nil {
		return datasource.GDriveSidebarState{}, err
	}
	return s.gdrive.AddPickedMounts(ctx, ids)
}

// GetGDriveSidebarState returns the Google Drive sidebar tree from local cache (no network).
func (s *AppService) GetGDriveSidebarState(ctx context.Context) (datasource.GDriveSidebarState, error) {
	if !s.enabledPlugins().gdrive {
		return datasource.GDriveSidebarState{}, errPluginDisabled
	}
	return s.gdrive.State(ctx)
}

// ExpandGDriveFolder loads a folder's immediate children once and caches them locally.
func (s *AppService) ExpandGDriveFolder(ctx context.Context, folderID string) (datasource.GDriveSidebarState, error) {
	if !s.enabledPlugins().gdrive {
		return datasource.GDriveSidebarState{}, errPluginDisabled
	}
	return s.gdrive.Expand(ctx, folderID)
}

// ReadGDriveFile returns a Google Drive file for the read-only viewer (Markdown, CSV, code,
// or a loopback assetserver URL for PDF/Slides/images/media/HTML).
func (s *AppService) ReadGDriveFile(ctx context.Context, fileID string, forceRefresh bool) (datasource.GDriveFile, error) {
	if !s.enabledPlugins().gdrive {
		return datasource.GDriveFile{}, errPluginDisabled
	}
	return s.gdrive.Read(ctx, fileID, forceRefresh)
}

// SyncGDriveNow runs an incremental Google Drive sync now via Changes API and returns the state.
func (s *AppService) SyncGDriveNow(ctx context.Context) (datasource.GDriveSidebarState, error) {
	if !s.enabledPlugins().gdrive {
		return datasource.GDriveSidebarState{}, errPluginDisabled
	}
	return s.gdrive.SyncNow(ctx)
}

// SetGDriveMounts replaces the mounted Google Drive files/folders in the sidebar.
func (s *AppService) SetGDriveMounts(ctx context.Context, mounts []datasource.GDriveMount) (datasource.GDriveSidebarState, error) {
	if !s.enabledPlugins().gdrive {
		return datasource.GDriveSidebarState{}, errPluginDisabled
	}
	return s.gdrive.SetMounts(ctx, mounts)
}

// BrowseGDrive lists Google Drive files, folders, or shared drives for the mount picker.
func (s *AppService) BrowseGDrive(ctx context.Context, browseScope, parentID, query, mimeFilter string) ([]datasource.GDriveBrowseItem, error) {
	if !s.enabledPlugins().gdrive {
		return nil, errPluginDisabled
	}
	return s.gdrive.Browse(ctx, browseScope, parentID, query, mimeFilter)
}

// ImportGDriveToRepo imports a Google Drive file or folder into rootDir atomically.
func (s *AppService) ImportGDriveToRepo(ctx context.Context, rootDir string, req gdriveimport.GDriveImportRequest) (gdriveimport.GDriveImportResult, error) {
	if !s.enabledPlugins().gdrive {
		return gdriveimport.GDriveImportResult{}, errPluginDisabled
	}
	if s.gdrive == nil {
		return gdriveimport.GDriveImportResult{}, errors.New(i18n.T("Google Drive 未连接"))
	}
	return gdriveimport.Import(ctx, gdriveImportSource{s.gdrive}, rootDir, req, gdriveimport.Options{})
}

type gdriveImportSource struct{ lib *gdrive.Library }

func (s gdriveImportSource) Fetch(ctx context.Context, id string) (gdriveimport.Node, error) {
	n, err := s.lib.ExportNode(ctx, id)
	if err != nil {
		if gdrive.IsInaccessible(err) {
			return gdriveimport.Node{}, fmt.Errorf("%w: %w", gdriveimport.ErrInaccessible, err)
		}
		return gdriveimport.Node{}, err
	}
	out := gdriveimport.Node{
		ID:         n.ID,
		Title:      n.Title,
		Kind:       n.Kind,
		MimeType:   n.MimeType,
		URL:        n.URL,
		Extension:  n.Extension,
		IsMarkdown: n.IsMarkdown,
		Markdown:   n.Markdown,
		RawBytes:   n.RawBytes,
		Truncated:  n.Truncated,
	}
	for _, c := range n.Children {
		out.Children = append(out.Children, gdriveimport.Ref{ID: c.ID, Kind: c.Kind, Title: c.Title})
	}
	return out, nil
}

// CopyText copies text to the native system clipboard.
func (s *AppService) CopyText(text string) {
	mygo.Clipboard.WriteText(text)
}

// OpenExternalURL opens a URL (e.g. a link in Markdown or a GitHub PR) in Google Chrome on macOS
// (falling back to the system default browser if Chrome is unavailable).
func (s *AppService) OpenExternalURL(rawURL string) error {
	if s.isAssetURL(rawURL) {
		return errors.New(i18n.T("无法在外部打开本地预览"))
	}
	return openExternalURL(rawURL)
}

// isAssetURL reports whether rawURL points at the local asset server. Its URLs
// carry the session token, so a previewed page must not get them opened outside
// the sandboxed preview.
func (s *AppService) isAssetURL(rawURL string) bool {
	u, err := parseExternalURL(rawURL)
	if err != nil {
		return false
	}
	s.assetMu.RLock()
	defer s.assetMu.RUnlock()
	return s.assets.Owns(u)
}

func parseExternalURL(rawURL string) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, errors.New(i18n.T("链接地址不能为空"))
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf(i18n.T("链接地址无效：%w"), err)
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "http", "https":
		if u.Host == "" {
			return nil, errors.New(i18n.T("网页链接无效"))
		}
	case "mailto":
		if u.Opaque == "" && u.Path == "" {
			return nil, errors.New(i18n.T("电子邮件链接无效"))
		}
	default:
		return nil, fmt.Errorf(i18n.T("不支持此链接协议：%s"), u.Scheme)
	}
	return u, nil
}

func openInChromeDarwin(targetURL string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "/usr/bin/open", "-b", "com.google.Chrome", "-u", targetURL).Run()
}

func openExternalURL(rawURL string) error {
	u, err := parseExternalURL(rawURL)
	if err != nil {
		return err
	}
	target := u.String()
	scheme := strings.ToLower(u.Scheme)
	if runtime.GOOS == "darwin" && (scheme == "http" || scheme == "https") {
		if err := openInChromeDarwin(target); err == nil {
			return nil
		}
	}
	return mygo.Shell.OpenExternal(target)
}

func shouldInterceptNavigation(rawURL string, userInitiated, isDev bool) (string, bool) {
	if !userInitiated {
		return "", false
	}
	u, err := parseExternalURL(rawURL)
	if err != nil {
		return "", false
	}
	if isDev && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1") {
		return "", false
	}
	return u.String(), true
}

// RevealInFinder reveals a file or worktree directory in Finder / file explorer.
func (s *AppService) RevealInFinder(path string) {
	mygo.Shell.ShowItemInFolder(path)
}

// GetUpdateState returns the latest snapshot of the in-app updater state.
func (s *AppService) GetUpdateState() updater.State {
	if s.upd == nil {
		return updater.State{Status: updater.StatusIdle}
	}
	return s.upd.State()
}

// CheckForUpdates checks GitHub Releases for a newer signed Iris release.
func (s *AppService) CheckForUpdates(manual bool) updater.State {
	if s.upd == nil {
		return updater.State{Status: updater.StatusIdle}
	}
	return s.upd.Check(s.appCtx, manual)
}

// StartUpdateDownload downloads and verifies the discovered update in the background.
func (s *AppService) StartUpdateDownload() error {
	if s.upd == nil {
		return errors.New(i18n.T("更新模块未初始化"))
	}
	return s.upd.StartDownload(s.appCtx)
}

// GetActiveAgentCount reports how many local Agent CLI processes are currently running.
func (s *AppService) GetActiveAgentCount() int {
	if s.runner == nil {
		return 0
	}
	return s.runner.ActiveCount()
}

// RelaunchToUpdate restarts Iris so the staged update replaces the app bundle cleanly.
func (s *AppService) RelaunchToUpdate() error {
	if s.upd == nil {
		return errors.New(i18n.T("更新模块未初始化"))
	}
	return s.upd.Relaunch()
}

// GetDefaultMarkdownAppStatus reports whether Iris is the current macOS default app for Markdown files.
func (s *AppService) GetDefaultMarkdownAppStatus() fileassoc.DefaultAppStatus {
	return fileassoc.GetMarkdownDefaultStatus()
}

// SetDefaultMarkdownApp sets Iris as the macOS default application for Markdown files
// (at most one confirmation dialog; other declared types rely on Info.plist Owner rank).
func (s *AppService) SetDefaultMarkdownApp() (fileassoc.DefaultAppStatus, error) {
	st, err := fileassoc.SetDefaultMarkdownApp()
	if err == nil {
		if win := s.getWindow(); win != nil {
			_ = DefaultAppChanged.Emit(win, fileassoc.DefaultAppChangeEvent{Status: st})
		}
	}
	return st, err
}

// RestoreDefaultMarkdownApp restores the previous macOS default application for Markdown files.
func (s *AppService) RestoreDefaultMarkdownApp() (fileassoc.DefaultAppStatus, error) {
	st, err := fileassoc.RestoreDefaultMarkdownApp()
	if err == nil {
		if win := s.getWindow(); win != nil {
			_ = DefaultAppChanged.Emit(win, fileassoc.DefaultAppChangeEvent{Status: st})
		}
	}
	return st, err
}

// TakePendingOpenFiles marks the frontend ready for file:opened events and drains any files queued at cold launch.
func (s *AppService) TakePendingOpenFiles() []string {
	s.openFileMu.Lock()
	defer s.openFileMu.Unlock()
	s.frontendReady = true
	if len(s.pendingOpenFiles) == 0 {
		return nil
	}
	out := make([]string, len(s.pendingOpenFiles))
	copy(out, s.pendingOpenFiles)
	s.pendingOpenFiles = nil
	return out
}

// ResolveExternalOpenTarget resolves where an externally opened file (from Finder / Dock / CLI) should open.
func (s *AppService) ResolveExternalOpenTarget(filePath, currentRepoPath, activeRootDir string) (workspace.ExternalOpenTarget, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return s.wm.ResolveExternalOpenTarget(ctx, filePath, currentRepoPath, activeRootDir)
}

func (s *AppService) queueOpenFile(rawPath string) (string, bool) {
	cleaned := strings.TrimSpace(rawPath)
	if cleaned == "" {
		return "", false
	}
	cleaned = filepath.Clean(cleaned)

	s.openFileMu.Lock()
	defer s.openFileMu.Unlock()
	if s.frontendReady {
		return cleaned, true
	}
	for _, existing := range s.pendingOpenFiles {
		if existing == cleaned {
			return cleaned, false
		}
	}
	s.pendingOpenFiles = append(s.pendingOpenFiles, cleaned)
	return cleaned, false
}

func (s *AppService) handleOpenFile(rawPath string) {
	cleaned, emitNow := s.queueOpenFile(rawPath)
	if cleaned == "" {
		return
	}
	if mygo.App.IsReady() {
		_ = mygo.App.AddRecentDocument(cleaned)
	}
	win := s.getWindow()
	if win != nil {
		win.Show()
		mygo.App.Focus()
	}
	if !emitNow {
		return
	}
	if win != nil {
		if err := FileOpened.Emit(win, cleaned); err == nil {
			return
		}
	}
	// If the window wasn't ready yet, re-queue so TakePendingOpenFiles can pick it up.
	s.openFileMu.Lock()
	s.frontendReady = false
	s.pendingOpenFiles = append(s.pendingOpenFiles, cleaned)
	s.openFileMu.Unlock()
}

func main() {
	svc, err := newAppService()
	if err != nil {
		log.Fatal(err)
	}
	mygo.Bind(svc)
	// Users with a traditional Chinese system locale fall back to the simplified catalog.
	mygo.App.SetLanguages("en", "zh-CN", "zh-Hant")
	mygo.App.OnLocaleChanged(svc.applyLocale)

	// Register before App.Run so files opened on cold start (Finder double-click / Dock drop / CLI) are captured.
	mygo.App.OnOpenFile(func(path string) {
		svc.handleOpenFile(path)
	})

	var quitting atomic.Bool

	mygo.App.OnBeforeQuit(func(e *mygo.QuitEvent) {
		quitting.Store(true)
	})
	mygo.App.OnQuitCanceled(func() {
		quitting.Store(false)
	})
	mygo.App.OnQuit(func() {
		svc.shutdown()
	})
	if runtime.GOOS == "darwin" {
		// Keep the macOS app alive in the Dock when all windows are closed; only Cmd+Q quits.
		mygo.App.OnWindowAllClosed(func() {})
	}
	mygo.App.WhenReady(func() {
		svc.applyLocale(mygo.App.Locale())
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:                "Iris",
			Width:                1280,
			Height:               820,
			MinWidth:             820,
			MinHeight:            540,
			BackgroundColor:      "light-dark(#faf8fc, #14121a)",
			TitleBarStyle:        mygo.TitleBarHiddenInset,
			TrafficLightPosition: &mygo.Point{X: 16, Y: 12},
			StateKey:             "main",
			URL:                  "/",
		})
		svc.setWindow(win)
		svc.startBackgroundUpdates()

		// Keep the main WebView anchored on the Iris UI and open external links directly in Chrome.
		win.Page().SetWindowOpenHandler(func(req mygo.WindowOpenRequest) *mygo.WindowOptions {
			if req.UserInitiated {
				if u, err := parseExternalURL(req.URL); err == nil {
					go func(target string) {
						_ = svc.OpenExternalURL(target)
					}(u.String())
				}
			}
			return nil
		})
		win.Page().OnWillNavigate(func(e *mygo.NavigateEvent) {
			if target, ok := shouldInterceptNavigation(e.URL, e.UserInitiated, mygo.IsDev()); ok {
				e.PreventDefault()
				go func(u string) {
					_ = svc.OpenExternalURL(u)
				}(target)
			}
		})

		if runtime.GOOS == "darwin" {
			win.OnClose(func(e *mygo.CloseEvent) {
				if !quitting.Load() {
					e.PreventDefault()
					win.Hide()
				}
			})
			mygo.App.OnActivate(func(hasVisibleWindows bool) {
				if !hasVisibleWindows {
					win.Show()
				}
			})
		}
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

func (s *AppService) ReadAnnotations(root, path string) ([]workspace.Annotation, error) {
	return s.wm.ReadAnnotations(root, path)
}

func (s *AppService) SaveAnnotations(root, path string, notes []workspace.Annotation) error {
	return s.wm.SaveAnnotations(root, path, notes)
}

// SetLocale keeps MyGo's menus and the WebView on the same language.
func (svc *AppService) SetLocale(language string) {
	switch language {
	case "auto":
		language = ""
	case "en", "zh-CN":
	default:
		return
	}
	if mygo.App.ChosenLocale() != language {
		mygo.App.SetLocale(language)
	}
}

func (svc *AppService) applyLocale(locale string) {
	i18n.SetLocale(locale)
	if runtime.GOOS == "darwin" {
		svc.installMenu()
	}
}

func (svc *AppService) installMenu() {
	mygo.App.SetMenu(mygo.NewMenu([]*mygo.MenuItem{
		{
			Label: "Iris",
			Submenu: []*mygo.MenuItem{
				{Role: mygo.RoleAbout},
				{
					Label: i18n.T("检查更新…"),
					Click: func(_ *mygo.MenuItem, _ *mygo.Window) {
						if win := svc.getWindow(); win != nil {
							win.Show()
						}
						mygo.App.Focus()
						go func() {
							_ = svc.CheckForUpdates(true)
						}()
					},
				},
				{
					Label: i18n.T("将 Iris 设为默认应用"),
					Click: func(_ *mygo.MenuItem, _ *mygo.Window) {
						if win := svc.getWindow(); win != nil {
							win.Show()
						}
						mygo.App.Focus()
						go func() {
							cur := fileassoc.GetMarkdownDefaultStatus()
							var (
								st  fileassoc.DefaultAppStatus
								err error
								msg string
							)
							if cur.IsDefault {
								st, err = fileassoc.RestoreDefaultMarkdownApp()
								msg = i18n.T("已恢复原有的默认应用设置")
							} else {
								st, err = fileassoc.SetDefaultMarkdownApp()
								msg = i18n.T("已将 Iris 设为默认应用")
							}
							ev := fileassoc.DefaultAppChangeEvent{Status: st}
							if err != nil {
								ev.Error = err.Error()
							} else {
								ev.Message = msg
							}
							if win := svc.getWindow(); win != nil {
								_ = DefaultAppChanged.Emit(win, ev)
							}
						}()
					},
				},
				mygo.Separator(),
				{Role: mygo.RoleHide},
				{Role: mygo.RoleHideOthers},
				{Role: mygo.RoleUnhide},
				mygo.Separator(),
				{Role: mygo.RoleQuit},
			},
		},
		{Role: mygo.RoleEditMenu},
		{Role: mygo.RoleViewMenu},
		{Role: mygo.RoleWindowMenu},
	}))
}
