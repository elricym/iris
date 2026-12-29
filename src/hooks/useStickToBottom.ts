import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** Close enough to the end to count as reading the latest. */
const NEAR_BOTTOM = 24;

/**
 * Keeps a scroller at its end while `content` streams in, until the reader
 * scrolls up. Scrolling back down, `jump()` or a new `resetKey` follows again.
 */
export function useStickToBottom<T extends HTMLElement>(content: unknown, resetKey?: unknown) {
  const node = useRef<T | null>(null);
  const pinned = useRef(true);
  const [away, setAway] = useState(false);

  const follow = useCallback(() => {
    if (node.current && pinned.current) node.current.scrollTop = node.current.scrollHeight;
  }, []);
  const pin = useCallback((next: boolean) => {
    pinned.current = next;
    setAway(!next);
  }, []);
  const jump = useCallback(() => {
    pin(true);
    follow();
  }, [follow, pin]);

  // The scroller comes and goes with its tab, so listeners belong to the element.
  const ref = useCallback((el: T | null) => {
    if (!el) return;
    node.current = el;
    jump();
    let last = el.scrollTop;
    const onScroll = () => {
      const top = el.scrollTop;
      if (el.scrollHeight - top - el.clientHeight <= NEAR_BOTTOM) pin(true);
      // Only moving up is the reader leaving; text that grew since the last frame is not.
      else if (top < last) pin(false);
      last = top;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    // A growing input box or a narrower panel must not push the end out of view.
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(follow);
    resize?.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      resize?.disconnect();
      node.current = null;
    };
  }, [follow, jump, pin]);

  useLayoutEffect(jump, [resetKey, jump]);
  useLayoutEffect(follow, [content, follow]);

  return { ref, away, jump, follow };
}
