import { annotationSegments, noteClass } from "./annotations";
import type { Annotation } from "../mygo";
import { parseFrontmatter } from "./frontmatter";
import { firstIndexBelow, type ScrollAnchor } from "./scrollAnchor";

// Index rendered text in source order. Renderer whitespace and fenced-code controls
// do not correspond to Markdown text. Never use DOM offsets directly as file offsets.
export function visibleSource(doc: string) {
  // The frontmatter is shown as a property bar, not as document text.
  const fm = parseFrontmatter(doc);
  if (fm) doc = "\0".repeat(fm.end) + doc.slice(fm.end);
  // Mask non-rendered destinations and code panels without shifting UTF-16 offsets.
  return doc.replace(
    /^`{3,}[^\n]*\n[\s\S]*?^`{3,}\s*$|^~{3,}[^\n]*\n[\s\S]*?^~{3,}\s*$|\]\([^\n)]*\)|\[\[[^\]\n|]+\|/gm,
    (part) => "\0".repeat(part.length),
  );
}

export function indexReader(root: HTMLElement, source: string, notes: Annotation[]) {
  const doc = visibleSource(source);
  const segments = annotationSegments(notes);
  const positions = new WeakMap<Node, { offset: number; start: number }[]>();
  const marks: HTMLElement[] = [];
  const pinned = new Set<string>();
  let cursor = 0;
  // Progressive commits only append complete blocks. Keep the source cursor
  // and existing marks/selection intact instead of rescanning the prefix.
  function append(block: Node) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    for (const node of nodes) indexNode(node);
  }
  append(root);
  function indexNode(node: Text) {
    if (!node.data.trim() || !node.parentElement?.closest(".md-html-chunk")) return;
    // Marked strips continuation indentation. Record offsets without splitting
    // the reader's text nodes until an actual highlight intersects the text.
    const lines = node.parentElement.closest("li") ? node.data.split(/(?<=\n)/) : [node.data];
    let tail = node;
    let offset = 0;
    for (const text of lines) {
      let start = doc.indexOf(text, cursor);
      if (start < 0 && text.trim()) {
        const trimmed = doc.indexOf(text.trim(), cursor);
        if (trimmed >= 0) start = trimmed - text.indexOf(text.trim());
      }
      if (start < 0 || !text.trim()) {
        offset += text.length;
        continue;
      }
      cursor = start + text.length;
      const points = positions.get(tail) ?? [];
      points.push({ offset, start });
      positions.set(tail, points);
      for (const note of segments) {
        if (note.from >= cursor) break;
        if (note.to <= start) continue;
        const left = Math.max(start, note.from);
        const right = Math.min(cursor, note.to);
        const cut = offset + left - start;
        if (cut > 0) {
          tail = tail.splitText(cut);
          positions.set(tail, [{ offset: 0, start: left }]);
        }
        const part = tail;
        if (right - left < part.length) {
          tail = part.splitText(right - left);
          positions.set(tail, [{ offset: 0, start: right }]);
        }
        const mark = document.createElement("mark");
        mark.className = noteClass(note);
        for (const comment of note.comments) {
          if (pinned.has(comment.id)) continue;
          mark.classList.add("note-pin");
          pinned.add(comment.id);
        }
        mark.dataset.noteId = note.ids;
        mark.title = note.comments.map((n) => n.comment).join("\n");
        part.replaceWith(mark);
        mark.append(part);
        marks.push(mark);
        offset = 0;
        start = right;
        if (right === cursor) break;
      }
      offset += cursor - start;
    }
  }
  function sourceOffset(node: Node, offset: number) {
    const points = positions.get(node);
    if (!points) return;
    for (let i = points.length - 1; i >= 0; i--) {
      const point = points[i]!;
      if (point.offset <= offset) return point.start + offset - point.offset;
    }
  }
  return {
    append,
    sourceOffset,
    span(range: Range) {
      const from = sourceOffset(range.startContainer, range.startOffset);
      const to = sourceOffset(range.endContainer, range.endOffset);
      return from === undefined || to === undefined ? null : { from, to };
    },
    clear() {
      const parents = new Set(marks.map((m) => m.parentElement));
      for (const mark of marks) mark.replaceWith(...mark.childNodes);
      for (const p of parents) p?.normalize();
    },
  };
}

// Search and #L links refer to source lines. Locate the corresponding rendered
// block on demand without injecting IDs or changing the Markdown renderer.
export function readerLineTarget(root: HTMLElement, content: string, line: number) {
  const doc = content.replace(/\r\n?/g, "\n");
  const lines = doc.split("\n");
  const target = Math.min(lines.length, Math.max(1, line));
  const fm = parseFrontmatter(doc);
  if (fm && target <= fm.endLine) return root.querySelector<HTMLElement>(".md-frontmatter");
  let pos = 0,
    fence = "",
    codeIndex = -1,
    codeStart = 0;
  for (let i = 1; i <= target; i++) {
    const text = lines[i - 1]!;
    const marker = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    if (!fence && marker) {
      fence = marker;
      codeStart = i;
      codeIndex++;
    }
    if (i === target) break;
    if (i !== codeStart && fence && marker?.startsWith(fence)) fence = "";
    pos += text.length + 1;
  }
  if (fence) {
    const code = root.querySelectorAll<HTMLElement>(".cb-root")[codeIndex];
    if (code) return code.querySelectorAll<HTMLElement>(".cb-line")[target - codeStart - 1] ?? code;
  }
  const index = indexReader(root, doc, []);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let previous: HTMLElement | null = null;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const end = index.sourceOffset(node, node.length);
    if (end === undefined) continue;
    previous =
      node.parentElement?.closest<HTMLElement>("tr,li,p,h1,h2,h3,h4,h5,h6,blockquote") ??
      node.parentElement;
    if (end > pos) break;
  }
  return previous;
}

// Fenced code blocks in source order: the reader renders each as a `.cb-root`
// whose `.cb-line`s are the lines between the fences.
function fencedBlocks(doc: string) {
  const blocks: { open: number; end: number; lines: number[] }[] = [];
  let fence = "";
  let current: { open: number; end: number; lines: number[] } | null = null;
  let pos = 0;
  for (const text of doc.split("\n")) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    if (!current && marker) {
      fence = marker;
      current = { open: pos, end: doc.length, lines: [] };
      blocks.push(current);
    } else if (current && marker?.startsWith(fence) && !text.trim().slice(marker.length).trim()) {
      current.end = pos + text.length;
      current = null;
    } else if (current) {
      current.lines.push(pos);
    }
    pos += text.length + 1;
  }
  return blocks;
}

function charTop(range: Range, node: Text, index: number): number | undefined {
  range.setStart(node, index);
  range.setEnd(node, Math.min(node.length, index + 1));
  const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
  return rect.height || rect.width ? rect.top : undefined;
}

/**
 * The first text visible in the reader as a source position, and how far
 * below the scroller's top edge it is. Frontmatter, fenced code and prose are
 * located in the source the same way the editor addresses them.
 */
export function readerScrollAnchor(scroller: HTMLElement, content: string): Omit<ScrollAnchor, "ratio"> | null {
  const doc = content.replace(/\r\n?/g, "\n");
  const edge = scroller.getBoundingClientRect().top;
  if (scroller.scrollTop < 1) return { pos: 0, delta: 0, atTop: true };
  const bar = scroller.querySelector<HTMLElement>(".md-frontmatter");
  if (bar) {
    const rect = bar.getBoundingClientRect();
    if (rect.bottom > edge + 1) return { pos: 0, delta: rect.top - edge, atTop: false };
  }
  const index = indexReader(scroller, doc, []);
  const blocks = fencedBlocks(doc);
  const roots = [...scroller.querySelectorAll<HTMLElement>(".cb-root")];
  const range = document.createRange();
  const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!node.data.trim()) continue;
    const codeLine = node.parentElement?.closest<HTMLElement>(".cb-line");
    let pos: number | undefined;
    if (codeLine) {
      const root = codeLine.closest<HTMLElement>(".cb-root");
      const block = blocks[root ? roots.indexOf(root) : -1];
      const lineIndex = root ? [...root.querySelectorAll(".cb-line")].indexOf(codeLine) : -1;
      pos = block?.lines[lineIndex];
    } else {
      pos = index.sourceOffset(node, 0);
    }
    if (pos === undefined) continue;
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (rect.bottom <= edge + 1) continue;
    let k = 0;
    if (!codeLine && rect.top < edge) {
      // A wrapped paragraph straddling the edge: its first fully visible line.
      k = firstIndexBelow(node.length, (i) => charTop(range, node, i), edge);
      pos = index.sourceOffset(node, k) ?? pos;
    }
    const top = codeLine ? codeLine.getBoundingClientRect().top : charTop(range, node, k) ?? rect.top;
    return { pos, delta: top - edge, atTop: false };
  }
  return null;
}

/** The viewport y of the reader text at a source position, or null when it isn't rendered. */
export function readerPositionTop(scroller: HTMLElement, content: string, pos: number): number | null {
  const doc = content.replace(/\r\n?/g, "\n");
  const fm = parseFrontmatter(doc);
  if (fm && pos < fm.end) return scroller.querySelector<HTMLElement>(".md-frontmatter")?.getBoundingClientRect().top ?? null;
  const blocks = fencedBlocks(doc);
  const blockIndex = blocks.findIndex((b) => pos >= b.open && pos <= b.end);
  if (blockIndex >= 0) {
    const lines = blocks[blockIndex]!.lines;
    let line = 0;
    while (line + 1 < lines.length && lines[line + 1]! <= pos) line++;
    const root = scroller.querySelectorAll<HTMLElement>(".cb-root")[blockIndex];
    const el = root?.querySelectorAll<HTMLElement>(".cb-line")[line] ?? root;
    if (el) return el.getBoundingClientRect().top;
  }
  const index = indexReader(scroller, doc, []);
  const range = document.createRange();
  const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!node.data.trim()) continue;
    const start = index.sourceOffset(node, 0);
    const end = index.sourceOffset(node, node.length);
    if (start === undefined || end === undefined || end <= pos) continue;
    const k = Math.min(Math.max(0, pos - start), Math.max(0, node.length - 1));
    return charTop(range, node, k) ?? node.parentElement?.getBoundingClientRect().top ?? null;
  }
  return null;
}
