// Package securefs holds the directory-safety checks shared by everything
// that stores secrets or coordination state on disk (the plaintext credential
// store and the credential lock files): no symlinked path components, no Git
// work tree (lexically or after resolving), owned by the current user and
// private (0700) where POSIX permissions exist.
package securefs

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// ErrInsecurePath reports a path that fails the safety checks.
var ErrInsecurePath = errors.New("insecure path")

// RejectSymlinkComponents refuses a path any existing component of which is a symlink.
func RejectSymlinkComponents(abs string) error {
	for p := abs; ; {
		fi, err := os.Lstat(p)
		switch {
		case err == nil && fi.Mode()&os.ModeSymlink != 0:
			return fmt.Errorf("%w: %s is a symlink", ErrInsecurePath, p)
		case err != nil && !errors.Is(err, os.ErrNotExist):
			return err
		}
		parent := filepath.Dir(p)
		if parent == p {
			return nil
		}
		p = parent
	}
}

// EnclosingGitRepo returns the first directory at or above dir containing a
// .git entry (directory or worktree file), or "".
func EnclosingGitRepo(dir string) string {
	for p := dir; ; {
		if _, err := os.Lstat(filepath.Join(p, ".git")); err == nil {
			return p
		}
		parent := filepath.Dir(p)
		if parent == p {
			return ""
		}
		p = parent
	}
}

// EnsurePrivateDir creates dir (0700) or verifies an existing one: it must be
// a real directory (not a symlink) owned by the current user; on POSIX
// systems group/other permission bits are removed.
func EnsurePrivateDir(dir string) error {
	fi, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
			return err
		}
		if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		fi, err = os.Lstat(dir)
	}
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: %s is a symlink", ErrInsecurePath, dir)
	}
	if !fi.IsDir() {
		return fmt.Errorf("%w: %s is not a directory", ErrInsecurePath, dir)
	}
	if !OwnedByCurrentUser(fi) {
		return fmt.Errorf("%w: %s is not owned by the current user", ErrInsecurePath, dir)
	}
	if POSIXPermissions && fi.Mode().Perm()&0o077 != 0 {
		if err := os.Chmod(dir, 0o700); err != nil {
			return fmt.Errorf("%w: tighten %s: %v", ErrInsecurePath, dir, err)
		}
		if fi, err = os.Lstat(dir); err != nil || fi.Mode().Perm()&0o077 != 0 {
			return fmt.Errorf("%w: %s is accessible by other users", ErrInsecurePath, dir)
		}
	}
	return nil
}

// PrepareDir makes dir an absolute, private, symlink-free directory outside
// any Git work tree (checked on the lexical and the resolved real path) and
// returns its absolute path.
func PrepareDir(dir string) (string, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	if err := RejectSymlinkComponents(abs); err != nil {
		return "", err
	}
	if repo := EnclosingGitRepo(abs); repo != "" {
		return "", fmt.Errorf("%w: %s is inside the Git work tree %s", ErrInsecurePath, abs, repo)
	}
	if err := EnsurePrivateDir(abs); err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}
	if real != abs {
		return "", fmt.Errorf("%w: %s resolves to %s", ErrInsecurePath, abs, real)
	}
	if repo := EnclosingGitRepo(real); repo != "" {
		return "", fmt.Errorf("%w: %s is inside the Git work tree %s", ErrInsecurePath, real, repo)
	}
	return abs, nil
}

// PrivateFile reports whether a regular file's metadata is acceptable for a
// secret or lock file: owned by the current user and, on POSIX, not
// accessible by group/other.
func PrivateFile(fi os.FileInfo) bool {
	if !fi.Mode().IsRegular() || !OwnedByCurrentUser(fi) {
		return false
	}
	return !POSIXPermissions || fi.Mode().Perm()&0o077 == 0
}
