/**
 * Window-width rules for the three-column shell (sidebar · document · right panel).
 * Kept pure so the keyboard shortcut, the topbar buttons and the resize listener
 * all make the same decision.
 */

export type RightPanelTabId = "ai" | "submit" | "outline";
export type ShellContextKind = "main" | "task" | "worktrees";

/** Below this width a wide right panel (AI / merge) collapses the left sidebar. */
export const NARROW_SHELL_WIDTH = 1080;
/** Below this width the right panel floats over the document as a drawer (see style.css). */
export const OVERLAY_PANEL_WIDTH = 1000;
/** Below this width the drafts overview collapses the sidebar so long titles fit. */
export const NARROW_OVERVIEW_WIDTH = 960;

export interface RightPanelState {
  open: boolean;
  tab: RightPanelTabId;
}

export interface OpenRightTabOptions {
  /** Clicking the active tab's button again closes the panel (topbar buttons). */
  toggle?: boolean;
  viewportWidth: number;
}

export interface OpenRightTabResult extends RightPanelState {
  /** The left sidebar should collapse so the document keeps a usable width. */
  collapseSidebar: boolean;
}

/** What happens when something asks to show `tab` in the right panel. */
export function openRightTab(
  current: RightPanelState,
  tab: RightPanelTabId,
  { toggle = false, viewportWidth }: OpenRightTabOptions
): OpenRightTabResult {
  if (toggle && current.open && current.tab === tab) {
    return { open: false, tab: current.tab, collapseSidebar: false };
  }
  return {
    open: true,
    tab,
    collapseSidebar: tab !== "outline" && viewportWidth < NARROW_SHELL_WIDTH,
  };
}

export interface SidebarCollapseInput {
  viewportWidth: number;
  sidebarOpen: boolean;
  rightPanelOpen: boolean;
  rightPanelTab: RightPanelTabId;
  context: ShellContextKind;
}

/**
 * Whether the sidebar should collapse on its own after the window narrows or the
 * right panel opens. Never reopens it: the user stays in control of that.
 */
export function shouldAutoCollapseSidebar({
  viewportWidth,
  sidebarOpen,
  rightPanelOpen,
  rightPanelTab,
  context,
}: SidebarCollapseInput): boolean {
  if (!sidebarOpen) return false;
  if (context === "worktrees") return viewportWidth < NARROW_OVERVIEW_WIDTH;
  return rightPanelOpen && rightPanelTab !== "outline" && viewportWidth < NARROW_SHELL_WIDTH;
}

/** The outline panel starts closed on narrow windows instead of squeezing the text. */
export function initialRightPanelOpen(viewportWidth: number): boolean {
  return viewportWidth >= OVERLAY_PANEL_WIDTH;
}

/** The right panel is drawn as a floating drawer instead of a grid column. */
export function isRightPanelOverlay(viewportWidth: number): boolean {
  return viewportWidth < OVERLAY_PANEL_WIDTH;
}
