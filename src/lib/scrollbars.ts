/**
 * Scroll bars show while something scrolls and fade once it rests. The system
 * does this only for some pointer settings, and never with a mouse, so it is
 * done here for every scroller at once: `data-scroll` on the element is "on"
 * while its bar shows and "off" from then on (`style.css` draws the fade).
 * The bar keeps its space while hidden, so nothing moves, and reaching for
 * that space with the pointer brings the bar back to be dragged.
 */

const REST_MS = 800;

/** The scroller whose own scroll bar strip is under the pointer. */
function barUnder(event: PointerEvent): Element | null {
  const el = event.target as Element | null;
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const overflowsY = el.scrollHeight > el.clientHeight;
  const overflowsX = el.scrollWidth > el.clientWidth;
  if (!el.clientWidth || (!overflowsX && !overflowsY)) return null;
  const box = el.getBoundingClientRect();
  const right = box.left + el.clientLeft + el.clientWidth;
  const bottom = box.top + el.clientTop + el.clientHeight;
  return (overflowsY && event.clientX >= right) || (overflowsX && event.clientY >= bottom) ? el : null;
}

/** Installs the behaviour on a document; returns its removal. */
export function installScrollbars(doc: Document, restMs = REST_MS): () => void {
  const timers = new Map<Element, ReturnType<typeof setTimeout>>();
  let held: Element | null = null;

  const show = (el: Element) => {
    clearTimeout(timers.get(el));
    if (el.getAttribute("data-scroll") !== "on") el.setAttribute("data-scroll", "on");
    timers.set(el, setTimeout(() => {
      timers.delete(el);
      if (el !== held) el.setAttribute("data-scroll", "off");
    }, restMs));
  };
  const hold = (el: Element | null) => {
    if (el === held) return;
    const before = held;
    held = el;
    if (before) show(before); // starts its rest
    if (el) show(el);
  };

  const onScroll = (event: Event) => {
    const el = event.target === doc ? doc.documentElement : (event.target as Element | null);
    if (el && typeof el.setAttribute === "function") show(el);
  };
  const onMove = (event: PointerEvent) => hold(barUnder(event));
  const onLeave = () => hold(null);

  // `scroll` does not bubble; the capture phase sees every scroller.
  doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
  doc.addEventListener("pointermove", onMove, { passive: true });
  doc.documentElement.addEventListener("pointerleave", onLeave);
  return () => {
    doc.removeEventListener("scroll", onScroll, true);
    doc.removeEventListener("pointermove", onMove);
    doc.documentElement.removeEventListener("pointerleave", onLeave);
    timers.forEach((timer) => clearTimeout(timer));
    timers.clear();
  };
}
