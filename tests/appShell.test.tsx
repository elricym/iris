import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import React, { act } from "react";
import { Window } from "happy-dom";
import type { FileNode } from "../src/mygo";

// The whole App over a small fake backend: these bugs live in how App wires
// the tree, the split view and the side panels together.
const saved = new Map<string, PropertyDescriptor | undefined>();
const define = (key: string, value: unknown) => {
  if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
};
const DOM_GLOBALS = [
  "document", "navigator", "localStorage", "Node", "Text", "Element", "HTMLElement", "HTMLDialogElement", "HTMLButtonElement", "HTMLInputElement",
  "HTMLIFrameElement", "HTMLTemplateElement", "SVGElement", "DOMParser", "NodeFilter", "DocumentFragment", "Range", "Selection", "Event", "CustomEvent",
  "KeyboardEvent", "MouseEvent", "PointerEvent", "FocusEvent", "DragEvent", "MutationObserver", "ResizeObserver", "IntersectionObserver", "CSS",
];

type Win = Window & typeof globalThis;
let win: Win;
let bodyWidth = 1000;
let App: typeof import("../src/App").App;
let handlers: Record<string, (...args: any[]) => unknown> = {};
let listings: { root: string; resolve: (nodes: FileNode[]) => void; reject: (err: Error) => void }[] = [];

const file = (path: string) => ({ name: path.split("/").pop()!, path, isDir: false, isMd: true, kind: "markdown" }) as FileNode;
const dir = (path: string, children: FileNode[]) => ({ name: path, path, isDir: true, isMd: false, children }) as FileNode;
const repoInfo = (path: string) => ({
  path, name: path.slice(1), isGitRepo: true, defaultBranch: "main", hasRemote: false, mainDirty: false, lastSync: {},
});

beforeAll(async () => {
  win = new Window({ url: "http://localhost/", width: 1280, height: 820 }) as unknown as Win;
  define("window", win);
  for (const key of DOM_GLOBALS) define(key, (win as unknown as Record<string, unknown>)[key]);
  for (const key of ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"] as const) define(key, (win[key] as Function).bind(win));
  define("IS_REACT_ACT_ENVIRONMENT", true);
  define("mygo", {
    platform: "darwin", windowId: 1, version: "0", locale: "zh-CN", dir: "ltr", windowActive: true, preferences: {},
    call: async (method: string, ...args: unknown[]) => handlers[method.split(".").pop()!]?.(...args) ?? null,
    callWith: async (method: string, args: unknown[]) => handlers[method.split(".").pop()!]?.(...args) ?? null,
    on: () => () => {},
    once: () => () => {},
  });
  const proto = win.HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.scrollIntoView = () => {};
  proto.setPointerCapture = () => {};
  proto.hasPointerCapture = () => false;
  // happy-dom has no layout: only the widths the right panel is measured by.
  proto.getBoundingClientRect = function (this: HTMLElement) {
    let width = 0;
    if (this.classList.contains("document-body")) width = bodyWidth;
    if (this.classList.contains("right-panel")) {
      const wanted = parseFloat(document.querySelector<HTMLElement>(".document-body")!.style.getPropertyValue("--right-panel-width")) || 336;
      width = Math.max(280, Math.min(wanted, 600, bodyWidth - 260));
    }
    return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 0, width, height: 0, toJSON() {} };
  };
  ({ App } = await import("../src/App"));
});
afterAll(async () => {
  await win.happyDOM.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

beforeEach(() => {
  localStorage.clear();
  bodyWidth = 1000;
  listings = [];
  handlers = {
    CheckEnv: () => ({ git: { available: true, path: "git" }, gh: { available: false }, ghAuth: false }),
    GetRecentRepos: () => [{ path: "/a", name: "a" }, { path: "/b", name: "b" }],
    TakePendingOpenFiles: () => [],
    OpenRepo: (path: string) => repoInfo(path),
    SyncRepo: (path: string) => repoInfo(path),
    ListTasks: () => [],
    ReconcileTasks: () => [],
    GetMainBranchStatus: () => ({ branch: "main", dirty: false, unpushedCount: 0, changedFiles: [] }),
    GetWorktreeStatuses: () => ({ items: [] }),
    StatFile: (_root: string, path: string) => ({ path, name: path, kind: "markdown", ext: ".md", size: 10, isBinary: false }),
    ReadFile: () => "# Title",
    ReadAnnotations: () => [],
    ListFiles: (root: string) => new Promise((resolve, reject) => listings.push({ root, resolve, reject })),
  };
});

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 15))));
async function list(root: string, nodes: FileNode[]) {
  const found = listings.filter((l) => l.root === root);
  listings = listings.filter((l) => l.root !== root);
  expect(found.length).toBeGreaterThan(0);
  await act(async () => found.forEach((l) => l.resolve(nodes)));
  await settle();
}
async function resize(width: number) {
  await act(async () => {
    win.happyDOM.setInnerWidth(width);
    win.dispatchEvent(new win.Event("resize"));
  });
}
async function start(width = 1280) {
  win.happyDOM.setInnerWidth(width);
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<App initialPlugins={{ notion: false, gdrive: false, ai: false, providers: ["claude"] }} />));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await settle();
}

const PANEL_TOGGLE = ".topbar [data-right-panel-toggle]";
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const named = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent!.includes(text));
const fire = (el: EventTarget | null | undefined, event: Event) => act(async () => void el!.dispatchEvent(event));
const click = (el: EventTarget | null | undefined) => fire(el, new MouseEvent("click", { bubbles: true, cancelable: true }));
const press = (key: string) => fire(window, new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }));
const tree = () => [...document.querySelectorAll(".tree-row")].map((el) => el.textContent);
const contextMenu = (name: string) => fire(named(".tree-row", name), new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));

async function switchToB() {
  await click($(".repo-switcher"));
  await click(named('.repo-menu [role="menuitem"]', "/b"));
  await settle();
}

test("while another knowledge base loads, the old tree takes no input and its late answer is dropped", async () => {
  await start();
  await list("/a", [dir("docs", [file("docs/only-a.md")]), file("a.md")]);
  expect(tree()).toEqual(["docs", "only-a.md", "a.md"]);

  // A menu opened on A's file, and a refresh of A that answers after the switch.
  await contextMenu("only-a.md");
  expect(named('[role="menuitem"]', "加入书签")).toBeDefined();
  await click($(".sync-status"));
  await settle();
  expect(listings.map((l) => l.root)).toContain("/a");
  const lateA = listings;
  listings = [];

  await contextMenu("only-a.md");
  await switchToB();
  expect(tree()).toContain("only-a.md"); // still on screen…
  expect($(".file-tree-root")!.inert).toBe(true); // …but only as a placeholder
  expect(named('[role="menuitem"]', "加入书签")).toBeUndefined();
  expect($<HTMLButtonElement>('button[aria-label="新建文件或文件夹"]')!.disabled).toBe(true);

  await list("/b", [file("b.md")]);
  expect(tree()).toEqual(["b.md"]);
  expect($(".file-tree-root")!.inert).toBe(false);

  await act(async () => lateA.forEach((l) => l.resolve([file("late-a.md")])));
  await settle();
  expect(tree()).toEqual(["b.md"]);
  expect($(".breadcrumb strong")!.textContent).toBe("b");
  expect(localStorage.getItem("iris.bookmarks.v1:/b")).toBeNull();
});

test("if the new listing fails, the old files do not stay behind", async () => {
  await start();
  await list("/a", [file("a.md")]);
  await switchToB();
  await act(async () => listings.forEach((l) => l.reject(new Error("denied"))));
  await settle();
  expect(tree()).toEqual([]);
  expect($(".file-tree-root")!.inert).toBe(false);
});

const splitSession = JSON.stringify({ "/a": { activeFile: "a.md", split: true, rightFile: "b.md", activePane: "left" } });

const paneContent = (side = "left") => $(`[data-pane-side="${side}"] .document-pane-content`)!;
const openFile = (name: string) => click(named(".tree-row", name));
const waitForHint = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 125))));

test("fast switches retain only an inert reader, leave the sibling live and drop stale responses", async () => {
  localStorage.setItem("iris:repo-sessions:v1", splitSession);
  const late = Promise.withResolvers<string>();
  const next = Promise.withResolvers<string>();
  const actions: string[] = [];
  handlers.ReadFile = (_root: string, path: string) => {
    if (path === "c.md") return late.promise;
    if (path === "d.md") return next.promise;
    return "# " + path + "\n\n[link](https://example.org)";
  };
  for (const method of ["WriteFile", "SaveAnnotations", "OpenExternalURL"]) handlers[method] = () => actions.push(method);
  await start();
  await list("/a", ["a.md", "b.md", "c.md", "d.md"].map(file));
  const original = paneContent().querySelector("article")!;
  const sibling = paneContent("right").querySelector("article")!;
  const workspace = $(".workspace-main.doc-enter");
  expect(workspace).toBeTruthy();
  await openFile("c.md");
  expect(original.isConnected).toBe(true);
  expect(paneContent().inert).toBe(true);
  expect(paneContent("right").inert).toBe(false);
  expect(sibling.isConnected).toBe(true);
  expect($('[data-pane-side="left"] [aria-label="编辑此文件"]')).toBeNull();
  expect($('[data-pane-side="right"] [aria-label="编辑此文件"]')).toBeTruthy();
  await click(original.querySelector("a"));
  await fire(original, new MouseEvent("dblclick", { bubbles: true }));
  await press("f");
  expect($(".doc-find-bar")).toBeNull();
  expect($(".pane-loading")).toBeNull();
  await openFile("d.md");
  await act(async () => late.reject(new Error("obsolete")));
  expect(listings).toHaveLength(0);
  expect(original.isConnected).toBe(true);
  expect($(".pane-loading")).toBeNull();
  await act(async () => next.resolve("# New"));
  expect(paneContent().textContent).toContain("New");
  expect(paneContent().inert).toBe(false);
  expect(original.isConnected).toBe(false);
  expect(sibling.isConnected).toBe(true);
  expect($(".workspace-main")).toBe(workspace);
  expect($(".document-pane .doc-enter")).toBeNull();
  await waitForHint();
  expect($(".pane-loading")).toBeNull();
  expect(actions).toEqual([]);
});

test("returning to the same path waits for a fresh read and a failed load clears the held reader", async () => {
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": { activeFile: "a.md" } }));
  await start();
  await list("/a", [file("a.md"), file("b.md")]);
  const b = Promise.withResolvers<string>();
  const a = Promise.withResolvers<string>();
  handlers.ReadFile = (_root: string, path: string) => path === "b.md" ? b.promise : a.promise;
  await openFile("b.md");
  await waitForHint();
  expect($(".pane-loading")?.textContent).toContain("正在读取文件");
  await openFile("a.md");
  expect($(".pane-loading")).toBeNull();
  expect(paneContent().inert).toBe(true);
  await act(async () => b.resolve("# Stale"));
  expect(paneContent().textContent).toContain("Title");
  await act(async () => a.reject(new Error("missing")));
  expect(paneContent().querySelector("article")).toBeNull();
  expect(paneContent().querySelector('[role="alert"]')?.textContent).toContain("missing");
  expect(listings.map(l => l.root)).toEqual(["/a"]);
  await waitForHint();
  expect($(".pane-loading")).toBeNull();
});

test("switching roots drops the previous reader even when the relative path is identical", async () => {
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": { activeFile: "same.md" }, "/b": { activeFile: "same.md" } }));
  const next = Promise.withResolvers<string>();
  handlers.ReadFile = (root: string) => root === "/a" ? "# Private A" : next.promise;
  await start();
  await list("/a", [file("same.md")]);
  expect(paneContent().textContent).toContain("Private A");
  await switchToB();
  expect(paneContent().querySelector("article")).toBeNull();
  expect(document.body.textContent).not.toContain("Private A");
  await list("/b", [file("same.md")]);
  await act(async () => next.resolve("# Public B"));
  expect(paneContent().textContent).toContain("Public B");
});

test("the lazy code viewer becomes interactive only for its own file and is never held", async () => {
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": { activeFile: "a.md" } }));
  const stat = handlers.StatFile!;
  handlers.StatFile = (root: string, path: string) => path === "code.txt"
    ? { path, kind: "code", size: 6, isBinary: false, ext: ".txt" } : stat(root, path);
  await start();
  await list("/a", [file("a.md"), file("code.txt")]);
  await openFile("code.txt");
  await act(async () => { await import("../src/components/CodeViewer"); });
  const editor = paneContent().querySelector(".cm-editor")!;
  expect(editor).toBeTruthy();
  expect(paneContent().inert).toBe(false);
  const { EditorView } = await import("@codemirror/view");
  const view = EditorView.findFromDOM(editor)!;
  const writes: string[][] = [];
  handlers.WriteFile = (...args: string[]) => writes.push(args);
  await act(async () => view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } }));
  const next = Promise.withResolvers<string>();
  handlers.ReadFile = () => next.promise;
  await openFile("a.md");
  expect(paneContent().querySelector(".cm-editor")).toBeNull();
  expect(writes).toEqual([["/a", "code.txt", "# Title!"]]);
  expect($(".pane-loading")).toBeNull();
  await act(async () => next.resolve("# Back"));
  expect(paneContent().textContent).toContain("Back");
});

test("a pending stat cannot start another read after the pane disappears", async () => {
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": { activeFile: "a.md" } }));
  const late = Promise.withResolvers<unknown>();
  const stat = handlers.StatFile!;
  const reads: string[] = [];
  handlers.StatFile = () => late.promise;
  handlers.ReadFile = (_root: string, path: string) => reads.push(path);
  await start();
  await list("/a", [file("a.md")]);
  await waitForHint();
  expect($(".pane-loading")).toBeTruthy();
  await unmount!();
  unmount = null;
  await act(async () => late.resolve(stat("/a", "a.md")));
  expect(reads).toEqual([]);
});

test("a reader with a media player is removed immediately", async () => {
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": { activeFile: "a.md" } }));
  const next = Promise.withResolvers<string>();
  handlers.GetFileURL = () => "http://localhost/sample.mp4";
  handlers.ReadFile = (_root: string, path: string) => path === "a.md" ? "![](sample.mp4)" : next.promise;
  await start();
  await list("/a", [file("a.md"), file("b.md")]);
  expect(paneContent().querySelector("video")).toBeTruthy();
  await openFile("b.md");
  expect(paneContent().querySelector("article")).toBeNull();
  await act(async () => next.resolve("# Next"));
  expect(paneContent().textContent).toContain("Next");
});

test("restoring a split session makes the same room as starting one", async () => {
  localStorage.setItem("iris:repo-sessions:v1", splitSession);
  await start(1024);
  await list("/a", [file("a.md"), file("b.md")]);
  expect(document.querySelectorAll(".document-pane")).toHaveLength(2);
  expect($(".right-panel")!.className).toContain("is-closed");
  await unmount!();

  localStorage.setItem("iris:repo-sessions:v1", splitSession);
  await start(1280);
  await list("/a", [file("a.md"), file("b.md")]);
  expect(document.querySelectorAll(".document-pane")).toHaveLength(2);
  expect($(".right-panel")!.className).toContain("is-open");
});

test("⌘N from the draft overview keeps the sidebar until the new file is named, then lays out again", async () => {
  await start(1280);
  await list("/a", [file("a.md")]);
  await click(named(".side-section-title", "草稿总览"));
  await settle();
  await resize(900);
  expect($(".sidebar")!.inert).toBe(false);

  await press("n");
  await settle();
  const input = $<HTMLInputElement>(".tree-inline-input")!;
  expect(input.closest("[inert]") === null).toBe(true);
  expect(document.activeElement === input).toBe(true);
  await resize(880);
  expect($(".sidebar")!.inert).toBe(false);

  await fire(input, new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect($(".tree-inline-input") === null).toBe(true);
  expect($(".sidebar")!.inert).toBe(true);
  await resize(1280);
  expect($(".sidebar")!.inert).toBe(false);
});

test("dragging the right panel back to its clamped start restores the saved width", async () => {
  localStorage.setItem("iris:right-panel-width:v2", "500");
  bodyWidth = 700;
  await start();
  await list("/a", [file("a.md")]);
  const width = () => $(".document-body")!.style.getPropertyValue("--right-panel-width");
  const resizer = $(".right-panel-resizer")!;
  const pointer = (type: string, clientX: number) => fire(resizer, new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX }));

  await pointer("pointerdown", 260);
  await pointer("pointermove", 320);
  expect(width()).toBe("380px");
  await pointer("pointermove", 260);
  expect(width()).toBe("440px");
  await pointer("pointerup", 260);
  expect(width()).toBe("500px");
  expect(localStorage.getItem("iris:right-panel-width:v2")).toBe("500");

  // A real change is still saved.
  await pointer("pointerdown", 260);
  await pointer("pointermove", 320);
  await pointer("pointerup", 320);
  expect(width()).toBe("380px");
  expect(localStorage.getItem("iris:right-panel-width:v2")).toBe("380");
});

test("the file menu offers bookmarks and history; closing the panel returns the focus to its button", async () => {
  handlers.GetFileHistory = () => ({ commits: [], hasMore: false, uncommitted: false });
  await start(1280);
  await list("/a", [file("a.md"), file("b.md")]);
  await contextMenu("b.md");
  expect(named('[role="menuitem"]', "加入书签")).toBeDefined();
  await click(named('[role="menuitem"]', "查看文件历史"));
  await settle();
  expect($('[data-tab="history"]')!.getAttribute("aria-selected")).toBe("true");
  expect($(".hist-target")!.textContent).toContain("b.md");

  $('[data-tab="history"]')!.focus();
  await click($(PANEL_TOGGLE));
  expect($(".right-panel")!.className).toContain("is-closed");
  expect(document.activeElement === $(PANEL_TOGGLE)).toBe(true);
});

test("in a narrow window the panel makes room and switching tabs moves nothing", async () => {
  handlers.GetFileHistory = () => ({ commits: [], hasMore: false, uncommitted: false });
  await start(900);
  await list("/a", [file("a.md")]);
  expect($(".sidebar")!.inert).toBe(false);
  await click($(PANEL_TOGGLE));
  expect($(".sidebar")!.inert).toBe(true);
  await click($('[data-tab="history"]'));
  expect($(".sidebar")!.inert).toBe(true);
  await click($(PANEL_TOGGLE));
  expect($(".sidebar")!.inert).toBe(false);
});

test("drafts share the section header: the chevron folds them, the title opens the overview", async () => {
  handlers.ListTasks = () => [{ id: "t1", title: "改路线图", owner: "iris", status: "draft", branch: "task/1", baseBranch: "main", worktreePath: "/w/1", changedFiles: [], createdAt: new Date().toISOString() }];
  await start();
  await list("/a", [file("a.md")]);
  const drafts = $("#recent-drafts")!;
  const header = drafts.previousElementSibling as HTMLElement;
  expect(header.className).toContain("side-section-header");
  expect(drafts.textContent).toContain("改路线图");
  expect(drafts.closest(".sidebar-scroll") === null).toBe(false);

  await click(header.querySelector('[aria-label="收起最近草稿"]'));
  expect(drafts.hidden).toBe(true);
  expect(header.className).not.toContain("is-active");
  await click(header.querySelector(".side-section-title"));
  await settle();
  expect(header.className).toContain("is-active");
  expect(drafts.hidden).toBe(true);
});

const draft = {
  id: "t1", title: "路线图草稿", owner: "user", status: "draft", branch: "task/1",
  baseBranch: "main", worktreePath: "/w/1", changedFiles: [], createdAt: "2026-01-01",
};
const savedSplit = { activeFile: "a.md", split: true, rightFile: "b.md", activePane: "right" };
const savedA = () => JSON.parse(localStorage.getItem("iris:repo-sessions:v1")!)["/a"];

function delayTasks() {
  const pending = Promise.withResolvers<(typeof draft)[]>();
  const requests: string[] = [];
  const reads: string[] = [];
  handlers.ListTasks = (root: string) => {
    requests.push(root);
    return pending.promise;
  };
  handlers.ReadFile = (root: string, path: string) => {
    reads.push(root + "/" + path);
    return "# Title";
  };
  return { ...pending, requests, reads };
}

test("main restores both documents before listing drafts and ignores an older list after creation", async () => {
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": savedSplit }));
  const startup = delayTasks();
  await start();
  expect(startup.requests).toEqual(["/a"]);
  await list("/a", [file("a.md"), file("b.md")]);
  expect(startup.reads).toContain("/a/a.md");
  expect(startup.reads).toContain("/a/b.md");
  expect([...document.querySelectorAll(".markdown-prose")].map((el) => el.textContent?.trim())).toEqual(["Title", "Title"]);
  expect(savedA()).toEqual({ ...savedSplit, taskId: null });

  handlers.CreateTask = () => draft;
  handlers.ListTasks = () => [draft];
  await click(named(".topbar button", "新建草稿"));
  await settle();
  await list("/w/1", [file("a.md"), file("b.md")]);
  await act(async () => startup.resolve([]));
  expect($("#recent-drafts")!.textContent).toContain(draft.title);
  expect(savedA()).toEqual({ ...savedSplit, taskId: draft.id });
  expect(listings).toHaveLength(0); // the active root never jumped back to main
});

test("an explicit file bypasses the saved draft and late tasks only fill the sidebar", async () => {
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": { ...savedSplit, taskId: draft.id } }));
  handlers.TakePendingOpenFiles = () => ["/a/open.md"];
  handlers.ResolveExternalOpenTarget = () => ({ kind: "repo", repoPath: "/a", relPath: "open.md" });
  const startup = delayTasks();
  await start();
  await list("/a", [file("open.md"), file("next.md")]);
  expect(startup.reads).toEqual(["/a/open.md"]);
  expect($(".markdown-prose")?.textContent).toContain("Title");
  expect(document.querySelectorAll(".document-pane")).toHaveLength(1);
  await click(named(".tree-row", "next.md"));
  await act(async () => startup.resolve([draft]));
  expect($("#recent-drafts")!.textContent).toContain(draft.title);
  expect(savedA()).toEqual({ activeFile: "next.md", taskId: null });
});

test("a saved draft waits for a verified worktree without reading or persisting main", async () => {
  const session = { ...savedSplit, taskId: draft.id };
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": session }));
  const startup = delayTasks();
  await start();
  expect(listings).toHaveLength(0);
  expect(startup.reads).toHaveLength(0);
  expect(savedA()).toEqual(session);
  await act(async () => startup.resolve([draft]));
  await list("/w/1", [file("a.md"), file("b.md")]);
  expect(startup.requests).toEqual(["/a"]);
  expect(startup.reads.sort()).toEqual(["/w/1/a.md", "/w/1/b.md"]);
  expect(savedA()).toEqual(session);
});

test.each(["timeout", "invalid path"])("failed draft verification (%s) preserves the session for retry", async (reason) => {
  const session = { ...savedSplit, taskId: draft.id };
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": session }));
  const startup = delayTasks();
  await start();
  await act(async () => {
    if (reason === "timeout") startup.reject(new Error("timeout"));
    else startup.resolve([{ ...draft, worktreePath: "" }]);
  });
  expect(listings).toHaveLength(0);
  expect(startup.reads).toHaveLength(0);
  expect(savedA()).toEqual(session);
  expect($(".toast-error")?.textContent).toContain("无法打开文件夹");

  handlers.ListTasks = () => [draft];
  await click(named(".recent-row", "/a"));
  await list("/w/1", [file("a.md"), file("b.md")]);
  expect(startup.reads.sort()).toEqual(["/w/1/a.md", "/w/1/b.md"]);
  expect(savedA()).toEqual(session);
});

test("a confirmed missing draft falls back to main with the same split", async () => {
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": { ...savedSplit, taskId: draft.id } }));
  const startup = delayTasks();
  await start();
  await act(async () => startup.resolve([]));
  await list("/a", [file("a.md"), file("b.md")]);
  expect(savedA()).toEqual({ ...savedSplit, taskId: null });
});

test("a failed initial task list leaves the main document usable", async () => {
  const startup = delayTasks();
  await start();
  await list("/a", [file("a.md"), file("b.md")]);
  await act(async () => startup.reject(new Error("timeout")));
  await click(named(".tree-row", "b.md"));
  expect(savedA()).toEqual({ activeFile: "b.md", taskId: null });
});

test("a late list from the previous repository cannot populate the current sidebar", async () => {
  const startup = delayTasks();
  await start();
  handlers.ListTasks = () => [];
  await switchToB();
  await list("/b", [file("b.md")]);
  await act(async () => startup.resolve([draft]));
  expect($(".sidebar")!.textContent).not.toContain(draft.title);
});

test("closing and reopening the same path invalidates even a late reconciliation", async () => {
  const sync = Promise.withResolvers<(typeof draft)[]>();
  let started = false;
  handlers.OpenRepo = (path: string) => ({ ...repoInfo(path), hasRemote: true });
  handlers.ReconcileTasks = () => { started = true; return sync.promise; };
  await start();
  expect(started).toBe(true);
  await click($(".repo-switcher"));
  await click(named('.repo-menu [role="menuitem"]', "关闭知识库"));
  handlers.OpenRepo = repoInfo;
  await click(named(".recent-row", "/a"));
  await act(async () => sync.resolve([draft]));
  expect($(".repo-switcher")).toBeTruthy();
  expect($(".sidebar")!.textContent).not.toContain(draft.title);
});

test("remote reconciliation wins over an older startup list", async () => {
  const startup = delayTasks();
  handlers.OpenRepo = (path: string) => ({ ...repoInfo(path), hasRemote: true });
  handlers.ReconcileTasks = () => [draft];
  await start();
  expect($("#recent-drafts")!.textContent).toContain(draft.title);
  await act(async () => startup.resolve([]));
  expect($("#recent-drafts")!.textContent).toContain(draft.title);
});

test("plain folders do not request worktrees, even with a saved draft", async () => {
  localStorage.setItem("iris:repo-sessions:v1", JSON.stringify({ "/a": { activeFile: "a.md", taskId: draft.id } }));
  handlers.OpenRepo = (path: string) => ({ ...repoInfo(path), isGitRepo: false });
  const startup = delayTasks();
  await start();
  expect(startup.requests).toHaveLength(0);
  expect(startup.reads).toEqual(["/a/a.md"]);
  expect(savedA()).toEqual({ activeFile: "a.md", taskId: null });
});

test("the status bar says where you are and what changed, and speaks up only when there is news", async () => {
  await start();
  await list("/a", [file("a.md")]);
  const bar = $(".status-bar")!;
  expect(bar.textContent).toContain("主分支 (main)");
  expect(bar.textContent).not.toContain("个变更");
  expect(bar.querySelector('[aria-label="应用设置"]')).toBeTruthy();
  expect($(".sync-status")!.textContent).toBe("");
  await unmount!();

  handlers.GetMainBranchStatus = () => ({ branch: "main", dirty: true, unpushedCount: 3, changedFiles: [{ path: "a.md", status: "M" }] });
  await start();
  await list("/a", [file("a.md")]);
  expect($(".status-bar")!.textContent).toContain("1 个变更");
  expect($(".status-bar")!.textContent).toContain("3 个提交待推送");
  expect(named(".topbar button", "提交…")).toBeDefined();
  await click(named(".status-bar button", "个提交待推送"));
  await settle();
  expect($('[data-tab="submit"]')!.getAttribute("aria-selected")).toBe("true");
});

test("bookmarks and split view live in the top bar's more menu", async () => {
  await start();
  await list("/a", [file("a.md")]);
  await openFile("a.md");
  await settle();
  const more = () => click($('.topbar [aria-label="更多操作"]'));
  await more();
  await click(named('[role="menuitem"]', "添加书签"));
  expect(localStorage.getItem("iris.bookmarks.v1:/a")).toContain("a.md");
  await more();
  expect(named('[role="menuitem"]', "取消书签")).toBeDefined();
  await click(named('[role="menuitem"]', "分栏视图"));
  await settle();
  expect(document.querySelectorAll(".document-pane")).toHaveLength(2);
});
