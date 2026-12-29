import React, { useEffect, useState, useSyncExternalStore } from "react";
import { getLocale, tr, useLocale } from "../i18n";
import { countWords, documentText, publishPageSelection, selectedText, subscribeStats, textStats, type TextStats } from "../lib/documentStats";
import type { PaneSide } from "../lib/splitView";

/** Counting a long document takes a moment, so it waits for a pause in typing or selecting. */
function usePaused<S, T>(source: S | null, count: (source: S) => T, delay: number): T | null {
  const [result, setResult] = useState<T | null>(null);
  useEffect(() => {
    if (source === null) {
      setResult(null);
      return;
    }
    const timer = window.setTimeout(() => setResult(count(source)), delay);
    return () => window.clearTimeout(timer);
  }, [source, count, delay]);
  return source === null ? null : result;
}

const countSelection = (s: { lines: number; text: string }): TextStats => ({ lines: s.lines, words: countWords(s.text) });

/** The open document's length, and that of the selection while there is one. */
export function DocumentStats({ side }: { side: PaneSide }) {
  useLocale();
  const total = usePaused(useSyncExternalStore(subscribeStats, () => documentText(side)), textStats, 120);
  const selection = usePaused(useSyncExternalStore(subscribeStats, selectedText), countSelection, 60);
  useEffect(() => {
    document.addEventListener("selectionchange", publishPageSelection);
    return () => document.removeEventListener("selectionchange", publishPageSelection);
  }, []);
  if (!total) return null;
  const hint = tr("中文按字计，英文按单词计，不含标点");
  // Plurals need the number; long ones are grouped afterwards.
  const grouped = (text: string) => text.replace(/\d{4,}/, (n) => Number(n).toLocaleString(getLocale()));
  return (
    <>
      {selection ? (
        <span className="status-item status-selection" data-tip={hint}>
          {grouped(tr("选中 {0} 行", selection.lines))} · {grouped(tr("{0} 字", selection.words))}
        </span>
      ) : null}
      <span className="status-item" data-tip={hint}>
        {grouped(tr("{0} 行", total.lines))} · {grouped(tr("{0} 字", total.words))}
      </span>
    </>
  );
}
