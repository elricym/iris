import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { Text } from "@codemirror/state";
import { Window } from "happy-dom";
import type { Commit, CommitDetail, CommitPage, LineHistory } from "../src/mygo";
import { HistoryPanel, type HistoryPanelProps } from "../src/components/HistoryPanel";
import { setLocale } from "../src/i18n";
import { followCursor, formatCommitDate, lineRangeOf, type LineTarget } from "../src/lib/history";

const DOM_GLOBALS = [
  "window", "document", "navigator", "localStorage", "Node", "Element", "HTMLElement", "HTMLButtonElement",
  "Event", "MouseEvent", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame",
] as const;
const saved: Record<string, unknown> = {};
let win: Window;
beforeAll(() => {
  win = new Window({ url: "http://localhost/" });
  const w = win as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
    const value = key === "window" ? win : typeof w[key] === "function" && /^[a-z]/.test(key) ? (w[key] as Function).bind(win) : w[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
  for (const key of DOM_GLOBALS) Object.defineProperty(globalThis, key, { value: saved[key], configurable: true, writable: true });
  delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  delete (globalThis as Record<string, unknown>).mygo;
  void win.happyDOM.close();
});
afterEach(() => setLocale("zh-CN"));

describe("line ranges", () => {
  const doc = Text.of(["# 标题", "", "第一段", "第二段", ""]);
  const at = (line: number) => doc.line(line);
  test("a cursor is one line, a selection every line it touches", () => {
    expect(lineRangeOf(doc, at(3).from + 1, at(3).from + 1)).toEqual({ from: 3, to: 3, text: "第一段" });
    expect(lineRangeOf(doc, at(3).from + 1, at(4).from + 1)).toEqual({ from: 3, to: 4, text: "第一段" });
  });
  test("ending at the start of a line leaves that line out", () => {
    expect(lineRangeOf(doc, at(3).from, at(4).from)).toMatchObject({ from: 3, to: 3 });
    expect(lineRangeOf(doc, at(5).from, at(5).from)).toMatchObject({ from: 5, to: 5, text: "" });
  });
  test("leading blank lines are skipped in the excerpt", () => {
    expect(lineRangeOf(doc, at(2).from, at(4).to)).toMatchObject({ from: 2, to: 4, text: "第一段" });
  });
  test("a code cursor staying on its lines keeps the same target", () => {
    const next = (from: number, path = "a.ts"): LineTarget => ({ path, from, to: from, text: "", followsCursor: true });
    const cur = next(3);
    expect(followCursor(cur, next(3))).toBe(cur);
    expect(followCursor(cur, next(4))).not.toBe(cur);
    expect(followCursor(cur, next(3, "b.ts"))).not.toBe(cur);
    expect(followCursor({ ...cur, followsCursor: undefined }, next(3)).followsCursor).toBe(true);
  });
});

test("commit dates name the year once it is not this one", () => {
  const now = new Date(2026, 11, 27, 12).getTime();
  const ago = (ms: number) => new Date(now - ms).toISOString();
  expect(formatCommitDate(ago(3 * 3_600_000), now)).toBe("3小时前");
  expect(formatCommitDate(new Date(2026, 2, 5).toISOString(), now)).not.toContain("2026");
  expect(formatCommitDate(new Date(2024, 2, 5).toISOString(), now)).toContain("2024");
  // Last week of the previous year, seen in January, is still "days ago".
  expect(formatCommitDate(new Date(2025, 11, 30, 12).toISOString(), new Date(2026, 0, 2, 12).getTime())).toBe("3天前");
  expect(formatCommitDate("nonsense", now)).toBe("");
});

const commit = (n: number, subject: string, extra: Partial<Commit> = {}): Commit => ({
  sha: String(n).repeat(40), shortSha: String(n).repeat(7), author: "林夏", date: "2026-01-01T00:00:00Z",
  subject, body: "", isMerge: false, tags: [], unshared: false, ...extra,
});
const patch = (path: string, from: string, to: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -2,1 +2,1 @@\n-${from}\n+${to}`;

type Handler = (...args: any[]) => unknown;
let calls: { method: string; args: unknown[]; signal?: AbortSignal }[] = [];
let handlers: Record<string, Handler> = {};
beforeEach(() => {
  calls = [];
  handlers = {};
  const run = (method: string, args: unknown[], signal?: AbortSignal) => {
    const name = method.replace("AppService.", "");
    calls.push({ method: name, args, signal });
    return Promise.resolve().then(() => {
      if (!handlers[name]) throw new Error(`no handler: ${name}`);
      return handlers[name]!(...args);
    });
  };
  (globalThis as Record<string, unknown>).mygo = {
    call: (method: string, ...args: unknown[]) => run(method, args),
    callWith: (method: string, args: unknown[], options?: { signal?: AbortSignal }) => run(method, args, options?.signal),
    on: () => () => {},
  };
});

const base: HistoryPanelProps = {
  rootDir: "/repo", baseBranch: "", versionLabel: "main", isGitRepo: true, onRequestInitGit: () => {},
  scope: "file", onScopeChange: () => {}, filePath: "docs/a.md", lines: null, refreshToken: 1, onFlushSave: async () => true,
};
/** Opening a commit loads its files and then a diff, each a render later. */
const settle = async () => {
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
};
async function mount(props: Partial<HistoryPanelProps>) {
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const update = async (next: Partial<HistoryPanelProps>) => {
    await act(async () => root.render(<HistoryPanel {...base} {...next} />));
    await settle();
  };
  await update(props);
  return {
    host,
    update,
    click: async (text: string) => {
      const button = [...host.querySelectorAll("button")].find((b) => (b.textContent + (b.getAttribute("aria-label") ?? "")).includes(text));
      if (!button) throw new Error(`no button "${text}" in ${host.innerHTML}`);
      await act(async () => button.click());
      await settle();
    },
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

describe("history panel", () => {
  test("a file's history opens a commit on that file's diff, and goes back to the list", async () => {
    handlers.GetFileHistory = (): CommitPage => ({
      commits: [commit(1, "改标题", { path: "docs/a.md", status: "modified", unshared: true }), commit(2, "移动", { path: "docs/a.md", oldPath: "a.md", status: "renamed" })],
      hasMore: false,
      uncommitted: true,
    });
    handlers.GetCommitDetail = (): CommitDetail => ({
      commit: commit(1, "改标题"),
      files: [
        { path: "aaa.md", status: "added", additions: 1, deletions: 0, binary: false },
        { path: "docs/a.md", status: "modified", additions: 1, deletions: 1, binary: false },
      ],
    });
    handlers.GetCommitDiff = (_root, _sha, path) => ({ diff: patch(path, "旧内容", "新内容"), truncated: false });
    const p = await mount({});
    expect(calls[0]).toMatchObject({ method: "GetFileHistory", args: ["/repo", "docs/a.md", "", 50] });
    expect(p.host.textContent).toContain("未提交的变更");
    expect(p.host.textContent).toContain("待推送");
    expect(p.host.textContent).toContain("由 a.md 重命名");

    await p.click("改标题");
    // Only the file the user came from is expanded, and it is listed first.
    expect(calls.filter((c) => c.method === "GetCommitDiff").map((c) => c.args)).toEqual([["/repo", "1".repeat(40), "docs/a.md", ""]]);
    expect([...p.host.querySelectorAll(".hist-file-name")].map((el) => el.textContent)).toEqual(["a.md", "aaa.md"]);
    expect(p.host.querySelector(".hist-diff")!.textContent).toContain("新内容");
    await p.click("返回历史列表");
    expect(p.host.querySelector(".hist-diff")).toBeNull();

    await p.click("未提交的变更");
    expect(calls.at(-1)).toMatchObject({ method: "GetCommitDiff", args: ["/repo", "", "docs/a.md", ""] });
    await p.unmount();
  });

  test("the repository list grows on demand and refreshes without losing its rows", async () => {
    let subject = "一";
    handlers.GetRepoHistory = (_root, _base, limit): CommitPage => ({ commits: [commit(1, subject, { unshared: true })], hasMore: limit < 100, uncommitted: false });
    const p = await mount({ scope: "repo", baseBranch: "main" });
    expect(p.host.textContent).toContain("仅在草稿中");
    await p.click("加载更早的记录");
    expect(calls.map((c) => c.args)).toEqual([["/repo", "main", 50], ["/repo", "main", 100]]);
    expect(p.host.textContent).not.toContain("加载更早的记录");
    subject = "二";
    await p.update({ scope: "repo", baseBranch: "main", refreshToken: 2 });
    expect(p.host.textContent).toContain("二");
    handlers.GetRepoHistory = () => { throw new Error("boom"); };
    await p.click("刷新");
    expect(p.host.textContent).toContain("无法读取历史：boom");
    expect(p.host.textContent).toContain("二");
    await p.unmount();
  });

  test("line history saves first, then shows each commit with the diff of those lines", async () => {
    const order: string[] = [];
    handlers.GetLineHistory = (): LineHistory => {
      order.push("history");
      return { commits: [{ commit: commit(1, "改第二行"), diff: patch("旧名.md", "甲", "乙") }], hasMore: false, uncommitted: true, tracked: true };
    };
    handlers.GetCommitDetail = (): CommitDetail => ({ commit: commit(1, "改第二行"), files: [{ path: "旧名.md", status: "modified", additions: 1, deletions: 1, binary: false }] });
    handlers.GetCommitDiff = (_root, _sha, path) => ({ diff: patch(path, "甲", "乙"), truncated: false });
    const onFlushSave = async () => { order.push("save"); return true; };
    const p = await mount({ scope: "line", onFlushSave, lines: { path: "docs/a.md", from: 2, to: 3, text: "乙" } });
    expect(order).toEqual(["save", "history"]);
    expect(calls[0]!.args).toEqual(["/repo", "docs/a.md", 2, 3, 50]);
    expect(p.host.textContent).toContain("第 2–3 行");
    expect(p.host.textContent).toContain("这些行包含未提交的变更");
    expect(p.host.querySelector(".hist-diff")!.textContent).toContain("甲");
    // The commit opens on the name the file had then.
    await p.click("改第二行");
    expect(calls.at(-1)).toMatchObject({ method: "GetCommitDiff", args: ["/repo", "1".repeat(40), "旧名.md", ""] });
    // A commit elsewhere refreshes the list behind the opened entry; other lines close it.
    const lines = { path: "docs/a.md", from: 7, to: 7, text: "" };
    await p.update({ scope: "line", onFlushSave, lines });
    const loads = () => calls.filter((c) => c.method === "GetLineHistory").length;
    const before = loads();
    await p.click("改第二行");
    await p.update({ scope: "line", onFlushSave, lines, refreshToken: 2 });
    expect(loads()).toBe(before + 1);
    expect(p.host.querySelector('[aria-label="返回历史列表"]')).toBeTruthy();
    await p.update({ scope: "line", onFlushSave, lines: { ...lines }, refreshToken: 2 });
    expect(p.host.querySelector('[aria-label="返回历史列表"]')).toBeNull();
    expect(p.host.textContent).toContain("第 7 行");
    await p.unmount();
  });

  test("a slow answer for an earlier target is aborted and never shown", async () => {
    let release: (page: CommitPage) => void = () => {};
    handlers.GetFileHistory = (_root, path) =>
      path === "slow.md"
        ? new Promise((resolve) => { release = resolve as typeof release; })
        : { commits: [commit(2, "快")], hasMore: false, uncommitted: false };
    const p = await mount({ filePath: "slow.md" });
    await p.update({ filePath: "fast.md" });
    expect(calls[0]!.signal!.aborted).toBe(true);
    await act(async () => release({ commits: [commit(1, "慢")], hasMore: false, uncommitted: false }));
    await settle();
    expect(p.host.textContent).toContain("快");
    expect(p.host.textContent).not.toContain("慢");
    await p.unmount();
  });

  test("without Git, a file or a selection the panel says what to do and asks for nothing", async () => {
    let init = 0;
    const p = await mount({ isGitRepo: false, onRequestInitGit: () => init++ });
    await p.click("初始化 Git");
    expect(init).toBe(1);
    await p.update({ filePath: "" });
    expect(p.host.textContent).toContain("打开文件后即可查看其历史");
    await p.update({ scope: "line" });
    expect(p.host.textContent).toContain("即可查看这些行的变更记录");
    expect(calls).toEqual([]);
    await p.unmount();
  });
});
