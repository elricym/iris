//go:build !nsh

package updater

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/egoist/mygo"
)

type mygoRelease struct {
	up *mygo.Update
}

func (r mygoRelease) Version() string { return r.up.Version }
func (r mygoRelease) Notes() string   { return r.up.Notes }
func (r mygoRelease) Install(ctx context.Context, progress func(downloaded, total int64)) error {
	return r.up.Install(ctx, progress)
}

type defaultBackend struct{}

func (defaultBackend) Enabled() bool          { return mygo.Updater.Enabled() }
func (defaultBackend) IsDev() bool            { return mygo.IsDev() }
func (defaultBackend) CurrentVersion() string { return mygo.App.Version() }

func (defaultBackend) DisabledReason() string {
	if mygo.IsDev() {
		return DisabledDevBuild
	}
	exe, err := os.Executable()
	if err == nil {
		if resolved, rerr := filepath.EvalSymlinks(exe); rerr == nil {
			exe = resolved
		}
		if strings.Contains(exe, "/AppTranslocation/") {
			return DisabledReadOnlyLocation
		}
		if runtime.GOOS == "darwin" {
			bundle := filepath.Dir(filepath.Dir(filepath.Dir(exe)))
			if strings.HasSuffix(bundle, ".app") {
				probe, perr := os.MkdirTemp(filepath.Dir(bundle), ".iris-update-probe-")
				if perr != nil {
					return DisabledReadOnlyLocation
				}
				_ = os.Remove(probe)
			}
		}
	}
	return DisabledNotConfigured
}

func (defaultBackend) Check(ctx context.Context) (Release, error) {
	up, err := mygo.Updater.Check(ctx)
	if err != nil || up == nil {
		return nil, err
	}
	return mygoRelease{up: up}, nil
}

func (defaultBackend) Relaunch() {
	// Give the frontend RPC response a brief window to settle before tearing down the event loop.
	time.AfterFunc(80*time.Millisecond, func() {
		mygo.App.Relaunch()
	})
}
