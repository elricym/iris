import { test, expect } from "bun:test";
import { EditorState } from "@codemirror/state";
import { anchor, annotationSegments, exactNote } from "../src/lib/annotations";
import { annotationMarks } from "../src/lib/annotationMarks";

const doc = "abcdefghi";
function note(id: string, from: number, to: number, comment = id) {
  return {
    id,
    ...anchor(doc, { from, to }),
    color: id === "1" ? "red" : "blue",
    comment,
    createdAt: id,
  };
}
const first = note("1", 1, 6);
const second = note("2", 3, 8);
test("exact reselection edits the original, partial overlap creates an independent note", () => {
  expect(exactNote([first], { from: 1, to: 6 })).toBe(first);
  expect(exactNote([first], second)).toBeUndefined();
  expect(annotationSegments([second, first]).map((n) => [n.from, n.to, n.color, n.ids])).toEqual([
    [1, 3, "red", "1"],
    [3, 6, "blue", "2 1"],
    [6, 8, "blue", "2"],
  ]);
  expect(annotationSegments([first])[0]?.comments).toEqual([first]);
});
test("nested highlights preserve underlying comments; disjoint, adjacent and orphan ranges stay separate", () => {
  const nested = note("2", 2, 4, "");
  const adjacent = note("3", 6, 8);
  const pieces = annotationSegments([first, nested, adjacent, { ...second, from: -1, to: -1 }]);
  expect(pieces.map((s) => s.ids)).toEqual(["1", "2 1", "1", "3"]);
  expect(pieces[1]?.comments).toEqual([first]);
  expect(first.quote).toBe("bcdef");
});
test("overlapping notes on the same line share a pin and expose both IDs inside the intersection", () => {
  const marks = annotationMarks(EditorState.create({ doc }), [first, second]);
  const ids = [];
  const pins = [];
  for (let it = marks.iter(); it.value; it.next()) {
    const spec = it.value.spec;
    if (spec.widget) pins.push(spec.widget.id);
    else ids.push(spec.attributes["data-note-id"]);
  }
  expect(pins).toEqual(["1 2"]);
  expect(ids).toEqual(["1", "2 1", "2"]);
});
