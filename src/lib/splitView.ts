export type PaneSide = "left" | "right";

export interface SplitState {
  split: boolean;
  leftFile: string;
  rightFile: string;
  activePane: PaneSide;
}

export const SPLIT_RATIO_STORAGE_KEY = "iris:split-ratio:v1";
export const SPLIT_RATIO_DEFAULT = 0.5;
export const SPLIT_RATIO_MIN = 0.25;
export const SPLIT_RATIO_MAX = 0.75;
export const SPLIT_PANE_MIN_WIDTH = 220;

export function initialSplitState(leftFile = ""): SplitState {
  return {
    split: false,
    leftFile,
    rightFile: "",
    activePane: "left",
  };
}

export function otherSide(side: PaneSide): PaneSide {
  return side === "left" ? "right" : "left";
}

export function fileOfPane(state: SplitState, side: PaneSide): string {
  return side === "left" ? state.leftFile : state.rightFile;
}

export function activeFileOf(state: SplitState): string {
  if (!state.split) return state.leftFile;
  return state.activePane === "right" ? state.rightFile : state.leftFile;
}

/**
 * Selects a file in the currently active pane (used by sidebar click, Cmd+K search, etc.).
 */
export function selectFileInActivePane(state: SplitState, path: string): SplitState {
  if (!state.split) {
    return { ...state, leftFile: path, activePane: "left" };
  }
  if (state.activePane === "right") {
    return { ...state, rightFile: path };
  }
  return { ...state, leftFile: path };
}

/**
 * Places a file explicitly into the left or right pane (used by dragging a file to the left/right
 * side of the workspace or choosing "在左栏打开" / "在右栏打开" from the context menu).
 *
 * When currently in single-pane mode with an open file:
 * - Dropping on "right" keeps the current file on the left and opens the new file on the right.
 * - Dropping on "left" opens the new file on the left and moves the previous file to the right.
 */
export function dropFileOnSide(state: SplitState, path: string, side: PaneSide): SplitState {
  if (!path) return state;
  if (!state.split) {
    if (!state.leftFile) {
      return {
        split: false,
        leftFile: path,
        rightFile: "",
        activePane: "left",
      };
    }
    if (side === "right") {
      return {
        split: true,
        leftFile: state.leftFile,
        rightFile: path,
        activePane: "right",
      };
    }
    return {
      split: true,
      leftFile: path,
      rightFile: state.leftFile,
      activePane: "left",
    };
  }

  if (side === "right") {
    return {
      ...state,
      rightFile: path,
      activePane: "right",
    };
  }
  return {
    ...state,
    leftFile: path,
    activePane: "left",
  };
}

/**
 * Replaces the file inside a specific pane without altering split mode (e.g. clicking a link inside
 * the left or right pane while already viewing two panes).
 */
export function navigateInPane(state: SplitState, side: PaneSide, path: string): SplitState {
  if (!state.split) {
    return { ...state, leftFile: path, activePane: "left" };
  }
  if (side === "right") {
    return { ...state, rightFile: path, activePane: "right" };
  }
  return { ...state, leftFile: path, activePane: "left" };
}

/**
 * Toggles between single-pane and two-column mode.
 * - Entering split mode keeps the current file on the left and focuses an empty right pane so the
 *   user can either drag or click a second file to open it there right away.
 * - Exiting split mode keeps the focused pane's file (falling back to the other pane if empty).
 */
export function toggleSplitMode(state: SplitState): SplitState {
  if (!state.split) {
    return {
      split: true,
      leftFile: state.leftFile,
      rightFile: "",
      activePane: "right",
    };
  }
  const primary = state.activePane === "right" ? state.rightFile : state.leftFile;
  const secondary = state.activePane === "right" ? state.leftFile : state.rightFile;
  return {
    split: false,
    leftFile: primary || secondary,
    rightFile: "",
    activePane: "left",
  };
}

/**
 * Closes one side of a split view, returning to single-pane mode with the remaining pane's file.
 */
export function closePane(state: SplitState, side: PaneSide): SplitState {
  if (!state.split) return state;
  const remaining = side === "left" ? state.rightFile : state.leftFile;
  return {
    split: false,
    leftFile: remaining,
    rightFile: "",
    activePane: "left",
  };
}

/**
 * Swaps the left and right panes while keeping focus on the same file.
 */
export function swapPanes(state: SplitState): SplitState {
  if (!state.split) return state;
  return {
    split: true,
    leftFile: state.rightFile,
    rightFile: state.leftFile,
    activePane: otherSide(state.activePane),
  };
}

/**
 * Reconciles open panes against a freshly loaded file tree (e.g. after switching branches/drafts).
 */
export function reconcileSplitWithTree(
  state: SplitState,
  exists: (path: string) => boolean,
  fallback: string,
  preferredFile?: string
): SplitState {
  if (!state.split) {
    const cand = preferredFile ?? state.leftFile;
    const nextFile = cand && exists(cand) ? cand : fallback;
    if (nextFile === state.leftFile && state.activePane === "left") return state;
    return {
      split: false,
      leftFile: nextFile,
      rightFile: "",
      activePane: "left",
    };
  }

  let leftFile = state.leftFile && exists(state.leftFile) ? state.leftFile : "";
  let rightFile = state.rightFile && exists(state.rightFile) ? state.rightFile : "";

  if (preferredFile && exists(preferredFile)) {
    if (state.activePane === "right") rightFile = preferredFile;
    else leftFile = preferredFile;
  }

  // If the user intentionally opened an empty split pane (rightFile === "") while leftFile still exists, preserve split.
  if (state.rightFile === "" && leftFile) {
    if (leftFile === state.leftFile) return state;
    return { ...state, leftFile };
  }
  if (state.leftFile === "" && rightFile) {
    if (rightFile === state.rightFile) return state;
    return { ...state, rightFile };
  }

  // Both panes vanished (e.g. switched repos/branches with different files) -> collapse to fallback.
  if (!leftFile && !rightFile) {
    return {
      split: false,
      leftFile: fallback,
      rightFile: "",
      activePane: "left",
    };
  }

  // One previously-occupied pane vanished -> collapse cleanly to the surviving pane.
  if (state.leftFile && !leftFile && rightFile) {
    return {
      split: false,
      leftFile: rightFile,
      rightFile: "",
      activePane: "left",
    };
  }
  if (state.rightFile && !rightFile && leftFile) {
    return {
      split: false,
      leftFile,
      rightFile: "",
      activePane: "left",
    };
  }

  if (leftFile === state.leftFile && rightFile === state.rightFile) return state;
  return { ...state, leftFile, rightFile };
}

/**
 * Clamps the left-pane ratio to safe bounds, respecting both fractional limits and minimum pixel
 * widths when the container width is known.
 */
export function clampSplitRatio(ratio: number, stageWidth?: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_RATIO_DEFAULT;
  let min = SPLIT_RATIO_MIN;
  let max = SPLIT_RATIO_MAX;
  if (stageWidth && stageWidth > SPLIT_PANE_MIN_WIDTH * 2) {
    const pxMin = SPLIT_PANE_MIN_WIDTH / stageWidth;
    min = Math.max(min, pxMin);
    max = Math.min(max, 1 - pxMin);
  }
  if (min >= max) return SPLIT_RATIO_DEFAULT;
  const clamped = Math.min(max, Math.max(min, ratio));
  return Math.round(clamped * 1000) / 1000;
}

export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
}

/**
 * Resolves which pane side a pointer coordinate is over inside the document stage.
 * Returns null if the pointer is outside the stage bounds.
 */
export function resolveDropSide(
  clientX: number,
  clientY: number,
  stageRect: RectLike | null,
  split: boolean,
  splitRatio: number
): PaneSide | null {
  if (!stageRect || stageRect.width <= 0) return null;
  if (
    clientX < stageRect.left ||
    clientX > stageRect.right ||
    clientY < stageRect.top ||
    clientY > stageRect.bottom
  ) {
    return null;
  }
  const dividerX = stageRect.left + stageRect.width * (split ? clampSplitRatio(splitRatio) : 0.5);
  return clientX < dividerX ? "left" : "right";
}

export function loadSavedSplitRatio(): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_RATIO_STORAGE_KEY);
    if (!raw) return SPLIT_RATIO_DEFAULT;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return SPLIT_RATIO_DEFAULT;
    return clampSplitRatio(parsed);
  } catch {
    return SPLIT_RATIO_DEFAULT;
  }
}

export function saveSplitRatio(ratio: number | null): void {
  try {
    if (ratio === null) {
      window.localStorage.removeItem(SPLIT_RATIO_STORAGE_KEY);
    } else {
      window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, String(clampSplitRatio(ratio)));
    }
  } catch {
    // Ignore storage errors
  }
}
