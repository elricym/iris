import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitMerge,
  GitPullRequest,
  ListTree,
  MessageSquare,
  MessageSquareCode,
  RefreshCw,
  Search,
  Send,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  AppService,
  events,
  type AgentSession,
  type EnvStatus,
  type LogEvent,
  type SessionMessage,
  type SubmitResult,
  type TaskInfo,
} from "../mygo";
import type { OutlineHeading, OutlineSymbolKind } from "./MarkdownReader";
import { ChatMarkdown } from "./ChatMarkdown";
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
import { stripAnsi } from "../lib/codeIcons";
import { deriveDraftPhase, phaseDescription, phaseMeta, type DraftPhase } from "../lib/draftStatus";
import { agentLabel } from "../lib/drafts";
import { ConversationSwitcher } from "./ConversationSwitcher";
import { RunnerPills } from "./RunnerPills";
import { errorMessage, type Notify } from "../lib/notify";
import { resolveRunner, type RunnerPref } from "../lib/settings";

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
  panelRef?: React.Ref<HTMLElement>;
  onTabChange: (tab: RightPanelTab) => void;
  onClose: () => void;
  repoPath: string;
  isGitRepo: boolean;
  onRequestInitGit: () => void;
  activeTask: TaskInfo | null;
  userTasks: TaskInfo[];
  activeFile: string;
  outline: OutlineHeading[];
  outlineMode?: "markdown" | "code";
  outlineEmptyHint?: string;
  activeOutlineId?: string | null;
  env: EnvStatus | null;
  /** Conversations of the open draft (or the main version), newest first. */
  contextSessions: AgentSession[];
  activeSession: AgentSession | null;
  onSelectSession: (session: AgentSession) => void;
  onClearSession: () => void;
  onSessionFinished: (sessionKey: string) => void;
  onRunningSessionsChange: (sessionKeys: string[]) => void;
  onSelectTask: (taskId: string) => void;
  onSelectFile: (relPath: string) => void;
  onWikiLink: (target: string) => void;
  onRelativeLink?: (href: string) => void;
  onJumpHeading: (heading: OutlineHeading) => void;
  onEnsureTaskForAI: () => Promise<TaskInfo | null>;
  /** Copy an agent's draft into a new user draft and open its merge tab. */
  onAdoptAgentDraft: (task: TaskInfo) => Promise<void>;
  /** Default AI assistant from settings ("auto" = first installed). */
  preferredRunner: RunnerPref;
  /** Display name of the agent that created a draft (e.g. Claude), for copy. */
  agentNameFor: (task: TaskInfo) => string;
  onFlushSave: () => Promise<void>;
  onSubmitted: (res: SubmitResult) => void;
  onRequestCleanup: (task: TaskInfo) => void;
  onAgentEditFinished: (taskId: string) => void;
  onMergeFinished: (taskId: string) => void;
  onRunningTasksChange: (taskIds: string[]) => void;
  /** Latest AI merge run status per draft (running / done / error / stopped), for the status chain. */
  onMergeStatusesChange: (statuses: Record<string, string>) => void;
  /** Git says the open draft's branch is already in the main version (from the drafts report). */
  mergedLocally: boolean;
  onOpenDiff: () => void;
  /** False when the open file has no outline: the outline tab is skipped and can't hide the panel. */
  outlineAvailable: boolean;
  /** Open the panel on a tab (and collapse the sidebar on narrow windows). */
  onRevealTab: (tab: RightPanelTab) => void;
  onNotify: Notify;
}

const OUTLINE_KIND_META: Record<
  OutlineSymbolKind,
  { glyph: string; label: string }
> = {
  heading: { glyph: "H", label: "标题" },
  function: { glyph: "ƒ", label: "函数" },
  method: { glyph: "m", label: "方法" },
  class: { glyph: "C", label: "类 / 结构体" },
  interface: { glyph: "I", label: "接口" },
  type: { glyph: "T", label: "类型" },
  enum: { glyph: "E", label: "枚举" },
  const: { glyph: "K", label: "常量" },
  section: { glyph: "#", label: "区块" },
  property: { glyph: "·", label: "属性" },
};

const QUICK_EDIT_PRESETS = [
  { label: "润色文字", text: "请润色当前文档的语言表达，使其更清晰自然、适合非技术人员阅读，保留原有结构与全部信息。" },
  { label: "提炼要点", text: "请在当前文档开头补充一段「核心要点摘要」（3-5 条），并优化整体小标题结构。" },
  { label: "检查格式与双链", text: "请检查当前文档的 Markdown 排版、标题层级、列表格式与 [[双链]] 引用，修复格式问题。" },
  { label: "翻译为英文", text: "请将当前文档流畅地翻译为自然地道的英文，保留原有 Markdown 排版与代码块。" },
];

const RUNNER_ORDER: readonly RunnerName[] = ["agy", "claude", "codex", "gemini"];

function defaultRunner(env: EnvStatus | null, pref: RunnerPref = "auto"): RunnerName {
  return resolveRunner(
    pref,
    {
      agy: Boolean(env?.agy.available),
      claude: Boolean(env?.claude.available),
      codex: Boolean(env?.codex.available),
      gemini: Boolean(env?.gemini.available),
    },
    RUNNER_ORDER
  );
}

export const RightPanel = React.memo(function RightPanel({
  open,
  tab,
  panelRef,
  onTabChange,
  onClose,
  repoPath,
  isGitRepo,
  onRequestInitGit,
  activeTask,
  userTasks,
  activeFile,
  outline,
  outlineMode = "markdown",
  outlineEmptyHint,
  activeOutlineId = null,
  env,
  contextSessions,
  activeSession,
  onSelectSession,
  onClearSession,
  onSessionFinished,
  onRunningSessionsChange,
  onSelectTask,
  onSelectFile,
  onWikiLink,
  onRelativeLink,
  onJumpHeading,
  onEnsureTaskForAI,
  onAdoptAgentDraft,
  preferredRunner,
  agentNameFor,
  onFlushSave,
  onSubmitted,
  onRequestCleanup,
  onAgentEditFinished,
  onMergeFinished,
  onRunningTasksChange,
  onMergeStatusesChange,
  mergedLocally,
  onOpenDiff,
  onRevealTab,
  outlineAvailable,
  onNotify,
}: RightPanelProps) {
  const [selectedRunner, setSelectedRunner] = useState<RunnerName>("agy");
  const [instruction, setInstruction] = useState("");
  const instructionRef = useRef<HTMLTextAreaElement>(null);
  const [outlineQuery, setOutlineQuery] = useState("");
  const outlineBodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOutlineQuery("");
  }, [activeFile]);

  const filteredOutline = useMemo(() => {
    const q = outlineQuery.trim().toLowerCase();
    if (!q) return outline;
    return outline.filter(
      (h) =>
        h.text.toLowerCase().includes(q) ||
        (h.detail ? h.detail.toLowerCase().includes(q) : false)
    );
  }, [outline, outlineQuery]);

  // Keep the active outline symbol gently visible inside the outline scroller
  useEffect(() => {
    if (!open || tab !== "outline" || !activeOutlineId) return;
    const container = outlineBodyRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(
      `[data-outline-id="${CSS.escape(activeOutlineId)}"]`
    );
    if (!activeEl) return;
    const cRect = container.getBoundingClientRect();
    const eRect = activeEl.getBoundingClientRect();
    if (eRect.top < cRect.top + 36) {
      container.scrollTop -= cRect.top + 36 - eRect.top;
    } else if (eRect.bottom > cRect.bottom - 12) {
      container.scrollTop += eRect.bottom - (cRect.bottom - 12);
    }
  }, [activeOutlineId, open, tab]);

  // Per-task isolated Agent run states (fixes cross-task log bleed)
  const [editRuns, setEditRuns] = useState<Record<string, TaskRunState>>({});
  const [mergeRuns, setMergeRuns] = useState<Record<string, TaskRunState>>({});

  // Per-session continuation state (history + live streaming + follow-up input)
  const [sessionRuns, setSessionRuns] = useState<Record<string, TaskRunState>>({});
  const [sessionMessages, setSessionMessages] = useState<Record<string, SessionMessage[]>>({});
  const [loadingSessionKey, setLoadingSessionKey] = useState<string | null>(null);
  const [sessionInput, setSessionInput] = useState("");
  const sessionInputRef = useRef<HTMLTextAreaElement>(null);
  const sessionThreadRef = useRef<HTMLDivElement>(null);

  // Submit PR state
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitResults, setSubmitResults] = useState<Record<string, SubmitResult>>({});
  const [prompts, setPrompts] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);
  const [adopting, setAdopting] = useState(false);

  const editLogRef = useRef<HTMLPreElement>(null);
  const mergeLogRef = useRef<HTMLPreElement>(null);

  const isEditableTask = Boolean(activeTask && activeTask.owner === "user");
  const currentTaskId = isEditableTask && activeTask ? activeTask.id : "";

  const curEditRun = currentTaskId ? editRuns[currentTaskId] : undefined;
  const curMergeRun = currentTaskId ? mergeRuns[currentTaskId] : undefined;
  const curSubmitResult = currentTaskId ? submitResults[currentTaskId] : undefined;
  const curPrompt = currentTaskId ? (prompts[currentTaskId] ?? "") : "";

  const curSessionKey = activeSession?.key ?? "";
  const curSessionRun = curSessionKey ? sessionRuns[curSessionKey] : undefined;
  const curSessionMsgs = curSessionKey ? (sessionMessages[curSessionKey] ?? []) : [];
  const sessionRunning = Boolean(curSessionRun?.runner);
  const isSessionReplying = useCallback(
    (s: AgentSession) => sessionRuns[s.key]?.status === "running" || s.status === "running",
    [sessionRuns]
  );

  useEffect(() => {
    if (env) {
      setSelectedRunner(defaultRunner(env, preferredRunner));
    }
  }, [env, preferredRunner]);

  // Report running taskIds to App ONLY when the set actually changes (prevents full-app re-render per log line)
  const lastRunningTasksSigRef = useRef("");
  useEffect(() => {
    const running = new Set<string>();
    for (const [id, st] of Object.entries(editRuns)) {
      if (st.status === "running") running.add(id);
    }
    for (const [id, st] of Object.entries(mergeRuns)) {
      if (st.status === "running") running.add(id);
    }
    const sorted = Array.from(running).sort();
    const sig = sorted.join("\0");
    if (sig !== lastRunningTasksSigRef.current) {
      lastRunningTasksSigRef.current = sig;
      onRunningTasksChange(sorted);
    }
  }, [editRuns, mergeRuns, onRunningTasksChange]);

  // Report merge run statuses to App only when they change (drives the status chain everywhere)
  const lastMergeStatusSigRef = useRef("");
  useEffect(() => {
    const statuses: Record<string, string> = {};
    for (const [id, st] of Object.entries(mergeRuns)) statuses[id] = st.status;
    const sig = JSON.stringify(Object.entries(statuses).sort());
    if (sig !== lastMergeStatusSigRef.current) {
      lastMergeStatusSigRef.current = sig;
      onMergeStatusesChange(statuses);
    }
  }, [mergeRuns, onMergeStatusesChange]);

  // Report running session keys to App ONLY when the set actually changes
  const lastRunningSessionsSigRef = useRef("");
  useEffect(() => {
    const running: string[] = [];
    for (const [key, st] of Object.entries(sessionRuns)) {
      if (st.status === "running") running.push(key);
    }
    running.sort();
    const sig = running.join("\0");
    if (sig !== lastRunningSessionsSigRef.current) {
      lastRunningSessionsSigRef.current = sig;
      onRunningSessionsChange(running);
    }
  }, [sessionRuns, onRunningSessionsChange]);

  // Load recent conversation history whenever user picks a session
  const activeSessionRef = useRef<AgentSession | null>(activeSession);
  activeSessionRef.current = activeSession;

  useEffect(() => {
    if (!activeSession) return;
    const key = activeSession.key;
    let cancelled = false;
    setLoadingSessionKey(key);
    AppService.getSessionMessages(activeSession.agent, activeSession.sessionId, activeSession.cwd, 30)
      .then((msgs) => {
        if (cancelled) return;
        setSessionMessages((prev) => ({
          ...prev,
          [key]: msgs ?? [],
        }));
      })
      .catch(() => {
        if (cancelled) return;
        setSessionMessages((prev) => ({
          ...prev,
          [key]: prev[key] ?? [],
        }));
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingSessionKey((cur) => (cur === key ? null : cur));
        }
      });

    if (open && tab === "ai") {
      requestAnimationFrame(() => sessionInputRef.current?.focus());
    }
    return () => {
      cancelled = true;
    };
  }, [activeSession?.key]);

  // Auto-scroll session thread when messages or streamed chunks arrive
  const scrollSessionToBottom = useCallback(() => {
    if (sessionThreadRef.current) {
      sessionThreadRef.current.scrollTop = sessionThreadRef.current.scrollHeight;
    }
  }, []);

  const handleOpenExternalURL = useCallback((url: string) => {
    void AppService.openExternalURL(url);
  }, []);

  useEffect(() => {
    scrollSessionToBottom();
  }, [curSessionMsgs.length, curSessionRun?.logs, loadingSessionKey, scrollSessionToBottom]);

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

  // Subscribe to streaming agent logs strictly isolated by ev.taskId, with rAF batching for running chunks
  const onEditDoneRef = useRef(onAgentEditFinished);
  onEditDoneRef.current = onAgentEditFinished;
  const onSessionDoneRef = useRef(onSessionFinished);
  onSessionDoneRef.current = onSessionFinished;
  const onMergeDoneRef = useRef(onMergeFinished);
  onMergeDoneRef.current = onMergeFinished;
  // A failed AI run leaves a persistent error toast that leads back to its log.
  const reportRunFailedRef = useRef<(taskId: string, mode: "edit" | "merge") => void>(() => {});
  reportRunFailedRef.current = (taskId, mode) => {
    const tab: RightPanelTab = mode === "edit" ? "ai" : "submit";
    onNotify({
      level: "error",
      message: mode === "edit" ? "AI 修改没有完成" : "合并没有完成，需要你看一下",
      action: {
        label: "查看日志",
        run: () => {
          if (activeTaskRef.current?.id !== taskId) onSelectTask(taskId);
          onRevealTab(tab);
        },
      },
    });
  };
  const activeTaskRef = useRef(activeTask);
  activeTaskRef.current = activeTask;
  const sessionStreamAccumRef = useRef<Record<string, string>>({});

  useEffect(() => {
    const pendingSession: Record<string, { runner: string; logs: string }> = {};
    const pendingEdit: Record<string, { runner: string; chunk: string }> = {};
    const pendingMerge: Record<string, { runner: string; chunk: string }> = {};
    let rafId: number | null = null;

    const flushPending = () => {
      rafId = null;
      const sessKeys = Object.keys(pendingSession);
      if (sessKeys.length > 0) {
        const snap = { ...pendingSession };
        for (const k of sessKeys) delete pendingSession[k];
        setSessionRuns((prev) => {
          const next = { ...prev };
          for (const k of sessKeys) {
            const p = snap[k]!;
            next[k] = { runner: p.runner, status: "running", logs: p.logs };
          }
          return next;
        });
      }
      const editKeys = Object.keys(pendingEdit);
      if (editKeys.length > 0) {
        const snap = { ...pendingEdit };
        for (const k of editKeys) delete pendingEdit[k];
        setEditRuns((prev) => {
          const next = { ...prev };
          for (const k of editKeys) {
            const p = snap[k]!;
            const cur = prev[k] ?? { runner: p.runner, status: "running", logs: "" };
            next[k] = { runner: p.runner, status: "running", logs: cur.logs + p.chunk };
          }
          return next;
        });
      }
      const mergeKeys = Object.keys(pendingMerge);
      if (mergeKeys.length > 0) {
        const snap = { ...pendingMerge };
        for (const k of mergeKeys) delete pendingMerge[k];
        setMergeRuns((prev) => {
          const next = { ...prev };
          for (const k of mergeKeys) {
            const p = snap[k]!;
            const cur = prev[k] ?? { runner: p.runner, status: "running", logs: "" };
            next[k] = { runner: p.runner, status: "running", logs: cur.logs + p.chunk };
          }
          return next;
        });
      }
    };

    const scheduleFlush = () => {
      if (rafId === null) {
        rafId = window.requestAnimationFrame(flushPending);
      }
    };

    const off = events.agentLog.on((ev: LogEvent) => {
      const tid = ev.taskId;
      if (!tid) return;
      if (ev.mode === "session") {
        const nextLogs = (sessionStreamAccumRef.current[tid] ?? "") + ev.chunk;
        sessionStreamAccumRef.current[tid] = nextLogs;
        if (ev.status === "running") {
          pendingSession[tid] = { runner: ev.runner, logs: nextLogs };
          scheduleFlush();
          return;
        }
        delete pendingSession[tid];
        if (ev.status === "done") {
          const finalReply = nextLogs.trim();
          sessionStreamAccumRef.current[tid] = "";
          if (finalReply) {
            setSessionMessages((prev) => ({
              ...prev,
              [tid]: [
                ...(prev[tid] ?? []),
                {
                  id: `reply-${Date.now()}`,
                  role: "assistant",
                  content: finalReply,
                  timestamp: ev.timestamp || new Date().toISOString(),
                },
              ],
            }));
          }
          setSessionRuns((prev) => ({
            ...prev,
            [tid]: { runner: null, status: "done", logs: "" },
          }));
          onSessionDoneRef.current(tid);
          const curSess = activeSessionRef.current;
          if (curSess && curSess.key === tid) {
            window.setTimeout(() => {
              AppService.getSessionMessages(curSess.agent, curSess.sessionId, curSess.cwd, 30)
                .then((msgs) => {
                  if (msgs && msgs.length > 0) {
                    setSessionMessages((prev) => ({ ...prev, [tid]: msgs }));
                  }
                })
                .catch(() => {});
            }, 450);
          }
        } else {
          sessionStreamAccumRef.current[tid] = "";
          setSessionRuns((prev) => ({
            ...prev,
            [tid]: { runner: null, status: ev.status, logs: nextLogs },
          }));
        }
      } else if (ev.mode === "edit") {
        if (ev.status === "running") {
          const cur = pendingEdit[tid];
          pendingEdit[tid] = { runner: ev.runner, chunk: (cur?.chunk ?? "") + ev.chunk };
          scheduleFlush();
          return;
        }
        const buffered = pendingEdit[tid]?.chunk ?? "";
        delete pendingEdit[tid];
        setEditRuns((prev) => {
          const cur = prev[tid] ?? { runner: ev.runner, status: "running", logs: "" };
          return {
            ...prev,
            [tid]: {
              runner: null,
              status: ev.status,
              logs: cur.logs + buffered + ev.chunk,
            },
          };
        });
        if (ev.status === "done") {
          onEditDoneRef.current(tid);
        } else if (ev.status === "error") {
          reportRunFailedRef.current(tid, "edit");
        }
      } else {
        if (ev.status === "running") {
          const cur = pendingMerge[tid];
          pendingMerge[tid] = { runner: ev.runner, chunk: (cur?.chunk ?? "") + ev.chunk };
          scheduleFlush();
          return;
        }
        const buffered = pendingMerge[tid]?.chunk ?? "";
        delete pendingMerge[tid];
        setMergeRuns((prev) => {
          const cur = prev[tid] ?? { runner: ev.runner, status: "running", logs: "" };
          return {
            ...prev,
            [tid]: {
              runner: null,
              status: ev.status,
              logs: cur.logs + buffered + ev.chunk,
            },
          };
        });
        // "done" is only emitted after the backend has confirmed the draft actually landed.
        if (ev.status === "done") {
          onMergeDoneRef.current(tid);
        } else if (ev.status === "error") {
          reportRunFailedRef.current(tid, "merge");
        }
      }
    });
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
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
  const selectedRunnerLabel =
    runnerOptions.find((r) => r.id === selectedRunner)?.label ?? selectedRunner;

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
      onNotify({ level: "error", message: msg });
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

  // --- Continue Existing Agent Session Handlers ---
  const handleSendSessionMessage = async () => {
    if (!activeSession) return;
    const text = sessionInput.trim();
    if (!text) return;

    const skey = activeSession.key;
    if (isEditableTask) {
      await onFlushSave();
    }

    setSessionInput("");
    sessionStreamAccumRef.current[skey] = "";
    setSessionMessages((prev) => ({
      ...prev,
      [skey]: [
        ...(prev[skey] ?? []),
        {
          id: `user-${Date.now()}`,
          role: "user",
          content: text,
          timestamp: new Date().toISOString(),
        },
      ],
    }));
    setSessionRuns((prev) => ({
      ...prev,
      [skey]: { runner: activeSession.agent, status: "running", logs: "" },
    }));

    try {
      await AppService.resumeAgentSession(
        skey,
        activeSession.agent,
        activeSession.sessionId,
        activeSession.worktreePath || activeSession.cwd,
        text
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSessionRuns((prev) => ({
        ...prev,
        [skey]: { runner: null, status: "error", logs: msg },
      }));
      onNotify({ level: "error", message: msg });
    }
  };

  const handleStopSession = async () => {
    if (!curSessionKey) return;
    await AppService.stopAgentSession(curSessionKey);
    sessionStreamAccumRef.current[curSessionKey] = "";
    setSessionRuns((prev) => {
      const cur = prev[curSessionKey];
      if (!cur) return prev;
      return { ...prev, [curSessionKey]: { ...cur, runner: null, status: "stopped" } };
    });
  };

  // --- Submit PR & Merge Handlers ---
  // The live PR (refreshed by reconcile) wins over the one cached from the submit response.
  const activePR = activeTask?.pr ?? curSubmitResult?.pr;
  // Merge with the runner picked in the panel, falling back to any installed one.
  const mergeRunner =
    runnerOptions.find((r) => r.id === selectedRunner && r.available) ??
    runnerOptions.find((r) => r.available) ??
    null;
  const uncommittedCount = activeTask?.changedFiles.filter((f) => !f.committed).length ?? 0;
  // Status comes from the live task (the backend re-checks "merged" against the real tip),
  // never from a cached submit response.
  const draftPhase: DraftPhase = deriveDraftPhase({
    status: activeTask?.status,
    prState: activePR?.state,
    prMergeable: activePR?.mergeable,
    prReviewDecision: activePR?.reviewDecision,
    mergeRun: curMergeRun?.status,
    mergedLocally,
    uncommittedCount,
  });
  // The merge card (re-run / clean up) only applies to exactly what was submitted. New,
  // unsubmitted edits go through the full submit path again: commit, push, a new PR.
  const isSubmittedStage = Boolean(
    isEditableTask && (draftPhase === "merging" || (draftPhase !== "editing" && uncommittedCount === 0))
  );
  const isMerged = draftPhase === "merged";
  const phaseInfo = phaseMeta(draftPhase, { hasPR: Boolean(activePR) });

  // One step: save the draft, open the PR (if there is a remote), and start the AI merge right away.
  const handleSubmitPR = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeTask || !isEditableTask) return;
    const task = activeTask;
    setSubmitting(true);
    // A new submission starts a new merge: an earlier run's result no longer describes it.
    setMergeRuns((prev) => {
      if (!(task.id in prev)) return prev;
      const next = { ...prev };
      delete next[task.id];
      return next;
    });
    setSubmitResults((prev) => {
      if (!(task.id in prev)) return prev;
      const next = { ...prev };
      delete next[task.id];
      return next;
    });
    try {
      await onFlushSave();
      const res = await AppService.submitTask(repoPath, task.id, title.trim(), note.trim());
      setSubmitResults((prev) => ({ ...prev, [task.id]: res }));
      setPrompts((prev) => ({ ...prev, [task.id]: res.prompt }));
      onSubmitted(res);
      if (mergeRunner) {
        onNotify(`已提交，正在让 ${mergeRunner.label} 合并…`);
        await handleRunMergeAgent(mergeRunner.id, res.prompt, task);
      } else {
        onNotify("已提交。本机没有可用的 AI 助手，可复制指令交给其他 AI 合并");
      }
    } catch (err) {
      onNotify({ level: "error", message: errorMessage("提交失败", err) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyPrompt = async () => {
    await AppService.copyText(curPrompt);
    setCopied(true);
    onNotify("已复制合并指令");
    setTimeout(() => setCopied(false), 2000);
  };

  const handleRunMergeAgent = async (runner: RunnerName, prompt = curPrompt, task = activeTask) => {
    if (!task || !prompt.trim()) return;
    const tid = task.id;
    setMergeRuns((prev) => ({
      ...prev,
      [tid]: { runner, status: "running", logs: "" },
    }));
    try {
      await AppService.runMergeAgent(tid, runner, task.worktreePath, prompt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // The agent never started: that is not "the merge needs you", just not merged yet.
      setMergeRuns((prev) => ({
        ...prev,
        [tid]: { runner: null, status: "start_failed", logs: msg },
      }));
      onNotify({ level: "error", message: msg });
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
      ref={panelRef}
      className={`right-panel ${open ? "is-open" : "is-closed"} ${tab === "outline" ? "compact" : ""}`}
      aria-label="右侧协作栏"
      aria-hidden={!open}
      inert={!open}
    >
      <div className="right-panel-inner">
        <div className="right-panel-header">
          <div
            className="right-panel-tabs"
            role="tablist"
            aria-label="右侧栏"
            onKeyDown={(e) => {
              // Arrow keys move between tabs and activate them (L6, automatic activation).
              const order: RightPanelTab[] = outlineAvailable ? ["ai", "submit", "outline"] : ["ai", "submit"];
              const idx = Math.max(0, order.indexOf(tab));
              let next = -1;
              if (e.key === "ArrowRight") next = (idx + 1) % order.length;
              else if (e.key === "ArrowLeft") next = (idx - 1 + order.length) % order.length;
              else if (e.key === "Home") next = 0;
              else if (e.key === "End") next = order.length - 1;
              if (next < 0) return;
              e.preventDefault();
              const list = e.currentTarget;
              onTabChange(order[next]!);
              requestAnimationFrame(() =>
                list.querySelector<HTMLButtonElement>(`[data-tab="${order[next]}"]`)?.focus()
              );
            }}
          >
            <button
              type="button"
              role="tab"
              data-tab="ai"
              tabIndex={tab === "ai" ? 0 : -1}
              aria-selected={tab === "ai"}
              className={`rp-tab ${tab === "ai" ? "active" : ""}`}
              onClick={() => onTabChange("ai")}
            >
              {activeSession ? (
                <MessageSquare size={13} aria-hidden="true" />
              ) : (
                <MessageSquareCode size={13.5} aria-hidden="true" />
              )}
              <span>{activeSession ? "AI 对话" : "AI 修改"}</span>
              {editRunning || sessionRunning ? <span className="pulse-dot" /> : null}
            </button>
            <button
              type="button"
              role="tab"
              data-tab="submit"
              tabIndex={tab === "submit" ? 0 : -1}
              aria-selected={tab === "submit"}
              className={`rp-tab ${tab === "submit" ? "active" : ""}`}
              onClick={() => onTabChange("submit")}
            >
              <GitMerge size={13} aria-hidden="true" />
              <span>合并</span>
              {mergeRunning ? <span className="pulse-dot" /> : null}
            </button>
            <button
              type="button"
              role="tab"
              data-tab="outline"
              tabIndex={tab === "outline" ? 0 : -1}
              aria-selected={tab === "outline"}
              aria-disabled={!outlineAvailable || undefined}
              title={outlineAvailable ? undefined : "这个文件没有大纲"}
              className={`rp-tab ${tab === "outline" ? "active" : ""} ${outlineAvailable ? "" : "is-unavailable"}`}
              onClick={() => outlineAvailable && onTabChange("outline")}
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

        {/* TAB 1: Continue Existing Agent Session OR Fresh AI Edit */}
        {tab === "ai" && activeSession ? (
          <div className="session-chat-pane panel-fade">
            <ConversationSwitcher
              sessions={contextSessions}
              active={activeSession}
              isReplying={isSessionReplying}
              onSelect={onSelectSession}
              onNew={onClearSession}
              trailing={
                activeTask && activeSession.taskId === activeTask.id && activeTask.changedFiles.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm conv-bar-action"
                    onClick={onOpenDiff}
                    title="查看这份草稿的改动"
                  >
                    <FileDiff size={11} />
                    改动 {activeTask.changedFiles.length}
                  </button>
                ) : null
              }
            />

            <div ref={sessionThreadRef} className="session-thread scroller">
              {loadingSessionKey === activeSession.key && curSessionMsgs.length === 0 ? (
                <div className="session-thread-empty">
                  <RefreshCw size={14} className="icon-spin" />
                  <span>正在读取历史对话…</span>
                </div>
              ) : curSessionMsgs.length === 0 && !sessionRunning ? (
                <div className="session-thread-empty">
                  <MessageSquare size={16} style={{ opacity: 0.6 }} />
                  <span>已连接到 {agentLabel(activeSession.agent)} 会话，在下方输入即可接着对话</span>
                </div>
              ) : (
                <>
                  {curSessionMsgs.map((m) => (
                    <div key={m.id} className={`chat-msg ${m.role === "user" ? "user" : "assistant"}`}>
                      <div className="chat-msg-role">
                        {m.role === "user" ? "我" : agentLabel(activeSession.agent)}
                      </div>
                      <ChatMarkdown
                        content={m.content}
                        onWikiLink={onWikiLink}
                        onOpenExternalURL={handleOpenExternalURL}
                        onRelativeLink={onRelativeLink}
                        onAsyncRendered={scrollSessionToBottom}
                      />
                    </div>
                  ))}
                </>
              )}

              {sessionRunning ? (
                <div className="chat-msg assistant streaming">
                  <div className="chat-msg-role">
                    <span className="pulse-dot" />
                    <span>{agentLabel(activeSession.agent)} 正在回复…</span>
                  </div>
                  {curSessionRun?.logs?.trim() ? (
                    <ChatMarkdown
                      content={curSessionRun.logs}
                      onWikiLink={onWikiLink}
                      onOpenExternalURL={handleOpenExternalURL}
                      onRelativeLink={onRelativeLink}
                      onAsyncRendered={scrollSessionToBottom}
                    />
                  ) : (
                    <div className="chat-msg-body chat-msg-placeholder">正在思考…</div>
                  )}
                </div>
              ) : curSessionRun?.status === "error" ? (
                <div className="notice-banner warn" style={{ margin: "4px 0 0" }}>
                  {curSessionRun.logs || "继续会话失败"}
                </div>
              ) : curSessionRun?.status === "stopped" ? (
                <div className="notice-banner" style={{ margin: "4px 0 0" }}>
                  已停止本轮回复，可以继续发送新消息。
                </div>
              ) : null}
            </div>

            <div className="session-composer">
              <textarea
                ref={sessionInputRef}
                id="session-followup-input"
                className="textarea session-composer-input"
                value={sessionInput}
                onChange={(e) => setSessionInput(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !sessionRunning) {
                    e.preventDefault();
                    void handleSendSessionMessage();
                  }
                }}
                placeholder={`接着 ${agentLabel(activeSession.agent)} 会话继续对话…（⌘+Enter 发送）`}
                disabled={sessionRunning}
              />
              <div className="session-composer-actions">
                <span className="session-composer-hint" title={activeSession.sessionId}>
                  --resume {activeSession.sessionId.slice(0, 8)}
                </span>
                <div style={{ display: "flex", gap: 6 }}>
                  {sessionRunning ? (
                    <button type="button" className="btn btn-danger btn-sm" onClick={handleStopSession}>
                      <Square size={11} />
                      停止
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={sessionRunning || !sessionInput.trim()}
                    onClick={() => void handleSendSessionMessage()}
                  >
                    <Send size={12} />
                    继续发送
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : tab === "ai" ? (
          <>
          {isGitRepo && contextSessions.length > 0 ? (
            <ConversationSwitcher
              sessions={contextSessions}
              active={null}
              isReplying={isSessionReplying}
              onSelect={onSelectSession}
              onNew={onClearSession}
            />
          ) : null}
          <div className="right-panel-body scroller panel-fade">
            {!isGitRepo ? (
              <div className="rp-empty">
                <div className="notice-banner">
                  这个文件夹还没有初始化 Git。为了不让 AI 直接改动原文件，Iris 会让 AI 在草稿里修改。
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
            ) : (
              <>
                <div className="rp-section">
                  <div className="rp-label-row">
                    <span className="rp-label">AI 助手</span>
                    <span className="rp-meta" title={activeFile || "整个知识库"}>
                      {activeFile ? activeFile.split("/").pop() : "整个知识库"}
                    </span>
                  </div>
                  <RunnerPills
                    options={runnerOptions}
                    selected={selectedRunner}
                    onSelect={setSelectedRunner}
                    ariaLabel="选择 AI 助手"
                  />
                </div>

                {!isEditableTask ? (
                  <div className="notice-banner" style={{ marginBottom: 12 }}>
                    {activeTask?.owner === "external" ? (
                      <>
                        这份草稿由 {agentNameFor(activeTask)} 创建。发送后会先把它<strong>复制成你的草稿</strong>，再让{" "}
                        {selectedRunnerLabel} 在副本里修改，{agentNameFor(activeTask)} 的原草稿不受影响。
                      </>
                    ) : (
                      <>
                        当前是只读的正式版。发送后会先自动创建<strong>草稿</strong>，再让 {selectedRunnerLabel}{" "}
                        在草稿里修改，正式版不受影响。
                      </>
                    )}
                  </div>
                ) : null}

                <div className="rp-section">
                  <span className="rp-label">常用指令（点击填入，可再修改）</span>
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
                    修改要求 <span className="rp-label-hint">⌘↩ 发送</span>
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
                        {runnerOptions.find((r) => r.id === curEditRun?.runner)?.label ?? curEditRun?.runner} 正在修改…
                      </>
                    ) : (
                      <>
                        <Send size={13} />
                        让 {selectedRunnerLabel} 修改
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
                        ? "正在修改…"
                        : curEditRun?.status === "done"
                        ? "修改完成"
                        : curEditRun?.status === "stopped"
                        ? "已停止"
                        : "修改失败"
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
                    <button type="button" className="btn btn-sm" onClick={() => onTabChange("submit")}>
                      <GitMerge size={13} aria-hidden="true" />
                      去合并
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
          </>
        ) : null}

        {/* TAB 2: Non-Blocking Submit Review & AI Merge Console */}
        {tab === "submit" ? (
          <div className="right-panel-body scroller panel-fade">
            {!isGitRepo ? (
              <div className="rp-empty">
                <div className="notice-banner">
                  草稿、查看改动和合并都需要 Git。初始化只在本地新建版本记录，不会改动现有文件。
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
            ) : activeTask && activeTask.owner === "external" ? (
              <div className="rp-empty">
                <div className="merge-status-card tone-accent">
                  <div className="merge-status-title">
                    <GitBranch size={14} aria-hidden="true" />
                    <strong>这是 {agentNameFor(activeTask)} 的草稿</strong>
                  </div>
                  <p className="merge-status-desc">
                    它在 {agentNameFor(activeTask)} 自己的工作区里，Iris 不会直接改动它。要合并到正式版，先复制成你的草稿：
                    它的提交和还没提交的改动都会带过来，之后像平常一样合并。
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: "100%", marginTop: 12 }}
                  disabled={adopting}
                  onClick={async () => {
                    setAdopting(true);
                    try {
                      await onAdoptAgentDraft(activeTask);
                    } finally {
                      setAdopting(false);
                    }
                  }}
                >
                  {adopting ? (
                    <>
                      <RefreshCw size={14} className="icon-spin" aria-hidden="true" />
                      正在复制…
                    </>
                  ) : (
                    <>
                      <Copy size={14} aria-hidden="true" />
                      复制为我的草稿并合并…
                    </>
                  )}
                </button>
                {activeTask.changedFiles.length > 0 ? (
                  <button type="button" className="btn" style={{ width: "100%", marginTop: 8 }} onClick={onOpenDiff}>
                    <FileDiff size={13} aria-hidden="true" />
                    先看看改了什么（{activeTask.changedFiles.length} 个文件）
                  </button>
                ) : null}
              </div>
            ) : !isEditableTask || !activeTask ? (
              <div className="rp-empty">
                <p className="rp-copy">
                  正式版是只读的。选择一份草稿，或点右上角「开始编辑」创建新草稿后再合并。
                </p>
                {userTasks.length > 0 ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <span className="rp-label">我的草稿</span>
                    {userTasks.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className="recent-row"
                        style={{ border: "1px solid var(--border-subtle)" }}
                        onClick={() => onSelectTask(t.id)}
                      >
                        <span className="u-strong">{t.title}</span>
                        <span className="count-pill accent">{t.changedFiles.length} 个改动</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : !isSubmittedStage ? (
              <form onSubmit={handleSubmitPR}>
                <div className="notice-banner">{phaseDescription("editing")}</div>

                <div className="field">
                  <label htmlFor="rp-pr-title">标题</label>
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
                  <label htmlFor="rp-pr-note">改动说明 <span className="rp-label-hint">可选，帮助 AI 处理冲突</span></label>
                  <textarea
                    id="rp-pr-note"
                    className="textarea"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="说明改了什么；如果和别人改到同一处，应保留哪一版…"
                  />
                </div>

                <div className="field">
                  <div className="rp-label-row">
                    <label>改动的文件（{activeTask.changedFiles.length}）</label>
                    {activeTask.changedFiles.length > 0 ? (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenDiff}>
                        <FileDiff size={12} aria-hidden="true" />
                        查看改动
                      </button>
                    ) : null}
                  </div>
                  {activeTask.changedFiles.length === 0 ? (
                    <div className="u-hint">
                      暂未检测到新改动，仍可继续提交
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
                          title="打开这个文件"
                        >
                          {f.path}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="field">
                  <label>合并助手</label>
                  <RunnerPills
                    options={runnerOptions}
                    selected={mergeRunner?.id}
                    onSelect={setSelectedRunner}
                    ariaLabel="选择合并助手"
                  />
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
                      正在保存并提交…
                    </>
                  ) : (
                    <>
                      <GitMerge size={14} aria-hidden="true" />
                      {mergeRunner ? "合并到正式版" : "提交，稍后合并"}
                    </>
                  )}
                </button>
              </form>
            ) : (
              <div>
                {curSubmitResult?.warning ? (
                  <div className="notice-banner warn">{curSubmitResult.warning}</div>
                ) : null}

                <div className={`merge-status-card tone-${phaseInfo.tone}`} role="status">
                  <div className="merge-status-title">
                    {mergeRunning ? (
                      <span className="pulse-dot" aria-hidden="true" />
                    ) : draftPhase === "merged" ? (
                      <Check size={14} aria-hidden="true" />
                    ) : draftPhase === "needs_you" ? (
                      <AlertTriangle size={14} aria-hidden="true" />
                    ) : (
                      <GitMerge size={14} aria-hidden="true" />
                    )}
                    <strong>{phaseInfo.label}</strong>
                  </div>
                  <p className="merge-status-desc">
                    {phaseDescription(draftPhase, {
                      hasPR: Boolean(activePR),
                      runner: runnerOptions.find((r) => r.id === curMergeRun?.runner)?.label,
                    })}
                  </p>
                  {activePR ? (
                    <button
                      type="button"
                      className="merge-status-pr"
                      onClick={() => AppService.openExternalURL(activePR.url)}
                      title={`在 GitHub 中打开：${activePR.title}`}
                    >
                      <ExternalLink size={11} aria-hidden="true" />
                      GitHub 合并请求 #{activePR.number}
                    </button>
                  ) : null}
                </div>

                {curMergeRun?.logs || mergeRunning ? (
                  <AgentLogCodeBlock
                    title={
                      curMergeRun?.status === "running"
                        ? "合并日志"
                        : curMergeRun?.status === "stopped"
                        ? "合并日志 · 已停止"
                        : curMergeRun?.status === "start_failed"
                        ? "合并没有启动"
                        : `合并日志 · ${phaseInfo.short}`
                    }
                    runner={curMergeRun?.runner}
                    running={mergeRunning}
                    isError={curMergeRun?.status === "error" || curMergeRun?.status === "start_failed"}
                    logs={curMergeRun?.logs ?? ""}
                    contentRef={mergeLogRef}
                  />
                ) : null}

                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                  {mergeRunning ? (
                    <button type="button" className="btn btn-danger btn-sm" onClick={handleStopMergeAgent}>
                      <Square size={11} />
                      停止合并
                    </button>
                  ) : isMerged ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ width: "100%" }}
                      onClick={() => onRequestCleanup(activeTask)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      清理草稿…
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={!mergeRunner}
                        onClick={() => mergeRunner && void handleRunMergeAgent(mergeRunner.id)}
                        title={mergeRunner ? `让 ${mergeRunner.label} 合并` : "本机没有可用的 AI 助手"}
                      >
                        <GitMerge size={12.5} />
                        {curMergeRun ? "重新合并" : "开始合并"}
                        {mergeRunner ? `（${mergeRunner.label}）` : ""}
                      </button>
                      <button type="button" className="btn btn-sm" onClick={handleCopyPrompt}>
                        {copied ? <Check size={12} /> : <Copy size={12} />}
                        {copied ? "已复制" : "复制指令"}
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : null}

        {/* TAB 3: Clickable Document / Code Symbol Outline */}
        {tab === "outline" ? (
          <div ref={outlineBodyRef} className="right-panel-body scroller panel-fade">
            {outline.length === 0 ? (
              <div className="u-hint rp-outline-empty">
                {outlineEmptyHint ||
                  (outlineMode === "code" ? "这个文件里没有可显示的符号" : "这篇文档还没有标题")}
              </div>
            ) : (
              <>
                {outlineMode === "code" && outline.length >= 6 ? (
                  <div className="outline-filter-bar">
                    <div className="outline-filter-input-wrap">
                      <Search size={12} className="outline-filter-icon" aria-hidden="true" />
                      <input
                        type="text"
                        className="outline-filter-input"
                        value={outlineQuery}
                        onChange={(e) => setOutlineQuery(e.target.value)}
                        placeholder={`筛选 ${outline.length} 个符号…`}
                        aria-label="筛选代码符号大纲"
                      />
                      {outlineQuery ? (
                        <button
                          type="button"
                          className="outline-filter-clear"
                          onClick={() => setOutlineQuery("")}
                          aria-label="清空符号筛选"
                        >
                          <X size={11} />
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {filteredOutline.length === 0 ? (
                  <div className="u-hint rp-outline-empty is-padded">
                    未找到匹配的符号
                  </div>
                ) : (
                  <nav
                    aria-label={outlineMode === "code" ? "代码符号大纲" : "文档章节大纲"}
                    className="outline-list"
                  >
                    {filteredOutline.map((h) => {
                      const symKind =
                        outlineMode === "code"
                          ? h.kind ?? "section"
                          : h.kind && h.kind !== "heading"
                          ? h.kind
                          : null;
                      const symMeta = symKind ? OUTLINE_KIND_META[symKind] : null;
                      const isActive = activeOutlineId !== null && activeOutlineId === h.id;
                      const showLineNum = outlineMode === "code" || Boolean(symKind);
                      const tooltip = [
                        symMeta ? symMeta.label : null,
                        h.detail ? `${h.detail}.${h.text}` : h.text,
                        showLineNum ? `第 ${h.lineNumber} 行` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ");

                      return (
                        <button
                          key={h.id}
                          type="button"
                          data-outline-id={h.id}
                          aria-current={isActive ? "location" : undefined}
                          className={`outline-item ${symKind ? "is-code-symbol" : ""} ${
                            isActive ? "is-active" : ""
                          }`}
                          style={{ paddingLeft: `${(h.level - 1) * 12 + 8}px` }}
                          title={tooltip}
                          onClick={() => onJumpHeading(h)}
                        >
                          {symMeta ? (
                            <span
                              className={`outline-sym-badge kind-${symKind}`}
                              aria-hidden="true"
                            >
                              {symMeta.glyph}
                            </span>
                          ) : null}
                          <span className="outline-item-text">
                            <span className="outline-item-label">{h.text}</span>
                            {h.detail ? (
                              <span className="outline-item-detail">{h.detail}</span>
                            ) : null}
                          </span>
                          {showLineNum ? (
                            <span className="outline-item-line" aria-hidden="true">
                              {h.lineNumber}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </nav>
                )}
              </>
            )}
          </div>
        ) : null}
      </div>
    </aside>
  );
});
