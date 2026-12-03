package agent

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func writeExecScript(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatalf("write script %s: %v", name, err)
	}
	return p
}

func TestBuildMergePrompt(t *testing.T) {
	remotePrompt := BuildMergePrompt(PromptInput{
		RepoPath:     "/tmp/docs-repo",
		RepoName:     "docs-repo",
		WorktreePath: "/tmp/wt/task-1",
		BranchName:   "task/update-guide",
		BaseBranch:   "main",
		TaskTitle:    "更新安装指南",
		UserNote:     "补充 macOS 签名步骤",
		PRNumber:     18,
		PRURL:        "https://github.com/example/docs-repo/pull/18",
		ChangedFiles: []string{"README.md", "docs/install.md"},
		HasRemotePR:  true,
	})
	for _, want := range []string{
		"docs-repo",
		"/tmp/wt/task-1",
		"task/update-guide",
		"#18 (https://github.com/example/docs-repo/pull/18)",
		"补充 macOS 签名步骤",
		"`docs/install.md`",
		"gh pr merge 18 --squash --delete-branch",
		"语义冲突",
	} {
		if !strings.Contains(remotePrompt, want) {
			t.Fatalf("remote merge prompt missing %q:\n%s", want, remotePrompt)
		}
	}

	localPrompt := BuildMergePrompt(PromptInput{
		RepoPath:   "/tmp/local-repo",
		RepoName:   "local-repo",
		BranchName: "task/local-edit",
		BaseBranch: "main",
		TaskTitle:  "本地整理",
	})
	if !strings.Contains(localPrompt, "本地分支合并") || !strings.Contains(localPrompt, "Squash 方式合并回 `main`") {
		t.Fatalf("local merge prompt missing local merge instructions:\n%s", localPrompt)
	}
	if strings.Contains(localPrompt, "gh pr merge") {
		t.Fatalf("local merge prompt should not mention gh pr merge:\n%s", localPrompt)
	}
}

func TestBuildEditPrompt(t *testing.T) {
	prompt := BuildEditPrompt(EditPromptInput{
		WorktreePath: "/tmp/wt/draft-2",
		TaskTitle:    "润色架构说明",
		ActiveFile:   "docs/arch.md",
		Instruction:  "  将第三节拆成更清晰的小标题  ",
	})
	for _, want := range []string{
		"/tmp/wt/draft-2",
		"不要执行 git push 或合并主分支",
		"润色架构说明",
		"`docs/arch.md`",
		"将第三节拆成更清晰的小标题",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("edit prompt missing %q:\n%s", want, prompt)
		}
	}
}

func TestRunnerStartStreamingErrorAndStop(t *testing.T) {
	r := NewRunner()

	// Unsupported runner rejected immediately
	if err := r.Start("t1", "edit", "unknown-cli", t.TempDir(), "hi", func(LogEvent) {}); err == nil {
		t.Fatalf("expected error for unsupported runner")
	}

	binDir := t.TempDir()
	// Fake claude CLI prints its args to stdout and a line to stderr
	writeExecScript(t, binDir, "claude", `#!/bin/sh
echo "ARGS:$*"
echo "stderr-note" >&2
`)
	// Fake gemini CLI exits non-zero
	writeExecScript(t, binDir, "gemini", `#!/bin/sh
echo "boom" >&2
exit 2
`)
	// Fake codex CLI spawns a child process that inherits stdout/stderr pipes,
	// exercising process-group termination on both Linux (dash) and macOS.
	writeExecScript(t, binDir, "codex", `#!/bin/sh
echo "started"
sleep 30 &
wait
`)
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	// 1. Successful streaming run
	var mu sync.Mutex
	var events []LogEvent
	doneCh := make(chan LogEvent, 1)
	if err := r.Start("task-1", "edit", "claude", t.TempDir(), "polish readme", func(ev LogEvent) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
		if ev.Status == "done" || ev.Status == "error" || ev.Status == "stopped" {
			doneCh <- ev
		}
	}); err != nil {
		t.Fatalf("Runner.Start claude failed: %v", err)
	}

	select {
	case final := <-doneCh:
		if final.Status != "done" || final.Mode != "edit" || final.Runner != "claude" {
			t.Fatalf("unexpected final event: %+v", final)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for claude run")
	}

	// Wait briefly for deferred cleanup to decrement ActiveCount
	deadline := time.Now().Add(2 * time.Second)
	for r.ActiveCount() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := r.ActiveCount(); got != 0 {
		t.Fatalf("expected ActiveCount=0 after completion, got %d", got)
	}

	mu.Lock()
	var combined strings.Builder
	for _, ev := range events {
		combined.WriteString(ev.Chunk)
	}
	mu.Unlock()
	out := combined.String()
	if !strings.Contains(out, "ARGS:-p polish readme --permission-mode acceptEdits") {
		t.Fatalf("unexpected claude args output: %q", out)
	}
	if !strings.Contains(out, "stderr-note") {
		t.Fatalf("expected stderr chunk to be streamed: %q", out)
	}

	// 2. Non-zero exit emits status "error"
	errDone := make(chan LogEvent, 1)
	if err := r.Start("task-err", "merge", "gemini", t.TempDir(), "merge it", func(ev LogEvent) {
		if ev.Status == "done" || ev.Status == "error" || ev.Status == "stopped" {
			errDone <- ev
		}
	}); err != nil {
		t.Fatalf("Runner.Start gemini failed: %v", err)
	}
	select {
	case final := <-errDone:
		if final.Status != "error" {
			t.Fatalf("expected error status for failing process, got %+v", final)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for gemini error")
	}

	// 3. Stop cancels a running process and emits status "stopped"
	startedCh := make(chan struct{}, 1)
	stoppedCh := make(chan LogEvent, 1)
	if err := r.Start("task-stop", "merge", "codex", t.TempDir(), "long task", func(ev LogEvent) {
		if strings.Contains(ev.Chunk, "started") {
			select {
			case startedCh <- struct{}{}:
			default:
			}
		}
		if ev.Status == "stopped" || ev.Status == "done" || ev.Status == "error" {
			stoppedCh <- ev
		}
	}); err != nil {
		t.Fatalf("Runner.Start codex failed: %v", err)
	}
	select {
	case <-startedCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for codex to start")
	}
	if r.ActiveCount() < 1 {
		t.Fatalf("expected ActiveCount >= 1 while codex is running")
	}
	if !r.Stop("task-stop", "") {
		t.Fatalf("expected Stop to return true for active task")
	}
	if r.Stop("task-stop", "") {
		t.Fatalf("expected second Stop to return false")
	}
	select {
	case final := <-stoppedCh:
		if final.Status != "stopped" {
			t.Fatalf("expected stopped status after Stop(), got %+v", final)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for stopped event")
	}
}

func TestRunnerResumeSessionValidationAndArgs(t *testing.T) {
	r := NewRunner()

	// Validation guards
	if err := r.ResumeSession("k1", "agy", "../evil", t.TempDir(), "hello", func(LogEvent) {}); err == nil {
		t.Fatalf("expected unsafe sessionID to fail")
	}
	if err := r.ResumeSession("k1", "agy", "valid-session-1", t.TempDir(), "   ", func(LogEvent) {}); err == nil {
		t.Fatalf("expected blank message to fail")
	}
	if err := r.ResumeSession("k1", "nope", "valid-session-1", t.TempDir(), "hello", func(LogEvent) {}); err == nil {
		t.Fatalf("expected unsupported runner to fail")
	}

	binDir := t.TempDir()
	writeExecScript(t, binDir, "agy", `#!/bin/sh
echo "RESUME:$*"
`)
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	var mu sync.Mutex
	var out strings.Builder
	doneCh := make(chan LogEvent, 1)
	if err := r.ResumeSession("sess-key", "agy", "abc_123-xyz", t.TempDir(), "continue please", func(ev LogEvent) {
		mu.Lock()
		out.WriteString(ev.Chunk)
		mu.Unlock()
		if ev.Status == "done" || ev.Status == "error" || ev.Status == "stopped" {
			doneCh <- ev
		}
	}); err != nil {
		t.Fatalf("ResumeSession failed: %v", err)
	}

	select {
	case final := <-doneCh:
		if final.Status != "done" || final.Mode != "session" {
			t.Fatalf("unexpected final session event: %+v", final)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for ResumeSession")
	}

	mu.Lock()
	got := out.String()
	mu.Unlock()
	if !strings.Contains(got, "RESUME:-p continue please --resume abc_123-xyz --mode accept-edits") {
		t.Fatalf("unexpected agy resume args: %q", got)
	}
}
