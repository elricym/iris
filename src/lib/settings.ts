/**
 * Display settings (theme, body text size and width), kept in localStorage.
 * Purely presentational: nothing here touches files or Git.
 */

import type { Language } from "../i18n";

export type ThemePref = "auto" | "light" | "dark";
export type ThemeStyle = "default" | "minimal";
export type ProseWidth = "narrow" | "standard" | "wide";

export interface Settings {
  language: Language;
  theme: ThemePref;
  themeStyle: ThemeStyle;
  /** Body text size in px. */
  proseSize: number;
  /** Code text size in px: code files and code blocks. */
  codeSize: number;
  proseWidth: ProseWidth;
}

export const DEFAULT_SETTINGS: Settings = {
  language: "auto",
  theme: "auto",
  themeStyle: "default",
  proseSize: 15.5,
  codeSize: 13,
  proseWidth: "standard",
};

export const SETTINGS_STORAGE_KEY = "iris:settings";

export interface SizeRange {
  min: number;
  max: number;
}

export const PROSE_SIZE_RANGE: SizeRange = { min: 12, max: 24 };
export const CODE_SIZE_RANGE: SizeRange = { min: 10, max: 22 };

/** What the three body text sizes offered before were, for settings saved back then. */
const LEGACY_PROSE_SIZE: Record<string, number> = { small: 14.5, standard: 15.5, large: 17 };

/** CSS values for the reader and the editor (see --prose-measure in style.css). */
export const PROSE_WIDTH_VALUE: Record<ProseWidth, string> = { narrow: "60ch", standard: "72ch", wide: "90ch" };

/** Resolves the saved preference to the concrete theme used by the DOM. */
export function resolveTheme(theme: ThemePref, prefersDark: boolean): "light" | "dark" {
  if (theme === "auto") return prefersDark ? "dark" : "light";
  return theme;
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function clampSize(value: number, { min, max }: SizeRange): number {
  return Math.min(max, Math.max(min, value));
}

/** The next whole px size up or down, within the range (15.5 steps to 16 or 15). */
export function stepSize(value: number, direction: 1 | -1, range: SizeRange): number {
  return clampSize(direction > 0 ? Math.floor(value) + 1 : Math.ceil(value) - 1, range);
}

function pickSize(value: unknown, range: SizeRange, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? clampSize(value, range) : fallback;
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
    proseSize: pickSize(
      typeof data.proseSize === "string" ? LEGACY_PROSE_SIZE[data.proseSize] : data.proseSize,
      PROSE_SIZE_RANGE,
      DEFAULT_SETTINGS.proseSize,
    ),
    codeSize: pickSize(data.codeSize, CODE_SIZE_RANGE, DEFAULT_SETTINGS.codeSize),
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
