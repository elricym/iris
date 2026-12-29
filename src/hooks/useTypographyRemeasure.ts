import { useEffect, useRef, type RefObject } from "react";
import { Compartment, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { TYPOGRAPHY_EVENT } from "../lib/typography";

/**
 * CodeMirror caches line heights and only re-reads them when its content box
 * changes height, which a short file filling the pane never does: its line
 * numbers would stay at the old spacing. A changed theme makes it measure
 * again, without touching undo history, cursor or text.
 */
export function useTypographyRemeasure(ref: RefObject<EditorView | null>): Extension {
  const slot = useRef(new Compartment()).current;
  useEffect(() => {
    const remeasure = () => ref.current?.dispatch({ effects: slot.reconfigure(EditorView.theme({})) });
    window.addEventListener(TYPOGRAPHY_EVENT, remeasure);
    return () => window.removeEventListener(TYPOGRAPHY_EVENT, remeasure);
  }, [ref, slot]);
  return slot.of([]);
}
