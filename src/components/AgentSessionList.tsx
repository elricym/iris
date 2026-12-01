import React, { useMemo, useState } from "react";
import { ChevronRight, GitBranch, MessageSquare, RefreshCw } from "lucide-react";
import type { AgentSession, TaskInfo } from "../mygo";

interface AgentSessionListProps {
  sessions: AgentSession[];
  tasks: TaskInfo[];
  activeSessionKey: string | null;
  activeTaskId: string | null;
  runningSessionKeys: Set<string>;
  loading: boolean;
  onSelectSession: (session: AgentSession) => void;
  onSelectExternalTask: (taskId: string) => void;
  onRefresh: () => void;
}

const STORAGE_KEY = "iris.sidebar.agentSessions.open";
const INITIAL_VISIBLE = 6;
const PAGE_STEP = 12;

type UnifiedItem =
  | { kind: "session"; session: AgentSession; changedCount: number; relTime: string }
  | { kind: "orphan"; task: TaskInfo };

function agentDisplayLabel(agent: string): string {
  switch (agent) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "gemini":
      return "Gemini";
    default:
      return "agy";
  }
}

function formatRelativeTime(iso: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay}天前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

export const AgentSessionList = React.memo(function AgentSessionList({
  sessions,
  tasks,
  activeSessionKey,
  activeTaskId,
  runningSessionKeys,
  loading,
  onSelectSession,
  onSelectExternalTask,
  onRefresh,
}: AgentSessionListProps) {
  const [expanded, setExpanded] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      return saved === null ? true : saved === "true";
    } catch {
      return true;
    }
  });

  // Default to preferring worktree-backed sessions per user workflow
  const [worktreeOnly, setWorktreeOnly] = useState<boolean>(true);
  const [visibleLimit, setVisibleLimit] = useState<number>(INITIAL_VISIBLE);

  const taskById = useMemo(() => {
    const map = new Map<string, TaskInfo>();
    for (const t of tasks) map.set(t.id, t);
    return map;
  }, [tasks]);

  // External worktrees not covered by any discovered Agent session (e.g., manually created worktrees)
  const orphanExternalTasks = useMemo(() => {
    const coveredTaskIds = new Set<string>();
    for (const s of sessions) {
      if (s.taskId) coveredTaskIds.add(s.taskId);
    }
    return tasks.filter((t) => t.owner === "external" && !coveredTaskIds.has(t.id));
  }, [sessions, tasks]);

  const worktreeSessions = useMemo(() => sessions.filter((s) => s.hasWorktree), [sessions]);
  const worktreeTotalCount = worktreeSessions.length + orphanExternalTasks.length;
  const allTotalCount = sessions.length + orphanExternalTasks.length;
  const hasWorktreeItems = worktreeTotalCount > 0;
  const effectiveWorktreeOnly = worktreeOnly && hasWorktreeItems;

  // Unified, pre-formatted item list so both sessions and orphan worktrees paginate smoothly together
  const allItems = useMemo<UnifiedItem[]>(() => {
    const src = effectiveWorktreeOnly ? worktreeSessions : sessions;
    const items: UnifiedItem[] = src.map((session) => ({
      kind: "session",
      session,
      changedCount: session.taskId ? (taskById.get(session.taskId)?.changedFiles.length ?? 0) : 0,
      relTime: formatRelativeTime(session.updatedAt),
    }));
    for (const task of orphanExternalTasks) {
      items.push({ kind: "orphan", task });
    }
    return items;
  }, [effectiveWorktreeOnly, orphanExternalTasks, sessions, taskById, worktreeSessions]);

  const visibleItems = useMemo(
    () => allItems.slice(0, visibleLimit),
    [allItems, visibleLimit]
  );

  const hiddenCount = Math.max(0, allItems.length - visibleItems.length);
  const isExpandedList = visibleItems.length > INITIAL_VISIBLE;
  const activeCount = runningSessionKeys.size;

  const handleToggle = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    const isOpen = e.currentTarget.open;
    setExpanded(isOpen);
    try {
      window.localStorage.setItem(STORAGE_KEY, String(isOpen));
    } catch {
      // Ignore storage errors in restricted environments
    }
  };

  return (
    <div className="nav-section">
      <details
        className="sidebar-collapsible"
        open={expanded}
        onToggle={handleToggle}
      >
        <summary className="sidebar-collapsible-summary">
          <ChevronRight size={13} className="collapsible-chevron" aria-hidden="true" />
          <span className="collapsible-title">Agent 会话</span>
          {activeCount > 0 ? (
            <span className="pulse-dot" title={`${activeCount} 个会话正在回复`} />
          ) : null}
          <span className="collapsible-summary-meta">
            {hasWorktreeItems ? (
              <span className="count-pill agent" title="带独立 Worktree 的会话与外部工作区数">
                {worktreeTotalCount}
              </span>
            ) : allTotalCount > 0 ? (
              <span className="count-pill">{allTotalCount}</span>
            ) : null}
          </span>
        </summary>

        {/* Avoid mounting item DOM while collapsed so huge session lists stay zero-cost */}
        {expanded ? (
          <div className="sidebar-collapsible-body">
            <div className="session-filter-bar">
              {hasWorktreeItems ? (
                <div className="session-filter-pills" role="group" aria-label="筛选 Agent 会话">
                  <button
                    type="button"
                    className={`session-filter-pill ${effectiveWorktreeOnly ? "active" : ""}`}
                    onClick={() => {
                      setWorktreeOnly(true);
                      setVisibleLimit(INITIAL_VISIBLE);
                    }}
                  >
                    <GitBranch size={10} />
                    Worktree ({worktreeTotalCount})
                  </button>
                  {allTotalCount > worktreeTotalCount ? (
                    <button
                      type="button"
                      className={`session-filter-pill ${!effectiveWorktreeOnly ? "active" : ""}`}
                      onClick={() => {
                        setWorktreeOnly(false);
                        setVisibleLimit(INITIAL_VISIBLE);
                      }}
                    >
                      全部 ({allTotalCount})
                    </button>
                  ) : null}
                </div>
              ) : (
                <span className="session-filter-hint">
                  {allTotalCount > 0 ? "暂无 Worktree 会话 · 显示全部" : "本仓库暂无会话"}
                </span>
              )}

              <button
                type="button"
                className="icon-btn"
                style={{ width: 22, height: 22 }}
                onClick={onRefresh}
                disabled={loading}
                title="重新扫描本机 agy / Claude / Codex 会话"
                aria-label="刷新 Agent 会话列表"
              >
                <RefreshCw size={12} className={loading ? "icon-spin" : ""} />
              </button>
            </div>

            {allItems.length === 0 ? (
              <div className="session-empty-hint">
                {loading ? "正在扫描本机 Agent 会话…" : "在 agy / Claude / Codex 对话后会自动出现在这里"}
              </div>
            ) : (
              <>
                <div
                  className={`session-list scroller ${isExpandedList ? "is-scrollable" : ""}`}
                  role="list"
                >
                  {visibleItems.map((item, idx) => {
                    const deferredClass = idx >= INITIAL_VISIBLE ? "session-item-deferred" : "";
                    if (item.kind === "orphan") {
                      const t = item.task;
                      const isSelected = !activeSessionKey && activeTaskId === t.id;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          role="listitem"
                          className={`session-item ${isSelected ? "active" : ""} ${deferredClass}`}
                          onClick={() => onSelectExternalTask(t.id)}
                          title={`外部并行 Worktree：${t.worktreePath}\n点击预览该工作区改动`}
                        >
                          <div className="session-item-top">
                            <span className="status-dot external" />
                            <span className="session-item-title">{t.title}</span>
                            <span className="agent-mini-tag">仅目录</span>
                          </div>
                          <div className="session-item-meta">
                            <span className="session-branch-chip">
                              <GitBranch size={10} />
                              <span>{t.branch || "worktree"}</span>
                            </span>
                            {t.changedFiles.length > 0 ? (
                              <span className="session-diff-count">{t.changedFiles.length} 改</span>
                            ) : null}
                          </div>
                        </button>
                      );
                    }

                    const { session: s, changedCount, relTime } = item;
                    const isSelected = activeSessionKey === s.key;
                    const isReplyingHere = runningSessionKeys.has(s.key);
                    const isExternalRunning = !isReplyingHere && s.status === "running";
                    const agentLabel = agentDisplayLabel(s.agent);

                    return (
                      <button
                        key={s.key}
                        type="button"
                        role="listitem"
                        className={`session-item ${isSelected ? "active" : ""} ${deferredClass}`}
                        onClick={() => onSelectSession(s)}
                        title={`${agentLabel} · ${s.title}\n${s.hasWorktree ? `Worktree: ${s.worktreePath}` : `目录: ${s.cwd}`}${s.branch ? `\n分支: ${s.branch}` : ""}${changedCount > 0 ? `\n已改动 ${changedCount} 个文件` : ""}\n点击直接继续此会话对话`}
                      >
                        <div className="session-item-top">
                          <span
                            className={`status-dot ${
                              isExternalRunning ? "draft" : s.hasWorktree ? "external" : "plain"
                            } ${isReplyingHere ? "is-pulsing" : ""}`}
                          />
                          <span className="session-item-title">{s.title}</span>
                          {isReplyingHere ? (
                            <span className="count-pill accent">回复中</span>
                          ) : (
                            <span className={`agent-mini-tag agent-${s.agent}`}>{agentLabel}</span>
                          )}
                        </div>
                        <div className="session-item-meta">
                          {s.hasWorktree ? (
                            <span className="session-branch-chip">
                              <GitBranch size={10} />
                              <span>{s.branch || "worktree"}</span>
                            </span>
                          ) : (
                            <span className="session-plain-chip">
                              <MessageSquare size={10} />
                              <span>主目录</span>
                            </span>
                          )}
                          <span className="session-meta-right">
                            {changedCount > 0 ? (
                              <span className="session-diff-count" title={`该 Worktree 已修改 ${changedCount} 个文件`}>
                                {changedCount} 改
                              </span>
                            ) : null}
                            {relTime ? <span className="session-time">{relTime}</span> : null}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>

                {hiddenCount > 0 || visibleLimit > INITIAL_VISIBLE ? (
                  <div className="session-list-footer">
                    {hiddenCount > 0 ? (
                      <button
                        type="button"
                        className="session-more-btn"
                        onClick={() => setVisibleLimit((v) => v + PAGE_STEP)}
                      >
                        加载更多（剩余 {hiddenCount}）
                      </button>
                    ) : null}
                    {visibleLimit > INITIAL_VISIBLE ? (
                      <button
                        type="button"
                        className="session-more-btn"
                        onClick={() => setVisibleLimit(INITIAL_VISIBLE)}
                      >
                        收起
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </details>
    </div>
  );
});
