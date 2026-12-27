import { tr } from "../i18n";
import type { NotionNode, NotionSidebarState } from "../mygo";
import { formatRelativeTime } from "./drafts";
import { isSafeNotionURL } from "./sourceSearch";

/** One visible row of the sidebar's Notion tree. */
export interface NotionRow {
  node: NotionNode;
  depth: number;
  expanded: boolean;
  expandable: boolean;
}

const MAX_ROWS = 2000;

/** An external tree offers its quick filter from this many loaded nodes on. */
export const SOURCE_FILTER_MIN_NODES = 12;

/**
 * Pages and databases can be expanded until their children are known to be
 * none (a database's children are its entries).
 */
export function isExpandable(node: NotionNode): boolean {
  return !node.inaccessible && (!node.childrenLoaded || (node.childIds?.length ?? 0) > 0);
}

/** What clicking a row does: a database is a container and only expands. */
export function rowAction(node: Pick<NotionNode, "kind">): "toggle" | "open" {
  return node.kind === "database" ? "toggle" : "open";
}

export function nodeTitle(node: Pick<NotionNode, "title"> | undefined | null): string {
  return node?.title?.trim() || tr("无标题");
}

function childrenOf(state: NotionSidebarState, node: NotionNode): NotionNode[] {
  if (!node.childrenLoaded) return [];
  const out: NotionNode[] = [];
  for (const id of node.childIds ?? []) {
    const child = state.nodes[id];
    if (child) out.push(child);
  }
  return out;
}

function rootsOf(state: NotionSidebarState): NotionNode[] {
  return state.rootIds.map((id) => state.nodes[id]).filter((n): n is NotionNode => Boolean(n));
}

/** Rows in tree order, descending only into expanded nodes whose children are loaded. */
export function visibleRows(state: NotionSidebarState | null, expanded: ReadonlySet<string>): NotionRow[] {
  const rows: NotionRow[] = [];
  if (!state) return rows;
  const seen = new Set<string>();
  const visit = (node: NotionNode, depth: number) => {
    if (seen.has(node.id) || rows.length >= MAX_ROWS) return;
    seen.add(node.id);
    const expandable = isExpandable(node);
    const open = expandable && expanded.has(node.id);
    rows.push({ node, depth, expanded: open, expandable });
    if (open) for (const child of childrenOf(state, node)) visit(child, depth + 1);
  };
  for (const root of rootsOf(state)) visit(root, 0);
  return rows;
}

/**
 * Rows matching a quick filter, searched across every loaded node: matches
 * plus their ancestors (shown open), in tree order.
 */
export function filterRows(state: NotionSidebarState | null, query: string): NotionRow[] {
  const q = query.trim().toLowerCase();
  if (!state || !q) return visibleRows(state, new Set());
  const rows: NotionRow[] = [];
  const onPath = new Set<string>();
  const visit = (node: NotionNode, depth: number): NotionRow[] => {
    if (onPath.has(node.id)) return [];
    onPath.add(node.id);
    const below = childrenOf(state, node).flatMap((child) => visit(child, depth + 1));
    onPath.delete(node.id);
    const hit = nodeTitle(node).toLowerCase().includes(q);
    if (!hit && below.length === 0) return [];
    return [{ node, depth, expanded: below.length > 0, expandable: isExpandable(node) }, ...below];
  };
  const seen = new Set<string>();
  for (const root of rootsOf(state)) {
    for (const row of visit(root, 0)) {
      // A page reachable from two roots is listed once.
      if (seen.has(row.node.id) || rows.length >= MAX_ROWS) continue;
      seen.add(row.node.id);
      rows.push(row);
    }
  }
  return rows;
}

/** "刚刚同步" / "5分钟前同步" for a sync time. */
export function syncedAgo(iso: string, now = Date.now()): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  if (now - ts < 60_000) return tr("刚刚同步");
  return tr("{0}同步", formatRelativeTime(iso, now));
}

/** "刚刚同步" / "5分钟前同步" / "正在同步…" / "尚未同步". */
export function syncStatusText(state: Pick<NotionSidebarState, "syncing" | "lastSyncedAt"> | null, now = Date.now()): string {
  if (state?.syncing) return tr("正在同步…");
  if (!state?.lastSyncedAt) return tr("尚未同步");
  return syncedAgo(state.lastSyncedAt, now) || tr("尚未同步");
}

/**
 * The page id of a Notion link (https on a Notion host only), so links
 * between Notion pages open inside Iris. ?p= (a page peeked in a database
 * view) wins over the path.
 */
export function notionPageId(raw: string | null | undefined): string | null {
  if (!raw || !isSafeNotionURL(raw)) return null;
  const u = new URL(raw.trim());
  const bare = (s: string) => {
    const m = /^(?:.*[^0-9a-f])?([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(s);
    return m?.[1] ? m[1].replace(/-/g, "").toLowerCase() : null;
  };
  const peek = u.searchParams.get("p");
  if (peek) {
    const id = bare(peek);
    if (id) return id;
  }
  const last = u.pathname.split("/").filter(Boolean).pop() ?? "";
  return bare(last);
}

const EXPANDED_KEY = "iris:notion-expanded:v1";

/** Expanded nodes survive restarts (ids only; nothing about page content). */
export function loadExpanded(): Set<string> {
  try {
    const raw = globalThis.localStorage?.getItem(EXPANDED_KEY);
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && /^[0-9a-f]{32}$/.test(id)) : []);
  } catch {
    return new Set();
  }
}

export function saveExpanded(ids: ReadonlySet<string>): void {
  try {
    globalThis.localStorage?.setItem(EXPANDED_KEY, JSON.stringify([...ids].slice(0, 500)));
  } catch {
    // Storage full or unavailable: expansion simply is not remembered.
  }
}

/**
 * True when the Notion connection changed (another account, a new sign-in or
 * a disconnect) since prev was observed; null means nothing observed yet.
 * Pages and search results of the previous connection must not stay visible.
 */
export function connectionChanged(prev: string | null, next: string | undefined | null): boolean {
  return prev !== null && prev !== (next ?? "");
}

/** Ancestors of id (nearest first), following parentId. */
export function ancestorsOf(state: NotionSidebarState | null, id: string): string[] {
  const out: string[] = [];
  const seen = new Set([id]);
  let cur = state?.nodes[id]?.parentId;
  while (cur && state?.nodes[cur] && !seen.has(cur)) {
    out.push(cur);
    seen.add(cur);
    cur = state.nodes[cur]?.parentId;
  }
  return out;
}
