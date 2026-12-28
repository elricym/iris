//go:build nsh

package updater

import "context"

// The experiment has a different bundle identifier and must never install a
// release for the production MyGo app.
type defaultBackend struct{}

func (defaultBackend) Enabled() bool                          { return false }
func (defaultBackend) IsDev() bool                            { return true }
func (defaultBackend) CurrentVersion() string                 { return "nsh-experiment" }
func (defaultBackend) DisabledReason() string                 { return DisabledDevBuild }
func (defaultBackend) Check(context.Context) (Release, error) { return nil, nil }
func (defaultBackend) Relaunch()                              {}
