package agent

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"time"

	"iris/internal/gitcli"
)

// PromptInput carries all context needed to construct a safe, structured merge prompt.
type PromptInput struct {
	RepoPath     string   `json:"repoPath"`
	RepoName     string   `json:"repoName"`
	WorktreePath string   `json:"worktreePath"`
	BranchName   string   `json:"branchName"`
	BaseBranch   string   `json:"baseBranch"`
	TaskTitle    string   `json:"taskTitle"`
	UserNote     string   `json:"userNote"`
	PRNumber     int      `json:"prNumber"`
	PRURL        string   `json:"prUrl"`
	ChangedFiles []string `json:"changedFiles"`
	HasRemotePR  bool     `json:"hasRemotePr"`
}

// EditPromptInput carries context for invoking an AI agent to directly edit files in a Task worktree.
type EditPromptInput struct {
	WorktreePath string `json:"worktreePath"`
	TaskTitle    string `json:"taskTitle"`
	ActiveFile   string `json:"activeFile"`
	Instruction  string `json:"instruction"`
}

// LogEvent streams real-time progress from a local Agent CLI run to the frontend.
type LogEvent struct {
	TaskID    string `json:"taskId"`
	Mode      string `json:"mode"`   // "merge", "edit", or "session"
	Runner    string `json:"runner"` // "agy", "claude", "codex", "gemini"
	Status    string `json:"status"` // running, done, error, stopped
	Chunk     string `json:"chunk"`
	Timestamp string `json:"timestamp"`
}

// BuildMergePrompt generates a structured Chinese prompt instructing an AI Agent
// to review, resolve mechanical conflicts, escalate semantic conflicts, and merge cleanly.
func BuildMergePrompt(in PromptInput) string {
	var b strings.Builder

	b.WriteString("你正在协助一位非工程师用户将文档草稿任务安全地合并回知识库主分支。请严格按以下规范执行：\n\n")
	b.WriteString("## 任务上下文\n")
	fmt.Fprintf(&b, "- **知识库**：%s (`%s`)\n", in.RepoName, in.RepoPath)
	fmt.Fprintf(&b, "- **任务名称**：%s\n", in.TaskTitle)
	fmt.Fprintf(&b, "- **草稿分支**：`%s` → 目标主分支 `%s`\n", in.BranchName, in.BaseBranch)
	if in.WorktreePath != "" {
		fmt.Fprintf(&b, "- **任务 Worktree 路径**：`%s`\n", in.WorktreePath)
	}
	if in.HasRemotePR && in.PRNumber > 0 {
		fmt.Fprintf(&b, "- **GitHub PR**：#%d (%s)\n", in.PRNumber, in.PRURL)
	} else {
		b.WriteString("- **合并模式**：本地分支合并（当前仓库未创建远端 PR）\n")
	}
	if strings.TrimSpace(in.UserNote) != "" {
		fmt.Fprintf(&b, "- **作者修改说明**：%s\n", strings.TrimSpace(in.UserNote))
	}
	if len(in.ChangedFiles) > 0 {
		b.WriteString("- **涉及改动文件**：\n")
		for _, f := range in.ChangedFiles {
			fmt.Fprintf(&b, "  - `%s`\n", f)
		}
	}

	b.WriteString("\n## 执行步骤与安全守则\n")
	b.WriteString("0. 你只被授权运行 `git` 和 `gh` 命令。请用 `git -C <目录>` 指定目录，不要使用 `cd ... &&` 这类组合命令。\n")
	if in.HasRemotePR && in.PRNumber > 0 {
		fmt.Fprintf(&b, "1. 在 `%s` 中执行 `git fetch origin`，检查分支 `%s` 与最新 `origin/%s` 的差异。\n", in.WorktreePath, in.BranchName, in.BaseBranch)
	} else {
		fmt.Fprintf(&b, "1. 检查分支 `%s` 与主分支 `%s` 的差异。\n", in.BranchName, in.BaseBranch)
	}
	b.WriteString("2. **文档质量检查**：\n")
	b.WriteString("   - 确认 Markdown 标题层级、代码块闭合与列表格式无损坏。\n")
	b.WriteString("   - 检查图片引用是否均为有效相对路径，检查 `[[双链]]` 指向的文档是否存在。\n")
	b.WriteString("3. **冲突处理原则（关键）**：\n")
	b.WriteString("   - 若无冲突，或仅涉及不同段落、空行、排版等**机械冲突**：直接完成合并并推送更新。\n")
	b.WriteString("   - 若与主分支最新内容存在**语义冲突**（同一段落、数据、结论被并行修改为不同含义）：**严禁擅自覆盖**！请立刻停止合并，用通俗中文给出「主分支版本」与「本次草稿版本」的简明对比，并提出推荐合并方案等待用户确认。\n")
	if in.HasRemotePR && in.PRNumber > 0 {
		// No --delete-branch: the draft branch is checked out in its worktree, so gh's local
		// cleanup (switching to the base branch) fails there. Iris removes the worktree later.
		fmt.Fprintf(&b, "4. 通过检查且无未决语义冲突后，执行 `gh pr merge %d --squash` 完成合并。\n", in.PRNumber)
	} else {
		fmt.Fprintf(&b, "4. 通过检查且无未决语义冲突后，在 `%s` 中将 `%s` 以 Squash 方式合并回 `%s`：\n", in.RepoPath, in.BranchName, in.BaseBranch)
		fmt.Fprintf(&b, "   - 先用 `git -C %s status` 确认主目录当前位于 `%s` 分支且没有未提交改动；不满足时停止并告诉用户，不要切换分支或丢弃改动。\n", in.RepoPath, in.BaseBranch)
		fmt.Fprintf(&b, "   - 依次执行 `git -C %s merge --squash %s` 与 `git -C %s commit -m \"docs: %s\"`。\n", in.RepoPath, in.BranchName, in.RepoPath, in.TaskTitle)
	}
	b.WriteString("5. 最后用 **3 句通俗易懂的中文**向用户汇报：合并结果、主要改了什么、是否需要注意的事项（不要输出晦涩的 git 日志）。\n")
	b.WriteString("6. 只有在合并命令真正执行成功后才能说「已合并」。如果命令被拒绝或失败，请如实说明原因；Iris 会在你结束后自动核对合并结果。\n")

	return b.String()
}

// BuildEditPrompt generates a focused prompt for an AI Agent to edit documents inside a Task worktree.
func BuildEditPrompt(in EditPromptInput) string {
	var b strings.Builder

	b.WriteString("你正在 Iris 的隔离草稿沙盒（Git Worktree）中协助用户直接修改知识库文档。\n\n")
	b.WriteString("## 当前工作上下文\n")
	fmt.Fprintf(&b, "- **沙盒目录**：`%s`（请仅在此目录内修改文件，不要执行 git push 或合并主分支）\n", in.WorktreePath)
	if strings.TrimSpace(in.TaskTitle) != "" {
		fmt.Fprintf(&b, "- **当前任务**：%s\n", strings.TrimSpace(in.TaskTitle))
	}
	if strings.TrimSpace(in.ActiveFile) != "" {
		fmt.Fprintf(&b, "- **当前正在阅读/编辑的文档**：`%s`\n", strings.TrimSpace(in.ActiveFile))
	}
	b.WriteString("\n## 用户修改需求\n")
	b.WriteString(strings.TrimSpace(in.Instruction))
	b.WriteString("\n\n## 执行要求\n")
	b.WriteString("1. 直接修改对应的 Markdown 文件并保存到磁盘。\n")
	b.WriteString("2. 保留原有的 Markdown 结构、`[[双链]]` 引用与相对路径图片，不要破坏无关段落。\n")
	b.WriteString("3. 修改完成后，用简明中文总结你改动了哪些文件与核心变更点。\n")

	return b.String()
}

// Runner manages running local Agent CLIs (agy, claude, codex, gemini) with cancellation.
type Runner struct {
	mu       sync.Mutex
	cancels  map[string]context.CancelFunc
	workDirs map[string]string
}

// NewRunner creates a Runner instance.
func NewRunner() *Runner {
	return &Runner{
		cancels:  make(map[string]context.CancelFunc),
		workDirs: make(map[string]string),
	}
}

// ActiveCount returns the number of currently running Agent CLI processes.
func (r *Runner) ActiveCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.cancels)
}

// HasActiveWorkDir reports whether any running Agent CLI process is operating inside workDir.
func (r *Runner) HasActiveWorkDir(workDir string) bool {
	target := strings.TrimSpace(workDir)
	if target == "" {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, dir := range r.workDirs {
		if dir == target {
			return true
		}
	}
	return false
}

func runKey(taskID, mode string) string {
	return taskID + ":" + mode
}

// Stop cancels an active Agent run for taskID and mode (or all modes when mode is empty).
func (r *Runner) Stop(taskID, mode string) bool {
	r.mu.Lock()
	var cancelled bool
	if mode == "" {
		for _, m := range []string{"merge", "edit", "session"} {
			k := runKey(taskID, m)
			if cancel, ok := r.cancels[k]; ok {
				delete(r.cancels, k)
				delete(r.workDirs, k)
				if cancel != nil {
					cancel()
					cancelled = true
				}
			}
		}
	} else {
		k := runKey(taskID, mode)
		if cancel, ok := r.cancels[k]; ok {
			delete(r.cancels, k)
			delete(r.workDirs, k)
			if cancel != nil {
				cancel()
				cancelled = true
			}
		}
	}
	r.mu.Unlock()
	return cancelled
}

// RunOptions tunes a single Agent CLI run started with StartWithOptions.
type RunOptions struct {
	// ExtraDirs are additional directories the agent may work in besides workDir
	// (for merges: the main checkout that the draft is merged back into).
	ExtraDirs []string
	// Verify, when set, runs after the CLI exits and decides the final status. An exit code of 0
	// is not proof of success: a headless agent whose commands were auto-denied still exits 0.
	Verify func(ctx context.Context) VerifyResult
}

// VerifyResult is the outcome of RunOptions.Verify.
type VerifyResult struct {
	OK      bool
	Message string
}

// buildRunArgs returns the CLI arguments for a one-shot run of runnerName.
//
// Headless runs cannot answer permission prompts, so anything not pre-approved is auto-denied.
// Edit runs only need file edits. Merge runs must also execute git/gh, so they pre-approve
// exactly those two commands (or, for codex, whose sandbox keeps .git read-only and blocks the
// network, run without the sandbox) and get access to the main checkout in extraDirs.
func buildRunArgs(runnerName, mode, prompt string, extraDirs []string) ([]string, error) {
	merge := mode == "merge"
	switch runnerName {
	case "agy":
		args := []string{"-p", prompt, "--mode", "accept-edits"}
		if merge {
			for _, d := range extraDirs {
				args = append(args, "--add-dir", d)
			}
			args = append(args, "--settings", `{"permissions":{"allow":["command(git)","command(gh)"]}}`)
		}
		return args, nil
	case "claude":
		args := []string{"-p", prompt, "--permission-mode", "acceptEdits"}
		if merge {
			for _, d := range extraDirs {
				args = append(args, "--add-dir", d)
			}
			// Variadic flag: keep it last so it cannot swallow other arguments.
			args = append(args, "--allowedTools", "Bash(git:*)", "Bash(gh:*)")
		}
		return args, nil
	case "codex":
		if merge {
			return []string{"exec", "--sandbox", "danger-full-access", prompt}, nil
		}
		return []string{"exec", prompt}, nil
	case "gemini":
		args := []string{"-p", prompt}
		if merge {
			for _, d := range extraDirs {
				args = append(args, "--include-directories", d)
			}
			args = append(args, "--allowed-tools", "run_shell_command(git)", "--allowed-tools", "run_shell_command(gh)")
		}
		return args, nil
	default:
		return nil, fmt.Errorf("暂不支持的 Agent CLI: %s", runnerName)
	}
}

// Start launches the requested local Agent CLI asynchronously and streams logs to emit.
func (r *Runner) Start(taskID, mode, runnerName, workDir, prompt string, emit func(LogEvent)) error {
	return r.StartWithOptions(taskID, mode, runnerName, workDir, prompt, RunOptions{}, emit)
}

// StartWithOptions is Start with extra directories and an optional post-run verification.
func (r *Runner) StartWithOptions(taskID, mode, runnerName, workDir, prompt string, opts RunOptions, emit func(LogEvent)) error {
	if mode == "" {
		mode = "merge"
	}

	args, err := buildRunArgs(runnerName, mode, prompt, opts.ExtraDirs)
	if err != nil {
		return err
	}

	startMsg := fmt.Sprintf("已启动本机 %s Agent，正在执行合并流程...\n", runnerName)
	doneMsg := "\nAgent 合并流程执行完成。\n"
	if mode == "edit" {
		startMsg = fmt.Sprintf("已启动本机 %s Agent，正在修改文档...\n", runnerName)
		doneMsg = "\nAgent 文档修改已完成，已自动刷新内容。\n"
	}

	return r.startCommand(taskID, mode, runnerName, workDir, args, startMsg, doneMsg, opts.Verify, emit)
}

// ResumeSession continues an existing local Agent CLI session (agy, claude, codex, gemini)
// with a follow-up message in workDir and streams its reply to emit.
func (r *Runner) ResumeSession(sessionKey, runnerName, sessionID, workDir, message string, emit func(LogEvent)) error {
	if !isSafeSessionID(sessionID) {
		return fmt.Errorf("无效的会话 ID: %s", sessionID)
	}
	msg := strings.TrimSpace(message)
	if msg == "" {
		return fmt.Errorf("请输入要发送的对话内容")
	}

	var args []string
	switch runnerName {
	case "agy":
		args = []string{"-p", msg, "--resume", sessionID, "--mode", "accept-edits"}
	case "claude":
		args = []string{"-p", msg, "--resume", sessionID, "--permission-mode", "acceptEdits"}
	case "codex":
		args = []string{"exec", "resume", sessionID, msg}
	case "gemini":
		args = []string{"-p", msg, "--resume", sessionID}
	default:
		return fmt.Errorf("暂不支持继续此 Agent 的会话: %s", runnerName)
	}

	return r.startCommand(sessionKey, "session", runnerName, workDir, args, "", "", nil, emit)
}

func (r *Runner) startCommand(taskID, mode, runnerName, workDir string, args []string, startMsg, doneMsg string, verify func(context.Context) VerifyResult, emit func(LogEvent)) error {
	r.Stop(taskID, mode)

	bin := gitcli.LookBinary(runnerName)
	if bin == "" {
		return fmt.Errorf("未在本机检测到 `%s` CLI，请确认已安装，或先复制 Prompt 交给外部 Agent 执行", runnerName)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	key := runKey(taskID, mode)
	r.mu.Lock()
	r.cancels[key] = cancel
	r.workDirs[key] = workDir
	r.mu.Unlock()

	emit(LogEvent{
		TaskID:    taskID,
		Mode:      mode,
		Runner:    runnerName,
		Status:    "running",
		Chunk:     startMsg,
		Timestamp: time.Now().Format(time.RFC3339),
	})

	go func() {
		defer func() {
			cancel()
			r.mu.Lock()
			delete(r.cancels, key)
			delete(r.workDirs, key)
			r.mu.Unlock()
		}()

		cmd := exec.CommandContext(ctx, bin, args...)
		configureCmdProcessGroup(cmd)
		cmd.Dir = workDir
		cmd.Env = gitcli.AugmentedEnv()

		stdoutW := newLineEmitterWriter(func(line string) {
			emit(LogEvent{
				TaskID:    taskID,
				Mode:      mode,
				Runner:    runnerName,
				Status:    "running",
				Chunk:     line,
				Timestamp: time.Now().Format(time.RFC3339),
			})
		})
		stderrW := newLineEmitterWriter(func(line string) {
			emit(LogEvent{
				TaskID:    taskID,
				Mode:      mode,
				Runner:    runnerName,
				Status:    "running",
				Chunk:     line,
				Timestamp: time.Now().Format(time.RFC3339),
			})
		})
		cmd.Stdout = stdoutW
		cmd.Stderr = stderrW

		if err := cmd.Start(); err != nil {
			emit(LogEvent{TaskID: taskID, Mode: mode, Runner: runnerName, Status: "error", Chunk: fmt.Sprintf("启动失败: %v", err), Timestamp: time.Now().Format(time.RFC3339)})
			return
		}

		waitErr := cmd.Wait()
		stdoutW.Flush()
		stderrW.Flush()
		if ctx.Err() == context.Canceled {
			emit(LogEvent{
				TaskID:    taskID,
				Mode:      mode,
				Runner:    runnerName,
				Status:    "stopped",
				Chunk:     "\n已手动停止 Agent 执行。\n",
				Timestamp: time.Now().Format(time.RFC3339),
			})
			return
		}
		if verify != nil {
			emit(LogEvent{TaskID: taskID, Mode: mode, Runner: runnerName, Status: "running", Chunk: "\n正在核对合并结果…\n", Timestamp: time.Now().Format(time.RFC3339)})
			vctx, vcancel := context.WithTimeout(context.Background(), 30*time.Second)
			res := verify(vctx)
			vcancel()
			status, chunk := "done", "\n"+res.Message+"\n"
			if !res.OK {
				status = "error"
				if waitErr != nil {
					chunk = fmt.Sprintf("\nAgent 退出并返回错误: %v", waitErr) + chunk
				}
			}
			emit(LogEvent{TaskID: taskID, Mode: mode, Runner: runnerName, Status: status, Chunk: chunk, Timestamp: time.Now().Format(time.RFC3339)})
			return
		}
		if waitErr != nil {
			emit(LogEvent{
				TaskID:    taskID,
				Mode:      mode,
				Runner:    runnerName,
				Status:    "error",
				Chunk:     fmt.Sprintf("\nAgent 退出并返回错误: %v\n", waitErr),
				Timestamp: time.Now().Format(time.RFC3339),
			})
			return
		}

		emit(LogEvent{
			TaskID:    taskID,
			Mode:      mode,
			Runner:    runnerName,
			Status:    "done",
			Chunk:     doneMsg,
			Timestamp: time.Now().Format(time.RFC3339),
		})
	}()

	return nil
}

type lineEmitterWriter struct {
	mu   sync.Mutex
	buf  bytes.Buffer
	emit func(string)
}

func newLineEmitterWriter(emit func(string)) *lineEmitterWriter {
	return &lineEmitterWriter{emit: emit}
}

func (w *lineEmitterWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()

	w.buf.Write(p)
	for {
		data := w.buf.Bytes()
		idx := bytes.IndexByte(data, '\n')
		if idx < 0 {
			break
		}
		line := strings.TrimSuffix(string(data[:idx]), "\r")
		w.buf.Next(idx + 1)
		w.emit(line + "\n")
	}
	return len(p), nil
}

func (w *lineEmitterWriter) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()

	if w.buf.Len() == 0 {
		return
	}
	line := strings.TrimSuffix(w.buf.String(), "\r")
	w.buf.Reset()
	w.emit(line + "\n")
}
