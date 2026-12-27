import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { NotionNode, NotionSidebarState, RemoteItem } from "../src/mygo";
import { setLocale } from "../src/i18n";
import { NotionSidebarTree } from "../src/components/NotionSidebarTree";
import { NotionPageView } from "../src/components/NotionPageView";
import { NotionMountPicker } from "../src/components/NotionMountPicker";
import {
  countMountedEntries,
  filterCandidates,
  isDatabaseEntry,
  isMounted,
  mountFromItem,
  removeMount,
  sameMounts,
  toggleMount,
} from "../src/lib/notionMounts";
import { featureNotes } from "../src/components/NotionSettings";
import {
  ancestorsOf,
  connectionChanged,
  filterRows,
  isExpandable,
  loadExpanded,
  notionPageId,
  rowAction,
  saveExpanded,
  syncStatusText,
  syncedAgo,
  visibleRows,
} from "../src/lib/notionTree";

afterEach(() => setLocale("zh-CN"));

const id = (n: number) => n.toString(16).padStart(32, "0");

const node = (n: number, title: string, extra: Partial<NotionNode> = {}): NotionNode => ({
  id: id(n),
  title,
  kind: "page",
  hasChildren: true,
  childrenLoaded: false,
  cached: false,
  url: `https://www.notion.so/${id(n)}`,
  ...extra,
});

// Product ─┬─ Background ─── Interviews
//          ├─ Tracker (database, entries loaded: none)
//          └─ Private (inaccessible)
// Handbook (children not loaded)
// Mounts: Product, Handbook
function sample(extra: Partial<NotionSidebarState> = {}): NotionSidebarState {
  const nodes = [
    node(1, "Product", { childrenLoaded: true, childIds: [id(2), id(3), id(4)], cached: true }),
    node(2, "Background", { parentId: id(1), childrenLoaded: true, childIds: [id(5)] }),
    node(3, "Tracker", { parentId: id(1), kind: "database", hasChildren: false, childrenLoaded: true }),
    node(4, "Private", { parentId: id(1), inaccessible: true, hasChildren: false }),
    node(5, "Interviews", { parentId: id(2), childrenLoaded: true, childIds: [] }),
    node(6, "Handbook"),
  ];
  return {
    connected: true,
    syncing: false,
    rootsLoaded: true,
    rootIds: [id(6), id(1)],
    mounts: [
      { id: id(1), kind: "page", title: "Product" },
      { id: id(6), kind: "page", title: "Handbook" },
    ],
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    intervalMinutes: 15,
    workspaceName: "Acme",
    lastSyncedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    ...extra,
  };
}

const titles = (rows: { node: NotionNode; depth: number }[]) => rows.map((r) => `${"·".repeat(r.depth)}${r.node.title}`).join("|");

describe("tree rows", () => {
  test("only expanded nodes with loaded children open up", () => {
    const st = sample();
    expect(titles(visibleRows(st, new Set()))).toBe("Handbook|Product");
    expect(titles(visibleRows(st, new Set([id(1)])))).toBe("Handbook|Product|·Background|·Tracker|·Private");
    expect(titles(visibleRows(st, new Set([id(1), id(2), id(6)])))).toBe("Handbook|Product|·Background|··Interviews|·Tracker|·Private");
    const rows = visibleRows(st, new Set([id(6)]));
    expect(rows[0]).toMatchObject({ expanded: true, expandable: true }); // loads on expand
    expect(visibleRows(null, new Set())).toEqual([]);
  });

  test("inaccessible pages and known leaves cannot be expanded; databases are containers", () => {
    const st = sample();
    expect(isExpandable(st.nodes[id(3)]!)).toBe(false); // a database known to have no entries
    expect(isExpandable(st.nodes[id(4)]!)).toBe(false);
    expect(isExpandable(st.nodes[id(5)]!)).toBe(false);
    expect(isExpandable(st.nodes[id(6)]!)).toBe(true);
    const db = node(9, "Tasks", { kind: "database", hasChildren: true, childrenLoaded: false });
    expect(isExpandable(db)).toBe(true);
    expect(isExpandable({ ...db, childrenLoaded: true, childIds: [id(10)] })).toBe(true);
    // Clicking a database expands it; it never opens as a page.
    expect(rowAction(db)).toBe("toggle");
    expect(rowAction(st.nodes[id(1)]!)).toBe("open");
  });

  test("a cycle in cached data never loops", () => {
    const st = sample();
    st.nodes[id(5)] = { ...st.nodes[id(5)]!, childIds: [id(1)] };
    const rows = visibleRows(st, new Set([id(1), id(2), id(5)]));
    expect(rows.filter((r) => r.node.id === id(1))).toHaveLength(1);
    expect(filterRows(st, "product").filter((r) => r.node.id === id(1))).toHaveLength(1);
  });

  test("the quick filter searches every loaded node and keeps ancestors open", () => {
    const st = sample();
    expect(titles(filterRows(st, "INTER"))).toBe("Product|·Background|··Interviews");
    expect(filterRows(st, "inter")[0]).toMatchObject({ expanded: true });
    expect(titles(filterRows(st, "hand"))).toBe("Handbook");
    expect(filterRows(st, "nothing")).toEqual([]);
    expect(titles(filterRows(st, "  "))).toBe("Handbook|Product");
  });

  test("ancestors follow parent ids", () => {
    expect(ancestorsOf(sample(), id(5))).toEqual([id(2), id(1)]);
    expect(ancestorsOf(sample(), id(6))).toEqual([]);
  });
});

describe("mounts", () => {
  const item = (n: number, title: string, extra: Partial<RemoteItem> = {}): RemoteItem => ({ id: id(n), kind: "page", title, url: `https://www.notion.so/${id(n)}`, ...extra });
  const results = [
    item(1, "Roadmap"),
    item(2, "Tasks", { kind: "database" }),
    item(3, "Book venue", { parentId: id(2) }),
    item(4, "Road trip notes"),
  ];

  test("the picker filters by type and keeps database entries as pages", () => {
    expect(filterCandidates(results, "all").map((r) => r.title)).toEqual(["Roadmap", "Tasks", "Book venue", "Road trip notes"]);
    expect(filterCandidates(results, "page").map((r) => r.title)).toEqual(["Roadmap", "Book venue", "Road trip notes"]);
    expect(filterCandidates(results, "database").map((r) => r.title)).toEqual(["Tasks"]);
    expect(filterCandidates(results, "all", " ROAD ").map((r) => r.title)).toEqual(["Roadmap", "Road trip notes"]);
    expect(isDatabaseEntry(results[2]!)).toBe(true);
    expect(isDatabaseEntry(results[1]!)).toBe(false);
  });

  test("a whole database, a page, or a few entries can be mounted and removed", () => {
    let mounts = toggleMount([], mountFromItem(results[0]!));
    mounts = toggleMount(mounts, mountFromItem(results[1]!)); // whole database
    expect(mounts.map((m) => m.kind)).toEqual(["page", "database"]);
    const entry = mountFromItem(results[2]!, "Tasks");
    expect(entry).toMatchObject({ kind: "page", parentTitle: "Tasks" });
    const withEntry = toggleMount(mounts, entry);
    expect(countMountedEntries(withEntry, [results[2]!, item(5, "Other")])).toBe(1);
    expect(isMounted(withEntry, id(3))).toBe(true);
    expect(toggleMount(withEntry, entry)).toEqual(mounts); // unchecking removes it
    expect(removeMount(withEntry, id(2)).map((m) => m.id)).toEqual([id(1), id(3)]);
    expect(sameMounts(withEntry, [...withEntry].reverse())).toBe(true);
    expect(sameMounts(withEntry, mounts)).toBe(false);
    expect(mounts).toHaveLength(2); // never mutated
  });
});

describe("connection changes", () => {
  test("a different account resets the view even while still connected", () => {
    expect(connectionChanged(null, "a1")).toBe(false); // first observation
    expect(connectionChanged("a1", "a1")).toBe(false);
    expect(connectionChanged("a1", "b2")).toBe(true); // re-login into another account
    expect(connectionChanged("a1", undefined)).toBe(true); // disconnected
    expect(connectionChanged("", "a1")).toBe(true); // connected after a disconnect
    expect(connectionChanged("", "")).toBe(false);
  });
});

describe("links and labels", () => {
  test("Notion links resolve to page ids; anything else stays external", () => {
    const x = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d";
    expect(notionPageId(`https://www.notion.so/Roadmap-${x}`)).toBe(x);
    expect(notionPageId(`https://app.notion.com/p/${x}?pvs=204`)).toBe(x);
    expect(notionPageId(`https://www.notion.so/acme/${id(7)}?v=${id(8)}&p=${x}`)).toBe(x);
    expect(notionPageId("https://www.notion.so/1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d")).toBe(x);
    expect(notionPageId(`http://www.notion.so/${x}`)).toBeNull();
    expect(notionPageId(`https://evil.example/${x}`)).toBeNull();
    expect(notionPageId("https://www.notion.so/no-id")).toBeNull();
    expect(notionPageId(undefined)).toBeNull();
  });

  test("sync status follows the live language", () => {
    const now = Date.parse("2026-12-22T10:00:00Z");
    expect(syncStatusText({ syncing: true, lastSyncedAt: "2026-12-22T09:00:00Z" }, now)).toBe("正在同步…");
    expect(syncStatusText({ syncing: false }, now)).toBe("尚未同步");
    expect(syncedAgo("2026-12-22T09:59:30Z", now)).toBe("刚刚同步");
    expect(syncStatusText({ syncing: false, lastSyncedAt: "2026-12-22T09:55:00Z" }, now)).toBe("5分钟前同步");
    setLocale("en");
    expect(syncedAgo("2026-12-22T09:59:30Z", now)).toBe("Synced just now");
    expect(syncStatusText({ syncing: false, lastSyncedAt: "2026-12-22T09:55:00Z" }, now)).toBe("Synced 5m ago");
    expect(syncStatusText({ syncing: false }, now)).toBe("Not synced yet");
  });

  test("expanded ids persist (valid ids only)", () => {
    const store = new Map<string, string>();
    const prev = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    try {
      saveExpanded(new Set([id(1), "../evil"]));
      expect([...loadExpanded()]).toEqual([id(1)]);
      store.set("iris:notion-expanded:v1", "{broken");
      expect(loadExpanded().size).toBe(0);
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prev;
    }
  });

  test("driver capability notes stay honest per driver", () => {
    setLocale("en");
    const mcp = featureNotes({ provider: "notion", state: "connected", method: "mcp-oauth", features: { semanticSearch: true, workspaceWide: true, remoteRevocation: true } });
    const rest = featureNotes({ provider: "notion", state: "connected", method: "rest-token", features: { semanticSearch: false, workspaceWide: false, remoteRevocation: false } });
    expect(mcp).toEqual(["Semantic search", "Every page you can access", "Disconnecting revokes access"]);
    expect(rest).toEqual(["Title-only search", "Only pages shared with the integration", "Disconnecting does not revoke the token"]);
  });
});

describe("rendering", () => {
  const noop = () => {};
  const tree = (state: NotionSidebarState | null, activeId: string | null = null) =>
    renderToStaticMarkup(
      <NotionSidebarTree state={state} activeId={activeId} open onOpenChange={noop} onOpenPage={noop} onExpand={async () => {}} onSync={noop} onOpenSettings={noop} onOpenPicker={noop} onUnmount={noop} />
    );

  test("connected with nothing mounted: a clear prompt to choose what to mount", () => {
    const html = tree(sample({ mounts: [], rootIds: [], nodes: {} }));
    expect(html).toContain("选择要挂载的页面或数据库");
    expect(html).toContain("还没有挂载 Notion 内容");
    expect(html).not.toContain('role="tree"');
    setLocale("en");
    expect(tree(sample({ mounts: [], rootIds: [], nodes: {} }))).toContain("Choose pages or databases to mount");
  });

  test("a mounted database is a container row: it expands, it does not open", () => {
    const st = sample({ rootIds: [id(9)], mounts: [{ id: id(9), kind: "database", title: "Tasks" }] });
    st.nodes[id(9)] = node(9, "Tasks", { kind: "database", hasChildren: true, childrenLoaded: true, childIds: [id(10)] });
    st.nodes[id(10)] = node(10, "Book venue", { parentId: id(9) });
    const html = tree(st, id(9));
    expect(html).toContain('title="Tasks（数据库，展开查看条目）"');
    expect(html).toMatch(/class="notion-row-main"[^>]*aria-expanded="false"/);
    expect(html).toContain('aria-label="取消挂载 Tasks"');
    // Mounting more is the header's + button, not a second row below the tree.
    expect(html).toContain('aria-label="选择要挂载的页面或数据库"');
    expect(html).not.toContain("notion-more");
  });

  test("disconnected: nothing, the sidebar offers to connect", () => {
    const html = tree({ connected: false, syncing: false, rootsLoaded: false, rootIds: [], mounts: [], nodes: {}, intervalMinutes: 15 });
    expect(html).toBe("");
  });

  test("connected: tree rows, a quiet header, active page and accessible labels", () => {
    const html = tree(sample(), id(1));
    expect(html).toContain("Notion");
    expect(html).toContain(" · Acme");
    expect(html).not.toContain("5分钟前同步"); // in the header's menu
    expect(html).not.toContain("source-status");
    expect(html).toContain('role="tree"');
    expect(html).toMatch(/role="treeitem" aria-level="1" aria-selected="true"/);
    expect(html).toContain('aria-label="展开 Handbook"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-label="Notion 的操作"');
    expect(html).not.toMatch(/outline/);
  });

  test("syncing and failing show in the header; English labels", () => {
    expect(tree(sample({ syncing: true }))).toContain('role="status" aria-label="正在同步…"');
    setLocale("en");
    const html = tree(sample({ needsReauth: true, lastError: "Notion authorization expired or was revoked. Connect again." }));
    expect(html).toContain('class="source-status is-error"');
    expect(html).not.toContain("Filter mounted pages"); // too few pages to filter
    expect(html).toContain("Reconnect");
    expect(html).toContain('aria-label="Expand Handbook"');
  });

  test("the quick filter appears from twelve loaded pages on", () => {
    const many = (count: number) => {
      const nodes = Array.from({ length: count }, (_, i) => node(i + 1, `Page ${i + 1}`, { childrenLoaded: true, childIds: [] }));
      return sample({ rootIds: nodes.map((n) => n.id), nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), mounts: nodes.map((n) => ({ id: n.id, kind: "page" })) });
    };
    expect(tree(many(11))).not.toContain("notion-filter-input");
    expect(tree(many(12))).toContain("notion-filter-input");
  });

  test("the reader shows the read-only bar and only offers safe Notion links", () => {
    const view = (url: string) => {
      const st = sample();
      st.nodes[id(1)] = { ...st.nodes[id(1)]!, url };
      return renderToStaticMarkup(<NotionPageView pageId={id(1)} sidebar={st} onOpenPage={noop} onOpenExternalURL={noop} onNotify={noop} />);
    };
    const html = view(`https://www.notion.so/${id(1)}`);
    expect(html).toContain("只读缓存");
    expect(html).toContain("刷新页面");
    expect(html).toContain("在 Notion 中打开");
    expect(html).toContain("正在读取「Product」…");
    expect(view("javascript:alert(1)")).not.toContain("在 Notion 中打开");
  });

  test("the mount picker shows search, type filter and the current selection", () => {
    const html = renderToStaticMarkup(
      <NotionMountPicker
        open
        onClose={noop}
        mounts={[
          { id: id(2), kind: "database", title: "Tasks" },
          { id: id(3), kind: "page", title: "Book venue", parentTitle: "Wedding" },
        ]}
        onSave={async () => {}}
        onNotify={noop}
      />
    );
    expect(html).toContain("选择要挂载的 Notion 内容");
    expect(html).toContain('placeholder="搜索工作区中的页面和数据库"');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>全部/);
    expect(html).toContain("已选择 2 项");
    expect(html).toContain("整个数据库");
    expect(html).toContain(" · Wedding");
    expect(html).toMatch(/btn-primary"[^>]*disabled=""/); // nothing changed yet
  });
});
