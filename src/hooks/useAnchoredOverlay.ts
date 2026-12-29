import { useLayoutEffect, useState, type RefObject } from "react";
import { computeOverlayPosition, type OverlayPositionResult } from "../lib/overlayPosition";

export interface UseAnchoredOverlayOptions {
  open: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  panelRef: RefObject<HTMLElement | null>;
  preferredSide?: "bottom" | "top";
  align?: "start" | "end";
  offset?: number;
  padding?: number;
  matchTriggerWidth?: boolean;
  onScrollOutside?: () => void;
}

/**
 * Measures and keeps a portaled fixed popover/menu inside the viewport on open,
 * window resize, and element resize. Emits placement & transform-origin for directional entrances.
 */
export function useAnchoredOverlay({
  open,
  triggerRef,
  panelRef,
  preferredSide = "bottom",
  align = "start",
  offset = 8,
  padding = 16,
  matchTriggerWidth = false,
  onScrollOutside,
}: UseAnchoredOverlayOptions): { pos: OverlayPositionResult | null; minWidth?: number } {
  const [state, setState] = useState<{ pos: OverlayPositionResult | null; minWidth?: number }>({
    pos: null,
  });

  useLayoutEffect(() => {
    if (!open) {
      setState({ pos: null });
      return;
    }

    const update = () => {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const t = trigger.getBoundingClientRect();
      const rect = panel.getBoundingClientRect();
      const minW = matchTriggerWidth ? Math.round(t.width) : undefined;
      const width = Math.max(rect.width || 220, minW ?? 0);
      const height = Math.max(panel.scrollHeight, rect.height) || 160;
      const pos = computeOverlayPosition({
        trigger: t,
        overlay: { width, height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        preferredSide,
        align,
        offset,
        padding,
      });
      setState({ pos, minWidth: minW });
    };

    update();
    window.addEventListener("resize", update);

    const onScroll = (e: Event) => {
      const panel = panelRef.current;
      if (panel && e.target instanceof Node && panel.contains(e.target)) return;
      if (onScrollOutside) onScrollOutside();
      else update();
    };
    window.addEventListener("scroll", onScroll, true);

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && panelRef.current) {
      ro = new ResizeObserver(update);
      ro.observe(panelRef.current);
    }

    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", onScroll, true);
      ro?.disconnect();
    };
  }, [open, triggerRef, panelRef, preferredSide, align, offset, padding, matchTriggerWidth, onScrollOutside]);

  return state;
}
