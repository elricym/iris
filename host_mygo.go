//go:build !nsh

package main

import (
	"log"
	"runtime"
	"sync"
	"sync/atomic"

	"github.com/egoist/mygo"
	"iris/internal/agent"
	"iris/internal/datasource"
	"iris/internal/fileassoc"
	"iris/internal/i18n"
	"iris/internal/updater"
)

type desktopHost struct {
	mu  sync.RWMutex
	win *mygo.Window
}

func openPath(path string) error  { return mygo.Shell.OpenPath(path) }
func openURL(target string) error { return mygo.Shell.OpenExternal(target) }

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

func (s *AppService) setWindow(w *mygo.Window) {
	s.host.mu.Lock()
	s.host.win = w
	s.host.mu.Unlock()
}

func (s *AppService) getWindow() *mygo.Window {
	s.host.mu.RLock()
	defer s.host.mu.RUnlock()
	return s.host.win
}

func (s *AppService) emitNotionSync(ev datasource.NotionSyncEvent) {
	if win := s.getWindow(); win != nil {
		_ = NotionSync.Emit(win, ev)
	}
}

func (s *AppService) emitGDriveSync(ev datasource.GDriveSyncEvent) {
	if win := s.getWindow(); win != nil {
		_ = GDriveSync.Emit(win, ev)
	}
}

func (s *AppService) emitUpdateState(ev updater.State) {
	if win := s.getWindow(); win != nil {
		_ = UpdateState.Emit(win, ev)
	}
}

func (s *AppService) emitAgentLog(ev agent.LogEvent) {
	if win := s.getWindow(); win != nil {
		_ = AgentLog.Emit(win, ev)
	}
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

// CopyText copies text to the native system clipboard.
func (s *AppService) CopyText(text string) {
	mygo.Clipboard.WriteText(text)
}

// RevealInFinder reveals a file or worktree directory in Finder / file explorer.
func (s *AppService) RevealInFinder(path string) {
	mygo.Shell.ShowItemInFolder(path)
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
			TrafficLightPosition: &mygo.Point{X: 16, Y: 16},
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
