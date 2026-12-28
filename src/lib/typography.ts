/**
 * Applies the text size settings to the page (--prose-* / --code-size in
 * style.css) and keeps open CodeMirror editors in step with them.
 */

import { useEffect, useRef, type RefObject } from "react";
import { Compartment, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { DEFAULT_SETTINGS, PROSE_WIDTH_VALUE, type Settings } from "./settings";

const TYPOGRAPHY_EVENT = "iris:typography";

export function applyTypography(settings: Pick<Settings, "proseSize" | "codeSize" | "proseWidth">): void {
  const { style } = document.documentElement;
  style.setProperty("--prose-size", `${settings.proseSize}px`);
  style.setProperty("--prose-scale", String(settings.proseSize / DEFAULT_SETTINGS.proseSize));
  style.setProperty("--code-size", `${settings.codeSize}px`);
  style.setProperty("--prose-measure", PROSE_WIDTH_VALUE[settings.proseWidth]);
  window.dispatchEvent(new Event(TYPOGRAPHY_EVENT));
}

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
