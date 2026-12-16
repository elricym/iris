import { annotationSegments, noteClass } from "./annotations";
import type { Annotation } from "../mygo";

// Index rendered text in source order. Renderer whitespace and fenced-code controls
// do not correspond to Markdown text. Never use DOM offsets directly as file offsets.
export function visibleSource(doc: string) {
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
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let cursor = 0;
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    if (!node.data.trim() || !node.parentElement?.closest(".md-html-chunk")) continue;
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
