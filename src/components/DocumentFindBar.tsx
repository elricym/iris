import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { tr, useLocale } from "../i18n";
import {
  EMPTY_FIND_RESULT,
  createDomFindController,
  type DocumentFindResult,
  type DocumentFindTarget,
  type DomFindController,
} from "../lib/inFileFind";

export interface DocumentFindHandle {
  openFind: () => void;
  findStep: (delta: 1 | -1) => boolean;
  closeFind: () => boolean;
  isFindOpen: () => boolean;
}

export interface UseDocumentFindOptions {
  /** Container wrapping the searchable document and the floating `DocumentFindBar`. */
  containerRef: RefObject<HTMLElement | null>;
  /** Optional custom find target (e.g. CodeMirror virtualized editor). Falls back to DOM find when nullish. */
  getFindTarget?: () => DocumentFindTarget | null | undefined;
  /** Optional scroller resolver for DOM find mode. */
  getScroller?: () => HTMLElement | null;
  /** Changes whenever content or view mode updates so highlights refresh live. */
  contentKey: string;
  /** Changes when switching to a different file/page; empty closes the find bar. */
  scopeKey?: string;
  /** When false (no document loaded or view hidden), clears highlights and suppresses opening. */
  enabled?: boolean;
}

export interface UseDocumentFindState {
  open: boolean;
  query: string;
  caseSensitive: boolean;
  result: DocumentFindResult;
  focusNonce: number;
  setQuery: (next: string) => void;
  toggleCaseSensitive: () => void;
  openFind: () => void;
  closeFind: () => boolean;
  step: (delta: 1 | -1) => boolean;
  isOpen: () => boolean;
}

function defaultScroller(container: HTMLElement | null): HTMLElement | null {
  if (!container) return null;
  return (
    container.querySelector<HTMLElement>(".document-scroll, .csv-stage") ??
    container
  );
}

/**
 * Manages floating in-file find state for a document view, automatically
 * routing between CodeMirror's virtualized target and the DOM CSS Highlight
 * controller, and refreshing highlights when async DOM updates land.
 */
export function useDocumentFind({
  containerRef,
  getFindTarget,
  getScroller,
  contentKey,
  scopeKey,
  enabled = true,
}: UseDocumentFindOptions): UseDocumentFindState {
  const ownerId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [result, setResult] = useState<DocumentFindResult>(EMPTY_FIND_RESULT);
  const [focusNonce, setFocusNonce] = useState(0);

  const openRef = useRef(open);
  openRef.current = open;
  const queryRef = useRef(query);
  queryRef.current = query;
  const caseRef = useRef(caseSensitive);
  caseRef.current = caseSensitive;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const getFindTargetRef = useRef(getFindTarget);
  getFindTargetRef.current = getFindTarget;
  const getScrollerRef = useRef(getScroller);
  getScrollerRef.current = getScroller;

  const domControllerRef = useRef<DomFindController | null>(null);
  if (!domControllerRef.current) {
    domControllerRef.current = createDomFindController(
      ownerId,
      () => containerRef.current,
      () => (getScrollerRef.current ? getScrollerRef.current() : defaultScroller(containerRef.current))
    );
  }

  const lastTargetRef = useRef<DocumentFindTarget | null>(null);
  const lastScopeRef = useRef(scopeKey);
  const lastQueryRunRef = useRef<{ query: string; caseSensitive: boolean }>({
    query: "",
    caseSensitive: false,
  });

  const resolveActiveTarget = useCallback((): { target: DocumentFindTarget; isDom: boolean } => {
    const custom = getFindTargetRef.current?.();
    if (custom) return { target: custom, isDom: false };
    return { target: domControllerRef.current!, isDom: true };
  }, []);

  const clearAll = useCallback((focusActiveMatch = false) => {
    const custom = getFindTargetRef.current?.();
    if (custom) custom.clear(focusActiveMatch);
    if (lastTargetRef.current && lastTargetRef.current !== custom && lastTargetRef.current !== domControllerRef.current) {
      lastTargetRef.current.clear(false);
    }
    domControllerRef.current?.clear(false);
    lastTargetRef.current = null;
  }, []);

  const runSearch = useCallback(
    (preserveCurrent: boolean) => {
      if (!openRef.current || !enabledRef.current) return;
      const { target } = resolveActiveTarget();
      if (lastTargetRef.current && lastTargetRef.current !== target) {
        lastTargetRef.current.clear(false);
      }
      lastTargetRef.current = target;
      const next = target.search(queryRef.current, { caseSensitive: caseRef.current }, preserveCurrent);
      setResult(next);
    },
    [resolveActiveTarget]
  );

  // Close when scope becomes empty (e.g. file closed).
  useEffect(() => {
    if (scopeKey === "" && openRef.current) {
      clearAll(false);
      setOpen(false);
      setResult(EMPTY_FIND_RESULT);
    }
  }, [clearAll, scopeKey]);

  // Clear highlights when hidden/disabled (e.g. switched to drafts overview or continuous mode).
  useEffect(() => {
    if (!enabled) {
      clearAll(false);
    }
  }, [clearAll, enabled]);

  // Run search whenever open, query, options, scope, or content changes.
  useEffect(() => {
    if (!open || !enabled) {
      clearAll(false);
      setResult(EMPTY_FIND_RESULT);
      return;
    }

    const scopeChanged = lastScopeRef.current !== scopeKey;
    const queryOrCaseChanged =
      lastQueryRunRef.current.query !== query ||
      lastQueryRunRef.current.caseSensitive !== caseSensitive;

    lastScopeRef.current = scopeKey;
    lastQueryRunRef.current = { query, caseSensitive };

    // Preserve current match when only the content refreshed (editing, async render);
    // re-pick near viewport when query, case-sensitivity, or file scope changed.
    const preserve = !scopeChanged && !queryOrCaseChanged;
    runSearch(preserve);
  }, [caseSensitive, clearAll, contentKey, enabled, open, query, runSearch, scopeKey]);

  // Keep DOM search synced when async syntax highlighting (Shiki) or lazy
  // ContinuousReader sections mutate the DOM while the find bar is open.
  useEffect(() => {
    if (!open || !enabled) return;
    const root = containerRef.current;
    if (!root || typeof MutationObserver === "undefined") return;

    let frame = 0;
    const observer = new MutationObserver(() => {
      if (!openRef.current || !enabledRef.current) return;
      if (domControllerRef.current?.isMutatingDom()) return;
      const custom = getFindTargetRef.current?.();
      if (custom && lastTargetRef.current === custom) return; // Active CodeMirror manages its own viewport decorations.
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        if (openRef.current && enabledRef.current) {
          const cur = getFindTargetRef.current?.();
          if (cur && lastTargetRef.current === cur) return;
          runSearch(true);
        }
      });
    });

    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [containerRef, enabled, open, runSearch]);

  // Always clean up highlights on unmount.
  useEffect(() => () => clearAll(false), [clearAll]);

  const closeFind = useCallback((): boolean => {
    if (!openRef.current) return false;
    clearAll(true);
    setOpen(false);
    setResult(EMPTY_FIND_RESULT);
    return true;
  }, [clearAll]);

  // Intercept Escape inside this document container while the find bar is open
  // so it closes the find bar before exiting edit mode, continuous reading, or a dialog.
  useEffect(() => {
    if (!open || !enabled) return;
    const root = containerRef.current;
    if (!root) return;
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.keyCode === 229) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      closeFind();
    };
    root.addEventListener("keydown", onKeyDownCapture, true);
    return () => root.removeEventListener("keydown", onKeyDownCapture, true);
  }, [closeFind, containerRef, enabled, open]);

  const openFind = useCallback(() => {
    if (!enabledRef.current) return;
    const { target } = resolveActiveTarget();
    const selected = target.getSelectedText?.() ?? "";
    if (selected) {
      setQuery(selected);
    }
    setOpen(true);
    setFocusNonce((n) => n + 1);
  }, [resolveActiveTarget]);

  const step = useCallback(
    (delta: 1 | -1): boolean => {
      if (!openRef.current || !enabledRef.current) return false;
      const { target } = resolveActiveTarget();
      if (lastTargetRef.current !== target) {
        if (lastTargetRef.current) lastTargetRef.current.clear(false);
        lastTargetRef.current = target;
        const initial = target.search(queryRef.current, { caseSensitive: caseRef.current }, false);
        setResult(initial);
        return true;
      }
      const next = target.step(delta);
      setResult(next);
      return true;
    },
    [resolveActiveTarget]
  );

  const toggleCaseSensitive = useCallback(() => {
    setCaseSensitive((v) => !v);
  }, []);

  const isOpen = useCallback(() => openRef.current && enabledRef.current, []);

  return {
    open,
    query,
    caseSensitive,
    result,
    focusNonce,
    setQuery,
    toggleCaseSensitive,
    openFind,
    closeFind,
    step,
    isOpen,
  };
}

export interface DocumentFindBarProps {
  find: UseDocumentFindState;
}

/**
 * Floating top-right in-file search bar shared across Markdown reader/editor,
 * CodeViewer, RichFileViewer tables, ContinuousReader, NotionPageView, and
 * FilePreviewDialog.
 */
export function DocumentFindBar({ find }: DocumentFindBarProps) {
  useLocale();
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (!find.open) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.select();
  }, [find.open, find.focusNonce]);

  if (!find.open) return null;

  const hasQuery = find.query.length > 0;
  const countText = !hasQuery
    ? ""
    : find.result.total === 0
    ? tr("无结果")
    : `${find.result.current + 1} / ${find.result.total}${find.result.capped ? "+" : ""}`;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      find.step(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      find.closeFind();
    }
  };

  return (
    <div
      className="doc-find-bar"
      role="search"
      aria-label={tr("在当前文档中查找")}
      data-find-ignore="true"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="doc-find-input-wrap">
        <Search size={13} className="doc-find-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          className="doc-find-input"
          value={find.query}
          onChange={(e) => find.setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={tr("在文档中查找…")}
          aria-label={tr("查找文本")}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
        />
        {hasQuery ? (
          <span
            className={`doc-find-count${find.result.total === 0 ? " is-empty" : ""}`}
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {countText}
          </span>
        ) : null}
      </div>

      <div className="doc-find-actions">
        <button
          type="button"
          className={`doc-find-btn doc-find-case${find.caseSensitive ? " is-active" : ""}`}
          aria-pressed={find.caseSensitive}
          aria-label={tr("区分大小写")}
          title={tr("区分大小写")}
          onClick={find.toggleCaseSensitive}
        >
          Aa
        </button>
        <span className="doc-find-sep" aria-hidden="true" />
        <button
          type="button"
          className="doc-find-btn"
          aria-label={tr("上一个匹配")}
          title={tr("上一个匹配 (⇧↩)")}
          disabled={find.result.total === 0}
          onClick={() => find.step(-1)}
        >
          <ChevronUp size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="doc-find-btn"
          aria-label={tr("下一个匹配")}
          title={tr("下一个匹配 (↩)")}
          disabled={find.result.total === 0}
          onClick={() => find.step(1)}
        >
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="doc-find-btn"
          aria-label={tr("关闭查找")}
          title={tr("关闭查找 (Esc)")}
          onClick={() => find.closeFind()}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
