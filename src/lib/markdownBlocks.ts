import { Lexer, marked, type TokensList } from "marked";
import { parseFrontmatter, type Frontmatter } from "./frontmatter";

/**
 * Block-level inline editing: the reader splits a Markdown file into its
 * top-level blocks (paragraphs, headings, lists, quotes, code, tables, rules,
 * HTML) with their exact `[from, to)` ranges in the file, so a single block
 * can be edited in place and written back by replacing only its own slice.
 *
 * A block's range covers the block itself, never the blank lines around it:
 * editing one block leaves every other byte of the file untouched, which keeps
 * Git diffs to the lines that really changed.
 */

/** One replacement in a document, in its own offsets (CodeMirror's change shape). */
export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

export interface MarkdownBlock {
  /** Position among the document's blocks. */
  index: number;
  /** The marked token type ("paragraph", "heading", "list", "code", …), "frontmatter" or "new". */
  kind: string;
  /** Start offset in the file (UTF-16). */
  from: number;
  /** End offset in the file, before the blank lines that separate it from the next block. */
  to: number;
  /** `content.slice(from, to)`. */
  raw: string;
  /** Renders nothing in the reader (link reference definitions, HTML comments). */
  hidden: boolean;
}

export interface SlicedMarkdown {
  frontmatter: Frontmatter | null;
  /** The YAML frontmatter, fences included, as an editable block. */
  frontmatterBlock: MarkdownBlock | null;
  /** Where the body starts (just past the frontmatter's closing fence line). */
  bodyStart: number;
  blocks: MarkdownBlock[];
  /** Reference definitions of the whole document, so a block rendered alone keeps `[text][ref]` links. */
  links: TokensList["links"];
}

const HTML_COMMENT = /^\s*<!--[\s\S]*?-->\s*$/;

/**
 * Maps offsets in `text` with CRLF / CR line breaks normalized to "\n" (what
 * marked lexes) back to offsets in `text` itself. Identity when there is no CR.
 */
function normalizedToSource(text: string): (pos: number) => number {
  if (!text.includes("\r")) return (pos) => pos;
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    map.push(i);
    if (text[i] === "\r" && text[i + 1] === "\n") i++;
  }
  map.push(text.length);
  return (pos) => map[Math.min(pos, map.length - 1)]!;
}

/** Splits a Markdown file into its top-level blocks with exact source ranges. */
export function sliceMarkdownBlocks(content: string): SlicedMarkdown {
  const frontmatter = parseFrontmatter(content);
  const bodyStart = frontmatter?.end ?? 0;
  const body = content.slice(bodyStart);
  const source = body.replace(/\r\n?/g, "\n");
  const toSource = normalizedToSource(body);
  const tokens = marked.lexer(source, { gfm: true, breaks: false });
  const blocks: MarkdownBlock[] = [];

  const push = (kind: string, start: number, end: number, hidden: boolean) => {
    const from = bodyStart + toSource(start);
    const to = bodyStart + toSource(end);
    blocks.push({ index: blocks.length, kind, from, to, raw: content.slice(from, to), hidden });
  };

  let cursor = 0;
  for (const token of tokens) {
    const raw = token.raw ?? "";
    if (!raw) continue;
    if (!source.startsWith(raw, cursor)) {
      // marked rewrote this token's raw (it can merge a reference definition
      // into the paragraph before it): the rest of the file is one block, so
      // offsets never drift from the source.
      const rest = source.slice(cursor).replace(/\s+$/, "");
      const lead = rest.length - rest.replace(/^\s*\n/, "").length;
      if (rest.trim()) push(token.type, cursor + lead, cursor + rest.length, false);
      cursor = source.length;
      break;
    }
    const start = cursor;
    cursor += raw.length;
    if (token.type === "space") continue;
    const trimmed = raw.replace(/\s+$/, "");
    if (!trimmed) continue;
    const hidden = token.type === "def" || (token.type === "html" && HTML_COMMENT.test(trimmed));
    push(token.type, start, start + trimmed.length, hidden);
  }

  let frontmatterBlock: MarkdownBlock | null = null;
  if (frontmatter) {
    const from = content.startsWith("﻿") ? 1 : 0;
    frontmatterBlock = {
      index: -1,
      kind: "frontmatter",
      from,
      to: frontmatter.fenceEnd,
      raw: content.slice(from, frontmatter.fenceEnd),
      hidden: false,
    };
  }

  return { frontmatter, frontmatterBlock, bodyStart, blocks, links: tokens.links };
}

/**
 * Lexes one block's text on its own while knowing the whole document's
 * reference definitions, so `[text][ref]` still becomes a link.
 */
export function lexBlock(text: string, links: TokensList["links"]): TokensList {
  const lexer = new Lexer({ gfm: true, breaks: false });
  Object.assign(lexer.tokens.links, links);
  return lexer.lex(text);
}

/**
 * Where a first block is written in a document without any (empty, or only
 * frontmatter / blank lines): an empty block at the end of the file.
 */
export function newBlockAt(content: string): MarkdownBlock {
  return { index: 0, kind: "new", from: content.length, to: content.length, raw: "", hidden: false };
}

/** The block containing a file offset (or the nearest one after it). */
export function blockAt(blocks: readonly MarkdownBlock[], pos: number): MarkdownBlock | undefined {
  const visible = blocks.filter((b) => !b.hidden);
  return visible.find((b) => pos >= b.from && pos <= b.to) ?? visible.find((b) => b.from >= pos) ?? visible.at(-1);
}

/** The visible block before `from` (up) or after `to` (down). */
export function neighborBlock(
  blocks: readonly MarkdownBlock[],
  range: { from: number; to: number },
  direction: "up" | "down",
): MarkdownBlock | undefined {
  const visible = blocks.filter((b) => !b.hidden);
  if (direction === "up") return visible.filter((b) => b.to <= range.from && b.from < range.from).at(-1);
  return visible.find((b) => b.from >= range.to && b.to > range.to);
}

/** Converts a file offset to the offset in the file with line breaks normalized to "\n". */
export function normalizedOffset(content: string, pos: number): number {
  if (!content.includes("\r")) return pos;
  let crlf = 0;
  for (let i = content.indexOf("\r\n"); i >= 0 && i + 1 < pos; i = content.indexOf("\r\n", i + 2)) crlf++;
  return pos - crlf;
}

/** Converts an offset in the "\n"-normalized file back to a file offset. */
export function sourceOffset(content: string, normalizedPos: number): number {
  return normalizedToSource(content)(normalizedPos);
}

/** The smallest change turning `before` into `after` (common prefix and suffix kept). */
export function diffChange(before: string, after: string, offset = 0): TextChange {
  const max = Math.min(before.length, after.length);
  let start = 0;
  while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  let end = 0;
  while (
    end < max - start &&
    before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
  )
    end++;
  return { from: offset + start, to: offset + before.length - end, insert: after.slice(start, after.length - end) };
}

export function applyChange(content: string, change: TextChange): string {
  return content.slice(0, change.from) + change.insert + content.slice(change.to);
}

/** Maps a file offset across a change (positions after it shift by its length difference). */
export function mapOffset(pos: number, change: TextChange | null): number {
  if (!change || pos < change.from) return pos;
  if (pos >= change.to) return pos + change.insert.length - (change.to - change.from);
  return change.from + Math.min(pos - change.from, change.insert.length);
}

/** The line break a block is written with: its own, else the file's. */
export function lineBreakFor(raw: string, content: string): string {
  if (raw.includes("\n")) return raw.includes("\r\n") ? "\r\n" : "\n";
  return content.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Removing a block also removes the blank lines after it (or, for the last
 * block, before it), so deleting a block never leaves a run of empty lines.
 */
function removal(content: string, from: number, to: number, eol: string): TextChange {
  const after = content.slice(to);
  const gap = /^\s*/.exec(after)![0];
  if (gap.length < after.length) {
    // More text follows: cut up to the start of its line (keeps its indentation).
    const nl = gap.lastIndexOf("\n");
    return { from, to: nl < 0 ? to : to + nl + 1, insert: "" };
  }
  const kept = content.slice(0, from).replace(/\s+$/, "");
  return { from: kept.length, to: content.length, insert: kept ? eol : "" };
}

/**
 * Writes `nextRaw` over one block and returns the new file and the exact
 * change (for `notes.mapChanges` and undo). Only the block's own slice changes:
 * the text is trimmed of the blank lines around it (the separators stay as
 * they were), an emptied block is removed with its separator, a new block gets
 * a blank line before it and a final newline. Blank lines inside the text make
 * it several blocks the next time the file is sliced. `change` is null when the
 * file would not change, so nothing is written, marked dirty or undoable.
 */
export function applyBlockEdit(
  content: string,
  block: Pick<MarkdownBlock, "from" | "to" | "kind">,
  nextRaw: string,
): { content: string; change: TextChange | null } {
  const eol = lineBreakFor(content.slice(block.from, block.to), content);
  let text = nextRaw.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
  if (eol !== "\n") text = text.replace(/\n/g, eol);

  let change: TextChange;
  if (!text) {
    // An empty new block writes nothing. An existing block emptied as it was
    // typed (its range is already empty) still takes its blank lines with it.
    if (block.kind === "new") return { content, change: null };
    change = removal(content, block.from, block.to, eol);
  } else if (block.kind === "new") {
    const before = content.slice(0, block.from);
    const after = content.slice(block.to);
    const trailing = /(?:\r?\n)*$/.exec(before)![0].split("\n").length - 1;
    const prefix = !before.trim() ? "" : eol.repeat(Math.max(0, 2 - trailing));
    const suffix = !after ? eol : /^\r?\n\s*\S/.test(after) ? eol : /^\S/.test(after) ? eol + eol : "";
    change = { from: block.from, to: block.to, insert: prefix + text + suffix };
  } else {
    change = { from: block.from, to: block.to, insert: text };
  }

  const minimal = diffChange(content.slice(change.from, change.to), change.insert, change.from);
  if (minimal.from === minimal.to && !minimal.insert) return { content, change: null };
  return { content: applyChange(content, minimal), change: minimal };
}
