import type { EditorState, Range } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { Decoration, WidgetType } from "@codemirror/view";
import type { Annotation } from "../mygo";
import { annotationSegments, noteClass } from "./annotations";

class CommentPin extends WidgetType {
  constructor(
    readonly id: string,
    readonly comment: string,
  ) {
    super();
  }
  eq(other: CommentPin) {
    return this.id === other.id && this.comment === other.comment;
  }
  toDOM() {
    const pin = document.createElement("span");
    pin.className = "note-pin";
    pin.dataset.noteId = this.id;
    pin.title = this.comment;
    return pin;
  }
}

export function annotationMarks(state: EditorState, notes: Annotation[]) {
  const ranges: Range<Decoration>[] = [];
  const valid = notes.filter((n) => n.from >= 0 && n.to > n.from && n.to <= state.doc.length);
  for (const n of annotationSegments(valid)) {
    ranges.push(
      Decoration.mark({
        class: noteClass(n),
        attributes: { "data-note-id": n.ids, title: n.comments.map((c) => c.comment).join("\n") },
      }).range(n.from, n.to),
    );
  }
  const pins = new Map<number, Annotation[]>();
  for (const n of valid) {
    if (!n.comment) continue;
    // Co-located pins share a single chooser in the gutter.
    let line = state.doc.lineAt(n.from);
    const node = syntaxTree(state).resolveInner(n.from, 1);
    if (node.name === "TableDelimiter" && node.parent?.name === "Table" && line.to < n.to)
      line = state.doc.line(line.number + 1);
    const group = pins.get(line.from) ?? [];
    group.push(n);
    pins.set(line.from, group);
  }
  for (const [pos, group] of pins) {
    ranges.push(
      Decoration.widget({
        widget: new CommentPin(group.map((n) => n.id).join(" "), group.map((n) => n.comment).join("\n")),
        side: -1,
      }).range(pos),
    );
  }
  return Decoration.set(ranges, true);
}
