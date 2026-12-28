import type { PaneSide } from "./splitView";

type Stage = "tree.list" | "file.stat" | "file.read" | "switch.flush" | "switch.commit"
  | "switch.frame" | "markdown.segments" | "editor.decorations" | "editor.input.frame";

interface Sample {
  scenario: Stage;
  start: number;
  ms: number;
}

export class IrisTimings {
  private samples: Sample[] = [];
  private resetAt = -1;
  // Match requests in split view. These temporary keys never enter samples or exports.
  private pending = new Map<PaneSide, { root: string; path: string; start: number }>();

  clear() {
    this.resetAt = performance.now();
    this.samples.length = 0;
    this.pending.clear();
  }

  jsonl() {
    return this.samples.map(({ scenario, start, ms }) => JSON.stringify({
      app: "iris", fixture: "internal", scenario: "internal." + scenario, start, ms,
    }) + "\n").join("");
  }

  end(stage: Stage, start: number | undefined) {
    if (start === undefined || start <= this.resetAt) return;
    const ms = performance.now() - start;
    if (this.samples.length >= 10000) this.samples.splice(0, 1000);
    this.samples.push({ scenario: stage, start, ms });
  }

  beginSwitch(side: PaneSide, root: string, path: string, start: number) {
    this.end("switch.flush", start);
    this.pending.set(side, { root, path, start });
  }

  takeSwitch(side: PaneSide, root: string, path: string) {
    const request = this.pending.get(side);
    this.pending.delete(side);
    if (request?.root === root && request.path === path) return request.start;
  }

  // Two animation callbacks give WebKit an opportunity to paint. Neither confirms
  // presentation on screen, image decoding, or completion of async highlighting.
  frame(stage: "switch.frame" | "editor.input.frame", start: number) {
    let id = requestAnimationFrame(() => {
      id = requestAnimationFrame(() => this.end(stage, start));
    });
    return () => cancelAnimationFrame(id);
  }
}

// Build with VITE_IRIS_BENCH=1. In that build only, window.irisBench.clear()
// resets the session; window.irisBench.jsonl() or Ctrl+Alt+Shift+B exports it.
export const timings = import.meta.env?.VITE_IRIS_BENCH === "1" ? new IrisTimings() : undefined;
