//go:build !(darwin || dragonfly || freebsd || linux || netbsd || openbsd || windows)

package mcpclient

import "os"

// Platforms without flock/LockFileEx get in-process coordination only (the
// per-path mutex in FileLocker.Lock).
func tryLockFile(*os.File) (bool, error) { return true, nil }

func unlockFile(*os.File) {}
