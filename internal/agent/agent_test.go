package agent

import (
	"context"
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
		WorktreePath: "/tmp/wt/task-1",
		BranchName:   "task/update-guide",
		BaseBranch:   "main",
		TaskTitle:    "更新安装指南",
		UserNote:     "补充 macOS 签名步骤",
		PRNumber:     18,
		HasRemotePR:  true,
	})
	for _, want := range []string{
		"「更新安装指南」squash 合并到 `main`",
		"`task/update-guide`（目录 `/tmp/wt/task-1`）",
		"补充 macOS 签名步骤",
		"`gh pr merge 18 --squash`",
		"`git -C /tmp/wt/task-1 merge origin/main`",
		"`git -C <目录>`",
		"不要覆盖",
		"Iris 会自动核对",
	} {
		if !strings.Contains(remotePrompt, want) {
			t.Fatalf("remote merge prompt missing %q:\n%s", want, remotePrompt)
		}
	}
	if strings.Contains(remotePrompt, "--delete-branch") {
		t.Fatalf("--delete-branch fails inside a worktree and must not be suggested:\n%s", remotePrompt)
	}

	localPrompt := BuildMergePrompt(PromptInput{
		RepoPath:     "/tmp/local-repo",
		WorktreePath: "/tmp/wt/task-2",
		BranchName:   "task/local-edit",
		BaseBranch:   "main",
		TaskTitle:    "本地整理",
	})
	for _, want := range []string{
		"git -C /tmp/local-repo status",
		"git -C /tmp/local-repo merge --squash task/local-edit",
		`git -C /tmp/local-repo commit -m "docs: 本地整理"`,
	} {
		if !strings.Contains(localPrompt, want) {
			t.Fatalf("local merge prompt missing %q:\n%s", want, localPrompt)
		}
	}
	if strings.Contains(localPrompt, "gh pr merge") {
		t.Fatalf("local merge prompt should not mention gh pr merge:\n%s", localPrompt)
	}
	if n := len([]rune(localPrompt)); n > 600 {
		t.Fatalf("merge prompt should stay short, got %d chars:\n%s", n, localPrompt)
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

	mainPrompt := BuildEditPrompt(EditPromptInput{
		WorktreePath: "/tmp/repo-main",
		TaskTitle:    "主分支 (main)",
		ActiveFile:   "README.md",
		Instruction:  "修正错别字",
		IsMainBranch: true,
	})
	for _, want := range []string{
		"/tmp/repo-main",
		"主分支工作目录",
		"严禁执行 git push、git commit、切换分支",
		"`README.md`",
		"修正错别字",
	} {
		if !strings.Contains(mainPrompt, want) {
			t.Fatalf("main edit prompt missing %q:\n%s", want, mainPrompt)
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

func TestBuildRunArgs(t *testing.T) {
	dirs := []string{"/repo/main"}
	cases := []struct {
		runner, mode string
		want         []string
	}{
		// Edit runs only get file-edit permissions.
		{"agy", "edit", []string{"-p", "P", "--mode", "accept-edits"}},
		{"claude", "edit", []string{"-p", "P", "--permission-mode", "acceptEdits"}},
		{"codex", "edit", []string{"exec", "P"}},
		{"gemini", "edit", []string{"-p", "P"}},
		// Merge runs must be able to run git/gh in the main checkout, or every command is auto-denied.
		{"agy", "merge", []string{"-p", "P", "--mode", "accept-edits", "--add-dir", "/repo/main", "--settings", `{"permissions":{"allow":["command(git)","command(gh)"]}}`}},
		{"claude", "merge", []string{"-p", "P", "--permission-mode", "acceptEdits", "--add-dir", "/repo/main", "--allowedTools", "Bash(git:*)", "Bash(gh:*)"}},
		{"codex", "merge", []string{"exec", "--sandbox", "danger-full-access", "P"}},
		{"gemini", "merge", []string{"-p", "P", "--include-directories", "/repo/main", "--allowed-tools", "run_shell_command(git)", "--allowed-tools", "run_shell_command(gh)"}},
	}
	for _, c := range cases {
		got, err := buildRunArgs(c.runner, c.mode, "P", dirs)
		if err != nil {
			t.Fatalf("%s/%s: unexpected error %v", c.runner, c.mode, err)
		}
		if strings.Join(got, "\x00") != strings.Join(c.want, "\x00") {
			t.Fatalf("%s/%s args:\n got  %q\n want %q", c.runner, c.mode, got, c.want)
		}
	}
	if _, err := buildRunArgs("unknown-cli", "merge", "P", nil); err == nil {
		t.Fatalf("expected error for unsupported runner")
	}
}

func TestRunnerVerifyDecidesMergeOutcome(t *testing.T) {
	binDir := t.TempDir()
	// Headless agents exit 0 even when their git commands were denied.
	writeExecScript(t, binDir, "agy", "#!/bin/sh\necho \"permission auto-denied\"\nexit 0\n")
	writeExecScript(t, binDir, "gemini", "#!/bin/sh\necho \"merged, but cleanup failed\" >&2\nexit 1\n")
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	run := func(runner string, verify VerifyResult) (LogEvent, string) {
		t.Helper()
		r := NewRunner()
		var mu sync.Mutex
		var logs strings.Builder
		final := make(chan LogEvent, 1)
		opts := RunOptions{Verify: func(context.Context) VerifyResult { return verify }}
		if err := r.StartWithOptions("task-v", "merge", runner, t.TempDir(), "merge it", opts, func(ev LogEvent) {
			mu.Lock()
			logs.WriteString(ev.Chunk)
			mu.Unlock()
			if ev.Status != "running" {
				final <- ev
			}
		}); err != nil {
			t.Fatalf("StartWithOptions(%s): %v", runner, err)
		}
		select {
		case ev := <-final:
			mu.Lock()
			defer mu.Unlock()
			return ev, logs.String()
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for %s run", runner)
		}
		return LogEvent{}, ""
	}

	ev, logs := run("agy", VerifyResult{OK: false, Message: "草稿变更尚未合并到 main。"})
	if ev.Status != "error" || !strings.Contains(ev.Chunk, "尚未合并到 main") {
		t.Fatalf("exit 0 without a merge must be reported as error, got %+v", ev)
	}
	if strings.Contains(logs, "合并任务已结束") {
		t.Fatalf("must not claim completion when verification fails: %q", logs)
	}

	ev, _ = run("gemini", VerifyResult{OK: true, Message: "已确认 GitHub PR #3 已合并到 main。"})
	if ev.Status != "done" || !strings.Contains(ev.Chunk, "已确认") {
		t.Fatalf("verified merge must be reported as done even if the CLI exited non-zero, got %+v", ev)
	}
}

func TestWithWebFetch(t *testing.T) {
	cases := []struct {
		runner string
		in     []string
		want   []string
	}{
		{"claude", []string{"-p", "P", "--permission-mode", "acceptEdits"}, []string{"-p", "P", "--permission-mode", "acceptEdits", "--allowedTools", "WebFetch"}},
		{"claude", []string{"-p", "P", "--allowedTools", "Bash(git:*)"}, []string{"-p", "P", "--allowedTools", "Bash(git:*)", "WebFetch"}},
		{"gemini", []string{"-p", "P"}, []string{"-p", "P", "--allowed-tools", "web_fetch"}},
		{"agy", []string{"-p", "P"}, []string{"-p", "P"}},
		{"codex", []string{"exec", "P"}, []string{"exec", "P"}},
	}
	for _, c := range cases {
		got := withWebFetch(c.runner, append([]string(nil), c.in...))
		if strings.Join(got, "\x00") != strings.Join(c.want, "\x00") {
			t.Fatalf("%s: got %q want %q", c.runner, got, c.want)
		}
	}
}

func TestBuildIngestPrompt(t *testing.T) {
	p := BuildIngestPrompt(IngestPromptInput{
		WorktreePath: "/wt/task-1",
		BatchDir:     ".iris-inbox/b1",
		PlanPath:     ".iris-inbox/b1/plan.json",
		FallbackDir:  "inbox",
		Items:        []string{".iris-inbox/b1/files/report.pdf"},
		URLs:         []string{"https://example.com/post"},
		Note:         "放到调研目录",
	})
	for _, want := range []string{
		"`/wt/task-1`",
		"`.iris-inbox/b1/files/report.pdf`",
		"https://example.com/post",
		"放到调研目录",
		"`.iris-inbox/b1/plan.json`",
		"\"from\": \".iris-inbox/b1/files/",
		"`inbox/`",
		"6. 将移动方案写入",
		"\"consumed\"",
	} {
		if !strings.Contains(p, want) {
			t.Fatalf("prompt missing %q:\n%s", want, p)
		}
	}
	noLinks := BuildIngestPrompt(IngestPromptInput{BatchDir: "b", PlanPath: "b/plan.json", FallbackDir: "inbox", Items: []string{"b/files/x.md"}})
	if strings.Contains(noLinks, "待收录链接") || !strings.Contains(noLinks, "5. 将移动方案写入") {
		t.Fatalf("prompt without links should skip the link step:\n%s", noLinks)
	}
}

func TestBuildEditPromptWithFocusFiles(t *testing.T) {
	prompt := BuildEditPrompt(EditPromptInput{
		WorktreePath: "/tmp/wt/draft-3",
		TaskTitle:    "对比三篇方案",
		ActiveFile:   "stale/single.md",
		Instruction:  "总结这几篇的异同",
		FocusFiles:   []string{"docs/a.md", " docs/b.md ", "docs/a.md", "../escape.md", "/etc/passwd", ".git/config", "notes\\c.md", "", "x/./y.md"},
	})
	for _, want := range []string{
		"聚焦文档",
		"共 4 篇",
		"  - `docs/a.md`\n  - `docs/b.md`\n  - `notes/c.md`\n  - `x/y.md`\n",
		"总结这几篇的异同",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("focused prompt missing %q:\n%s", want, prompt)
		}
	}
	for _, banned := range []string{"stale/single.md", "escape.md", "/etc/passwd", ".git/config", "当前文档"} {
		if strings.Contains(prompt, banned) {
			t.Fatalf("focused prompt should not contain %q:\n%s", banned, prompt)
		}
	}

	// Without (valid) focus files the single-document prompt is unchanged.
	single := EditPromptInput{WorktreePath: "/tmp/wt", ActiveFile: "docs/arch.md", Instruction: "润色"}
	withInvalid := single
	withInvalid.FocusFiles = []string{"../x.md", "  "}
	if BuildEditPrompt(single) != BuildEditPrompt(withInvalid) {
		t.Fatal("invalid focus files must not change the single-document prompt")
	}
	if !strings.Contains(BuildEditPrompt(single), "- **当前文档**：`docs/arch.md`") {
		t.Fatal("single-document prompt lost its current document")
	}
}

func TestNormalizeFocusFilesCapAndOrder(t *testing.T) {
	files := make([]string, 0, MaxFocusFiles+10)
	for i := MaxFocusFiles + 9; i >= 0; i-- {
		files = append(files, "d/"+strings.Repeat("x", i%7+1)+"-"+string(rune('a'+i%26))+".md")
	}
	got := NormalizeFocusFiles(files)
	if len(got) > MaxFocusFiles {
		t.Fatalf("cap exceeded: %d", len(got))
	}
	if got[0] != files[0] {
		t.Fatalf("order not kept: %q vs %q", got[0], files[0])
	}
	if out := NormalizeFocusFiles([]string{"a`b.md", "c:\\x.md", "ok.md"}); len(out) != 1 || out[0] != "ok.md" {
		t.Fatalf("unsafe names kept: %v", out)
	}
}

func TestWithFocusFiles(t *testing.T) {
	if got := WithFocusFiles("继续", nil); got != "继续" {
		t.Fatalf("message changed without focus files: %q", got)
	}
	if got := WithFocusFiles("继续", []string{"../x.md"}); got != "继续" {
		t.Fatalf("message changed with only invalid focus files: %q", got)
	}
	got := WithFocusFiles("请对比", []string{"a.md", "b/c.md"})
	if !strings.HasPrefix(got, "（用户正在连贯阅读以下 2 篇文档") || !strings.Contains(got, "  - `a.md`\n  - `b/c.md`\n") || !strings.HasSuffix(got, "\n请对比") {
		t.Fatalf("unexpected focused message:\n%s", got)
	}
}
