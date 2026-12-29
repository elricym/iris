import React from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { EditorState } from "@codemirror/state";
import { MarkdownArticle, renderMarkdownSegments } from "../../src/components/MarkdownReader";
import { buildLivePreviewDecorations } from "../../src/components/MarkdownEditor";

const noop = () => {};
const host = document.getElementById("root")!;
const root = createRoot(host);
const send = (value: unknown) => (window as any).webkit.messageHandlers.result.postMessage(value);

async function run(data: Record<string, string>, count: number) {
  for (const [fixture, content] of Object.entries(data).sort(([a], [b]) => a.localeCompare(b))) {
    const state = EditorState.create({ doc: content });
    const { doc } = state;
    const last = Math.max(1, doc.lines - 39);
    for (let i = -1; i < count; i++) {
      function measure(scenario: string, work: () => void, batch = 1) {
        const start = performance.now();
        for (let n = 0; n < batch; n++) work();
        const ms = (performance.now() - start) / batch;
        if (i >= 0) send({ app: "iris", scenario, fixture, ms });
      }
      for (const [label, line] of [["top", 1], ["middle", Math.ceil(last / 2)], ["bottom", last]] as const) {
        const from = doc.line(line).from, to = doc.line(Math.min(line + 39, doc.lines)).to;
        const view = { state, visibleRanges: [{ from, to }] };
        measure("cm.decorations." + label, () => {
          buildLivePreviewDecorations(view, "system-ui");
        }, line < 1000 ? 200 : 10);
      }
      measure("wk.segments", () => {
        if (!renderMarkdownSegments(content, "", fixture).length) throw Error("No segments");
      });
      // Give every cold mount a distinct cache key, including after warm-up.
      const rootDir = `/fixtures/${i}`;
      const mountStart = performance.now();
      flushSync(() => root.render(<MarkdownArticle content={content}
        localMedia={{ rootDir, filePath: fixture }}
        onAnchor={noop} onWikiLink={noop} onOpenExternalURL={noop} onImage={noop} />));
      const height = host.querySelector("article")?.offsetHeight;
      if (!height) throw Error("Empty layout");
      if (i >= 0) send({ app: "iris", scenario: "wk.mountLayout", fixture, ms: performance.now() - mountStart, height });
      const pending = host.querySelector("#root > article > .md-reader-continuation");
      if (pending) {
        await new Promise<void>((resolve) => {
          const observer = new MutationObserver(() => {
            if (pending.isConnected) return;
            observer.disconnect();
            resolve();
          });
          observer.observe(pending.parentElement!, { childList: true });
        });
        if (!host.querySelector("article")?.offsetHeight) throw Error("Empty final layout");
      }
      if (i >= 0) send({ app: "iris", scenario: "wk.completeLayout", fixture, ms: performance.now() - mountStart });
      flushSync(() => root.render(null));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  send("done");
}
Object.assign(window, { run });
