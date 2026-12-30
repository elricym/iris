import React, { useLayoutEffect, useRef } from "react";

export const FADE_MS = 220;

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

const isRunning = (animation?: Animation) => animation?.playState === "running";

function stop(animation?: Animation) {
  if (!isRunning(animation)) return;
  animation!.finished.catch(() => {}); // cancelling rejects it
  animation!.cancel();
}

/**
 * A short label that changes on its own, such as a count in the status bar.
 * The old text fades into the new one and the box eases to its new width, so
 * nothing blinks and neighbours slide. Characters both texts share stay solid:
 * the layers are aligned right and add up (`plus-lighter` in style.css). An
 * empty text takes no room, so appearing and leaving are the same change.
 */
export function FadeText({ text, className, tip }: { text: string; className?: string; tip?: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const liveRef = useRef<HTMLSpanElement>(null);
  const last = useRef({ text, width: 0 });
  const running = useRef<{ fade?: Animation; width?: Animation }>({});

  useLayoutEffect(() => {
    const box = boxRef.current!;
    const live = liveRef.current!;
    const before = last.current;
    const { fade, width } = running.current;
    // A change in the middle of another carries on from what is on screen.
    const from = isRunning(width) ? box.getBoundingClientRect().width : before.width;
    stop(width);
    const to = box.getBoundingClientRect().width;
    last.current = { text, width: to };
    if (before.text === text || !box.animate) return; // the first render is not a change

    const opacity = isRunning(fade) ? Number(getComputedStyle(live).opacity) : 1;
    stop(fade);
    if (before.text) {
      const ghost = document.createElement("span");
      ghost.className = "fade-text-layer is-leaving";
      ghost.setAttribute("aria-hidden", "true");
      ghost.textContent = before.text;
      box.append(ghost);
      const leave = ghost.animate([{ opacity }, { opacity: 0 }], { duration: FADE_MS, fill: "forwards" });
      leave.onfinish = leave.oncancel = () => ghost.remove();
    }
    running.current = {
      fade: live.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS }),
      width: from === to || reducedMotion() ? undefined : box.animate(
        [{ width: `${from}px` }, { width: `${to}px` }],
        { duration: FADE_MS, easing: "cubic-bezier(0.4, 0, 0.2, 1)" }
      ),
    };
  }, [text]);

  return (
    <span ref={boxRef} className={`fade-text${className ? ` ${className}` : ""}`} data-tip={text ? tip : undefined}>
      <span ref={liveRef} className="fade-text-layer">{text}</span>
    </span>
  );
}
