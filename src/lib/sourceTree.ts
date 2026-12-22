import type { RemoteTree, TreeNode } from "../mygo";

/** A checkbox's visual state. "mixed" is the tri-state (indeterminate) value. */
export type CheckState = "checked" | "unchecked" | "mixed";

/** Nodes that can be selected: everything the connection could read. */
export function isSelectable(node: TreeNode): boolean {
  return !node.inaccessible;
}

export function childrenOf(node: TreeNode): TreeNode[] {
  return (node.children ?? []).filter((c): c is TreeNode => c != null);
}

/** Every node of the subtree rooted at node, depth first, node itself first. */
export function walk(node: TreeNode, visit: (n: TreeNode, depth: number) => void, depth = 0): void {
  visit(node, depth);
  for (const child of childrenOf(node)) walk(child, visit, depth + 1);
}

/** Ids of every selectable node under (and including) node. */
export function selectableIds(node: TreeNode): string[] {
  const ids: string[] = [];
  walk(node, (n) => {
    if (isSelectable(n)) ids.push(n.item.id);
  });
  return ids;
}

/** The design default: the whole readable subtree is selected. */
export function initialSelection(tree: RemoteTree | null): Set<string> {
  return tree?.root ? new Set(selectableIds(tree.root)) : new Set();
}

/**
 * Tri-state of node: checked when it and every selectable descendant are
 * selected, unchecked when none are, mixed otherwise. A node with nothing
 * selectable is unchecked.
 */
export function checkState(node: TreeNode, selected: ReadonlySet<string>): CheckState {
  let on = 0;
  let total = 0;
  walk(node, (n) => {
    if (!isSelectable(n)) return;
    total++;
    if (selected.has(n.item.id)) on++;
  });
  if (total === 0 || on === 0) return "unchecked";
  return on === total ? "checked" : "mixed";
}

/**
 * Toggles node and its whole subtree: a fully checked node becomes
 * unchecked, a mixed or unchecked one becomes fully checked. Ancestors are
 * left alone; their state is derived. Returns a new set.
 */
export function toggleSubtree(node: TreeNode, selected: ReadonlySet<string>): Set<string> {
  const next = new Set(selected);
  const ids = selectableIds(node);
  if (checkState(node, selected) === "checked") {
    for (const id of ids) next.delete(id);
  } else {
    for (const id of ids) next.add(id);
  }
  return next;
}

/** Selects or clears every selectable node of the tree. */
export function setAll(tree: RemoteTree | null, on: boolean): Set<string> {
  return on ? initialSelection(tree) : new Set();
}

export interface TreeSummary {
  pages: number;
  databases: number;
  inaccessible: number;
  selectable: number;
  /** Nodes whose children are incomplete, by reason. */
  truncated: Record<string, number>;
}

export function summarizeTree(tree: RemoteTree | null): TreeSummary {
  const s: TreeSummary = { pages: 0, databases: 0, inaccessible: 0, selectable: 0, truncated: {} };
  if (!tree?.root) return s;
  walk(tree.root, (n) => {
    if (n.inaccessible) s.inaccessible++;
    else s.selectable++;
    if (n.item.kind === "database") s.databases++;
    else s.pages++;
    if (n.truncatedBy) s.truncated[n.truncatedBy] = (s.truncated[n.truncatedBy] ?? 0) + 1;
  });
  return s;
}

/** Selected ids that are still in the tree (stale ids from an older tree are dropped). */
export function countSelected(tree: RemoteTree | null, selected: ReadonlySet<string>): number {
  if (!tree?.root) return 0;
  let n = 0;
  walk(tree.root, (node) => {
    if (isSelectable(node) && selected.has(node.item.id)) n++;
  });
  return n;
}

/** Nodes expanded by default: the first two levels. */
export function initialExpanded(tree: RemoteTree | null, levels = 2): Set<string> {
  const open = new Set<string>();
  if (!tree?.root) return open;
  walk(tree.root, (n, depth) => {
    if (depth < levels && childrenOf(n).length > 0) open.add(n.item.id);
  });
  return open;
}

/**
 * Hands out tickets for async requests so that only the latest one may apply
 * its result. invalidate() voids every outstanding ticket (dialog closed,
 * repository switched). Each ticket also carries an AbortSignal that is
 * aborted once the ticket is superseded, so the Go side stops working too.
 */
export class LatestRequest {
  private seq = 0;
  private controller: AbortController | null = null;

  next(): { id: number; signal: AbortSignal } {
    this.controller?.abort();
    this.controller = new AbortController();
    return { id: ++this.seq, signal: this.controller.signal };
  }

  isCurrent(id: number): boolean {
    return id === this.seq;
  }

  invalidate(): void {
    this.seq++;
    this.controller?.abort();
    this.controller = null;
  }
}

/** Notion hosts Iris previews and opens links on (https only). */
const NOTION_HOSTS = /^(?:notion\.so|www\.notion\.so|app\.notion\.com|[a-z0-9-]+\.notion\.site)$/i;

/**
 * True for an https link on a Notion host, without embedded credentials.
 * Links outside this allow-list are never opened from the sources dialog.
 */
export function isSafeNotionURL(raw: string | undefined | null): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" && !u.username && !u.password && NOTION_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

/** True when text is a Notion page link (which can be previewed directly). */
export function isNotionLink(text: string): boolean {
  return isSafeNotionURL(text);
}

/** True when the error is our own abort (not worth showing). */
export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException ? err.name === "AbortError" : (err as { name?: string } | null)?.name === "AbortError";
}
