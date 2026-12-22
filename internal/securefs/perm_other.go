//go:build !unix

package securefs

import "os"

// POSIXPermissions is false: on Windows os.Chmod only toggles the read-only
// attribute and FileMode permission bits are synthesized, so mode-bit checks
// are skipped and access relies on the per-user profile directory ACLs.
const POSIXPermissions = false

// OwnedByCurrentUser cannot be determined from FileInfo here.
func OwnedByCurrentUser(os.FileInfo) bool { return true }
