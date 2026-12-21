import type { EditorState, Range } from "@codemirror/state";
import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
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
    const line = state.doc.lineAt(n.from);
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

const replaceMarks = StateEffect.define<DecorationSet>();

// An independent CodeMirror layer. It never replaces text or touches the
// Markdown parser, cursor, history, or live preview decorations.
export const annotationLayer = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(current, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(replaceMarks)) return effect.value;
    }
    return current.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function syncAnnotations(view: EditorView, notes: Annotation[]) {
  if (!notes.length && !view.state.field(annotationLayer).size) return;
  view.dispatch({ effects: replaceMarks.of(annotationMarks(view.state, notes)) });
}

// The pane (not CodeMirror's inner scroller) owns the viewport. Capture it
// before clearing the selection and restore only in the same layout commit.
export function captureAnnotationScroll(host: HTMLElement) {
  const { scrollTop, scrollLeft } = host;
  return () => {
    if (host.scrollTop !== scrollTop) host.scrollTop = scrollTop;
    if (host.scrollLeft !== scrollLeft) host.scrollLeft = scrollLeft;
  };
}

export function collapseAnnotatedSelection(view: EditorView, from: number, to: number) {
  const range = view.state.selection.main;
  // An existing mark can be edited while the caret is elsewhere. For a new
  // backwards selection, its visible endpoint is the start of the span.
  if (!range.empty && range.from === from && range.to === to) {
    view.dispatch({ selection: { anchor: range.head }, scrollIntoView: false });
  }
}
