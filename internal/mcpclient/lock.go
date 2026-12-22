package mcpclient

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Locker coordinates everything that reads and replaces one stored grant —
// reload, refresh rotation, persistence and disconnect — across every
// TokenManager and process sharing that grant. Without it two processes can
// both read refresh token R1 and both redeem it, which Notion treats as reuse
// and answers by revoking the whole token family.
type Locker interface {
	// Lock blocks until the lock is held or ctx ends. unlock is idempotent.
	Lock(ctx context.Context) (unlock func(), err error)
}

// LockerProvider is implemented by TokenStores that know their own lock
// (e.g. a per-profile lock file next to the credentials).
type LockerProvider interface {
	Locker() Locker
}

// MutexLocker is an in-process, context-aware lock. Managers sharing one
// MutexLocker are coordinated; separate processes are not (use FileLocker).
type MutexLocker struct{ ch chan struct{} }

// NewMutexLocker returns an unlocked MutexLocker.
func NewMutexLocker() *MutexLocker { return &MutexLocker{ch: make(chan struct{}, 1)} }

func (l *MutexLocker) Lock(ctx context.Context) (func(), error) {
	select {
	case l.ch <- struct{}{}:
		var once sync.Once
		return func() { once.Do(func() { <-l.ch }) }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// pathLocks serializes FileLocker users inside this process (so in-process
// waiters block instead of polling) before the OS-level file lock is taken.
var pathLocks sync.Map // absolute path -> *MutexLocker

// FileLocker is an advisory exclusive lock on a file, shared by all processes
// (flock on Unix, LockFileEx on Windows). The lock file holds no secrets.
type FileLocker struct {
	path string
}

// NewFileLocker returns a locker for path; the parent directory is created
// (0700) on first use.
func NewFileLocker(path string) (*FileLocker, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	return &FileLocker{path: abs}, nil
}

const lockPollInterval = 15 * time.Millisecond

func (l *FileLocker) Lock(ctx context.Context) (func(), error) {
	v, _ := pathLocks.LoadOrStore(l.path, NewMutexLocker())
	unlockLocal, err := v.(*MutexLocker).Lock(ctx)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(l.path), 0o700); err != nil {
		unlockLocal()
		return nil, fmt.Errorf("mcpclient: lock directory: %w", err)
	}
	f, err := os.OpenFile(l.path, os.O_RDWR|os.O_CREATE|oNoFollow, 0o600)
	if err != nil {
		unlockLocal()
		return nil, fmt.Errorf("mcpclient: open lock file: %w", err)
	}
	for {
		ok, err := tryLockFile(f)
		if err != nil {
			f.Close()
			unlockLocal()
			return nil, fmt.Errorf("mcpclient: lock file: %w", err)
		}
		if ok {
			var once sync.Once
			return func() {
				once.Do(func() {
					unlockFile(f)
					f.Close()
					unlockLocal()
				})
			}, nil
		}
		select {
		case <-ctx.Done():
			f.Close()
			unlockLocal()
			return nil, ctx.Err()
		case <-time.After(lockPollInterval):
		}
	}
}
