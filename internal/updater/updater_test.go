package updater

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"iris/internal/i18n"
)

type fakeRelease struct {
	version   string
	notes     string
	installFn func(ctx context.Context, progress func(downloaded, total int64)) error
}

func (r *fakeRelease) Version() string { return r.version }
func (r *fakeRelease) Notes() string   { return r.notes }
func (r *fakeRelease) Install(ctx context.Context, progress func(downloaded, total int64)) error {
	if r.installFn != nil {
		return r.installFn(ctx, progress)
	}
	if progress != nil {
		progress(50, 100)
		progress(100, 100)
	}
	return nil
}

type fakeBackend struct {
	enabled        bool
	isDev          bool
	currentVersion string
	disabledReason string
	checkFn        func(ctx context.Context) (Release, error)
	relaunchCount  atomic.Int32
}

func (b *fakeBackend) Enabled() bool          { return b.enabled }
func (b *fakeBackend) IsDev() bool            { return b.isDev }
func (b *fakeBackend) CurrentVersion() string { return b.currentVersion }
func (b *fakeBackend) DisabledReason() string { return b.disabledReason }
func (b *fakeBackend) Check(ctx context.Context) (Release, error) {
	if b.checkFn != nil {
		return b.checkFn(ctx)
	}
	return nil, nil
}
func (b *fakeBackend) Relaunch() { b.relaunchCount.Add(1) }

func waitForStatus(t *testing.T, m *Manager, want Status) State {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		st := m.State()
		if st.Status == want {
			return st
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for status %q, got %+v", want, m.State())
	return State{}
}

func TestManagerDisabledState(t *testing.T) {
	fb := &fakeBackend{
		enabled:        false,
		currentVersion: "0.1.10",
		disabledReason: DisabledReadOnlyLocation,
	}
	var events []State
	var mu sync.Mutex
	m := NewManager(Options{
		Backend: fb,
		OnChange: func(st State) {
			mu.Lock()
			events = append(events, st)
			mu.Unlock()
		},
	})

	st := m.Check(context.Background(), true)
	if st.Status != StatusDisabled || st.DisabledReason != DisabledReadOnlyLocation || !st.ManualCheck {
		t.Fatalf("unexpected disabled state: %+v", st)
	}
	mu.Lock()
	n := len(events)
	mu.Unlock()
	if n != 1 {
		t.Fatalf("expected 1 emitted event, got %d", n)
	}
}

func TestManagerFullUpdateLifecycle(t *testing.T) {
	rel := &fakeRelease{
		version: "0.1.11",
		notes:   "Bug fixes",
		installFn: func(ctx context.Context, progress func(downloaded, total int64)) error {
			for i := int64(1); i <= 10; i++ {
				progress(i*100, 1000)
			}
			return nil
		},
	}
	fb := &fakeBackend{
		enabled:        true,
		currentVersion: "0.1.10",
		checkFn: func(ctx context.Context) (Release, error) {
			return rel, nil
		},
	}

	var (
		mu     sync.Mutex
		events []State
	)
	m := NewManager(Options{
		Backend:          fb,
		ProgressInterval: time.Hour, // force percentage-delta throttling check
		OnChange: func(st State) {
			mu.Lock()
			events = append(events, st)
			mu.Unlock()
		},
	})

	// 1. Check finds a newer version.
	st := m.Check(context.Background(), false)
	if st.Status != StatusAvailable || st.LatestVersion != "0.1.11" {
		t.Fatalf("expected available 0.1.11, got %+v", st)
	}

	// 2. Relaunch before download must fail.
	if err := m.Relaunch(); err == nil {
		t.Fatal("expected Relaunch before ready to fail")
	}

	// 3. StartDownload runs asynchronously and reaches ready.
	if err := m.StartDownload(context.Background()); err != nil {
		t.Fatalf("StartDownload failed: %v", err)
	}
	ready := waitForStatus(t, m, StatusReady)
	if ready.LatestVersion != "0.1.11" || ready.Progress != 1 {
		t.Fatalf("unexpected ready state: %+v", ready)
	}

	// 4. Subsequent Check must not clobber ready state.
	stAfter := m.Check(context.Background(), true)
	if stAfter.Status != StatusReady {
		t.Fatalf("Check overwrote ready state: %+v", stAfter)
	}

	// 5. Relaunch succeeds and invokes backend.Relaunch.
	if err := m.Relaunch(); err != nil {
		t.Fatalf("Relaunch failed: %v", err)
	}
	if fb.relaunchCount.Load() != 1 {
		t.Fatalf("expected relaunch count 1, got %d", fb.relaunchCount.Load())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(events) < 3 {
		t.Fatalf("expected at least 3 state transitions, got %d", len(events))
	}
}

func TestManagerDownloadErrorAndRetry(t *testing.T) {
	var attempts atomic.Int32
	rel := &fakeRelease{
		version: "0.1.12",
		installFn: func(ctx context.Context, progress func(downloaded, total int64)) error {
			if attempts.Add(1) == 1 {
				return errors.New("network timeout")
			}
			progress(100, 100)
			return nil
		},
	}
	fb := &fakeBackend{
		enabled:        true,
		currentVersion: "0.1.10",
		checkFn: func(ctx context.Context) (Release, error) {
			return rel, nil
		},
	}

	m := NewManager(Options{Backend: fb})
	m.Check(context.Background(), false)

	// First attempt fails -> StatusError while keeping LatestVersion for retry button.
	if err := m.StartDownload(context.Background()); err != nil {
		t.Fatalf("StartDownload failed: %v", err)
	}
	errState := waitForStatus(t, m, StatusError)
	if errState.LatestVersion != "0.1.12" || errState.Error == "" {
		t.Fatalf("expected retryable error state with version 0.1.12, got %+v", errState)
	}

	// Second attempt retries and succeeds -> StatusReady.
	if err := m.StartDownload(context.Background()); err != nil {
		t.Fatalf("retry StartDownload failed: %v", err)
	}
	waitForStatus(t, m, StatusReady)
}

func TestManagerConcurrentCheckDeduplication(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32

	fb := &fakeBackend{
		enabled:        true,
		currentVersion: "0.1.10",
		checkFn: func(ctx context.Context) (Release, error) {
			if calls.Add(1) == 1 {
				close(started)
				<-release
			}
			return nil, nil
		},
	}

	m := NewManager(Options{Backend: fb})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		m.Check(context.Background(), false)
	}()

	<-started
	dup := m.Check(context.Background(), false)
	if dup.Status != StatusChecking {
		t.Fatalf("expected concurrent check to observe StatusChecking, got %+v", dup)
	}
	close(release)
	wg.Wait()

	if calls.Load() != 1 {
		t.Fatalf("expected 1 backend check call, got %d", calls.Load())
	}
}

func TestManagerBackgroundLoopTriggersCheck(t *testing.T) {
	var calls atomic.Int32
	fb := &fakeBackend{
		enabled:        true,
		currentVersion: "0.1.10",
		checkFn: func(ctx context.Context) (Release, error) {
			calls.Add(1)
			return nil, nil
		},
	}

	m := NewManager(Options{
		Backend:       fb,
		InitialDelay:  15 * time.Millisecond,
		CheckInterval: time.Hour,
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	m.StartBackgroundLoop(ctx)
	m.StartBackgroundLoop(ctx) // idempotent

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if calls.Load() >= 1 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("background loop did not trigger initial update check")
}

func TestManagerChecksEveryHalfHourByDefault(t *testing.T) {
	m := NewManager(Options{Backend: &fakeBackend{enabled: true, currentVersion: "0.1.10"}})
	if m.checkInterval != 30*time.Minute {
		t.Fatalf("expected a 30m default check interval, got %s", m.checkInterval)
	}
}

func TestManagerBackgroundLoopFindsReleasePublishedLater(t *testing.T) {
	var calls atomic.Int32
	fb := &fakeBackend{
		enabled:        true,
		currentVersion: "0.1.10",
		checkFn: func(ctx context.Context) (Release, error) {
			if calls.Add(1) < 3 {
				return nil, nil
			}
			return &fakeRelease{version: "0.1.11"}, nil
		},
	}
	m := NewManager(Options{Backend: fb, InitialDelay: time.Millisecond, CheckInterval: 5 * time.Millisecond})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m.StartBackgroundLoop(ctx)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if st := m.State(); st.Status == StatusAvailable && st.LatestVersion == "0.1.11" {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("background loop did not surface the later release, state %+v", m.State())
}

func TestManagerCheckExplainsMissingUpdateFeed(t *testing.T) {
	fb := &fakeBackend{
		enabled:        true,
		currentVersion: "0.1.29",
		checkFn: func(ctx context.Context) (Release, error) {
			return nil, errors.New("mygo: checking for updates: GET https://github.com/elricym/iris/releases/latest/download/update-darwin-arm64.json: 404 Not Found")
		},
	}
	st := NewManager(Options{Backend: fb}).Check(context.Background(), true)
	if st.Status != StatusError || !st.ManualCheck {
		t.Fatalf("expected a manual error state, got %+v", st)
	}
	if want := i18n.T("最新版本的更新文件尚未就绪，请稍后重试"); st.Error != want {
		t.Fatalf("Error = %q, want %q", st.Error, want)
	}
}
