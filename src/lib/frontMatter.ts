// Recognize a leading YAML mapping only. Horizontal rules surrounding normal
// Markdown must remain part of the document. Offsets use the original newlines.
export function frontMatter(source: string) {
  const first = /^\uFEFF?---[ \t]*\r?\n/.exec(source);
  if (!first) return null;
  const start = first[0].length;
  const close = /^(?:---|\.\.\.)[ \t]*(?=\r?$)/gm;
  close.lastIndex = start;
  const match = close.exec(source);
  if (!match) return null;
  const raw = source.slice(start, match.index);
  const entries = raw.split(/\r?\n/);
  const firstField = entries.find((line) => line.trim() && !line.trimStart().startsWith("#"));
  if (!firstField || !/^[\w.\-\p{L}]+:(?:\s|$)/u.test(firstField)) return null;
  const end = close.lastIndex;
  const body = end + (source.startsWith("\r\n", end) ? 2 : source[end] === "\n" ? 1 : 0);
  return { raw: raw.trimEnd(), end, body, lines: entries.length + 1 };
}
