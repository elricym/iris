import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { marked } from "marked";
import { EditorState, Text } from "@codemirror/state";
import { frontmatterFoldEnd, frontmatterPreview, parseFrontmatter } from "../src/lib/frontmatter";
import {
  firstIndexBelow,
  firstVisible,
  focusWithoutScroll,
  initialCursor,
  scrollTopFor,
  topAnchor,
  type ScrollAnchor,
} from "../src/lib/scrollAnchor";
import { visibleSource } from "../src/lib/readerNotes";
import { extractOutline, FrontmatterBar, type DocumentScrollHandle } from "../src/components/MarkdownReader";
import { frontmatterField, frontmatterFold, frontmatterFolded, imageOnlyLine } from "../src/components/MarkdownEditor";
import { captureScroll, restoreScroll } from "../src/hooks/useMarkdownMode";

// The frontmatter notionimport writes, followed by a document.
const IMPORTED = [
  "---",
  'title: "Roadmap: \\"Q3\\""',
  "source: notion",
  'notion_id: "0123456789abcdef0123456789abcdef"',
  "# a YAML comment, not a heading",
  "tags:",
  "  - plan",
  "  - 2026",
  "---",
  "",
  "# Roadmap",
  "",
  "Intro paragraph.",
  "",
  "## Next",
].join("\n");

test("frontmatter is parsed only from line 1 with a closing fence and YAML fields", () => {
  const fm = parseFrontmatter(IMPORTED)!;
  expect(fm.endLine).toBe(9);
  expect(IMPORTED.slice(fm.end).startsWith("\n# Roadmap")).toBe(true);
  expect(IMPORTED.slice(0, fm.fenceEnd).endsWith("---")).toBe(true);
  expect(fm.fields).toEqual([
    { key: "title", value: 'Roadmap: "Q3"' },
    { key: "source", value: "notion" },
    { key: "notion_id", value: "0123456789abcdef0123456789abcdef" },
    { key: "tags", value: "plan, 2026" },
  ]);
  expect(frontmatterPreview(fm.fields, 2)).toBe('title: Roadmap: "Q3" · source: notion');
  expect(parseFrontmatter("---\r\na: 1\r\n...\r\nbody")?.fields).toEqual([{ key: "a", value: "1" }]);
  expect(parseFrontmatter("﻿---\na: 'it''s'\n---\n")?.fields).toEqual([{ key: "a", value: "it's" }]);

  // Not frontmatter: a horizontal rule and text, not at the top, unclosed.
  expect(parseFrontmatter("---\nJust a paragraph between rules\n---\n")).toBeNull();
  expect(parseFrontmatter("\n---\na: 1\n---\n")).toBeNull();
  expect(parseFrontmatter("---\na: 1\nb: 2\n")).toBeNull();
  expect(parseFrontmatter("----\na: 1\n---\n")).toBeNull();
  expect(parseFrontmatter("---\n# Title\n---\n")).toBeNull();
  expect(parseFrontmatter("---\n---\n")).toBeNull();
});

test("the reader no longer renders frontmatter as a rule and a Setext heading", () => {
  const fm = parseFrontmatter(IMPORTED)!;
  // What the reader used to show: a rule, the YAML comment as an <h1> …
  const before = marked.lexer(IMPORTED, { gfm: true });
  expect(before[0]?.type).toBe("hr");
  expect(before.some((t) => t.type === "heading" && t.depth === 1 && t.text.includes("YAML comment"))).toBe(true);
  // … and plain key: value lines as a large Setext <h2>.
  const simple = "---\ntitle: Plan\nsource: notion\n---\n\nBody\n";
  const old = marked.lexer(simple, { gfm: true });
  expect(old.map((t) => t.type).slice(0, 2)).toEqual(["hr", "heading"]);
  expect(old[1]).toMatchObject({ depth: 2, text: "title: Plan\nsource: notion" });
  const fixed = marked.lexer(simple.slice(parseFrontmatter(simple)!.end), { gfm: true }).filter((t) => t.type !== "space");
  expect(fixed.map((t) => t.type)).toEqual(["paragraph"]);
  const after = marked.lexer(IMPORTED.slice(fm.end), { gfm: true }).filter((t) => t.type !== "space");
  expect(after.map((t) => t.type)).toEqual(["heading", "paragraph", "heading"]);
  expect(after[0]).toMatchObject({ depth: 1, text: "Roadmap" });

  const bar = renderToStaticMarkup(<FrontmatterBar frontmatter={fm} />);
  expect(bar).toMatch(/^<details class="md-frontmatter"><summary class="md-frontmatter-summary"/);
  expect(bar).not.toContain("<details class=\"md-frontmatter\" open");
  expect(bar).toContain('<span class="md-frontmatter-count">4</span>');
  expect(bar).toContain("<dt>notion_id</dt><dd>0123456789abcdef0123456789abcdef</dd>");
});

test("outline skips the frontmatter and keeps real file line numbers", () => {
  const outline = extractOutline(IMPORTED);
  expect(outline.map((h) => [h.text, h.lineNumber, h.id])).toEqual([
    ["Roadmap", 11, "h-0"],
    ["Next", 15, "h-1"],
  ]);
  // A leading rule that is not frontmatter still counts as document.
  expect(extractOutline("---\n# Title\n---\n")[0]?.lineNumber).toBe(2);
});

test("reader text indexing never matches inside the frontmatter", () => {
  const masked = visibleSource(IMPORTED);
  expect(masked.length).toBe(IMPORTED.length);
  expect(masked.indexOf("Roadmap")).toBe(IMPORTED.indexOf("# Roadmap") + 2);
  expect(masked.slice(0, parseFrontmatter(IMPORTED)!.end)).toMatch(/^\0+$/);
});

test("the editor folds frontmatter and the blank lines after it into one bar", () => {
  const doc = Text.of(IMPORTED.split("\n"));
  const fold = frontmatterFold(doc)!;
  const bodyStart = IMPORTED.indexOf("# Roadmap");
  expect(fold.bodyStart).toBe(bodyStart);
  expect(fold.bodyStart).toBe(frontmatterFoldEnd(IMPORTED));
  expect(fold.lastLine).toBe(10); // the closing fence and the blank line after it
  expect(fold.to).toBe(bodyStart - 1);
  expect(fold.count).toBe(4);
  expect(frontmatterFold(doc)).toBe(fold); // cached per document version
  expect(frontmatterFold(Text.of(["---", "no yaml here", "---"]))).toBeNull();

  expect(frontmatterFolded(fold, [{ from: bodyStart, to: bodyStart }])).toBe(true);
  expect(frontmatterFolded(fold, [{ from: 0, to: 0 }])).toBe(false);
  expect(frontmatterFolded(fold, [{ from: fold.to, to: fold.to }])).toBe(false);
  expect(frontmatterFolded(fold, [{ from: 5, to: bodyStart + 3 }])).toBe(false);

  const decoKinds = (anchor: number) => {
    const state = EditorState.create({ doc: IMPORTED, selection: { anchor }, extensions: [frontmatterField] });
    const out: { from: number; to: number; block: boolean }[] = [];
    state.field(frontmatterField).between(0, state.doc.length, (from, to, deco) => {
      out.push({ from, to, block: Boolean((deco.spec as { block?: boolean }).block) });
    });
    return out;
  };
  // Folded: one block widget replacing exactly the frontmatter.
  expect(decoKinds(bodyStart)).toEqual([{ from: 0, to: fold.to, block: true }]);
  // Cursor inside: the YAML source, line by line.
  const open = decoKinds(10);
  expect(open).toHaveLength(10);
  expect(open.every((d) => !d.block && d.from === d.to)).toBe(true);
});

test("editing starts on the first visible body line, never inside the frontmatter", () => {
  const bodyStart = IMPORTED.indexOf("# Roadmap");
  const at = (pos: number, extra: Partial<ScrollAnchor> = {}): ScrollAnchor => ({ pos, delta: 0, atTop: false, ratio: 0.3, ...extra });
  expect(initialCursor(IMPORTED)).toBe(bodyStart);
  expect(initialCursor(IMPORTED, topAnchor())).toBe(bodyStart);
  expect(initialCursor(IMPORTED, at(3))).toBe(bodyStart);
  const intro = IMPORTED.indexOf("Intro");
  expect(initialCursor(IMPORTED, at(intro + 6))).toBe(intro); // start of that line
  expect(initialCursor("plain\ntext", undefined)).toBe(0);

  const withImage = "para\n![shot](assets/a-very-long-file-name.png)\nnext line";
  expect(initialCursor(withImage, at(6))).toBe(withImage.indexOf("next"));
});

test("image-only lines are recognised, with only loadable sources", () => {
  expect(imageOnlyLine("![Diagram](assets/a b.png)")).toBeNull(); // not a valid destination
  expect(imageOnlyLine("  ![Diagram](assets/diagram.png)  ")).toEqual({ alt: "Diagram", src: "assets/diagram.png" });
  expect(imageOnlyLine('![](https://img.example/x.png "title")')).toEqual({ alt: "", src: "https://img.example/x.png" });
  expect(imageOnlyLine("![x](javascript:alert(1))")).toBeNull();
  expect(imageOnlyLine("text ![x](a.png)")).toBeNull();
});

test("scroll anchors: geometry, first visible text and binary search on wrapped lines", () => {
  // Text now at y=500 in a scroller whose top is at y=100, wanted 20px below the top.
  expect(scrollTopFor(1000, 500, 100, 20)).toBe(1380);
  expect(scrollTopFor(0, 90, 100, 20)).toBe(0); // never negative
  const items = [
    { top: 0, bottom: 98, id: "above" },
    { top: 98, bottom: 101, id: "edge" },
    { top: 101, bottom: 140, id: "below" },
  ];
  expect(firstVisible(items, 100)?.id).toBe("below");
  // Characters of a wrapped run on lines at 80, 104, 128 (8 chars per line).
  const tops = (i: number) => 80 + Math.floor(i / 8) * 24;
  expect(firstIndexBelow(24, tops, 100)).toBe(8);
  expect(firstIndexBelow(24, tops, 0)).toBe(0);
});

test("focusing the editor never scrolls it", () => {
  const scroller = { scrollTop: 640 };
  let focused = 0;
  focusWithoutScroll({ focus: () => { focused++; scroller.scrollTop = 0; } }, scroller); // WebKit revealing the caret
  expect(focused).toBe(1);
  expect(scroller.scrollTop).toBe(640);
  focusWithoutScroll({ focus: () => focused++ }, null);
  expect(focused).toBe(2);
});

test("read ↔ edit hand-off prefers the source anchor and falls back to the ratio", () => {
  const calls: string[] = [];
  const handle = (located: boolean, anchor: ScrollAnchor | null = null): DocumentScrollHandle => ({
    scrollToHeading: () => {},
    getScrollRatio: () => 0.42,
    setScrollRatio: (r) => calls.push(`ratio:${r}`),
    getScrollAnchor: () => anchor,
    setScrollAnchor: (a) => (calls.push(`anchor:${a.pos}`), located),
  });
  const anchor: ScrollAnchor = { pos: 120, delta: -6, atTop: false, ratio: 0.42 };
  expect(captureScroll(handle(true, anchor))).toEqual({ ratio: 0.42, anchor });
  expect(captureScroll(handle(true))).toEqual({ ratio: 0.42 });
  expect(captureScroll(null)).toEqual({ ratio: 0 });

  restoreScroll(handle(true), { ratio: 0.42, anchor });
  expect(calls).toEqual(["anchor:120"]);
  calls.length = 0;
  restoreScroll(handle(false), { ratio: 0.42, anchor });
  expect(calls).toEqual(["anchor:120", "ratio:0.42"]);
  calls.length = 0;
  restoreScroll(handle(true), { ratio: 0.1 });
  expect(calls).toEqual(["ratio:0.1"]);
});
