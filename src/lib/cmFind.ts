import { EditorSelection, RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type KeyBinding, type ViewUpdate } from "@codemirror/view";
import { searchKeymap } from "@codemirror/search";
import {
  EMPTY_FIND_RESULT,
  extractPrefillSelection,
  findTextMatches,
  stepMatchIndex,
  type DocumentFindResult,
  type DocumentFindTarget,
  type FindOptions,
  type TextMatchSpan,
} from "./inFileFind";

/**
 * Subset of CodeMirror's `searchKeymap` that keeps editor-only multi-cursor and
 * go-to-line bindings (`Mod-d`, `Mod-Shift-l`, `Mod-Alt-g`) while letting Iris's
 * unified `DocumentFindBar` own `Mod-f`, `Mod-g`, `F3`, and `Escape`.
 */
export const editorSearchKeymap: readonly KeyBinding[] = searchKeymap.filter(
  (b) => b.key !== "Mod-f" && b.key !== "F3" && b.key !== "Mod-g" && b.key !== "Escape"
);

export interface CmFindState {
  query: string;
  caseSensitive: boolean;
  activeFrom: number;
  activeTo: number;
}

export const setCmFindEffect = StateEffect.define<CmFindState | null>();

export const cmFindField = StateField.define<CmFindState | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setCmFindEffect)) {
        return effect.value;
      }
    }
    if (value && tr.docChanged && value.activeFrom >= 0 && value.activeTo >= value.activeFrom) {
      return {
        ...value,
        activeFrom: tr.changes.mapPos(value.activeFrom, 1),
        activeTo: tr.changes.mapPos(value.activeTo, -1),
      };
    }
    return value;
  },
});

const matchDeco = Decoration.mark({ class: "cm-iris-find-match" });
const currentDeco = Decoration.mark({ class: "cm-iris-find-match cm-iris-find-current" });

const cmFindHighlighter = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }

    update(update: ViewUpdate) {
      const prev = update.startState.field(cmFindField);
      const next = update.state.field(cmFindField);
      if (prev !== next || update.docChanged || update.viewportChanged) {
        this.decorations = this.build(update.view);
      }
    }

    build(view: EditorView): DecorationSet {
      const state = view.state.field(cmFindField);
      if (!state || !state.query) return Decoration.none;

      const doc = view.state.doc;
      const docLen = doc.length;
      const pad = Math.min(256, state.query.length);
      const builder = new RangeSetBuilder<Decoration>();
      let lastEnd = -1;

      for (const range of view.visibleRanges) {
        const segFrom = Math.max(0, range.from - pad);
        const segTo = Math.min(docLen, range.to + pad);
        if (segTo <= segFrom) continue;
        const slice = doc.sliceString(segFrom, segTo);
        const { spans } = findTextMatches(slice, state.query, { caseSensitive: state.caseSensitive });
        for (const span of spans) {
          const absFrom = segFrom + span.start;
          const absTo = segFrom + span.end;
          if (absFrom < lastEnd || absTo <= absFrom) continue;
          const isCurrent = absFrom === state.activeFrom && absTo === state.activeTo;
          builder.add(absFrom, absTo, isCurrent ? currentDeco : matchDeco);
          lastEnd = absTo;
        }
      }

      return builder.finish();
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

/** CodeMirror 6 extension that highlights active in-file find matches in the viewport. */
export function cmFindExtension(): Extension {
  return [cmFindField, cmFindHighlighter];
}

function cmScrollerOf(view: EditorView): HTMLElement | null {
  return view.dom.closest<HTMLElement>(".cm-editor-host, .code-cm-host") ?? view.scrollDOM;
}

function visibleTopDocPos(view: EditorView): number {
  const scroller = cmScrollerOf(view);
  if (scroller) {
    const rect = scroller.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const pos = view.posAtCoords({ x: rect.left + 40, y: rect.top + 56 });
      if (pos !== null) return pos;
    }
  }
  return view.viewport.from;
}

function smoothScrollCmToRange(view: EditorView, from: number, to: number): boolean {
  if (typeof window === "undefined") return false;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
  const scroller = cmScrollerOf(view);
  if (!scroller || scroller.clientHeight <= 0 || scroller.scrollHeight <= scroller.clientHeight) {
    return false;
  }
  const block = view.lineBlockAt(from);
  const sRect = scroller.getBoundingClientRect();
  const cRect = view.contentDOM.getBoundingClientRect();
  if (sRect.height <= 0) return false;
  const contentTop = cRect.top - sRect.top + scroller.scrollTop;
  const matchTop = contentTop + block.top;
  const matchBottom = contentTop + block.bottom;

  const topPad = 76;
  const bottomPad = 48;
  const visTop = scroller.scrollTop + topPad;
  const visBottom = scroller.scrollTop + scroller.clientHeight - bottomPad;

  if (matchTop < visTop || matchBottom > visBottom) {
    const desired = Math.max(topPad, scroller.clientHeight * 0.35);
    const nextTop = Math.max(0, Math.min(matchTop - desired, scroller.scrollHeight - scroller.clientHeight));
    scroller.scrollTo({ top: nextTop, behavior: "smooth" });
  }
  // If horizontally scrollable, ensure horizontal match position is visible too.
  if (scroller.scrollWidth > scroller.clientWidth) {
    const coords = view.coordsAtPos(from);
    if (coords && (coords.left < sRect.left + 24 || coords.right > sRect.right - 24)) {
      view.dispatch({ effects: EditorView.scrollIntoView(EditorSelection.range(from, to), { x: "center" }) });
    }
  }
  return true;
}

/**
 * Creates a `DocumentFindTarget` backed by a CodeMirror 6 `EditorView`, so
 * virtualized editors (MarkdownEditor, CodeViewer) search the full document
 * while highlighting only visible ranges.
 */
export function createCmFindTarget(getView: () => EditorView | null): DocumentFindTarget {
  let matches: TextMatchSpan[] = [];
  let current = -1;
  let capped = false;
  let lastQuery = "";
  let lastCaseSensitive = false;

  const dispatchActive = (view: EditorView, shouldScroll: boolean) => {
    const active = current >= 0 ? matches[current] : undefined;
    const effects: StateEffect<unknown>[] = [
      setCmFindEffect.of(
        lastQuery
          ? {
              query: lastQuery,
              caseSensitive: lastCaseSensitive,
              activeFrom: active ? active.start : -1,
              activeTo: active ? active.end : -1,
            }
          : null
      ),
    ];
    if (shouldScroll && active) {
      const scrolledSmoothly = smoothScrollCmToRange(view, active.start, active.end);
      if (!scrolledSmoothly) {
        effects.push(EditorView.scrollIntoView(EditorSelection.range(active.start, active.end), { y: "center" }));
      }
    }
    view.dispatch({ effects });
  };

  return {
    search(query, options: FindOptions, preserveCurrent = false): DocumentFindResult {
      const view = getView();
      lastQuery = query;
      lastCaseSensitive = options.caseSensitive;

      if (!view || !query) {
        matches = [];
        current = -1;
        capped = false;
        if (view) view.dispatch({ effects: setCmFindEffect.of(null) });
        return EMPTY_FIND_RESULT;
      }

      const found = findTextMatches(view.state.doc.toString(), query, options);
      matches = found.spans;
      capped = found.capped;

      if (matches.length === 0) {
        current = -1;
        dispatchActive(view, false);
        return { total: 0, current: -1, capped: false };
      }

      if (preserveCurrent && current >= 0) {
        current = Math.min(current, matches.length - 1);
      } else {
        const startPos = visibleTopDocPos(view);
        const firstAfter = matches.findIndex((m) => m.start >= startPos);
        current = firstAfter >= 0 ? firstAfter : 0;
      }

      dispatchActive(view, !preserveCurrent);
      return { total: matches.length, current, capped };
    },

    step(delta: 1 | -1): DocumentFindResult {
      const view = getView();
      if (!view || matches.length === 0) return EMPTY_FIND_RESULT;
      current = stepMatchIndex(current, matches.length, delta);
      dispatchActive(view, true);
      return { total: matches.length, current, capped };
    },

    clear(focusActiveMatch = false) {
      const view = getView();
      const active = focusActiveMatch && current >= 0 ? matches[current] : undefined;
      matches = [];
      current = -1;
      capped = false;
      lastQuery = "";

      if (!view) return;
      if (active && !view.state.readOnly) {
        view.dispatch({
          selection: { anchor: active.start, head: active.end },
          effects: setCmFindEffect.of(null),
        });
        view.focus();
      } else {
        view.dispatch({ effects: setCmFindEffect.of(null) });
      }
    },

    getSelectedText() {
      const view = getView();
      if (!view) return "";
      const sel = view.state.selection.main;
      if (sel.empty) return "";
      return extractPrefillSelection(view.state.sliceDoc(sel.from, sel.to));
    },
  };
}
