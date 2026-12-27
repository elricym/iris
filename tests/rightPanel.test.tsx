import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  RIGHT_PANEL_WIDTH_KEY as V2,
  RIGHT_PANEL_WIDTH_LEGACY_KEY as V1,
  clampRightPanelWidth,
  getDefaultRightPanelWidth,
  getRightPanelMaxWidth,
  loadRightPanelWidth,
  saveRightPanelWidth,
} from "../src/lib/rightPanel";
import { initialSidebarShell, sidebarShellReducer, type SidebarShell, type SidebarShellAction } from "../src/lib/shellLayout";

function store(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const api = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
  return { data, get: () => api };
}

describe("right panel width", () => {
  test("a v1 width moves to v2 once: wide wins over compact, clamped to 280–400", () => {
    for (const [saved, width] of [
      [{ compact: 300, wide: 380 }, 380],
      [{ compact: 320 }, 320],
      [{ wide: 700, compact: 260 }, 400],
      [{ compact: 252 }, 280],
    ] as const) {
      const s = store({ [V1]: JSON.stringify(saved) });
      expect(loadRightPanelWidth(s.get)).toBe(width);
      expect(Object.fromEntries(s.data)).toEqual({ [V2]: String(width) });
      expect(loadRightPanelWidth(s.get)).toBe(width);
    }
  });

  test("v2 wins over v1, stays in range, and unreadable values fall back to the default", () => {
    expect(loadRightPanelWidth(store({ [V2]: "512", [V1]: '{"wide":300}' }).get)).toBe(512);
    expect(loadRightPanelWidth(store({ [V2]: "9000" }).get)).toBe(600);
    expect(loadRightPanelWidth(store({ [V2]: "wide" }).get)).toBeNull();
    expect(loadRightPanelWidth(store().get)).toBeNull();
    for (const bad of ["{broken", "null", "{}", '{"wide":null}']) {
      const s = store({ [V1]: bad });
      expect(loadRightPanelWidth(s.get)).toBeNull();
      expect(s.data.size).toBe(0);
    }
    expect(loadRightPanelWidth(() => { throw new Error("blocked"); })).toBeNull();
  });

  test("resetting clears both versions", () => {
    const s = store({ [V2]: "420", [V1]: '{"wide":390}' });
    saveRightPanelWidth(null, s.get);
    expect(s.data.size).toBe(0);
    saveRightPanelWidth(350.4, s.get);
    expect(s.data.get(V2)).toBe("350");
  });

  test("defaults follow the window; clamping keeps room for the document", () => {
    expect(getDefaultRightPanelWidth(1081)).toBe(336);
    expect(getDefaultRightPanelWidth(1080)).toBe(300);
    expect(clampRightPanelWidth(100, 1400)).toBe(280);
    expect(clampRightPanelWidth(900, 1400)).toBe(600);
    expect(clampRightPanelWidth(500, 700)).toBe(440); // 260 for one document
    expect(clampRightPanelWidth(500, 900, true)).toBe(440); // 460 for two
    expect(getRightPanelMaxWidth(400)).toBe(280);
  });

  test("the stylesheet uses the same limits and defaults, with no width per tab", () => {
    const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
    expect(css).toContain("clamp(280px, var(--right-panel-width), min(600px, calc(100% - 260px)))");
    expect(css).toContain("clamp(280px, var(--right-panel-width), min(600px, calc(100% - 460px)))");
    expect(css.match(/--right-panel-width: \d+px/g)).toEqual(["--right-panel-width: 336px", "--right-panel-width: 300px"]);
    expect(css).not.toMatch(/with-right-(compact|wide)|right-panel\.compact/);
  });
});

describe("the sidebar makes room for the right panel", () => {
  const run = (actions: SidebarShellAction[], from: SidebarShell = initialSidebarShell) => actions.reduce(sidebarShellReducer, from);
  const layout = (viewportWidth: number, rightPanelOpen = true): SidebarShellAction => ({ type: "layout", viewportWidth, rightPanelOpen });

  test("it steps aside when the panel opens in a narrow window and returns when it closes", () => {
    const narrow = run([layout(960, false), layout(960)]);
    expect(narrow).toMatchObject({ open: false, yielded: true });
    expect(run([layout(960, false)], narrow).open).toBe(true);
    expect(run([layout(1000)]).open).toBe(true);
  });

  test("it returns only once the window is clearly wide enough", () => {
    const narrow = run([layout(1200), layout(999)]);
    expect(narrow.open).toBe(false);
    expect(run([layout(1010)], narrow).open).toBe(false);
    expect(run([layout(1024)], narrow).open).toBe(true);
    // And then stays until the window is really too narrow again.
    expect(run([layout(1024), layout(1001)], narrow).open).toBe(true);
  });

  test("a repeated layout (switching tabs) changes nothing", () => {
    const narrow = run([layout(960)]);
    expect(sidebarShellReducer(narrow, layout(960))).toBe(narrow);
    const wide = run([layout(1300)]);
    expect(sidebarShellReducer(wide, layout(1300))).toBe(wide);
  });

  test("the user's own choice is never overridden", () => {
    // Closed by the user: more space does not reopen it.
    const closed = run([layout(1300), { type: "user", open: false }]);
    expect(run([layout(900), layout(1300), layout(1300, false)], closed).open).toBe(false);
    // Reopened by the user in a narrow window: it stays.
    const reopened = run([layout(960), { type: "user", open: "toggle" }]);
    expect(reopened.open).toBe(true);
    expect(run([layout(900), layout(1300), layout(900)], reopened).open).toBe(true);
  });

  test("revealing it for a new file is not a user choice: the next layout decides afresh", () => {
    const shown = run([layout(960), { type: "reveal" }]);
    expect(shown).toMatchObject({ open: true, userSet: false });
    expect(run([layout(950)], shown)).toMatchObject({ open: false, yielded: true });
    expect(run([layout(1300)], shown).open).toBe(true);
    // Unless the user had decided about it before.
    const chosen = run([layout(960), { type: "user", open: false }, { type: "reveal" }, layout(950)]);
    expect(chosen.open).toBe(true);
  });
});
