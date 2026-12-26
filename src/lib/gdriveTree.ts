import { tr } from "../i18n";
import type { GDriveBrowseItem, GDriveMount, GDriveNode, GDriveSidebarState } from "../mygo";
import { isSafeGDriveURL } from "./sourceSearch";

/** One visible row of the sidebar's Google Drive tree. */
export interface GDriveRow {
  node: GDriveNode;
  depth: number;
  expanded: boolean;
  expandable: boolean;
}

const MAX_ROWS = 2000;
const DRIVE_ID = /^[A-Za-z0-9_-]{10,128}$/;

/** Only folders expand; files are always leaves. */
export function isGDriveExpandable(node: GDriveNode): boolean {
  return !node.inaccessible && node.kind === "folder" && (!node.childrenLoaded || (node.childIds?.length ?? 0) > 0);
}

/** Clicking a folder toggles it; clicking a file opens it in the reader. */
export function gdriveRowAction(node: Pick<GDriveNode, "kind">): "toggle" | "open" {
  return node.kind === "folder" ? "toggle" : "open";
}

export function gdriveNodeTitle(node: Pick<GDriveNode, "title"> | undefined | null): string {
  return node?.title?.trim() || tr("无标题");
}

export function gdriveKindLabel(kind: string): string {
  switch (kind) {
    case "folder":
      return tr("文件夹");
    case "doc":
      return "Google Docs";
    case "sheet":
      return "Google Sheets";
    case "slide":
      return "Google Slides";
    default:
      return tr("普通文件");
  }
}

function childrenOf(state: GDriveSidebarState, node: GDriveNode): GDriveNode[] {
  if (!node.childrenLoaded) return [];
  const out: GDriveNode[] = [];
  for (const id of node.childIds ?? []) {
    const child = state.nodes[id];
    if (child) out.push(child);
  }
  return out;
}

function rootsOf(state: GDriveSidebarState): GDriveNode[] {
  return state.rootIds.map((id) => state.nodes[id]).filter((n): n is GDriveNode => Boolean(n));
}

/** Rows in tree order, descending only into expanded folders whose children are loaded. */
export function gdriveVisibleRows(state: GDriveSidebarState | null, expanded: ReadonlySet<string>): GDriveRow[] {
  const rows: GDriveRow[] = [];
  if (!state) return rows;
  const seen = new Set<string>();
  const visit = (node: GDriveNode, depth: number) => {
    if (seen.has(node.id) || rows.length >= MAX_ROWS) return;
    seen.add(node.id);
    const expandable = isGDriveExpandable(node);
    const open = expandable && expanded.has(node.id);
    rows.push({ node, depth, expanded: open, expandable });
    if (open) for (const child of childrenOf(state, node)) visit(child, depth + 1);
  };
  for (const root of rootsOf(state)) visit(root, 0);
  return rows;
}

/** Rows matching a quick filter across every loaded node, plus their ancestors. */
export function gdriveFilterRows(state: GDriveSidebarState | null, query: string): GDriveRow[] {
  const q = query.trim().toLowerCase();
  if (!state || !q) return gdriveVisibleRows(state, new Set());
  const rows: GDriveRow[] = [];
  const onPath = new Set<string>();
  const visit = (node: GDriveNode, depth: number): GDriveRow[] => {
    if (onPath.has(node.id)) return [];
    onPath.add(node.id);
    const below = childrenOf(state, node).flatMap((child) => visit(child, depth + 1));
    onPath.delete(node.id);
    const hit = gdriveNodeTitle(node).toLowerCase().includes(q);
    if (!hit && below.length === 0) return [];
    return [{ node, depth, expanded: below.length > 0, expandable: isGDriveExpandable(node) }, ...below];
  };
  const seen = new Set<string>();
  for (const root of rootsOf(state)) {
    for (const row of visit(root, 0)) {
      if (seen.has(row.node.id) || rows.length >= MAX_ROWS) continue;
      seen.add(row.node.id);
      rows.push(row);
    }
  }
  return rows;
}

/** Extracts a case-sensitive Google Drive file ID from a safe Google Drive/Docs link. */
export function gdriveFileIdFromURL(raw: string | null | undefined): string | null {
  if (!raw || !isSafeGDriveURL(raw)) return null;
  const u = new URL(raw.trim());
  const qid = u.searchParams.get("id")?.trim();
  if (qid && DRIVE_ID.test(qid)) return qid;
  const segs = u.pathname.split("/").filter(Boolean);
  for (let i = 0; i < segs.length - 1; i++) {
    if ((segs[i] === "d" || segs[i] === "folders") && DRIVE_ID.test(segs[i + 1] ?? "")) {
      return segs[i + 1]!;
    }
  }
  return null;
}

const EXPANDED_KEY = "iris:gdrive-expanded:v1";

export function loadGDriveExpanded(): Set<string> {
  try {
    const raw = globalThis.localStorage?.getItem(EXPANDED_KEY);
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && DRIVE_ID.test(id)) : []);
  } catch {
    return new Set();
  }
}

export function saveGDriveExpanded(ids: ReadonlySet<string>): void {
  try {
    globalThis.localStorage?.setItem(EXPANDED_KEY, JSON.stringify([...ids].slice(0, 500)));
  } catch {
    // Ignore storage errors.
  }
}

export function gdriveAncestorsOf(state: GDriveSidebarState | null, id: string): string[] {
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

export function gdriveMountFromItem(item: GDriveBrowseItem, parentTitle?: string): GDriveMount {
  return {
    id: item.id,
    kind: item.kind,
    mimeType: item.mimeType,
    title: item.title,
    url: item.url,
    ...(parentTitle ? { parentTitle } : {}),
  };
}

export function toggleGDriveMount(mounts: readonly GDriveMount[], next: GDriveMount): GDriveMount[] {
  if (mounts.some((m) => m.id === next.id)) return mounts.filter((m) => m.id !== next.id);
  return [...mounts, next];
}

export function removeGDriveMount(mounts: readonly GDriveMount[], id: string): GDriveMount[] {
  return mounts.filter((m) => m.id !== id);
}
