/**
 * The right panel has one width for every tab, so switching tabs never moves
 * the document. The saved width is the user's preference: a narrow window or
 * split view only clamps what is shown (in CSS), never what is stored.
 */

export const RIGHT_PANEL_WIDTH_KEY = "iris:right-panel-width:v2";
/** v1 kept separate `compact` and `wide` widths per tab. */
export const RIGHT_PANEL_WIDTH_LEGACY_KEY = "iris:right-panel-width:v1";

export const RIGHT_PANEL_MIN_WIDTH = 280;
export const RIGHT_PANEL_MAX_WIDTH = 600;
export const RIGHT_PANEL_DEFAULT_WIDTH = 336;
export const RIGHT_PANEL_NARROW_DEFAULT_WIDTH = 300;
/** A migrated v1 width stays moderate: it was chosen for one kind of tab only. */
const MIGRATED_MAX_WIDTH = 400;
const DOCUMENT_MIN_MAIN_WIDTH = 260;
const DOCUMENT_SPLIT_MIN_MAIN_WIDTH = 460;

type WidthStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const clamp = (value: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, value)));

export function getDefaultRightPanelWidth(viewportWidth = window.innerWidth): number {
  return viewportWidth <= 1080 ? RIGHT_PANEL_NARROW_DEFAULT_WIDTH : RIGHT_PANEL_DEFAULT_WIDTH;
}

/** The widest the panel can be shown while the document keeps its minimum width. */
export function getRightPanelMaxWidth(bodyWidth?: number, split = false): number {
  const container = bodyWidth && bodyWidth > 0 ? bodyWidth : window.innerWidth;
  const minMain = split ? DOCUMENT_SPLIT_MIN_MAIN_WIDTH : DOCUMENT_MIN_MAIN_WIDTH;
  return Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(RIGHT_PANEL_MAX_WIDTH, Math.floor(container - minMain)));
}

export function clampRightPanelWidth(width: number, bodyWidth?: number, split = false): number {
  return clamp(width, RIGHT_PANEL_MIN_WIDTH, getRightPanelMaxWidth(bodyWidth, split));
}

function parseWidth(raw: unknown): number | null {
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  return Number.isFinite(value) ? value : null;
}

/** The saved width, or null for the default. Moves a v1 value over once. */
export function loadRightPanelWidth(storage: () => WidthStorage = () => window.localStorage): number | null {
  try {
    const store = storage();
    const saved = parseWidth(store.getItem(RIGHT_PANEL_WIDTH_KEY));
    if (saved !== null) return clamp(saved, RIGHT_PANEL_MIN_WIDTH, RIGHT_PANEL_MAX_WIDTH);

    const legacy = store.getItem(RIGHT_PANEL_WIDTH_LEGACY_KEY);
    if (legacy === null) return null;
    let old: { compact?: unknown; wide?: unknown } | null = null;
    try {
      old = JSON.parse(legacy);
    } catch {
      // Unreadable: drop it below.
    }
    const width = parseWidth(old?.wide) ?? parseWidth(old?.compact);
    const migrated = width === null ? null : clamp(width, RIGHT_PANEL_MIN_WIDTH, MIGRATED_MAX_WIDTH);
    if (migrated !== null) store.setItem(RIGHT_PANEL_WIDTH_KEY, String(migrated));
    store.removeItem(RIGHT_PANEL_WIDTH_LEGACY_KEY);
    return migrated;
  } catch {
    return null;
  }
}

/** Saves the preference; null returns to the default and forgets every version. */
export function saveRightPanelWidth(
  width: number | null,
  storage: () => WidthStorage = () => window.localStorage
): void {
  try {
    const store = storage();
    if (width === null) store.removeItem(RIGHT_PANEL_WIDTH_KEY);
    else store.setItem(RIGHT_PANEL_WIDTH_KEY, String(Math.round(width)));
    store.removeItem(RIGHT_PANEL_WIDTH_LEGACY_KEY);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}
