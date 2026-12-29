//go:build nsh

package main

import (
	"context"
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"sync"

	"iris/internal/agent"
	"iris/internal/datasource"
	"iris/internal/i18n"
	"iris/internal/nshbridge"
	"iris/internal/updater"
)

type desktopHost struct {
	pipe   *nshbridge.Pipe
	saveMu sync.Mutex
}

func openPath(path string) error { return exec.Command("/usr/bin/open", "--", path).Run() }
func openURL(url string) error   { return exec.Command("/usr/bin/open", "-u", url).Run() }
func reveal(path string) error   { return exec.Command("/usr/bin/open", "-R", "--", path).Run() }

func (h *desktopHost) emit(name string, value any) {
	if h.pipe != nil {
		_ = h.pipe.Emit(name, value)
	}
}

func (s *AppService) emitNotionSync(ev datasource.NotionSyncEvent) {
	s.host.emit("notion:sync", ev)
}
func (s *AppService) emitGDriveSync(ev datasource.GDriveSyncEvent) {
	s.host.emit("gdrive:sync", ev)
}
func (s *AppService) emitUpdateState(updater.State)  {}
func (s *AppService) emitAgentLog(ev agent.LogEvent) { s.host.emit("agent:log", ev) }

// The NSH app owns window events, file pickers, the pasteboard and menus.
// Do not offer production updates or default-app changes in this bundle.
func (s *AppService) nshMethods() map[string]any {
	return map[string]any{
		"setLocale":                   i18n.SetLocale,
		"revealInFinder":              reveal,
		"loadRemotePicture":           loadRemotePicture,
		"readDocument":                s.readDocument,
		"saveDocument":                s.saveDocument,
		"browseGDrive":                s.BrowseGDrive,
		"browseNotion":                s.BrowseNotion,
		"cancelSourceAuth":            s.CancelSourceAuth,
		"checkEnv":                    s.CheckEnv,
		"checkProviders":              s.CheckProviders,
		"cleanupWorktree":             s.CleanupWorktree,
		"cleanupWorktreesBatch":       s.CleanupWorktreesBatch,
		"clearGDriveOAuthClient":      s.ClearGDriveOAuthClient,
		"commitMain":                  s.CommitMain,
		"configureGDriveOAuthClient":  s.ConfigureGDriveOAuthClient,
		"configurePlugins":            s.ConfigurePlugins,
		"connectSource":               s.ConnectSource,
		"createDemoRepo":              s.CreateDemoRepo,
		"createDir":                   s.CreateDir,
		"createFile":                  s.CreateFile,
		"createTask":                  s.CreateTask,
		"discardMainChanges":          s.DiscardMainChanges,
		"discardTask":                 s.DiscardTask,
		"disconnectSource":            s.DisconnectSource,
		"expandGDriveFolder":          s.ExpandGDriveFolder,
		"expandNotionNode":            s.ExpandNotionNode,
		"generateMergePrompt":         s.GenerateMergePrompt,
		"getActiveAgentCount":         s.GetActiveAgentCount,
		"getCommitDetail":             s.GetCommitDetail,
		"getCommitDiff":               s.GetCommitDiff,
		"getFileHistory":              s.GetFileHistory,
		"getFileURL":                  s.GetFileURL,
		"getGDriveOAuthClientStatus":  s.GetGDriveOAuthClientStatus,
		"getGDriveSidebarState":       s.GetGDriveSidebarState,
		"getLineHistory":              s.GetLineHistory,
		"getMainBranchStatus":         s.GetMainBranchStatus,
		"getNotionSidebarState":       s.GetNotionSidebarState,
		"getRecentRepos":              s.GetRecentRepos,
		"getRepoHistory":              s.GetRepoHistory,
		"getSessionMessages":          s.GetSessionMessages,
		"getSourceAuthStatus":         s.GetSourceAuthStatus,
		"getTaskDiff":                 s.GetTaskDiff,
		"getWorktreeStatuses":         s.GetWorktreeStatuses,
		"importGDriveToRepo":          s.ImportGDriveToRepo,
		"importNotionToRepo":          s.ImportNotionToRepo,
		"ingestToProject":             s.IngestToProject,
		"initRepo":                    s.InitRepo,
		"inspectRemoteTree":           s.InspectRemoteTree,
		"listAgentSessions":           s.ListAgentSessions,
		"listFiles":                   s.ListFiles,
		"listNotionDatabaseEntries":   s.ListNotionDatabaseEntries,
		"listTasks":                   s.ListTasks,
		"moveMainChangesToDraft":      s.MoveMainChangesToDraft,
		"openExternalURL":             s.OpenExternalURL,
		"openFileExternal":            s.OpenFileExternal,
		"openRepo":                    s.OpenRepo,
		"pickGDriveFiles":             s.PickGDriveFiles,
		"readAnnotations":             s.ReadAnnotations,
		"readFile":                    s.ReadFile,
		"readGDriveFile":              s.ReadGDriveFile,
		"readNotionPage":              s.ReadNotionPage,
		"reconcileTasks":              s.ReconcileTasks,
		"resolveExternalOpenTarget":   s.ResolveExternalOpenTarget,
		"resolveLocalLink":            s.ResolveLocalLink,
		"resolveWikiLink":             s.ResolveWikiLink,
		"resumeAgentSession":          s.ResumeAgentSession,
		"resumeAgentSessionWithFocus": s.ResumeAgentSessionWithFocus,
		"runEditAgent":                s.RunEditAgent,
		"runEditAgentWithFocus":       s.RunEditAgentWithFocus,
		"runMergeAgent":               s.RunMergeAgent,
		"saveAnnotations":             s.SaveAnnotations,
		"searchAll":                   s.SearchAll,
		"searchFiles":                 s.SearchFiles,
		"searchRemoteSource":          s.SearchRemoteSource,
		"setGDriveMounts":             s.SetGDriveMounts,
		"setNotionMounts":             s.SetNotionMounts,
		"statFile":                    s.StatFile,
		"stopAgentSession":            s.StopAgentSession,
		"stopMergeAgent":              s.StopMergeAgent,
		"submitTask":                  s.SubmitTask,
		"syncGDriveNow":               s.SyncGDriveNow,
		"syncNotionNow":               s.SyncNotionNow,
		"syncRepo":                    s.SyncRepo,
	}
}

func runNSH() error {
	// Isolate workspace state, demo and managed worktrees from the stable app.
	// Keep HOME untouched for Git, user-enabled CLIs and credential providers.
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	if home == "" {
		return errors.New("missing home")
	}
	svc, err := newAppServiceAt(filepath.Join(home, ".iris-nsh"))
	if err != nil {
		return err
	}
	defer svc.shutdown()
	defer svc.runner.Shutdown()
	svc.host.pipe = nshbridge.New(os.Stdout)
	return svc.host.pipe.Serve(context.Background(), os.Stdin, svc.nshMethods())
}

func main() {
	if err := runNSH(); err != nil {
		log.Fatal(err)
	}
}
