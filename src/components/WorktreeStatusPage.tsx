import React, { useCallback, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Copy,
  Edit3,
  ExternalLink,
  FileDiff,
  FileText,
  FolderOpen,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Lock,
  MessageSquare,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  AppService,
  type AgentSession,
  type CleanupItem,
  type RepoInfo,
  type WorktreeStatus,
  type WorktreeStatusReport,
} from "../mygo";
import { WorktreeProgressBar, type ProgressTone } from "./WorktreeProgressBar";
import { NativeDialog } from "./NativeDialog";
import { prStateLabel } from "../lib/labels";
import { overviewPhase, overviewPhaseLabel, phaseDotClass, phaseSteps } from "../lib/draftStatus";
import { ActionMenu, type ActionMenuItem } from "./ActionMenu";
import { draftDisplayTitle, draftTitlesFromSessions } from "../lib/drafts";
import { errorMessage, type Notify } from "../lib/notify";

type StageFilter = "all" | "in_progress" | "pr_open" | "merged" | "cleanable";
type OwnerFilter = "all" | "user" | "external";
type SortMode = "cleanable" | "recent" | "progress";

interface WorktreeStatusPageProps {
  repo: RepoInfo;
  report: WorktreeStatusReport | null;
  loading: boolean;
  refreshingRemote: boolean;
  runningTaskIds: Set<string>;
  runningSessionKeys: Set<string>;
  agentSessions: AgentSession[];
  /** Latest AI merge run status per draft, so rows show 合并中 like the draft screen. */
  mergeStatuses: Record<string, string>;
  onRefresh: (refreshRemote: boolean) => Promise<void>;
  onCreateTask: () => void;
  onInitGit: () => void;
  onOpenWorktree: (item: WorktreeStatus, filePath?: string) => void;
  onOpenSubmit: (item: WorktreeStatus) => void;
  onOpenDiff: (item: WorktreeStatus) => void;
  onSelectSession: (session: AgentSession) => void;
  onCleanupDone: (summary: string) => Promise<void>;
  onNotify: Notify;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "—";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}d`;
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function agentDisplayName(agent: string): string {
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

function reviewDecisionLabel(decision?: string): string {
  switch ((decision ?? "").toUpperCase()) {
    case "APPROVED":
      return "已批准";
    case "CHANGES_REQUESTED":
      return "需修改";
    case "REVIEW_REQUIRED":
      return "待审核";
    default:
      return "";
  }
}

/** Small detail under the status label (unsaved edits, review decision); the label itself comes from lib/draftStatus. */
function stageDetail(item: WorktreeStatus, mergeRun?: string): string {
  if (item.isPrunable) return item.isLocked ? "目录已锁定" : "";
  if (item.isDirty) return `${item.uncommittedCount} 个未提交改动`;
  if (overviewPhase(item, mergeRun) !== "waiting") return "";
  if (item.pr?.reviewDecision?.toUpperCase() === "APPROVED") return "GitHub 已批准";
  if (item.pr?.isDraft) return "GitHub 草稿 PR";
  return "";
}

function resolveTone(item: WorktreeStatus, mergeRun?: string): ProgressTone {
  const phase = overviewPhase(item, mergeRun);
  if (phase === "stale" || (phase === "merged" && item.canCleanSafely)) return "success";
  if (phase === "merged" || phase === "needs_you" || item.isLocked) return "warning";
  if (item.owner === "external") return "agent";
  return "accent";
}

function isItemMerged(item: WorktreeStatus): boolean {
  return item.isMergedLocally || item.pr?.state?.toUpperCase() === "MERGED";
}

export const WorktreeStatusPage = React.memo(function WorktreeStatusPage({
  repo,
  report,
  loading,
  refreshingRemote,
  runningTaskIds,
  runningSessionKeys,
  agentSessions,
  mergeStatuses,
  onRefresh,
  onCreateTask,
  onInitGit,
  onOpenWorktree,
  onOpenSubmit,
  onOpenDiff,
  onSelectSession,
  onCleanupDone,
  onNotify,
}: WorktreeStatusPageProps) {
  const [stageFilter, setStageFilter] = useState<StageFilter>("all");
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortMode, setSortMode] = useState<SortMode>("cleanable");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  // Single cleanup confirmation dialog state
  const [singleTarget, setSingleTarget] = useState<WorktreeStatus | null>(null);
  const [singleDeleteBranch, setSingleDeleteBranch] = useState(true);
  const [singleForceDirty, setSingleForceDirty] = useState(false);
  const [cleaningSingle, setCleaningSingle] = useState(false);

  // Batch cleanup dialog state
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchSelectedPaths, setBatchSelectedPaths] = useState<Set<string>>(new Set());
  const [cleaningBatch, setCleaningBatch] = useState(false);

  const items = useMemo(() => report?.items ?? [], [report?.items]);
  const hasRemote = report?.hasRemote ?? repo.hasRemote;

  const sessionTitles = useMemo(() => draftTitlesFromSessions(agentSessions), [agentSessions]);
  const titleOf = useCallback((item: WorktreeStatus) => draftDisplayTitle(item, sessionTitles), [sessionTitles]);

  const sessionByWorktree = useMemo(() => {
    const map = new Map<string, AgentSession>();
    for (const s of agentSessions) {
      if (s.worktreePath && !map.has(s.worktreePath)) map.set(s.worktreePath, s);
      if (s.taskId && !map.has(s.taskId)) map.set(s.taskId, s);
    }
    return map;
  }, [agentSessions]);

  const isRunningAgent = useCallback(
    (item: WorktreeStatus): boolean => {
      if (runningTaskIds.has(item.id)) return true;
      const linked = sessionByWorktree.get(item.worktreePath) ?? sessionByWorktree.get(item.id);
      if (linked && (runningSessionKeys.has(linked.key) || linked.status === "running")) {
        return true;
      }
      return false;
    },
    [runningSessionKeys, runningTaskIds, sessionByWorktree]
  );

  const counts = useMemo(() => {
    let inProgress = 0;
    let prOpen = 0;
    let merged = 0;
    let cleanable = 0;
    for (const it of items) {
      if (it.stage === "created" || it.stage === "edited") inProgress++;
      if (it.stage === "pr_open") prOpen++;
      if (isItemMerged(it)) merged++;
      if (it.canCleanSafely && !isRunningAgent(it)) cleanable++;
    }
    return { all: items.length, inProgress, prOpen, merged, cleanable };
  }, [isRunningAgent, items]);

  const cleanableItems = useMemo(
    () => items.filter((it) => it.canCleanSafely && !isRunningAgent(it)),
    [isRunningAgent, items]
  );

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = items.filter((it) => {
      if (ownerFilter !== "all" && it.owner !== ownerFilter) return false;
      if (stageFilter === "in_progress" && it.stage !== "created" && it.stage !== "edited") return false;
      if (stageFilter === "pr_open" && it.stage !== "pr_open") return false;
      if (stageFilter === "merged" && !isItemMerged(it)) return false;
      if (stageFilter === "cleanable" && !it.canCleanSafely) return false;

      if (q) {
        const matchTitle = it.title.toLowerCase().includes(q) || titleOf(it).toLowerCase().includes(q);
        const matchBranch = it.branch.toLowerCase().includes(q);
        const matchPath = it.worktreePath.toLowerCase().includes(q);
        const matchPR = it.pr ? `#${it.pr.number} ${it.pr.title}`.toLowerCase().includes(q) : false;
        const matchFile = it.changedFiles.some((f) => f.path.toLowerCase().includes(q));
        if (!matchTitle && !matchBranch && !matchPath && !matchPR && !matchFile) return false;
      }
      return true;
    });

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortMode === "cleanable") {
        if (a.canCleanSafely !== b.canCleanSafely) return a.canCleanSafely ? -1 : 1;
        if (b.progressPercent !== a.progressPercent) return b.progressPercent - a.progressPercent;
        return (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "");
      }
      if (sortMode === "progress") {
        if (b.progressPercent !== a.progressPercent) return b.progressPercent - a.progressPercent;
        return (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "");
      }
      return (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "");
    });
    return sorted;
  }, [items, ownerFilter, searchQuery, sortMode, stageFilter, titleOf]);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const openSingleCleanup = (item: WorktreeStatus) => {
    setSingleTarget(item);
    setSingleDeleteBranch(item.canCleanSafely || isItemMerged(item));
    setSingleForceDirty(false);
  };

  const handleConfirmSingleCleanup = async () => {
    if (!singleTarget) return;
    setCleaningSingle(true);
    try {
      if (singleTarget.canCleanSafely) {
        // Merged / stale: the one safe entry point re-checks the real HEAD and files and never forces.
        await AppService.cleanupWorktreeSafely(repo.path, singleTarget.worktreePath, singleTarget.branch, !singleTarget.isManaged);
      } else {
        // Deleting an unmerged draft the person chose to throw away: refused if it got new
        // commits since this scan; uncommitted files are only discarded with the checkbox.
        await AppService.cleanupWorktree(
          repo.path,
          singleTarget.worktreePath,
          singleTarget.branch,
          singleTarget.headSha ?? "",
          !singleTarget.isManaged,
          singleDeleteBranch,
          singleTarget.isDirty && singleForceDirty
        );
      }
      const label = titleOf(singleTarget) || singleTarget.branch;
      setSingleTarget(null);
      await onCleanupDone(`已清理「${label}」并同步最新状态`);
    } catch (err) {
      onNotify({ level: "error", message: errorMessage("清理失败", err) });
    } finally {
      setCleaningSingle(false);
    }
  };

  const openBatchCleanup = () => {
    const initial = new Set<string>();
    for (const it of cleanableItems) {
      if (it.isManaged || it.isPrunable) initial.add(it.worktreePath);
    }
    setBatchSelectedPaths(initial);
    setBatchOpen(true);
  };

  const toggleBatchPath = (wtPath: string) => {
    setBatchSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(wtPath)) next.delete(wtPath);
      else next.add(wtPath);
      return next;
    });
  };

  const handleConfirmBatchCleanup = async () => {
    const selected = cleanableItems.filter((it) => batchSelectedPaths.has(it.worktreePath));
    if (selected.length === 0) return;
    setCleaningBatch(true);
    try {
      const payload: CleanupItem[] = selected.map((it) => ({
        worktreePath: it.worktreePath,
        branch: it.branch,
        allowExternal: !it.isManaged,
        deleteBranch: true,
        force: false,
      }));
      const res = await AppService.cleanupWorktreesBatch(repo.path, payload);
      setBatchOpen(false);
      if (res.failedCount > 0) {
        await onCleanupDone(`已清理 ${res.cleanedCount} 份草稿，${res.failedCount} 份跳过或失败`);
      } else {
        await onCleanupDone(`已批量清理 ${res.cleanedCount} 份草稿，正式版已同步到最新`);
      }
    } catch (err) {
      onNotify({ level: "error", message: errorMessage("批量清理失败", err) });
    } finally {
      setCleaningBatch(false);
    }
  };

  interface RowPrimary {
    label: string;
    tone?: "success" | "danger";
    disabled?: boolean;
    title?: string;
    onSelect: () => void;
  }

  /** One fixed text action per row (继续编辑 / 合并 / 清理 / 查看 / 移除); the rest goes into 「⋯」. */
  const rowActions = (
    item: WorktreeStatus,
    running: boolean,
    expanded: boolean
  ): { primary: RowPrimary | null; more: ActionMenuItem[] } => {
    const phase = overviewPhase(item, mergeStatuses[item.id]);
    const isUser = item.owner === "user";
    const canSubmit = isUser && !item.isPrunable && (item.stage === "edited" || item.stage === "pr_open");
    const cleanTitle = running
      ? "AI 正在运行，无法清理"
      : item.isLocked
      ? "草稿目录已锁定"
      : item.canCleanSafely
      ? item.cleanReason
      : item.cleanBlockReason || "放弃并删除这份草稿";
    const clean: RowPrimary = {
      label: item.isPrunable ? "移除" : item.canCleanSafely ? "清理" : "删除",
      tone: item.canCleanSafely || item.isPrunable ? "success" : "danger",
      disabled: running || item.isLocked,
      title: cleanTitle,
      onSelect: () => openSingleCleanup(item),
    };
    const open: RowPrimary = {
      label: isUser ? "继续编辑" : "查看",
      onSelect: () => onOpenWorktree(item),
    };
    const submit: RowPrimary = {
      label: "合并",
      title: item.stage === "pr_open" ? "查看合并进度" : "合并到正式版",
      onSelect: () => onOpenSubmit(item),
    };

    let primary: RowPrimary | null;
    // A merged draft with new, uncommitted edits is still being worked on: don't lead with 删除.
    if (item.isPrunable || (phase === "merged" && (item.canCleanSafely || !item.isDirty))) primary = clean;
    else if (canSubmit && (phase === "waiting" || phase === "needs_you")) primary = submit;
    else primary = open;

    const more: ActionMenuItem[] = [];
    if (primary !== open && !item.isPrunable) {
      more.push({ key: "open", label: open.label, icon: isUser ? <Edit3 size={13} /> : <FileText size={13} />, onSelect: open.onSelect });
    }
    if (!item.isPrunable && item.changedFiles.length > 0) {
      more.push({
        key: "diff",
        label: `查看改动（${item.changedFiles.length} 个文件）`,
        icon: <FileDiff size={13} />,
        onSelect: () => onOpenDiff(item),
      });
    }
    if (canSubmit && primary !== submit && phase !== "merged") {
      more.push({ key: "submit", label: submit.title ?? "合并", icon: <GitMerge size={13} />, onSelect: submit.onSelect });
    }
    if (item.pr) {
      const pr = item.pr;
      more.push({
        key: "pr",
        label: `在 GitHub 打开 #${pr.number}`,
        icon: <ExternalLink size={13} />,
        onSelect: () => void AppService.openExternalURL(pr.url),
      });
    }
    more.push({
      key: "details",
      label: expanded ? "收起详情" : "显示详情",
      icon: <ChevronDown size={13} />,
      onSelect: () => toggleExpand(item.id),
    });
    if (!item.isPrunable) {
      more.push({
        key: "finder",
        label: "在 Finder 中显示",
        icon: <FolderOpen size={13} />,
        onSelect: () => void AppService.revealInFinder(item.worktreePath),
      });
    }
    more.push({
      key: "copy",
      label: "复制目录路径",
      icon: <Copy size={13} />,
      onSelect: () => {
        void AppService.copyText(item.worktreePath);
        onNotify("已复制草稿目录路径");
      },
    });
    if (primary !== clean) {
      more.push({
        key: "clean",
        label: item.canCleanSafely ? "清理草稿…" : "删除草稿…",
        icon: <Trash2 size={13} />,
        danger: !item.canCleanSafely,
        disabled: clean.disabled,
        title: cleanTitle,
        separatorBefore: true,
        onSelect: clean.onSelect,
      });
    }
    return { primary, more };
  };

  if (!repo.isGitRepo) {
    return (
      <div className="wt-page scroller">
        <div className="wt-page-inner">
          <div className="wt-empty-card">
            <div className="wt-empty-icon">
              <GitBranch size={22} aria-hidden="true" />
            </div>
            <h2>当前文件夹尚未启用 Git 版本管理</h2>
            <p>
              初始化 Git 后，你和 Agent 建的所有草稿，其编辑、PR、合并与清理进度都会在此表格中实时追踪。
            </p>
            <button type="button" className="btn btn-primary" onClick={onInitGit}>
              <GitBranch size={14} aria-hidden="true" />
              初始化 Git
            </button>
          </div>
        </div>
      </div>
    );
  }

  const managedCleanable = cleanableItems.filter((it) => it.isManaged || it.isPrunable);
  const externalCleanable = cleanableItems.filter((it) => !it.isManaged && !it.isPrunable);

  const stageTabs: Array<{ key: StageFilter; label: string; count: number; accent?: "success" }> = [
    { key: "all", label: "全部", count: counts.all },
    { key: "in_progress", label: "草稿中", count: counts.inProgress },
    ...(hasRemote ? [{ key: "pr_open" as const, label: "等待合并", count: counts.prOpen }] : []),
    { key: "merged", label: "已合并", count: counts.merged },
    { key: "cleanable", label: "可清理", count: counts.cleanable, accent: "success" as const },
  ];

  return (
    <div className="wt-page scroller">
      <div className="wt-page-inner">
        {/* Compact Filter + Search + Batch Action Bar */}
        <div className="wt-topbar-strip">
          <div className="wt-stage-pills" role="group" aria-label="按阶段筛选草稿">
            {stageTabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`wt-stage-pill ${stageFilter === tab.key ? "active" : ""} ${
                  tab.accent === "success" && tab.count > 0 ? "is-cleanable" : ""
                }`}
                onClick={() => setStageFilter(tab.key)}
                aria-pressed={stageFilter === tab.key}
              >
                <span>{tab.label}</span>
                <span className="wt-pill-count">{tab.count}</span>
              </button>
            ))}
          </div>

          <div className="wt-controls-row">
            <label className="wt-sort-select">
              <span className="sr-only">按来源筛选</span>
              <select
                value={ownerFilter}
                onChange={(e) => setOwnerFilter(e.target.value as OwnerFilter)}
                aria-label="按来源筛选"
              >
                <option value="all">所有人的草稿</option>
                <option value="user">我建的</option>
                <option value="external">Agent 建的</option>
              </select>
            </label>

            <label className="wt-search-box">
              <Search size={13} aria-hidden="true" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="筛选草稿名或文件…"
                aria-label="筛选草稿"
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="wt-search-clear"
                  onClick={() => setSearchQuery("")}
                  aria-label="清空筛选词"
                >
                  <X size={12} />
                </button>
              ) : null}
            </label>

            <label className="wt-sort-select">
              <span className="sr-only">排序方式</span>
              <select
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                aria-label="排序方式"
              >
                <option value="cleanable">可清理优先</option>
                <option value="recent">最近活跃</option>
                <option value="progress">按进度</option>
              </select>
            </label>

            {cleanableItems.length > 0 ? (
              <button
                type="button"
                className="btn btn-sm btn-success-soft wt-batch-btn"
                onClick={openBatchCleanup}
                title={`批量安全清理 ${cleanableItems.length} 份已完成或失效的草稿`}
              >
                <Sparkles size={13} aria-hidden="true" />
                批量清理 ({cleanableItems.length})
              </button>
            ) : null}
          </div>
        </div>

        {/* Remote / GH CLI status notice */}
        {report?.remoteError ? (
          <div className="wt-notice warn" role="status">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{report.remoteError}</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void onRefresh(true)}
              disabled={refreshingRemote}
            >
              重试
            </button>
          </div>
        ) : hasRemote && report && !report.ghAvailable ? (
          <div className="wt-notice" role="status">
            <GitPullRequest size={13} aria-hidden="true" />
            <span>
              未检测到 GitHub CLI (<code>gh</code>)，当前仅显示本地 Git 进度；登录 <code>gh</code> 后自动同步 PR 状态。
            </span>
          </div>
        ) : null}

        {/* Main Compact Table */}
        {loading && items.length === 0 ? (
          <div className="wt-loading-state" aria-busy="true">
            <RefreshCw size={16} className="icon-spin" aria-hidden="true" />
            <span>正在扫描草稿状态…</span>
          </div>
        ) : items.length === 0 ? (
          <div className="wt-empty-card">
            <div className="wt-empty-icon">
              <GitBranch size={22} aria-hidden="true" />
            </div>
            <h2>当前没有进行中的草稿</h2>
            <p>
              点击「新建草稿」，或让 <code>agy</code> / <code>Claude</code> / <code>Codex</code> 在独立草稿里工作后，进度会实时汇总在此表格中。
            </p>
            <button type="button" className="btn btn-primary" onClick={onCreateTask}>
              <Plus size={14} aria-hidden="true" />
              新建草稿
            </button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="wt-empty-card compact">
            <p>当前筛选条件下没有匹配的草稿。</p>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setStageFilter("all");
                setOwnerFilter("all");
                setSearchQuery("");
              }}
            >
              重置筛选
            </button>
          </div>
        ) : (
          <div className={`wt-table-wrap ${hasRemote ? "has-remote" : "local-only"}`}>
            <div className="wt-table" role="table" aria-label="草稿状态列表">
              <div className="wt-thead" role="rowgroup">
                <div className="wt-tr wt-head-row" role="row">
                  <div className="wt-th col-name" role="columnheader">草稿</div>
                  <div className="wt-th col-progress" role="columnheader">进度</div>
                  {hasRemote ? <div className="wt-th col-pr" role="columnheader">PR</div> : null}
                  <div className="wt-th col-time" role="columnheader">更新</div>
                  <div className="wt-th col-actions" role="columnheader">操作</div>
                </div>
              </div>
              <div className="wt-tbody" role="rowgroup">
                {filteredItems.map((item) => {
                  const running = isRunningAgent(item);
                  const linkedSession =
                    sessionByWorktree.get(item.worktreePath) ?? sessionByWorktree.get(item.id) ?? null;
                  const tone = resolveTone(item, mergeStatuses[item.id]);
                  const expanded = Boolean(expandedIds[item.id]);
                  const relTime = formatRelativeTime(item.lastActivityAt || item.createdAt);
                  const phase = overviewPhase(item, mergeStatuses[item.id]);
                  const dotClass =
                    phase === "stale"
                      ? "merged"
                      : item.owner === "external" && phase === "editing"
                      ? "external"
                      : phaseDotClass(phase);
                  const warningText = item.warnings?.join("；") ?? "";
                  const prState = item.pr?.state?.toUpperCase() ?? "";
                  const prConflict = item.pr?.mergeable?.toUpperCase() === "CONFLICTING";

                  return (
                    <div
                      key={item.id + "::" + item.worktreePath}
                      className={`wt-row-group ${expanded ? "is-expanded" : ""}`}
                    >
                      <div className={`wt-tr wt-row tone-${tone}`} role="row">
                        {/* Col 1: Name + Owner + Branch + Compact Diff/Ahead */}
                        <div className="wt-td col-name" role="cell">
                          <div className="wt-cell-primary">
                            <span className={`status-dot ${dotClass} ${running ? "is-pulsing" : ""}`} />
                            {!item.isPrunable ? (
                              <button
                                type="button"
                                className="wt-row-title-btn"
                                onClick={() => onOpenWorktree(item)}
                                title={`点击进入：${titleOf(item)}`}
                              >
                                {titleOf(item)}
                              </button>
                            ) : (
                              <span className="wt-row-title-text" title={titleOf(item)}>
                                {titleOf(item)}
                              </span>
                            )}

                            <span className={`wt-owner-badge ${item.owner === "user" ? "user" : "external"}`}>
                              {item.owner === "user" ? "我建的" : "Agent 建的"}
                            </span>

                            {linkedSession ? (
                              <span className={`agent-mini-tag agent-${linkedSession.agent}`}>
                                {agentDisplayName(linkedSession.agent)}
                              </span>
                            ) : null}

                            {item.isLocked ? (
                              <span className="wt-inline-flag warn" title="草稿目录已锁定">
                                <Lock size={11} aria-hidden="true" />
                              </span>
                            ) : null}

                            {warningText ? (
                              <span className="wt-inline-flag warn" title={warningText}>
                                <AlertTriangle size={12} aria-hidden="true" />
                              </span>
                            ) : null}
                          </div>

                          <div className="wt-cell-sub">
                            <span className="wt-sub-branch" title={`分支 ${item.branch || "（无）"} · ${item.worktreePath}`}>
                              <GitBranch size={10} aria-hidden="true" />
                              <span>{item.branch || (item.isDetached ? "未关联分支" : "—")}</span>
                            </span>

                            {(item.commitsAhead > 0 || item.commitsBehind > 0) && !item.isPrunable ? (
                              <span
                                className="wt-sub-ab"
                                title={`领先 ${item.baseBranch} ${item.commitsAhead} 次提交，落后 ${item.commitsBehind} 次提交`}
                              >
                                {item.commitsAhead > 0 ? (
                                  <span className="ab-up">
                                    <ArrowUp size={9} aria-hidden="true" />
                                    {item.commitsAhead}
                                  </span>
                                ) : null}
                                {item.commitsBehind > 0 ? (
                                  <span className="ab-down">
                                    <ArrowDown size={9} aria-hidden="true" />
                                    {item.commitsBehind}
                                  </span>
                                ) : null}
                              </span>
                            ) : null}

                            {!item.isPrunable && item.changedFiles.length > 0 ? (
                              <span className="wt-sub-files">
                                {item.changedFiles.length} 文件
                              </span>
                            ) : null}

                            <span className="wt-sub-time-mobile">{relTime}</span>
                          </div>
                        </div>

                        {/* Col 2: Single Progress Bar */}
                        <div className="wt-td col-progress" role="cell">
                          <WorktreeProgressBar
                            steps={phaseSteps(phase, { cleanable: item.canCleanSafely })}
                            stageLabel={overviewPhaseLabel(item, mergeStatuses[item.id])}
                            stageDetail={stageDetail(item, mergeStatuses[item.id])}
                            statusSummary={item.statusSummary}
                            tone={tone}
                            isAgentRunning={running}
                          />
                        </div>

                        {/* Col 3: PR Chip */}
                        {hasRemote ? (
                          <div className="wt-td col-pr" role="cell">
                            {item.pr ? (
                              <button
                                type="button"
                                className={`wt-pr-link state-${prState.toLowerCase()} ${prConflict ? "is-conflict" : ""}`}
                                onClick={() => item.pr && void AppService.openExternalURL(item.pr.url)}
                                title={`打开 PR #${item.pr.number} · ${item.pr.title} (${prStateLabel(item.pr.state)})`}
                              >
                                <span>#{item.pr.number}</span>
                                <ExternalLink size={10} aria-hidden="true" />
                              </button>
                            ) : (
                              <span className="wt-muted-dash">—</span>
                            )}
                          </div>
                        ) : null}

                        {/* Col 4: Relative Time */}
                        <div className="wt-td col-time" role="cell" title={item.lastActivityAt || item.createdAt || ""}>
                          {relTime}
                        </div>

                        {/* Col 5: one text action for the row, everything else in 「⋯」 */}
                        <div className="wt-td col-actions" role="cell">
                          {(() => {
                            const { primary, more } = rowActions(item, running, expanded);
                            return (
                              <div className="wt-row-actions">
                                {primary ? (
                                  <button
                                    type="button"
                                    className={`btn btn-sm wt-row-primary ${primary.tone ? `is-${primary.tone}` : ""}`}
                                    disabled={primary.disabled}
                                    title={primary.title}
                                    onClick={primary.onSelect}
                                  >
                                    {primary.label}
                                  </button>
                                ) : null}
                                <ActionMenu
                                  label={`「${titleOf(item)}」的更多操作`}
                                  triggerTitle="更多操作"
                                  triggerClassName="wt-icon-btn"
                                  trigger={<MoreHorizontal size={15} aria-hidden="true" />}
                                  items={more}
                                />
                              </div>
                            );
                          })()}
                        </div>
                      </div>

                      {/* Inline Expandable Details Drawer (full-width block, zero colSpan mismatch) */}
                      {expanded ? (
                        <div className="wt-detail-drawer">
                          <div className="wt-detail-panel">
                            <div className="wt-detail-top-summary">
                              <span>{item.statusSummary}</span>
                              {item.warnings && item.warnings.length > 0 ? (
                                <div className="wt-warnings">
                                  {item.warnings.map((w, i) => (
                                    <span key={i} className="wt-warning-pill">
                                      <AlertTriangle size={11} aria-hidden="true" />
                                      {w}
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                            </div>

                            {item.pr ? (
                              <div className="wt-detail-row">
                                <span className="wt-detail-key">关联 PR</span>
                                <div className="wt-detail-val">
                                  <strong>#{item.pr.number}</strong>
                                  <span>{item.pr.title}</span>
                                  <span className={`wt-pr-pill state-${prState.toLowerCase()}`}>
                                    {item.pr.isDraft ? "草稿" : prStateLabel(item.pr.state)}
                                  </span>
                                  {reviewDecisionLabel(item.pr.reviewDecision) ? (
                                    <span className="wt-pr-pill">
                                      {reviewDecisionLabel(item.pr.reviewDecision)}
                                    </span>
                                  ) : null}
                                  {prConflict ? <span className="wt-pr-pill warn">存在冲突</span> : null}
                                </div>
                              </div>
                            ) : null}

                            {linkedSession ? (
                              <div className="wt-detail-row">
                                <span className="wt-detail-key">最近对话</span>
                                <div className="wt-detail-val">
                                  <button
                                    type="button"
                                    className="wt-session-link"
                                    onClick={() => onSelectSession(linkedSession)}
                                  >
                                    <MessageSquare size={12} aria-hidden="true" />
                                    <span className="wt-session-link-title">{linkedSession.title}</span>
                                    <span className="wt-session-link-hint">继续对话 →</span>
                                  </button>
                                </div>
                              </div>
                            ) : null}

                            {item.changedFiles.length > 0 ? (
                              <div className="wt-detail-row">
                                <span className="wt-detail-key">改动文件</span>
                                <div className="wt-detail-files">
                                  {item.changedFiles.map((f) => (
                                    <button
                                      key={f.path}
                                      type="button"
                                      className="wt-file-chip"
                                      onClick={() => onOpenWorktree(item, f.path)}
                                      title={`点击进入这份草稿打开 ${f.path}`}
                                    >
                                      <span className={`wt-file-status is-${f.status}`}>
                                        {f.status === "added"
                                          ? "A"
                                          : f.status === "deleted"
                                          ? "D"
                                          : f.status === "renamed"
                                          ? "R"
                                          : "M"}
                                      </span>
                                      <span className="wt-file-path">{f.path}</span>
                                      <span className="wt-file-commit-tag">
                                        {f.committed ? "已提交" : "未提交"}
                                      </span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            ) : null}

                            {item.lastCommitSha ? (
                              <div className="wt-detail-row">
                                <span className="wt-detail-key">最近提交</span>
                                <div className="wt-detail-val">
                                  <code className="wt-sha">{item.lastCommitSha}</code>
                                  <span className="wt-commit-msg">{item.lastCommitMessage}</span>
                                </div>
                              </div>
                            ) : null}

                            <div className="wt-detail-row">
                              <span className="wt-detail-key">目录路径</span>
                              <div className="wt-detail-val wt-detail-path-row">
                                <code className="wt-path-code">{item.worktreePath}</code>
                                {!item.isPrunable ? (
                                  <button
                                    type="button"
                                    className="wt-icon-btn"
                                    onClick={() => void AppService.revealInFinder(item.worktreePath)}
                                    title="在 Finder 中显示"
                                    aria-label="在 Finder 中显示"
                                  >
                                    <FolderOpen size={12} aria-hidden="true" />
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="wt-icon-btn"
                                  onClick={() => {
                                    void AppService.copyText(item.worktreePath);
                                    onNotify("已复制草稿目录路径");
                                  }}
                                  title="复制路径"
                                  aria-label="复制路径"
                                >
                                  <Copy size={12} aria-hidden="true" />
                                </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Single Worktree Cleanup Dialog */}
      <NativeDialog
        open={Boolean(singleTarget)}
        onClose={() => !cleaningSingle && setSingleTarget(null)}
        lightDismiss={!cleaningSingle}
        title={
          <>
            <Trash2
              size={16}
              style={{
                color: singleTarget?.canCleanSafely ? "var(--success)" : "var(--danger)",
              }}
            />
            {singleTarget?.isPrunable
              ? "移除已失效的草稿记录？"
              : singleTarget?.canCleanSafely
              ? "安全清理已完成的草稿？"
              : "确认删除未合并的草稿？"}
          </>
        }
        subtitle={singleTarget ? titleOf(singleTarget) : undefined}
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={cleaningSingle}
              onClick={() => setSingleTarget(null)}
            >
              取消
            </button>
            <button
              type="button"
              className={`btn ${singleTarget?.canCleanSafely ? "btn-primary" : "btn-danger"}`}
              disabled={
                cleaningSingle || (Boolean(singleTarget?.isDirty) && !singleForceDirty)
              }
              onClick={() => void handleConfirmSingleCleanup()}
              data-autofocus=""
            >
              {cleaningSingle
                ? "正在清理…"
                : singleTarget?.isPrunable
                ? "确认移除"
                : singleTarget?.canCleanSafely
                ? "确认安全清理"
                : "确认删除"}
            </button>
          </>
        }
      >
        {singleTarget ? (
          <div className="wt-dialog-body">
            {!singleTarget.isManaged && !singleTarget.isPrunable ? (
              <div className="notice-banner warn">
                <strong>Agent 草稿提醒</strong>：这份草稿由 Agent 或命令行创建，确认不再需要后再清理。
                <div className="wt-dialog-path">{singleTarget.worktreePath}</div>
              </div>
            ) : null}

            {singleTarget.canCleanSafely ? (
              <p className="wt-dialog-desc">
                {singleTarget.cleanReason}。清理后不会影响已合入 <code>{singleTarget.baseBranch}</code> 的正式版内容。
              </p>
            ) : (
              <div className="notice-banner warn">
                {singleTarget.cleanBlockReason || "这份草稿尚未合并回主干，删除后无法从 Iris 恢复。"}
              </div>
            )}

            {singleTarget.branch && !singleTarget.canCleanSafely ? (
              <label className="wt-checkbox-row">
                <input
                  type="checkbox"
                  checked={singleDeleteBranch}
                  onChange={(e) => setSingleDeleteBranch(e.target.checked)}
                />
                <span title={`Git 分支 ${singleTarget.branch}`}>同时删除这份草稿的版本记录</span>
              </label>
            ) : null}

            {singleTarget.isDirty ? (
              <label className="wt-checkbox-row danger">
                <input
                  type="checkbox"
                  checked={singleForceDirty}
                  onChange={(e) => setSingleForceDirty(e.target.checked)}
                />
                <span>
                  强制丢弃工作区中尚未提交的 <strong>{singleTarget.uncommittedCount}</strong> 个文件改动
                </span>
              </label>
            ) : null}
          </div>
        ) : null}
      </NativeDialog>

      {/* Batch Cleanup Dialog */}
      <NativeDialog
        open={batchOpen}
        onClose={() => !cleaningBatch && setBatchOpen(false)}
        lightDismiss={!cleaningBatch}
        title={
          <>
            <Sparkles size={16} style={{ color: "var(--success)" }} />
            批量清理可安全释放的草稿
          </>
        }
        subtitle={`共 ${cleanableItems.length} 项满足安全清理条件`}
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={cleaningBatch}
              onClick={() => setBatchOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={cleaningBatch || batchSelectedPaths.size === 0}
              onClick={() => void handleConfirmBatchCleanup()}
              data-autofocus=""
            >
              {cleaningBatch
                ? "正在批量清理…"
                : `清理已选 (${batchSelectedPaths.size})`}
            </button>
          </>
        }
      >
        <div className="wt-dialog-body">
          {managedCleanable.length > 0 ? (
            <div className="wt-batch-group">
              <div className="wt-batch-group-title">我建的草稿与失效记录（默认勾选）</div>
              {managedCleanable.map((it) => (
                <label key={it.worktreePath} className="wt-batch-item">
                  <input
                    type="checkbox"
                    checked={batchSelectedPaths.has(it.worktreePath)}
                    onChange={() => toggleBatchPath(it.worktreePath)}
                  />
                  <div className="wt-batch-item-info">
                    <strong>{titleOf(it)}</strong>
                    <span title={it.branch ? `分支 ${it.branch}` : undefined}>{it.cleanReason}</span>
                  </div>
                </label>
              ))}
            </div>
          ) : null}

          {externalCleanable.length > 0 ? (
            <div className="wt-batch-group">
              <div className="wt-batch-group-title">
                已合并的 Agent 草稿（安全保护：默认不勾选，请按需勾选）
              </div>
              {externalCleanable.map((it) => (
                <label key={it.worktreePath} className="wt-batch-item external">
                  <input
                    type="checkbox"
                    checked={batchSelectedPaths.has(it.worktreePath)}
                    onChange={() => toggleBatchPath(it.worktreePath)}
                  />
                  <div className="wt-batch-item-info">
                    <strong>{titleOf(it)}</strong>
                    <span>{it.cleanReason}</span>
                    <code>{it.worktreePath}</code>
                  </div>
                </label>
              ))}
            </div>
          ) : null}

          <p className="u-hint wt-batch-note">
            每一份都会在清理前重新确认：改动已在正式版里、没有未提交的文件；版本记录（Git 分支）只有停在已合并的那次提交时才一起删除。
          </p>
        </div>
      </NativeDialog>
    </div>
  );
});
