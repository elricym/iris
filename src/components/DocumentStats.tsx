import React, { useEffect, useState, useSyncExternalStore } from "react";
import { getLocale, tr, useLocale } from "../i18n";
import { countWords, documentText, publishPageSelection, selectedText, subscribeStats, textStats, type TextStats } from "../lib/documentStats";
import type { PaneSide } from "../lib/splitView";
import { FadeText } from "./FadeText";

/** Counting a long document takes a moment, so it waits for a pause in typing or selecting. */
const TYPING_PAUSE = 120;
const SELECTING_PAUSE = 60;

interface DocumentStatsProps {
  side: PaneSide;
  /** Null while the next file loads: the labels then keep what they show, rather than blink off and on. */
  fileType: string | null;
  /** Something else covers the documents. */
  hidden: boolean;
}

/** The open document's length and file type, and the length of the selection while there is one. */
export function DocumentStats({ side, fileType, hidden }: DocumentStatsProps) {
  useLocale();
  const documentNow = useSyncExternalStore(subscribeStats, () => documentText(side));
  const selectionNow = useSyncExternalStore(subscribeStats, selectedText);
  const text = hidden ? null : documentNow;
  const type = hidden ? "" : fileType;
  const selected = hidden ? null : selectionNow;

  // Set together, so that a switch to another file is one change and not two.
  const [shown, setShown] = useState<{ total: TextStats | null; type: string }>({ total: null, type: "" });
  useEffect(() => {
    if (type === null) return;
    const timer = window.setTimeout(() => setShown({ total: text === null ? null : textStats(text), type }), TYPING_PAUSE);
    return () => window.clearTimeout(timer);
  }, [text, type]);

  const [selection, setSelection] = useState<TextStats | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(
      () => setSelection(selected && { lines: selected.lines, words: countWords(selected.text) }),
      SELECTING_PAUSE
    );
    return () => window.clearTimeout(timer);
  }, [selected]);

  useEffect(() => {
    document.addEventListener("selectionchange", publishPageSelection);
    return () => document.removeEventListener("selectionchange", publishPageSelection);
  }, []);

  const hint = tr("中文按字计，英文按单词计，不含标点");
  // Plurals need the number; long ones are grouped afterwards.
  const grouped = (label: string) => label.replace(/\d{4,}/, (n) => Number(n).toLocaleString(getLocale()));
  const words = (n: number) => grouped(tr("{0} 字", n));
  const { total } = shown;
  return (
    <span className="status-stats">
      <FadeText
        className="status-selection"
        tip={hint}
        text={selection ? `${grouped(tr("选中 {0} 行", selection.lines))} · ${words(selection.words)}` : ""}
      />
      <FadeText tip={hint} text={total ? `${grouped(tr("{0} 行", total.lines))} · ${words(total.words)}` : ""} />
      <FadeText text={shown.type} />
    </span>
  );
}
