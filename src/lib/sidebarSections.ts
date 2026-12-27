/** Which sidebar sections are open, remembered in one place across restarts. */

export const SIDEBAR_SECTIONS_KEY = "iris:sidebar-sections:v1";

const DEFAULTS = { drafts: true, bookmarks: true, files: true, notion: true, gdrive: true };
export type SidebarSections = typeof DEFAULTS;
export type SidebarSectionName = keyof SidebarSections;

/** Sections that used to remember their state under a key of their own ("1" / "0"). */
const LEGACY_KEYS = {
  notion: "iris:notion-section-open:v1",
  gdrive: "iris:gdrive-section-open:v1",
} as const;

type SectionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function loadSidebarSections(storage: () => SectionStorage = () => window.localStorage): SidebarSections {
  const sections = { ...DEFAULTS };
  try {
    const store = storage();
    let saved: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(store.getItem(SIDEBAR_SECTIONS_KEY) ?? "{}");
      if (parsed && typeof parsed === "object") saved = parsed as Record<string, unknown>;
    } catch {
      // Unreadable: start from the defaults.
    }
    for (const name of Object.keys(DEFAULTS) as SidebarSectionName[]) {
      const value = saved[name];
      if (typeof value === "boolean") sections[name] = value;
    }

    let migrated = false;
    for (const [name, key] of Object.entries(LEGACY_KEYS) as ["notion" | "gdrive", string][]) {
      const old = store.getItem(key);
      if (old === null) continue;
      if (typeof saved[name] !== "boolean") sections[name] = old !== "0";
      migrated = true;
    }
    if (migrated) {
      store.setItem(SIDEBAR_SECTIONS_KEY, JSON.stringify(sections));
      for (const key of Object.values(LEGACY_KEYS)) store.removeItem(key);
    }
  } catch {
    // Storage unavailable: whatever was read so far is used.
  }
  return sections;
}

export function saveSidebarSections(
  sections: SidebarSections,
  storage: () => SectionStorage = () => window.localStorage
): void {
  try {
    storage().setItem(SIDEBAR_SECTIONS_KEY, JSON.stringify(sections));
  } catch {
    // Not remembered; the sections still toggle.
  }
}
