package mcpclient

import (
	"bufio"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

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
	path := filepath.Join(t.TempDir(), "locks", "p.lock")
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
	if fi, err := os.Stat(filepath.Dir(path)); err != nil || fi.Mode().Perm()&0o077 != 0 {
		t.Fatalf("lock dir %v %v", fi.Mode(), err)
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
	path := filepath.Join(t.TempDir(), "x.lock")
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
