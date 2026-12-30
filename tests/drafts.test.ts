import { describe, expect, test } from "bun:test";
import type { AgentSession, TaskInfo, WorktreeStatus } from "../src/mygo";
import {
  MAIN_CONTEXT_KEY,
  draftContextKey,
  editableRoot,
  formatRelativeTime,
  sessionContextKey,
  sessionsForContext,
  summarizeDraftActivity,
  busyDraftKeys,
  recentDrafts,
  taskTone,
  visibleDrafts,
} from "../src/lib/drafts";

function session(partial: Partial<AgentSession> & Pick<AgentSession, "key">): AgentSession {
  return {
    agent: "claude",
    sessionId: partial.key,
    title: partial.key,
    preview: "",
    cwd: "/repo",
    hasWorktree: Boolean(partial.taskId),
    worktreePath: "",
    branch: "",
    taskId: "",
    status: "idle",
    updatedAt: "2026-12-01T10:00:00Z",
    ...partial,
  };
}

function draft(id: string, owner = "user"): TaskInfo {
  return {
    id,
    title: id,
    note: "",
    owner,
    branch: `task/${id}`,
    baseBranch: "main",
    worktreePath: `/wt/${id}`,
    status: "draft",
    createdAt: "",
    updatedAt: "",
    changedFiles: [],
  };
}

describe("draft context keys", () => {
  test("a conversation belongs to its draft, or to the main version when it has none", () => {
    expect(draftContextKey("t1")).toBe("task:t1");
    expect(draftContextKey(null)).toBe(MAIN_CONTEXT_KEY);
    expect(draftContextKey("")).toBe(MAIN_CONTEXT_KEY);
    expect(sessionContextKey(session({ key: "a", taskId: "t1" }))).toBe("task:t1");
    expect(sessionContextKey(session({ key: "b" }))).toBe(MAIN_CONTEXT_KEY);
  });
});

describe("sessionsForContext", () => {
  const sessions = [
    session({ key: "old", taskId: "t1", updatedAt: "2026-12-01T08:00:00Z" }),
    session({ key: "other-draft", taskId: "t2", updatedAt: "2026-12-01T12:00:00Z" }),
    session({ key: "new", taskId: "t1", updatedAt: "2026-12-01T11:00:00Z" }),
    session({ key: "main", updatedAt: "2026-12-01T09:00:00Z" }),
    session({ key: "bad-date", taskId: "t1", updatedAt: "not a date" }),
  ];

  test("keeps only the draft's own conversations, newest first", () => {
    expect(sessionsForContext(sessions, "task:t1").map((s) => s.key)).toEqual(["new", "old", "bad-date"]);
  });

  test("main version only sees conversations without a draft", () => {
    expect(sessionsForContext(sessions, MAIN_CONTEXT_KEY).map((s) => s.key)).toEqual(["main"]);
  });

  test("does not mutate the input order", () => {
    sessionsForContext(sessions, "task:t1");
    expect(sessions[0]!.key).toBe("old");
  });
});

describe("summarizeDraftActivity", () => {
  test("marks a draft as replying when any of its conversations is running", () => {
    const activity = summarizeDraftActivity(
      [
        session({ key: "a", taskId: "t1", agent: "codex", updatedAt: "2026-12-01T08:00:00Z" }),
        session({ key: "b", taskId: "t1", agent: "claude", updatedAt: "2026-12-01T09:00:00Z" }),
        session({ key: "c", taskId: "t2", agent: "agy", status: "running" }),
        session({ key: "main-only" }),
      ],
      new Set(["a"])
    );
    expect(activity.get("t1")).toEqual({ replying: true, latestAgent: "claude" });
    expect(activity.get("t2")).toEqual({ replying: true, latestAgent: "agy" });
    expect(activity.has("")).toBe(false);
    expect(activity.size).toBe(2);
  });

  test("idle drafts are not replying", () => {
    const activity = summarizeDraftActivity([session({ key: "a", taskId: "t1" })], new Set());
    expect(activity.get("t1")?.replying).toBe(false);
  });
});

describe("visibleDrafts", () => {
  const drafts = ["a", "b", "c", "d"].map((id) => draft(id));

  test("returns everything when under the limit", () => {
    expect(visibleDrafts(drafts, 8, null).map((t) => t.id)).toEqual(["a", "b", "c", "d"]);
  });

  test("caps the list but always keeps the open draft visible", () => {
    expect(visibleDrafts(drafts, 2, null).map((t) => t.id)).toEqual(["a", "b"]);
    expect(visibleDrafts(drafts, 2, "a").map((t) => t.id)).toEqual(["a", "b"]);
    expect(visibleDrafts(drafts, 2, "d").map((t) => t.id)).toEqual(["a", "b", "d"]);
    expect(visibleDrafts(drafts, 2, "missing").map((t) => t.id)).toEqual(["a", "b"]);
  });
});

describe("formatRelativeTime", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  test("formats recent times relative to now", () => {
    expect(formatRelativeTime("", now)).toBe("");
    expect(formatRelativeTime("nope", now)).toBe("");
    expect(formatRelativeTime("2026-12-03T11:59:30Z", now)).toBe("刚刚");
    expect(formatRelativeTime("2026-12-03T11:15:00Z", now)).toBe("45分钟前");
    expect(formatRelativeTime("2026-12-03T09:00:00Z", now)).toBe("3小时前");
    expect(formatRelativeTime("2026-12-01T12:00:00Z", now)).toBe("2天前");
  });
});

describe("editableRoot", () => {
  const repo = { path: "/repo", isGitRepo: true };

  test("opening main immediately targets the local checkout", () => {
    expect(editableRoot("main", repo, null)).toBe("/repo");
  });

  test("a user draft writes only to its own worktree", () => {
    const task = { owner: "user", worktreePath: "/draft" };
    expect(editableRoot("task", repo, task)).toBe("/draft");
  });

  test("external and missing drafts, overview and plain folders stay read-only", () => {
    expect(editableRoot("task", repo, draft("agent", "external"))).toBe("");
    expect(editableRoot("task", repo, null)).toBe("");
    expect(editableRoot("worktrees", repo, null)).toBe("");
    expect(editableRoot("main", { ...repo, isGitRepo: false }, null)).toBe("");
  });
});

describe("draft overview and sidebar", () => {
  test("a running conversation blocks cleanup even if another session is idle", () => {
    const busy = busyDraftKeys(new Set(["manual"]), [
      session({ key: "idle", taskId: "a", worktreePath: "/a" }),
      session({ key: "live", taskId: "a", worktreePath: "/a" }),
      session({ key: "other", status: "running", worktreePath: "/b" }),
    ], new Set(["live"]));
    expect([...busy]).toEqual(["manual", "a", "/a", "/b"]);
  });

  test("prefer recent activity, omit settled drafts, keep the open draft and respect busy paths", () => {
    const tasks = ["a", "b", "c", "d"].map((id) => ({ ...draft(id), worktreePath: "/" + id }));
    const statuses = tasks.map((t, i) => ({
      worktreePath: t.worktreePath,
      lastActivityAt: new Date(i * 1000).toISOString(),
      canCleanSafely: t.id !== "b",
    }));
    const shown = recentDrafts(tasks, statuses, new Set(["/c"]), "a", 2);
    expect(shown.map((t) => t.id)).toEqual(["c", "b", "a"]);
    expect(tasks.map((t) => t.id)).toEqual(["a", "b", "c", "d"]);
  });

  test("a draft has one colour, from its status once that is loaded", () => {
    const task = { ...draft("a"), worktreePath: "/a" };
    const tone = (status: object) => taskTone(task, [{ worktreePath: "/a", owner: "user", stage: "edited", ...status } as WorktreeStatus]);
    expect(taskTone(task, [])).toBe("accent");
    expect(taskTone({ ...task, status: "merged" }, [])).toBe("success");
    expect(taskTone({ ...task, owner: "external" }, [])).toBe("agent");
    expect(tone({})).toBe("accent");
    expect(tone({ owner: "external" })).toBe("agent");
    expect(tone({ canCleanSafely: true, stage: "merged" })).toBe("success");
    expect(tone({ stage: "merged" })).toBe("warning");
    expect(tone({ owner: "external", pr: { mergeable: "CONFLICTING" } })).toBe("warning");
  });
});
