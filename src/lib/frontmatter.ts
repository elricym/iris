/**
 * YAML frontmatter at the very top of a Markdown file (`---` on line 1, a
 * closing `---` or `...` line). The reader shows it as one compact bar and the
 * editor folds it into a bar of the same height, so switching between reading
 * and editing never pushes the text down by the frontmatter's lines. Line
 * numbers and offsets always refer to the real file.
 */

export interface FrontmatterField {
  key: string;
  value: string;
}

export interface Frontmatter {
  /** 1-based line of the closing fence. */
  endLine: number;
  /** Offset just past the closing fence line, i.e. where the body starts. */
  end: number;
  /** Offset of the end of the closing fence line (before its newline). */
  fenceEnd: number;
  fields: FrontmatterField[];
}

const OPEN = /^---[ \t]*$/;
const CLOSE = /^(?:---|\.\.\.)[ \t]*$/;
const KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#:"'][^:]*?)[ \t]*:(?:[ \t]+(.*))?$/;
// A frontmatter block longer than this is not treated as one (keeps the
// editor's per-keystroke check cheap).
const MAX_LINES = 400;

function unquote(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return String(JSON.parse(v));
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/** Parses the frontmatter at the start of `md`, or returns null. */
export function parseFrontmatter(md: string): Frontmatter | null {
  const bom = md.startsWith("﻿") ? 1 : 0;
  if (!md.startsWith("---", bom)) return null;
  const fields: FrontmatterField[] = [];
  let pos = bom;
  let current: { key: string; parts: string[]; inline: string } | null = null;
  const flush = () => {
    if (!current) return;
    const nested = current.parts
      .map((p) => p.replace(/^-[ \t]+/, "").trim())
      .filter(Boolean)
      .map(unquote);
    fields.push({ key: current.key, value: current.inline ? unquote(current.inline) : nested.join(", ") });
    current = null;
  };
  for (let line = 1; line <= MAX_LINES && pos <= md.length; line++) {
    const nl = md.indexOf("\n", pos);
    const lineEnd = nl < 0 ? md.length : nl;
    const text = md.slice(pos, lineEnd).replace(/\r$/, "");
    if (line === 1) {
      if (!OPEN.test(text)) return null;
    } else if (CLOSE.test(text)) {
      flush();
      // Rules around a comment-only or empty block are document, not metadata.
      if (fields.length === 0) return null;
      return { endLine: line, end: nl < 0 ? md.length : nl + 1, fenceEnd: lineEnd, fields };
    } else if (text.trim() === "" || /^\s*#/.test(text)) {
      // blank line or YAML comment
    } else if (/^[ \t]/.test(text) || /^-([ \t]|$)/.test(text)) {
      // Continuation of the previous key (nested map or list).
      if (!current) return null;
      (current as { parts: string[] }).parts.push(text.trim());
    } else {
      const m = KEY.exec(text);
      if (!m) return null; // not YAML: a horizontal rule followed by text
      flush();
      current = { key: unquote(m[1] ?? ""), parts: [], inline: (m[2] ?? "").replace(/[ \t]+#.*$/, "") };
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return null;
}

/**
 * Where the document body begins for the editor: after the frontmatter and the
 * blank lines that follow it (they are folded with it, since the reader shows
 * no blank line there either). 0 when there is no frontmatter.
 */
export function frontmatterFoldEnd(md: string, fm: Frontmatter | null = parseFrontmatter(md)): number {
  if (!fm) return 0;
  let pos = fm.end;
  for (;;) {
    const nl = md.indexOf("\n", pos);
    if (nl < 0 || md.slice(pos, nl).trim() !== "") return pos;
    pos = nl + 1;
  }
}

/** A one-line summary of the fields ("title: X · source: notion"). */
export function frontmatterPreview(fields: FrontmatterField[], max = 4): string {
  return fields
    .slice(0, max)
    .map((f) => (f.value ? `${f.key}: ${f.value}` : f.key))
    .join(" · ");
}
