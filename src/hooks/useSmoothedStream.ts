import { useEffect, useRef, useState } from "react";
import { STREAM_BASE_CPS, stepStreamPace } from "../lib/streamMarkdown";

/**
 * Smoothly reveals streaming text at a steady backlog-adaptive pace (Tip 030),
 * avoiding jerky chunk bursts and flushing cleanly when the stream ends.
 */
export function useSmoothedStream(rawText: string, streaming: boolean): string {
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  const [shownLen, setShownLen] = useState<number>(() => (streaming && !reducedMotion ? 0 : rawText.length));
  const targetRef = useRef(rawText);
  const streamingRef = useRef(streaming);
  const paceRef = useRef({ shown: streaming && !reducedMotion ? 0 : rawText.length, rate: STREAM_BASE_CPS });

  targetRef.current = rawText;
  streamingRef.current = streaming;

  // Reset if a brand new stream starts (rawText shrinks/clears)
  useEffect(() => {
    if (rawText.length < paceRef.current.shown) {
      paceRef.current = { shown: rawText.length, rate: STREAM_BASE_CPS };
      setShownLen(rawText.length);
    }
  }, [rawText]);

  useEffect(() => {
    if (reducedMotion || (!streaming && paceRef.current.shown >= rawText.length)) {
      paceRef.current.shown = rawText.length;
      setShownLen(rawText.length);
      return;
    }

    let rafId = 0;
    let lastMs = 0;

    const tick = (nowMs: number) => {
      const dt = lastMs > 0 ? Math.min(0.05, (nowMs - lastMs) / 1000) : 1 / 60;
      lastMs = nowMs;
      const target = targetRef.current;
      const done = !streamingRef.current;

      if (paceRef.current.shown < target.length) {
        const next = stepStreamPace(paceRef.current, target, dt, done);
        paceRef.current = next;
        setShownLen(next.shown);
      }

      if (streamingRef.current || paceRef.current.shown < targetRef.current.length) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [streaming, rawText.length > shownLen, reducedMotion]);

  if (reducedMotion) return rawText;
  return rawText.slice(0, shownLen);
}

/**
 * Tracks elapsed whole seconds while an AI step is running (for tabular-nums status counters).
 */
export function useElapsedSeconds(active: boolean): number {
  const [seconds, setSeconds] = useState(0);
  const startRef = useRef<number | null>(null);

  useEffect(() => {
    if (!active) {
      startRef.current = null;
      return;
    }
    startRef.current = Date.now();
    setSeconds(0);
    const id = window.setInterval(() => {
      if (startRef.current !== null) {
        setSeconds(Math.floor((Date.now() - startRef.current) / 1000));
      }
    }, 500);
    return () => window.clearInterval(id);
  }, [active]);

  return seconds;
}
