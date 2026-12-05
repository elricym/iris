import { describe, expect, test } from "bun:test";
import { PendingDeleteController, type DeleteOutcome, type PendingDeleteEntry } from "../src/lib/pendingDeleteController";
import { hiddenTaskIds, isPending, pendingKey } from "../src/lib/pendingDeletes";

/** Manual clock + a backend whose discard calls we resolve by hand. */
function setup() {
  let now = 0;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  const discards: { repoPath: string; taskId: string; token: string; resolve: (r: { deleted: boolean; reason?: string }) => void }[] = [];
  const outcomes: { entry: PendingDeleteEntry; outcome: DeleteOutcome }[] = [];
  let latest: ReadonlyMap<string, PendingDeleteEntry> = new Map();
  const ctl = new PendingDeleteController({
    discard: (repoPath, taskId, token) =>
      new Promise((resolve) => discards.push({ repoPath, taskId, token, resolve })),
    onChange: (m) => (latest = m),
    onOutcome: (entry, outcome) => outcomes.push({ entry, outcome }),
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimer: (h) => {
      const i = timers.findIndex((t) => t.id === h);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers.filter((t) => t.at <= now)) {
      timers.splice(timers.indexOf(t), 1);
      t.fn();
    }
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { ctl, advance, discards, outcomes, flush, latest: () => latest };
}

const draft = { repoPath: "/repo-a", taskId: "task-1", title: "周报", token: "tok-1" };

describe("pending-delete lifecycle (review findings B, C)", () => {
  test("the window runs on its own timer: nothing is deleted early", () => {
    const { ctl, advance, discards } = setup();
    ctl.confirm(draft, 10_000);
    advance(9_999);
    expect(discards).toHaveLength(0);
    advance(1);
    expect(discards).toHaveLength(1);
    expect(discards[0]!.token).toBe("tok-1");
  });

  test("undo while pending restores; undo after the commit point is too late, never 'restored'", async () => {
    const { ctl, advance, discards, outcomes, flush } = setup();
    const e = ctl.confirm(draft, 10_000)!;
    expect(ctl.undo(e.key)).toBe("undone");
    expect(ctl.isBlocked("/repo-a", "task-1")).toBe(false);

    const e2 = ctl.confirm(draft, 10_000)!;
    advance(10_000); // commit starts; backend call still in flight
    expect(ctl.get(e2.key)?.state).toBe("committing");
    expect(ctl.undo(e2.key)).toBe("too-late"); // e.g. a second 撤销 toast opened from 查看日志
    expect(ctl.isBlocked("/repo-a", "task-1")).toBe(true); // still can't be reopened while deleting
    discards[0]!.resolve({ deleted: true });
    await flush();
    expect(outcomes.map((o) => o.outcome.kind)).toEqual(["deleted"]);
    expect(ctl.isBlocked("/repo-a", "task-1")).toBe(false);
  });

  test("timer expiry and a repo switch can't start the delete twice", async () => {
    const { ctl, advance, discards, flush } = setup();
    ctl.confirm(draft, 10_000);
    void ctl.settleOutside("/repo-b"); // person switches to repo B
    advance(10_000); // the old timer fires too
    void ctl.settleOutside("/repo-c"); // and switches again
    expect(discards).toHaveLength(1);
    discards[0]!.resolve({ deleted: true });
    await flush();
  });

  test("returning to the same repo doesn't settle its own pending deletes", () => {
    const { ctl, discards } = setup();
    ctl.confirm(draft, 10_000);
    void ctl.settleOutside("/repo-a");
    expect(discards).toHaveLength(0);
  });

  test("confirming the same draft twice keeps one entry and one timer", () => {
    const { ctl, advance, discards } = setup();
    expect(ctl.confirm(draft, 10_000)).not.toBeNull();
    expect(ctl.confirm(draft, 10_000)).toBeNull();
    advance(10_000);
    expect(discards).toHaveLength(1);
  });

  test("the backend keeping the draft (e.g. same-path content change) is reported, not hidden", async () => {
    const { ctl, advance, discards, outcomes, flush } = setup();
    ctl.confirm(draft, 10_000);
    advance(10_000);
    discards[0]!.resolve({ deleted: false, reason: "这份草稿在确认之后又有了改动，已保留，没有删除" });
    await flush();
    expect(outcomes[0]!.outcome).toEqual({ kind: "kept", reason: "这份草稿在确认之后又有了改动，已保留，没有删除" });
    expect(ctl.isBlocked("/repo-a", "task-1")).toBe(false);
  });

  test("without a snapshot token nothing is scheduled", () => {
    const { ctl } = setup();
    expect(ctl.confirm({ ...draft, token: "" }, 10_000)).toBeNull();
  });
});

describe("lookups", () => {
  test("hidden only in its own repo", () => {
    const map = new Map([[pendingKey("/repo-a", "task-1"), { repoPath: "/repo-a", taskId: "task-1" }]]);
    expect(isPending(map, "/repo-a", "task-1")).toBe(true);
    expect(hiddenTaskIds(map, "/repo-a")).toEqual(new Set(["task-1"]));
    expect(hiddenTaskIds(map, "/repo-b").size).toBe(0);
  });
});
