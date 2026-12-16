import { useEffect, useRef, useState, type RefObject } from "react";
import type { TransactionSpec } from "@codemirror/state";
import type { Span } from "../lib/annotations";
import type { DocumentScrollHandle } from "../components/MarkdownReader";

export interface MarkdownEditStart {
  fileKey: string;
  ratio: number;
  span?: Span;
  format?: TransactionSpec;
}

export type StartEditing = (span?: Span, format?: TransactionSpec) => void;

// Write access determines whether editing is available, never the initial view.
export function useMarkdownMode(
  fileKey: string,
  canEdit: boolean,
  docRef: RefObject<DocumentScrollHandle | null>,
  flushSave: () => Promise<boolean>,
) {
  const [session, setSession] = useState<MarkdownEditStart>();
  const restore = useRef<{ key: string; ratio: number } | null>(null);
  const active = canEdit && fileKey && session?.fileKey === fileKey ? session : undefined;
  const current = useRef(active);
  current.current = active;

  useEffect(() => {
    if (!active && session) setSession(undefined);
    const pending = restore.current;
    restore.current = null;
    if (!active && pending?.key === fileKey) docRef.current?.setScrollRatio(pending.ratio);
  }, [active, session, fileKey, docRef]);

  const start: StartEditing = (span, format) => {
    if (!canEdit || !fileKey) return;
    setSession({ fileKey, span, format, ratio: docRef.current?.getScrollRatio() ?? 0 });
  };

  async function finish() {
    if (!active || !(await flushSave()) || current.current !== active) return;
    restore.current = { key: fileKey, ratio: docRef.current?.getScrollRatio() ?? 0 };
    setSession(undefined);
  }

  return { active, start: canEdit && fileKey ? start : undefined, finish };
}
