import { tr, useLocale } from "../i18n";
import type { NoteProps } from "./SelectionToolbar";
import { AnnotationPanel } from "./AnnotationPanel";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  History,
  ListTree,
  MessageSquare,
  MessageSquareCode,
  RefreshCw,
  RotateCcw,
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
  type ProviderStatus,
  type LogEvent,
  type MainBranchStatus,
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
import { providerNames, type ProviderId as RunnerName } from "../lib/plugins";
import { getRunnerIcon, stripAnsi } from "../lib/codeIcons";
import { prStateLabel } from "../lib/labels";
import { agentLabel, MAIN_EDIT_TASK_ID } from "../lib/drafts";
import type { Notify } from "../lib/notify";
import { ConversationSwitcher } from "./ConversationSwitcher";
import { HistoryPanel } from "./HistoryPanel";
import type { HistoryScope, LineTarget } from "../lib/history";
import {
  docOrdinal,
  filterContinuousOutline,
  type ContinuousOutlineDoc,
  type ContinuousPosition,
} from "../lib/fileSelection";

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
  const displayLogs = logs || tr("正在等待输出…");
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
            label={tr("复制执行日志")}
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

export type RightPanelTab = "ai" | "submit" | "history" | "outline" | "notes";

interface TaskRunState {
  runner: string | null;
  status: string;
  logs: string;
}

interface RightPanelProps {
  annotationProps?: NoteProps;
  aiSelection?: { text: string };
  open: boolean;
  tab: RightPanelTab;
  panelRef?: React.Ref<HTMLElement>;
  onTabChange: (tab: RightPanelTab) => void;
  /** False for formats without an outline (CSV, PDF, images): the outline tab is skipped. */
  outlineAvailable: boolean;
  onClose: () => void;
  repoPath: string;
  hasRemote: boolean;
  isGitRepo: boolean;
  onRequestInitGit: () => void;
  activeTask: TaskInfo | null;
  userTasks: TaskInfo[];
  activeFile: string;
  outline: OutlineHeading[];
  outlineMode?: "markdown" | "code";
  outlineEmptyHint?: string;
  activeOutlineId?: string | null;
  env: ProviderStatus | null;
  providers: RunnerName[];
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
  onFlushSave: () => Promise<boolean>;
  onSubmitted: (res: SubmitResult) => void;
  onRequestCleanup: (task: TaskInfo) => void;
  onAgentEditFinished: (taskId: string) => void;
  onMergeFinished: (taskId: string) => void;
  onRunningTasksChange: (taskIds: string[]) => void;
  onOpenDiff: () => void;
  onNotify: Notify;
  isMainContext: boolean;
  mainBranchStatus: MainBranchStatus | null;
  onMainStatusChanged: () => Promise<void> | void;
  onMoveMainToDraft: () => Promise<void>;
  onRequestDiscardMain: () => void;
  /**
   * Continuous reading: the outline becomes two levels (each document, then its
   * headings), and `position` is the document / heading being read.
   */
  continuousOutline?: ContinuousOutlineDoc[] | null;
  continuousPosition?: ContinuousPosition | null;
  onJumpContinuous?: (target: { path: string; headingId?: string }) => void;
  /**
   * The documents read together (continuous reading). With two or more, AI
   * requests name them as the files to work around instead of `activeFile`.
   */
  focusFiles?: string[];
  historyScope: HistoryScope;
  onHistoryScopeChange: (scope: HistoryScope) => void;
  /** The document whose history the panel shows: `activeFile`, or the one being read in the stream. */
  historyFile: string;
  historyLines: LineTarget | null;
}

/**
 * The quiet hint above the AI input while several documents are read together;
 * it expands to the list of paths sent with the request.
 */
export function FocusFilesHint({ files }: { files: string[] }) {
  const [open, setOpen] = useState(false);
  if (files.length < 2) return null;
  return (
    <div className={`focus-hint ${open ? "is-open" : ""}`}>
      <button
        type="button"
        className="focus-hint-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={open ? tr("收起路径列表") : tr("查看路径列表")}
      >
        {open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
        <ListTree size={12} aria-hidden="true" />
        <span>{tr("当前聚焦连贯阅读中的 {0} 篇文档", files.length)}</span>
      </button>
      {open ? (
        <ol className="focus-hint-list">
          {files.map((f) => (
            <li key={f} title={f}>{f}</li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

const CONTINUOUS_PRESETS = () => [
  { label: tr("总结这几篇"), text: tr("请通读这几篇文档，分别用两三句话概括每篇的要点，再总结它们之间的联系。只回答，不修改文件。") },
  { label: tr("对比异同"), text: tr("请对比这几篇文档的观点与结构，用表格列出相同点与不同点。只回答，不修改文件。") },
  { label: tr("统一术语"), text: tr("请检查这几篇文档中同一概念的不同叫法，统一为最常用的写法，并直接修改这些文件。") },
];

const changeLabels: Record<string, string> = {
  get added() { return tr("新增"); },
  get modified() { return tr("修改"); },
  get deleted() { return tr("已删除"); },
  get renamed() { return tr("已重命名"); },
};

const OUTLINE_KIND_META: Record<
  OutlineSymbolKind,
  { glyph: string; label: string }
> = {
  heading: { glyph: "H", get label() { return tr("标题"); } },
  function: { glyph: "ƒ", get label() { return tr("函数"); } },
  method: { glyph: "m", get label() { return tr("方法"); } },
  class: { glyph: "C", get label() { return tr("类 / 结构体"); } },
  interface: { glyph: "I", get label() { return tr("接口"); } },
  type: { glyph: "T", get label() { return tr("类型"); } },
  enum: { glyph: "E", get label() { return tr("枚举"); } },
  const: { glyph: "K", get label() { return tr("常量"); } },
  section: { glyph: "#", get label() { return tr("区块"); } },
  property: { glyph: "·", get label() { return tr("属性"); } },
};

const QUICK_EDIT_PRESETS = () => [
  { label: tr("润色文字"), text: tr("请在保留原有结构和全部信息的前提下，优化文档措辞，使内容清晰、自然，便于非技术读者理解。") },
  { label: tr("提炼要点"), text: tr("请在文档开头概括 3 至 5 条核心要点，并调整各级标题，使文档结构更清晰。") },
  { label: tr("检查格式与双链"), text: tr("请检查并修正 Markdown 排版、标题层级、列表格式和 [[双链]] 引用。") },
  { label: tr("翻译为英文"), text: tr("请将文档翻译为自然、准确的英文，并保留原有 Markdown 格式和代码块。") },
];

/** Why a runner chip is greyed out, and how to get it. */
function runnerMissingHint(id: RunnerName, label: string): string {
  return tr("未检测到 {0} 命令行工具。请安装 {1} CLI 并重新打开 Iris。", id, label);
}

export const RightPanel = React.memo(function RightPanel({
  annotationProps,
  aiSelection,
  open,
  tab,
  panelRef,
  onTabChange,
  outlineAvailable,
  onClose,
  repoPath,
  hasRemote,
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
  providers,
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
  onFlushSave,
  onSubmitted,
  onRequestCleanup,
  onAgentEditFinished,
  onMergeFinished,
  onRunningTasksChange,
  onOpenDiff,
  onNotify,
  isMainContext,
  mainBranchStatus,
  onMainStatusChanged,
  onMoveMainToDraft,
  onRequestDiscardMain,
  continuousOutline = null,
  continuousPosition = null,
  onJumpContinuous,
  focusFiles,
  historyScope,
  onHistoryScopeChange,
  historyFile,
  historyLines,
}: RightPanelProps) {
  const focus = focusFiles && focusFiles.length >= 2 ? focusFiles : null;
  useLocale();
  const [selectedRunner, setSelectedRunner] = useState<RunnerName>("agy");
  const [instruction, setInstruction] = useState("");
  const instructionRef = useRef<HTMLTextAreaElement>(null);
  const [outlineQuery, setOutlineQuery] = useState("");
  const outlineBodyRef = useRef<HTMLDivElement>(null);

  // Explicit opt-in for running AI directly on the main branch (always defaults to false -> isolated draft)
  const [allowDirectMainAI, setAllowDirectMainAI] = useState(false);

  // Main-branch direct commit state
  const [mainCommitMsg, setMainCommitMsg] = useState("");
  const [mainPushAfterCommit, setMainPushAfterCommit] = useState(false);
  const [committingMain, setCommittingMain] = useState(false);
  const [mainPushError, setMainPushError] = useState("");
  const [movingMainToDraft, setMovingMainToDraft] = useState(false);

  useEffect(() => {
    setOutlineQuery("");
  }, [activeFile, continuousOutline === null]);

  useEffect(() => {
    setAllowDirectMainAI(false);
  }, [repoPath, isMainContext, activeTask?.id, selectedRunner, providers]);

  useEffect(() => {
    setMainPushError("");
    setMainPushAfterCommit(false);
    setMainCommitMsg("");
  }, [repoPath]);

  const filteredOutline = useMemo(() => {
    const q = outlineQuery.trim().toLowerCase();
    if (!q) return outline;
    return outline.filter(
      (h) =>
        h.text.toLowerCase().includes(q) ||
        (h.detail ? h.detail.toLowerCase().includes(q) : false)
    );
  }, [outline, outlineQuery]);

  const filteredContinuous = useMemo(
    () => (continuousOutline ? filterContinuousOutline(continuousOutline, outlineQuery) : null),
    [continuousOutline, outlineQuery]
  );
  const continuousActiveId = continuousPosition
    ? continuousPosition.headingId ?? `doc:${continuousPosition.path}`
    : null;
  const spyId = continuousOutline ? continuousActiveId : activeOutlineId;

  // Keep the active outline symbol gently visible inside the outline scroller
  useEffect(() => {
    if (!open || tab !== "outline" || !spyId) return;
    const container = outlineBodyRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(
      `[data-outline-id="${CSS.escape(spyId)}"]`
    );
    if (!activeEl) return;
    const cRect = container.getBoundingClientRect();
    const eRect = activeEl.getBoundingClientRect();
    if (eRect.top < cRect.top + 36) {
      container.scrollTop -= cRect.top + 36 - eRect.top;
    } else if (eRect.bottom > cRect.bottom - 12) {
      container.scrollTop += eRect.bottom - (cRect.bottom - 12);
    }
  }, [spyId, open, tab]);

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

  useEffect(() => {
    if (!aiSelection) return;
    const append = (prev: string) => prev ? prev + "\n\n" + aiSelection.text : aiSelection.text;
    if (activeSession) setSessionInput(append);
    else setInstruction(append);
    requestAnimationFrame(() => (activeSession ? sessionInputRef : instructionRef).current?.focus());
  }, [aiSelection]);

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
  const mainBranchName = mainBranchStatus?.branch || "main";
  const mainHasChanges = Boolean(mainBranchStatus?.dirty);
  const mainHasUnpushed = Boolean((mainBranchStatus?.unpushedCount ?? 0) > 0);
  const currentTaskId =
    isEditableTask && activeTask
      ? activeTask.id
      : isMainContext
      ? MAIN_EDIT_TASK_ID
      : "";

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
      setSelectedRunner(providers.find(id => env[id].available) ?? providers[0] ?? "agy");
    }
  }, [env, providers]);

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
  }, [activeTask?.id, activeTask?.status, activeTask?.pr?.number, repoPath]);

  useEffect(() => {
    if (!providers.length || activeTask?.owner !== "user") return;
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
  }, [activeTask?.id, activeTask?.status, activeTask?.pr?.number, repoPath, providers]);

  // Subscribe to streaming agent logs strictly isolated by ev.taskId, with rAF batching for running chunks
  const onEditDoneRef = useRef(onAgentEditFinished);
  onEditDoneRef.current = onAgentEditFinished;
  const onSessionDoneRef = useRef(onSessionFinished);
  onSessionDoneRef.current = onSessionFinished;
  const onMergeDoneRef = useRef(onMergeFinished);
  onMergeDoneRef.current = onMergeFinished;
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
    () => providers.map(id => ({ id, label: providerNames[id], available: Boolean(env?.[id].available), path: env?.[id].path })),
    [env, providers]
  );
  const canRun = runnerOptions.some(r => r.id === selectedRunner && r.available);
  const selectedRunnerLabel =
    runnerOptions.find((r) => r.id === selectedRunner)?.label ?? selectedRunner;

  // --- AI Edit Handlers ---
  const handleStartAIEdit = async () => {
    const text = instruction.trim();
    if (!text || !canRun) return;

    let tid = "";
    let workDir = "";
    let taskTitle = "";

    if (!(await onFlushSave())) return;
    if (isEditableTask && activeTask) {
      tid = activeTask.id;
      workDir = activeTask.worktreePath;
      taskTitle = activeTask.title;
    } else if (isMainContext && allowDirectMainAI) {
      tid = MAIN_EDIT_TASK_ID;
      workDir = repoPath;
      taskTitle = tr("主分支 ({0})", mainBranchName);
    } else {
      const targetTask = await onEnsureTaskForAI();
      if (!targetTask) return;
      tid = targetTask.id;
      workDir = targetTask.worktreePath;
      taskTitle = targetTask.title;
    }

    setEditRuns((prev) => ({
      ...prev,
      [tid]: { runner: selectedRunner, status: "running", logs: "" },
    }));

    try {
      if (focus) {
        await AppService.runEditAgentWithFocus(tid, selectedRunner, workDir, taskTitle, focus, text);
      } else {
        await AppService.runEditAgent(
          tid,
          selectedRunner,
          workDir,
          taskTitle,
          activeFile,
          text
        );
      }
      setInstruction("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setEditRuns((prev) => ({
        ...prev,
        [tid]: { runner: null, status: "error", logs: msg },
      }));
      onNotify(msg, "error");
    }
  };

  const handleCommitMain = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoPath || committingMain) return;
    const onlyPush = !mainHasChanges && mainHasUnpushed;
    const msg = mainCommitMsg.trim();
    if (!onlyPush && !msg) {
      onNotify(tr("请输入提交说明"), "error");
      return;
    }
    setCommittingMain(true);
    setMainPushError("");
    try {
      if (!(await onFlushSave())) return;
      const shouldPush = onlyPush ? true : mainPushAfterCommit;
      const res = await AppService.commitMain(repoPath, msg, shouldPush);
      if (res.committed) {
        setMainPushAfterCommit(false);
        setMainCommitMsg("");
      }
      await onMainStatusChanged();
      if (res.pushError) {
        setMainPushError(res.pushError);
        onNotify(res.committed ? tr("已提交至本地主分支，但未能推送至远程仓库") : tr("无法推送至远程主分支"), "error");
      } else if (res.committed && res.pushed) {
        onNotify(tr("已提交并推送至主分支（{0}）", mainBranchName), "success");
      } else if (res.committed) {
        onNotify(tr("已提交至本地主分支（{0}）", mainBranchName), "success");
      } else if (res.pushed) {
        onNotify(tr("已将本地提交推送至主分支（{0}）", mainBranchName), "success");
      }
    } catch (err) {
      onNotify(tr("提交失败：{0}", err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setCommittingMain(false);
    }
  };

  const handleMoveMainToDraftClick = async () => {
    if (movingMainToDraft) return;
    setMovingMainToDraft(true);
    try {
      await onMoveMainToDraft();
    } finally {
      setMovingMainToDraft(false);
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
    if (!(await onFlushSave())) return;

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
      const workDir = activeSession.worktreePath || activeSession.cwd;
      if (focus) {
        await AppService.resumeAgentSessionWithFocus(skey, activeSession.agent, activeSession.sessionId, workDir, text, focus);
      } else {
        await AppService.resumeAgentSession(skey, activeSession.agent, activeSession.sessionId, workDir, text);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSessionRuns((prev) => ({
        ...prev,
        [skey]: { runner: null, status: "error", logs: msg },
      }));
      onNotify(msg, "error");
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
  const isSubmittedStage = Boolean(
    isEditableTask && (curSubmitResult || activeTask?.status === "submitted" || activeTask?.pr)
  );
  const activePR = curSubmitResult?.pr ?? activeTask?.pr;
  // Merge with the runner picked in the panel, falling back to any installed one.
  const mergeRunner =
    runnerOptions.find((r) => r.id === selectedRunner && r.available) ??
    runnerOptions.find((r) => r.available) ??
    null;
  // Who made an agent draft, for the copy on its merge tab.
  const creatorName = contextSessions[0] ? agentLabel(contextSessions[0].agent) : "Agent";
  const isMerged = Boolean(
    curMergeRun?.status === "done" || activeTask?.status === "merged" || activePR?.state === "MERGED"
  );

  // One step: save the draft, open the PR (if there is a remote), and start the AI merge right away.
  const handleSubmitPR = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeTask || !isEditableTask) return;
    const task = activeTask;
    setSubmitting(true);
    try {
      if (!(await onFlushSave())) return;
      const res = await AppService.submitTask(repoPath, task.id, title.trim(), note.trim());
      setSubmitResults((prev) => ({ ...prev, [task.id]: res }));
      setPrompts((prev) => ({ ...prev, [task.id]: res.prompt }));
      onSubmitted(res);
      if (mergeRunner) {
        onNotify(tr("已提交，{0} 正在合并…", mergeRunner.label));
        await handleRunMergeAgent(mergeRunner.id, res.prompt, task);
      } else if (providers.length) {
        onNotify(tr("已提交。未检测到可用的本地 AI 助手，请复制合并指令并在外部助手中执行。"), "warning");
      }
    } catch (err) {
      onNotify(tr("提交失败：{0}", err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyPrompt = async () => {
    await AppService.copyText(providers.length ? curPrompt : activeTask?.branch ?? "");
    setCopied(true);
    onNotify(providers.length ? tr("合并指令已复制") : tr("分支名已复制"));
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
      setMergeRuns((prev) => ({
        ...prev,
        [tid]: { runner: null, status: "error", logs: msg },
      }));
      onNotify(msg, "error");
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
      className={`right-panel ${open ? "is-open" : "is-closed"} ${tab === "outline" || tab === "notes" ? "compact" : ""}`}
      aria-label={tr("右侧协作栏")}
      aria-hidden={!open}
    >
      <div className="right-panel-inner">
        <div className="right-panel-header">
          <div
            className="right-panel-tabs"
            role="tablist"
            aria-label={tr("右侧栏")}
            onKeyDown={(e) => {
              // Arrow keys move between tabs and activate them.
              const order: RightPanelTab[] = providers.length ? ["ai", "submit", "history"] : ["submit", "history"];
              if (outlineAvailable) order.push("outline");
              if (annotationProps) order.push("notes");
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
            {providers.length > 0 && <button
              type="button"
              role="tab"
              data-tab="ai"
              tabIndex={tab === "ai" ? 0 : -1}
              aria-selected={tab === "ai"}
              title={activeSession ? tr("AI 对话") : tr("AI 编辑")}
              className={`rp-tab ${tab === "ai" ? "active" : ""}`}
              onClick={() => onTabChange("ai")}
            >
              {activeSession ? (
                <MessageSquare size={13} aria-hidden="true" />
              ) : (
                <MessageSquareCode size={13.5} aria-hidden="true" />
              )}
              <span>{activeSession ? tr("AI 对话") : tr("AI 编辑")}</span>
              {editRunning || sessionRunning ? <span className="pulse-dot" /> : null}
            </button>}
            <button
              type="button"
              role="tab"
              data-tab="submit"
              tabIndex={tab === "submit" ? 0 : -1}
              aria-selected={tab === "submit"}
              title={isMainContext || !providers.length ? tr("提交") : tr("合并")}
              className={`rp-tab ${tab === "submit" ? "active" : ""}`}
              onClick={() => onTabChange("submit")}
            >
              {isMainContext ? (
                <GitCommitHorizontal size={13} aria-hidden="true" />
              ) : (
                <GitMerge size={13} aria-hidden="true" />
              )}
              <span>{isMainContext || !providers.length ? tr("提交") : tr("合并")}</span>
              {mergeRunning ? <span className="pulse-dot" /> : null}
            </button>
            <button
              type="button"
              role="tab"
              data-tab="history"
              tabIndex={tab === "history" ? 0 : -1}
              aria-selected={tab === "history"}
              title={tr("历史")}
              className={`rp-tab ${tab === "history" ? "active" : ""}`}
              onClick={() => onTabChange("history")}
            >
              <History size={13} aria-hidden="true" />
              <span>{tr("历史")}</span>
            </button>
            <button
              type="button"
              role="tab"
              data-tab="outline"
              tabIndex={tab === "outline" ? 0 : -1}
              aria-selected={tab === "outline"}
              disabled={!outlineAvailable}
              title={outlineAvailable ? tr("大纲") : tr("当前文件无可用大纲")}
              className={`rp-tab ${tab === "outline" ? "active" : ""}`}
              onClick={() => onTabChange("outline")}
            >
              <ListTree size={13} />
              <span>{tr("大纲")}</span>
            </button>
            {annotationProps && (
              <button type="button" role="tab" data-tab="notes"
                tabIndex={tab === "notes" ? 0 : -1}
                aria-selected={tab === "notes"}
                className={`rp-tab ${tab === "notes" ? "active" : ""}`}
                onClick={() => onTabChange("notes")}>
                {tr("批注")} {annotationProps.notes.notes.length || ""}
              </button>
            )}
          </div>

          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label={tr("收起右侧栏")}
            title={tr("收起右侧栏")}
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
                    title={tr("查看当前草稿的变更")}
                  >
                    <FileDiff size={11} />
                    {tr("变更")} {activeTask.changedFiles.length}
                  </button>
                ) : null
              }
            />

            <div ref={sessionThreadRef} className="session-thread scroller">
              {loadingSessionKey === activeSession.key && curSessionMsgs.length === 0 ? (
                <div className="session-thread-empty">
                  <RefreshCw size={14} className="icon-spin" />
                  <span>{tr("正在加载历史对话…")}</span>
                </div>
              ) : curSessionMsgs.length === 0 && !sessionRunning ? (
                <div className="session-thread-empty">
                  <MessageSquare size={16} style={{ opacity: 0.6 }} />
                  <span>{tr("已连接至 {0} 会话。输入消息以继续对话。", agentLabel(activeSession.agent))}</span>
                </div>
              ) : (
                <>
                  {curSessionMsgs.map((m) => (
                    <div key={m.id} className={`chat-msg ${m.role === "user" ? "user" : "assistant"}`}>
                      <div className="chat-msg-role">
                        {m.role === "user" ? tr("我") : agentLabel(activeSession.agent)}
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
                    <span>{agentLabel(activeSession.agent)} {tr("正在回复…")}</span>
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
                    <div className="chat-msg-body chat-msg-placeholder">{tr("正在思考…")}</div>
                  )}
                </div>
              ) : curSessionRun?.status === "error" ? (
                <div className="notice-banner warn" style={{ margin: "4px 0 0" }}>
                  {curSessionRun.logs || tr("无法继续对话")}
                </div>
              ) : curSessionRun?.status === "stopped" ? (
                <div className="notice-banner" style={{ margin: "4px 0 0" }}>
                  {tr("已停止生成回复，可继续发送消息。")}
                </div>
              ) : null}
            </div>

            <div className="session-composer">
              {focus ? <FocusFilesHint files={focus} /> : null}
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
                placeholder={tr("向 {0} 发送消息（⌘↩ 发送）", agentLabel(activeSession.agent))}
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
                      {tr("停止")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={sessionRunning || !sessionInput.trim()}
                    onClick={() => void handleSendSessionMessage()}
                  >
                    <Send size={12} />
                    {tr("发送")}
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
                  {tr("当前文件夹尚未初始化 Git。请先初始化 Git，以便 AI 在独立草稿中编辑，保留原始文件。")}
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: "100%" }}
                  onClick={onRequestInitGit}
                >
                  <GitBranch size={14} />
                  {tr("初始化 Git")}
                </button>
              </div>
            ) : (
              <>
                <div className="rp-section">
                  <div className="rp-label-row">
                    <span className="rp-label">{tr("AI 助手")}</span>
                    <span className="rp-meta" title={focus ? focus.join("\n") : activeFile || tr("整个知识库")}>
                      {focus ? tr("{0} 篇文档", focus.length) : activeFile ? activeFile.split("/").pop() : tr("整个知识库")}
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
                          title={r.available ? `${r.label} (${r.path})` : runnerMissingHint(r.id, r.label)}
                        >
                          <RunnerIcon size={12.5} strokeWidth={1.9} aria-hidden="true" />
                          {r.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {isMainContext ? (
                  <div className={`notice-banner ${allowDirectMainAI ? "warn" : ""}`} style={{ marginBottom: 12 }}>
                    {allowDirectMainAI ? (
                      <>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, marginBottom: 4 }}>
                          <AlertTriangle size={13} aria-hidden="true" />
                          {tr("AI 将直接编辑主分支（{0}）", mainBranchName)}
                        </div>
                        {tr("AI 将直接编辑本地文件，不会创建草稿或自动提交、推送。编辑完成后，可检查变更并选择提交、转为草稿或丢弃。")}
                      </>
                    ) : (
                      <>
                        {tr("默认情况下，AI 在")}<strong>{tr("独立草稿")}</strong>{tr("中编辑。草稿不包含主分支上未提交的变更。")}
                      </>
                    )}
                    <label className="main-ai-checkbox">
                      <input
                        type="checkbox"
                        checked={allowDirectMainAI}
                        disabled={editRunning}
                        onChange={(e) => setAllowDirectMainAI(e.target.checked)}
                      />
                      <span>{tr("允许 {0} 直接编辑 {1}", selectedRunnerLabel, mainBranchName)}</span>
                    </label>
                  </div>
                ) : !isEditableTask ? (
                  <div className="notice-banner" style={{ marginBottom: 12 }}>
                    {activeTask?.owner === "external"
                      ? tr("此草稿由外部 Agent 创建，在 Iris 中仅支持查看。")
                      : tr("当前文件夹仅支持查看。")}
                    {tr("发送指令后，{0} 将在新建的独立草稿中编辑，不影响正式版。", selectedRunnerLabel)}
                  </div>
                ) : null}

                <div className="rp-section">
                  <span className="rp-label">{tr("常用指令（选择后可编辑）")}</span>
                  <div className="quick-chips">
                    {(focus ? CONTINUOUS_PRESETS() : QUICK_EDIT_PRESETS()).map((p) => (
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

                {focus ? <FocusFilesHint files={focus} /> : null}
                <div className="field" style={{ marginBottom: 10 }}>
                  <label htmlFor="ai-edit-instruction">
                    {tr("编辑要求")} <span className="rp-label-hint">{tr("⌘↩ 发送")}</span>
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
                    placeholder={tr("例如：优化第二章的表述，并以表格对比核心要点。")}
                    disabled={editRunning}
                  />
                </div>

                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ flex: 1 }}
                    disabled={!canRun || editRunning || !instruction.trim()}
                    onClick={() => void handleStartAIEdit()}
                  >
                    {editRunning ? (
                      <>
                        <RefreshCw size={13} className="icon-spin" />
                        {runnerOptions.find((r) => r.id === curEditRun?.runner)?.label ?? curEditRun?.runner} {tr("正在编辑…")}
                      </>
                    ) : (
                      <>
                        <Send size={13} />
                        {isMainContext && allowDirectMainAI
                          ? tr("使用 {0} 编辑主分支", selectedRunnerLabel)
                          : tr("使用 {0} 编辑", selectedRunnerLabel)}
                      </>
                    )}
                  </button>

                  {editRunning ? (
                    <button type="button" className="btn btn-danger" onClick={handleStopAIEdit}>
                      <Square size={12} />
                      {tr("停止")}
                    </button>
                  ) : null}
                </div>

                {curEditRun?.logs || editRunning ? (
                  <AgentLogCodeBlock
                    title={
                      curEditRun?.status === "running"
                        ? tr("正在编辑…")
                        : curEditRun?.status === "done"
                        ? tr("编辑已完成")
                        : curEditRun?.status === "stopped"
                        ? tr("已停止")
                        : tr("编辑失败")
                    }
                    runner={curEditRun?.runner || selectedRunner}
                    running={editRunning}
                    isError={curEditRun?.status === "error"}
                    logs={curEditRun?.logs ?? ""}
                    contentRef={editLogRef}
                  />
                ) : null}

                {curEditRun?.status === "done" && (isEditableTask || isMainContext) ? (
                  <div className="rp-next-actions">
                    <button type="button" className="btn btn-sm" onClick={onOpenDiff}>
                      <FileDiff size={13} />
                      {tr("查看变更")}
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => onTabChange("submit")}>
                      {isMainContext ? (
                        <>
                          <GitCommitHorizontal size={13} aria-hidden="true" />
                          {tr("提交选项")}
                        </>
                      ) : (
                        <>
                          <GitMerge size={13} aria-hidden="true" />
                          {tr("合并选项")}
                        </>
                      )}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
          </>
        ) : null}

        {open && tab === "history" ? (
          <HistoryPanel
            rootDir={activeTask?.worktreePath ?? repoPath}
            baseBranch={activeTask?.baseBranch ?? ""}
            versionLabel={activeTask?.title ?? mainBranchName}
            isGitRepo={isGitRepo}
            onRequestInitGit={onRequestInitGit}
            scope={historyScope}
            onScopeChange={onHistoryScopeChange}
            filePath={historyFile}
            lines={historyLines}
            refreshToken={activeTask ?? mainBranchStatus}
            onFlushSave={onFlushSave}
          />
        ) : null}

        {/* TAB 2: Non-Blocking Submit Review & AI Merge Console */}
        {tab === "submit" ? (
          <div className="right-panel-body scroller panel-fade">
            {!isGitRepo ? (
              <div className="rp-empty">
                <div className="notice-banner">
                  {tr("创建草稿、查看变更和合并均需使用 Git。初始化仅在本地创建版本记录，现有文件保持不变。")}
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: "100%" }}
                  onClick={onRequestInitGit}
                >
                  <GitBranch size={14} />
                  {tr("初始化 Git")}
                </button>
              </div>
            ) : activeTask && activeTask.owner === "external" ? (
              // An agent's draft: you are not looking at the main version, and there is no 开始编辑 here.
              <div className="rp-empty">
                <p className="rp-copy">
                  {tr("此草稿由 {0} 在外部工作区创建。Iris 仅支持查看，无法合并此草稿。", creatorName)}
                  {tr("请在 {0} 中将变更合并至正式版。", creatorName)}
                </p>
                {activeTask.changedFiles.length > 0 ? (
                  <button type="button" className="btn" style={{ width: "100%" }} onClick={onOpenDiff}>
                    <FileDiff size={13} aria-hidden="true" />
                    {tr("查看变更（{0} 个文件）", activeTask.changedFiles.length)}
                  </button>
                ) : null}
              </div>
            ) : isMainContext ? (
              <form onSubmit={handleCommitMain}>
                <div className="notice-banner warn">
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, marginBottom: 4 }}>
                    <AlertTriangle size={13} aria-hidden="true" />
                    {tr("主分支 ({0})", mainBranchName)}
                  </div>
                  {mainHasChanges ? tr("本次提交将包含所有未提交的变更，包括其他应用对文件的修改。") : tr("推送后，远程仓库将同步本地提交。")}
                </div>

                {mainHasChanges ? (
                  <div className="rp-section">
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
                      <span className="rp-label" style={{ marginBottom: 0 }}>
                        {tr("未提交变更（{0} 个文件）", mainBranchStatus?.changedFiles.length ?? 0)}
                      </span>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenDiff}>
                        <FileDiff size={12} aria-hidden="true" />
                        {tr("查看变更")}
                      </button>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      {(mainBranchStatus?.changedFiles ?? []).slice(0, 8).map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          className="recent-row"
                          style={{ padding: "5px 8px", border: "1px solid var(--border-subtle)" }}
                          onClick={() => onSelectFile(f.path)}
                          title={f.path}
                        >
                          <span style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {f.path}
                          </span>
                          <span className="count-pill warn">{changeLabels[f.status] ?? f.status}</span>
                        </button>
                      ))}
                      {(mainBranchStatus?.changedFiles.length ?? 0) > 8 ? (
                        <span style={{ fontSize: 12, color: "var(--text-muted)", paddingLeft: 4 }}>
                          {tr("另有 {0} 个文件。选择「查看变更」可浏览全部文件。", (mainBranchStatus?.changedFiles.length ?? 0) - 8)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : mainHasUnpushed ? (
                  <div className="notice-banner" style={{ marginBottom: 12 }}>
                    {tr("本地主分支有 {0} 个提交尚未推送。", mainBranchStatus?.unpushedCount)}
                  </div>
                ) : (
                  <div className="notice-banner" style={{ marginBottom: 12 }}>
                    {tr("主分支暂无变更。编辑并保存文档后，可提交变更或将其移至独立草稿。")}
                  </div>
                )}

                {mainHasChanges ? (
                  <div className="field">
                    <label htmlFor="rp-main-commit-msg">{tr("提交说明")}</label>
                    <input
                      id="rp-main-commit-msg"
                      className="input"
                      value={mainCommitMsg}
                      onChange={(e) => setMainCommitMsg(e.target.value)}
                      placeholder={tr("例如：docs: 修正文档中的错别字")}
                      disabled={committingMain}
                      required
                    />
                  </div>
                ) : null}

                {mainHasChanges && mainBranchStatus?.hasRemote ? (
                  <label className="main-ai-checkbox" style={{ marginTop: 0, marginBottom: 12, paddingTop: 0, borderTop: "none" }}>
                    <input
                      type="checkbox"
                      checked={mainPushAfterCommit}
                      disabled={committingMain}
                      onChange={(e) => setMainPushAfterCommit(e.target.checked)}
                    />
                    <span>{tr("提交后推送至远程仓库")} <code>origin/{mainBranchName}</code></span>
                  </label>
                ) : null}

                {mainPushError ? (
                  <div className="notice-banner warn" style={{ marginBottom: 12 }}>
                    {mainPushError}
                  </div>
                ) : null}

                <button
                  type="submit"
                  className="btn btn-primary"
                  style={{ width: "100%" }}
                  disabled={
                    committingMain ||
                    (!mainHasChanges && !mainHasUnpushed) ||
                    (mainHasChanges && !mainCommitMsg.trim())
                  }
                >
                  {committingMain ? (
                    <>
                      <RefreshCw size={13} className="icon-spin" />
                      {tr("正在提交…")}
                    </>
                  ) : mainHasChanges ? (
                    <>
                      <GitCommitHorizontal size={14} aria-hidden="true" />
                      {mainPushAfterCommit && mainBranchStatus?.hasRemote
                        ? tr("提交并推送到 {0}", mainBranchName)
                        : tr("提交至本地分支 {0}", mainBranchName)}
                    </>
                  ) : mainHasUnpushed ? (
                    <>
                      <GitCommitHorizontal size={14} aria-hidden="true" />
                      {tr("推送 {0} 个本地提交", mainBranchStatus?.unpushedCount)}
                    </>
                  ) : (
                    <>
                      <GitCommitHorizontal size={14} aria-hidden="true" />
                      {tr("暂无可提交的变更")}
                    </>
                  )}
                </button>

                {mainHasChanges ? (
                  <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ flex: 1 }}
                      disabled={movingMainToDraft || committingMain}
                      onClick={() => void handleMoveMainToDraftClick()}
                      title={tr("将所有未提交的变更移至新草稿，并将主分支还原至最近一次提交的状态")}
                    >
                      <GitBranch size={13} aria-hidden="true" />
                      {movingMainToDraft ? tr("正在转为草稿…") : tr("转为独立草稿")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={committingMain || movingMainToDraft}
                      onClick={onRequestDiscardMain}
                      title={tr("丢弃主分支上的所有未提交变更")}
                    >
                      <RotateCcw size={13} aria-hidden="true" />
                      {tr("丢弃变更")}
                    </button>
                  </div>
                ) : null}
              </form>
            ) : !isEditableTask || !activeTask ? (
              <div className="rp-empty">
                <p className="rp-copy">
                  {tr("可在主分支直接编辑本地文件，或选择「新建草稿」独立编辑，审核后再合并。")}
                </p>
                {userTasks.length > 0 ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <span className="rp-label">{tr("我的草稿")}</span>
                    {userTasks.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className="recent-row"
                        style={{ border: "1px solid var(--border-subtle)" }}
                        onClick={() => onSelectTask(t.id)}
                      >
                        <span style={{ fontWeight: 500 }}>{t.title}</span>
                        <span className="count-pill accent">{tr("{0} 项变更", t.changedFiles.length)}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : !isSubmittedStage ? (
              <form onSubmit={handleSubmitPR}>
                {!mergeRunner && <div className="notice-banner">
                  {hasRemote ? tr("提交会推送草稿分支并尝试创建 PR，请在审核后手动合并。") : tr("变更会提交到本地草稿分支，请在审核后手动合并。")}
                </div>}
                {mergeRunner && <div className="notice-banner">
                  {tr("选择「合并到正式版」后，AI 将执行合并。遇到需要人工确认的冲突时，AI 将暂停并说明差异。")}
                </div>}

                <div className="field">
                  <label htmlFor="rp-pr-title">{tr("标题")}</label>
                  <input
                    id="rp-pr-title"
                    className="input"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder={tr("例如：更新第四季度产品路线图")}
                    required
                  />
                </div>

                <div className="field">
                  <label htmlFor="rp-pr-note">{tr("变更说明")} <span className="rp-label-hint">{tr("可选，用于辅助解决合并冲突")}</span></label>
                  <textarea
                    id="rp-pr-note"
                    className="textarea"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={tr("描述主要变更，并说明发生冲突时应保留的内容。")}
                  />
                </div>

                <div className="field">
                  <div className="rp-label-row">
                    <label>{tr("变更文件（{0}）", activeTask.changedFiles.length)}</label>
                    {activeTask.changedFiles.length > 0 ? (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenDiff}>
                        <FileDiff size={12} aria-hidden="true" />
                        {tr("查看变更")}
                      </button>
                    ) : null}
                  </div>
                  {activeTask.changedFiles.length === 0 ? (
                    <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                      {tr("未检测到新增变更，仍可继续提交。")}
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
                          title={tr("打开文件")}
                        >
                          {f.path}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {providers.length > 0 && <div className="field">
                  <label>{tr("合并助手")}</label>
                  <div className="runner-pills">
                    {runnerOptions.map((r) => {
                      const RunnerIcon = getRunnerIcon(r.id);
                      return (
                        <button
                          key={r.id}
                          type="button"
                          className={`runner-pill ${mergeRunner?.id === r.id ? "active" : ""} ${!r.available ? "unavail" : ""}`}
                          disabled={!r.available}
                          onClick={() => setSelectedRunner(r.id)}
                          title={r.available ? `${r.label} (${r.path})` : runnerMissingHint(r.id, r.label)}
                        >
                          <RunnerIcon size={12.5} strokeWidth={1.9} aria-hidden="true" />
                          {r.label}
                        </button>
                      );
                    })}
                  </div>
                </div>}

                <button
                  type="submit"
                  className="btn btn-primary"
                  style={{ width: "100%" }}
                  disabled={submitting}
                >
                  {submitting ? (
                    <>
                      <RefreshCw size={14} className="icon-spin" />
                      {tr("正在提交…")}
                    </>
                  ) : (
                    <>
                      <GitMerge size={14} aria-hidden="true" />
                      {mergeRunner ? tr("合并到正式版") : tr("仅提交，稍后合并")}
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
                      <strong>{tr("GitHub 审核：")}{prStateLabel(activePR.state)}</strong>
                      <span className="rp-pr-number"> · #{activePR.number}</span>
                      <div style={{ fontSize: "12px", marginTop: 2, opacity: 0.9 }}>{activePR.title}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ alignSelf: "flex-start" }}
                      onClick={() => AppService.openExternalURL(activePR.url)}
                    >
                      <ExternalLink size={12} />
                      {tr("在 GitHub 中打开")}
                    </button>
                  </div>
                ) : null}

                {curMergeRun?.logs || mergeRunning ? (
                  <AgentLogCodeBlock
                    title={
                      curMergeRun?.status === "running"
                        ? tr("正在合并…")
                        : curMergeRun?.status === "done"
                        ? tr("已合并到正式版")
                        : curMergeRun?.status === "stopped"
                        ? tr("合并已停止")
                        : tr("合并未完成")
                    }
                    runner={curMergeRun?.runner}
                    running={mergeRunning}
                    isError={curMergeRun?.status === "error"}
                    logs={curMergeRun?.logs ?? ""}
                    contentRef={mergeLogRef}
                  />
                ) : null}

                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                  {mergeRunning ? (
                    <button type="button" className="btn btn-danger btn-sm" onClick={handleStopMergeAgent}>
                      <Square size={11} />
                      {tr("停止合并")}
                    </button>
                  ) : isMerged ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ width: "100%" }}
                      onClick={() => onRequestCleanup(activeTask)}
                    >
                      <Trash2 size={13} />
                      {tr("已合并到正式版 · 清理草稿")}
                    </button>
                  ) : (
                    <>
                      {providers.length > 0 && <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={!mergeRunner}
                        onClick={() => mergeRunner && void handleRunMergeAgent(mergeRunner.id)}
                        title={mergeRunner ? tr("使用 {0} 合并", mergeRunner.label) : tr("未检测到可用的本地 AI 助手")}
                      >
                        <GitMerge size={12.5} />
                        {curMergeRun ? tr("重试合并") : tr("开始合并")}
                        {mergeRunner ? ` (${mergeRunner.label})` : ""}
                      </button>}
                      <button type="button" className="btn btn-sm" onClick={handleCopyPrompt}>
                        {copied ? <Check size={12} /> : <Copy size={12} />}
                        {copied ? tr("已复制") : providers.length ? tr("复制指令") : tr("复制分支名")}
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : null}

        {tab === "notes" && annotationProps && <AnnotationPanel key={activeFile} {...annotationProps} />}
        {/* TAB 3: Clickable Document / Code Symbol Outline */}
        {tab === "outline" && continuousOutline && filteredContinuous ? (
          <div ref={outlineBodyRef} className="right-panel-body scroller panel-fade">
            <ContinuousOutlineList
              docs={continuousOutline}
              filtered={filteredContinuous}
              query={outlineQuery}
              onQueryChange={setOutlineQuery}
              activeId={continuousActiveId}
              activePath={continuousPosition?.path ?? null}
              onJump={(target) => onJumpContinuous?.(target)}
            />
          </div>
        ) : tab === "outline" ? (
          <div ref={outlineBodyRef} className="right-panel-body scroller panel-fade">
            {outline.length === 0 ? (
              <div style={{ fontSize: "12.5px", color: "var(--text-muted)", lineHeight: 1.55 }}>
                {outlineEmptyHint ||
                  (outlineMode === "code" ? tr("当前文件无可显示的符号") : tr("文档中暂无标题"))}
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
                        placeholder={tr("筛选 {0} 个符号…", outline.length)}
                        aria-label={tr("筛选代码符号")}
                      />
                      {outlineQuery ? (
                        <button
                          type="button"
                          className="outline-filter-clear"
                          onClick={() => setOutlineQuery("")}
                          aria-label={tr("清空符号筛选")}
                        >
                          <X size={11} />
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {filteredOutline.length === 0 ? (
                  <div style={{ fontSize: "12.5px", color: "var(--text-muted)", padding: "6px 2px" }}>
                    {tr("未找到匹配的符号")}
                  </div>
                ) : (
                  <nav
                    aria-label={outlineMode === "code" ? tr("代码符号大纲") : tr("文档大纲")}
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
                        showLineNum ? tr("第 {0} 行", h.lineNumber) : null,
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

interface ContinuousOutlineListProps {
  docs: ContinuousOutlineDoc[];
  filtered: ContinuousOutlineDoc[];
  query: string;
  onQueryChange: (query: string) => void;
  /** A heading id, or `doc:<path>` above a document's first heading. */
  activeId: string | null;
  activePath: string | null;
  onJump: (target: { path: string; headingId?: string }) => void;
}

/**
 * The continuous reading outline: each document (`01 · name`), then its H1–H4
 * headings indented below it. The filter keeps documents whose name matches, or
 * just the matching headings of the others.
 */
export function ContinuousOutlineList({ docs, filtered, query, onQueryChange, activeId, activePath, onJump }: ContinuousOutlineListProps) {
  const headingCount = docs.reduce((n, d) => n + d.headings.length, 0);
  return (
    <>
      {docs.length + headingCount >= 6 ? (
        <div className="outline-filter-bar">
          <div className="outline-filter-input-wrap">
            <Search size={12} className="outline-filter-icon" aria-hidden="true" />
            <input
              type="text"
              className="outline-filter-input"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder={tr("筛选 {0} 篇文档与标题…", docs.length)}
              aria-label={tr("筛选连贯阅读大纲")}
            />
            {query ? (
              <button type="button" className="outline-filter-clear" onClick={() => onQueryChange("")} aria-label={tr("清空大纲筛选")}>
                <X size={11} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {filtered.length === 0 ? (
        <div style={{ fontSize: "12.5px", color: "var(--text-muted)", padding: "6px 2px" }}>{tr("未找到匹配的文档或标题")}</div>
      ) : (
        <nav aria-label={tr("连贯阅读大纲")} className="outline-list continuous-outline">
          {filtered.map((doc) => {
            const docActive = activeId === `doc:${doc.path}`;
            return (
              <div key={doc.path} className={`co-doc ${activePath === doc.path ? "is-current" : ""}`}>
                <button
                  type="button"
                  data-outline-id={`doc:${doc.path}`}
                  aria-current={docActive ? "location" : undefined}
                  className={`outline-item co-doc-item ${docActive ? "is-active" : ""}`}
                  title={doc.path}
                  onClick={() => onJump({ path: doc.path })}
                >
                  <span className="co-doc-ordinal" aria-hidden="true">{docOrdinal(doc.index)}</span>
                  <span className="outline-item-text">
                    <span className="outline-item-label">{doc.title}</span>
                  </span>
                </button>
                {doc.headings.map((h) => {
                  const isActive = activeId === h.id;
                  return (
                    <button
                      key={h.id}
                      type="button"
                      data-outline-id={h.id}
                      aria-current={isActive ? "location" : undefined}
                      className={`outline-item co-heading ${isActive ? "is-active" : ""}`}
                      style={{ paddingLeft: `${(h.level - 1) * 12 + 26}px` }}
                      title={h.text}
                      onClick={() => onJump({ path: doc.path, headingId: h.id })}
                    >
                      <span className="outline-item-text">
                        <span className="outline-item-label">{h.text}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>
      )}
    </>
  );
}
