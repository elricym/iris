package mcpclient

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"iris/internal/securefs"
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
//
// The lock directory gets the same safety checks as the credential store (no
// symlinked components, outside any Git work tree, private and owned by the
// user). The lock file is opened through an os.Root, must be a private regular
// file, and after the OS lock is taken its directory entry is re-checked: if
// the file was unlinked or replaced meanwhile, the lock is dropped and taken
// again on the current file, so holders can never split across two files.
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

// testLockPollHook, when set by tests, runs on each wait for a busy OS lock.
var testLockPollHook func(path string)

// errLockFileReplaced makes Lock retry on the file that is now in place.
var errLockFileReplaced = errors.New("lock file replaced")

func (l *FileLocker) Lock(ctx context.Context) (func(), error) {
	v, _ := pathLocks.LoadOrStore(l.path, NewMutexLocker())
	unlockLocal, err := v.(*MutexLocker).Lock(ctx)
	if err != nil {
		return nil, err
	}
	dir, err := securefs.PrepareDir(filepath.Dir(l.path))
	if err != nil {
		unlockLocal()
		return nil, fmt.Errorf("mcpclient: lock directory: %w", err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		unlockLocal()
		return nil, fmt.Errorf("mcpclient: lock directory: %w", err)
	}
	name := filepath.Base(l.path)
	for {
		f, err := l.acquire(ctx, root, name)
		if errors.Is(err, errLockFileReplaced) && ctx.Err() == nil {
			continue
		}
		if err != nil {
			root.Close()
			unlockLocal()
			if errors.Is(err, errLockFileReplaced) {
				err = ctx.Err()
			}
			return nil, err
		}
		root.Close()
		var once sync.Once
		return func() {
			once.Do(func() {
				unlockFile(f)
				f.Close()
				unlockLocal()
			})
		}, nil
	}
}

// acquire opens the lock file, takes the OS lock and verifies the directory
// entry still names the locked file.
func (l *FileLocker) acquire(ctx context.Context, root *os.Root, name string) (*os.File, error) {
	if lfi, err := root.Lstat(name); err == nil && (lfi.Mode()&os.ModeSymlink != 0 || !lfi.Mode().IsRegular()) {
		return nil, fmt.Errorf("%w: lock file is not a regular file", securefs.ErrInsecurePath)
	}
	f, err := root.OpenFile(name, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("mcpclient: open lock file: %w", err)
	}
	fi, err := f.Stat()
	if err == nil {
		err = sameEntry(root, name, fi)
	}
	if err == nil && !securefs.PrivateFile(fi) {
		err = fmt.Errorf("%w: lock file must be a private regular file owned by the current user", securefs.ErrInsecurePath)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	for {
		ok, err := tryLockFile(f)
		if err != nil {
			f.Close()
			return nil, fmt.Errorf("mcpclient: lock file: %w", err)
		}
		if ok {
			break
		}
		if testLockPollHook != nil {
			testLockPollHook(l.path)
		}
		select {
		case <-ctx.Done():
			f.Close()
			return nil, ctx.Err()
		case <-time.After(lockPollInterval):
		}
	}
	if err := sameEntry(root, name, fi); err != nil {
		unlockFile(f)
		f.Close()
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, errLockFileReplaced) {
			return nil, errLockFileReplaced
		}
		return nil, err
	}
	return f, nil
}

// sameEntry checks that name is a regular file (not a symlink) identical to fi.
func sameEntry(root *os.Root, name string, fi os.FileInfo) error {
	lfi, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if lfi.Mode()&os.ModeSymlink != 0 || !lfi.Mode().IsRegular() {
		return fmt.Errorf("%w: lock file is not a regular file", securefs.ErrInsecurePath)
	}
	if !os.SameFile(lfi, fi) {
		return errLockFileReplaced
	}
	return nil
}
