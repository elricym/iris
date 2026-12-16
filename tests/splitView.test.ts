import { describe, expect, test } from "bun:test";
import {
  SPLIT_RATIO_DEFAULT,
  activeFileOf,
  clampSplitRatio,
  closePane,
  dropFileOnSide,
  fileOfPane,
  initialSplitState,
  navigateInPane,
  otherSide,
  reconcileSplitWithTree,
  resolveDropSide,
  selectFileInActivePane,
  swapPanes,
  toggleSplitMode,
} from "../src/lib/splitView";

describe("splitView state transitions", () => {
  test("initial state is single pane on left", () => {
    const s = initialSplitState("README.md");
    expect(s).toEqual({
      split: false,
      leftFile: "README.md",
      rightFile: "",
      activePane: "left",
    });
    expect(activeFileOf(s)).toBe("README.md");
    expect(otherSide("left")).toBe("right");
    expect(otherSide("right")).toBe("left");
  });

  test("dropping a file onto right from single pane opens two columns with dragged file on right", () => {
    const s0 = initialSplitState("a.md");
    const s1 = dropFileOnSide(s0, "b.md", "right");
    expect(s1).toEqual({
      split: true,
      leftFile: "a.md",
      rightFile: "b.md",
      activePane: "right",
    });
    expect(activeFileOf(s1)).toBe("b.md");
  });

  test("dropping a file onto left from single pane puts dragged file on left and shifts previous file to right", () => {
    const s0 = initialSplitState("a.md");
    const s1 = dropFileOnSide(s0, "b.md", "left");
    expect(s1).toEqual({
      split: true,
      leftFile: "b.md",
      rightFile: "a.md",
      activePane: "left",
    });
    expect(activeFileOf(s1)).toBe("b.md");
  });

  test("dropping a file when no file is open yet opens it in single pane", () => {
    const s0 = initialSplitState("");
    const s1 = dropFileOnSide(s0, "a.md", "right");
    expect(s1).toEqual({
      split: false,
      leftFile: "a.md",
      rightFile: "",
      activePane: "left",
    });
  });

  test("dropping a file onto left or right when already split replaces only that side and focuses it", () => {
    const s0 = dropFileOnSide(initialSplitState("a.md"), "b.md", "right");
    const s1 = dropFileOnSide(s0, "c.md", "left");
    expect(s1).toEqual({
      split: true,
      leftFile: "c.md",
      rightFile: "b.md",
      activePane: "left",
    });
    const s2 = dropFileOnSide(s1, "d.md", "right");
    expect(s2).toEqual({
      split: true,
      leftFile: "c.md",
      rightFile: "d.md",
      activePane: "right",
    });
  });

  test("allowing the same file to open side by side", () => {
    const s1 = dropFileOnSide(initialSplitState("long.md"), "long.md", "right");
    expect(s1).toEqual({
      split: true,
      leftFile: "long.md",
      rightFile: "long.md",
      activePane: "right",
    });
  });

  test("selectFileInActivePane targets active pane", () => {
    const split = dropFileOnSide(initialSplitState("a.md"), "b.md", "right");
    expect(selectFileInActivePane(split, "c.md")).toEqual({
      split: true,
      leftFile: "a.md",
      rightFile: "c.md",
      activePane: "right",
    });
    const leftFocused = { ...split, activePane: "left" as const };
    expect(selectFileInActivePane(leftFocused, "d.md")).toEqual({
      split: true,
      leftFile: "d.md",
      rightFile: "b.md",
      activePane: "left",
    });
  });

  test("navigateInPane updates the specified pane and focuses it", () => {
    const split = dropFileOnSide(initialSplitState("a.md"), "b.md", "right");
    const next = navigateInPane(split, "left", "linked.md");
    expect(next).toEqual({
      split: true,
      leftFile: "linked.md",
      rightFile: "b.md",
      activePane: "left",
    });
    expect(fileOfPane(next, "left")).toBe("linked.md");
    expect(fileOfPane(next, "right")).toBe("b.md");
  });

  test("toggleSplitMode enters split with empty right pane focused and exits keeping active file", () => {
    const s1 = toggleSplitMode(initialSplitState("a.md"));
    expect(s1).toEqual({
      split: true,
      leftFile: "a.md",
      rightFile: "",
      activePane: "right",
    });
    // Exiting while right pane is still empty falls back to left file
    expect(toggleSplitMode(s1)).toEqual({
      split: false,
      leftFile: "a.md",
      rightFile: "",
      activePane: "left",
    });
    // Exiting when right pane has a file and is focused keeps right file
    const s2 = selectFileInActivePane(s1, "b.md");
    expect(toggleSplitMode(s2)).toEqual({
      split: false,
      leftFile: "b.md",
      rightFile: "",
      activePane: "left",
    });
  });

  test("closePane collapses to the remaining pane", () => {
    const split = dropFileOnSide(initialSplitState("a.md"), "b.md", "right");
    expect(closePane(split, "left")).toEqual({
      split: false,
      leftFile: "b.md",
      rightFile: "",
      activePane: "left",
    });
    expect(closePane(split, "right")).toEqual({
      split: false,
      leftFile: "a.md",
      rightFile: "",
      activePane: "left",
    });
  });

  test("swapPanes swaps files and keeps focus on the moved file", () => {
    const split = dropFileOnSide(initialSplitState("a.md"), "b.md", "right");
    expect(swapPanes(split)).toEqual({
      split: true,
      leftFile: "b.md",
      rightFile: "a.md",
      activePane: "left",
    });
  });
});

describe("reconcileSplitWithTree", () => {
  const tree = (paths: string[]) => (p: string) => paths.includes(p);

  test("keeps both files when both exist", () => {
    const split = dropFileOnSide(initialSplitState("a.md"), "b.md", "right");
    const next = reconcileSplitWithTree(split, tree(["a.md", "b.md", "c.md"]), "c.md");
    expect(next).toBe(split);
  });

  test("collapses cleanly when one occupied pane vanishes", () => {
    const split = dropFileOnSide(initialSplitState("a.md"), "draft-only.md", "right");
    const next = reconcileSplitWithTree(split, tree(["a.md", "c.md"]), "c.md");
    expect(next).toEqual({
      split: false,
      leftFile: "a.md",
      rightFile: "",
      activePane: "left",
    });
  });

  test("preserves intentionally empty right pane", () => {
    const split = toggleSplitMode(initialSplitState("a.md"));
    const next = reconcileSplitWithTree(split, tree(["a.md", "b.md"]), "b.md");
    expect(next).toBe(split);
  });

  test("falls back when both panes vanish", () => {
    const split = dropFileOnSide(initialSplitState("x.md"), "y.md", "right");
    const next = reconcileSplitWithTree(split, tree(["README.md"]), "README.md");
    expect(next).toEqual({
      split: false,
      leftFile: "README.md",
      rightFile: "",
      activePane: "left",
    });
  });
});

describe("clampSplitRatio & resolveDropSide", () => {
  test("clamps ratio to fractional and pixel limits", () => {
    expect(clampSplitRatio(NaN)).toBe(SPLIT_RATIO_DEFAULT);
    expect(clampSplitRatio(0.1)).toBe(0.25);
    expect(clampSplitRatio(0.9)).toBe(0.75);
    expect(clampSplitRatio(0.5, 1000)).toBe(0.5);
    // On a 600px stage with 220px min width, min ratio is 220/600 = 0.367
    expect(clampSplitRatio(0.25, 600)).toBe(0.367);
    expect(clampSplitRatio(0.75, 600)).toBe(0.633);
  });

  test("resolveDropSide detects left, right, and out-of-bounds", () => {
    const rect = { left: 200, right: 1200, top: 50, bottom: 800, width: 1000 };
    expect(resolveDropSide(100, 300, rect, false, 0.5)).toBeNull();
    expect(resolveDropSide(300, 20, rect, false, 0.5)).toBeNull();
    expect(resolveDropSide(699, 300, rect, false, 0.5)).toBe("left");
    expect(resolveDropSide(700, 300, rect, false, 0.5)).toBe("right");
    // Respects custom split ratio when already split
    expect(resolveDropSide(550, 300, rect, true, 0.4)).toBe("left");
    expect(resolveDropSide(610, 300, rect, true, 0.4)).toBe("right");
  });
});
