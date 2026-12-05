import { describe, expect, test } from "bun:test";
import {
  initialRightPanelOpen,
  isRightPanelOverlay,
  openRightTab,
  shouldAutoCollapseSidebar,
} from "../src/lib/layout";

describe("openRightTab", () => {
  test("⌘I on a narrow window opens the AI tab and collapses the sidebar", () => {
    const res = openRightTab({ open: true, tab: "outline" }, "ai", { viewportWidth: 860 });
    expect(res).toEqual({ open: true, tab: "ai", collapseSidebar: true });
  });

  test("⌘I never closes the panel (no toggle) even when the AI tab is already open", () => {
    const res = openRightTab({ open: true, tab: "ai" }, "ai", { viewportWidth: 1280 });
    expect(res).toEqual({ open: true, tab: "ai", collapseSidebar: false });
  });

  test("topbar buttons toggle the panel closed when their tab is already showing", () => {
    const res = openRightTab({ open: true, tab: "submit" }, "submit", { toggle: true, viewportWidth: 860 });
    expect(res.open).toBe(false);
    expect(res.collapseSidebar).toBe(false);
  });

  test("the outline tab never collapses the sidebar", () => {
    const res = openRightTab({ open: false, tab: "ai" }, "outline", { viewportWidth: 700 });
    expect(res).toEqual({ open: true, tab: "outline", collapseSidebar: false });
  });

  test("wide windows keep the sidebar", () => {
    expect(openRightTab({ open: false, tab: "outline" }, "submit", { viewportWidth: 1080 }).collapseSidebar).toBe(false);
    expect(openRightTab({ open: false, tab: "outline" }, "submit", { viewportWidth: 1079 }).collapseSidebar).toBe(true);
  });
});

describe("shouldAutoCollapseSidebar", () => {
  const base = {
    viewportWidth: 1280,
    sidebarOpen: true,
    rightPanelOpen: true,
    rightPanelTab: "ai" as const,
    context: "task" as const,
  };

  test("narrowing the window with a wide panel open collapses the sidebar", () => {
    expect(shouldAutoCollapseSidebar({ ...base, viewportWidth: 1000 })).toBe(true);
  });

  test("wide windows and the compact outline panel leave it alone", () => {
    expect(shouldAutoCollapseSidebar(base)).toBe(false);
    expect(shouldAutoCollapseSidebar({ ...base, viewportWidth: 900, rightPanelTab: "outline" })).toBe(false);
    expect(shouldAutoCollapseSidebar({ ...base, viewportWidth: 900, rightPanelOpen: false })).toBe(false);
  });

  test("a sidebar that is already closed needs nothing", () => {
    expect(shouldAutoCollapseSidebar({ ...base, viewportWidth: 800, sidebarOpen: false })).toBe(false);
  });

  test("the drafts overview collapses below its own threshold", () => {
    const overview = { ...base, context: "worktrees" as const, rightPanelOpen: false };
    expect(shouldAutoCollapseSidebar({ ...overview, viewportWidth: 860 })).toBe(true);
    expect(shouldAutoCollapseSidebar({ ...overview, viewportWidth: 1000 })).toBe(false);
  });
});

describe("narrow defaults", () => {
  test("the outline starts closed and the panel floats on narrow windows", () => {
    expect(initialRightPanelOpen(860)).toBe(false);
    expect(initialRightPanelOpen(1280)).toBe(true);
    expect(isRightPanelOverlay(860)).toBe(true);
    expect(isRightPanelOverlay(1000)).toBe(false);
  });
});
