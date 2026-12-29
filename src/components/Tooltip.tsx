import { useEffect, useRef } from "react";

/** How long the pointer rests on a control before its label opens. */
export const TIP_OPEN_DELAY = 500;
/** For this long after a label closes, the next one opens without waiting. */
export const TIP_SKIP_WINDOW = 400;
/** Bridges the gaps inside a toolbar, so the label moves instead of blinking. */
export const TIP_LEAVE_GRACE = 80;
const FADE_OUT = 60;
const MARGIN = 6;

/**
 * The one tooltip for controls that show only an icon. Any element opts in with
 * `data-tip="…"` instead of `title`, and still needs an `aria-label` of its own.
 *
 * It opens after a short rest, moves at once between neighbours, shows at once
 * for keyboard focus, and closes on press, typing or scrolling. It sits in the
 * top layer, so labels inside dialogs are not covered by them.
 */
export function TooltipLayer() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const tip = ref.current!;
    let shown: HTMLElement | null = null;
    let hovered: HTMLElement | null = null;
    let described = false;
    let byKeyboard = false;
    let closedAt = -Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fadeTimer: ReturnType<typeof setTimeout> | undefined;

    const triggerOf = (target: EventTarget | null) =>
      target instanceof Element ? target.closest<HTMLElement>("[data-tip]") : null;

    const undescribe = () => {
      if (described) shown?.removeAttribute("aria-describedby");
      described = false;
    };

    const show = (trigger: HTMLElement) => {
      clearTimeout(timer);
      const text = trigger.dataset.tip;
      if (!text || !trigger.isConnected) return hide();
      clearTimeout(fadeTimer);
      undescribe();
      shown = trigger;
      tip.textContent = text;
      if (text !== trigger.getAttribute("aria-label") && !trigger.hasAttribute("aria-describedby")) {
        trigger.setAttribute("aria-describedby", tip.id);
        described = true;
      }
      if (!tip.matches("[data-open]")) {
        tip.hidePopover?.();
        tip.showPopover?.();
      }
      const box = trigger.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = tip;
      const below = box.bottom + MARGIN;
      const top = below + height + MARGIN > window.innerHeight ? box.top - height - MARGIN : below;
      const left = Math.min(box.left + (box.width - width) / 2, window.innerWidth - width - MARGIN);
      tip.style.top = `${Math.max(MARGIN, top)}px`;
      tip.style.left = `${Math.max(MARGIN, left)}px`;
      tip.setAttribute("data-open", "");
    };

    const hide = () => {
      clearTimeout(timer);
      if (!shown) return;
      undescribe();
      shown = null;
      closedAt = performance.now();
      tip.removeAttribute("data-open");
      fadeTimer = setTimeout(() => tip.hidePopover?.(), FADE_OUT);
    };

    const onPointerOver = (e: PointerEvent) => {
      if (e.pointerType === "touch" || e.buttons) return;
      const trigger = triggerOf(e.target);
      if (trigger === hovered) return;
      hovered = trigger;
      clearTimeout(timer);
      if (!trigger) {
        if (shown) timer = setTimeout(hide, TIP_LEAVE_GRACE);
      } else if (shown || performance.now() - closedAt < TIP_SKIP_WINDOW) {
        show(trigger);
      } else {
        timer = setTimeout(() => show(trigger), TIP_OPEN_DELAY);
      }
    };
    const onPointerLeave = () => {
      hovered = null;
      hide();
    };
    // `hovered` stays, so a pressed control is quiet until the pointer leaves it.
    const onPointerDown = () => {
      byKeyboard = false;
      hide();
      closedAt = -Infinity;
    };
    const onKeyDown = () => {
      byKeyboard = true;
      hide();
    };
    // Other lists may scroll on their own (a streaming reply); only the trigger's own ones matter.
    const onScroll = (e: Event) => {
      if (shown && (e.target as Node).contains(shown)) hide();
    };
    const onFocusIn = (e: FocusEvent) => {
      const trigger = byKeyboard ? triggerOf(e.target) : null;
      if (trigger) show(trigger);
    };

    const root = document.documentElement;
    document.addEventListener("pointerover", onPointerOver);
    root.addEventListener("pointerleave", onPointerLeave);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", hide);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", hide);
    return () => {
      hide();
      clearTimeout(fadeTimer);
      document.removeEventListener("pointerover", onPointerOver);
      root.removeEventListener("pointerleave", onPointerLeave);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", hide);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", hide);
    };
  }, []);

  return <div ref={ref} id="app-tooltip" className="app-tooltip" role="tooltip" popover="manual" />;
}
