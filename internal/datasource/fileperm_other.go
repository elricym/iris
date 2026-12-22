//go:build !unix

package datasource

import "os"

// POSIX ownership is unavailable; access is limited by the per-user profile directory.
func ownedByCurrentUser(os.FileInfo) bool { return true }
