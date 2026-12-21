package agent

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"time"

	"iris/internal/gitcli"
	"iris/internal/i18n"
)

// PromptInput carries the context needed to build a merge prompt.
type PromptInput struct {
	RepoPath     string `json:"repoPath"`
	WorktreePath string `json:"worktreePath"`
	BranchName   string `json:"branchName"`
	BaseBranch   string `json:"baseBranch"`
	TaskTitle    string `json:"taskTitle"`
	UserNote     string `json:"userNote"`
	PRNumber     int    `json:"prNumber"`
	HasRemotePR  bool   `json:"hasRemotePr"`
}

// EditPromptInput carries context for invoking an AI agent to directly edit files in a Task worktree or main branch.
type EditPromptInput struct {
	WorktreePath string `json:"worktreePath"`
	TaskTitle    string `json:"taskTitle"`
	ActiveFile   string `json:"activeFile"`
	Instruction  string `json:"instruction"`
	IsMainBranch bool   `json:"isMainBranch,omitempty"`
}

// LogEvent streams real-time progress from a local Agent CLI run to the frontend.
type LogEvent struct {
	StartFailed bool   `json:"-"`
	TaskID      string `json:"taskId"`
	Mode        string `json:"mode"`   // "merge", "edit", or "session"
	Runner      string `json:"runner"` // "agy", "claude", "codex", "gemini"
	Status      string `json:"status"` // running, done, error, stopped
	Chunk       string `json:"chunk"`
	Timestamp   string `json:"timestamp"`
}

// BuildMergePrompt generates a short, action-first prompt: merge right away, resolve
// mechanical conflicts, and only stop when both sides changed the same content differently.
func BuildMergePrompt(in PromptInput) string {
	var b strings.Builder

	fmt.Fprintf(&b, i18n.T("把文档草稿「%s」squash 合并到 `%s`。直接执行，不需要额外审查文档内容。\n"), in.TaskTitle, in.BaseBranch)
	fmt.Fprintf(&b, i18n.T("- 草稿分支：`%s`（目录 `%s`）\n"), in.BranchName, in.WorktreePath)
	fmt.Fprintf(&b, i18n.T("- 正式版目录：`%s`\n"), in.RepoPath)
	if note := strings.TrimSpace(in.UserNote); note != "" {
		fmt.Fprintf(&b, i18n.T("- 作者说明：%s\n"), note)
	}

	b.WriteString(i18n.T("\n步骤：\n"))
	if in.HasRemotePR && in.PRNumber > 0 {
		// No --delete-branch: the draft branch is checked out in its worktree, so gh's local
		// cleanup (switching to the base branch) fails there. Iris removes the worktree later.
		fmt.Fprintf(&b, i18n.T("1. 执行 `gh pr merge %d --squash`。\n"), in.PRNumber)
		fmt.Fprintf(&b, i18n.T("2. 若因冲突失败：`git -C %s fetch origin`，`git -C %s merge origin/%s`，解决冲突后提交并 `git -C %s push`，再重试第 1 步。\n"),
			in.WorktreePath, in.WorktreePath, in.BaseBranch, in.WorktreePath)
	} else {
		fmt.Fprintf(&b, i18n.T("1. 用 `git -C %s status` 确认正式版目录位于 `%s` 且没有未提交改动；否则停止并说明，不要切换分支或丢弃改动。\n"), in.RepoPath, in.BaseBranch)
		fmt.Fprintf(&b, i18n.T("2. 执行 `git -C %s merge --squash %s`，再执行 `git -C %s commit -m \"docs: %s\"`。\n"), in.RepoPath, in.BranchName, in.RepoPath, in.TaskTitle)
	}

	b.WriteString(i18n.T("\n规则：\n"))
	b.WriteString(i18n.T("- 冲突只涉及排版、空行或不同段落时，直接解决并继续；同一段内容被两边改成不同意思时停下，不要覆盖，用两三句中文对比两个版本并给出建议。\n"))
	b.WriteString(i18n.T("- 只用 `git` / `gh` 命令，用 `git -C <目录>` 指定目录，不要用 `cd ... &&`。\n"))
	b.WriteString(i18n.T("- 最后用一句中文说明结果。命令失败就如实说明，Iris 会自动核对是否真的合并。\n"))

	return b.String()
}

// BuildEditPrompt generates a focused prompt for an AI Agent to edit documents inside a Task worktree or main branch.
func BuildEditPrompt(in EditPromptInput) string {
	var b strings.Builder

	if in.IsMainBranch {
		b.WriteString(i18n.T("你正在 Iris 的**主分支工作目录**中协助用户直接修改知识库文档（用户已显式确认直接修改主分支）。\n\n"))
		b.WriteString(i18n.T("## 当前工作上下文\n"))
		fmt.Fprintf(&b, i18n.T("- **主分支目录**：`%s`（请仅在此目录内修改目标文件，严禁执行 git push、git commit、切换分支或删除无关文件）\n"), in.WorktreePath)
	} else {
		b.WriteString(i18n.T("你正在 Iris 的隔离草稿沙盒（Git Worktree）中协助用户直接修改知识库文档。\n\n"))
		b.WriteString(i18n.T("## 当前工作上下文\n"))
		fmt.Fprintf(&b, i18n.T("- **沙盒目录**：`%s`（请仅在此目录内修改文件，不要执行 git push 或合并主分支）\n"), in.WorktreePath)
	}
	if strings.TrimSpace(in.TaskTitle) != "" {
		fmt.Fprintf(&b, i18n.T("- **当前任务**：%s\n"), strings.TrimSpace(in.TaskTitle))
	}
	if strings.TrimSpace(in.ActiveFile) != "" {
		fmt.Fprintf(&b, i18n.T("- **当前正在阅读/编辑的文档**：`%s`\n"), strings.TrimSpace(in.ActiveFile))
	}
	b.WriteString(i18n.T("\n## 用户修改需求\n"))
	b.WriteString(strings.TrimSpace(in.Instruction))
	b.WriteString(i18n.T("\n\n## 执行要求\n"))
	b.WriteString(i18n.T("1. 直接修改对应的 Markdown 文件并保存到磁盘。\n"))
	b.WriteString(i18n.T("2. 保留原有的 Markdown 结构、`[[双链]]` 引用与相对路径图片，不要破坏无关段落。\n"))
	b.WriteString(i18n.T("3. 修改完成后，用简明中文总结你改动了哪些文件与核心变更点。\n"))

	return b.String()
}

// IngestPromptInput carries context for the inbox agent that files dropped or pasted material
// into the project.
type IngestPromptInput struct {
	WorktreePath string   `json:"worktreePath"`
	BatchDir     string   `json:"batchDir"`
	PlanPath     string   `json:"planPath"`
	FallbackDir  string   `json:"fallbackDir"`
	Items        []string `json:"items"`
	URLs         []string `json:"urls"`
	Note         string   `json:"note"`
}

// BuildIngestPrompt asks the Agent to decide where each staged item belongs, turn links into
// notes, and write a JSON move plan that Iris applies afterwards.
func BuildIngestPrompt(in IngestPromptInput) string {
	var b strings.Builder

	b.WriteString(i18n.T("你是 Iris 的「收件整理」Agent：用户刚把一批资料拖进或粘贴到知识库，请把它们整理进项目合适的位置。\n\n"))
	b.WriteString(i18n.T("## 工作目录\n"))
	fmt.Fprintf(&b, i18n.T("- 草稿沙盒：`%s`（独立 Git Worktree，只在这里读写，不要 git commit / push）\n"), in.WorktreePath)
	fmt.Fprintf(&b, i18n.T("- 暂存区：`%s/files/`（用户投递的原始文件，已复制到这里）\n"), in.BatchDir)

	if len(in.Items) > 0 {
		b.WriteString(i18n.T("\n## 待整理文件（路径相对沙盒根目录）\n"))
		for _, it := range in.Items {
			fmt.Fprintf(&b, "- `%s`\n", it)
		}
	}
	if len(in.URLs) > 0 {
		b.WriteString(i18n.T("\n## 待收录链接\n"))
		for _, u := range in.URLs {
			fmt.Fprintf(&b, "- %s\n", u)
		}
	}
	if note := strings.TrimSpace(in.Note); note != "" {
		b.WriteString(i18n.T("\n## 用户说明（优先遵循）\n"))
		b.WriteString(note)
		b.WriteString("\n")
	}

	b.WriteString(i18n.T("\n## 步骤\n"))
	steps := []string{
		i18n.T("先浏览沙盒现有的目录结构、命名习惯和 README / 索引文档，理解项目是怎么组织的。"),
		i18n.T("阅读每个待整理文件的内容（`pasted-*.md` 是用户粘贴的文本），判断它属于哪个已有目录；确实没有合适目录时才新建，目录名沿用项目现有的语言和风格。"),
		i18n.T("给文件起一个能看出内容的文件名（保留原扩展名）；粘贴的文本按内容整理成规范的 Markdown 笔记。"),
	}
	if len(in.URLs) > 0 {
		steps = append(steps, i18n.T("对每个链接：尝试读取网页，在合适目录新建一篇 Markdown 笔记，包含标题、原始链接、摘要和要点；读取失败也要建一篇只含标题和链接的书签笔记。"))
	}
	steps = append(steps,
		i18n.T("如果项目里有相关的索引、目录页或 README，顺手补上指向新文件的链接（用相对路径或 `[[双链]]`），不要改动无关内容。"),
		fmt.Sprintf(i18n.T("最后把移动方案写入 `%s`，格式如下（from 为上面列出的暂存路径，to 为目标路径，均相对沙盒根目录）："), in.PlanPath),
	)
	for i, st := range steps {
		fmt.Fprintf(&b, "%d. %s\n", i+1, st)
	}
	fmt.Fprintf(&b, i18n.T("```json\n{\n  \"moves\": [{\"from\": \"%s/files/原文件名.pdf\", \"to\": \"目标目录/新文件名.pdf\"}],\n  \"consumed\": [\"%s/files/pasted-1.md\"],\n  \"summary\": \"一两句话说明整理结果\"\n}\n```\n"), in.BatchDir, in.BatchDir)

	b.WriteString(i18n.T("\n## 规则\n"))
	b.WriteString(i18n.T("- 不要自己移动、删除或改写暂存区里的原始文件，Iris 会按 plan.json 移动（二进制文件也一样）；你可以直接新建或编辑项目里的 Markdown 文件。\n"))
	b.WriteString(i18n.T("- 内容已经完整写进新笔记的暂存文件（例如整理过的 `pasted-*.md`），列进 `consumed`，Iris 会删掉暂存副本；不要同时出现在 `moves` 里。\n"))
	fmt.Fprintf(&b, i18n.T("- 拿不准放哪里的文件可以不写进 plan.json，Iris 会把它们放进 `%s/` 目录。\n"), in.FallbackDir)
	b.WriteString(i18n.T("- 目标路径不能覆盖已有文件，也不能放进 `.git` 或暂存区。\n"))
	b.WriteString(i18n.T("- 完成后用简明中文列出每个文件放到了哪里、为什么。\n"))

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
	// AllowWebFetch pre-approves the CLI's web fetch tool (inbox runs that must read links).
	AllowWebFetch bool
	// StartMessage, DoneMessage and VerifyMessage override the default console lines.
	StartMessage  string
	DoneMessage   string
	VerifyMessage string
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
		return nil, fmt.Errorf(i18n.T("暂不支持的 Agent CLI: %s"), runnerName)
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

	if opts.AllowWebFetch {
		args = withWebFetch(runnerName, args)
	}

	startMsg := fmt.Sprintf(i18n.T("已启动本机 %s Agent，正在执行合并流程...\n"), runnerName)
	doneMsg := i18n.T("\nAgent 合并流程执行完成。\n")
	if mode == "edit" {
		startMsg = fmt.Sprintf(i18n.T("已启动本机 %s Agent，正在修改文档...\n"), runnerName)
		doneMsg = i18n.T("\nAgent 文档修改已完成，已自动刷新内容。\n")
	}
	if opts.StartMessage != "" {
		startMsg = opts.StartMessage
	}
	if opts.DoneMessage != "" {
		doneMsg = opts.DoneMessage
	}
	verifyMsg := i18n.T("\n正在核对合并结果…\n")
	if opts.VerifyMessage != "" {
		verifyMsg = opts.VerifyMessage
	}

	return r.startCommand(taskID, mode, runnerName, workDir, args, startMsg, doneMsg, verifyMsg, opts.Verify, emit)
}

// withWebFetch pre-approves the web fetch tool for CLIs that gate it behind a permission prompt.
// Others (agy, codex) keep their defaults; the inbox prompt tells the agent to fall back to a
// bookmark note when a link cannot be read.
func withWebFetch(runnerName string, args []string) []string {
	switch runnerName {
	case "claude":
		// Variadic flag: keep it last so it cannot swallow other arguments.
		for _, a := range args {
			if a == "--allowedTools" {
				return append(args, "WebFetch")
			}
		}
		return append(args, "--allowedTools", "WebFetch")
	case "gemini":
		return append(args, "--allowed-tools", "web_fetch")
	}
	return args
}

// ResumeSession continues an existing local Agent CLI session (agy, claude, codex, gemini)
// with a follow-up message in workDir and streams its reply to emit.
func (r *Runner) ResumeSession(sessionKey, runnerName, sessionID, workDir, message string, emit func(LogEvent)) error {
	if !isSafeSessionID(sessionID) {
		return fmt.Errorf(i18n.T("无效的会话 ID: %s"), sessionID)
	}
	msg := strings.TrimSpace(message)
	if msg == "" {
		return errors.New(i18n.T("请输入要发送的对话内容"))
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
		return fmt.Errorf(i18n.T("暂不支持继续此 Agent 的会话: %s"), runnerName)
	}

	return r.startCommand(sessionKey, "session", runnerName, workDir, args, "", "", "", nil, emit)
}

func (r *Runner) startCommand(taskID, mode, runnerName, workDir string, args []string, startMsg, doneMsg, verifyMsg string, verify func(context.Context) VerifyResult, emit func(LogEvent)) error {
	r.Stop(taskID, mode)

	bin := gitcli.LookBinary(runnerName)
	if bin == "" {
		return fmt.Errorf(i18n.T("未在本机检测到 `%s` CLI，请确认已安装，或先复制 Prompt 交给外部 Agent 执行"), runnerName)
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
			emit(LogEvent{TaskID: taskID, Mode: mode, Runner: runnerName, Status: "error", StartFailed: true, Chunk: fmt.Sprintf(i18n.T("启动失败: %v"), err), Timestamp: time.Now().Format(time.RFC3339)})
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
				Chunk:     i18n.T("\n已手动停止 Agent 执行。\n"),
				Timestamp: time.Now().Format(time.RFC3339),
			})
			return
		}
		if verify != nil {
			emit(LogEvent{TaskID: taskID, Mode: mode, Runner: runnerName, Status: "running", Chunk: verifyMsg, Timestamp: time.Now().Format(time.RFC3339)})
			vctx, vcancel := context.WithTimeout(context.Background(), 30*time.Second)
			res := verify(vctx)
			vcancel()
			status, chunk := "done", "\n"+res.Message+"\n"
			if !res.OK {
				status = "error"
				if waitErr != nil {
					chunk = fmt.Sprintf(i18n.T("\nAgent 退出并返回错误: %v"), waitErr) + chunk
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
				Chunk:     fmt.Sprintf(i18n.T("\nAgent 退出并返回错误: %v\n"), waitErr),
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
