import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TransactionSpec } from "@codemirror/state";
import type { Span } from "../lib/annotations";
import type { DocumentScrollHandle } from "../components/MarkdownReader";
import type { ScrollAnchor } from "../lib/scrollAnchor";

export interface MarkdownEditStart {
  fileKey: string;
  ratio: number;
  /** The reader's first visible text, so the editor opens on the same words. */
  anchor?: ScrollAnchor;
  span?: Span;
  format?: TransactionSpec;
}

export type StartEditing = (span?: Span, format?: TransactionSpec) => void;

interface PendingRestore {
  key: string;
  ratio: number;
  anchor?: ScrollAnchor;
}

/** Restores a scroll position on a freshly mounted view: by anchor when it can be located, else by ratio. */
export function restoreScroll(handle: DocumentScrollHandle | null | undefined, pending: { ratio: number; anchor?: ScrollAnchor }) {
  if (!handle) return;
  if (pending.anchor && handle.setScrollAnchor?.(pending.anchor)) return;
  handle.setScrollRatio(pending.ratio);
}

/** The current view's position as a hand-off for the other view. */
export function captureScroll(handle: DocumentScrollHandle | null | undefined): { ratio: number; anchor?: ScrollAnchor } {
  const ratio = handle?.getScrollRatio() ?? 0;
  const anchor = handle?.getScrollAnchor?.() ?? undefined;
  return anchor ? { ratio, anchor } : { ratio };
}

// Write access determines whether editing is available, never the initial view.
export function useMarkdownMode(
  fileKey: string,
  canEdit: boolean,
  docRef: RefObject<DocumentScrollHandle | null>,
  flushSave: () => Promise<boolean>,
) {
  const [session, setSession] = useState<MarkdownEditStart>();
  const restore = useRef<PendingRestore | null>(null);
  const active = canEdit && fileKey && session?.fileKey === fileKey ? session : undefined;
  const current = useRef(active);
  current.current = active;

  // A layout effect: the reader is positioned before it is first painted, so
  // leaving the editor never shows the top of the document for a frame.
  useLayoutEffect(() => {
    if (!active && session) setSession(undefined);
    const pending = restore.current;
    restore.current = null;
    if (!active && pending?.key === fileKey) restoreScroll(docRef.current, pending);
  }, [active, session, fileKey, docRef]);

  const start: StartEditing = (span, format) => {
    if (!canEdit || !fileKey) return;
    setSession({ fileKey, span, format, ...captureScroll(docRef.current) });
  };

  async function finish() {
    if (!active || !(await flushSave()) || current.current !== active) return;
    restore.current = { key: fileKey, ...captureScroll(docRef.current) };
    setSession(undefined);
  }

  return { active, start: canEdit && fileKey ? start : undefined, finish };
}
