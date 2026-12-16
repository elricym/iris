import { test, expect } from "bun:test";
import { EditorState } from "@codemirror/state";
import { frontMatter } from "../src/lib/frontMatter";
import { frontMatterPreview } from "../src/lib/frontMatterPreview";

const title = "美股复盘｜10月19日（周一）";
const header = [
  "---",
  "layout: default",
  `title: "${title}"`,
  "date: 2026-10-19",
  "category: market",
  "---",
].join("\n");
const doc = header + "\n# " + title;

test("leading page metadata folds separately from the matching heading", () => {
  for (const source of [doc, "\uFEFF" + doc.replaceAll("\n", "\r\n")]) {
    const info = frontMatter(source)!;
    expect(info.lines).toBe(6);
    expect(source.slice(info.body)).toBe("# " + title);
    expect(info.raw).toContain("category: market");
  }
});
test("leave ordinary rules, later blocks and incomplete metadata alone", () => {
  for (const text of ["---\nregular paragraph\n---", "first\n" + doc, "---\ntitle: hello\n# body"]) {
    expect(frontMatter(text)).toBeNull();
  }
});
test("folding preserves source and a cursor inside metadata reveals it", () => {
  const state = EditorState.create({ doc, extensions: [frontMatterPreview] });
  const preview = state.field(frontMatterPreview);
  expect(preview.expanded).toBe(false);
  expect(preview.decorations.iter().to).toBe(header.length);
  const edit = state.update({ selection: { anchor: doc.indexOf("market") } }).state;
  expect(edit.field(frontMatterPreview).expanded).toBe(true);
  expect(edit.doc.toString()).toBe(doc);
  const changed = edit.update({ changes: { from: doc.indexOf("market"), insert: "new-" } }).state;
  expect(changed.field(frontMatterPreview).info?.raw).toContain("category: new-market");
  expect(changed.doc.toString().slice(changed.field(frontMatterPreview).info!.body)).toBe("# " + title);
});
