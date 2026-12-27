import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { act, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import type { FileNode, GDriveSidebarState, NotionNode, NotionSidebarState } from "../src/mygo";
import { BookmarkSection } from "../src/components/BookmarkSection";
import { FileTreeSection } from "../src/components/FileTreeSection";
import { GDriveSidebarTree } from "../src/components/GDriveSidebarTree";
import { NotionSidebarTree } from "../src/components/NotionSidebarTree";
import { ConnectSourcesRow } from "../src/components/SourceSection";
import { SIDEBAR_SECTIONS_KEY, loadSidebarSections, saveSidebarSections } from "../src/lib/sidebarSections";
import {
  hidingDir,
  initialTreeExpansion,
  isDirExpanded,
  parentDirsOf,
  setDirsExpanded,
  toggleAllAction,
  toggleAllDirs,
} from "../src/lib/treeExpansion";

const DOM_GLOBALS = ["window", "document", "navigator", "localStorage", "Node", "Element", "HTMLElement", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent"];
const saved: Record<string, unknown> = {};
let win: Window;
let scrolled: string[] = [];
beforeAll(() => {
  win = new Window({ url: "http://localhost/" });
  for (const key of DOM_GLOBALS) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
    const value = key === "window" ? win : (win as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (win.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = function (this: HTMLElement) {
    scrolled.push(this.textContent ?? "");
  };
});
afterAll(() => {
  for (const key of DOM_GLOBALS) Object.defineProperty(globalThis, key, { value: saved[key], configurable: true, writable: true });
  delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  void win.happyDOM.close();
});
beforeEach(() => {
  scrolled = [];
  localStorage.clear();
});

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

async function mount(node: React.ReactElement) {
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return { host, render: (next: React.ReactElement) => act(async () => root.render(next)) };
}

const click = (el: Element | null | undefined, init: MouseEventInit = {}) =>
  act(async () => void el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init })));
const button = (name: string, scope: ParentNode = document) =>
  scope.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const menuItem = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find((b) => b.textContent!.includes(text));

const noop = () => {};
const file = (path: string): FileNode => ({ name: path.split("/").pop()!, path, isDir: false, isMd: true, kind: "markdown" }) as FileNode;
const dir = (path: string, children: FileNode[]): FileNode => ({ name: path.split("/").pop()!, path, isDir: true, isMd: false, children }) as FileNode;
const TREE = [
  dir("docs", [dir("docs/api", [file("docs/api/v1.md")]), file("docs/guide.md")]),
  dir("notes", [file("notes/todo.md")]),
  file("README.md"),
];
const flat = (count: number) => [dir("docs", Array.from({ length: count - 1 }, (_, i) => file(`docs/${i}.md`)))];

describe("section state", () => {
  const store = (initial: Record<string, string> = {}) => {
    const data = new Map(Object.entries(initial));
    return {
      data,
      get: () => ({
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
        removeItem: (k: string) => void data.delete(k),
      }),
    };
  };

  test("every section is remembered and defaults to open", () => {
    const s = store();
    const all = { drafts: true, bookmarks: true, files: true, notion: true, gdrive: true };
    expect(loadSidebarSections(s.get)).toEqual(all);
    saveSidebarSections({ ...all, files: false, drafts: false }, s.get);
    expect(loadSidebarSections(s.get)).toEqual({ ...all, files: false, drafts: false });
    s.data.set(SIDEBAR_SECTIONS_KEY, '{"files":"no","bookmarks":false}');
    expect(loadSidebarSections(s.get)).toEqual({ ...all, bookmarks: false });
    s.data.set(SIDEBAR_SECTIONS_KEY, "{broken");
    expect(loadSidebarSections(s.get)).toEqual(all);
    expect(loadSidebarSections(() => { throw new Error("blocked"); })).toEqual(all);
  });

  test("the old Notion and Google Drive keys move over once", () => {
    const s = store({ "iris:notion-section-open:v1": "0", "iris:gdrive-section-open:v1": "1" });
    expect(loadSidebarSections(s.get)).toMatchObject({ notion: false, gdrive: true });
    expect([...s.data.keys()]).toEqual([SIDEBAR_SECTIONS_KEY]);
    expect(loadSidebarSections(s.get).notion).toBe(false);
    // A newer choice wins over a leftover old key.
    s.data.set(SIDEBAR_SECTIONS_KEY, '{"notion":true}');
    s.data.set("iris:notion-section-open:v1", "0");
    expect(loadSidebarSections(s.get).notion).toBe(true);
  });
});

describe("folder states", () => {
  test("80 nodes start open, 81 closed", () => {
    expect(initialTreeExpansion(flat(80)).base).toBe("expanded");
    expect(initialTreeExpansion(flat(81)).base).toBe("collapsed");
  });

  test("collapse all covers folders nobody touched, and restores the previous state", () => {
    const start = setDirsExpanded(initialTreeExpansion(TREE), ["notes"], false);
    expect(toggleAllAction(start, TREE)).toBe("collapse");
    const closed = toggleAllDirs(start, TREE);
    for (const d of ["docs", "docs/api", "notes"]) expect(isDirExpanded(closed, d)).toBe(false);
    expect(toggleAllAction(closed, TREE)).toBe("restore");
    const back = toggleAllDirs(closed, TREE);
    expect(["docs", "docs/api", "notes"].map((d) => isDirExpanded(back, d))).toEqual([true, true, false]);
    expect(back.snapshot).toBeNull();
    // Opening one folder makes it "collapse" again.
    expect(toggleAllAction(setDirsExpanded(closed, ["docs"], true), TREE)).toBe("collapse");
    // Nothing to restore, or no folders at all.
    expect(toggleAllAction(initialTreeExpansion(flat(200)), flat(200))).toBeNull();
    expect(toggleAllAction(start, [file("a.md")])).toBeNull();
  });

  test("paths, and folders named like object members", () => {
    expect(parentDirsOf("a/b/c.md")).toEqual(["a", "a/b"]);
    expect(parentDirsOf("c.md")).toEqual([]);
    expect(hidingDir((d) => d === "a", "a/b/c.md")).toBe("a/b");
    expect(hidingDir(() => true, "a/b/c.md")).toBeNull();
    expect(isDirExpanded({ base: "collapsed", overrides: {} }, "constructor")).toBe(false);
  });
});

type SectionProps = Partial<Parameters<typeof FileTreeSection>[0]>;
function Files(props: SectionProps) {
  const [open, setOpen] = useState(true);
  return (
    <FileTreeSection detail="主分支" open={open} onOpenChange={setOpen} rootDir="/repo" nodes={TREE} activePath="" changedPaths={new Set()}
      inlineCreate={null} onSelect={noop} onRequestCreate={noop} onSubmitInlineCreate={async () => {}} onCancelInlineCreate={noop} {...props} />
  );
}
const rows = (host: Element) => [...host.querySelectorAll(".tree-row")].map((r) => r.textContent);
const row = (host: Element, name: string) => [...host.querySelectorAll<HTMLElement>(".tree-row")].find((r) => r.textContent === name);

describe("the file tree section", () => {
  test("collapsing the section keeps the tree mounted with its folder states", async () => {
    const { host } = await mount(<Files />);
    await click(row(host, "docs"));
    const before = rows(host);
    const toggle = host.querySelector<HTMLButtonElement>(".side-section-toggle")!;
    const body = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(body.hidden).toBe(true);
    expect(rows(host)).toEqual(before);
    await click(toggle);
    expect(body.hidden).toBe(false);
    expect(rows(host)).toEqual(before);
  });

  test("the header folds every folder and brings them back", async () => {
    const { host } = await mount(<Files />);
    const all = rows(host);
    await click(button("折叠全部子目录"));
    expect(rows(host)).toEqual(["docs", "notes", "README.md"]);
    await click(button("恢复展开"));
    expect(rows(host)).toEqual(all);
  });

  test("⌥ click folds or unfolds a whole subtree", async () => {
    const { host } = await mount(<Files />);
    await click(row(host, "docs"), { altKey: true });
    await click(row(host, "docs"));
    expect(rows(host)).toEqual(["docs", "api", "guide.md", "notes", "todo.md", "README.md"]);
    await click(row(host, "docs"));
    await click(row(host, "docs"), { altKey: true });
    expect(rows(host)).toContain("v1.md");
  });

  test("growing from 80 to 81 nodes closes nothing", async () => {
    const { host, render } = await mount(<Files nodes={flat(80)} />);
    expect(rows(host)).toHaveLength(80);
    await render(<Files nodes={flat(81)} />);
    expect(rows(host)).toHaveLength(81);
  });

  test("roots keep separate folder states", async () => {
    const { host, render } = await mount(<Files />);
    await click(row(host, "notes"));
    await render(<Files rootDir="/draft" />);
    expect(rows(host)).toContain("todo.md");
    await render(<Files />);
    expect(rows(host)).not.toContain("todo.md");
  });

  test("a file opened elsewhere is revealed and scrolled to; a folder closed over it stays closed", async () => {
    const { host, render } = await mount(<Files />);
    await click(button("折叠全部子目录"));
    await render(<Files activePath="docs/api/v1.md" />);
    expect(row(host, "v1.md")!.className).toContain("active");
    expect(scrolled).toEqual(["v1.md"]);

    await click(row(host, "docs"));
    expect(row(host, "v1.md")).toBeUndefined();
    expect(row(host, "docs")!.className).toContain("contains-active");
    // A reload, or coming back from a Notion page, is not opening the file again.
    await render(<Files activePath="docs/api/v1.md" nodes={[...TREE]} />);
    await render(<Files activePath="" />);
    await render(<Files activePath="docs/api/v1.md" />);
    expect(row(host, "v1.md")).toBeUndefined();
    expect(scrolled).toHaveLength(1);
    // Another file is.
    await render(<Files activePath="docs/guide.md" />);
    expect(row(host, "guide.md")!.className).toContain("active");
  });

  test("a new file is scrolled to once it has been listed", async () => {
    const { render } = await mount(<Files activePath="notes/new.md" />);
    expect(scrolled).toEqual([]);
    await render(<Files activePath="notes/new.md" nodes={[...TREE, dir("notes", [file("notes/new.md")])].filter((n, i) => i !== 1)} />);
    expect(scrolled).toEqual(["new.md"]);
  });

  test("the + menu creates files and folders at the root", async () => {
    const asked: string[] = [];
    await mount(<Files onRequestCreate={(kind, parent) => asked.push(`${kind}:${parent}`)} />);
    await click(button("新建文件或文件夹"));
    await click(menuItem("新建文件夹"));
    await click(button("新建文件或文件夹"));
    await click(menuItem("⌘N"));
    expect(asked).toEqual(["folder:", "file:"]);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  test("a collapsed section still tells how many files are selected", () => {
    const html = (open: boolean) => renderToStaticMarkup(<Files open={open} selectedPaths={["docs/guide.md", "README.md"]} />);
    expect(html(false)).toContain("已选 2");
    expect(html(true)).not.toContain("已选 2");
  });

  test("the context menu bookmarks files, not folders", async () => {
    const toggled: string[] = [];
    const { host } = await mount(<Files bookmarkedPaths={new Set(["README.md"])} onToggleBookmark={(p) => toggled.push(p)} />);
    const menuFor = (name: string) =>
      act(async () => void row(host, name)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    await menuFor("README.md");
    await click(menuItem("移除书签"));
    await menuFor("guide.md");
    await click(menuItem("加入书签"));
    expect(toggled).toEqual(["README.md", "docs/guide.md"]);
    await menuFor("docs");
    expect(menuItem("书签")).toBeUndefined();
  });
});

describe("bookmarks", () => {
  test("one line each, with the folder only for files sharing a name", async () => {
    const removed: string[] = [];
    const { host } = await mount(
      <BookmarkSection root="/repo" bookmarks={["a/index.md", "b/index.md", "docs/guide.md"]} folders={[]} activePath="" dropTarget={null} open
        onOpenChange={noop} onSelect={noop} onBookmarkPointerDown={noop} onRemove={(p) => removed.push(p)} onChanged={noop} />
    );
    expect([...host.querySelectorAll("small")].map((el) => el.textContent)).toEqual(["a", "b"]);
    expect(host.querySelectorAll(".bookmark-row .icon-btn")).toHaveLength(3);
    await click(button("书签 docs/guide.md 的操作"));
    expect(menuItem("未分类")).toBeDefined();
    await click(menuItem("移除书签"));
    expect(removed).toEqual(["docs/guide.md"]);
  });
});

const id = (n: number) => n.toString(16).padStart(32, "0");
const page = (n: number, title: string, extra: Partial<NotionNode> = {}): NotionNode => ({
  id: id(n), title, kind: "page", hasChildren: false, childrenLoaded: true, childIds: [], cached: true, url: "", ...extra,
});
const notion = (extra: Partial<NotionSidebarState> = {}): NotionSidebarState => ({
  connected: true, syncing: false, rootsLoaded: true, rootIds: [id(1)], mounts: [{ id: id(1), kind: "page" }], intervalMinutes: 15,
  nodes: { [id(1)]: page(1, "Product", { childIds: [id(2)] }), [id(2)]: page(2, "Roadmap", { parentId: id(1) }) },
  ...extra,
});

describe("external sources", () => {
  const notionTree = (state: NotionSidebarState, activeId: string | null) => (
    <NotionSidebarTree state={state} activeId={activeId} open onOpenChange={noop} onOpenPage={noop} onExpand={async () => {}} onSync={noop}
      onOpenSettings={noop} onOpenPicker={noop} onUnmount={noop} />
  );

  test("the open Notion page's parent can be closed and stays closed through a sync", async () => {
    const { host, render } = await mount(notionTree(notion(), id(2)));
    expect(host.textContent).toContain("Roadmap");
    await click(button("折叠 Product"));
    expect(host.textContent).not.toContain("Roadmap");
    await render(notionTree(notion({ lastSyncedAt: new Date().toISOString() }), id(2)));
    expect(host.textContent).not.toContain("Roadmap");
    // Opening it again reveals it again.
    await render(notionTree(notion(), null));
    await render(notionTree(notion(), id(2)));
    expect(host.textContent).toContain("Roadmap");
  });

  test("a page known only later is revealed then", async () => {
    const { host, render } = await mount(notionTree(notion({ nodes: {} }), id(2)));
    await render(notionTree(notion(), id(2)));
    expect(host.textContent).toContain("Roadmap");
  });

  test("the open Google Drive file's folder stays closed through a sync too", async () => {
    const folder = "1Folder_abcdefgh", doc = "1Doc_abcdefghijk";
    const drive = () => ({
      connected: true, syncing: false, rootsLoaded: true, rootIds: [folder], mounts: [{ id: folder, kind: "folder", title: "Specs" }], intervalMinutes: 15,
      nodes: {
        [folder]: { id: folder, title: "Specs", kind: "folder", hasChildren: true, childrenLoaded: true, childIds: [doc] },
        [doc]: { id: doc, title: "RFC", kind: "doc", parentId: folder, hasChildren: false, childrenLoaded: true },
      },
    }) as unknown as GDriveSidebarState;
    const tree = () => (
      <GDriveSidebarTree state={drive()} activeId={doc} open onOpenChange={noop} onOpenFile={noop} onExpand={async () => {}} onSync={noop}
        onOpenSettings={noop} onPickFiles={noop} onOpenPicker={noop} onUnmount={noop} />
    );
    const { host, render } = await mount(tree());
    expect(host.textContent).toContain("RFC");
    await click(button("折叠 Specs"));
    await render(tree());
    expect(host.textContent).not.toContain("RFC");
  });

  test("the source menu holds sync, its time, settings and collapse all", async () => {
    const { host } = await mount(notionTree(notion(), id(2)));
    await click(button("Notion 的操作"));
    expect(document.querySelector('[role="menu"]')!.textContent).toContain("尚未同步");
    expect(menuItem("立即同步")!.disabled).toBe(false);
    expect(menuItem("Notion 连接与同步设置")).toBeDefined();
    await click(menuItem("折叠全部已展开节点"));
    expect(host.textContent).not.toContain("Roadmap");
  });

  test("a source folds like any other section, under the same header", async () => {
    const states: boolean[] = [];
    const { host } = await mount(
      <NotionSidebarTree state={notion({ workspaceName: "Acme" })} activeId={null} open onOpenChange={(open) => states.push(open)} onOpenPage={noop}
        onExpand={async () => {}} onSync={noop} onOpenSettings={noop} onOpenPicker={noop} onUnmount={noop} />
    );
    const toggle = host.querySelector<HTMLButtonElement>(".side-section-toggle")!;
    expect(toggle.textContent).toBe("Notion · Acme");
    expect(toggle.querySelector(".side-section-detail")!.textContent).toBe(" · Acme");
    await click(toggle);
    expect(states).toEqual([false]);
  });

  test("one row offers to connect, only once every enabled source is known to be disconnected", () => {
    const row = (...connected: (boolean | null)[]) =>
      renderToStaticMarkup(<ConnectSourcesRow sources={connected.map((c, i) => ({ name: ["Notion", "Google Drive"][i]!, connected: c }))} onConnect={noop} />);
    expect(row()).toBe("");
    expect(row(null)).toBe("");
    expect(row(false, null)).toBe("");
    expect(row(true, false)).toBe("");
    expect(row(false, false)).toContain("连接 Notion / Google Drive…");
  });
});

describe("the shared grid", () => {
  const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");

  test("rows only tell their depth; the stylesheet does the indenting", async () => {
    const { host } = await mount(<Files />);
    expect(row(host, "docs")!.style.getPropertyValue("--depth")).toBe("0");
    expect(row(host, "guide.md")!.style.getPropertyValue("--depth")).toBe("1");
    expect(row(host, "guide.md")!.style.paddingLeft).toBe("");
  });

  test("the sidebar scrolls as one: no section scrolls or caps its own height", () => {
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector]) => /\.(side-section|notion-tree\b|file-tree-root)/.test(selector!));
    expect(rules.length).toBeGreaterThan(10);
    for (const [, , body] of rules) expect(body).not.toMatch(/overflow(-y)?:\s*(auto|scroll)|max-height/);
    expect(css).not.toContain("sidebar-dock");
  });
});
