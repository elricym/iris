import type { EditorView } from "@codemirror/view";
export { EditorState, Text } from "@codemirror/state";
export { blocks, blockIndex, formatBlock, activeFormat, formatInline } from "./markdownFormat";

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
