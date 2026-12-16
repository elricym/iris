import { expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import type { DecorationSet } from "@codemirror/view";
import { annotationMarks } from "../src/lib/annotationMarks";
import { anchor } from "../src/lib/annotations";
import { tableRows } from "../src/lib/markdownTables";

const sample = [
  "## 指数",
  "",
  "| 指数 | 收盘 | 涨跌 |",
  "|---|---|---|",
  "| 标普 **500** | 7,765.36 | -0.47% |",
  "| 纳指 | 27,193.34 | -1.25% |",
  "| 道指 | 51,231.64 | +0.10% |",
  "| 罗素 2000 | 2,794.13 | +0.03% |",
  "| VIX | 15.41 | +2.2% |",
  "",
  "费城半导体指数跌 3.39%。",
].join("\n");
function editor(doc: string) {
  return EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
}
function collect(set: DecorationSet) {
  const result = [];
  for (let it = set.iter(); it.value; it.next()) {
    result.push({
      from: it.from,
      to: it.to,
      cls: it.value.spec.class,
      style: it.value.spec.attributes?.style,
      widget: it.value.spec.widget,
    });
  }
  return result;
}
test("live preview keeps 18 cells before, during and after multi-row selection", () => {
  let state = editor(sample);
  for (const selection of [
    { anchor: 0 },
    { anchor: sample.lastIndexOf("---"), head: sample.length - 2 },
    { anchor: sample.length },
  ]) {
    state = state.update({ selection }).state;
    const marks = collect(tableRows(state, 0, sample.length));
    expect(marks.filter((m) => m.cls === "cm-table-row cm-table-header")).toHaveLength(1);
    expect(marks.filter((m) => m.cls === "cm-table-row")).toHaveLength(5);
    expect(marks.filter((m) => m.cls === "cm-table-divider")).toHaveLength(1);
    const cells = marks.filter((m) => m.cls === "cm-table-cell");
    expect(cells).toHaveLength(18);
    expect(cells.slice(0, 4).map((m) => sample.slice(m.from, m.to))).toEqual([
      "指数",
      "收盘",
      "涨跌",
      "标普 **500**",
    ]);
    expect(state.doc.toString()).toBe(sample);
  }
});
test("one pin for a comment spanning the hidden divider, five rows and a paragraph", () => {
  const state = editor(sample);
  const note = {
    ...anchor(sample, { from: sample.lastIndexOf("---"), to: sample.length - 2 }),
    comment: "复核",
    id: "comment",
    color: "yellow",
    createdAt: "",
  };
  const marks = collect(annotationMarks(state, [note]));
  expect(marks.filter((m) => m.widget).map((m) => m.from)).toEqual([sample.indexOf("| 标普")]);
  expect(marks.find((m) => !m.widget)).toMatchObject({ from: note.from, to: note.to });
  expect(collect(annotationMarks(state, [{ ...note, comment: "" }])).some((m) => m.widget)).toBe(false);
});
test("escaped pipes, empty cells, alignment and fenced examples", () => {
  const doc = "a | b | c\n:---|:---:|---:\nx\\|y||z\n\n~~~\na|b\n---|---\nx|y\n~~~";
  const cells = collect(tableRows(editor(doc), 0, doc.length)).filter((m) => m.cls === "cm-table-cell");
  expect(cells.map((m) => doc.slice(m.from, m.to))).toEqual(["a", "b", "c", "x\\|y", "z"]);
  expect(cells[1]?.style).toContain("text-align:center");
  expect(cells.at(-1)?.style).toBe("grid-column:3;text-align:right");
});
