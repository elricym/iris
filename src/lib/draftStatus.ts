/**
 * The one status chain a person sees for a draft, whatever Git / GitHub say underneath:
 *
 *   草稿中 → 合并中 → 已合并到正式版
 *                  ↘ 需要你处理 / 等待合并（或等待 GitHub 审核） / 已关闭
 *
 * Buttons, the merge card, the sidebar badge and the drafts overview all derive their
 * wording from `deriveDraftPhase`, so they can never disagree (e.g. "PR 审核中" next to
 * "合并完成"). PR numbers are secondary information, never the state itself.
 */

export type DraftPhase = "editing" | "merging" | "merged" | "needs_you" | "waiting" | "closed";

export interface DraftPhaseInput {
  /** TaskInfo.status: draft / submitted / merged / closed / external. */
  status?: string;
  /** GitHub PR state: OPEN / MERGED / CLOSED. */
  prState?: string;
  /** GitHub mergeable: CONFLICTING when the PR cannot merge cleanly. */
  prMergeable?: string;
  /** GitHub review decision: CHANGES_REQUESTED etc. */
  prReviewDecision?: string;
  /**
   * Status of the latest AI merge run in this session: running / done / error (the agent
   * finished but the draft did not land) / start_failed (the agent never started) / stopped.
   */
  mergeRun?: string;
  /** Git says the draft branch is already contained in the main version. */
  mergedLocally?: boolean;
  /** Files changed in the draft but not committed yet. */
  uncommittedCount?: number;
}

export function deriveDraftPhase(input: DraftPhaseInput): DraftPhase {
  const status = (input.status ?? "").trim().toLowerCase();
  const pr = (input.prState ?? "").trim().toUpperCase();
  const run = (input.mergeRun ?? "").trim().toLowerCase();
  if (run === "running") return "merging";
  // Landed beats everything else: GitHub may keep showing the PR open for a while.
  // An old run's "done" doesn't outrank the backend: once it reports the draft as plain
  // "draft" again (new commits since the merge), that run no longer describes the tip.
  const runLanded = run === "done" && status !== "draft";
  if (runLanded || status === "merged" || pr === "MERGED" || input.mergedLocally) {
    // …unless the draft was edited again after the merge: then it has new work to merge.
    return (input.uncommittedCount ?? 0) > 0 ? "editing" : "merged";
  }
  // The latest merge attempt ended without landing: the person has to look.
  if (run === "error") return "needs_you";
  if (pr === "CLOSED" || status === "closed") return "closed";
  // GitHub's conflict / review verdicts only mean something on a PR that is still open.
  if (
    pr === "OPEN" &&
    ((input.prMergeable ?? "").toUpperCase() === "CONFLICTING" ||
      (input.prReviewDecision ?? "").toUpperCase() === "CHANGES_REQUESTED")
  ) {
    return "needs_you";
  }
  // A merge that never started (start_failed) or was stopped is simply not merged yet.
  if (status === "submitted" || pr === "OPEN") return "waiting";
  return "editing";
}

export type PhaseTone = "accent" | "success" | "warning" | "muted";

export interface PhaseMeta {
  /** Full label for cards, the overview and tooltips. */
  label: string;
  /** Short label for the sidebar badge. */
  short: string;
  tone: PhaseTone;
}

export function phaseMeta(phase: DraftPhase, opts: { hasPR?: boolean } = {}): PhaseMeta {
  switch (phase) {
    case "merging":
      return { label: "合并中", short: "合并中", tone: "accent" };
    case "merged":
      return { label: "已合并到正式版", short: "已合并", tone: "success" };
    case "needs_you":
      return { label: "需要你处理冲突", short: "需处理", tone: "warning" };
    case "waiting":
      return opts.hasPR
        ? { label: "等待 GitHub 审核", short: "待审核", tone: "warning" }
        : { label: "已提交，等待合并", short: "待合并", tone: "warning" };
    case "closed":
      return { label: "已关闭，没有合并", short: "已关闭", tone: "muted" };
    default:
      return { label: "草稿中", short: "草稿", tone: "accent" };
  }
}

/** The single primary verb for a draft in each phase (topbar button and merge card). */
export function phasePrimaryAction(phase: DraftPhase): string {
  switch (phase) {
    case "merging":
      return "合并中…";
    case "merged":
      return "清理草稿…";
    case "needs_you":
      return "处理冲突…";
    case "waiting":
      return "查看合并进度";
    default:
      return "合并到正式版…";
  }
}

/** One-sentence explanation shown on the merge card. */
export function phaseDescription(phase: DraftPhase, opts: { hasPR?: boolean; runner?: string } = {}): string {
  switch (phase) {
    case "merging":
      return `${opts.runner ?? "AI"} 正在把这份草稿合并到正式版，完成后会自动确认。`;
    case "merged":
      return "改动已经在正式版里了。这份草稿可以清理掉。";
    case "needs_you":
      return "合并停在了需要你决定的地方。看一下下面的日志，改好后可以重新合并。";
    case "waiting":
      return opts.hasPR
        ? "已在 GitHub 上创建合并请求，等待审核；也可以现在让 AI 合并。"
        : "已提交，还没有合并到正式版。可以让 AI 开始合并。";
    case "closed":
      return "GitHub 上的合并请求已关闭，改动没有进入正式版。";
    default:
      return "AI 会把这份草稿合并到正式版，只有遇到需要你决定的冲突才会停下来说明。";
  }
}

/** Status-dot class for the sidebar / overview (matches .status-dot.* in style.css). */
export function phaseDotClass(phase: DraftPhase): string {
  switch (phase) {
    case "merged":
      return "merged";
    case "needs_you":
    case "waiting":
      return "submitted";
    case "closed":
      return "plain";
    default:
      return "draft";
  }
}

export interface OverviewItemLike {
  stage: string;
  isPrunable: boolean;
  isMergedLocally: boolean;
  canCleanSafely: boolean;
  uncommittedCount?: number;
  pr?: { state?: string; mergeable?: string; reviewDecision?: string } | null;
}

export type OverviewPhase = DraftPhase | "stale";

/** Phase of a row in the drafts overview (worktree report), using the same chain. */
/** Phase of a row in the drafts overview, with the same inputs as the draft screen. */
export function overviewPhase(item: OverviewItemLike, mergeRun?: string): OverviewPhase {
  if (item.isPrunable) return "stale";
  return deriveDraftPhase({
    status: item.stage === "merged" ? "merged" : item.stage === "pr_open" ? "submitted" : "draft",
    prState: item.pr?.state,
    prMergeable: item.pr?.mergeable,
    prReviewDecision: item.pr?.reviewDecision,
    mergedLocally: item.isMergedLocally,
    uncommittedCount: item.uncommittedCount,
    mergeRun,
  });
}

export function overviewPhaseLabel(item: OverviewItemLike, mergeRun?: string): string {
  const phase = overviewPhase(item, mergeRun);
  if (phase === "stale") return "已失效，可移除";
  const label = phaseMeta(phase, { hasPR: Boolean(item.pr) }).label;
  return item.canCleanSafely && phase === "merged" ? `${label} · 可清理` : label;
}

export type StepState = "done" | "active" | "warning" | "todo" | "muted";

export const PHASE_STEP_LABELS = ["编辑", "合并", "已合并", "清理"] as const;

/** Four-segment stage indicator: 编辑 → 合并 → 已合并 → 清理. */
export function phaseSteps(phase: OverviewPhase, opts: { cleanable?: boolean } = {}): StepState[] {
  switch (phase) {
    case "stale":
      return ["muted", "muted", "muted", "active"];
    case "editing":
      return ["active", "todo", "todo", "todo"];
    case "merging":
    case "waiting":
      return ["done", "active", "todo", "todo"];
    case "needs_you":
      return ["done", "warning", "todo", "todo"];
    case "closed":
      return ["done", "muted", "todo", "todo"];
    case "merged":
      return ["done", "done", "done", opts.cleanable ? "active" : "todo"];
  }
}
