import { expect, test } from "bun:test";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { history, undoDepth } from "@codemirror/commands";
import { captureAnnotationScroll, collapseAnnotatedSelection } from "../src/lib/selectionTools";
import { annotationLayer, syncAnnotations } from "../src/lib/annotationMarks";
import { anchor } from "../src/lib/annotations";

const doc = [
  "---", "title: 指数", "---", "# 指数", "",
  "| 指数 | 涨跌 |", "|---|---|", "| 标普 | -0.47% |", "| 纳指 | -1.25% |",
  "", "- **列表**", "  - 嵌套", "", "1. 第一项", "1. 第二项",
].join("\n");

test("annotations leave Markdown source, selection, syntax and undo history intact", () => {
  const state = EditorState.create({
    doc,
    selection: { anchor: doc.indexOf("指数"), head: doc.indexOf("列表") },
    extensions: [markdown({ base: markdownLanguage }), history(), annotationLayer],
  });
  const tree = syntaxTree(state);
  const view = {
    state,
    dispatch(spec: TransactionSpec) {
      this.state = this.state.update(spec).state;
    },
  };
  const sync = (notes: Parameters<typeof syncAnnotations>[1]) =>
    syncAnnotations(view as EditorView, notes);
  sync([]);
  expect(view.state).toBe(state);

  const span = { from: doc.indexOf("标普"), to: doc.length };
  const note = { ...anchor(doc, span), id: "one", color: "yellow", comment: "复核", createdAt: "" };
  sync([note]);
  const marks = view.state.field(annotationLayer);
  const pins = [];
  for (let it = marks.iter(); it.value; it.next()) {
    if (it.value.spec.widget) {
      expect(it.from).toBe(it.to);
      pins.push(it.from);
    } else {
      expect(it.value.spec.class).toContain("iris-note");
      expect([it.from, it.to]).toEqual([span.from, span.to]);
    }
  }
  expect(pins).toEqual([doc.indexOf("| 标普")]);
  const highlighted = view.state;
  sync([]);
  expect(view.state.field(annotationLayer).size).toBe(0);
  for (const current of [highlighted, view.state]) {
    expect(current.doc).toBe(state.doc);
    expect(current.selection.eq(state.selection)).toBe(true);
    expect(syntaxTree(current)).toBe(tree);
    expect(undoDepth(current)).toBe(0);
  }
});

test("mark replacement restores the affected pane without scrolling a stable pane", () => {
  let writes = 0;
  let top = 1542.5;
  const pane = {
    get scrollTop() { return top; },
    set scrollTop(value: number) { writes++; top = value; },
    scrollLeft: 6,
  };
  captureAnnotationScroll(pane as HTMLElement)();
  expect(writes).toBe(0);
  const restore = captureAnnotationScroll(pane as HTMLElement);
  top = 0;
  pane.scrollLeft = 0;
  restore();
  expect(pane.scrollTop).toBe(1542.5);
  expect(pane.scrollLeft).toBe(6);
  expect(writes).toBe(1);
});

test("saving a mark keeps the selection head and never moves an unrelated cursor", () => {
  for (const [anchor, head] of [[1, 15], [15, 1], [7, 7], [3, 10]] as const) {
    const state = EditorState.create({ doc, selection: { anchor, head } });
    const view = {
      state,
      dispatch(spec: TransactionSpec) {
        const tr = this.state.update(spec);
        expect(tr.scrollIntoView).toBe(false);
        this.state = tr.state;
      },
    };
    collapseAnnotatedSelection(view as EditorView, 1, 15);
    if (anchor === 1 || anchor === 15) {
      expect(view.state.selection.main.empty).toBe(true);
      expect(view.state.selection.main.head).toBe(head);
    } else {
      expect(view.state).toBe(state);
    }
  }
});
