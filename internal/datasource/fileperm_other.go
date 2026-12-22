//go:build !unix

package datasource

import (
	"fmt"
	"os"
)

// On non-Unix platforms POSIX ownership is unavailable; refuse symlinks via Lstat.
func ownedByCurrentUser(os.FileInfo) bool { return true }

func openNoFollow(path string) (*os.File, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w: credential file is a symlink", ErrInsecureCredentialPath)
	}
	return os.Open(path)
}

func isSymlinkLoop(error) bool { return false }
