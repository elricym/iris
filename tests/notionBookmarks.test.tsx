import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { NotionNode, NotionSidebarState } from "../src/mygo";
import { setLocale } from "../src/i18n";
import { BookmarkSection, openBookmark } from "../src/components/BookmarkSection";
import { NotionPageView } from "../src/components/NotionPageView";
import { NotionSidebarTree, rowActions } from "../src/components/NotionSidebarTree";
import {
  canonicalNotionId,
  describeNotionBookmark,
  notionBookmarkKey,
  notionBookmarkProblem,
  notionTopbarBookmark,
  parseNotionBookmark,
} from "../src/lib/notionBookmarks";
import { BookmarkToggle } from "../src/components/BookmarkToggle";
import { readingStore, type BookmarkFolder } from "../src/lib/reading";

afterEach(() => setLocale("zh-CN"));

const id = (n: number) => n.toString(16).padStart(32, "0");
const dashed = (raw: string) => `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;

function fixture() {
  const data = new Map<string, string>();
  const storage = () => ({
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
  });
  return { data, store: readingStore(storage), reload: () => readingStore(storage) };
}

const node = (n: number, title: string, extra: Partial<NotionNode> = {}): NotionNode => ({
  id: id(n),
  title,
  kind: "page",
  hasChildren: false,
  childrenLoaded: true,
  cached: true,
  ...extra,
});

function sidebar(extra: Partial<NotionSidebarState> = {}, nodes: NotionNode[] = [node(1, "Roadmap")]): NotionSidebarState {
  return {
    connected: true,
    scopeKey: "scope-a",
    syncing: false,
    rootsLoaded: true,
    rootIds: nodes.map((n) => n.id),
    mounts: [],
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    intervalMinutes: 15,
    workspaceName: "Acme",
    ...extra,
  };
}

test("Notion bookmark keys are canonical, round-trip and never look like file paths", () => {
  const raw = id(42);
  expect(notionBookmarkKey(raw)).toBe(`notion:${raw}`);
  expect(notionBookmarkKey(dashed(raw).toUpperCase())).toBe(`notion:${raw}`);
  expect(parseNotionBookmark(notionBookmarkKey(raw))).toBe(raw);
  expect(notionBookmarkKey("not-an-id")).toBe("");
  expect(canonicalNotionId("  ")).toBeNull();
  for (const path of ["docs/notion.md", "notion:short", "notion:" + raw + "/x.md", "notes/notion:" + raw]) {
    expect(parseNotionBookmark(path)).toBeNull();
  }
});

test("Notion bookmarks share the bookmark list and folders with files, per worktree", () => {
  const { store, reload } = fixture();
  const key = notionBookmarkKey(id(1));
  store.toggle("main", "docs/a.md");
  store.toggle("main", key);
  expect(reload().bookmarks("main")).toEqual([key, "docs/a.md"]);
  expect(store.bookmarks("draft")).toEqual([]);

  expect(store.createFolder("main", "Research")).toBe(true);
  expect(store.canFile("main", key, "Research")).toBe(true);
  store.moveToFolder("main", key, "Research");
  expect(reload().folders("main")).toEqual([{ name: "Research", paths: [key] }]);
  expect(store.canFile("main", key, "Research")).toBe(false);

  expect(store.renameFolder("main", "Research", "Reading")).toBe(true);
  expect(reload().folders("main")[0]).toEqual({ name: "Reading", paths: [key] });
  store.moveToFolder("main", key, null);
  expect(reload().folders("main")[0]?.paths).toEqual([]);
  store.moveToFolder("main", key, "Reading");
  store.deleteFolder("main", "Reading");
  // Deleting the folder keeps the bookmark.
  expect(reload().bookmarks("main")).toContain(key);

  store.moveToFolder("main", key, null);
  store.createFolder("main", "Later");
  store.moveToFolder("main", key, "Later");
  store.toggle("main", key);
  expect(reload().bookmarks("main")).toEqual(["docs/a.md"]);
  expect(reload().folders("main")[0]?.paths).toEqual([]);
});

test("old file-only bookmark data loads unchanged next to Notion entries", () => {
  const { data, reload } = fixture();
  data.set("iris.bookmarks.v1:main", JSON.stringify(["a.md", "b/c.md", "", 3, "a.md"]));
  data.set("iris.bookmarkFolders.v1:main", JSON.stringify([{ name: "Old", paths: ["b/c.md"] }]));
  const store = reload();
  expect(store.bookmarks("main")).toEqual(["a.md", "b/c.md"]);
  store.toggle("main", notionBookmarkKey(id(7)));
  expect(reload().bookmarks("main")).toEqual([`notion:${id(7)}`, "a.md", "b/c.md"]);
  expect(reload().folders("main")).toEqual([{ name: "Old", paths: ["b/c.md"] }]);
});

test("remembered titles stand in until the sidebar knows the page, never the raw id", () => {
  const { store, reload } = fixture();
  expect(store.rememberNotionTitle(id(9), "  Q1 Plan ", "scope-a")).toBe(true);
  expect(store.rememberNotionTitle(id(9), "Q1 Plan", "scope-a")).toBe(false);
  expect(store.rememberNotionTitle("bad", "x")).toBe(false);
  expect(store.rememberNotionTitle(id(9), "   ")).toBe(false);
  expect(reload().notionTitle(id(9))).toEqual({ title: "Q1 Plan", scope: "scope-a" });

  const loaded = describeNotionBookmark(id(9), sidebar(), reload().notionTitle(id(9)));
  expect(loaded).toMatchObject({ title: "Q1 Plan", status: "ok", hint: "Notion · Acme" });
  const unknown = describeNotionBookmark(id(10), sidebar(), null);
  expect(unknown.title).toBe("Notion 页面");
  expect(unknown.title).not.toContain(id(10));
  // The sidebar's title wins over the remembered one.
  expect(describeNotionBookmark(id(1), sidebar(), { title: "Old name" }).title).toBe("Roadmap");

  // Bounded: the oldest titles are dropped.
  for (let n = 100; n < 420; n++) store.rememberNotionTitle(id(n), `T${n}`);
  expect(reload().notionTitle(id(9))).toBeNull();
  expect(reload().notionTitle(id(419))?.title).toBe("T419");
});

test("unavailable Notion bookmarks explain themselves instead of opening", () => {
  const cached = { title: "Q1 Plan", scope: "scope-a" };
  const off = describeNotionBookmark(id(2), sidebar({ connected: false, scopeKey: "" }), cached);
  expect(off.status).toBe("disconnected");
  expect(notionBookmarkProblem(off)).toContain("Notion 未连接");
  expect(describeNotionBookmark(id(2), null, cached).status).toBe("disconnected");

  const gone = describeNotionBookmark(id(2), sidebar({}, [node(2, "Q1 Plan", { inaccessible: true })]), cached);
  expect(gone.status).toBe("inaccessible");
  expect(notionBookmarkProblem(gone)).toContain("已无法访问");

  // Saved under another connection: shown as such, but still tried.
  const other = describeNotionBookmark(id(2), sidebar({ scopeKey: "scope-b" }), cached);
  expect(other.status).toBe("other-account");
  expect(notionBookmarkProblem(other)).toBe("");
  setLocale("en");
  expect(describeNotionBookmark(id(2), sidebar({ connected: false }), cached).hint).toBe("Notion · not connected");
});

const renderSection = (bookmarks: string[], folders: BookmarkFolder[] = [], extra: Partial<Parameters<typeof BookmarkSection>[0]> = {}) =>
  renderToStaticMarkup(
    <BookmarkSection
      root="main"
      bookmarks={bookmarks}
      folders={folders}
      activePath=""
      dropTarget={null}
      open
      onOpenChange={() => {}}
      onSelect={() => {}}
      onBookmarkPointerDown={() => {}}
      onRemove={() => {}}
      onChanged={() => {}}
      {...extra}
    />
  );

test("the bookmark section shows Notion pages with the N mark, title and source, inside folders too", () => {
  const key = notionBookmarkKey(id(1));
  const st = sidebar();
  const describe = (pageId: string) => describeNotionBookmark(pageId, st, null);
  const html = renderSection([key, "docs/a.md"], [{ name: "Research", paths: [key] }], { describeNotion: describe, activeNotionId: id(1) });
  expect(html).toContain('class="notion-mark is-small"');
  // One line per bookmark: where it comes from is in the tooltip.
  expect(html).not.toContain("<small>");
  expect(html).toContain('title="Notion 页面：Roadmap（Notion · Acme）"');
  expect(html).toContain('aria-label="书签 Roadmap 的操作"');
  expect(html).not.toContain(`>${key}<`);
  expect(html).not.toContain(`title="${key}"`);
  // Only the Notion bookmark is active, and it is filed under its folder.
  expect(html.match(/nav-item active/g)).toHaveLength(1);
  expect(html.indexOf('title="Research"')).toBeLessThan(html.indexOf(">Roadmap<"));
  expect(html.indexOf(">Roadmap<")).toBeLessThan(html.indexOf('title="docs/a.md"'));

  // Before the sidebar is loaded: a placeholder, never the id; unavailable rows are dimmed.
  const offline = renderSection([key], [], { describeNotion: (pageId) => describeNotionBookmark(pageId, null, null) });
  expect(offline).toContain('title="Notion 页面：Notion 页面（Notion · 未连接）"');
  expect(offline).toContain("is-unavailable");
  expect(offline).not.toContain(id(1));
});

test("clicking a bookmark opens a Notion page in the reader and a file as a file", () => {
  const opened: string[] = [];
  const handlers = { onSelect: (p: string) => opened.push(`file:${p}`), onSelectNotion: (pageId: string) => opened.push(`notion:${pageId}`) };
  openBookmark(notionBookmarkKey(id(3)), handlers);
  openBookmark("docs/notion.md", handlers);
  openBookmark("notion:xyz", handlers);
  expect(opened).toEqual([`notion:${id(3)}`, "file:docs/notion.md", "file:notion:xyz"]);
});

const noop = () => {};

test("the Notion reader bar offers import but leaves the bookmark to the top bar", () => {
  const st = sidebar();
  const render = (props: Partial<Parameters<typeof NotionPageView>[0]>) =>
    renderToStaticMarkup(<NotionPageView pageId={id(1)} sidebar={st} onOpenPage={noop} onOpenExternalURL={noop} onNotify={noop} {...props} />);

  const bar = render({ importAction: { onImport: noop } });
  expect(bar).not.toContain("bookmark-toggle");
  expect(bar).toContain("导入到仓库");
  expect(bar).toContain('title="把这个页面导入为仓库中的 Markdown 文件"');
  expect(bar).toContain("刷新页面");
  expect(render({})).not.toContain("导入到仓库");

  // Without a knowledge base, import explains why.
  const welcome = render({ importAction: { onImport: noop, blockedReason: "请先打开一个本地知识库" } });
  expect(welcome).toContain('aria-disabled="true"');
  expect(welcome).toContain('title="请先打开一个本地知识库"');

  // A database never offers import.
  const db = renderToStaticMarkup(
    <NotionPageView pageId={id(5)} sidebar={sidebar({}, [node(5, "Tasks", { kind: "database" })])} onOpenPage={noop} onOpenExternalURL={noop} onNotify={noop}
      importAction={{ onImport: noop }} />
  );
  expect(db).not.toContain("导入到仓库");
});

test("files and Notion pages share one top-bar bookmark button", () => {
  const off = renderToStaticMarkup(<BookmarkToggle active={false} onToggle={noop} />);
  expect(off).toContain('class="icon-btn no-drag bookmark-toggle "');
  expect(off).toContain('aria-pressed="false"');
  expect(off).toContain('aria-haspopup="menu"');
  expect(off).toContain('data-tip="添加书签"');
  const on = renderToStaticMarkup(<BookmarkToggle active onToggle={noop} />);
  expect(on).toContain("bookmark-toggle is-active");
  expect(on).toContain('data-tip="取消书签"');
});

test("the top bar bookmarks a Notion page only in a knowledge base, never a database, with the freshest title", () => {
  const st = sidebar({}, [node(1, "Sidebar title"), node(5, "Tasks", { kind: "database" }), node(6, "")]);
  const loaded = { id: id(1), title: "Loaded title", kind: "page" };
  expect(notionTopbarBookmark(id(1), "/kb", st, loaded, null)).toEqual({ title: "Loaded title" });
  // A stale load of another page is ignored; dashed ids match.
  const dashed = `${id(1).slice(0, 8)}-${id(1).slice(8, 12)}-${id(1).slice(12, 16)}-${id(1).slice(16, 20)}-${id(1).slice(20)}`;
  expect(notionTopbarBookmark(dashed, "/kb", st, { ...loaded, id: id(2) }, null)).toEqual({ title: "Sidebar title" });
  expect(notionTopbarBookmark(id(6), "/kb", st, null, { title: "Remembered", scope: "scope-a" })).toEqual({ title: "Remembered" });
  expect(notionTopbarBookmark(id(7), "/kb", st, null, null)).toEqual({ title: "" });

  expect(notionTopbarBookmark(id(1), "", st, loaded, null)).toBeNull(); // welcome page
  expect(notionTopbarBookmark(id(5), "/kb", st, null, null)).toBeNull(); // database in the sidebar
  expect(notionTopbarBookmark(id(7), "/kb", st, { id: id(7), title: "DB", kind: "database" }, null)).toBeNull();
  expect(notionTopbarBookmark("not-an-id", "/kb", st, null, null)).toBeNull();
});

test("tree rows: pages bookmark and import, databases only import entries", () => {
  const page = { kind: "page", inaccessible: false };
  expect(rowActions(page, false, true, true)).toEqual(["bookmark", "import"]);
  expect(rowActions(page, true, true, true)).toEqual(["unbookmark", "import"]);
  expect(rowActions(page, false, false, true)).toEqual(["import"]);
  expect(rowActions({ kind: "database" }, false, true, true)).toEqual(["import-database"]);
  expect(rowActions({ kind: "database", inaccessible: true }, false, true, true)).toEqual([]);
  expect(rowActions({ kind: "page", inaccessible: true }, true, true, true)).toEqual(["unbookmark"]);
  expect(rowActions({ kind: "page", inaccessible: true }, false, true, true)).toEqual([]);

  const st = sidebar({}, [node(1, "Roadmap"), node(2, "Tasks", { kind: "database", childrenLoaded: false, hasChildren: true })]);
  st.mounts = [{ id: id(1), kind: "page" }, { id: id(2), kind: "database" }];
  const html = renderToStaticMarkup(
    <NotionSidebarTree state={st} activeId={null} open onOpenChange={noop} onOpenPage={noop} onExpand={async () => {}} onSync={noop} onOpenSettings={noop} onOpenPicker={noop} onUnmount={noop}
      isBookmarked={(pageId) => pageId === id(1)} onToggleBookmark={noop} onImport={noop} />
  );
  expect(html).toContain('aria-label="Roadmap 的操作"');
  expect(html).toContain('aria-label="Tasks 的操作"');
  expect(html).toContain('notion-row-bookmark" aria-label="已加书签"');
  expect(html.match(/notion-row-bookmark/g)).toHaveLength(1);
  // Without a knowledge base and nothing to import into, rows carry no action button.
  const bare = renderToStaticMarkup(
    <NotionSidebarTree state={st} activeId={null} open onOpenChange={noop} onOpenPage={noop} onExpand={async () => {}} onSync={noop} onOpenSettings={noop} onOpenPicker={noop} onUnmount={noop} />
  );
  expect(bare).not.toContain("notion-row-action");
});
