/**
 * How the left sidebar makes room for the right panel in a narrow window.
 *
 * The sidebar only steps aside when the space runs out (the panel opens, or the
 * window shrinks), and comes back when there is room again. Switching tabs in
 * the panel is not a layout change. Once the user has opened or closed the
 * sidebar themselves, it is left alone.
 */

/** Below this width the window cannot hold both side panels and a document. */
export const NARROW_SHELL_WIDTH = 1000;
/** Extra width needed before the sidebar returns, so it does not flicker at the edge. */
export const SHELL_WIDTH_HYSTERESIS = 24;
/** Below this width a new split view closes the right panel. */
export const SPLIT_SHELL_WIDTH = 1200;

export interface SidebarShell {
  open: boolean;
  /** Closed by the layout rather than by the user. */
  yielded: boolean;
  /** The user has toggled the sidebar: the layout no longer touches it. */
  userSet: boolean;
  /** The right panel is open in a window too narrow for both. */
  crowded: boolean;
}

export type SidebarShellAction =
  | { type: "layout"; viewportWidth: number; rightPanelOpen: boolean }
  /** The user opened or closed the sidebar. */
  | { type: "user"; open: boolean | "toggle" }
  /**
   * Something inside the sidebar needs to be seen (a new file's name input).
   * App sends no layout until that is done; the next one decides afresh.
   */
  | { type: "reveal" };

export const initialSidebarShell: SidebarShell = { open: true, yielded: false, userSet: false, crowded: false };

export function sidebarShellReducer(state: SidebarShell, action: SidebarShellAction): SidebarShell {
  switch (action.type) {
    case "user": {
      const open = action.open === "toggle" ? !state.open : action.open;
      return { ...state, open, yielded: false, userSet: true };
    }
    case "reveal":
      return state.open ? state : { ...state, open: true, yielded: false, crowded: false };
    case "layout": {
      const limit = NARROW_SHELL_WIDTH + (state.crowded ? SHELL_WIDTH_HYSTERESIS : 0);
      const crowded = action.rightPanelOpen && action.viewportWidth < limit;
      if (crowded === state.crowded) return state;
      if (crowded && state.open && !state.userSet) return { ...state, crowded, open: false, yielded: true };
      if (!crowded && state.yielded) return { ...state, crowded, open: true, yielded: false };
      return { ...state, crowded };
    }
  }
}
