/**
 * Display settings (theme, body text size and width), kept in localStorage.
 * Purely presentational: nothing here touches files or Git.
 */

import type { Language } from "../i18n";

export type ThemePref = "auto" | "light" | "dark";
export type ThemeStyle = "default" | "minimal";
export type ProseSize = "small" | "standard" | "large";
export type ProseWidth = "narrow" | "standard" | "wide";

export interface Settings {
  language: Language;
  theme: ThemePref;
  themeStyle: ThemeStyle;
  proseSize: ProseSize;
  proseWidth: ProseWidth;
}

export const DEFAULT_SETTINGS: Settings = {
  language: "auto",
  theme: "auto",
  themeStyle: "default",
  proseSize: "standard",
  proseWidth: "standard",
};

export const SETTINGS_STORAGE_KEY = "iris:settings";

/** CSS values for the reader and the editor (see --prose-size / --prose-measure in style.css). */
export const PROSE_SIZE_VALUE: Record<ProseSize, string> = { small: "14.5px", standard: "15.5px", large: "17px" };
export const PROSE_WIDTH_VALUE: Record<ProseWidth, string> = { narrow: "60ch", standard: "72ch", wide: "90ch" };

/** Resolves the saved preference to the concrete theme used by the DOM. */
export function resolveTheme(theme: ThemePref, prefersDark: boolean): "light" | "dark" {
  if (theme === "auto") return prefersDark ? "dark" : "light";
  return theme;
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/** Reads saved settings; anything missing or unknown falls back to the default. */
export function parseSettings(raw: string | null): Settings {
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object") data = parsed as Record<string, unknown>;
  } catch {
    // Corrupt value: use the defaults.
  }
  return {
    language: pick(data.language, ["auto", "zh-CN", "en"], "auto"),
    theme: pick(data.theme, ["auto", "light", "dark"], DEFAULT_SETTINGS.theme),
    themeStyle: pick(data.themeStyle, ["default", "minimal"], DEFAULT_SETTINGS.themeStyle),
    proseSize: pick(data.proseSize, ["small", "standard", "large"], DEFAULT_SETTINGS.proseSize),
    proseWidth: pick(data.proseWidth, ["narrow", "standard", "wide"], DEFAULT_SETTINGS.proseWidth),
  };
}

export function loadSettings(): Settings {
  try {
    return parseSettings(window.localStorage.getItem(SETTINGS_STORAGE_KEY));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: Settings): void {
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage unavailable: the choice just won't survive a restart.
  }
}
