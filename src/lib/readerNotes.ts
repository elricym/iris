import { frontMatter } from "./frontMatter";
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
  const positions = new WeakMap<Node, number>();
  const marks: HTMLElement[] = [];
  const pinned = new Set<string>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let cursor = frontMatter(source)?.body ?? 0;
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  const splitParents = new Set<HTMLElement>();
  for (let node of nodes) {
    if (!node.data.trim() || !node.parentElement?.closest(".md-html-chunk")) continue;
    // Marked removes the list indentation after a soft break. Map each
    // rendered line independently so source offsets still include it.
    if (node.parentElement.closest("li") && node.data.includes("\n")) {
      splitParents.add(node.parentElement);
      for (const part of node.data.split("\n").slice(0, -1)) {
        const rest = node.splitText(part.length + 1);
        indexText(node);
        node = rest;
      }
    }
    indexText(node);
  }
  function indexText(node: Text) {
    if (!node.data.trim()) return;
    const text = node.data;
    let start = doc.indexOf(text, cursor);
    if (start === -1) {
      const trimmed = doc.indexOf(text.trim(), cursor);
      if (trimmed < 0) return;
      start = trimmed - text.indexOf(text.trim());
    }
    cursor = start + text.length;
    positions.set(node, start);
    let tail = node;
    let offset = start;
    for (const note of segments) {
      if (note.from < 0 || note.to <= offset || note.from >= cursor) continue;
      if (note.from > offset) {
        tail = tail.splitText(note.from - offset);
        offset = note.from;
        positions.set(tail, offset);
      }
      const part = tail;
      if (note.to < cursor) {
        tail = part.splitText(note.to - offset);
        offset = note.to;
        positions.set(tail, offset);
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
      if (note.to >= cursor) break;
    }
  }
  return {
    span(range: Range) {
      const a = positions.get(range.startContainer),
        b = positions.get(range.endContainer);
      if (a === undefined || b === undefined) return null;
      return { from: a + range.startOffset, to: b + range.endOffset };
    },
    clear() {
      const parents = new Set(marks.map((m) => m.parentElement));
      for (const mark of marks) mark.replaceWith(...mark.childNodes);
      for (const p of splitParents) parents.add(p);
      for (const p of parents) p?.normalize();
    },
  };
}
