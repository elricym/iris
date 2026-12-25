package updater

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"iris/internal/i18n"
)

// Status represents the lifecycle state of an in-app update.
type Status string

const (
	StatusIdle        Status = "idle"
	StatusChecking    Status = "checking"
	StatusAvailable   Status = "available"
	StatusDownloading Status = "downloading"
	StatusReady       Status = "ready"
	StatusDisabled    Status = "disabled"
	StatusError       Status = "error"
)

// Disabled reason codes surfaced to the UI when auto-update is unavailable.
const (
	DisabledDevBuild         = "dev_build"
	DisabledReadOnlyLocation = "readonly_location"
	DisabledNotConfigured    = "not_configured"
)

// State is the immutable snapshot pushed to the frontend via update:state events
// and returned by AppService.GetUpdateState / CheckForUpdates.
type State struct {
	Status          Status  `json:"status"`
	CurrentVersion  string  `json:"currentVersion"`
	LatestVersion   string  `json:"latestVersion,omitempty"`
	ReleaseNotes    string  `json:"releaseNotes,omitempty"`
	DownloadedBytes int64   `json:"downloadedBytes,omitempty"`
	TotalBytes      int64   `json:"totalBytes,omitempty"`
	Progress        float64 `json:"progress,omitempty"`
	Error           string  `json:"error,omitempty"`
	DisabledReason  string  `json:"disabledReason,omitempty"`
	ManualCheck     bool    `json:"manualCheck,omitempty"`
}

// Release abstracts a discovered update returned by the updater backend.
type Release interface {
	Version() string
	Notes() string
	Install(ctx context.Context, progress func(downloaded, total int64)) error
}

// Backend abstracts mygo.Updater / mygo.App so the state machine is fully unit-testable.
type Backend interface {
	Enabled() bool
	IsDev() bool
	CurrentVersion() string
	DisabledReason() string
	Check(ctx context.Context) (Release, error)
	Relaunch()
}

type mygoRelease struct {
	up *mygo.Update
}

func (r mygoRelease) Version() string { return r.up.Version }
func (r mygoRelease) Notes() string   { return r.up.Notes }
func (r mygoRelease) Install(ctx context.Context, progress func(downloaded, total int64)) error {
	return r.up.Install(ctx, progress)
}

type mygoBackend struct{}

func (mygoBackend) Enabled() bool          { return mygo.Updater.Enabled() }
func (mygoBackend) IsDev() bool            { return mygo.IsDev() }
func (mygoBackend) CurrentVersion() string { return mygo.App.Version() }

func (mygoBackend) DisabledReason() string {
	if mygo.IsDev() {
		return DisabledDevBuild
	}
	exe, err := os.Executable()
	if err == nil {
		if resolved, rerr := filepath.EvalSymlinks(exe); rerr == nil {
			exe = resolved
		}
		if strings.Contains(exe, "/AppTranslocation/") {
			return DisabledReadOnlyLocation
		}
		if runtime.GOOS == "darwin" {
			bundle := filepath.Dir(filepath.Dir(filepath.Dir(exe)))
			if strings.HasSuffix(bundle, ".app") {
				probe, perr := os.MkdirTemp(filepath.Dir(bundle), ".iris-update-probe-")
				if perr != nil {
					return DisabledReadOnlyLocation
				}
				_ = os.Remove(probe)
			}
		}
	}
	return DisabledNotConfigured
}

func (mygoBackend) Check(ctx context.Context) (Release, error) {
	up, err := mygo.Updater.Check(ctx)
	if err != nil || up == nil {
		return nil, err
	}
	return mygoRelease{up: up}, nil
}

func (mygoBackend) Relaunch() {
	// Give the frontend RPC response a brief window to settle before tearing down the event loop.
	time.AfterFunc(80*time.Millisecond, func() {
		mygo.App.Relaunch()
	})
}

// DefaultCheckInterval is how often a running app silently looks for a newer release.
const DefaultCheckInterval = 30 * time.Minute

// Options configures a Manager instance.
type Options struct {
	Backend          Backend
	InitialDelay     time.Duration
	CheckInterval    time.Duration
	ProgressInterval time.Duration
	CheckTimeout     time.Duration
	OnChange         func(State)
}

// Manager coordinates background/manual update checks, asynchronous downloads,
// progress throttling, and safe relaunch transitions.
type Manager struct {
	backend          Backend
	initialDelay     time.Duration
	checkInterval    time.Duration
	progressInterval time.Duration
	checkTimeout     time.Duration
	onChange         func(State)

	mu             sync.Mutex
	state          State
	pending        Release
	downloadCancel context.CancelFunc
	bgStarted      bool
}

// NewManager creates an update Manager with sensible defaults backed by mygo.Updater.
func NewManager(opts Options) *Manager {
	b := opts.Backend
	if b == nil {
		b = mygoBackend{}
	}
	initialDelay := opts.InitialDelay
	if initialDelay <= 0 {
		initialDelay = 15 * time.Second
	}
	checkInterval := opts.CheckInterval
	if checkInterval <= 0 {
		checkInterval = DefaultCheckInterval
	}
	progressInterval := opts.ProgressInterval
	if progressInterval <= 0 {
		progressInterval = 100 * time.Millisecond
	}
	checkTimeout := opts.CheckTimeout
	if checkTimeout <= 0 {
		checkTimeout = 45 * time.Second
	}

	return &Manager{
		backend:          b,
		initialDelay:     initialDelay,
		checkInterval:    checkInterval,
		progressInterval: progressInterval,
		checkTimeout:     checkTimeout,
		onChange:         opts.OnChange,
		state: State{
			Status:         StatusIdle,
			CurrentVersion: b.CurrentVersion(),
		},
	}
}

// State returns a snapshot of the current update state.
func (m *Manager) State() State {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state
}

func (m *Manager) emit(st State) {
	if m.onChange != nil {
		m.onChange(st)
	}
}

// StartBackgroundLoop starts periodic silent update checks until ctx is cancelled.
// Calling it more than once is a no-op.
func (m *Manager) StartBackgroundLoop(ctx context.Context) {
	m.mu.Lock()
	if m.bgStarted {
		m.mu.Unlock()
		return
	}
	m.bgStarted = true
	m.mu.Unlock()

	go func() {
		timer := time.NewTimer(m.initialDelay)
		defer timer.Stop()

		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			m.Check(ctx, false)
		}

		ticker := time.NewTicker(m.checkInterval)
		defer ticker.Stop()

		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				m.Check(ctx, false)
			}
		}
	}()
}

// Check queries the release feed for a newer version.
// When manual is false, errors and up-to-date results stay quiet for the UI.
func (m *Manager) Check(ctx context.Context, manual bool) State {
	m.mu.Lock()
	switch m.state.Status {
	case StatusDownloading, StatusReady:
		st := m.state
		st.ManualCheck = false
		m.mu.Unlock()
		return st
	case StatusChecking:
		st := m.state
		m.mu.Unlock()
		return st
	}

	if !m.backend.Enabled() {
		st := State{
			Status:         StatusDisabled,
			CurrentVersion: m.backend.CurrentVersion(),
			DisabledReason: m.backend.DisabledReason(),
			ManualCheck:    manual,
		}
		changed := m.state != st
		m.state = st
		m.mu.Unlock()
		if changed || manual {
			m.emit(st)
		}
		return st
	}

	prevPending := m.pending
	prevVersion := m.state.LatestVersion
	prevNotes := m.state.ReleaseNotes
	m.state = State{
		Status:         StatusChecking,
		CurrentVersion: m.backend.CurrentVersion(),
		LatestVersion:  prevVersion,
		ReleaseNotes:   prevNotes,
		ManualCheck:    manual,
	}
	checkingState := m.state
	m.mu.Unlock()
	if manual {
		m.emit(checkingState)
	}

	checkCtx, cancel := context.WithTimeout(ctx, m.checkTimeout)
	defer cancel()

	rel, err := m.backend.Check(checkCtx)

	m.mu.Lock()
	// Guard against state having moved externally while Check was in flight.
	if m.state.Status != StatusChecking {
		st := m.state
		m.mu.Unlock()
		return st
	}

	var next State
	switch {
	case err != nil:
		if !manual && prevPending != nil && prevVersion != "" {
			// Preserve an already-discovered version when a background re-check fails.
			next = State{
				Status:         StatusAvailable,
				CurrentVersion: m.backend.CurrentVersion(),
				LatestVersion:  prevVersion,
				ReleaseNotes:   prevNotes,
			}
		} else {
			next = State{
				Status:         StatusError,
				CurrentVersion: m.backend.CurrentVersion(),
				LatestVersion:  prevVersion,
				ReleaseNotes:   prevNotes,
				Error:          friendlyError(err),
				ManualCheck:    manual,
			}
		}
	case rel == nil:
		m.pending = nil
		next = State{
			Status:         StatusIdle,
			CurrentVersion: m.backend.CurrentVersion(),
			ManualCheck:    manual,
		}
	default:
		m.pending = rel
		next = State{
			Status:         StatusAvailable,
			CurrentVersion: m.backend.CurrentVersion(),
			LatestVersion:  rel.Version(),
			ReleaseNotes:   rel.Notes(),
			ManualCheck:    manual,
		}
	}

	m.state = next
	m.mu.Unlock()
	m.emit(next)
	return next
}

// StartDownload begins downloading and staging the pending update in the background.
// It returns immediately after transitioning state to StatusDownloading.
func (m *Manager) StartDownload(parentCtx context.Context) error {
	m.mu.Lock()
	switch m.state.Status {
	case StatusReady, StatusDownloading:
		m.mu.Unlock()
		return nil
	}
	if m.pending == nil {
		m.mu.Unlock()
		return errors.New(i18n.T("暂无可下载的更新"))
	}

	rel := m.pending
	dlCtx, cancel := context.WithCancel(parentCtx)
	m.downloadCancel = cancel
	st := State{
		Status:         StatusDownloading,
		CurrentVersion: m.backend.CurrentVersion(),
		LatestVersion:  rel.Version(),
		ReleaseNotes:   rel.Notes(),
		Progress:       0,
	}
	m.state = st
	m.mu.Unlock()
	m.emit(st)

	go m.runDownload(dlCtx, rel)
	return nil
}

func (m *Manager) runDownload(ctx context.Context, rel Release) {
	var (
		lastEmit     time.Time
		lastProgress float64 = -1
	)

	err := rel.Install(ctx, func(downloaded, total int64) {
		var progress float64
		if total > 0 {
			progress = float64(downloaded) / float64(total)
			if progress < 0 {
				progress = 0
			} else if progress > 1 {
				progress = 1
			}
		}

		now := time.Now()
		done := total > 0 && downloaded >= total
		if !done && !lastEmit.IsZero() &&
			now.Sub(lastEmit) < m.progressInterval &&
			math.Abs(progress-lastProgress) < 0.01 {
			return
		}
		lastEmit = now
		lastProgress = progress

		m.mu.Lock()
		if m.state.Status != StatusDownloading {
			m.mu.Unlock()
			return
		}
		m.state.DownloadedBytes = downloaded
		m.state.TotalBytes = total
		m.state.Progress = progress
		snap := m.state
		m.mu.Unlock()
		m.emit(snap)
	})

	m.mu.Lock()
	if m.downloadCancel != nil {
		m.downloadCancel = nil
	}
	var next State
	switch {
	case err == nil:
		next = State{
			Status:          StatusReady,
			CurrentVersion:  m.backend.CurrentVersion(),
			LatestVersion:   rel.Version(),
			ReleaseNotes:    rel.Notes(),
			DownloadedBytes: m.state.TotalBytes,
			TotalBytes:      m.state.TotalBytes,
			Progress:        1,
		}
	case errors.Is(err, context.Canceled):
		next = State{
			Status:         StatusAvailable,
			CurrentVersion: m.backend.CurrentVersion(),
			LatestVersion:  rel.Version(),
			ReleaseNotes:   rel.Notes(),
		}
	default:
		next = State{
			Status:         StatusError,
			CurrentVersion: m.backend.CurrentVersion(),
			LatestVersion:  rel.Version(),
			ReleaseNotes:   rel.Notes(),
			Error:          friendlyError(err),
		}
	}
	m.state = next
	m.mu.Unlock()
	m.emit(next)
}

// CancelDownload aborts an in-flight download, if any.
func (m *Manager) CancelDownload() {
	m.mu.Lock()
	cancel := m.downloadCancel
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// Relaunch restarts the application into the staged update.
func (m *Manager) Relaunch() error {
	m.mu.Lock()
	if m.state.Status != StatusReady {
		m.mu.Unlock()
		return errors.New(i18n.T("更新包尚未下载完成"))
	}
	m.mu.Unlock()

	m.backend.Relaunch()
	return nil
}

func friendlyError(err error) string {
	if err == nil {
		return ""
	}
	msg := strings.TrimSpace(err.Error())
	lower := strings.ToLower(msg)
	switch {
	case errors.Is(err, context.DeadlineExceeded) || strings.Contains(lower, "timeout"):
		return i18n.T("连接更新服务器超时，请稍后重试")
	case strings.Contains(lower, "no such host") || strings.Contains(lower, "connection refused") || strings.Contains(lower, "network is unreachable"):
		return i18n.T("无法连接更新服务器，请检查网络或代理")
	case strings.Contains(lower, "404 not found"):
		// The release is public but CI has not uploaded its update files yet.
		return i18n.T("最新版本的更新文件尚未就绪，请稍后重试")
	case strings.Contains(lower, "not signed"):
		return i18n.T("更新包签名校验失败，已中止安装")
	case strings.Contains(lower, "cannot write next to the app"):
		return i18n.T("当前应用目录不可写。请将 Iris 移至「应用程序」文件夹。")
	default:
		return msg
	}
}
