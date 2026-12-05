import { describe, expect, test } from "bun:test";
import type { AgentSession, TaskInfo } from "../src/mygo";
import {
  MAIN_CONTEXT_KEY,
  draftContextKey,
  formatRelativeTime,
  sessionContextKey,
  sessionsForContext,
  summarizeDraftActivity,
  visibleDrafts,
  draftDisplayTitle,
  draftTitlesFromSessions,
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

describe("draft titles", () => {
  const sessions = [
    session({ key: "s2", taskId: "wt-ext", title: "顺手修个错别字", updatedAt: "2026-12-02T10:00:00Z" }),
    session({ key: "s1", taskId: "wt-ext", title: "同步整理本周竞品与周报", updatedAt: "2026-12-01T10:00:00Z" }),
    session({ key: "s3", taskId: "wt-other", title: "agy 会话 1a2b3c4d", updatedAt: "2026-12-01T10:00:00Z" }),
  ];
  const titles = draftTitlesFromSessions(sessions);

  test("an agent draft is named after the first thing it was asked to do", () => {
    const ext = { id: "wt-ext", owner: "external", title: "agent/weekly-summary", worktreePath: "/wt/ext" };
    expect(draftDisplayTitle(ext, titles)).toBe("同步整理本周竞品与周报");
  });

  test("generic session names and user drafts keep their own title", () => {
    const other = { id: "wt-other", owner: "external", title: "整理周报", worktreePath: "/wt/o" };
    expect(draftDisplayTitle(other, titles)).toBe("整理周报");
    const mine = { id: "wt-ext", owner: "user", title: "我的草稿", worktreePath: "/wt/ext" };
    expect(draftDisplayTitle(mine, titles)).toBe("我的草稿");
  });
});
