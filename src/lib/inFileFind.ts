/**
 * Pure text matching + DOM in-file find engine.
 *
 * Uses the CSS Custom Highlight API (`CSS.highlights`) when available so
 * highlighting never mutates the DOM tree, with an automatic `<mark>` wrapper
 * fallback for environments without `CSS.highlights`.
 */

export const MAX_FIND_MATCHES = 5000;
export const MAX_PREFILL_SELECTION_CHARS = 120;

export interface FindOptions {
  caseSensitive: boolean;
}

export interface TextMatchSpan {
  start: number;
  end: number;
}

export interface DocumentFindResult {
  total: number;
  /** 0-based active match index, or -1 when `total === 0`. */
  current: number;
  capped: boolean;
}

export interface DocumentFindTarget {
  /** Run or update search; when `preserveCurrent` is true, keeps the active index clamped if possible. */
  search: (query: string, options: FindOptions, preserveCurrent?: boolean) => DocumentFindResult;
  /** Jump to next (+1) or previous (-1) match and scroll it into view. */
  step: (delta: 1 | -1) => DocumentFindResult;
  /** Clear highlights; optionally focus/select the last active match (used by editable CodeMirror views). */
  clear: (focusActiveMatch?: boolean) => void;
  /** Currently selected single-line text to prefill the find box on Cmd+F. */
  getSelectedText?: () => string;
}

export const EMPTY_FIND_RESULT: DocumentFindResult = {
  total: 0,
  current: -1,
  capped: false,
};

/** Normalizes a selection string for pre-filling the find bar (single line, bounded length). */
export function extractPrefillSelection(raw: string): string {
  if (!raw || /[\r\n]/.test(raw)) return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PREFILL_SELECTION_CHARS) return "";
  return raw.length <= MAX_PREFILL_SELECTION_CHARS ? raw : trimmed;
}

/**
 * Finds all non-overlapping occurrences of `query` in `text`.
 * Returns UTF-16 offsets valid for both JS strings and DOM `Range` offsets.
 */
export function findTextMatches(
  text: string,
  query: string,
  options: FindOptions,
  limit = MAX_FIND_MATCHES
): { spans: TextMatchSpan[]; capped: boolean } {
  if (!query || !text || limit <= 0) {
    return { spans: [], capped: false };
  }

  if (options.caseSensitive) {
    return findExact(text, query, limit);
  }

  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  // Fast path: 1:1 UTF-16 code-unit length preservation (true for >99.99% of strings).
  if (lowerText.length === text.length && lowerQuery.length === query.length) {
    return findExact(lowerText, lowerQuery, limit);
  }

  // Slow path: Unicode characters whose lowercase expands/contracts (e.g. U+0130 "İ").
  const foldedParts: string[] = [];
  const origStart: number[] = [];
  const origEnd: number[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const folded = text.slice(i, i + step).toLowerCase();
    for (let k = 0; k < folded.length; k++) {
      origStart.push(i);
      origEnd.push(i + step);
    }
    foldedParts.push(folded);
    i += step;
  }

  const foldedText = foldedParts.join("");
  const needle = lowerQuery;
  if (!needle) return { spans: [], capped: false };

  const spans: TextMatchSpan[] = [];
  let pos = 0;
  let capped = false;
  while (pos <= foldedText.length - needle.length) {
    const idx = foldedText.indexOf(needle, pos);
    if (idx === -1) break;
    if (spans.length >= limit) {
      capped = true;
      break;
    }
    const start = origStart[idx] ?? 0;
    const end = origEnd[idx + needle.length - 1] ?? text.length;
    spans.push({ start, end });
    pos = idx + needle.length;
  }
  return { spans, capped };
}

function findExact(
  haystack: string,
  needle: string,
  limit: number
): { spans: TextMatchSpan[]; capped: boolean } {
  const spans: TextMatchSpan[] = [];
  const nLen = needle.length;
  let pos = 0;
  let capped = false;
  while (pos <= haystack.length - nLen) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    if (spans.length >= limit) {
      capped = true;
      break;
    }
    spans.push({ start: idx, end: idx + nLen });
    pos = idx + nLen;
  }
  return { spans, capped };
}

/** Wraps around `[0, total - 1]` when stepping forward (+1) or backward (-1). */
export function stepMatchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) {
    return delta > 0 ? 0 : total - 1;
  }
  return (current + delta + total) % total;
}

/**
 * Picks the first match positioned at or below the current viewport top,
 * wrapping to index 0 when every match is above the viewport.
 */
export function pickInitialMatchIndex(tops: number[], viewportTop: number): number {
  if (tops.length === 0) return -1;
  for (let i = 0; i < tops.length; i++) {
    if (tops[i]! >= viewportTop - 8) return i;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// DOM search & CSS Custom Highlight API (+ <mark> fallback)
// ---------------------------------------------------------------------------

const IGNORED_SELECTOR =
  "script, style, noscript, textarea, input, select, .cb-header, .cr-doc-actions, .cr-embed-bar, .viewer-toolbar, .doc-find-bar, .selection-box, [aria-hidden='true'], [data-find-ignore]";

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIALOG",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

function isBlockBoundary(el: Element): boolean {
  return BLOCK_TAGS.has(el.tagName) || el.classList.contains("cb-line");
}

function isIgnoredElement(el: Element): boolean {
  if (el.hasAttribute("hidden")) return true;
  if (el instanceof HTMLElement && el.style.display === "none") return true;
  return el.matches(IGNORED_SELECTOR);
}

function nearestBlockContainer(node: Text, root: HTMLElement): Element {
  let cur: Element | null = node.parentElement;
  while (cur && cur !== root) {
    if (isBlockBoundary(cur)) return cur;
    cur = cur.parentElement;
  }
  return root;
}

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

interface TextRun {
  text: string;
  segments: TextSegment[];
}

/**
 * Collects contiguous inline text runs inside `root` via `TreeWalker`,
 * keeping matches able to span inline elements (`<strong>`, Shiki `<span>`s)
 * without crossing block boundaries, `<br>`, or UI chrome.
 */
export function collectSearchableTextRuns(root: HTMLElement): TextRun[] {
  const runs: TextRun[] = [];
  let currentKey: Element | null = null;
  let currentParts: string[] = [];
  let currentSegments: TextSegment[] = [];
  let currentLen = 0;

  const flush = () => {
    if (currentSegments.length > 0) {
      runs.push({ text: currentParts.join(""), segments: currentSegments });
      currentParts = [];
      currentSegments = [];
      currentLen = 0;
    }
    currentKey = null;
  };

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as Element;
        if (isIgnoredElement(el)) {
          flush();
          return NodeFilter.FILTER_REJECT;
        }
        if (el.tagName === "BR" || isBlockBoundary(el)) {
          return NodeFilter.FILTER_ACCEPT;
        }
        return NodeFilter.FILTER_SKIP;
      }
      const value = node.nodeValue;
      if (!value) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let cur = walker.nextNode();
  while (cur) {
    if (cur.nodeType === Node.ELEMENT_NODE) {
      // Encountered a <br> or block element boundary.
      flush();
    } else if (cur.nodeType === Node.TEXT_NODE) {
      const textNode = cur as Text;
      const value = textNode.nodeValue ?? "";
      if (value.length > 0) {
        const block = nearestBlockContainer(textNode, root);
        if (currentKey !== block) {
          flush();
          currentKey = block;
        }
        currentParts.push(value);
        currentSegments.push({ node: textNode, start: currentLen, end: currentLen + value.length });
        currentLen += value.length;
      }
    }
    cur = walker.nextNode();
  }
  flush();

  return runs;
}

function locateSegment(segments: TextSegment[], offset: number): { node: Text; localOffset: number } | null {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid]!;
    if (offset < seg.start) {
      hi = mid - 1;
    } else if (offset >= seg.end) {
      lo = mid + 1;
    } else {
      return { node: seg.node, localOffset: offset - seg.start };
    }
  }
  return null;
}

/** Builds DOM `Range` objects for every match inside `root`. */
export function collectDomMatchRanges(
  root: HTMLElement,
  query: string,
  options: FindOptions,
  limit = MAX_FIND_MATCHES
): { ranges: Range[]; capped: boolean } {
  if (!query) return { ranges: [], capped: false };
  const runs = collectSearchableTextRuns(root);
  const ranges: Range[] = [];
  let capped = false;

  for (const run of runs) {
    const remaining = limit - ranges.length;
    if (remaining <= 0) {
      // Check if another match exists in this run so `capped` stays accurate.
      const probe = findTextMatches(run.text, query, options, 1);
      if (probe.spans.length > 0) {
        capped = true;
        break;
      }
      continue;
    }
    const found = findTextMatches(run.text, query, options, remaining);
    if (found.capped) capped = true;
    for (const span of found.spans) {
      const startLoc = locateSegment(run.segments, span.start);
      const endLoc = locateSegment(run.segments, span.end - 1);
      if (!startLoc || !endLoc) continue;
      const range = document.createRange();
      range.setStart(startLoc.node, startLoc.localOffset);
      range.setEnd(endLoc.node, endLoc.localOffset + 1);
      ranges.push(range);
    }
    if (capped) break;
  }

  return { ranges, capped };
}

// ---------------------------------------------------------------------------
// Highlight rendering (CSS Custom Highlight API + <mark> fallback)
// ---------------------------------------------------------------------------

export const HIGHLIGHT_MATCH_NAME = "iris-find-match";
export const HIGHLIGHT_CURRENT_NAME = "iris-find-current";

interface OwnerHighlightState {
  matches: Range[];
  current: Range | null;
}

const ownerRegistry = new Map<string, OwnerHighlightState>();

export function supportsCustomHighlights(): boolean {
  return (
    typeof CSS !== "undefined" &&
    "highlights" in CSS &&
    CSS.highlights != null &&
    typeof Highlight !== "undefined"
  );
}

function syncCssHighlightRegistry(): void {
  if (!supportsCustomHighlights()) return;
  const allMatches: Range[] = [];
  const allCurrent: Range[] = [];
  for (const state of ownerRegistry.values()) {
    for (const r of state.matches) allMatches.push(r);
    if (state.current) allCurrent.push(state.current);
  }

  if (allMatches.length > 0) {
    const matchHighlight = new Highlight(...allMatches);
    matchHighlight.priority = 1;
    CSS.highlights.set(HIGHLIGHT_MATCH_NAME, matchHighlight);
  } else {
    CSS.highlights.delete(HIGHLIGHT_MATCH_NAME);
  }

  if (allCurrent.length > 0) {
    const currentHighlight = new Highlight(...allCurrent);
    currentHighlight.priority = 2;
    CSS.highlights.set(HIGHLIGHT_CURRENT_NAME, currentHighlight);
  } else {
    CSS.highlights.delete(HIGHLIGHT_CURRENT_NAME);
  }
}

interface TextNodeSlice {
  node: Text;
  start: number;
  end: number;
  matchIndex: number;
}

function collectRangeTextSlices(range: Range, matchIndex: number): TextNodeSlice[] {
  const slices: TextNodeSlice[] = [];
  if (range.startContainer === range.endContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
    if (range.endOffset > range.startOffset) {
      slices.push({
        node: range.startContainer as Text,
        start: range.startOffset,
        end: range.endOffset,
        matchIndex,
      });
    }
    return slices;
  }

  const ancestor = range.commonAncestorContainer;
  const walker = document.createTreeWalker(ancestor, NodeFilter.SHOW_TEXT);
  let cur = walker.nextNode();
  let inside = false;
  while (cur) {
    if (cur === range.startContainer) inside = true;
    if (inside) {
      const textNode = cur as Text;
      const len = textNode.nodeValue?.length ?? 0;
      const start = cur === range.startContainer ? range.startOffset : 0;
      const end = cur === range.endContainer ? range.endOffset : len;
      if (end > start) {
        slices.push({ node: textNode, start, end, matchIndex });
      }
    }
    if (cur === range.endContainer) break;
    cur = walker.nextNode();
  }
  return slices;
}

interface FallbackMarkHandle {
  marksByMatch: HTMLElement[][];
  setActive: (index: number) => void;
  cleanup: () => void;
}

function applyFallbackMarks(ranges: Range[], activeIndex: number, ownerId: string): FallbackMarkHandle {
  const slicesByNode = new Map<Text, TextNodeSlice[]>();
  const marksByMatch: HTMLElement[][] = ranges.map(() => []);

  for (let i = 0; i < ranges.length; i++) {
    const slices = collectRangeTextSlices(ranges[i]!, i);
    for (const slice of slices) {
      let list = slicesByNode.get(slice.node);
      if (!list) {
        list = [];
        slicesByNode.set(slice.node, list);
      }
      list.push(slice);
    }
  }

  const allMarks: HTMLElement[] = [];

  for (const [textNode, slices] of slicesByNode.entries()) {
    const text = textNode.nodeValue ?? "";
    slices.sort((a, b) => a.start - b.start);
    const frag = document.createDocumentFragment();
    let cursor = 0;
    for (const slice of slices) {
      if (slice.start < cursor) continue;
      if (slice.start > cursor) {
        frag.append(text.slice(cursor, slice.start));
      }
      const mark = document.createElement("mark");
      mark.className = slice.matchIndex === activeIndex ? "iris-find-mark is-current" : "iris-find-mark";
      mark.dataset.findOwner = ownerId;
      mark.textContent = text.slice(slice.start, slice.end);
      frag.append(mark);
      marksByMatch[slice.matchIndex]!.push(mark);
      allMarks.push(mark);
      cursor = slice.end;
    }
    if (cursor < text.length) {
      frag.append(text.slice(cursor));
    }
    textNode.replaceWith(frag);
  }

  let currentActive = activeIndex;
  const setActive = (nextIndex: number) => {
    if (currentActive >= 0 && marksByMatch[currentActive]) {
      for (const m of marksByMatch[currentActive]!) m.classList.remove("is-current");
    }
    currentActive = nextIndex;
    if (currentActive >= 0 && marksByMatch[currentActive]) {
      for (const m of marksByMatch[currentActive]!) m.classList.add("is-current");
    }
  };

  const cleanup = () => {
    const touchedParents = new Set<Node>();
    for (const mark of allMarks) {
      const parent = mark.parentNode;
      if (!parent) continue;
      touchedParents.add(parent);
      parent.replaceChild(document.createTextNode(mark.textContent ?? ""), mark);
    }
    for (const parent of touchedParents) {
      parent.normalize();
    }
  };

  return { marksByMatch, setActive, cleanup };
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/** Scrolls `target` (a `Range` or `<mark>` element) comfortably into view inside `scroller`, clearing the floating find bar. */
export function scrollDomMatchIntoView(target: Range | HTMLElement, scroller: HTMLElement | null): void {
  const rect =
    target instanceof Range
      ? target.getClientRects()[0] ?? target.getBoundingClientRect()
      : target.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0)) {
    return;
  }

  if (!scroller) {
    if (!(target instanceof Range)) {
      target.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    }
    return;
  }

  const sRect = scroller.getBoundingClientRect();
  const topPad = 76;
  const bottomPad = 48;
  const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";

  let nextTop: number | null = null;
  if (rect.top < sRect.top + topPad || rect.bottom > sRect.bottom - bottomPad) {
    const desiredOffset = Math.max(topPad, scroller.clientHeight * 0.35);
    const rawTop = scroller.scrollTop + (rect.top - sRect.top) - desiredOffset;
    nextTop = Math.max(0, Math.min(rawTop, scroller.scrollHeight - scroller.clientHeight));
  }

  let nextLeft: number | null = null;
  if (scroller.scrollWidth > scroller.clientWidth) {
    if (rect.left < sRect.left + 24 || rect.right > sRect.right - 24) {
      const rawLeft = scroller.scrollLeft + (rect.left - sRect.left) - scroller.clientWidth * 0.3;
      nextLeft = Math.max(0, Math.min(rawLeft, scroller.scrollWidth - scroller.clientWidth));
    }
  }

  if (nextTop !== null || nextLeft !== null) {
    scroller.scrollTo({
      top: nextTop ?? scroller.scrollTop,
      left: nextLeft ?? scroller.scrollLeft,
      behavior,
    });
  }
}

export interface DomFindController extends DocumentFindTarget {
  /** True while the `<mark>` fallback is mutating the DOM (so MutationObserver can ignore it). */
  isMutatingDom: () => boolean;
}

/**
 * Creates a DOM-backed `DocumentFindTarget` for read-only views (MarkdownReader,
 * ContinuousReader, NotionPageView, CSV table, FilePreviewDialog).
 */
export function createDomFindController(
  ownerId: string,
  getRoot: () => HTMLElement | null,
  getScroller: () => HTMLElement | null
): DomFindController {
  let ranges: Range[] = [];
  let current = -1;
  let capped = false;
  let fallback: FallbackMarkHandle | null = null;
  let mutating = false;

  const clearFallback = () => {
    if (!fallback) return;
    mutating = true;
    try {
      fallback.cleanup();
    } finally {
      fallback = null;
      mutating = false;
    }
  };

  const applyHighlights = (shouldScroll: boolean) => {
    const scroller = getScroller();
    if (supportsCustomHighlights()) {
      const activeRange = current >= 0 ? ranges[current] ?? null : null;
      if (ranges.length > 0) {
        ownerRegistry.set(ownerId, { matches: ranges, current: activeRange });
      } else {
        ownerRegistry.delete(ownerId);
      }
      syncCssHighlightRegistry();
      if (shouldScroll && activeRange) {
        scrollDomMatchIntoView(activeRange, scroller);
      }
      return;
    }

    if (fallback) {
      fallback.setActive(current);
      if (shouldScroll && current >= 0) {
        const mark = fallback.marksByMatch[current]?.[0];
        if (mark) scrollDomMatchIntoView(mark, scroller);
      }
    }
  };

  return {
    isMutatingDom: () => mutating,

    search(query, options, preserveCurrent = false) {
      clearFallback();
      const root = getRoot();
      if (!root || !query) {
        ranges = [];
        current = -1;
        capped = false;
        ownerRegistry.delete(ownerId);
        syncCssHighlightRegistry();
        return EMPTY_FIND_RESULT;
      }

      const collected = collectDomMatchRanges(root, query, options);
      ranges = collected.ranges;
      capped = collected.capped;

      if (ranges.length === 0) {
        current = -1;
        ownerRegistry.delete(ownerId);
        syncCssHighlightRegistry();
        return { total: 0, current: -1, capped: false };
      }

      // A later reader batch can supply the first hit for an open query.
      // Reveal it once, then leave the viewport alone as more hits arrive.
      const keepMatch = preserveCurrent && current >= 0;
      if (keepMatch) {
        current = Math.min(current, ranges.length - 1);
      } else {
        const scroller = getScroller();
        const viewportTop = scroller ? scroller.getBoundingClientRect().top + 56 : 0;
        const tops = ranges.map((r) => {
          const rect = r.getClientRects()[0] ?? r.getBoundingClientRect();
          return rect.top;
        });
        current = pickInitialMatchIndex(tops, viewportTop);
      }

      if (!supportsCustomHighlights()) {
        mutating = true;
        try {
          fallback = applyFallbackMarks(ranges, current, ownerId);
        } finally {
          mutating = false;
        }
      }

      applyHighlights(!keepMatch);
      return { total: ranges.length, current, capped };
    },

    step(delta) {
      if (ranges.length === 0) return EMPTY_FIND_RESULT;
      current = stepMatchIndex(current, ranges.length, delta);
      applyHighlights(true);
      return { total: ranges.length, current, capped };
    },

    clear() {
      clearFallback();
      ranges = [];
      current = -1;
      capped = false;
      ownerRegistry.delete(ownerId);
      syncCssHighlightRegistry();
    },

    getSelectedText() {
      const root = getRoot();
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      if (!root || !sel || sel.isCollapsed || !sel.anchorNode || !root.contains(sel.anchorNode)) {
        return "";
      }
      return extractPrefillSelection(sel.toString());
    },
  };
}
