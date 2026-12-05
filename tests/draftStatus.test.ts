import { describe, expect, test } from "bun:test";
import {
  deriveDraftPhase,
  overviewPhase,
  overviewPhaseLabel,
  phaseMeta,
  phasePrimaryAction,
  phaseSteps,
} from "../src/lib/draftStatus";

describe("deriveDraftPhase", () => {
  test("a fresh draft is 草稿中", () => {
    expect(deriveDraftPhase({ status: "draft" })).toBe("editing");
  });

  test("a running AI merge is 合并中, even after submit", () => {
    expect(deriveDraftPhase({ status: "submitted", prState: "OPEN", mergeRun: "running" })).toBe("merging");
  });

  test("a confirmed merge wins over a PR GitHub still shows as open", () => {
    // The contradiction from the audit: "PR #42 · 审核中" next to "合并完成".
    expect(deriveDraftPhase({ status: "submitted", prState: "OPEN", mergeRun: "done" })).toBe("merged");
    expect(deriveDraftPhase({ status: "merged", prState: "OPEN" })).toBe("merged");
    expect(deriveDraftPhase({ status: "submitted", mergedLocally: true })).toBe("merged");
  });

  test("a failed merge or a conflicting PR needs the person", () => {
    expect(deriveDraftPhase({ status: "submitted", mergeRun: "error" })).toBe("needs_you");
    expect(deriveDraftPhase({ status: "submitted", prState: "OPEN", prMergeable: "CONFLICTING" })).toBe("needs_you");
    expect(deriveDraftPhase({ status: "submitted", prState: "OPEN", prReviewDecision: "CHANGES_REQUESTED" })).toBe(
      "needs_you"
    );
  });

  test("submitted without a finished merge is waiting; a closed PR is closed", () => {
    expect(deriveDraftPhase({ status: "submitted" })).toBe("waiting");
    expect(deriveDraftPhase({ status: "submitted", prState: "OPEN", mergeRun: "stopped" })).toBe("waiting");
    expect(deriveDraftPhase({ status: "closed", prState: "CLOSED" })).toBe("closed");
  });
});

describe("labels", () => {
  test("waiting reads differently with and without a GitHub PR", () => {
    expect(phaseMeta("waiting", { hasPR: true }).label).toBe("等待 GitHub 审核");
    expect(phaseMeta("waiting").label).toBe("已提交，等待合并");
  });

  test("one primary verb per phase", () => {
    expect(phasePrimaryAction("editing")).toBe("合并到正式版…");
    expect(phasePrimaryAction("closed")).toBe("合并到正式版…");
    expect(phasePrimaryAction("merged")).toBe("清理草稿…");
  });
});

describe("overview rows", () => {
  const row = {
    stage: "edited",
    isPrunable: false,
    isMergedLocally: false,
    canCleanSafely: false,
    pr: null,
  };

  test("map the worktree report onto the same chain", () => {
    expect(overviewPhase(row)).toBe("editing");
    expect(overviewPhase({ ...row, stage: "pr_open", pr: { state: "OPEN" } })).toBe("waiting");
    expect(overviewPhase({ ...row, stage: "pr_open", pr: { state: "OPEN", mergeable: "CONFLICTING" } })).toBe(
      "needs_you"
    );
    expect(overviewPhase({ ...row, stage: "merged", isMergedLocally: true })).toBe("merged");
    expect(overviewPhase({ ...row, isPrunable: true })).toBe("stale");
  });

  test("labels use plain words instead of Git terms", () => {
    expect(overviewPhaseLabel({ ...row, isPrunable: true })).toBe("已失效，可移除");
    expect(overviewPhaseLabel({ ...row, stage: "merged", canCleanSafely: true })).toBe("已合并到正式版 · 可清理");
  });

  test("four-segment steps", () => {
    expect(phaseSteps("editing")).toEqual(["active", "todo", "todo", "todo"]);
    expect(phaseSteps("needs_you")).toEqual(["done", "warning", "todo", "todo"]);
    expect(phaseSteps("merged", { cleanable: true })).toEqual(["done", "done", "done", "active"]);
    expect(phaseSteps("merged")).toEqual(["done", "done", "done", "todo"]);
  });
});

describe("status inputs (review findings 4 and 7)", () => {
  test("a remembered 'merged' with new uncommitted edits is a draft again, not cleanable", () => {
    expect(deriveDraftPhase({ status: "merged", uncommittedCount: 2 })).toBe("editing");
    expect(deriveDraftPhase({ status: "merged", prState: "MERGED", uncommittedCount: 1 })).toBe("editing");
    expect(deriveDraftPhase({ status: "merged", uncommittedCount: 0 })).toBe("merged");
  });

  test("an old conflict on a closed PR does not override CLOSED", () => {
    expect(deriveDraftPhase({ status: "closed", prState: "CLOSED", prMergeable: "CONFLICTING" })).toBe("closed");
    expect(deriveDraftPhase({ status: "submitted", prState: "CLOSED", prReviewDecision: "CHANGES_REQUESTED" })).toBe(
      "closed"
    );
  });

  test("a merge agent that never started is not 'needs you'", () => {
    expect(deriveDraftPhase({ status: "submitted", mergeRun: "start_failed" })).toBe("waiting");
    expect(deriveDraftPhase({ status: "submitted", mergeRun: "error" })).toBe("needs_you");
  });

  test("inputs are normalized", () => {
    expect(deriveDraftPhase({ status: " Merged ", prState: "merged" })).toBe("merged");
    expect(deriveDraftPhase({ status: "submitted", mergeRun: "RUNNING" })).toBe("merging");
  });

  test("overview rows see a running merge and local-merge state like the draft screen", () => {
    const row = { stage: "pr_open", isPrunable: false, isMergedLocally: false, canCleanSafely: false, pr: { state: "OPEN" } };
    expect(overviewPhase(row, "running")).toBe("merging");
    expect(overviewPhase({ ...row, isMergedLocally: true })).toBe("merged");
    expect(overviewPhase({ ...row, isMergedLocally: true, uncommittedCount: 1 })).toBe("editing");
  });
});

describe("merged, then edited again (review round 3, F)", () => {
  test("an old run's done doesn't override a draft the backend reports as unmerged again", () => {
    expect(deriveDraftPhase({ status: "draft", mergeRun: "done" })).toBe("editing");
    expect(deriveDraftPhase({ status: "submitted", mergeRun: "done" })).toBe("merged");
  });
});
