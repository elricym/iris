import type { EditorState, Range } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { Decoration, WidgetType } from "@codemirror/view";
import type { Annotation } from "../mygo";
import { noteClass } from "./readerNotes";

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
  for (const n of notes) {
    if (n.from < 0 || n.to <= n.from || n.to > state.doc.length) continue;
    ranges.push(
      Decoration.mark({
        class: noteClass(n),
        attributes: { "data-note-id": n.id, title: n.comment },
      }).range(n.from, n.to),
    );
    if (!n.comment) continue;
    // A range may produce many DOM spans. A point widget exists exactly once.
    let line = state.doc.lineAt(n.from);
    const node = syntaxTree(state).resolveInner(n.from, 1);
    if (node.name === "TableDelimiter" && node.parent?.name === "Table" && line.to < n.to)
      line = state.doc.line(line.number + 1);
    ranges.push(
      Decoration.widget({
        widget: new CommentPin(n.id, n.comment),
        side: -1,
      }).range(line.from),
    );
  }
  return Decoration.set(ranges, true);
}
