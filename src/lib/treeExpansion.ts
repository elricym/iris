import type { FileNode } from "../mygo";

/**
 * Which folders of the file tree are open. Pure, like the selection model.
 *
 * `base` is what a folder does until it has an override. It is chosen once,
 * when a root is first listed, so a repository growing past the limit does not
 * suddenly close folders nobody touched.
 */
export interface TreeExpansion {
  base: "expanded" | "collapsed";
  overrides: Readonly<Record<string, boolean>>;
  /** What "collapse all" replaced; pressing it again brings this back. */
  snapshot: Pick<TreeExpansion, "base" | "overrides"> | null;
}

/** Larger repositories start with every folder closed, to keep the DOM small. */
export const AUTO_EXPAND_LIMIT = 80;

function exceeds(nodes: FileNode[], limit: number): boolean {
  let left = limit;
  const walk = (items: FileNode[]): boolean =>
    items.some((n) => --left < 0 || Boolean(n.isDir && n.children && walk(n.children)));
  return walk(nodes);
}

export function initialTreeExpansion(nodes: FileNode[]): TreeExpansion {
  return { base: exceeds(nodes, AUTO_EXPAND_LIMIT) ? "collapsed" : "expanded", overrides: {}, snapshot: null };
}

export function isDirExpanded(state: Pick<TreeExpansion, "base" | "overrides">, dirPath: string): boolean {
  return Object.hasOwn(state.overrides, dirPath) ? state.overrides[dirPath]! : state.base === "expanded";
}

/** Opens or closes the given folders; returns the same state when nothing changes. */
export function setDirsExpanded(state: TreeExpansion, dirs: readonly string[], open: boolean): TreeExpansion {
  const changed = dirs.filter((d) => isDirExpanded(state, d) !== open);
  if (changed.length === 0) return state;
  const overrides = { ...state.overrides };
  for (const d of changed) overrides[d] = open;
  return { ...state, overrides };
}

function subdirs(nodes: FileNode[]): string[] {
  return nodes.flatMap((n) => (n.isDir ? [n.path, ...subdirs(n.children ?? [])] : []));
}

/** A folder and every folder below it (⌥ click). */
export function dirSubtree(node: FileNode): string[] {
  return subdirs([node]);
}

/** `a/b/c.md` → `a`, `a/b`. */
export function parentDirsOf(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** The outermost closed folder hiding a file: the row that stands in for it. */
export function hidingDir(isOpen: (dirPath: string) => boolean, path: string): string | null {
  return parentDirsOf(path).find((d) => !isOpen(d)) ?? null;
}

export type ToggleAll = "collapse" | "restore" | null;

/** What the "collapse all" button does now; null when there is nothing to do. */
export function toggleAllAction(state: TreeExpansion, nodes: FileNode[]): ToggleAll {
  const dirs = nodes.filter((n) => n.isDir);
  if (dirs.length === 0) return null;
  // Folders inside a closed one are out of sight, so the top level decides.
  if (dirs.some((n) => isDirExpanded(state, n.path))) return "collapse";
  return state.snapshot || state.base === "expanded" ? "restore" : null;
}

export function toggleAllDirs(state: TreeExpansion, nodes: FileNode[]): TreeExpansion {
  switch (toggleAllAction(state, nodes)) {
    case "collapse":
      return { base: "collapsed", overrides: {}, snapshot: { base: state.base, overrides: state.overrides } };
    case "restore":
      return { ...(state.snapshot ?? { base: "expanded", overrides: {} }), snapshot: null };
    default:
      return state;
  }
}
