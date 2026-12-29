import type { Text } from "@codemirror/state";
import type { PaneSide } from "./splitView";
import { lineRangeOf } from "./history";

export interface TextStats {
  lines: number;
  words: number;
}

/** One per Chinese character or kana, and one per word or number in other scripts. Punctuation and Markdown marks count nothing. */
const WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}\p{M}]|(?<=[\p{L}\p{N}])['’._-](?=[\p{L}\p{N}]))+/gu;

export function countWords(text: string): number {
  let count = 0;
  for (const _ of text.matchAll(WORD)) count++;
  return count;
}

/** Lines as the code view numbers them: a final line break starts one more. */
export function textStats(text: string): TextStats {
  let lines = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lines++;
  return { lines, words: countWords(text) };
}

export interface SelectedText {
  lines: number;
  text: string;
}

/*
 * What the status bar counts. A store of its own, since a selection changes on
 * every mouse move and only one small label in the window depends on it.
 */
const documents: Record<PaneSide, string | null> = { left: null, right: null };
let selected: SelectedText | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

export function subscribeStats(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
export const documentText = (side: PaneSide) => documents[side];
export const selectedText = () => selected;

/** The text a pane shows, or null while it shows none. */
export function publishDocument(side: PaneSide, text: string | null): void {
  if (documents[side] === text) return;
  documents[side] = text;
  changed();
}

export function publishSelection(next: SelectedText | null): void {
  if (next === selected || (next && selected && next.text === selected.text && next.lines === selected.lines)) return;
  selected = next;
  changed();
}

/** An editor's selection. Its DOM holds only the lines near the viewport, so the document is asked instead. */
export function publishEditorSelection(doc: Text, from: number, to: number): void {
  if (from === to) return publishSelection(null);
  const range = lineRangeOf(doc, from, to);
  publishSelection({ lines: range.to - range.from + 1, text: doc.sliceString(from, to) });
}

/** Selected text of a page being read; blank lines between paragraphs are not lines there. */
export function publishPageSelection(): void {
  const selection = window.getSelection();
  const node = selection?.anchorNode;
  const el = node instanceof Element ? node : node?.parentElement;
  if (el?.closest(".cm-editor")) return; // editors report their own
  const text = el?.closest(".document-pane-content") && !selection!.isCollapsed ? selection!.toString() : "";
  publishSelection(text.trim() ? { lines: text.split("\n").filter((line) => line.trim()).length, text } : null);
}
