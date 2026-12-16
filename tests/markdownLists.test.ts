import { expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { listRows } from "../src/lib/markdownLists";

function rows(doc: string, from = 0) {
  const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
  return [...listRows(state, from, doc.length).values()];
}

test("nested bullets, tasks and emphasis keep their content boundaries", () => {
  const doc = "* **重点**\n  + 第二层\n    - 第三层\n* [x] 完成\n* [ ] 待办";
  const result = rows(doc);
  expect(result.slice(0, 3).map((r) => r.label)).toEqual(["•", "◦", "▪"]);
  expect(result.map((r) => r.depth)).toEqual([0, 1, 2, 0, 0]);
  expect(result.map((r) => doc.slice(r.content, r.content + 2))).toEqual([
    "**",
    "第二",
    "第三",
    "完成",
    "待办",
  ]);
  expect(result[3]?.checkbox).toBe(doc.indexOf("[x]"));
  expect(result[4]?.checkbox).toBe(doc.indexOf("[ ]"));
});

test("repeated source numbers use the list start, including partial viewports", () => {
  const doc = "9. 甲\n1. 乙\n   续行\n   1. 内一\n   1. 内二\n1. 丙";
  const result = rows(doc);
  expect(result.map((r) => r.label)).toEqual(["9.", "10.", "", "1.", "2.", "11."]);
  expect(result[0]?.width).toBe(result[1]?.width);
  expect(result[1]?.width).toBe(result[2]?.width);
  expect(result[2]?.content).toBe(doc.indexOf("续行"));
  expect(rows(doc, doc.indexOf("丙")).at(-1)?.label).toBe("11.");
});

test("code, rules, escaped bullets and dates are not list items", () => {
  expect(rows("~~~\n1. 代码\n- test\n~~~\n\n* * *\n\n\\* 文本\n\n2026.12.16")).toEqual([]);
});
