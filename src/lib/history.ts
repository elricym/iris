import type { Text } from "@codemirror/state";
import { getLocale } from "../i18n";
import { formatRelativeTime } from "./drafts";

/** What the history panel follows: the whole checkout, the open file, or some of its lines. */
export type HistoryScope = "repo" | "file" | "line";

/** Source lines (1-based, inclusive) with their first words, to recognize them by. */
export interface LineRange {
  from: number;
  to: number;
  text: string;
}

export interface LineTarget extends LineRange {
  path: string;
  /** Set by the cursor in a code view, and moves with it; otherwise picked from selected text. */
  followsCursor?: boolean;
}

export function lineRangeOf(doc: Text, from: number, to: number): LineRange {
  const first = doc.lineAt(from);
  // A selection that stops at the start of a line does not include that line.
  const last = to > from && doc.lineAt(to).from === to ? doc.lineAt(to - 1) : doc.lineAt(to);
  const text = doc.sliceString(first.from, Math.min(last.to, first.from + 400)).trim().split("\n")[0]!.slice(0, 120);
  return { from: first.number, to: last.number, text };
}

/** The code cursor moved to `next`: the same object back when it is still on the same lines. */
export function followCursor(prev: LineTarget | null, next: LineTarget): LineTarget {
  return prev?.followsCursor && prev.path === next.path && prev.from === next.from && prev.to === next.to ? prev : next;
}

/** "3小时前" this week, "12月20日" this year, and the year before that. */
export function formatCommitDate(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (date.getFullYear() === new Date(now).getFullYear() || now - date.getTime() < 7 * 86_400_000) {
    return formatRelativeTime(iso, now);
  }
  return date.toLocaleDateString(getLocale(), { year: "numeric", month: "short", day: "numeric" });
}
