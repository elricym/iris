import React, { useEffect, useRef } from "react";

export type AgentLoaderState = "thinking" | "working" | "waiting" | "done" | "error";

interface AgentLoaderProps {
  state: AgentLoaderState;
  /** CSS pixel size of the square canvas (recommended ~1.5x adjacent label font-size). */
  size?: number;
  /** Surface background CSS variable name used for opaque cap blending. */
  surfaceVar?: "--bg-elevated" | "--bg-canvas" | "--bg-sidebar" | "--console-bar";
  className?: string;
}

interface Point {
  x: number;
  y: number;
}

const SAMPLE_COUNT = 240;
const COORD_SIZE = 64;
const CENTER = 32;
const RADIUS = 26;

interface StateParams {
  speed: number;
  spin: number;
  trail: number;
  guide: number;
}

const STATE_PARAMS: Record<"thinking" | "working" | "waiting", StateParams> = {
  thinking: { speed: 60, spin: 0, trail: 0.28, guide: 1.0 },
  working: { speed: 96, spin: 0.9, trail: 0.22, guide: 1.0 },
  waiting: { speed: 26, spin: 0, trail: 0.42, guide: 0.6 },
};

/** Generate and arc-length resample a Rose curve r = 26 cos(k θ) to SAMPLE_COUNT uniform points. */
function buildRoseCurve(k: number): Point[] {
  const period = k % 2 === 0 ? Math.PI * 2 : Math.PI;
  const rawSteps = 720;
  const raw: Point[] = [];
  const cumLen: number[] = [0];

  for (let i = 0; i <= rawSteps; i++) {
    const theta = (i / rawSteps) * period;
    const r = RADIUS * Math.cos(k * theta);
    const pt = {
      x: CENTER + r * Math.cos(theta),
      y: CENTER + r * Math.sin(theta),
    };
    raw.push(pt);
    if (i > 0) {
      const prev = raw[i - 1]!;
      cumLen.push(cumLen[i - 1]! + Math.hypot(pt.x - prev.x, pt.y - prev.y));
    }
  }

  const totalLen = cumLen[cumLen.length - 1] || 1;
  const out: Point[] = [];
  let j = 0;
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    const target = (i / SAMPLE_COUNT) * totalLen;
    while (j < cumLen.length - 2 && cumLen[j + 1]! < target) j++;
    const segLen = (cumLen[j + 1]! - cumLen[j]!) || 1;
    const t = Math.max(0, Math.min(1, (target - cumLen[j]!) / segLen));
    const a = raw[j]!;
    const b = raw[j + 1]!;
    out.push({
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
    });
  }
  return out;
}

const ROSE_CURVES: Record<"thinking" | "working" | "waiting", Point[]> = {
  thinking: buildRoseCurve(3),
  working: buildRoseCurve(5),
  waiting: buildRoseCurve(2),
};

function curveLength(pts: Point[]): number {
  let len = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    len += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return len || 1;
}

const CURVE_LENGTHS = {
  thinking: curveLength(ROSE_CURVES.thinking),
  working: curveLength(ROSE_CURVES.working),
  waiting: curveLength(ROSE_CURVES.waiting),
};

type RGB = [number, number, number];

function parseColor(raw: string, fallback: RGB): RGB {
  const s = raw.trim();
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1]!;
    if (h.length === 3) {
      return [parseInt(h[0]! + h[0]!, 16), parseInt(h[1]! + h[1]!, 16), parseInt(h[2]! + h[2]!, 16)];
    }
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = s.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return fallback;
}

function mixOpaque(bg: RGB, ink: RGB, t: number): string {
  const k = Math.max(0, Math.min(1, t));
  const r = Math.round(bg[0] + (ink[0] - bg[0]) * k);
  const g = Math.round(bg[1] + (ink[1] - bg[1]) * k);
  const b = Math.round(bg[2] + (ink[2] - bg[2]) * k);
  return `rgb(${r}, ${g}, ${b})`;
}

function easeOutCubic(t: number): number {
  const inv = 1 - Math.max(0, Math.min(1, t));
  return 1 - inv * inv * inv;
}

// Single page-level animation-frame driver shared across all mounted AgentLoaders.
type TickFn = (nowMs: number, dtSec: number) => void;
const subscribers = new Set<TickFn>();
let rafId: number | null = null;
let lastFrameMs = 0;

function stepAll(nowMs: number) {
  const dt = lastFrameMs > 0 ? Math.min(0.05, (nowMs - lastFrameMs) / 1000) : 1 / 60;
  lastFrameMs = nowMs;
  for (const fn of subscribers) {
    fn(nowMs, dt);
  }
  if (subscribers.size > 0) {
    rafId = requestAnimationFrame(stepAll);
  } else {
    rafId = null;
    lastFrameMs = 0;
  }
}

function subscribeTick(fn: TickFn): () => void {
  subscribers.add(fn);
  if (rafId === null) {
    lastFrameMs = 0;
    rafId = requestAnimationFrame(stepAll);
  }
  return () => {
    subscribers.delete(fn);
    if (subscribers.size === 0 && rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
      lastFrameMs = 0;
    }
  };
}

function isTerminal(s: AgentLoaderState): s is "done" | "error" {
  return s === "done" || s === "error";
}

/**
 * Shared geometric AI Agent loader (Tip 031 — Rose family).
 * Smoothly morphs between Thinking, Working, Waiting, Done (written tick), and Error (shaking cross).
 */
export const AgentLoader = React.memo(function AgentLoader({
  state,
  size = 18,
  surfaceVar = "--bg-elevated",
  className,
}: AgentLoaderProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<AgentLoaderState>(state);

  const animRef = useRef({
    activeCurve: (isTerminal(state) ? "thinking" : state) as "thinking" | "working" | "waiting",
    fromPoints: ROSE_CURVES[isTerminal(state) ? "thinking" : state],
    toPoints: ROSE_CURVES[isTerminal(state) ? "thinking" : state],
    morphElapsed: 1,
    headPos: 0,
    rotation: 0,
    speed: STATE_PARAMS[isTerminal(state) ? "thinking" : state].speed,
    spin: STATE_PARAMS[isTerminal(state) ? "thinking" : state].spin,
    trail: STATE_PARAMS[isTerminal(state) ? "thinking" : state].trail,
    guide: STATE_PARAMS[isTerminal(state) ? "thinking" : state].guide,
    terminalElapsed: isTerminal(state) ? 1.2 : 0,
    leavingTerminalElapsed: 1,
    settled: isTerminal(state),
  });

  useEffect(() => {
    const prev = stateRef.current;
    if (prev === state) return;
    stateRef.current = state;
    const anim = animRef.current;
    anim.settled = false;

    if (!isTerminal(state)) {
      const t = easeOutCubic(Math.min(1, anim.morphElapsed / 0.52));
      const blended: Point[] = [];
      for (let i = 0; i < SAMPLE_COUNT; i++) {
        const a = anim.fromPoints[i]!;
        const b = anim.toPoints[i]!;
        blended.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
      anim.fromPoints = blended;
      anim.toPoints = ROSE_CURVES[state];
      anim.activeCurve = state;
      anim.morphElapsed = 0;
      if (isTerminal(prev)) {
        anim.leavingTerminalElapsed = 0;
      }
    } else {
      anim.terminalElapsed = 0;
    }
  }, [state]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const resolveColors = () => {
      const styles = getComputedStyle(canvas);
      const rootStyles = getComputedStyle(document.documentElement);
      const dark = document.documentElement.dataset.theme === "dark" ||
        (document.documentElement.dataset.theme !== "light" &&
          window.matchMedia?.("(prefers-color-scheme: dark)").matches);
      const fallbackBg: RGB = dark ? [35, 31, 46] : [255, 255, 255];
      const fallbackInk: RGB = dark ? [238, 235, 245] : [30, 26, 40];
      const bg = parseColor(
        rootStyles.getPropertyValue(surfaceVar) || styles.backgroundColor,
        fallbackBg
      );
      const inkRaw =
        stateRef.current === "error"
          ? rootStyles.getPropertyValue("--danger")
          : rootStyles.getPropertyValue("--text-primary");
      const ink = parseColor(inkRaw, fallbackInk);
      return { bg, ink };
    };

    const drawStrokeProgress = (
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      progress: number
    ) => {
      const p = Math.max(0, Math.min(1, progress));
      if (p <= 0) return;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1 + (x2 - x1) * p, y1 + (y2 - y1) * p);
      ctx.stroke();
    };

    const draw = (_nowMs: number, dtSec: number) => {
      const dpr = Math.max(2, window.devicePixelRatio || 1);
      const pixelSize = Math.round(size * dpr);
      if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
        canvas.width = pixelSize;
        canvas.height = pixelSize;
      }

      const anim = animRef.current;
      const curState = stateRef.current;
      const { bg, ink } = resolveColors();

      ctx.setTransform(pixelSize / COORD_SIZE, 0, 0, pixelSize / COORD_SIZE, 0, 0);
      ctx.clearRect(0, 0, COORD_SIZE, COORD_SIZE);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      if (reducedMotion) {
        if (curState === "done") {
          ctx.strokeStyle = mixOpaque(bg, ink, 1);
          ctx.lineWidth = 4.8;
          ctx.beginPath();
          ctx.moveTo(17, 33);
          ctx.lineTo(27, 43);
          ctx.lineTo(47, 22);
          ctx.stroke();
        } else if (curState === "error") {
          ctx.strokeStyle = mixOpaque(bg, ink, 1);
          ctx.lineWidth = 4.8;
          ctx.beginPath();
          ctx.moveTo(21, 21);
          ctx.lineTo(43, 43);
          ctx.moveTo(43, 21);
          ctx.lineTo(21, 43);
          ctx.stroke();
        } else {
          const pts = ROSE_CURVES[curState];
          ctx.strokeStyle = mixOpaque(bg, ink, 0.28);
          ctx.lineWidth = 2.8;
          ctx.beginPath();
          pts.forEach((pt, i) => (i === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
          ctx.closePath();
          ctx.stroke();
          const head = pts[0]!;
          ctx.fillStyle = mixOpaque(bg, ink, 1);
          ctx.beginPath();
          ctx.arc(head.x, head.y, 2.6, 0, Math.PI * 2);
          ctx.fill();
        }
        return;
      }

      // Advance active curve interpolation & kinematics
      const targetParams = STATE_PARAMS[anim.activeCurve];
      const followRate = curState === "error" ? 16 : curState === "done" ? 4 : 7;
      const lerpFactor = Math.min(1, dtSec * followRate);
      const targetSpeed = isTerminal(curState) ? 0 : targetParams.speed;
      const targetSpin = isTerminal(curState) ? 0 : targetParams.spin;

      anim.speed += (targetSpeed - anim.speed) * lerpFactor;
      anim.spin += (targetSpin - anim.spin) * lerpFactor;
      anim.trail += (targetParams.trail - anim.trail) * lerpFactor;
      anim.guide += (targetParams.guide - anim.guide) * lerpFactor;
      anim.morphElapsed = Math.min(0.52, anim.morphElapsed + dtSec);
      anim.leavingTerminalElapsed = Math.min(0.4, anim.leavingTerminalElapsed + dtSec);

      const len = CURVE_LENGTHS[anim.activeCurve];
      anim.headPos = (anim.headPos + (anim.speed * dtSec) / len) % 1;
      anim.rotation += anim.spin * dtSec;

      if (isTerminal(curState)) {
        anim.terminalElapsed += dtSec;
      }

      // Compute loader visibility (fades out over 240ms when entering done/error, fades in over 240ms when leaving)
      let loaderAlpha = 1;
      if (isTerminal(curState)) {
        loaderAlpha = Math.max(0, 1 - anim.terminalElapsed / 0.24);
      } else if (anim.leavingTerminalElapsed < 0.4) {
        loaderAlpha = Math.max(0, Math.min(1, (anim.leavingTerminalElapsed - 0.16) / 0.24));
      }

      if (loaderAlpha > 0.01) {
        const morphT = easeOutCubic(anim.morphElapsed / 0.52);
        const pts: Point[] = new Array(SAMPLE_COUNT);
        for (let i = 0; i < SAMPLE_COUNT; i++) {
          const a = anim.fromPoints[i]!;
          const b = anim.toPoints[i]!;
          pts[i] = {
            x: a.x + (b.x - a.x) * morphT,
            y: a.y + (b.y - a.y) * morphT,
          };
        }

        ctx.save();
        ctx.translate(CENTER, CENTER);
        ctx.rotate(anim.rotation);
        ctx.translate(-CENTER, -CENTER);

        // Faint full guide curve
        const guideTone = 0.16 * anim.guide * loaderAlpha;
        ctx.strokeStyle = mixOpaque(bg, ink, guideTone);
        ctx.lineWidth = 2.8;
        ctx.beginPath();
        for (let i = 0; i < SAMPLE_COUNT; i++) {
          const pt = pts[i]!;
          if (i === 0) ctx.moveTo(pt.x, pt.y);
          else ctx.lineTo(pt.x, pt.y);
        }
        ctx.closePath();
        ctx.stroke();

        // Trail growing smoothly from guide into 5.2-unit head using opaque mixes
        const trailSteps = Math.max(10, Math.round(SAMPLE_COUNT * anim.trail));
        const headIdx = Math.floor(anim.headPos * SAMPLE_COUNT);
        for (let step = 0; step < trailSteps; step++) {
          const s = (step + 1) / trailSteps;
          const idxA = (headIdx - trailSteps + step + SAMPLE_COUNT * 2) % SAMPLE_COUNT;
          const idxB = (idxA + 1) % SAMPLE_COUNT;
          const pA = pts[idxA]!;
          const pB = pts[idxB]!;
          const tone = (0.16 * anim.guide + (1 - 0.16 * anim.guide) * Math.pow(s, 1.6)) * loaderAlpha;
          ctx.strokeStyle = mixOpaque(bg, ink, tone);
          ctx.lineWidth = 2.8 + 2.4 * Math.pow(s, 1.1);
          ctx.beginPath();
          ctx.moveTo(pA.x, pA.y);
          ctx.lineTo(pB.x, pB.y);
          ctx.stroke();
        }
        ctx.restore();
      }

      // Terminal Done tick or Error shaking cross (begins at 140ms, draws over 420ms)
      if (isTerminal(curState) && anim.terminalElapsed >= 0.14) {
        const writeT = Math.min(1, (anim.terminalElapsed - 0.14) / 0.42);
        let shakeX = 0;
        if (curState === "error" && anim.terminalElapsed >= 0.56) {
          const st = anim.terminalElapsed - 0.56;
          if (st < 0.7) {
            shakeX = 1.6 * Math.sin(2 * Math.PI * 7 * st) * Math.exp(-7 * st);
          }
        }

        ctx.save();
        ctx.translate(shakeX, 0);
        ctx.strokeStyle = mixOpaque(bg, ink, 1);
        ctx.lineWidth = 4.8;

        if (curState === "done") {
          const leg1 = Math.min(1, writeT / 0.4);
          const leg2 = Math.max(0, Math.min(1, (writeT - 0.4) / 0.6));
          drawStrokeProgress(17, 33, 27, 43, leg1);
          drawStrokeProgress(27, 43, 47, 22, leg2);
        } else {
          const leg1 = Math.min(1, writeT / 0.5);
          const leg2 = Math.max(0, Math.min(1, (writeT - 0.5) / 0.5));
          drawStrokeProgress(21, 21, 43, 43, leg1);
          drawStrokeProgress(43, 21, 21, 43, leg2);
        }
        ctx.restore();
      }
    };

    // Paint once immediately, then subscribe only while animated
    draw(performance.now(), 0);
    if (reducedMotion) return;
    return subscribeTick(draw);
  }, [size, surfaceVar, state]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`agent-loader${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
    />
  );
});
