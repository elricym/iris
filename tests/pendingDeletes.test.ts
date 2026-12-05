import { describe, expect, test } from "bun:test";
import {
  addPending,
  checkBeforeDelete,
  hiddenTaskIds,
  isPending,
  makePending,
  pendingOutside,
  removePending,
  type PendingDelete,
} from "../src/lib/pendingDeletes";

const draft = {
  id: "task-1",
  title: "周报",
  worktreePath: "/wt/task-1",
  changedFiles: [{ path: "周报.md", status: "modified", committed: false }],
};

describe("pending-delete lifecycle", () => {
  test("confirm → hidden in its own repo only → undo restores", () => {
    const entry = makePending("/repo-a", draft);
    let map = addPending(new Map(), entry).map;
    expect(isPending(map, "/repo-a", "task-1")).toBe(true);
    expect(hiddenTaskIds(map, "/repo-a")).toEqual(new Set(["task-1"]));
    expect(hiddenTaskIds(map, "/repo-b").size).toBe(0);

    const undone = removePending(map, entry.key);
    map = undone.map;
    expect(undone.entry?.taskId).toBe("task-1");
    expect(isPending(map, "/repo-a", "task-1")).toBe(false);
  });

  test("confirming the same draft twice does not schedule a second delete", () => {
    const entry = makePending("/repo-a", draft);
    const first = addPending(new Map(), entry);
    const second = addPending(first.map, entry);
    expect(first.added).toBe(true);
    expect(second.added).toBe(false);
    expect(second.map.size).toBe(1);
  });

  test("the same draft ID in two repos stays separate", () => {
    let map: Map<string, PendingDelete> = new Map();
    map = addPending(map, makePending("/repo-a", draft)).map;
    map = addPending(map, makePending("/repo-b", draft)).map;
    expect(map.size).toBe(2);
    expect(pendingOutside(map, "/repo-a").map((e) => e.repoPath)).toEqual(["/repo-b"]);
  });

  test("delete only if it is still the same, unchanged draft", () => {
    const entry = makePending("/repo-a", draft);
    expect(checkBeforeDelete(entry, draft)).toEqual({ ok: true });
    expect(checkBeforeDelete(entry, undefined)).toEqual({ ok: false, reason: "gone" });
    expect(checkBeforeDelete(entry, { ...draft, worktreePath: "/wt/other" })).toEqual({ ok: false, reason: "moved" });
    const edited = {
      ...draft,
      changedFiles: [...draft.changedFiles, { path: "新段落.md", status: "added", committed: false }],
    };
    expect(checkBeforeDelete(entry, edited)).toEqual({ ok: false, reason: "changed" });
  });

  test("file order doesn't count as a change", () => {
    const two = {
      ...draft,
      changedFiles: [
        { path: "a.md", status: "modified", committed: false },
        { path: "b.md", status: "added", committed: false },
      ],
    };
    const entry = makePending("/repo-a", two);
    expect(checkBeforeDelete(entry, { ...two, changedFiles: [...two.changedFiles].reverse() })).toEqual({ ok: true });
  });
});
