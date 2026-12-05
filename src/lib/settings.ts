/** Small, local display preferences (L2). Stored per machine in localStorage. */

export type ThemePref = "auto" | "light" | "dark";
export type RunnerPref = "auto" | "agy" | "claude" | "codex" | "gemini";
export type ProseSize = "small" | "standard" | "large";
export type ProseWidth = "narrow" | "standard" | "wide";

export interface Settings {
  theme: ThemePref;
  /** Default AI assistant for edits and merges; "auto" picks the first one installed. */
  runner: RunnerPref;
  proseSize: ProseSize;
  proseWidth: ProseWidth;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "auto",
  runner: "auto",
  proseSize: "standard",
  proseWidth: "standard",
};

export const SETTINGS_STORAGE_KEY = "iris:settings:v1";

const THEMES: readonly ThemePref[] = ["auto", "light", "dark"];
const RUNNERS: readonly RunnerPref[] = ["auto", "agy", "claude", "codex", "gemini"];
const SIZES: readonly ProseSize[] = ["small", "standard", "large"];
const WIDTHS: readonly ProseWidth[] = ["narrow", "standard", "wide"];

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** Parse stored settings, dropping anything unknown (old or hand-edited values). */
export function parseSettings(raw: string | null | undefined): Settings {
  if (!raw) return { ...DEFAULT_SETTINGS };
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") return { ...DEFAULT_SETTINGS };
    return {
      theme: pick(obj.theme, THEMES, DEFAULT_SETTINGS.theme),
      runner: pick(obj.runner, RUNNERS, DEFAULT_SETTINGS.runner),
      proseSize: pick(obj.proseSize, SIZES, DEFAULT_SETTINGS.proseSize),
      proseWidth: pick(obj.proseWidth, WIDTHS, DEFAULT_SETTINGS.proseWidth),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function loadSettings(): Settings {
  try {
    return parseSettings(window.localStorage.getItem(SETTINGS_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Settings): void {
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

/** CSS values for the document typography tokens (see --prose-size / --prose-measure in style.css). */
export const PROSE_SIZE_PX: Record<ProseSize, string> = { small: "14.5px", standard: "15.5px", large: "17px" };
export const PROSE_MEASURE: Record<ProseWidth, string> = { narrow: "38rem", standard: "45rem", wide: "56rem" };

/** Preferred runner if it is installed, otherwise the first installed one (agy → claude → codex → gemini). */
export function resolveRunner<T extends string>(
  pref: RunnerPref,
  available: Record<T, boolean>,
  order: readonly T[]
): T {
  if (pref !== "auto" && (available as Record<string, boolean>)[pref]) return pref as unknown as T;
  return order.find((r) => available[r]) ?? order[0]!;
}
