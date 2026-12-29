/**
 * Applies the text size settings to the page (--prose-* / --code-size in
 * style.css) and keeps open CodeMirror editors in step with them.
 */

import { DEFAULT_SETTINGS, PROSE_WIDTH_VALUE, type Settings } from "./settings";

export const TYPOGRAPHY_EVENT = "iris:typography";

export function applyTypography(settings: Pick<Settings, "proseSize" | "codeSize" | "proseWidth">): void {
  const { style } = document.documentElement;
  style.setProperty("--prose-size", `${settings.proseSize}px`);
  style.setProperty("--prose-scale", String(settings.proseSize / DEFAULT_SETTINGS.proseSize));
  style.setProperty("--code-size", `${settings.codeSize}px`);
  style.setProperty("--prose-measure", PROSE_WIDTH_VALUE[settings.proseWidth]);
  window.dispatchEvent(new Event(TYPOGRAPHY_EVENT));
}
