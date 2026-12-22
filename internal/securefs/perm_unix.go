//go:build unix

package securefs

import (
	"os"
	"syscall"
)

// POSIXPermissions is true where mode bits and ownership are enforced by the OS.
const POSIXPermissions = true

// OwnedByCurrentUser reports whether fi belongs to the effective user.
func OwnedByCurrentUser(fi os.FileInfo) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Getuid()
}
