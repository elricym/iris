package mcpclient

import (
	"bufio"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"iris/internal/securefs"
)

// realTempDir resolves t.TempDir (macOS /var -> /private/var): lock
// directories may not contain symlinked components.
func realTempDir(t *testing.T) string {
	t.Helper()
	d, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestMutexLocker(t *testing.T) {
	l := NewMutexLocker()
	unlock, err := l.Lock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := l.Lock(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("second Lock = %v", err)
	}
	unlock()
	unlock() // idempotent
	u2, err := l.Lock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	u2()
}

func TestFileLockerExcludesOverlappingHolders(t *testing.T) {
	path := filepath.Join(realTempDir(t), "locks", "p.lock")
	a, _ := NewFileLocker(path)
	b, _ := NewFileLocker(path)
	var inside atomic.Int32
	var overlap atomic.Bool
	done := make(chan struct{})
	for _, l := range []*FileLocker{a, b, a, b} {
		go func(l *FileLocker) {
			defer func() { done <- struct{}{} }()
			unlock, err := l.Lock(context.Background())
			if err != nil {
				t.Error(err)
				return
			}
			if inside.Add(1) > 1 {
				overlap.Store(true)
			}
			time.Sleep(20 * time.Millisecond)
			inside.Add(-1)
			unlock()
		}(l)
	}
	for i := 0; i < 4; i++ {
		<-done
	}
	if overlap.Load() {
		t.Fatal("two holders were inside the lock at once")
	}
	if runtime.GOOS != "windows" { // POSIX mode bits only
		if fi, err := os.Stat(filepath.Dir(path)); err != nil || fi.Mode().Perm()&0o077 != 0 {
			t.Fatalf("lock dir %v %v", fi.Mode(), err)
		}
	}
}

// TestFileLockerHelperProcess is the competing process for
// TestFileLockerAcrossProcesses; it does nothing in a normal run.
func TestFileLockerHelperProcess(t *testing.T) {
	path := os.Getenv("IRIS_LOCK_HELPER_PATH")
	if path == "" {
		t.Skip("helper process only")
	}
	l, _ := NewFileLocker(path)
	unlock, err := l.Lock(context.Background())
	if err != nil {
		os.Exit(2)
	}
	os.Stdout.WriteString("locked\n")
	_, _ = io.Copy(io.Discard, os.Stdin) // hold until the parent closes stdin
	unlock()
	os.Exit(0)
}

func TestFileLockerAcrossProcesses(t *testing.T) {
	path := filepath.Join(realTempDir(t), "x.lock")
	cmd := exec.Command(os.Args[0], "-test.run=^TestFileLockerHelperProcess$")
	cmd.Env = append(os.Environ(), "IRIS_LOCK_HELPER_PATH="+path)
	stdin, _ := cmd.StdinPipe()
	stdout, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || line != "locked\n" {
		t.Fatalf("helper did not lock: %q %v", line, err)
	}

	l, _ := NewFileLocker(path)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, err := l.Lock(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("lock held by another process was acquired: %v", err)
	}
	stdin.Close() // helper releases and exits
	ctx2, cancel2 := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel2()
	unlock, err := l.Lock(ctx2)
	if err != nil {
		t.Fatalf("lock not acquired after the other process released it: %v", err)
	}
	unlock()
}

func TestFileLockerRejectsUnsafePaths(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlinks need privileges on Windows")
	}
	tmp := realTempDir(t)
	ctx := context.Background()

	repo := filepath.Join(tmp, "repo")
	_ = os.MkdirAll(filepath.Join(repo, ".git"), 0o755)
	l, _ := NewFileLocker(filepath.Join(repo, "locks", "a.lock"))
	if _, err := l.Lock(ctx); !errors.Is(err, securefs.ErrInsecurePath) {
		t.Fatalf("lock inside Git repo: %v", err)
	}

	real := filepath.Join(tmp, "real")
	_ = os.MkdirAll(real, 0o700)
	_ = os.Symlink(real, filepath.Join(tmp, "link"))
	l, _ = NewFileLocker(filepath.Join(tmp, "link", "locks", "a.lock"))
	if _, err := l.Lock(ctx); !errors.Is(err, securefs.ErrInsecurePath) {
		t.Fatalf("symlinked ancestor: %v", err)
	}

	// Symlinked ancestor resolving into a Git repo.
	_ = os.MkdirAll(filepath.Join(repo, "data"), 0o700)
	_ = os.Symlink(filepath.Join(repo, "data"), filepath.Join(tmp, "dotiris"))
	l, _ = NewFileLocker(filepath.Join(tmp, "dotiris", "locks", "a.lock"))
	if _, err := l.Lock(ctx); !errors.Is(err, securefs.ErrInsecurePath) {
		t.Fatalf("symlink into repo: %v", err)
	}

	// The lock file itself may not be a symlink.
	dir := filepath.Join(tmp, "locks")
	_ = os.MkdirAll(dir, 0o700)
	victim := filepath.Join(tmp, "victim")
	_ = os.WriteFile(victim, nil, 0o600)
	_ = os.Symlink(victim, filepath.Join(dir, "s.lock"))
	l, _ = NewFileLocker(filepath.Join(dir, "s.lock"))
	if _, err := l.Lock(ctx); !errors.Is(err, securefs.ErrInsecurePath) {
		t.Fatalf("symlinked lock file: %v", err)
	}

	// A world-readable pre-existing lock directory is tightened to 0700.
	open := filepath.Join(tmp, "open")
	_ = os.MkdirAll(open, 0o755)
	l, _ = NewFileLocker(filepath.Join(open, "o.lock"))
	unlock, err := l.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	unlock()
	if fi, _ := os.Stat(open); fi.Mode().Perm() != 0o700 {
		t.Fatalf("lock dir mode %v", fi.Mode().Perm())
	}
}

// TestFileLockerRetriesWhenLockFileReplaced: while we wait on the lock file
// held by another process, that file is unlinked and replaced. After the OS
// lock is granted on the stale file, Lock must notice and take the lock on
// the file now in place, so no two holders can split across files.
func TestFileLockerRetriesWhenLockFileReplaced(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("cannot replace an open file on Windows")
	}
	path := filepath.Join(realTempDir(t), "r.lock")
	cmd := exec.Command(os.Args[0], "-test.run=^TestFileLockerHelperProcess$")
	cmd.Env = append(os.Environ(), "IRIS_LOCK_HELPER_PATH="+path)
	stdin, _ := cmd.StdinPipe()
	stdout, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	if line, err := bufio.NewReader(stdout).ReadString('\n'); err != nil || line != "locked\n" {
		t.Fatalf("helper did not lock: %q %v", line, err)
	}

	polling := make(chan struct{}, 1)
	testLockPollHook = func(string) {
		select {
		case polling <- struct{}{}:
		default:
		}
	}
	t.Cleanup(func() { testLockPollHook = nil })

	l, _ := NewFileLocker(path)
	type result struct {
		unlock func()
		err    error
	}
	got := make(chan result, 1)
	go func() {
		u, err := l.Lock(context.Background())
		got <- result{u, err}
	}()
	<-polling // we hold an fd on the original file and are waiting for it

	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	replacement, _ := os.Stat(path)
	stdin.Close() // helper releases the original (now unlinked) file

	r := <-got
	if r.err != nil {
		t.Fatal(r.err)
	}
	defer r.unlock()
	// We must hold the replacement: a fresh flock on it from another fd fails.
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if fi, _ := f.Stat(); !os.SameFile(fi, replacement) {
		t.Fatal("unexpected file at lock path")
	}
	if ok, err := tryLockFile(f); err != nil || ok {
		t.Fatalf("replacement lock file is not held (ok=%v err=%v)", ok, err)
	}
}

// TestFileLockerRetriesWhenLockDirectoryReplaced: while we wait on a lock
// held by another process, the whole lock directory is renamed away and
// recreated. After the OS lock is granted on the file in the orphaned
// directory, Lock must notice and lock the file in the replacement directory.
func TestFileLockerRetriesWhenLockDirectoryReplaced(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("cannot rename a directory with open files on Windows")
	}
	base := realTempDir(t)
	dir := filepath.Join(base, "locks")
	path := filepath.Join(dir, "d.lock")
	cmd := exec.Command(os.Args[0], "-test.run=^TestFileLockerHelperProcess$")
	cmd.Env = append(os.Environ(), "IRIS_LOCK_HELPER_PATH="+path)
	stdin, _ := cmd.StdinPipe()
	stdout, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	if line, err := bufio.NewReader(stdout).ReadString('\n'); err != nil || line != "locked\n" {
		t.Fatalf("helper did not lock: %q %v", line, err)
	}

	polling := make(chan struct{}, 1)
	testLockPollHook = func(string) {
		select {
		case polling <- struct{}{}:
		default:
		}
	}
	t.Cleanup(func() { testLockPollHook = nil })

	l, _ := NewFileLocker(path)
	type result struct {
		unlock func()
		err    error
	}
	got := make(chan result, 1)
	go func() {
		u, err := l.Lock(context.Background())
		got <- result{u, err}
	}()
	<-polling // pinned the original directory and waiting for its lock file

	if err := os.Rename(dir, filepath.Join(base, "locks.old")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	replacement, _ := os.Stat(dir)
	stdin.Close() // helper releases the lock inside the orphaned directory

	r := <-got
	if r.err != nil {
		t.Fatal(r.err)
	}
	defer r.unlock()
	if cur, _ := os.Stat(dir); !os.SameFile(cur, replacement) {
		t.Fatal("unexpected directory at lock path")
	}
	// The waiter must hold the lock file in the replacement directory.
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatalf("no lock file in the replacement directory: %v", err)
	}
	defer f.Close()
	if ok, err := tryLockFile(f); err != nil || ok {
		t.Fatalf("lock in the replacement directory is not held (ok=%v err=%v)", ok, err)
	}
}
