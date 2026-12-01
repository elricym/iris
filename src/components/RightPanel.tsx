import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitPullRequest,
  ListTree,
  MessageSquareCode,
  RefreshCw,
  Send,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  AppService,
  events,
  type EnvStatus,
  type LogEvent,
  type SubmitResult,
  type TaskInfo,
} from "../mygo";
import type { OutlineHeading } from "./MarkdownReader";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "./CodeBlock";
import { useHighlightedCode } from "../hooks/useHighlightedCode";
import { getRunnerIcon, stripAnsi } from "../lib/codeIcons";

function AgentLogCodeBlock({
  title,
  runner,
  running,
  isError,
  logs,
  contentRef,
}: {
  title: string;
  runner?: string | null;
  running: boolean;
  isError: boolean;
  logs: string;
  contentRef: React.RefObject<HTMLPreElement | null>;
}) {
  const displayLogs = logs || "等待输出…";
  const lines = useHighlightedCode(displayLogs, "ansi");
  const cleanCopy = useMemo(() => stripAnsi(logs), [logs]);

  return (
    <CodeBlock
      size="sm"
      variant={isError ? "destructive" : "default"}
      style={{ marginTop: 14 }}
    >
      <CodeBlockHeader>
        <CodeBlockTitle>
          {running ? (
            <span className="pulse-dot" />
          ) : (
            <Terminal size={13} aria-hidden="true" />
          )}
          <span className="cb-title-text">{title}</span>
          {runner ? <span className="cb-lang-badge">{runner}</span> : null}
        </CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton
            value={cleanCopy}
            label="复制执行日志"
            disabled={!logs}
          />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent ref={contentRef} wrap className="cb-console-content">
        {lines.map((line, idx) => (
          <CodeBlockLine key={idx}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  );
}

export type RightPanelTab = "ai" | "submit" | "outline";
type RunnerName = "agy" | "claude" | "codex" | "gemini";

interface TaskRunState {
  runner: string | null;
  status: string;
  logs: string;
}

interface RightPanelProps {
  open: boolean;
  tab: RightPanelTab;
  onTabChange: (tab: RightPanelTab) => void;
  onClose: () => void;
  repoPath: string;
  isGitRepo: boolean;
  onRequestInitGit: () => void;
  activeTask: TaskInfo | null;
  userTasks: TaskInfo[];
  activeFile: string;
  outline: OutlineHeading[];
  env: EnvStatus | null;
  onSelectTask: (taskId: string) => void;
  onSelectFile: (relPath: string) => void;
  onJumpHeading: (heading: OutlineHeading) => void;
  onEnsureTaskForAI: () => Promise<TaskInfo | null>;
  onFlushSave: () => Promise<void>;
  onSubmitted: (res: SubmitResult) => void;
  onRequestCleanup: (task: TaskInfo) => void;
  onAgentEditFinished: (taskId: string) => void;
  onRunningTasksChange: (taskIds: string[]) => void;
  onOpenDiff: () => void;
  onNotify: (msg: string) => void;
}

const QUICK_EDIT_PRESETS = [
  { label: "润色文字", text: "请润色当前文档的语言表达，使其更清晰自然、适合非技术人员阅读，保留原有结构与全部信息。" },
  { label: "提炼要点", text: "请在当前文档开头补充一段「核心要点摘要」（3-5 条），并优化整体小标题结构。" },
  { label: "检查格式与双链", text: "请检查当前文档的 Markdown 排版、标题层级、列表格式与 [[双链]] 引用，修复格式问题。" },
  { label: "翻译为英文", text: "请将当前文档流畅地翻译为自然地道的英文，保留原有 Markdown 排版与代码块。" },
];

function defaultRunner(env: EnvStatus | null): RunnerName {
  if (env?.agy.available) return "agy";
  if (env?.claude.available) return "claude";
  if (env?.codex.available) return "codex";
  if (env?.gemini.available) return "gemini";
  return "agy";
}

export function RightPanel({
  open,
  tab,
  onTabChange,
  onClose,
  repoPath,
  isGitRepo,
  onRequestInitGit,
  activeTask,
  userTasks,
  activeFile,
  outline,
  env,
  onSelectTask,
  onSelectFile,
  onJumpHeading,
  onEnsureTaskForAI,
  onFlushSave,
  onSubmitted,
  onRequestCleanup,
  onAgentEditFinished,
  onRunningTasksChange,
  onOpenDiff,
  onNotify,
}: RightPanelProps) {
  const [selectedRunner, setSelectedRunner] = useState<RunnerName>("agy");
  const [instruction, setInstruction] = useState("");
  const instructionRef = useRef<HTMLTextAreaElement>(null);

  // Per-task isolated Agent run states (fixes cross-task log bleed)
  const [editRuns, setEditRuns] = useState<Record<string, TaskRunState>>({});
  const [mergeRuns, setMergeRuns] = useState<Record<string, TaskRunState>>({});

  // Submit PR state
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitResults, setSubmitResults] = useState<Record<string, SubmitResult>>({});
  const [prompts, setPrompts] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);

  const editLogRef = useRef<HTMLPreElement>(null);
  const mergeLogRef = useRef<HTMLPreElement>(null);

  const isEditableTask = Boolean(activeTask && activeTask.owner === "user");
  const currentTaskId = isEditableTask && activeTask ? activeTask.id : "";

  const curEditRun = currentTaskId ? editRuns[currentTaskId] : undefined;
  const curMergeRun = currentTaskId ? mergeRuns[currentTaskId] : undefined;
  const curSubmitResult = currentTaskId ? submitResults[currentTaskId] : undefined;
  const curPrompt = currentTaskId ? (prompts[currentTaskId] ?? "") : "";

  useEffect(() => {
    if (env) {
      setSelectedRunner(defaultRunner(env));
    }
  }, [env]);

  // Report all currently running taskIds to App so left sidebar shows pulsing progress dots
  useEffect(() => {
    const running = new Set<string>();
    for (const [id, st] of Object.entries(editRuns)) {
      if (st.status === "running") running.add(id);
    }
    for (const [id, st] of Object.entries(mergeRuns)) {
      if (st.status === "running") running.add(id);
    }
    onRunningTasksChange(Array.from(running));
  }, [editRuns, mergeRuns, onRunningTasksChange]);

  // Sync Submit tab form when switching activeTask
  useEffect(() => {
    if (!activeTask || activeTask.owner !== "user") {
      return;
    }
    setTitle(activeTask.title);
    setNote(activeTask.note || "");
    setCopied(false);

    if (
      (activeTask.status === "submitted" || activeTask.status === "merged" || activeTask.pr) &&
      !prompts[activeTask.id]
    ) {
      AppService.generateMergePrompt(repoPath, activeTask.id)
        .then((p) =>
          setPrompts((prev) => ({
            ...prev,
            [activeTask.id]: p,
          }))
        )
        .catch(() => {});
    }
  }, [activeTask?.id, activeTask?.status, activeTask?.pr?.number, repoPath]);

  // Subscribe to streaming agent logs strictly isolated by ev.taskId
  const onEditDoneRef = useRef(onAgentEditFinished);
  onEditDoneRef.current = onAgentEditFinished;

  useEffect(() => {
    const off = events.agentLog.on((ev: LogEvent) => {
      const tid = ev.taskId;
      if (!tid) return;
      if (ev.mode === "edit") {
        setEditRuns((prev) => {
          const cur = prev[tid] ?? { runner: ev.runner, status: "running", logs: "" };
          return {
            ...prev,
            [tid]: {
              runner: ev.status === "running" ? ev.runner : null,
              status: ev.status,
              logs: cur.logs + ev.chunk,
            },
          };
        });
        if (ev.status === "done") {
          onEditDoneRef.current(tid);
        }
      } else {
        setMergeRuns((prev) => {
          const cur = prev[tid] ?? { runner: ev.runner, status: "running", logs: "" };
          return {
            ...prev,
            [tid]: {
              runner: ev.status === "running" ? ev.runner : null,
              status: ev.status,
              logs: cur.logs + ev.chunk,
            },
          };
        });
      }
    });
    return () => {
      off();
    };
  }, []);

  useEffect(() => {
    if (editLogRef.current) {
      editLogRef.current.scrollTop = editLogRef.current.scrollHeight;
    }
  }, [curEditRun?.logs]);

  useEffect(() => {
    if (mergeLogRef.current) {
      mergeLogRef.current.scrollTop = mergeLogRef.current.scrollHeight;
    }
  }, [curMergeRun?.logs]);

  const runnerOptions = useMemo(
    () => [
      { id: "agy" as RunnerName, label: "agy", available: Boolean(env?.agy.available), path: env?.agy.path },
      { id: "claude" as RunnerName, label: "Claude", available: Boolean(env?.claude.available), path: env?.claude.path },
      { id: "codex" as RunnerName, label: "Codex", available: Boolean(env?.codex.available), path: env?.codex.path },
      { id: "gemini" as RunnerName, label: "Gemini", available: Boolean(env?.gemini.available), path: env?.gemini.path },
    ],
    [env]
  );

  // --- AI Edit Handlers ---
  const handleStartAIEdit = async () => {
    const text = instruction.trim();
    if (!text) return;

    let targetTask = isEditableTask ? activeTask : null;
    if (targetTask) {
      await onFlushSave();
    } else {
      targetTask = await onEnsureTaskForAI();
      if (!targetTask) return;
    }

    const tid = targetTask.id;
    setEditRuns((prev) => ({
      ...prev,
      [tid]: { runner: selectedRunner, status: "running", logs: "" },
    }));

    try {
      await AppService.runEditAgent(
        tid,
        selectedRunner,
        targetTask.worktreePath,
        targetTask.title,
        activeFile,
        text
      );
      setInstruction("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setEditRuns((prev) => ({
        ...prev,
        [tid]: { runner: null, status: "error", logs: msg },
      }));
      onNotify(msg);
    }
  };

  const handleStopAIEdit = async () => {
    if (!currentTaskId) return;
    await AppService.stopMergeAgent(currentTaskId, "edit");
    setEditRuns((prev) => {
      const cur = prev[currentTaskId];
      if (!cur) return prev;
      return { ...prev, [currentTaskId]: { ...cur, runner: null, status: "stopped" } };
    });
  };

  // --- Submit PR & Merge Handlers ---
  const isSubmittedStage = Boolean(
    isEditableTask && (curSubmitResult || activeTask?.status === "submitted" || activeTask?.pr)
  );
  const activePR = curSubmitResult?.pr ?? activeTask?.pr;

  const handleSubmitPR = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeTask || !isEditableTask) return;
    setSubmitting(true);
    try {
      await onFlushSave();
      const res = await AppService.submitTask(repoPath, activeTask.id, title.trim(), note.trim());
      setSubmitResults((prev) => ({ ...prev, [activeTask.id]: res }));
      setPrompts((prev) => ({ ...prev, [activeTask.id]: res.prompt }));
      onSubmitted(res);
      onNotify(res.hasRemotePr ? "已提交审核并创建 GitHub PR" : "已保存到独立草稿分支，可由 AI 协助合并");
    } catch (err) {
      onNotify(`提交失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyPrompt = async () => {
    await AppService.copyText(curPrompt);
    setCopied(true);
    onNotify("已复制 AI 合并指令到剪贴板");
    setTimeout(() => setCopied(false), 2000);
  };

  const handleRunMergeAgent = async (runner: RunnerName) => {
    if (!activeTask || !curPrompt.trim()) return;
    const tid = activeTask.id;
    setMergeRuns((prev) => ({
      ...prev,
      [tid]: { runner, status: "running", logs: "" },
    }));
    try {
      await AppService.runMergeAgent(tid, runner, activeTask.worktreePath, curPrompt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMergeRuns((prev) => ({
        ...prev,
        [tid]: { runner: null, status: "error", logs: msg },
      }));
      onNotify(msg);
    }
  };

  const handleStopMergeAgent = async () => {
    if (!currentTaskId) return;
    await AppService.stopMergeAgent(currentTaskId, "merge");
    setMergeRuns((prev) => {
      const cur = prev[currentTaskId];
      if (!cur) return prev;
      return { ...prev, [currentTaskId]: { ...cur, runner: null, status: "stopped" } };
    });
  };

  const editRunning = Boolean(curEditRun?.runner);
  const mergeRunning = Boolean(curMergeRun?.runner);

  return (
    <aside
      className={`right-panel ${open ? "is-open" : "is-closed"} ${tab === "outline" ? "compact" : ""}`}
      aria-label="右侧协作栏"
      aria-hidden={!open}
    >
      <div className="right-panel-inner">
        <div className="right-panel-header">
          <div className="right-panel-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "ai"}
              className={`rp-tab ${tab === "ai" ? "active" : ""}`}
              onClick={() => onTabChange("ai")}
            >
              <MessageSquareCode size={13.5} aria-hidden="true" />
              <span>AI 修改</span>
              {editRunning ? <span className="pulse-dot" /> : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "submit"}
              className={`rp-tab ${tab === "submit" ? "active" : ""}`}
              onClick={() => onTabChange("submit")}
            >
              <GitPullRequest size={13} />
              <span>提交审核</span>
              {mergeRunning ? <span className="pulse-dot" /> : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "outline"}
              className={`rp-tab ${tab === "outline" ? "active" : ""}`}
              onClick={() => onTabChange("outline")}
            >
              <ListTree size={13} />
              <span>大纲</span>
            </button>
          </div>

          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="收起右侧栏"
            title="收起右侧栏"
          >
            <X size={15} />
          </button>
        </div>

        {/* TAB 1: AI Edit Sidebar (agy / claude / codex) */}
        {tab === "ai" ? (
          <div className="right-panel-body scroller panel-fade">
            {!isGitRepo ? (
              <div className="rp-empty">
                <div className="notice-banner">
                  当前文件夹尚未初始化 Git。为了避免 AI 直接覆盖你的原文件，Iris 会在隔离的 Git 草稿副本中运行 AI 修改。
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: "100%" }}
                  onClick={onRequestInitGit}
                >
                  <GitBranch size={14} />
                  初始化 Git 并开启 AI 协作
                </button>
              </div>
            ) : (
              <>
                <div className="rp-section">
                  <div className="rp-label-row">
                    <span className="rp-label">协作助手</span>
                    <span className="rp-meta" title={activeFile || "整个知识库"}>
                      {activeFile ? activeFile.split("/").pop() : "整个知识库"}
                    </span>
                  </div>
                  <div className="runner-pills">
                    {runnerOptions.map((r) => {
                      const RunnerIcon = getRunnerIcon(r.id);
                      return (
                        <button
                          key={r.id}
                          type="button"
                          className={`runner-pill ${selectedRunner === r.id ? "active" : ""} ${!r.available ? "unavail" : ""}`}
                          disabled={!r.available}
                          onClick={() => setSelectedRunner(r.id)}
                          title={r.available ? `${r.label} (${r.path})` : `本机未检测到 ${r.label}`}
                        >
                          <RunnerIcon size={12.5} strokeWidth={1.9} aria-hidden="true" />
                          {r.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {!isEditableTask ? (
                  <div className="notice-banner" style={{ marginBottom: 12 }}>
                    当前为只读正式版。发送指令后会自动为你新建<strong>独立草稿</strong>再调起{" "}
                    <code>{selectedRunner}</code> 修改，绝不影响正式版。
                  </div>
                ) : null}

                <div className="rp-section">
                  <span className="rp-label">快捷模板（点击填入，可继续微调）</span>
                  <div className="quick-chips">
                    {QUICK_EDIT_PRESETS.map((p) => (
                      <button
                        key={p.label}
                        type="button"
                        className="quick-chip"
                        disabled={editRunning}
                        onClick={() => {
                          setInstruction(p.text);
                          instructionRef.current?.focus();
                        }}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="field" style={{ marginBottom: 10 }}>
                  <label htmlFor="ai-edit-instruction">
                    修改说明（⌘+Enter 直接发送）
                  </label>
                  <textarea
                    ref={instructionRef}
                    id="ai-edit-instruction"
                    className="textarea"
                    style={{ minHeight: 96 }}
                    value={instruction}
                    onChange={(e) => setInstruction(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !editRunning) {
                        e.preventDefault();
                        void handleStartAIEdit();
                      }
                    }}
                    placeholder="例如：把第二章改写得更清晰，并补一个要点对比表格…"
                    disabled={editRunning}
                  />
                </div>

                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ flex: 1 }}
                    disabled={editRunning || !instruction.trim()}
                    onClick={() => void handleStartAIEdit()}
                  >
                    {editRunning ? (
                      <>
                        <RefreshCw size={13} className="icon-spin" />
                        {curEditRun?.runner} 正在修改…
                      </>
                    ) : (
                      <>
                        <Send size={13} />
                        让 {selectedRunner} 修改文档
                      </>
                    )}
                  </button>

                  {editRunning ? (
                    <button type="button" className="btn btn-danger" onClick={handleStopAIEdit}>
                      <Square size={12} />
                      停止
                    </button>
                  ) : null}
                </div>

                {curEditRun?.logs || editRunning ? (
                  <AgentLogCodeBlock
                    title={
                      curEditRun?.status === "running"
                        ? "正在修改文档…"
                        : curEditRun?.status === "done"
                        ? "修改已完成"
                        : curEditRun?.status === "stopped"
                        ? "已停止"
                        : "执行遇到问题"
                    }
                    runner={curEditRun?.runner || selectedRunner}
                    running={editRunning}
                    isError={curEditRun?.status === "error"}
                    logs={curEditRun?.logs ?? ""}
                    contentRef={editLogRef}
                  />
                ) : null}

                {curEditRun?.status === "done" && isEditableTask ? (
                  <div className="rp-next-actions">
                    <button type="button" className="btn btn-sm" onClick={onOpenDiff}>
                      <FileDiff size={13} />
                      查看改动
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onTabChange("submit")}
                    >
                      <GitPullRequest size={13} />
                      去提交审核
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : null}

        {/* TAB 2: Non-Blocking Submit Review & AI Merge Console */}
        {tab === "submit" ? (
          <div className="right-panel-body scroller panel-fade">
            {!isGitRepo ? (
              <div className="rp-empty">
                <div className="notice-banner">
                  独立草稿、改动对比与提交审核依赖 Git 版本管理。初始化后仅在本地创建记录，不会改动现有文件。
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: "100%" }}
                  onClick={onRequestInitGit}
                >
                  <GitBranch size={14} />
                  初始化 Git
                </button>
              </div>
            ) : !isEditableTask || !activeTask ? (
              <div className="rp-empty">
                <p style={{ margin: "0 0 12px", color: "var(--text-secondary)", lineHeight: 1.6 }}>
                  当前处于正式版只读视图。请选择一份进行中的草稿，或点击顶部「开始编辑」创建新草稿。
                </p>
                {userTasks.length > 0 ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <span className="rp-label">切换到已有草稿：</span>
                    {userTasks.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className="recent-row"
                        style={{ border: "1px solid var(--border-subtle)" }}
                        onClick={() => onSelectTask(t.id)}
                      >
                        <span style={{ fontWeight: 500 }}>{t.title}</span>
                        <span className="count-pill accent">{t.changedFiles.length} 改动</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : !isSubmittedStage ? (
              <form onSubmit={handleSubmitPR}>
                <div className="notice-banner">
                  提交过程不阻塞阅读与写作。提交后会自动保存本草稿、发起 GitHub 审核请求，并准备好 AI 自动合并指令。
                </div>

                <div className="field">
                  <label htmlFor="rp-pr-title">变更标题</label>
                  <input
                    id="rp-pr-title"
                    className="input"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="例如：更新 Q4 产品路线图"
                    required
                  />
                </div>

                <div className="field">
                  <label htmlFor="rp-pr-note">修改意图（帮助 AI 安全处理冲突）</label>
                  <textarea
                    id="rp-pr-note"
                    className="textarea"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="可选：说明本次主要改动，以及与其他人改重时应保留哪边…"
                  />
                </div>

                <div className="field">
                  <div className="rp-label-row">
                    <label>涉及文档（{activeTask.changedFiles.length}）</label>
                    {activeTask.changedFiles.length > 0 ? (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenDiff}>
                        <FileDiff size={12} />
                        对比改动
                      </button>
                    ) : null}
                  </div>
                  {activeTask.changedFiles.length === 0 ? (
                    <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                      暂未检测到新修改（若此前已保存过仍可继续提交）
                    </div>
                  ) : (
                    <div className="rp-file-chips">
                      {activeTask.changedFiles.map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          className="context-branch"
                          style={{ cursor: "pointer" }}
                          onClick={() => onSelectFile(f.path)}
                          title="点击跳转到该文档"
                        >
                          {f.path}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <button
                  type="submit"
                  className="btn btn-primary"
                  style={{ width: "100%" }}
                  disabled={submitting}
                >
                  {submitting ? (
                    <>
                      <RefreshCw size={14} className="icon-spin" />
                      正在提交并生成合并方案…
                    </>
                  ) : (
                    <>
                      <GitPullRequest size={14} />
                      提交审核并准备 AI 合并
                    </>
                  )}
                </button>
              </form>
            ) : (
              <div>
                {curSubmitResult?.warning ? (
                  <div className="notice-banner warn">{curSubmitResult.warning}</div>
                ) : null}

                {activePR ? (
                  <div className="notice-banner success" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <div>
                      <strong>审核请求 #{activePR.number}</strong> · {activePR.state}
                      <div style={{ fontSize: "12px", marginTop: 2, opacity: 0.9 }}>{activePR.title}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ alignSelf: "flex-start" }}
                      onClick={() => AppService.openExternalURL(activePR.url)}
                    >
                      <ExternalLink size={12} />
                      在 GitHub 查看
                    </button>
                  </div>
                ) : null}

                <div className="rp-step-card">
                  <div className="rp-label" style={{ marginBottom: 6 }}>
                    第一步：让 AI 助手检查冲突并合并回正式版
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {runnerOptions.map((r) => {
                      const RunnerIcon = getRunnerIcon(r.id);
                      return (
                        <button
                          key={r.id}
                          type="button"
                          className={`btn btn-sm ${r.id === selectedRunner && r.available ? "btn-primary" : ""}`}
                          disabled={mergeRunning || !r.available}
                          onClick={() => void handleRunMergeAgent(r.id)}
                          title={r.available ? `调用 ${r.label} 执行合并` : `未检测到 ${r.label}`}
                        >
                          <RunnerIcon size={12.5} strokeWidth={1.9} aria-hidden="true" />
                          {r.label}
                        </button>
                      );
                    })}
                    <button type="button" className="btn btn-sm" onClick={handleCopyPrompt}>
                      {copied ? <Check size={12} /> : <Copy size={12} />}
                      {copied ? "已复制指令" : "复制合并指令"}
                    </button>
                    {mergeRunning ? (
                      <button type="button" className="btn btn-danger btn-sm" onClick={handleStopMergeAgent}>
                        <Square size={11} />
                        停止
                      </button>
                    ) : null}
                  </div>
                </div>

                <details className="rp-details">
                  <summary>查看或微调 AI 合并指令（高级）</summary>
                  <textarea
                    id="rp-merge-prompt"
                    className="textarea prompt-box scroller"
                    style={{ minHeight: 150, marginTop: 8 }}
                    value={curPrompt}
                    onChange={(e) =>
                      setPrompts((prev) => ({ ...prev, [activeTask.id]: e.target.value }))
                    }
                  />
                </details>

                {curMergeRun?.logs || mergeRunning ? (
                  <AgentLogCodeBlock
                    title={`合并进展 · ${
                      curMergeRun?.status === "running"
                        ? "执行中…"
                        : curMergeRun?.status === "done"
                        ? "执行完成"
                        : curMergeRun?.status === "stopped"
                        ? "已停止"
                        : "执行遇到问题"
                    }`}
                    runner={curMergeRun?.runner}
                    running={mergeRunning}
                    isError={curMergeRun?.status === "error"}
                    logs={curMergeRun?.logs ?? ""}
                    contentRef={mergeLogRef}
                  />
                ) : null}

                <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--border-subtle)" }}>
                  <div className="rp-label" style={{ marginBottom: 6 }}>
                    第二步：确认已合入正式版后清理草稿
                  </div>
                  <button
                    type="button"
                    className="btn btn-danger"
                    style={{ width: "100%" }}
                    onClick={() => onRequestCleanup(activeTask)}
                  >
                    <Trash2 size={13} />
                    已合并完成，清理草稿并同步正式版
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : null}

        {/* TAB 3: Clickable Document Outline */}
        {tab === "outline" ? (
          <div className="right-panel-body scroller panel-fade">
            {outline.length === 0 ? (
              <div style={{ fontSize: "12.5px", color: "var(--text-muted)" }}>当前文档暂无标题大纲</div>
            ) : (
              <nav aria-label="文档章节大纲" style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                {outline.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    className="outline-item"
                    style={{ paddingLeft: `${(h.level - 1) * 12 + 8}px` }}
                    title={h.text}
                    onClick={() => onJumpHeading(h)}
                  >
                    {h.text}
                  </button>
                ))}
              </nav>
            )}
          </div>
        ) : null}
      </div>
    </aside>
  );
}
