import type { FileNode } from "../mygo";
import type { OutlineHeading } from "./codeOutline";

/**
 * File tree multi-selection and continuous reading.
 *
 * Every function here is pure: the tree hands in its nodes (and which folders
 * are open), and gets back the new selection. A selection is always in file
 * tree order (top to bottom) without duplicates, and a selection of fewer than
 * two files is no selection at all: continuous reading needs two documents,
 * so dropping to one opens that one file instead.
 */

/** Most documents a folder ("连贯阅读此目录") puts into one reading stream. */
export const FOLDER_READ_CAP = 50;

export interface TreeClickModifiers {
  /** ⌘ on macOS, Ctrl elsewhere: add or remove one file. */
  toggle: boolean;
  /** Shift: select the range from the anchor to the clicked file. */
  range: boolean;
}

export interface TreeSelectionState {
  /** Selected files in tree order; empty unless at least two are selected. */
  selected: string[];
  /** Where a Shift range starts; defaults to the open file. */
  anchor: string;
  /** The file open in single-document mode. */
  activeFile: string;
}

export interface TreeClickResult {
  selected: string[];
  anchor: string;
  /** A file to open in single-document mode, or null to keep the current one. */
  open: string | null;
}

/** True on macOS, where ⌘ (not Ctrl, which opens the context menu) toggles. */
export function isMacPlatform(platform = typeof navigator === "undefined" ? "" : navigator.platform): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** Reads the toggle / range modifiers of a click the way the platform expects. */
export function clickModifiers(
  e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean },
  mac = isMacPlatform()
): TreeClickModifiers {
  return { toggle: mac ? e.metaKey : e.ctrlKey, range: e.shiftKey };
}

/** Every file in the tree, top to bottom (folders open or not). */
export function treeFileOrder(nodes: FileNode[]): string[] {
  const out: string[] = [];
  const walk = (items: FileNode[]) => {
    for (const n of items) {
      if (n.isDir) {
        if (n.children) walk(n.children);
      } else {
        out.push(n.path);
      }
    }
  };
  walk(nodes);
  return out;
}

/**
 * The files a user can see, top to bottom: the contents of collapsed folders
 * are skipped, and folder rows themselves are never files.
 */
export function visibleTreeFiles(nodes: FileNode[], isOpen: (dirPath: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (items: FileNode[]) => {
    for (const n of items) {
      if (n.isDir) {
        if (n.children && isOpen(n.path)) walk(n.children);
      } else {
        out.push(n.path);
      }
    }
  };
  walk(nodes);
  return out;
}

export interface SelectionJoin {
  /** The row right above is selected too. */
  above: boolean;
  /** The row right below is selected too. */
  below: boolean;
}

/**
 * Which selected files touch another selected file on screen, so a run of them
 * reads as one block. Folder rows (open or collapsed) end a run; leaving an
 * open folder for the file below it does not.
 */
export function selectionJoins(
  nodes: FileNode[],
  isOpen: (dirPath: string) => boolean,
  selected: ReadonlySet<string>
): Map<string, SelectionJoin> {
  const joins = new Map<string, SelectionJoin>();
  let prev: SelectionJoin | null = null;
  const walk = (items: FileNode[]) => {
    for (const n of items) {
      if (n.isDir) {
        prev = null;
        if (n.children && isOpen(n.path)) walk(n.children);
      } else if (selected.has(n.path)) {
        const join: SelectionJoin = { above: prev !== null, below: false };
        if (prev) prev.below = true;
        joins.set(n.path, join);
        prev = join;
      } else {
        prev = null;
      }
    }
  };
  walk(nodes);
  return joins;
}

/** Deduplicates paths and puts them in tree order; paths not in the tree are dropped. */
export function inTreeOrder(paths: Iterable<string>, order: readonly string[]): string[] {
  const wanted = new Set(paths);
  return order.filter((p) => wanted.has(p));
}

/** Fewer than two files is not a multi-selection: open the one that is left. */
function settle(selected: string[], anchor: string): TreeClickResult {
  if (selected.length >= 2) return { selected, anchor, open: null };
  return { selected: [], anchor: selected[0] ?? anchor, open: selected[0] ?? null };
}

/** The range between two visible files, inclusive, in either direction. */
function visibleRange(visible: readonly string[], from: string, to: string): string[] {
  const a = visible.indexOf(from);
  const b = visible.indexOf(to);
  if (a < 0 || b < 0) return b >= 0 ? [to] : [];
  return visible.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/**
 * Applies a click on a file row.
 *
 * - plain click: clears the selection and opens the file;
 * - ⌘ click: adds or removes the file; with one file open and nothing
 *   selected, the open file and the clicked one become a two-file selection;
 * - Shift click: selects the visible files from the anchor to the clicked one;
 * - ⌘ Shift click: adds that range to the selection.
 *
 * `visible` is the expanded tree top to bottom; `order` is every file in tree order.
 */
export function applyTreeClick(
  state: TreeSelectionState,
  target: string,
  mods: TreeClickModifiers,
  visible: readonly string[],
  order: readonly string[]
): TreeClickResult {
  if (!mods.toggle && !mods.range) {
    return { selected: [], anchor: target, open: target };
  }
  // What a modified click builds on: the selection, or else the open file.
  const base = state.selected.length > 0 ? state.selected : state.activeFile ? [state.activeFile] : [];

  if (mods.range) {
    const anchor = state.anchor && visible.includes(state.anchor)
      ? state.anchor
      : state.activeFile && visible.includes(state.activeFile)
      ? state.activeFile
      : target;
    const range = visibleRange(visible, anchor, target);
    const next = mods.toggle ? [...base, ...range] : range;
    // The anchor stays put, so the next Shift click resizes the same range.
    return settle(inTreeOrder(next, order), anchor);
  }

  const next = base.includes(target) ? base.filter((p) => p !== target) : [...base, target];
  return settle(inTreeOrder(next, order), target);
}

/** Removes one file from the reading stream (its × button). */
export function removeFromSelection(selected: readonly string[], path: string): TreeClickResult {
  return settle(selected.filter((p) => p !== path), path);
}

/**
 * Keeps a selection valid after the tree reloads: deleted or moved files leave
 * it, the rest keep tree order, and fewer than two left ends continuous reading.
 */
export function reconcileSelection(selected: readonly string[], order: readonly string[]): TreeClickResult {
  if (selected.length === 0) return { selected: [], anchor: "", open: null };
  const kept = inTreeOrder(selected, order);
  if (kept.length === selected.length && kept.every((p, i) => p === selected[i])) {
    return { selected: selected.slice(), anchor: "", open: null };
  }
  return settle(kept, kept[0] ?? "");
}

export interface FolderFiles {
  /** At most `cap` files, in tree order. */
  files: string[];
  /** All files below the folder. */
  total: number;
  /** True when files were left out because of the cap. */
  truncated: boolean;
}

function findDir(nodes: FileNode[], dirPath: string): FileNode | null {
  for (const n of nodes) {
    if (!n.isDir) continue;
    if (n.path === dirPath) return n;
    if (n.children && dirPath.startsWith(n.path + "/")) {
      const inner = findDir(n.children, dirPath);
      if (inner) return inner;
    }
  }
  return null;
}

/**
 * Every file below a folder (recursively, in tree order), capped. All kinds are
 * kept: the continuous reader shows each kind in its own way. "" is the root.
 */
export function collectFolderFiles(nodes: FileNode[], folderPath: string, cap = FOLDER_READ_CAP): FolderFiles {
  const clean = folderPath.replace(/^\/+|\/+$/g, "");
  const children = clean ? findDir(nodes, clean)?.children ?? [] : nodes;
  const all = treeFileOrder(children);
  const limit = Math.max(0, cap);
  return { files: all.slice(0, limit), total: all.length, truncated: all.length > limit };
}

// --- Continuous reading: section ids and the two-level outline ---

/** The DOM id of a document's section in the reading stream. */
export function docSectionId(index: number): string {
  return `doc-${index}`;
}

/** The prefix that keeps heading ids unique across documents (`doc-0-h-0`). */
export function docHeadingPrefix(index: number): string {
  return `doc-${index}-`;
}

/** `01`, `02`… the number shown on each section. */
export function docOrdinal(index: number): string {
  return String(index + 1).padStart(2, "0");
}

/** The name a document is shown under: its file name without a Markdown extension. */
export function docTitle(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.(md|markdown|mdx)$/i, "") || base;
}

export interface ContinuousOutlineDoc {
  index: number;
  path: string;
  title: string;
  /** The section id (`doc-0`). */
  id: string;
  /** The document's H1–H4 headings with prefixed ids (`doc-0-h-0`). */
  headings: OutlineHeading[];
}

/**
 * The two-level outline: one entry per document in reading order, each with its
 * own headings. `headingsOf` returns a document's outline with reader ids
 * (`h-0`…), or nothing while it is loading or has no headings.
 */
export function buildContinuousOutline(
  files: readonly string[],
  headingsOf: (path: string) => readonly OutlineHeading[] | undefined
): ContinuousOutlineDoc[] {
  return files.map((path, index) => {
    const prefix = docHeadingPrefix(index);
    const headings = (headingsOf(path) ?? [])
      .filter((h) => h.level >= 1 && h.level <= 4)
      .map((h) => ({ ...h, id: prefix + h.id }));
    return { index, path, title: docTitle(path), id: docSectionId(index), headings };
  });
}

/**
 * Filters the outline: a document stays when its title or path matches, with
 * all its headings; otherwise only its matching headings are kept.
 */
export function filterContinuousOutline(docs: readonly ContinuousOutlineDoc[], query: string): ContinuousOutlineDoc[] {
  const q = query.trim().toLowerCase();
  if (!q) return docs.slice();
  const out: ContinuousOutlineDoc[] = [];
  for (const doc of docs) {
    if (doc.title.toLowerCase().includes(q) || doc.path.toLowerCase().includes(q)) {
      out.push(doc);
      continue;
    }
    const headings = doc.headings.filter((h) => h.text.toLowerCase().includes(q));
    if (headings.length) out.push({ ...doc, headings });
  }
  return out;
}

export interface ContinuousPosition {
  /** The document scrolled to. */
  path: string;
  /** The heading scrolled past in it, or null above its first heading. */
  headingId: string | null;
}

/**
 * Scroll-spy: the last section (and heading inside it) whose top has passed
 * `line`, measured in the same coordinates as the tops given. Before the first
 * section the first document counts as current.
 */
export function positionAt(
  sections: readonly { path: string; top: number; headings: readonly { id: string; top: number }[] }[],
  line: number
): ContinuousPosition | null {
  if (sections.length === 0) return null;
  let current = sections[0]!;
  for (const s of sections) {
    if (s.top <= line) current = s;
    else break;
  }
  let headingId: string | null = null;
  for (const h of current.headings) {
    if (h.top <= line) headingId = h.id;
    else break;
  }
  return { path: current.path, headingId };
}

export type ContinuousDocKind = "markdown" | "image" | "text" | "media" | "html" | "pdf" | "card";

/**
 * How the stream shows a file: Markdown through the reader, images inline,
 * code / text / CSV as a plain block, audio / video in a player, HTML and PDF
 * in a scroll-locked frame; binaries and files over the size limit as a card
 * that opens the file on its own. Players and frames stream from the local
 * asset server, so their size does not matter.
 */
export function continuousDocKind(
  stat: { kind: string; size: number; isBinary: boolean; ext: string },
  maxTextBytes: number
): ContinuousDocKind {
  if (stat.kind === "image") return stat.size <= 20 * 1024 * 1024 ? "image" : "card";
  if (stat.kind === "media") return "media";
  if (stat.kind === "pdf") return "pdf";
  if (stat.kind === "html") return "html";
  if (stat.isBinary || stat.size > maxTextBytes) return "card";
  if (stat.kind === "markdown") return "markdown";
  if (stat.kind === "code" || stat.kind === "table") return "text";
  return "card";
}
