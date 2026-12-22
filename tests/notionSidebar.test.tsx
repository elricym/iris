import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { NotionNode, NotionSidebarState } from "../src/mygo";
import { setLocale } from "../src/i18n";
import { NotionSidebarTree } from "../src/components/NotionSidebarTree";
import { NotionPageView } from "../src/components/NotionPageView";
import { featureNotes } from "../src/components/ExternalSourcesDialog";
import {
  ancestorsOf,
  connectionChanged,
  filterRows,
  isExpandable,
  loadExpanded,
  notionPageId,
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
//          ├─ Tracker (database)
//          └─ Private (inaccessible)
// Handbook (children not loaded)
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

  test("databases, inaccessible pages and known leaves cannot be expanded", () => {
    const st = sample();
    expect(isExpandable(st.nodes[id(3)]!)).toBe(false);
    expect(isExpandable(st.nodes[id(4)]!)).toBe(false);
    expect(isExpandable(st.nodes[id(5)]!)).toBe(false);
    expect(isExpandable(st.nodes[id(6)]!)).toBe(true);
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
      <NotionSidebarTree state={state} activeId={activeId} open onOpenChange={noop} onOpenPage={noop} onExpand={async () => {}} onSync={noop} onOpenSettings={noop} />
    );

  test("disconnected: a lightweight connect prompt and no tree", () => {
    const html = tree({ connected: false, syncing: false, rootsLoaded: false, rootIds: [], nodes: {}, intervalMinutes: 15 });
    expect(html).toContain("连接 Notion");
    expect(html).not.toContain('role="tree"');
    expect(html).not.toContain("立即同步 Notion");
  });

  test("connected: tree rows, sync time, active page and accessible labels", () => {
    const html = tree(sample(), id(1));
    expect(html).toContain("Notion");
    expect(html).toContain(" · Acme");
    expect(html).toContain("5分钟前同步");
    expect(html).toContain('role="tree"');
    expect(html).toMatch(/role="treeitem" aria-level="1" aria-selected="true"/);
    expect(html).toContain('aria-label="展开 Handbook"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-label="立即同步 Notion"');
    expect(html).not.toMatch(/outline/);
  });

  test("syncing and unsynced states; English labels", () => {
    expect(tree(sample({ syncing: true }))).toMatch(/aria-label="立即同步 Notion" disabled=""|disabled=""[^>]*aria-label="立即同步 Notion"/);
    expect(tree(sample({ rootsLoaded: false, rootIds: [], nodes: {}, lastSyncedAt: undefined }))).toContain("尚未同步。点击同步按钮加载页面。");
    setLocale("en");
    const html = tree(sample({ needsReauth: true, lastError: "Notion authorization expired or was revoked. Connect again." }));
    expect(html).toContain("Filter Notion pages");
    expect(html).toContain("Reconnect");
    expect(html).toContain('aria-label="Expand Handbook"');
    expect(html).toContain("Synced 5m ago");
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
});
