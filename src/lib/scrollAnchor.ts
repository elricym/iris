import { frontmatterFoldEnd } from "./frontmatter";

/**
 * Where a Markdown document is scrolled, in source terms, so the reader and
 * the editor can hand the position to each other: the first visible text's
 * source offset and how far below the scroller's top edge it sits. A ratio is
 * kept as the fallback when the offset can't be located.
 */
export interface ScrollAnchor {
  /** UTF-16 offset in the file of the first visible text. */
  pos: number;
  /** Pixels from the scroller's top edge to that text's top (may be negative). */
  delta: number;
  /** The document was scrolled to the very top. */
  atTop: boolean;
  ratio: number;
}

export function topAnchor(): ScrollAnchor {
  return { pos: 0, delta: 0, atTop: true, ratio: 0 };
}

/** The scrollTop that puts a target (now at viewport y `targetTop`) `delta` px below the scroller's top edge. */
export function scrollTopFor(scrollTop: number, targetTop: number, scrollerTop: number, delta: number): number {
  return Math.max(0, scrollTop + (targetTop - scrollerTop) - delta);
}

/** The first item whose box reaches below the top edge (items in document order). */
export function firstVisible<T extends { top: number; bottom: number }>(items: Iterable<T>, edge: number): T | undefined {
  for (const item of items) if (item.bottom > edge + 1) return item;
  return undefined;
}

/** First character index of a wrapped run whose line top is at or below the edge (binary search). */
export function firstIndexBelow(length: number, topOf: (index: number) => number | undefined, edge: number): number {
  let lo = 0;
  let hi = Math.max(0, length - 1);
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const top = topOf(mid);
    if (top !== undefined && top >= edge - 1) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

const IMAGE_ONLY = /^\s*!\[[^\]\n]*\]\([^)\n]*\)\s*$/;

/**
 * Where the editor's cursor starts when editing begins without a selection:
 * the first visible line, never inside the frontmatter (that would unfold it
 * and push the text down) and not on an image-only line (its source would
 * replace the image). At the top of the document that is the body's first line.
 */
export function initialCursor(doc: string, anchor?: ScrollAnchor | null): number {
  const bodyStart = frontmatterFoldEnd(doc);
  if (!anchor || anchor.atTop || anchor.pos <= bodyStart) return bodyStart;
  let pos = Math.min(Math.max(anchor.pos, bodyStart), doc.length);
  pos = doc.lastIndexOf("\n", pos - 1) + 1; // start of that line
  for (let i = 0; i < 20; i++) {
    const nl = doc.indexOf("\n", pos);
    const line = doc.slice(pos, nl < 0 ? doc.length : nl);
    if (!IMAGE_ONLY.test(line) || nl < 0) break;
    pos = nl + 1;
  }
  return pos;
}

/**
 * Focuses the editor without letting the browser scroll it: CodeMirror's
 * `focus()` focuses with `preventScroll` and syncs the DOM selection to the
 * editor's (a bare `contentDOM.focus()` would let the browser put the caret at
 * offset 0, inside the frontmatter); any scroll WebKit still does to reveal
 * the caret is undone.
 */
export function focusWithoutScroll(view: { focus(): void }, scroller: { scrollTop: number } | null): void {
  const top = scroller?.scrollTop;
  view.focus();
  if (scroller && top !== undefined && scroller.scrollTop !== top) scroller.scrollTop = top;
}
