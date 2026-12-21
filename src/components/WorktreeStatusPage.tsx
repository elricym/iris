import { tr, useLocale, formatShortDate } from "../i18n";
import React, { useCallback, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  FileDiff,
  FileText,
  FolderOpen,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Lock,
  MessageSquare,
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
import type { Notify } from "../lib/notify";

type StageFilter = "all" | "in_progress" | "pr_open" | "merged" | "cleanable";
type OwnerFilter = "all" | "user" | "external";
type SortMode = "cleanable" | "recent" | "progress";

interface WorktreeStatusPageProps {
  repo: RepoInfo;
  currentPath?: string;
  report: WorktreeStatusReport | null;
  loading: boolean;
  refreshingRemote: boolean;
  busyDrafts: ReadonlySet<string>;
  agentSessions: AgentSession[];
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
  if (diffSec < 60) return tr("刚刚");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return tr("{0} 分钟前", diffMin);
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return tr("{0} 小时前", diffHour);
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return tr("{0} 天前", diffDay);
  return formatShortDate(ts);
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
      return tr("已批准");
    case "CHANGES_REQUESTED":
      return tr("需修改");
    case "REVIEW_REQUIRED":
      return tr("待审核");
    default:
      return "";
  }
}

function compactStageLabel(item: WorktreeStatus): string {
  if (item.isPrunable) return item.isLocked ? tr("已失效 · 已锁定") : tr("已失效，可移除");
  if (item.canCleanSafely) {
    if (item.pr?.state?.toUpperCase() === "CLOSED") return tr("GitHub 上已关闭 · 可清理");
    return tr("已合并 · 可清理");
  }
  switch (item.stage) {
    case "merged":
      return item.isDirty ? tr("已合并 · {0} 未提交", item.uncommittedCount) : tr("已合并 · 已锁定");
    case "pr_open":
      if (item.pr?.mergeable?.toUpperCase() === "CONFLICTING") return tr("有冲突，需要你处理");
      if (item.pr?.reviewDecision?.toUpperCase() === "APPROVED") return tr("GitHub 已批准");
      if (item.pr?.reviewDecision?.toUpperCase() === "CHANGES_REQUESTED") return tr("GitHub 要求修改");
      if (item.pr?.isDraft) return tr("GitHub 草稿");
      return tr("等待 GitHub 审核");
    case "edited":
      if (item.isDirty) return tr("已编辑 · {0} 未提交", item.uncommittedCount);
      if (item.hasRemoteBranch && item.unpushedCommits === 0) return tr("已上传 · 还没合并");
      if (item.commitsAhead > 0) return tr("已提交 · ↑{0}", item.commitsAhead);
      return tr("已编辑");
    default:
      return tr("已创建 · 无改动");
  }
}

function resolveTone(item: WorktreeStatus): ProgressTone {
  if (item.canCleanSafely) return "success";
  const hasConflictOrBlocked =
    item.stage === "merged" ||
    item.pr?.mergeable?.toUpperCase() === "CONFLICTING" ||
    item.pr?.reviewDecision?.toUpperCase() === "CHANGES_REQUESTED" ||
    item.isLocked;
  if (hasConflictOrBlocked) return "warning";
  if (item.owner === "external") return "agent";
  return "accent";
}

function isItemMerged(item: WorktreeStatus): boolean {
  return item.isMergedLocally || item.pr?.state?.toUpperCase() === "MERGED";
}

export const WorktreeStatusPage = React.memo(function WorktreeStatusPage({
  repo,
  currentPath,
  report,
  loading,
  refreshingRemote,
  busyDrafts,
  agentSessions,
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
  useLocale();
  const [stageFilter, setStageFilter] = useState<StageFilter>("all");
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortMode, setSortMode] = useState<SortMode>("recent");
  const [selectedPath, setSelectedPath] = useState(currentPath ?? "");

  // Single cleanup confirmation dialog state
  const [singleTarget, setSingleTarget] = useState<WorktreeStatus | null>(null);
  const [singleDeleteBranch, setSingleDeleteBranch] = useState(true);
  const [singleForceDirty, setSingleForceDirty] = useState(false);
  const [cleaningSingle, setCleaningSingle] = useState(false);

  // Batch cleanup dialog state
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchSelectedPaths, setBatchSelectedPaths] = useState<Set<string>>(new Set());
  const [batchDeleteBranch, setBatchDeleteBranch] = useState(true);
  const [cleaningBatch, setCleaningBatch] = useState(false);

  const items = useMemo(() => report?.items ?? [], [report?.items]);
  const hasRemote = report?.hasRemote ?? repo.hasRemote;

  const sessionByWorktree = useMemo(() => {
    const map = new Map<string, AgentSession>();
    for (const s of agentSessions) {
      if (s.worktreePath && !map.has(s.worktreePath)) map.set(s.worktreePath, s);
      if (s.taskId && !map.has(s.taskId)) map.set(s.taskId, s);
    }
    return map;
  }, [agentSessions]);

  const isRunningAgent = useCallback(
    (item: WorktreeStatus) => busyDrafts.has(item.id) || busyDrafts.has(item.worktreePath),
    [busyDrafts]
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

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = items.filter((it) => {
      if (ownerFilter !== "all" && it.owner !== ownerFilter) return false;
      if (stageFilter === "in_progress" && it.stage !== "created" && it.stage !== "edited") return false;
      if (stageFilter === "pr_open" && it.stage !== "pr_open") return false;
      if (stageFilter === "merged" && !isItemMerged(it)) return false;
      if (stageFilter === "cleanable" && (!it.canCleanSafely || isRunningAgent(it))) return false;

      if (q) {
        const matchTitle = it.title.toLowerCase().includes(q);
        const matchBranch = it.branch.toLowerCase().includes(q);
        const matchPath = it.worktreePath.toLowerCase().includes(q);
        const matchPR = it.pr ? `#${it.pr.number} ${it.pr.title}`.toLowerCase().includes(q) : false;
        const matchFile = it.changedFiles.some((f) => f.path.toLowerCase().includes(q));
        if (!matchTitle && !matchBranch && !matchPath && !matchPR && !matchFile) return false;
      }
      return true;
    });

    return list.sort((a, b) => {
      if (sortMode === "cleanable" && a.canCleanSafely !== b.canCleanSafely) {
        return a.canCleanSafely ? -1 : 1;
      }
      if (sortMode !== "recent" && b.progressPercent !== a.progressPercent) {
        return b.progressPercent - a.progressPercent;
      }
      return (Date.parse(b.lastActivityAt || b.createdAt || "") || 0) - (Date.parse(a.lastActivityAt || a.createdAt || "") || 0);
    });
  }, [items, ownerFilter, searchQuery, sortMode, stageFilter, isRunningAgent]);

  const cleanableItems = filteredItems.filter((it) => it.canCleanSafely && !isRunningAgent(it));
  const selectedCount = cleanableItems.filter((it) => batchSelectedPaths.has(it.worktreePath)).length;
  const selected = filteredItems.find((item) => item.worktreePath === selectedPath);
  const item = selected ?? filteredItems[0];
  const linkedSession = item && (sessionByWorktree.get(item.worktreePath) ?? sessionByWorktree.get(item.id));
  const prState = item?.pr?.state?.toUpperCase() ?? "";
  const prConflict = item?.pr?.mergeable?.toUpperCase() === "CONFLICTING";

  const openSingleCleanup = (item: WorktreeStatus) => {
    setSingleTarget(item);
    setSingleDeleteBranch(item.canCleanSafely || isItemMerged(item));
    setSingleForceDirty(false);
  };

  const handleConfirmSingleCleanup = async () => {
    if (!singleTarget || isRunningAgent(singleTarget)) return;
    setCleaningSingle(true);
    try {
      await AppService.cleanupWorktree(
        repo.path,
        singleTarget.worktreePath,
        singleTarget.branch,
        !singleTarget.isManaged,
        singleDeleteBranch,
        singleTarget.isDirty && singleForceDirty
      );
      const label = singleTarget.title || singleTarget.branch;
      setSingleTarget(null);
      await onCleanupDone(tr("已清理「{0}」并同步最新状态", label));
    } catch (err) {
      onNotify(tr("清理失败：{0}", err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setCleaningSingle(false);
    }
  };

  const openBatchCleanup = () => {
    const initial = new Set<string>();
    for (const it of cleanableItems) {
      if (it.isManaged) initial.add(it.worktreePath);
    }
    setBatchSelectedPaths(initial);
    setBatchDeleteBranch(true);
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
        deleteBranch: batchDeleteBranch,
        force: false,
      }));
      const res = await AppService.cleanupWorktreesBatch(repo.path, payload);
      setBatchOpen(false);
      if (res.failedCount > 0) {
        await onCleanupDone(tr("已清理 {0} 份草稿，{1} 份跳过或失败", res.cleanedCount, res.failedCount));
      } else {
        await onCleanupDone(tr("已批量清理 {0} 份草稿，正式版已同步到最新", res.cleanedCount));
      }
    } catch (err) {
      onNotify(tr("批量清理失败：{0}", err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setCleaningBatch(false);
    }
  };

  if (!repo.isGitRepo) {
    return (
      <div className="wt-page scroller">
        <div className="wt-page-inner">
          <div className="wt-empty-card">
            <div className="wt-empty-icon">
              <GitBranch size={22} aria-hidden="true" />
            </div>
            <h2>{tr("当前文件夹尚未启用 Git 版本管理")}</h2>
            <p>
              {tr("初始化 Git 后，你和 Agent 建的所有草稿，其编辑、PR、合并与清理进度都会显示在这里。")}
            </p>
            <button type="button" className="btn btn-primary" onClick={onInitGit}>
              <GitBranch size={14} aria-hidden="true" />
              {tr("初始化 Git")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const managedCleanable = cleanableItems.filter((it) => it.isManaged);
  const externalCleanable = cleanableItems.filter((it) => !it.isManaged);

  const stageTabs: Array<{ key: StageFilter; label: string; count: number }> = [
    { key: "all", label: tr("全部"), count: counts.all },
    { key: "in_progress", label: tr("编辑中"), count: counts.inProgress },
    ...(hasRemote ? [{ key: "pr_open" as const, label: tr("审核中"), count: counts.prOpen }] : []),
    { key: "merged", label: tr("已合并"), count: counts.merged },
    { key: "cleanable", label: tr("可清理"), count: counts.cleanable },
  ];

  return (
    <div className={`wt-workspace ${selected ? "has-selection" : ""}`}>
      <div className="wt-page scroller">
        <div className="wt-topbar-strip">
          <div className="wt-stage-pills" role="group" aria-label={tr("按阶段筛选草稿")}>
            {stageTabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`wt-stage-pill ${stageFilter === tab.key ? "active" : ""}`}
                onClick={() => { setStageFilter(tab.key); setSelectedPath(""); }}
                aria-pressed={stageFilter === tab.key}
              >
                <span>{tab.label}</span>
                <span className="wt-pill-count">{tab.count}</span>
              </button>
            ))}
          </div>

          <div className="wt-controls-row">
            <label className="wt-search-box">
              <Search size={13} aria-hidden="true" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={tr("筛选标题、分支或文件…")}
                aria-label={tr("筛选草稿")}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="wt-search-clear"
                  onClick={() => setSearchQuery("")}
                  aria-label={tr("清空筛选词")}
                >
                  <X size={12} />
                </button>
              ) : null}
            </label>

            <label className="wt-sort-select">
              <select value={ownerFilter} aria-label={tr("草稿来源")}
                onChange={(e) => setOwnerFilter(e.target.value as OwnerFilter)}>
                <option value="all">{tr("全部来源")}</option>
                <option value="user">{tr("我创建的")}</option>
                <option value="external">{tr("Agent 创建")}</option>
              </select>
            </label>
            <label className="wt-sort-select">
              <span className="sr-only">{tr("排序方式")}</span>
              <select
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                aria-label={tr("排序方式")}
              >
                <option value="cleanable">{tr("可清理优先")}</option>
                <option value="recent">{tr("最近活跃")}</option>
                <option value="progress">{tr("按进度")}</option>
              </select>
            </label>

            {stageFilter === "cleanable" && cleanableItems.length > 0 ? (
              <button
                type="button"
                className="btn btn-sm wt-batch-btn"
                onClick={openBatchCleanup}
                title={tr("批量安全清理 {0} 份已完成或失效的草稿", cleanableItems.length)}
              >
                {tr("批量清理 (")}{cleanableItems.length})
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
              {tr("重试")}
            </button>
          </div>
        ) : hasRemote && report && !report.ghAvailable ? (
          <div className="wt-notice" role="status">
            <GitPullRequest size={13} aria-hidden="true" />
            <span>
              {tr("未检测到 GitHub CLI (")}<code>gh</code>{tr(")，当前仅显示本地 Git 进度；登录")} <code>gh</code> {tr("后自动同步 PR 状态。")}
            </span>
          </div>
        ) : null}


        {loading && items.length === 0 ? (
          <div className="wt-loading-state" aria-busy="true">
            <RefreshCw size={16} className="icon-spin" aria-hidden="true" />
            <span>{tr("正在扫描草稿状态…")}</span>
          </div>
        ) : items.length === 0 ? (
          <div className="wt-empty-card">
            <div className="wt-empty-icon">
              <GitBranch size={22} aria-hidden="true" />
            </div>
            <h2>{tr("还没有草稿")}</h2>
            <p>
              {tr("点击「新建草稿」，或让")} <code>agy</code> / <code>Claude</code> / <code>Codex</code> {tr("在独立草稿里工作后，可在这里查看改动和进度。")}
            </p>
            <button type="button" className="btn" onClick={onCreateTask}>
              <Plus size={14} aria-hidden="true" />
              {tr("新建草稿")}
            </button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="wt-empty-card compact">
            <p>{tr("当前筛选条件下没有匹配的草稿。")}</p>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setStageFilter("all");
                setOwnerFilter("all");
                setSearchQuery("");
              }}
            >
              {tr("重置筛选")}
            </button>
          </div>
        ) : (
          <div className="wt-list" role="group" aria-label={tr("草稿列表")}>
            {filteredItems.map((entry) => {
              const running = isRunningAgent(entry);
              const session = sessionByWorktree.get(entry.worktreePath) ?? sessionByWorktree.get(entry.id);
              const owner = entry.owner === "user" ? tr("我") : session ? agentDisplayName(session.agent) : "Agent";
              const tone = resolveTone(entry);
              return (
                <button
                  type="button"
                  key={entry.worktreePath}
                  className={`wt-entry tone-${tone} ${entry === item ? "is-current" : ""}`}
                  aria-pressed={entry === item}
                  onClick={() => setSelectedPath(entry.worktreePath)}
                  onDoubleClick={() => !entry.isPrunable && onOpenWorktree(entry)}
                >
                  <span className="wt-entry-icon">
                    {entry.isLocked ? <Lock size={16} /> : <GitBranch size={16} />}
                  </span>
                  <span className="wt-entry-body">
                    <strong title={entry.title}>{entry.title}</strong>
                    <span className="wt-entry-meta">
                      {owner} · {tr("{0} 个文件", entry.changedFiles.length)}
                      {entry.pr && ` · #${entry.pr.number}`}
                      <time> · {formatRelativeTime(entry.lastActivityAt || entry.createdAt)}</time>
                    </span>
                  </span>
                  <WorktreeProgressBar
                    steps={entry.steps}
                    percent={entry.progressPercent}
                    stageLabel={running ? tr("AI 正在修改") : compactStageLabel(entry)}
                    statusSummary={entry.statusSummary}
                    tone={tone}
                    isAgentRunning={running}
                  />
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
      </div>
      {item && (
        <aside key={item.worktreePath} className="wt-inspector scroller" aria-label={tr("草稿详情")}>
          <div className="wt-detail-panel">
            <button type="button" className="btn btn-ghost btn-sm wt-back" onClick={() => setSelectedPath("")}>
              <ArrowLeft size={14} /> {tr("返回列表")}
            </button>
            <h2>{item.title}</h2>
            <div className="wt-branch-line">
              <GitBranch size={13} /> {item.branch || tr("分离状态")} → {item.baseBranch}
              {item.commitsAhead > 0 && tr(" · 领先 {0}", item.commitsAhead)}
              {item.commitsBehind > 0 && tr(" · 落后 {0}", item.commitsBehind)}
            </div>
            {!item.isPrunable && (
              <div className="wt-detail-actions">
                <button type="button" className="btn btn-sm" onClick={() => onOpenWorktree(item)}>
                  <FileText size={13} />{item.owner === "user" ? tr("打开草稿") : tr("只读查看")}
                </button>
                {item.changedFiles.length > 0 && (
                  <button type="button" className="btn btn-sm" onClick={() => onOpenDiff(item)}>
                    <FileDiff size={13} />{tr("查看改动")}
                  </button>
                )}
                {item.owner === "user" && (item.stage === "edited" || item.stage === "pr_open") && (
                  <button type="button" className="btn btn-sm" onClick={() => onOpenSubmit(item)}>
                    <GitMerge size={13} />{item.stage === "pr_open" ? tr("合并进度") : tr("合并…")}
                  </button>
                )}
              </div>
            )}
            <WorktreeProgressBar
              steps={item.steps}
              percent={item.progressPercent}
              stageLabel={compactStageLabel(item)}
              statusSummary={item.statusSummary}
              tone={resolveTone(item)}
              isAgentRunning={isRunningAgent(item)}
            />
            <div className="wt-detail-top-summary">
              {item.statusSummary !== compactStageLabel(item) && <span>{item.statusSummary}</span>}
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

            {item.changedFiles.length > 0 ? (
              <div className="wt-detail-row">
                <span className="wt-detail-key">{tr("改动文件")}</span>
                <div className="wt-detail-files">
                  {item.changedFiles.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      className="wt-file-chip"
                      onClick={() => f.status === "deleted" ? onOpenDiff(item) : onOpenWorktree(item, f.path)}
                      title={tr("点击进入这份草稿打开 {0}", f.path)}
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
                        {f.committed ? tr("已提交") : tr("未提交")}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {linkedSession ? (
              <div className="wt-detail-row">
                <span className="wt-detail-key">{tr("最近对话")}</span>
                <div className="wt-detail-val">
                  <button
                    type="button"
                    className="wt-session-link"
                    onClick={() => onSelectSession(linkedSession)}
                  >
                    <MessageSquare size={12} aria-hidden="true" />
                    <span className="wt-session-link-title">{linkedSession.title}</span>
                    <span className="wt-session-link-hint">{tr("继续对话 →")}</span>
                  </button>
                </div>
              </div>
            ) : null}

            {item.pr ? (
              <div className="wt-detail-row">
                <span className="wt-detail-key">{tr("关联 PR")}</span>
                <div className="wt-detail-val">
                  <button type="button" className="btn btn-sm" onClick={() => item.pr && void AppService.openExternalURL(item.pr.url)}>
                    #{item.pr.number} <ExternalLink size={12} />
                  </button>
                  <span>{item.pr.title}</span>
                  <span className={`wt-pr-pill state-${prState.toLowerCase()}`}>
                    {item.pr.isDraft ? tr("草稿") : reviewDecisionLabel(item.pr.reviewDecision) || prStateLabel(item.pr.state)}
                  </span>
                  {prConflict ? <span className="wt-pr-pill warn">{tr("存在冲突")}</span> : null}
                </div>
              </div>
            ) : null}

            {item.lastCommitSha ? (
              <div className="wt-detail-row">
                <span className="wt-detail-key">{tr("最近提交")}</span>
                <div className="wt-detail-val">
                  <code className="wt-sha">{item.lastCommitSha}</code>
                  <span className="wt-commit-msg">{item.lastCommitMessage}</span>
                </div>
              </div>
            ) : null}

            <div className="wt-detail-row">
              <span className="wt-detail-key">{tr("目录路径")}</span>
              <div className="wt-detail-val wt-detail-path-row">
                <code className="wt-path-code">{item.worktreePath}</code>
                {!item.isPrunable ? (
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => void AppService.revealInFinder(item.worktreePath)}
                    title={tr("在 Finder 中显示")}
                    aria-label={tr("在 Finder 中显示")}
                  >
                    <FolderOpen size={12} aria-hidden="true" />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => {
                    void AppService.copyText(item.worktreePath);
                    onNotify(tr("已复制草稿目录路径"));
                  }}
                  title={tr("复制路径")}
                  aria-label={tr("复制路径")}
                >
                  <Copy size={12} aria-hidden="true" />
                </button>
              </div>
            </div>

            {!item.isLocked && (
              <button type="button" className="btn btn-sm wt-clean"
                disabled={isRunningAgent(item)} onClick={() => openSingleCleanup(item)}
                title={isRunningAgent(item) ? tr("AI 正在运行，无法清理") : item.cleanReason || item.cleanBlockReason}>
                <Trash2 size={13} />
                {item.isPrunable ? tr("移除失效记录") : item.canCleanSafely ? tr("清理草稿…") : tr("放弃草稿…")}
              </button>
            )}
          </div>
        </aside>
      )}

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
              ? tr("修剪失效的草稿记录？")
              : singleTarget?.canCleanSafely
              ? tr("安全清理已完成的草稿？")
              : tr("确认删除未合并的草稿？")}
          </>
        }
        subtitle={singleTarget?.branch || singleTarget?.worktreePath}
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={cleaningSingle}
              data-autofocus=""
              onClick={() => setSingleTarget(null)}
            >
              {tr("取消")}
            </button>
            <button
              type="button"
              className={`btn ${singleTarget?.canCleanSafely ? "btn-primary" : "btn-danger"}`}
              disabled={
                cleaningSingle || Boolean(singleTarget && (isRunningAgent(singleTarget) || (singleTarget.isDirty && !singleForceDirty)))
              }
              onClick={() => void handleConfirmSingleCleanup()}
            >
              {cleaningSingle
                ? tr("正在清理…")
                : singleTarget?.isPrunable
                ? tr("确认修剪")
                : singleTarget?.canCleanSafely
                ? tr("确认安全清理")
                : tr("确认删除")}
            </button>
          </>
        }
      >
        {singleTarget ? (
          <div className="wt-dialog-body">
            {!singleTarget.isManaged && !singleTarget.isPrunable ? (
              <div className="notice-banner warn">
                <strong>{tr("Agent 草稿提醒")}</strong>{tr("：这份草稿由 Agent 或命令行创建，确认不再需要后再清理。")}
                <div className="wt-dialog-path">{singleTarget.worktreePath}</div>
              </div>
            ) : null}

            {singleTarget.canCleanSafely ? (
              <p className="wt-dialog-desc">
                {singleTarget.cleanReason}{tr("。清理后不会影响已合入")} <code>{singleTarget.baseBranch}</code> {tr("的正式版内容。")}
              </p>
            ) : (
              <div className="notice-banner warn">
                {singleTarget.cleanBlockReason || tr("这份草稿尚未合并回主干，删除后无法从 Iris 恢复。")}
              </div>
            )}

            {singleTarget.branch ? (
              <label className="wt-checkbox-row">
                <input
                  type="checkbox"
                  checked={singleDeleteBranch}
                  onChange={(e) => setSingleDeleteBranch(e.target.checked)}
                />
                <span>
                  {tr("同时删除本地分支")} <code>{singleTarget.branch}</code>
                </span>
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
                  {tr("强制丢弃工作区中尚未提交的")} <strong>{singleTarget.uncommittedCount}</strong> {tr("个文件改动")}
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
            {tr("批量清理可安全释放的草稿")}
          </>
        }
        subtitle={tr("共 {0} 项满足安全清理条件", cleanableItems.length)}
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={cleaningBatch}
              data-autofocus=""
              onClick={() => setBatchOpen(false)}
            >
              {tr("取消")}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={cleaningBatch || selectedCount === 0}
              onClick={() => void handleConfirmBatchCleanup()}
            >
              {cleaningBatch
                ? tr("正在批量清理…")
                : tr("清理已选 ({0})", selectedCount)}
            </button>
          </>
        }
      >
        <div className="wt-dialog-body">
          {managedCleanable.length > 0 ? (
            <div className="wt-batch-group">
              <div className="wt-batch-group-title">{tr("Iris 管理的草稿（默认勾选）")}</div>
              {managedCleanable.map((it) => (
                <label key={it.worktreePath} className="wt-batch-item">
                  <input
                    type="checkbox"
                    checked={batchSelectedPaths.has(it.worktreePath)}
                    onChange={() => toggleBatchPath(it.worktreePath)}
                  />
                  <div className="wt-batch-item-info">
                    <strong>{it.title}</strong>
                    <span>
                      {it.branch || tr("无分支")} · {it.cleanReason}
                    </span>
                  </div>
                </label>
              ))}
            </div>
          ) : null}

          {externalCleanable.length > 0 ? (
            <div className="wt-batch-group">
              <div className="wt-batch-group-title">
                {tr("外部草稿与失效记录（请按需勾选）")}
              </div>
              {externalCleanable.map((it) => (
                <label key={it.worktreePath} className="wt-batch-item external">
                  <input
                    type="checkbox"
                    checked={batchSelectedPaths.has(it.worktreePath)}
                    onChange={() => toggleBatchPath(it.worktreePath)}
                  />
                  <div className="wt-batch-item-info">
                    <strong>{it.title}</strong>
                    <span>{it.cleanReason}</span>
                    <code>{it.worktreePath}</code>
                  </div>
                </label>
              ))}
            </div>
          ) : null}

          <label className="wt-checkbox-row" style={{ marginTop: 4 }}>
            <input
              type="checkbox"
              checked={batchDeleteBranch}
              onChange={(e) => setBatchDeleteBranch(e.target.checked)}
            />
            <span>{tr("同时删除所选草稿对应的本地分支")}</span>
          </label>
        </div>
      </NativeDialog>
    </div>
  );
});
