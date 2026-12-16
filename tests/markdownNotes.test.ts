import { test, expect } from "bun:test";
import { EditorState } from "@codemirror/state";
import { formatBlock, formatInline, activeFormat } from "../src/lib/markdownFormat";
import { anchor, locate, remap } from "../src/lib/annotations";

function selected(doc: string, anchor = 0, head = doc.length) {
  return EditorState.create({ doc, selection: { anchor, head } });
}

test("inline toggles compose, preserve the inner selection and trim whitespace", () => {
  let state = selected(" 示例 ");
  for (const kind of ["bold", "italic", "bold", "italic"] as const) {
    state = state.update(formatInline(state, kind)!).state;
    expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe("示例");
    if (state.doc.toString() === " ***示例*** ") {
      expect(activeFormat(state, "bold")).toBe(true);
      expect(activeFormat(state, "italic")).toBe(true);
    }
  }
  expect(state.doc.toString()).toBe(" 示例 ");
});
test("replace whole line prefixes and exclude trailing unselected line", () => {
  const state = selected("## abc\n- [x] two\nlast", 4, 17);
  expect(state.update(formatBlock(state, 7)).newDoc.toString()).toBe("1. abc\n2. two\nlast");
  expect(formatInline(state, "strike")).toBeNull();
});
test("apply h1 from a partial selection", () => {
  const state = selected("apple", 2, 4);
  expect(state.update(formatBlock(state, 1)).newDoc.toString()).toBe("# apple");
});
const doc = "a😀同文b同文c";
const note = { id: "1", comment: "!", color: "red", createdAt: "", ...anchor(doc, { from: 3, to: 5 }) };
test("UTF16 positions track local edits and omit newly inserted delimiters", () => {
  const state = selected(doc, 3, 5);
  const tr = state.update(formatInline(state, "bold")!);
  const mapped = remap(tr.newDoc.toString(), note, tr.changes);
  expect(mapped.quote).toBe("同文");
  expect(mapped.from).toBe(5);
  const del = state.update({ changes: { from: 3, to: 5 } });
  expect(remap(del.newDoc.toString(), note, del.changes).from).toBe(-1);
});
test("context disambiguates external edits, missing and tied quotes stay orphaned", () => {
  expect(locate("前言" + doc, note).from).toBe(5);
  expect(locate("同文 同文", note).from).toBe(-1);
  expect(locate("gone", note).from).toBe(-1);
});

test("deleting one occurrence does not silently transfer its comment to another", () => {
  const state = selected(doc, 3, 5);
  const tr = state.update({ changes: { from: 3, to: 5 } });
  const after = tr.newDoc.toString();
  const removed = remap(after, note, tr.changes);
  expect(locate(after, removed).from).toBe(-1);
  expect(locate(doc, removed).from).toBe(3);
});
import { visibleSource } from "../src/lib/readerNotes";
test("reader skips repeated text inside code panels, wiki targets and URLs", () => {
  const source = "~~~js\nmatch\n~~~\n[go](match) [[match|alias]] match";
  expect(visibleSource(source).indexOf("match")).toBe(source.lastIndexOf("match"));
});
