import { tr, formatShortDate } from "../i18n";
import type { AgentSession, RepoInfo, TaskInfo, WorktreeStatus } from "../mygo";

/**
 * In Iris a worktree *is* a draft: every conversation belongs either to one draft
 * (its `taskId`) or to the main version. These helpers keep that single
 * mapping in one place for the sidebar, the right panel and context switching.
 */

/** Stable key for the context a conversation lives in: `task:<id>` or `main`. */
export type DraftContextKey = string;

export const MAIN_CONTEXT_KEY: DraftContextKey = "main";

/** Synthetic task ID used when an AI edit agent runs directly on the main branch. */
export const MAIN_EDIT_TASK_ID = "__main__";

export function draftContextKey(taskId: string | null | undefined): DraftContextKey {
  return taskId ? `task:${taskId}` : MAIN_CONTEXT_KEY;
}

/** The draft (or main version) a conversation belongs to. */
export function sessionContextKey(session: Pick<AgentSession, "taskId">): DraftContextKey {
  return draftContextKey(session.taskId);
}

function updatedAtMs(session: Pick<AgentSession, "updatedAt">): number {
  const ts = Date.parse(session.updatedAt);
  return Number.isNaN(ts) ? 0 : ts;
}

/** Conversations of one draft (or of the main version), newest first. */
export function sessionsForContext(
  sessions: readonly AgentSession[],
  contextKey: DraftContextKey
): AgentSession[] {
  return sessions
    .filter((s) => sessionContextKey(s) === contextKey)
    .sort((a, b) => updatedAtMs(b) - updatedAtMs(a) || a.key.localeCompare(b.key));
}

export interface DraftActivity {
  /** An agent is currently replying in one of this draft's conversations. */
  replying: boolean;
  /** Agent of the most recent conversation, used to label drafts an agent created. */
  latestAgent: string;
}

/** Per-draft conversation activity, keyed by task ID. */
export function summarizeDraftActivity(
  sessions: readonly AgentSession[],
  runningSessionKeys: ReadonlySet<string>
): Map<string, DraftActivity> {
  const result = new Map<string, DraftActivity & { latestTs: number }>();
  for (const s of sessions) {
    if (!s.taskId) continue;
    const ts = updatedAtMs(s);
    const replying = runningSessionKeys.has(s.key) || s.status === "running";
    const cur = result.get(s.taskId);
    if (!cur) {
      result.set(s.taskId, { replying, latestAgent: s.agent, latestTs: ts });
      continue;
    }
    cur.replying = cur.replying || replying;
    if (ts > cur.latestTs) {
      cur.latestTs = ts;
      cur.latestAgent = s.agent;
    }
  }
  const out = new Map<string, DraftActivity>();
  for (const [id, { replying, latestAgent }] of result) {
    out.set(id, { replying, latestAgent });
  }
  return out;
}

/**
 * Drafts shown in the sidebar: the first `limit` in the supplied order,
 * plus the active draft when it would otherwise be hidden.
 */
export function visibleDrafts(
  drafts: readonly TaskInfo[],
  limit: number,
  activeTaskId: string | null
): TaskInfo[] {
  if (drafts.length <= limit) return drafts.slice();
  const head = drafts.slice(0, limit);
  if (activeTaskId && !head.some((t) => t.id === activeTaskId)) {
    const active = drafts.find((t) => t.id === activeTaskId);
    if (active) head.push(active);
  }
  return head;
}

export function agentLabel(agent: string): string {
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

export function formatRelativeTime(iso: string, now: number = Date.now()): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return tr("刚刚");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return tr("{0}分钟前", diffMin);
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return tr("{0}小时前", diffHour);
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return tr("{0}天前", diffDay);
  return formatShortDate(ts);
}

// Never fall back to writing main while a draft is unavailable or still loading.
export function editableRoot(
  context: "main" | "task" | "worktrees",
  repo: Pick<RepoInfo, "isGitRepo" | "path"> | null,
  task: Pick<TaskInfo, "owner" | "worktreePath"> | null
): string {
  if (context === "main" && repo?.isGitRepo) return repo.path;
  if (context === "task" && task?.owner === "user") return task.worktreePath;
  return "";
}

// A worktree can have multiple conversations. Any one of them can block cleanup.
export function busyDraftKeys(
  taskIds: ReadonlySet<string>,
  sessions: readonly AgentSession[],
  runningSessions: ReadonlySet<string>
): Set<string> {
  const busy = new Set(taskIds);
  for (const session of sessions) {
    if (session.status !== "running" && !runningSessions.has(session.key)) continue;
    if (session.taskId) busy.add(session.taskId);
    if (session.worktreePath) busy.add(session.worktreePath);
  }
  return busy;
}

export function recentDrafts(
  tasks: readonly TaskInfo[],
  statuses: readonly Pick<WorktreeStatus, "worktreePath" | "lastActivityAt" | "canCleanSafely">[],
  busy: ReadonlySet<string>,
  currentId: string | null,
  limit: number
): TaskInfo[] {
  const byPath = new Map(statuses.map((item) => [item.worktreePath, item]));
  const active = tasks.filter((task) =>
    task.id === currentId || busy.has(task.id) || busy.has(task.worktreePath) ||
    !byPath.get(task.worktreePath)?.canCleanSafely
  );
  const updated = (task: TaskInfo) => Date.parse(byPath.get(task.worktreePath)?.lastActivityAt || task.updatedAt) || 0;
  active.sort((a, b) => updated(b) - updated(a));
  return visibleDrafts(active, limit, currentId);
}

export type DraftTone = "accent" | "success" | "warning" | "agent" | "danger";

/** The one colour of a draft's state, for its overview row and its sidebar dot. */
export function draftTone(item: WorktreeStatus): DraftTone {
  if (item.canCleanSafely) return "success";
  const needsAttention =
    item.stage === "merged" ||
    item.pr?.mergeable?.toUpperCase() === "CONFLICTING" ||
    item.pr?.reviewDecision?.toUpperCase() === "CHANGES_REQUESTED" ||
    item.isLocked;
  if (needsAttention) return "warning";
  return item.owner === "external" ? "agent" : "accent";
}

/** `draftTone` for a listed draft; until its status is loaded, what the task alone can tell. */
export function taskTone(task: TaskInfo, statuses: readonly WorktreeStatus[]): DraftTone {
  const item = statuses.find((s) => s.worktreePath === task.worktreePath);
  if (item) return draftTone(item);
  if (task.owner === "external") return "agent";
  return task.status === "merged" ? "success" : "accent";
}
