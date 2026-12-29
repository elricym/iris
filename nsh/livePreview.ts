import type { EditorBlock, EditorDecoration, EditorSelection } from "nsh/base";
import type { Annotation } from "../src/mygo";
import { parseFrontmatter, frontmatterFoldEnd, frontmatterPreview } from "../src/lib/frontmatter";
import { Lines } from "./editorModel";

export type Hit = { from: number; to: number; kind: "task" | "link" | "wiki" | "meta"; target: string };
export type ImageLine = { src: string; alt: string; line: number };
export type Preview = {
  decorations: EditorDecoration[];
  blocks: EditorBlock[];
  images: Map<string, ImageLine>;
  hits: Hit[];
};
export type Viewport = { first: number; last: number };
export type Sizes = { proseSize: number; codeSize: number };
export const swatches = { yellow: "#d7a83b", green: "#58ab82", blue: "#639ee0", purple: "#9e7bde", red: "#df6b73" };
const languages: Record<string, string> = {
  js: "JavaScript",
  javascript: "JavaScript",
  ts: "TypeScript",
  typescript: "TypeScript",
  go: "Go",
  rs: "Rust",
  rust: "Rust",
  py: "Python",
  python: "Python",
  sh: "Shell",
  bash: "Bash",
  md: "Markdown",
  sql: "SQL",
  json: "JSON",
};
const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
export function imageLine(text: string) {
  const image = /^\s*!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)\s*$/.exec(text);
  if (!image) return;
  const src = image[2]!;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^(https?:|file:|data:image\/)/i.test(src)) return;
  return { src, alt: image[1]! };
}

function trimURL(s: string) {
  s = s.replace(/[.,;:!?，。；：！？、”’》]+$/u, "");
  for (const [l, r] of [
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
    ["（", "）"],
  ] as const) {
    let extra = s.split(r).length - s.split(l).length;
    while (extra-- > 0 && s.endsWith(r)) s = s.slice(0, -1);
  }
  return s;
}
export function linkDestination(raw: string) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<") && trimmed.indexOf(">") < 2) return "";
  const url = trimmed.startsWith("<") ? trimmed.slice(1, trimmed.indexOf(">")).trim() : trimmed.split(/\s/)[0]!;
  if (!url || /[\x00-\x1f]/.test(url)) return "";
  if (url.startsWith("//")) return "https:" + url;
  if (/^[a-z][a-z\d+.-]*:/i.test(url) && !/^(?:https?:\/\/|mailto:|file:\/\/)/i.test(url)) return "";
  return url;
}

// Fence recognition is independent of the viewport. A backtick inside a
// tilde fence, or a shorter marker in a longer fence, is literal code.
function nextFence(raw: string, open: string) {
  const found = fence.exec(raw);
  if (!found) return open;
  if (!open) return found[1]!;
  return found[1]![0] === open[0] && found[1]!.length >= open.length && !found[2]!.trim() ? "" : open;
}

// Editor highlights the host language (Markdown) as a whole. Supply a
// conservative lexical layer for visible fenced lines, using NSH's own
// token palette. Keep unknown and plain-text languages uncolored.
export function codeTokens(line: string, language: string) {
  if (
    !/^(ts|tsx|js|jsx|javascript|typescript|rs|rust|java|c|c\+\+|cpp|cs|swift|kt|kotlin|py|python|go|sh|bash|zsh|sql|json|yaml|yml|toml|ruby|rb)$/i.test(
      language
    )
  )
    return [];
  const hash = /^(py|python|sh|bash|zsh|yaml|yml|toml|ruby|rb)$/i.test(language);
  const sql = language === "sql";
  const result: { from: number; to: number; token: NonNullable<EditorDecoration["token"]> }[] = [];
  for (const match of line.matchAll(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|\/\/|--|#|\b(?:0x[\da-f]+|\d+(?:\.\d+)?)\b|[a-z_]\w*/gi
  )) {
    const word = match[0],
      from = match.index,
      to = from + word.length;
    if (hash ? word === "#" : sql ? word === "--" : word === "//") {
      result.push({ from, to: line.length, token: "comment" });
      break;
    }
    if (/^["'`]/.test(word)) result.push({ from, to, token: "string" });
    else if (/^\d/.test(word)) result.push({ from, to, token: "number" });
    else if (
      /^(?:as|async|await|break|case|class|const|continue|def|default|else|enum|export|false|fn|for|from|func|function|if|impl|import|in|interface|let|match|mut|new|nil|none|null|package|private|pub|public|return|static|struct|switch|throw|true|try|type|use|var|while|yield)$/i.test(
        word
      ) ||
      (sql &&
        /^(?:select|join|where|and|or|on|by|order|group|limit|update|insert|into|values|delete|create|table)$/i.test(
          word
        ))
    )
      result.push({ from, to, token: "keyword" });
    else if (line[to] === "(") result.push({ from, to, token: "title" });
  }
  return result;
}

export class MarkdownIndex extends Lines {
  readonly meta = parseFrontmatter(this.text);
  readonly body = frontmatterFoldEnd(this.text, this.meta);
  readonly metaEnd = this.meta ? this.position(Math.max(this.meta.fenceEnd, this.body - 1)).line : -1;
  private indexed = 0;
  private markers: { line: number; open: string }[] = [];
  languageAt(line: number) {
    if (!this.fenceAt(line)) return "";
    const start = this.markers.findLast((m) => m.line < line);
    return start
      ? (fence
          .exec(this.at(start.line))?.[2]
          ?.trim()
          .match(/^[^\s{]+/)?.[0]
          ?.toLowerCase() ?? "")
      : "";
  }
  fenceAt(line: number) {
    // Skip runs of ordinary text in native String.indexOf. Scan only
    // potential fence lines, caching transitions independently of the caret.
    const limit = this.start(line);
    if (limit > this.indexed) {
      let at = Math.max(this.indexed, this.body);
      let open = this.markers.at(-1)?.open ?? "";
      let ticks = this.text.indexOf("```", at),
        tildes = this.text.indexOf("~~~", at);
      while (at < limit) {
        const found = ticks < 0 ? tildes : tildes < 0 ? ticks : Math.min(ticks, tildes);
        if (found < 0 || found >= limit) break;
        const row = this.position(found).line;
        const updated = nextFence(this.at(row), open);
        if (updated !== open) this.markers.push({ line: row, open: updated });
        open = updated;
        at = this.start(row + 1);
        if (ticks >= 0 && ticks < at) ticks = this.text.indexOf("```", at);
        if (tildes >= 0 && tildes < at) tildes = this.text.indexOf("~~~", at);
      }
      this.indexed = limit;
    }
    return this.markers.findLast((x) => x.line < line)?.open ?? "";
  }
}
export function activeRows(selections: EditorSelection[], first: number, last: number) {
  const rows = new Set<number>();
  for (const { anchor: a, head: b } of selections) {
    const end = Math.min(last, Math.max(a.line, b.line));
    for (let i = Math.max(first, Math.min(a.line, b.line)); i <= end; i++) rows.add(i);
  }
  return rows;
}
export function preview(
  doc: MarkdownIndex,
  view: Viewport,
  selections: EditorSelection[],
  sizes: Sizes,
  notes: Annotation[],
  plainLabel = "Plain Text"
): Preview {
  const decorations: EditorDecoration[] = [],
    blocks: EditorBlock[] = [],
    images = new Map<string, ImageLine>(),
    hits: Hit[] = [];
  const { first } = view,
    last = Math.min(view.last, doc.last);
  const active = activeRows(selections, first, last);
  let open = doc.fenceAt(first),
    language = doc.languageAt(first);
  for (let i = first; i <= last; i++) {
    const raw = doc.at(i),
      offset = doc.start(i),
      editing = active.has(i);
    const range = (start: number, end: number) => ({
      start: { line: i, column: start },
      end: { line: i, column: end },
    });
    function mark(a: number, b: number, attr: Omit<EditorDecoration, "range">) {
      if (b > a) decorations.push({ range: range(a, b), ...attr });
    }
    function label(a: number, b: number, value = "", cls?: string) {
      if (!editing)
        mark(a, b, {
          label: value,
          labelClass: cls,
          labelStyle: cls?.includes("px-2")
            ? { minWidth: Math.min(325, Math.ceil(value.length * sizes.codeSize * 0.64 + 18)) }
            : undefined,
        });
      else mark(a, b, { class: "text-muted-foreground" });
    }
    function hit(a: number, b: number, kind: Hit["kind"], target: string) {
      hits.push({ from: offset + a, to: offset + b, kind, target });
    }
    if (i <= doc.metaEnd) {
      if (i === 0 && doc.meta && !editing) {
        const summary = frontmatterPreview(doc.meta.fields).slice(0, 88);
        label(0, raw.length, summary, "rounded bg-muted px-2 text-muted-foreground");
        hit(0, raw.length, "meta", "");
      } else
        mark(0, raw.length, {
          class: "text-muted-foreground",
          lineClass: "bg-muted",
          fontFamily: "Menlo",
          fontSize: sizes.codeSize,
        });
      continue;
    }
    const prev = open;
    open = nextFence(raw, prev);
    if (prev || open) {
      mark(0, raw.length, { lineClass: "bg-muted", fontFamily: "Menlo", fontSize: sizes.codeSize });
      if (!prev) {
        const info = fence.exec(raw)![2]!.trim(),
          lang = info.match(/^[^\s{]+/)?.[0]?.toLowerCase() ?? "";
        const match = /(?:title|filename|file)=(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(info);
        const title = match?.[1] ?? match?.[2] ?? match?.[3];
        const name = languages[lang] ?? lang.toUpperCase();
        language = lang;
        label(
          0,
          raw.length,
          [title, name].filter(Boolean).join("  ·  ") || plainLabel,
          "rounded px-2 bg-secondary text-secondary-foreground"
        );
      } else if (!open) label(0, raw.length);
      else for (const { from, to, token } of codeTokens(raw, language)) mark(from, to, { token });
      continue;
    }
    const image = !editing && imageLine(raw);
    if (image) {
      // Avoid passing an entire base64 payload as the native block key.
      const id = "image-" + i + "-" + image.src.length + "-" + image.src.slice(-40);
      blocks.push({ id, line: i, height: 208 });
      images.set(id, { line: i, ...image });
      label(0, raw.length, image.alt, "text-muted-foreground");
      continue;
    }
    const heading = /^(#{1,4})\s+/.exec(raw);
    const task = /^(\s*[-*+]\s+)\[([ xX])\](?=\s|$)/.exec(raw);
    const quote = /^>\s?/.exec(raw);
    if (heading) {
      const level = heading[1]!.length,
        size = sizes.proseSize * [1.85, 1.42, 1.2, 1.06][level - 1]!;
      label(0, heading[0].length);
      mark(heading[0].length, raw.length, {
        fontSize: size,
        fontWeight: level === 1 ? 700 : 600,
        class: "text-foreground",
      });
      if (i > doc.metaEnd + 1)
        blocks.push({ id: "space-" + i, line: i, height: level < 3 ? 14 : 6, placement: "above" });
    } else if (task) {
      const box = task[1]!.length,
        checked = task[2] !== " ";
      const indent = raw.match(/^\s*/)![0].length;
      label(indent, box + 3, checked ? "☑" : "☐", checked ? "text-primary" : "text-secondary-foreground");
      hit(indent, box + 3, "task", String(offset + box + 1));
      if (checked) mark(box + 3, raw.length, { class: "line-through text-muted-foreground" });
    } else if (quote) {
      label(0, quote[0].length, "▏", "text-primary");
      mark(quote[0].length, raw.length, { class: "italic text-secondary-foreground" });
    } else {
      const list = /^(\s*)([-+*]|\d{1,9}[.)])\s/.exec(raw);
      if (list && list[2]!.length === 1) label(list[1]!.length, list[1]!.length + 1, "•", "text-primary");
    }
    // Avoid decorating code, link destinations or URL punctuation as emphasis.
    const protectedRanges: [number, number][] = [];
    const inside = (a: number, b: number) => protectedRanges.some(([x, y]) => x < b && a < y);
    const escaped = (a: number) => a > 0 && raw[a - 1] === "\\" && raw[a - 2] !== "\\";
    // Bound backtracking on malformed lines containing a run of backticks.
    for (const m of raw.matchAll(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g)) {
      const a = m.index,
        b = a + m[0].length,
        n = m[1]!.length;
      if (escaped(a)) continue;
      protectedRanges.push([a, b]);
      label(a, a + n);
      label(b - n, b);
      mark(a + n, b - n, {
        class: "bg-secondary text-accent-foreground",
        fontFamily: "Menlo",
        fontSize: sizes.codeSize,
      });
    }
    for (const m of raw.matchAll(/(?<!!)\[([^\]\n]+)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g)) {
      const a = m.index,
        b = a + m[0].length,
        end = a + 1 + m[1]!.length;
      if (inside(a, a + 1) || escaped(a)) continue;
      protectedRanges.push([end, b]);
      const target = linkDestination(m[2]!);
      if (!target) continue;
      label(a, a + 1);
      label(end, b);
      mark(a + 1, end, { class: "text-primary underline" });
      hit(a, b, "link", target);
    }
    for (const m of raw.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
      const url = trimURL(m[0]),
        a = m.index,
        b = a + url.length;
      if (inside(a, b) || hits.some((h) => h.from <= offset + a && offset + a < h.to)) continue;
      protectedRanges.push([a, b]);
      mark(a, b, { class: "text-primary underline" });
      hit(a, b, "link", url);
    }
    for (const m of raw.matchAll(/\[\[([^\[\]\n]+)\]\]/g)) {
      const a = m.index,
        b = a + m[0].length;
      if (inside(a, b) || escaped(a)) continue;
      const [name, alias] = m[1]!.split("|");
      const start = alias ? b - 2 - alias.length : a + 2;
      label(a, start);
      label(b - 2, b);
      mark(start, b - 2, { class: "text-primary", fontWeight: 600 });
      protectedRanges.push([a, b]);
      hit(a, b, "wiki", name!.trim());
    }
    for (const [re, style] of [
      [/\*\*\*([^*]+)\*\*\*/g, { fontWeight: 700, class: "italic" }],
      [/\*\*([^*]+)\*\*/g, { fontWeight: 700 }],
      [/(?<!\*)\*(?!\*)([^*]+?)\*(?!\*)/g, { class: "italic" }],
      [/~~([^~]+)~~/g, { class: "line-through text-muted-foreground" }],
    ] as const) {
      for (const m of raw.matchAll(re)) {
        const a = m.index,
          b = a + m[0].length,
          n = (m[0].length - m[1]!.length) / 2;
        if (inside(a, a + n) || inside(b - n, b) || escaped(a)) continue;
        label(a, a + n);
        label(b - n, b);
        mark(a + n, b - n, style);
        if (n === 3) protectedRanges.push([a, b]);
      }
    }
  }
  for (const note of notes) {
    if (note.from < 0 || note.to <= doc.start(first) || note.from >= doc.end(last)) continue;
    const color = swatches[note.color as keyof typeof swatches] ?? swatches.yellow;
    decorations.push({
      range: doc.range(note.from, note.to),
      style: { backgroundColor: color + "52" },
      class: note.comment ? "underline" : undefined,
      gutter: note.comment ? { style: { backgroundColor: color } } : undefined,
    });
  }
  return { decorations, blocks, images, hits };
}
