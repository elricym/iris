import { parseFrontmatter } from "../src/lib/frontmatter";
import { extractCodeOutlineFallback, type OutlineHeading } from "../src/lib/codeOutline";

export type Part = { text: string; line: number; offset: number };
export function markdownParts(text: string): Part[] {
  const meta = parseFrontmatter(text);
  let offset = meta?.end ?? 0;
  let line = (meta?.endLine ?? 0) + 1;
  const parts: Part[] = [];
  // At a top-level paragraph boundary only. CommonMark references and footnotes
  // need their whole document, so let the native parser resolve them together.
  if (text.length - offset > 12_000 && !/^ {0,3}\[[^\]\n]+\]:/m.test(text)) {
    let fence = "";
    let row = line;
    let blocks = 0;
    let cursor = offset;
    while (cursor < text.length) {
      const next = text.indexOf("\n", cursor);
      if (next < 0) break;
      const value = text.slice(cursor, next);
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(value)?.[1];
      if (marker && !fence) fence = marker;
      else if (marker && marker[0] === fence[0] && marker.length >= fence.length && value.trim() === marker) fence = "";
      row++;
      cursor = next + 1;
      if (fence || value.trim() || /^[ \t\n]/.test(text[cursor] ?? "")) continue;
      // NSH can scroll a List to an item but cannot reveal an arbitrary
      // TextView child inside it. Keep rows near one viewport in height.
      blocks++;
      if (cursor - offset >= 600 || blocks >= 6) {
        blocks = 0;
        parts.push({ text: text.slice(offset, cursor), line, offset });
        offset = cursor;
        line = row;
      }
    }
  }
  if (offset < text.length || !parts.length) parts.push({ text: text.slice(offset), line, offset });
  return parts;
}
export function outline(text: string, path: string, markdown: boolean): OutlineHeading[] {
  if (!markdown) return extractCodeOutlineFallback(text, path);
  const headings: OutlineHeading[] = [];
  let fence = "";
  const lines = text.split("\n");
  for (let i = parseFrontmatter(text)?.endLine ?? 0; i < lines.length; i++) {
    const value = lines[i]!;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(value)?.[1];
    if (marker && !fence) {
      fence = marker;
      continue;
    }
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && value.trim() === marker) fence = "";
      continue;
    }
    const match = /^ {0,3}(#{1,4})\s+(.+?)(?:\s+#+)?\s*$/.exec(value);
    if (match)
      headings.push({ text: match[2]!, level: match[1]!.length, lineNumber: i + 1, id: "h-" + headings.length });
  }
  return headings;
}

export function partForLine(parts: Part[], line: number) {
  return Math.max(
    0,
    parts.findLastIndex((part) => part.line <= line)
  );
}
export function textMatches(text: string, query: string) {
  const found: { start: number; end: number }[] = [];
  if (!query) return found;
  const target = text.toLowerCase();
  const term = query.toLowerCase();
  for (
    let start = target.indexOf(term);
    start >= 0 && found.length < 5000;
    start = target.indexOf(term, start + term.length)
  ) {
    found.push({ start, end: start + term.length });
  }
  return found;
}
