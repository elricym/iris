import type { MatchRange } from "../mygo";

/**
 * Search snippets come back as raw Markdown lines ("**保持双链有效**", "[[产品路线图]]").
 * This strips the markup for display and remaps the backend's highlight ranges (code-point
 * offsets, like Go runes) onto the cleaned text, so highlights stay on the same words.
 */

interface Rule {
  re: RegExp;
  /** Index of the capture group whose text is kept; everything else in the match is dropped. */
  keep?: number;
}

const BLOCK_PREFIX_RE = /^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/dg;
const INLINE_CODE_RE = /`([^`]+)`/dg;

const INLINE_RULES: Rule[] = [
  // Wiki links: [[target|label]] → label, [[target]] → target
  { re: /\[\[[^\]|]+\|([^\]]+)\]\]/dg, keep: 1 },
  { re: /\[\[([^\]]+)\]\]/dg, keep: 1 },
  // Links and images: [text](url) → text
  { re: /!?\[([^\]]*)\]\([^)]*\)/dg, keep: 1 },
  // Emphasis / strike markers, only as real pairs: a lone "__" (as in __dirname),
  // "**" or "*" (as in char *ptr) stays as written.
  { re: /\*\*(?=\S)(.+?)(?<=\S)\*\*/dg, keep: 1 },
  { re: /(?<![\p{L}\p{N}_])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])/dgu, keep: 1 },
  { re: /~~(?=\S)(.+?)(?<=\S)~~/dg, keep: 1 },
  { re: /(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*]+?)(?<=[^\s*])\*(?![\p{L}\p{N}*])/dgu, keep: 1 },
];

export interface CleanSnippet {
  text: string;
  ranges: MatchRange[];
}

/** Only Markdown snippets are cleaned; code and other text files are shown exactly as written. */
export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path);
}

export function cleanSearchSnippet(snippet: string, ranges: MatchRange[] = []): CleanSnippet {
  const chars = Array.from(snippet);
  if (chars.length === 0) return { text: "", ranges: [] };

  // UTF-16 offset → code-point index, so regex positions line up with the Go rune offsets.
  const u16ToCp: number[] = [];
  chars.forEach((ch, cp) => {
    for (let k = 0; k < ch.length; k++) u16ToCp.push(cp);
  });
  u16ToCp.push(chars.length);
  const keep = new Array<boolean>(chars.length).fill(true);

  const dropMatch = (start: number, end: number, kept?: [number, number]) => {
    for (let u = start; u < end; u++) {
      if (kept && u >= kept[0] && u < kept[1]) continue;
      keep[u16ToCp[u]!] = false;
    }
  };

  // 1. Block prefixes
  BLOCK_PREFIX_RE.lastIndex = 0;
  for (const m of snippet.matchAll(BLOCK_PREFIX_RE)) {
    const start = m.index ?? 0;
    dropMatch(start, start + m[0].length);
  }

  // 2. Inline code: strip the backticks, and protect the code inside from other rules.
  const protectedSpans: Array<[number, number]> = [];
  INLINE_CODE_RE.lastIndex = 0;
  for (const m of snippet.matchAll(INLINE_CODE_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const kept = m.indices?.[1];
    dropMatch(start, end, kept);
    protectedSpans.push([start, end]);
  }
  const overlapsProtected = (start: number, end: number) =>
    protectedSpans.some(([s, e]) => start < e && end > s);

  // 3. Remaining inline Markdown rules
  for (const rule of INLINE_RULES) {
    rule.re.lastIndex = 0;
    for (const m of snippet.matchAll(rule.re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (overlapsProtected(start, end)) continue;
      const kept = rule.keep !== undefined ? m.indices?.[rule.keep] : undefined;
      dropMatch(start, end, kept);
    }
  }

  const newIndex: number[] = [];
  let count = 0;
  const out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    newIndex.push(count);
    if (keep[i]) {
      out.push(chars[i]!);
      count++;
    }
  }

  const mapped: MatchRange[] = [];
  for (const r of ranges) {
    let first = -1;
    let last = -1;
    for (let i = Math.max(0, r.start); i < Math.min(chars.length, r.end); i++) {
      if (!keep[i]) continue;
      if (first < 0) first = i;
      last = i;
    }
    if (first < 0) continue;
    mapped.push({ start: newIndex[first]!, end: newIndex[last]! + 1 });
  }
  return { text: out.join(""), ranges: mapped };
}
