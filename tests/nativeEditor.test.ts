import { describe, expect, test } from "bun:test";
import { EditorState } from "@codemirror/state";
import { formatInline, formatBlock } from "../src/lib/markdownFormat";
import { anchor } from "../src/lib/annotationAnchor";
import { Lines, apply, blocks, difference, format, marked, moveNotes } from "../nsh/editorModel";
import { MarkdownIndex, preview, linkDestination, imageLine } from "../nsh/livePreview";
import { listSpan, renderedSpan, sourcePositions, visibleNote } from "../nsh/readerSelection";
import { textMatches } from "../nsh/markdown";

const plan = (text: string, active: number[] = [], first = 0, last = 100) => {
  const doc = new MarkdownIndex(text);
  return preview(
    doc,
    { first, last },
    active.map((line) => doc.selection({ from: doc.start(line), to: doc.start(line) })),
    { codeSize: 13, proseSize: 16 },
    []
  );
};
function display(text: string, active: number[] = []) {
  const doc = new Lines(text);
  const steps = plan(text, active)
    .decorations.filter((d) => d.label != null)
    .map((d) => ({ from: doc.offset(d.range.start), to: doc.offset(d.range.end), text: d.label! }))
    .sort((a, b) => a.from - b.from);
  for (let i = 1; i < steps.length; i++) expect(steps[i]!.from).toBeGreaterThanOrEqual(steps[i - 1]!.to);
  return apply(text, steps);
}
describe("Live Preview uses source coordinates", () => {
  test("reveals each selected row while keeping decorations on other rows", () => {
    const raw = "# Heading\n**Bold** and *italic* or ~~strike~~\n> Hello\n- [x] task\n1. numbered";
    expect(display(raw)).toBe("Heading\nBold and italic or strike\n▏Hello\n☑ task\n1. numbered");
    expect(display(raw, [0, 1, 2, 3, 4])).toBe(raw);
    expect(display(raw, [0, 3])).toBe("# Heading\nBold and italic or strike\n▏Hello\n- [x] task\n1. numbered");
  });
  test("protect code from links, tasks, underscores, emphasis and repeated text", () => {
    const raw = "`[[ignore]] **raw**` **hello** [[dest|Label]] [open](https://a.test/foo_(x))";
    expect(display(raw)).toBe("[[ignore]] **raw** hello Label open");
    expect(
      plan(raw)
        .hits.map((h) => h.target)
        .sort()
    ).toEqual(["dest", "https://a.test/foo_(x)"]);
    expect(display("`[a](b)` [[Guide]]")).toBe("[a](b) Guide");
    expect(display("~~old~~ and **new**")).toBe("old and new");
  });
  test("link rules include anchors, local filenames, bare URLs and blocked schemes", () => {
    expect(plan("[标题](#section) [a](<notes/file name.md>) https://x.dev/a(b).").hits.map((h) => h.target)).toEqual([
      "#section",
      "notes/file name.md",
      "https://x.dev/a(b)",
    ]);
    expect(linkDestination("//example.org")).toBe("https://example.org");
    expect(linkDestination("javascript:alert(1)")).toBe("");
    expect(linkDestination("data:text/html,1")).toBe("");
    expect(imageLine("![x](javascript:run)")).toBeUndefined();
  });
  test("images and code-language badges change presentation only", () => {
    const raw = '![图](assets/图.png)\n```ts title="app.ts"\n- [ ] in code\n```';
    const data = plan(raw);
    expect(data.blocks[0]?.line).toBe(0);
    expect(data.images.get(data.blocks[0]!.id)?.src).toBe("assets/图.png");
    expect(data.hits).toEqual([]);
    expect(display(raw)).toContain("app.ts  ·  TypeScript");
    expect(plan(raw, [0]).images.size).toBe(0);
  });
  test("the document body starts after folded metadata and blank lines", () => {
    const doc = new MarkdownIndex("---\ntitle: 🍒\ntags: [Iris]\n---\n\n# Title");
    expect(doc.metaEnd).toBe(4);
    expect(doc.at(doc.position(doc.body).line)).toBe("# Title");
    expect(plan(doc.text).hits[0]?.kind).toBe("meta");
    expect(plan("---\njust a paragraph\n---").hits).toEqual([]);
  });
  test("deep viewport stays inside a four-backtick fence until an actual closing fence", () => {
    const text = "````ts\n" + "```\n~~~\n- [ ] not a task\n".repeat(450) + "````\n- [ ] actual";
    const doc = new MarkdownIndex(text);
    expect(doc.fenceAt(1320)).toBe("````");
    expect(doc.fenceAt(130)).toBe("````");
    expect(doc.fenceAt(doc.last)).toBe("");
    expect(plan(text, [], 1270, doc.last).hits).toHaveLength(1);
  });
  test("Markdown outside the viewport does not generate thousands of nodes", () => {
    const text = "# header\n".repeat(32000);
    const data = plan(text, [], 23000, 23050);
    expect(data.decorations).toHaveLength(102);
    expect(data.blocks).toHaveLength(51);
  });
});

describe("CodeMirror formatting compatibility", () => {
  for (const [i, kind] of blocks.entries()) {
    test(kind + " matches the original selection and text", () => {
      for (const [doc, from, to] of [
        ["## abc\n- [x] two\nlast", 4, 17],
        ["apple", 2, 4],
        ["  one\n  two\n\n  three", 0, 20],
        ["🙂标题", 0, 4],
        ["# old\n- item", 0, 12],
      ] as const) {
        const state = EditorState.create({ doc, selection: { anchor: from, head: to } });
        const expected = state.update(formatBlock(state, i));
        const tx = format(new Lines(doc), { from, to }, kind)!;
        expect(apply(doc, tx.changes)).toBe(expected.newDoc.toString());
        expect(tx.selection).toEqual({ from: expected.newSelection.main.from, to: expected.newSelection.main.to });
      }
    });
  }
  for (const kind of ["bold", "italic", "strike", "link", "code"] as const) {
    test(kind + " keeps Unicode and whitespace, toggles without losing the selection", () => {
      for (const doc of ["a 中文🍒  b", "a**text**b", "a`code`b", "a***text***b", "ax\nyb"]) {
        const from = doc.indexOf("text") > 0 ? doc.indexOf("text") : 1,
          to = doc.indexOf("text") > 0 ? from + 4 : doc.length - 1;
        const state = EditorState.create({ doc, selection: { anchor: from, head: to } });
        const old = formatInline(state, kind, "foo bar>");
        const tx = format(new Lines(doc), { from, to }, kind, "foo bar>");
        if (!old) {
          expect(tx).toBeNull();
          continue;
        }
        const target = state.update(old);
        expect(apply(doc, tx!.changes)).toBe(target.newDoc.toString());
        expect(tx!.selection).toEqual({ from: target.newSelection.main.from, to: target.newSelection.main.to });
      }
    });
  }
  test("composed marks remain independently toggleable", () => {
    let text = " 示例 ",
      span = { from: 0, to: text.length };
    for (const kind of ["bold", "italic", "bold", "italic"] as const) {
      const tx = format(new Lines(text), span, kind)!;
      text = apply(text, tx.changes);
      span = tx.selection;
      expect(text.slice(span.from, span.to)).toBe("示例");
      if (text.includes("***")) expect(marked(text, span, "italic")).toBe(true);
    }
    expect(text).toBe(" 示例 ");
  });
});

describe("notes and navigation", () => {
  const text = "a😀同文b同文c";
  const note = { ...anchor(text, { from: 3, to: 5 }), id: "1", createdAt: "", comment: "check", color: "blue" };
  test("UTF16 ranges survive a format, IME insert, deletion and undo", () => {
    const tx = format(new Lines(text), { from: 3, to: 5 }, "bold")!;
    const updated = apply(text, tx.changes);
    const formatted = moveNotes(text, updated, [note], tx.changes)[0]!;
    expect(formatted.from).toBe(5);
    expect(formatted.quote).toBe("同文");
    expect(moveNotes(text, "中文" + text, [note])[0]?.from).toBe(5);
    const deleted = "a😀b同文c";
    const missing = moveNotes(text, deleted, [note]);
    expect(missing[0]?.from).toBe(-1);
    expect(moveNotes(deleted, text, missing)[0]?.from).toBe(3);
  });
  test("UTF-16 diffs don't split a surrogate pair and ranges round trip", () => {
    const step = difference("中文😀!", "中文😃!");
    expect(step).toEqual({ from: 2, to: 4, text: "😃" });
    const doc = new Lines("a😀\n文字\n\n");
    for (let pos = 0; pos <= doc.text.length; pos++) expect(doc.offset(doc.position(pos))).toBe(pos);
    expect(doc.selected({ anchor: doc.position(7), head: doc.position(0) }).toLine).toBe(2);
  });
  test("reader offsets disambiguate repeated words, skip syntax and URLs", () => {
    const src = "[same](same) **same**\n\nlast";
    const plain = "same same\nlast";
    const span = renderedSpan(src, plain, "same", 5)!;
    expect(span.from).toBe(src.lastIndexOf("same"));
    expect(visibleNote({ text: src, offset: 0, line: 1 }, sourcePositions(src, plain), span)).toEqual({
      start: 5,
      end: 9,
    });
    expect(renderedSpan(src, plain, "same", null)).toBeNull();
    expect(renderedSpan(src, plain, "same same", 0)?.to).toBe(span.to);
  });
  test("backwards selection covers two parts with a blank line between them", () => {
    const parts = [
      { text: "# Title\n\n", line: 1, offset: 0 },
      { text: "**Hello** world", line: 3, offset: 9 },
    ];
    const span = listSpan(
      parts,
      (i) => ["Title", "Hello world"][i]!,
      { key: "9", offset: 5 },
      { key: "0", offset: 1 }
    )!;
    expect(
      parts
        .map((p) => p.text)
        .join("")
        .slice(span.from, span.to)
    ).toBe("itle\n\n**Hello");
  });
  test("case-sensitive search and expanding lowercase match file positions", () => {
    expect(textMatches("İx", "x")).toEqual([{ start: 1, end: 2 }]);
    expect(textMatches("Hi hi", "Hi", true)).toEqual([{ start: 0, end: 2 }]);
  });
});

test("fenced code preserves the language when opening a deep viewport", () => {
  const raw = "~~~ts\n" + "const n = 1; // comment\n".repeat(340) + "~~~\nconst tail = 1";
  const doc = new MarkdownIndex(raw);
  expect(doc.languageAt(321)).toBe("ts");
  expect(doc.languageAt(doc.last)).toBe("");
  const tokens = plan(raw, [], 321, 321)
    .decorations.map((mark) => mark.token)
    .filter(Boolean);
  expect(tokens).toEqual(["keyword", "number", "comment"]);
  expect(display("***bold italic***")).toBe("bold italic");
});
test("undo and redo of both inline delimiters preserves the original note", () => {
  const text = "a😀同文b同文c";
  const note = { ...anchor(text, { from: 3, to: 5 }), id: "1", createdAt: "", comment: "keep", color: "blue" };
  const tx = format(new Lines(text), note, "bold")!;
  const updated = apply(text, tx.changes);
  const mapped = moveNotes(text, updated, [note], tx.changes);
  expect(moveNotes(updated, text, mapped)[0]).toEqual(note);
});
