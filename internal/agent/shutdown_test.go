//go:build unix

package agent

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestShutdownWaitsForStoppedRuns(t *testing.T) {
	dir := t.TempDir()
	writeExecScript(t, dir, "codex", "#!/bin/sh\necho started\nsleep 30\n")
	t.Setenv("PATH", dir+string(filepath.ListSeparator)+os.Getenv("PATH"))
	runner := NewRunner()
	stopped := make(chan string, 2)
	started := make(chan string, 2)
	for _, id := range []string{"A", "B"} {
		if err := runner.Start(id, "edit", "codex", dir, "hello", func(ev LogEvent) {
			if strings.TrimSpace(ev.Chunk) == "started" {
				started <- ev.TaskID
			}
			if ev.Status == "stopped" {
				stopped <- ev.TaskID
			}
		}); err != nil {
			t.Fatal(err)
		}
	}
	// Both groups must actually have started before we cancel them.
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	for range 2 {
		select {
		case <-started:
		case <-ctx.Done():
			runner.Shutdown()
			t.Fatal("test agents did not start")
		}
	}
	finished := make(chan struct{})
	go func() { runner.Shutdown(); close(finished) }()
	select {
	case <-finished:
		if runner.ActiveCount() != 0 || len(stopped) != 2 {
			t.Fatalf("active %d stopped %d", runner.ActiveCount(), len(stopped))
		}
	case <-ctx.Done():
		t.Fatal("shutdown did not drain the child process groups")
	}
}
