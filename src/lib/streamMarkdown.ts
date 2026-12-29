/**
 * Pure utilities for AI streaming text (Tip 030):
 * 1. Stabilize partial/unclosed Markdown so half-written markers never flash raw syntax mid-stream.
 * 2. Compute backlog-paced character reveal positions on whole words / CJK characters.
 */

const CJK_CLOSING_PUNCT = /^[，。；：！？、）》」』】〉》.,;:!?)}\]]/;
const CJK_CHAR = /[\u3000-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

/**
 * Closes dangling Markdown fences, bold/italic/code spans, and suppresses incomplete trailing
 * table header rows while text is actively streaming.
 */
export function stabilizeStreamingMarkdown(raw: string): string {
  if (!raw) return "";

  const lines = raw.split("\n");
  let inFence: string | null = null;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!inFence) {
      const m = trimmed.match(/^(`{3,}|~{3,})/);
      if (m) inFence = m[1]!;
    } else if (trimmed.startsWith(inFence[0]!.repeat(inFence.length))) {
      inFence = null;
    }
  }

  // If inside an unclosed fenced code block, hold back a trailing partial line and close the fence.
  if (inFence) {
    return `${raw}\n${inFence}`;
  }

  // Suppress an incomplete table header at the very end (pipe row without separator row yet).
  let text = raw;
  const lastNl = text.lastIndexOf("\n");
  const tailLine = lastNl >= 0 ? text.slice(lastNl + 1) : text;
  const prevLine = lastNl > 0 ? text.slice(text.lastIndexOf("\n", lastNl - 1) + 1, lastNl) : "";
  const looksLikePipeRow = /^\s*\|.+\|\s*$/.test(tailLine);
  const prevLooksLikeTable = /^\s*\|.+\|\s*$/.test(prevLine);
  if (looksLikePipeRow && !prevLooksLikeTable) {
    text = lastNl >= 0 ? text.slice(0, lastNl) : "";
  }

  // Strip a single dangling markdown opener at the very tail (*, **, `, _) so raw markers don't flash.
  text = text.replace(/(\*{1,2}|`|_)$/, "");

  // Close unmatched inline code / bold / italic on the last paragraph only.
  const paraSplit = text.lastIndexOf("\n\n");
  const prefix = paraSplit >= 0 ? text.slice(0, paraSplit + 2) : "";
  let tail = paraSplit >= 0 ? text.slice(paraSplit + 2) : text;

  const backticks = (tail.match(/`/g) ?? []).length;
  if (backticks % 2 === 1) {
    tail += "`";
  } else {
    // Only count bold/italic outside inline code spans
    const outsideCode = tail.replace(/`[^`]*`/g, "");
    const boldCount = (outsideCode.match(/\*\*/g) ?? []).length;
    if (boldCount % 2 === 1) {
      tail += "**";
    } else {
      const singleStar = (outsideCode.replace(/\*\*/g, "").match(/(?<!\*)\*(?!\*)/g) ?? []).length;
      if (singleStar % 2 === 1) {
        tail += "*";
      }
    }
  }

  return prefix + tail;
}

/**
 * Snap a character index forward to the end of the current readable unit:
 * - CJK characters advance by character (keeping immediate closing punctuation attached).
 * - Latin/ASCII text advances to the next word boundary so partial words don't flicker.
 */
export function snapRevealToUnit(text: string, index: number): number {
  const len = text.length;
  if (index >= len) return len;
  if (index <= 0) return 0;

  let i = index;
  const ch = text[i - 1] ?? "";
  if (CJK_CHAR.test(ch)) {
    while (i < len && CJK_CLOSING_PUNCT.test(text[i]!)) i++;
    return i;
  }

  // If inside a Latin word, step forward to whitespace/punctuation (capped to 24 chars for long URLs/tokens).
  const cap = Math.min(len, i + 24);
  while (i < cap && /[A-Za-z0-9_-]/.test(text[i]!)) {
    i++;
  }
  while (i < len && CJK_CLOSING_PUNCT.test(text[i]!)) i++;
  return i;
}

export interface StreamPaceState {
  shown: number;
  rate: number;
}

export const STREAM_BASE_CPS = 110;
export const STREAM_TARGET_LAG_S = 0.4;
export const STREAM_FLUSH_S = 0.3;

/**
 * Advance a buffered stream by one frame following Tip 030's backlog-adaptive rate.
 */
export function stepStreamPace(
  state: StreamPaceState,
  targetText: string,
  dtSec: number,
  done: boolean,
  baseCps = STREAM_BASE_CPS
): StreamPaceState {
  const total = targetText.length;
  if (total <= state.shown) {
    return { shown: total, rate: baseCps };
  }

  const backlog = total - state.shown;
  const lag = done ? STREAM_FLUSH_S : STREAM_TARGET_LAG_S;
  const targetRate = Math.max(0.4 * baseCps, backlog / lag);
  const nextRate = state.rate + (targetRate - state.rate) * Math.min(1, dtSec * 5);
  const rawNext = Math.min(total, state.shown + Math.max(1, Math.round(nextRate * dtSec)));
  const snapped = snapRevealToUnit(targetText, rawNext);

  return {
    shown: snapped,
    rate: nextRate,
  };
}
