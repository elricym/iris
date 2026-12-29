export interface RectLike {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface SizeLike {
  width: number;
  height: number;
}

export type OverlayPlacement = "bottom-start" | "bottom-end" | "top-start" | "top-end";

export interface OverlayPositionResult {
  top: number;
  left: number;
  maxHeight: number;
  placement: OverlayPlacement;
  /** CSS transform-origin string anchored to the trigger corner/edge. */
  origin: string;
}

export interface ComputeOverlayOptions {
  trigger: RectLike;
  overlay: SizeLike;
  viewport: SizeLike;
  preferredSide?: "bottom" | "top";
  align?: "start" | "end";
  offset?: number;
  padding?: number;
  topInset?: number;
  minMaxHeight?: number;
}

/**
 * Computes a viewport-safe fixed position for a trigger-anchored popover or dropdown menu:
 * - Keeps the overlay inside [padding, viewport - padding] (respecting optional topInset).
 * - Flips to the opposite vertical side when the preferred side lacks room and the opposite has more.
 * - Caps maxHeight to the available vertical room so tall menus scroll inside themselves.
 * - Returns transform-origin aligned to the side/corner touching the trigger.
 */
export function computeOverlayPosition({
  trigger,
  overlay,
  viewport,
  preferredSide = "bottom",
  align = "start",
  offset = 8,
  padding = 16,
  topInset = 0,
  minMaxHeight = 120,
}: ComputeOverlayOptions): OverlayPositionResult {
  const safeTop = Math.max(padding, topInset + 8);
  const safeBottom = viewport.height - padding;
  const safeLeft = padding;
  const safeRight = viewport.width - padding;

  const roomBelow = Math.max(0, safeBottom - (trigger.bottom + offset));
  const roomAbove = Math.max(0, trigger.top - offset - safeTop);

  let side: "bottom" | "top" = preferredSide;
  if (preferredSide === "bottom" && overlay.height > roomBelow && roomAbove > roomBelow) {
    side = "top";
  } else if (preferredSide === "top" && overlay.height > roomAbove && roomBelow > roomAbove) {
    side = "bottom";
  }

  const availableVertical = side === "bottom" ? roomBelow : roomAbove;
  const maxHeight = Math.max(minMaxHeight, Math.floor(Math.min(safeBottom - safeTop, availableVertical)));
  const effectiveHeight = Math.min(overlay.height, maxHeight);

  let top = side === "bottom" ? trigger.bottom + offset : trigger.top - offset - effectiveHeight;
  top = Math.max(safeTop, Math.min(top, safeBottom - effectiveHeight));

  const preferredLeft = align === "end" ? trigger.right - overlay.width : trigger.left;
  const maxLeft = Math.max(safeLeft, safeRight - overlay.width);
  const left = Math.max(safeLeft, Math.min(preferredLeft, maxLeft));

  const triggerCenterX = trigger.left + trigger.width / 2;
  const relX = Math.max(0, Math.min(overlay.width, triggerCenterX - left));
  const originY = side === "bottom" ? "0%" : "100%";
  const originX =
    overlay.width > 0
      ? `${Math.round((relX / overlay.width) * 100)}%`
      : align === "end"
      ? "100%"
      : "0%";

  const horizontalAlign: "start" | "end" = relX > overlay.width * 0.55 ? "end" : "start";
  const placement: OverlayPlacement = `${side}-${horizontalAlign}`;

  return {
    top: Math.round(top),
    left: Math.round(left),
    maxHeight,
    placement,
    origin: `${originX} ${originY}`,
  };
}

export interface ComputePointMenuOptions {
  x: number;
  y: number;
  overlay: SizeLike;
  viewport: SizeLike;
  padding?: number;
  minMaxHeight?: number;
}

/**
 * Computes a viewport-safe position for a pointer-anchored context menu:
 * - Flips left/up around the pointer when near the right/bottom edges instead of sliding under the cursor.
 * - Caps maxHeight to viewport room and sets transform-origin to the corner at the pointer.
 */
export function computePointMenuPosition({
  x,
  y,
  overlay,
  viewport,
  padding = 16,
  minMaxHeight = 120,
}: ComputePointMenuOptions): OverlayPositionResult {
  const safeTop = padding;
  const safeBottom = viewport.height - padding;
  const safeLeft = padding;
  const safeRight = viewport.width - padding;

  const openLeft = x + overlay.width > safeRight && x - overlay.width >= safeLeft;
  const openUp = y + overlay.height > safeBottom && y - overlay.height >= safeTop;

  const maxHeight = Math.max(
    minMaxHeight,
    Math.floor(openUp ? Math.min(safeBottom - safeTop, y - safeTop) : Math.min(safeBottom - safeTop, safeBottom - y))
  );
  const effectiveHeight = Math.min(overlay.height, maxHeight);

  let left = openLeft ? x - overlay.width : x;
  left = Math.max(safeLeft, Math.min(left, Math.max(safeLeft, safeRight - overlay.width)));

  let top = openUp ? y - effectiveHeight : y;
  top = Math.max(safeTop, Math.min(top, Math.max(safeTop, safeBottom - effectiveHeight)));

  const placement: OverlayPlacement = `${openUp ? "top" : "bottom"}-${openLeft ? "end" : "start"}`;
  const origin = `${openLeft ? "100%" : "0%"} ${openUp ? "100%" : "0%"}`;

  return {
    top: Math.round(top),
    left: Math.round(left),
    maxHeight,
    placement,
    origin,
  };
}
