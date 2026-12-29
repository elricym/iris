// Keep native (line, column), reader selections and annotation offsets in
// UTF-16. The disk protocol alone converts an edit to UTF-8 byte offsets.
import type { EditorEdit, EditorPosition, EditorRange, EditorSelection } from "nsh/base";
import { anchor, locate, type Span } from "../src/lib/annotationAnchor";
import type { Annotation } from "../src/mygo";

export class Lines {
  readonly starts = [0];
  constructor(readonly text: string) {
    for (let n = text.indexOf("\n"); n >= 0; n = text.indexOf("\n", n + 1)) this.starts.push(n + 1);
  }
  get last() {
    return this.starts.length - 1;
  }
  start(line: number) {
    return this.starts[Math.max(0, line)] ?? this.text.length;
  }
  end(line: number) {
    return (this.starts[line + 1] ?? this.text.length + 1) - 1;
  }
  at(line: number) {
    return this.text.slice(this.start(line), this.end(line));
  }
  position(offset: number): EditorPosition {
    const n = Math.max(0, Math.min(this.text.length, offset));
    let line = 0,
      high = this.last + 1;
    while (line + 1 < high) {
      const mid = (line + high) >>> 1;
      if (this.starts[mid]! <= n) line = mid;
      else high = mid;
    }
    return { line, column: n - this.start(line) };
  }
  offset(pos: EditorPosition) {
    return Math.min(this.end(pos.line), this.start(pos.line) + Math.max(0, pos.column));
  }
  range(from: number, to: number): EditorRange {
    return { start: this.position(from), end: this.position(to) };
  }
  selection({ from, to }: Span): EditorSelection {
    return { anchor: this.position(from), head: this.position(to) };
  }
  span(sel: EditorSelection): Span {
    const a = this.offset(sel.anchor),
      b = this.offset(sel.head);
    return { from: Math.min(a, b), to: Math.max(a, b) };
  }
  selected(sel: EditorSelection) {
    const { from, to } = this.span(sel);
    return {
      start: from,
      text: this.text.slice(from, to),
      fromLine: this.position(from).line + 1,
      toLine: this.position(Math.max(from, to - 1)).line + 1,
    };
  }
}

export const blocks = ["body", "h1", "h2", "h3", "h4", "quote", "bullet", "ordered", "task"] as const;
export type Block = (typeof blocks)[number];
export const marks = { bold: "**", italic: "*", strike: "~~", code: "`" };
export type Inline = keyof typeof marks | "link";
export type Format = Block | Inline;
export type Step = Span & { text: string };
export type Transaction = { changes: Step[]; selection: Span };

const marker = /^( {0,3})(#{1,6}\s+|>\s*|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)?/;
const prefixes: Record<Block, string> = {
  body: "",
  h1: "# ",
  h2: "## ",
  h3: "### ",
  h4: "#### ",
  quote: "> ",
  bullet: "- ",
  ordered: "1. ",
  task: "- [ ] ",
};

export function blockAt(text: string): Block {
  const m = text.match(marker)?.[2]?.trim() ?? "";
  if (m.startsWith("#")) return m.length <= 4 ? blocks[m.length]! : "body";
  if (m === ">") return "quote";
  if (m.includes("[")) return "task";
  return /^\d/.test(m) ? "ordered" : m ? "bullet" : "body";
}

function trimmed(text: string, { from, to }: Span): Span {
  const s = text.slice(from, to);
  return { from: from + s.length - s.trimStart().length, to: to - s.length + s.trimEnd().length };
}
export function marked(text: string, selection: Span, kind: keyof typeof marks) {
  const { from, to } = trimmed(text, selection);
  const left = text.slice(Math.max(0, from - 3), from),
    right = text.slice(to, to + 3);
  if (kind === "italic") {
    const n = Math.min(left.match(/[*]*$/)![0].length, right.match(/^[*]*/)![0].length);
    return n === 1 || n === 3;
  }
  return left.endsWith(marks[kind]) && right.startsWith(marks[kind]);
}

// A single editor.edit call is a single undo step, including multiline lists.
export function format(lines: Lines, span: Span, kind: Format, href = ""): Transaction | null {
  const { text } = lines;
  if (kind in prefixes) {
    const first = lines.position(span.from).line,
      last = lines.position(Math.max(span.from, span.to - 1)).line;
    const changes: Step[] = [];
    for (let i = first; i <= last; i++) {
      const raw = lines.at(i);
      if (!raw.trim() && first !== last) continue;
      const found = raw.match(marker)!;
      const from = lines.start(i) + found[1]!.length,
        to = lines.start(i) + found[0].length;
      const prefix = kind === "ordered" ? changes.length + 1 + ". " : prefixes[kind as Block];
      changes.push({ from, to, text: prefix });
    }
    if (!changes.length) return null;
    return { changes, selection: { from: mapPoint(changes, span.from, 1), to: mapPoint(changes, span.to, 1) } };
  }
  const { from, to } = trimmed(text, span);
  if (from > to || lines.position(from).line !== lines.position(to).line) return null;
  const key = kind as Inline;
  const left = key === "link" ? "[" : marks[key];
  const right = key === "link" ? "](<" + href.replace(/>/g, "%3E") + ">)" : left;
  const remove = key !== "link" && marked(text, span, key);
  const n = remove ? -left.length : left.length;
  const changes = remove
    ? [
        { from: from + n, to: from, text: "" },
        { from: to, to: to + right.length, text: "" },
      ]
    : from === to
      ? [{ from, to, text: left + right }]
      : [
          { from, to: from, text: left },
          { from: to, to, text: right },
        ];
  return { changes, selection: { from: from + n, to: to + n } };
}

export function edits(lines: Lines, changes: Step[]): EditorEdit[] {
  return changes.map(({ from, to, text }) => ({ range: lines.range(from, to), text }));
}
export function apply(text: string, changes: Step[]) {
  let start = 0,
    result = "";
  for (const change of changes) {
    result += text.slice(start, change.from) + change.text;
    start = change.to;
  }
  return result + text.slice(start);
}
export function mapPoint(changes: Step[], pos: number, bias: 1 | -1) {
  let delta = 0;
  for (const edit of changes) {
    if (pos < edit.from || (pos === edit.from && (bias < 0 || edit.from !== edit.to))) break;
    if (pos < edit.to) return edit.from + delta + (bias > 0 ? edit.text.length : 0);
    delta += edit.text.length - (edit.to - edit.from);
  }
  return pos + delta;
}
// Native keyboard/IME edits emit the complete value. Reduce to the changed
// range, keeping the fixed ends of every annotation outside it intact.
export function difference(before: string, after: string): Step {
  const limit = Math.min(before.length, after.length);
  let from = 0,
    tail = 0;
  for (let step = 16384; step; step >>= 1) {
    while (from + step <= limit && after.startsWith(before.slice(from, from + step), from)) from += step;
    while (
      from + tail + step <= limit &&
      after.endsWith(before.slice(before.length - tail - step, before.length - tail), after.length - tail)
    )
      tail += step;
  }
  if (from && /[\ud800-\udbff]/.test(before[from - 1]!)) from--;
  if (tail && /[\udc00-\udfff]/.test(before[before.length - tail]!)) tail--;
  return { from, to: before.length - tail, text: after.slice(from, after.length - tail) };
}
export function moveNotes(before: string, after: string, notes: Annotation[], changes?: Step[]) {
  if (!notes.length || before === after) return notes;
  const steps = changes ?? [difference(before, after)];
  return notes.map((original) => {
    const note =
      original.from >= 0 && before.slice(original.from, original.to) === original.quote
        ? original
        : locate(before, original);
    if (note.from < 0) return locate(after, note);
    const from = mapPoint(steps, note.from, 1),
      to = mapPoint(steps, note.to, -1);
    if (steps.some((c) => c.from <= note.from && c.to >= note.to && c.from < c.to)) {
      // Undoing a previous formatting operation can remove both
      // delimiters in one notification while retaining the entire quote.
      const replacing = steps.find((c) => c.from <= note.from && c.to >= note.to)!;
      const within = replacing.text.indexOf(note.quote);
      if (within >= 0 && replacing.text.lastIndexOf(note.quote) === within) {
        const start = mapPoint(steps, replacing.from, -1) + within;
        return { ...note, ...anchor(after, { from: start, to: start + note.quote.length }) };
      }
      return { ...note, from: -1, to: -1 };
    }
    if (from >= to) return { ...note, from: -1, to: -1 };
    return { ...note, ...anchor(after, { from, to }) };
  });
}
