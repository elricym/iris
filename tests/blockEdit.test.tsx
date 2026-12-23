import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Tokens } from "marked";
import {
  applyBlockEdit,
  applyChange,
  blockAt,
  diffChange,
  lexBlock,
  mapOffset,
  neighborBlock,
  newBlockAt,
  normalizedOffset,
  sliceMarkdownBlocks,
  sourceOffset,
  type MarkdownBlock,
} from "../src/lib/markdownBlocks";
import { BLOCK_HISTORY_LIMIT, BlockHistories, BlockHistory } from "../src/lib/blockHistory";
import { FrontmatterBar, ReaderBlock } from "../src/components/MarkdownReader";
import { parseFrontmatter } from "../src/lib/frontmatter";

const DOC = [
  "---",
  "title: 周报 Weekly",
  "tags:",
  "  - plan",
  "---",
  "",
  "# 标题 Title",
  "",
  "第一段，中英文混排 mixed text，见 [规范][spec] 和 [[Wiki 页]]。",
  "第二行仍属同一段。",
  "",
  "",
  "- 列表一 item",
  "- [ ] 待办 todo",
  "",
  "  - 嵌套 nested",
  "",
  "```ts",
  "const a = 1;",
  "",
  "console.log(a);",
  "```",
  "",
  "| 名称 | Value |",
  "|---|---|",
  "| 甲 | 1 |",
  "",
  "> 引用 quote",
  "> 第二行",
  "",
  "---",
  "",
  "<div>",
  "HTML 块",
  "</div>",
  "",
  "<!-- 注释 -->",
  "",
  "[spec]: https://example.com/spec",
  "",
  "最后一段 😀 end.",
  "",
].join("\n");

const visible = (blocks: MarkdownBlock[]) => blocks.filter((b) => !b.hidden);

test("blocks carry exact [from, to) ranges without the blank lines around them", () => {
  const sliced = sliceMarkdownBlocks(DOC);
  expect(sliced.frontmatter?.fields.map((f) => f.key)).toEqual(["title", "tags"]);
  expect(sliced.bodyStart).toBe(DOC.indexOf("\n# 标题") + 0);
  expect(sliced.frontmatterBlock).toMatchObject({ kind: "frontmatter", from: 0, raw: "---\ntitle: 周报 Weekly\ntags:\n  - plan\n---" });

  const blocks = sliced.blocks;
  for (const b of blocks) {
    expect(DOC.slice(b.from, b.to)).toBe(b.raw);
    expect(b.raw).toBe(b.raw.trim() === b.raw ? b.raw : b.raw.replace(/\s+$/, ""));
    expect(b.raw.startsWith("\n")).toBe(false);
    expect(b.raw).not.toMatch(/\s$/);
  }
  expect(blocks.map((b) => [b.kind, b.hidden])).toEqual([
    ["heading", false],
    ["paragraph", false],
    ["list", false],
    ["code", false],
    ["table", false],
    ["blockquote", false],
    ["hr", false],
    ["html", false],
    ["html", true],
    ["def", true],
    ["paragraph", false],
  ]);
  expect(blocks.map((b) => b.raw)).toEqual([
    "# 标题 Title",
    "第一段，中英文混排 mixed text，见 [规范][spec] 和 [[Wiki 页]]。\n第二行仍属同一段。",
    "- 列表一 item\n- [ ] 待办 todo\n\n  - 嵌套 nested",
    "```ts\nconst a = 1;\n\nconsole.log(a);\n```",
    "| 名称 | Value |\n|---|---|\n| 甲 | 1 |",
    "> 引用 quote\n> 第二行",
    "---",
    "<div>\nHTML 块\n</div>",
    "<!-- 注释 -->",
    "[spec]: https://example.com/spec",
    "最后一段 😀 end.",
  ]);
  // UTF-16 offsets: the emoji counts as two code units.
  const last = blocks.at(-1)!;
  expect(last.to - last.from).toBe("最后一段 😀 end.".length);
  expect(last.to).toBe(DOC.length - 1);
  expect(blocks.map((b) => b.index)).toEqual(blocks.map((_, i) => i));
});

test("a block rendered alone still resolves the document's reference links", () => {
  const sliced = sliceMarkdownBlocks(DOC);
  expect(sliced.links.spec?.href).toBe("https://example.com/spec");
  const paragraph = sliced.blocks[1]!;
  const alone = lexBlock(paragraph.raw, {});
  const withLinks = lexBlock(paragraph.raw, sliced.links);
  const links = (tokens: typeof alone) =>
    ((tokens[0] as Tokens.Paragraph).tokens ?? []).filter((t) => t.type === "link").map((t) => (t as Tokens.Link).href);
  expect(links(alone)).toEqual([]);
  expect(links(withLinks)).toEqual(["https://example.com/spec"]);
});

test("CRLF files keep their offsets and line breaks", () => {
  const crlf = DOC.replace(/\n/g, "\r\n");
  const sliced = sliceMarkdownBlocks(crlf);
  const lf = sliceMarkdownBlocks(DOC);
  expect(sliced.blocks.length).toBe(lf.blocks.length);
  for (const [i, b] of sliced.blocks.entries()) {
    expect(crlf.slice(b.from, b.to)).toBe(b.raw);
    expect(b.raw).toBe(lf.blocks[i]!.raw.replace(/\n/g, "\r\n"));
    expect(normalizedOffset(crlf, b.from)).toBe(lf.blocks[i]!.from);
    expect(sourceOffset(crlf, lf.blocks[i]!.from)).toBe(b.from);
  }
  const para = sliced.blocks[1]!;
  const edited = applyBlockEdit(crlf, para, "改写的段落\n第二行");
  expect(edited.content).toBe(crlf.slice(0, para.from) + "改写的段落\r\n第二行" + crlf.slice(para.to));
  expect(edited.content.replace(/\r\n/g, "").includes("\n")).toBe(false);
});

test("editing one block replaces only its slice and returns the exact change", () => {
  const { blocks } = sliceMarkdownBlocks(DOC);
  for (const block of visible(blocks)) {
    const next = block.raw + " 改";
    const result = applyBlockEdit(DOC, block, next);
    expect(result.content.slice(0, block.from)).toBe(DOC.slice(0, block.from));
    expect(result.content.slice(block.from + next.length)).toBe(DOC.slice(block.to));
    expect(result.change).toEqual({ from: block.to, to: block.to, insert: " 改" });
    expect(applyChange(DOC, result.change!)).toBe(result.content);
  }

  const heading = blocks[0]!;
  const renamed = applyBlockEdit(DOC, heading, "# 新标题 Title");
  // The smallest change: only the inserted character, so notes around it keep their place.
  expect(renamed.change).toEqual({ from: heading.from + 2, to: heading.from + 2, insert: "新" });
  expect(renamed.content).toBe(DOC.replace("# 标题 Title", "# 新标题 Title"));
});

test("an unchanged block writes nothing, even with blank lines typed around it", () => {
  const { blocks } = sliceMarkdownBlocks(DOC);
  for (const block of blocks) {
    expect(applyBlockEdit(DOC, block, block.raw)).toEqual({ content: DOC, change: null });
    expect(applyBlockEdit(DOC, block, `\n\n${block.raw}\n\n\n`).change).toBeNull();
  }
});

test("emptying a block removes it with its separator, never leaving extra blank lines", () => {
  const { blocks } = sliceMarkdownBlocks(DOC);
  const list = blocks[2]!;
  const removed = applyBlockEdit(DOC, list, "   \n");
  expect(removed.content).toBe(DOC.replace("- 列表一 item\n- [ ] 待办 todo\n\n  - 嵌套 nested\n\n", ""));
  expect(removed.content).not.toContain("\n\n\n\n");
  expect(removed.change).toEqual({ from: list.from, to: blocks[3]!.from, insert: "" });

  // Two blank lines before the list: the separator before it stays as it was.
  const paragraph = blocks[1]!;
  const gone = applyBlockEdit(DOC, paragraph, "");
  expect(gone.content.slice(0, paragraph.from)).toBe(DOC.slice(0, paragraph.from));
  expect(gone.content.slice(paragraph.from).startsWith("- 列表一")).toBe(true);

  // The last block: the blank line before it goes, one final newline stays.
  const last = blocks.at(-1)!;
  const end = applyBlockEdit(DOC, last, "");
  expect(end.content.endsWith("[spec]: https://example.com/spec\n")).toBe(true);
  expect(end.content).toBe(DOC.slice(0, DOC.indexOf("\n\n最后一段")) + "\n");

  // A block whose text was already deleted as it was typed (its range is now empty).
  const code = blocks[3]!;
  const cleared = DOC.slice(0, code.from) + DOC.slice(code.to);
  const tidied = applyBlockEdit(cleared, { from: code.from, to: code.from, kind: "code" }, "");
  expect(tidied.content).toBe(DOC.slice(0, code.from) + DOC.slice(blocks[4]!.from));
  expect(tidied.change).toEqual({ from: code.from, to: code.from + 2, insert: "" });

  // The only block after frontmatter.
  const small = "---\na: 1\n---\n\nOnly\n";
  const only = sliceMarkdownBlocks(small).blocks[0]!;
  expect(applyBlockEdit(small, only, "").content).toBe("---\na: 1\n---\n");
  expect(applyBlockEdit("Only", sliceMarkdownBlocks("Only").blocks[0]!, "").content).toBe("");
});

test("blank lines typed inside a block split it into several blocks", () => {
  const { blocks } = sliceMarkdownBlocks(DOC);
  const paragraph = blocks[1]!;
  const result = applyBlockEdit(DOC, paragraph, "第一块 one\n\n## 新小节\n\n第三块 three");
  const after = sliceMarkdownBlocks(result.content).blocks;
  expect(after.length).toBe(blocks.length + 2);
  expect(after.slice(1, 4).map((b) => [b.kind, b.raw])).toEqual([
    ["paragraph", "第一块 one"],
    ["heading", "## 新小节"],
    ["paragraph", "第三块 three"],
  ]);
  // Everything after the edited block is byte-for-byte the same.
  expect(result.content.slice(after[4]!.from)).toBe(DOC.slice(blocks[2]!.from));
});

test("an empty document gets its first block", () => {
  expect(sliceMarkdownBlocks("").blocks).toEqual([]);
  expect(applyBlockEdit("", newBlockAt(""), "Hello")).toEqual({
    content: "Hello\n",
    change: { from: 0, to: 0, insert: "Hello\n" },
  });
  expect(applyBlockEdit("", newBlockAt(""), "  \n").change).toBeNull();
  const fm = "---\na: 1\n---\n";
  expect(sliceMarkdownBlocks(fm).blocks).toEqual([]);
  expect(applyBlockEdit(fm, newBlockAt(fm), "正文").content).toBe("---\na: 1\n---\n\n正文\n");
  // The live edit already typed into an empty block is tidied when it closes.
  const typed = fm + "正文";
  expect(applyBlockEdit(typed, { from: fm.length, to: typed.length, kind: "new" }, "正文").content).toBe(
    "---\na: 1\n---\n\n正文\n",
  );
});

test("frontmatter is an editable block of its own", () => {
  const sliced = sliceMarkdownBlocks(DOC);
  const fm = sliced.frontmatterBlock!;
  const result = applyBlockEdit(DOC, fm, "---\ntitle: 新标题\n---");
  expect(result.content).toBe("---\ntitle: 新标题\n---" + DOC.slice(fm.to));
  expect(parseFrontmatter(result.content)?.fields).toEqual([{ key: "title", value: "新标题" }]);
});

test("finding blocks by offset and moving between them", () => {
  const { blocks } = sliceMarkdownBlocks(DOC);
  const list = blocks[2]!;
  expect(blockAt(blocks, list.from + 3)).toBe(list);
  expect(blockAt(blocks, list.to + 1)).toBe(blocks[3]);
  expect(neighborBlock(blocks, list, "up")).toBe(blocks[1]);
  expect(neighborBlock(blocks, list, "down")).toBe(blocks[3]);
  // Hidden blocks (comments, reference definitions) are skipped.
  const html = blocks[7]!;
  expect(neighborBlock(blocks, html, "down")).toBe(blocks.at(-1));
  expect(neighborBlock(blocks, blocks[0]!, "up")).toBeUndefined();
  expect(neighborBlock(blocks, blocks.at(-1)!, "down")).toBeUndefined();

  const change = { from: 10, to: 12, insert: "abcd" };
  expect(mapOffset(5, change)).toBe(5);
  expect(mapOffset(12, change)).toBe(14);
  expect(mapOffset(11, change)).toBe(11);
  expect(mapOffset(30, null)).toBe(30);
  expect(diffChange("hello world", "hello brave world", 100)).toEqual({ from: 106, to: 106, insert: "brave " });
});

test("block history undoes and redoes whole block edits across blocks", () => {
  const history = new BlockHistory();
  const v0 = DOC;
  const { blocks } = sliceMarkdownBlocks(v0);
  const v1 = applyBlockEdit(v0, blocks[0]!, "# 改标题").content;
  const b1 = sliceMarkdownBlocks(v1).blocks;
  const v2 = applyBlockEdit(v1, b1.at(-1)!, "结尾改了").content;
  expect(history.record(v0, v1)).toBe(true);
  expect(history.record(v1, v2)).toBe(true);
  expect(history.record(v2, v2)).toBe(false);
  expect(history.depth).toBe(2);

  const u1 = history.undo(v2)!;
  expect(u1.content).toBe(v1);
  expect(applyChange(v2, u1.change)).toBe(v1);
  const u2 = history.undo(u1.content)!;
  expect(u2.content).toBe(v0);
  expect(history.undo(v0)).toBeNull();
  expect(history.canRedo).toBe(true);
  expect(history.redo(v0)!.content).toBe(v1);
  expect(history.redo(v1)!.content).toBe(v2);
  expect(history.redo(v2)).toBeNull();

  // A new edit after undoing drops the redo steps.
  history.undo(v2);
  history.record(v1, v1 + "x");
  expect(history.canRedo).toBe(false);
});

test("block history is bounded and dropped when the file changed some other way", () => {
  const history = new BlockHistory();
  let doc = "0";
  for (let i = 1; i <= BLOCK_HISTORY_LIMIT + 10; i++) {
    const next = `${doc}\n\n${i}`;
    history.record(doc, next);
    doc = next;
  }
  expect(history.depth).toBe(BLOCK_HISTORY_LIMIT);
  let undone = 0;
  for (let r = history.undo(doc); r; r = history.undo(doc)) {
    doc = r.content;
    undone++;
  }
  expect(undone).toBe(BLOCK_HISTORY_LIMIT);
  expect(doc.split("\n\n").length).toBe(11);

  const other = new BlockHistory();
  other.record("a\n\nb", "a\n\nB");
  expect(other.undo("a\n\nB edited elsewhere")).toBeNull();
  expect(other.canUndo).toBe(false);

  const files = new BlockHistories(2);
  files.get("one").record("a", "b");
  files.get("two");
  files.get("three");
  expect(files.get("one").canUndo).toBe(false);
  files.get("three").record("x", "y");
  files.clear("three");
  expect(files.get("three").canUndo).toBe(false);
});

test("only editable readers render block wrappers and edit buttons", () => {
  const readOnly = renderToStaticMarkup(
    <ReaderBlock editable={false} kind="paragraph" onEdit={() => {}}>
      <p>正文</p>
    </ReaderBlock>,
  );
  expect(readOnly).toBe("<p>正文</p>");
  expect(readOnly).not.toContain("md-block-edit");

  const noHandler = renderToStaticMarkup(
    <ReaderBlock editable kind="paragraph">
      <p>正文</p>
    </ReaderBlock>,
  );
  expect(noHandler).toBe("<p>正文</p>");

  const editable = renderToStaticMarkup(
    <ReaderBlock editable kind="heading" onEdit={() => {}}>
      <h2>标题</h2>
    </ReaderBlock>,
  );
  expect(editable).toContain('class="md-block" data-kind="heading"');
  expect(editable).toContain('class="md-block-edit"');
  expect(editable).toContain('aria-label="编辑此段"');
  expect(editable).toContain('type="button"');

  const fm = parseFrontmatter(DOC)!;
  expect(renderToStaticMarkup(<FrontmatterBar frontmatter={fm} />)).not.toContain("md-frontmatter-edit");
  expect(renderToStaticMarkup(<FrontmatterBar frontmatter={fm} onEdit={() => {}} />)).toContain("编辑属性");
});
