import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { Lexer } from "marked";
import { getCachedMarkdown } from "../src/lib/markdownCache";
import { MarkdownArticle, MarkdownReader, markdownSegments, renderMarkdownSegments, type DocumentScrollHandle } from "../src/components/MarkdownReader";
import { collectDomMatchRanges, createDomFindController } from "../src/lib/inFileFind";
import { afterReaderLayout } from "../src/lib/readerProgress";
import type { Notes } from "../src/hooks/useAnnotations";

const win = new Window({ url: "http://localhost/" });
const saved = new Map<string, PropertyDescriptor | undefined>();
const idle = new Map<number, IdleRequestCallback>();
let id = 0;
let root: Root;
let host: HTMLDivElement;
const noop = () => {};
const props = { onWikiLink: noop, onOpenExternalURL: noop, onAnchor: noop, onImage: noop };
const body = Array.from({ length: 370 }, (_, i) => `## Section ${i}\n\n${"A mixed **paragraph** with links. ".repeat(6)}\n\n`).join("");
const content = "# Start\n\n" + body + "## Last heading\n\nunique needle\n";

beforeAll(() => {
  for (const key of [
    "window", "document", "localStorage", "Node", "Text", "Element", "HTMLElement", "DOMParser", "NodeFilter",
    "DocumentFragment", "HTMLTemplateElement", "Event", "MutationObserver", "Range", "CSS", "IS_REACT_ACT_ENVIRONMENT",
  ]) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value = key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? win : (win as any)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  Object.assign(win, {
    requestIdleCallback(callback: IdleRequestCallback) { idle.set(++id, callback); return id; },
    cancelIdleCallback(key: number) { idle.delete(key); },
  });
});
afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  void win.happyDOM.close();
});
beforeEach(async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = (await import("react-dom/client")).createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  expect(idle.size).toBe(0);
});

async function advance(budget = 10) {
  const [key, callback] = [...idle][0]!;
  idle.delete(key);
  await act(async () => callback({ didTimeout: false, timeRemaining: () => budget }));
}
async function finish() {
  for (let i = 0; idle.size && i < 200; i++) await advance();
  expect(idle.size).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 5)); // happy-dom delivers mutations asynchronously
}

test("resumed lexing matches the full API across CRLF, tables, nested task lists, fences and media", () => {
  const block = [
    "## Heading", "", "See [[other|Alias]] and `[[literal]]`", "",
    "- [x] done", "- [ ] parent", "  - child", "", "    ~~~js", "    alert(1)", "    ~~~", "",
    "> quoted", ">", "> ```", "> fenced", "> ```", "", "![clip](clip.mp4)", "",
    "| A | B |", "|---|---|", "| x | y |", "", "<img onerror='alert(1)' src='pic.png'>", "",
    "<script>bad()</script>", "", "paragraph", "    continued", "", "",
  ].join("\r\n");
  const text = "---\r\ntitle: test\r\n---\r\n" + block.repeat(120);
  const progressive = Array.from(markdownSegments(text, "doc-4-", "docs/file.md", true));
  expect(progressive).toEqual(renderMarkdownSegments(text, "doc-4-", "docs/file.md"));
  const html = progressive.map((s) => s.kind === "html" ? s.html : "").join("");
  expect(html).toContain('id="doc-4-h-119"');
  expect(progressive.some((s) => s.kind === "list")).toBe(true);
  expect(progressive.some((s) => s.kind === "media")).toBe(true);
});

test("first batch resolves later references, yields on an exhausted budget and preserves the selection", async () => {
  const text = "Lead.\n\n# [Start][ref]\n\n" + content + "\n[ref]: https://example.org/doc\n";
  await act(async () => root.render(<MarkdownArticle {...props} content={text} idPrefix="doc-1-" />));
  const first = host.querySelector("#doc-1-h-0 a")!;
  expect(first.getAttribute("href")).toBe("https://example.org/doc");
  const selection = window.getSelection()!;
  selection.selectAllChildren(first);
  const count = host.querySelectorAll(".md-html-chunk").length;
  expect(count).toBeGreaterThanOrEqual(8);
  const matches = () => collectDomMatchRanges(host, "unique needle", { caseSensitive: false }).ranges.length;
  expect(matches()).toBe(0);
  await advance(0);
  expect(host.querySelectorAll(".md-html-chunk").length).toBe(count + 1);
  await finish();
  expect(host.querySelector("#doc-1-h-0 a")).toBe(first);
  expect(selection.toString()).toBe("Start");
  expect(host.querySelectorAll("h1,h2").length).toBe(373);
  expect(matches()).toBe(1);
  expect(host.querySelector(".md-reader-continuation")).toBeNull();
});

test("a query opened before the first hit scrolls to it once as batches arrive", async () => {
  await act(async () => root.render(<MarkdownArticle {...props} content={content} />));
  const find = createDomFindController("progress", () => host, () => host);
  const search = (refresh: boolean) => find.search("unique needle", { caseSensitive: false }, refresh);
  expect(search(false).total).toBe(0);
  await finish();
  const rect = spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      return new win.DOMRect(0, this === host ? 0 : 950, 640, this === host ? 500 : 20) as DOMRect;
    });
  const scroll = spyOn(host, "scrollTo").mockImplementation(noop);
  try {
    expect(search(true).total).toBe(1);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(search(true).total).toBe(1);
    expect(scroll).toHaveBeenCalledTimes(1);
  } finally {
    scroll.mockRestore();
    rect.mockRestore();
    find.clear();
  }
});

test("switch and unmount cancel stale callbacks, including a callback already dequeued", async () => {
  await act(async () => root.render(<MarkdownArticle {...props} content={content} />));
  const old = [...idle.values()][0]!;
  await act(async () => root.render(<MarkdownArticle {...props} content="# New" />));
  expect(idle.size).toBe(0);
  await act(async () => old({ didTimeout: true, timeRemaining: () => 0 }));
  expect(host.querySelector("article")?.textContent?.trim()).toBe("New");
  await act(async () => root.render(<MarkdownArticle {...props} content={content} />));
  expect(idle.size).toBe(1);
});

test("only completed local documents enter the cache and a hit mounts progressively without lexing", async () => {
  const localMedia = { rootDir: "/fixtures", filePath: "docs/large.md" };
  const text = content.repeat(4);
  const read = () => getCachedMarkdown(text, "doc-2-", localMedia.filePath, localMedia.rootDir);
  const article = <MarkdownArticle {...props} localMedia={localMedia} content={text} idPrefix="doc-2-" />;
  await act(async () => root.render(article));
  await advance();
  expect(read()).toBeUndefined();
  await act(async () => root.render(null));
  expect(read()).toBeUndefined();

  await act(async () => root.render(article));
  await finish();
  const parsed = read();
  const full = host.innerHTML;
  expect(parsed).toEqual(renderMarkdownSegments(text, "doc-2-", localMedia.filePath));
  await act(async () => root.render(null));
  const lexer = spyOn(Lexer.prototype, "blockTokens");
  try {
    await act(async () => root.render(article));
    expect(host.querySelector("article")?.getAttribute("aria-busy")).toBe("true");
    expect(host.innerHTML.length).toBeLessThan(full.length);
    await finish();
    expect(host.innerHTML === full).toBe(true);
    expect(lexer).not.toHaveBeenCalled();
    expect(read()).toBe(parsed);
  } finally {
    lexer.mockRestore();
  }
});

test("large jobs yield between slices and can be cancelled before a grouped commit", async () => {
  const localMedia = { rootDir: "/fixtures", filePath: "docs/huge.md" };
  const text = content.repeat(8);
  await act(async () => root.render(<MarkdownArticle {...props} localMedia={localMedia} content={text} />));
  const initial = host.innerHTML;
  await advance();
  expect(host.innerHTML === initial).toBe(true);
  expect(idle.size).toBe(1);
  await act(async () => root.render(<MarkdownArticle {...props} content="other" />));
  expect(idle.size).toBe(0);
  expect(getCachedMarkdown(text, "", localMedia.filePath, localMedia.rootDir)).toBeUndefined();
});

test("late notes and heading jumps work after the last commit, superseding a ratio restore", async () => {
  const from = content.indexOf("unique needle");
  const notes = { doc: content, notes: [{ id: "late", from, to: from + 6, color: "yellow", comment: "" }] } as Notes;
  const ref = React.createRef<DocumentScrollHandle>();
  await act(async () => root.render(<MarkdownReader {...props} content={content} ref={ref} annotationProps={{ notes }} />));
  const scroller = host.querySelector<HTMLElement>(".document-scroll")!;
  Object.defineProperties(scroller, { scrollHeight: { value: 1200 }, clientHeight: { value: 200 } });
  ref.current!.setScrollRatio(0.6);
  expect(scroller.scrollTop).toBe(0);
  ref.current!.scrollToHeading({ id: "h-371", level: 2, text: "Last heading", lineNumber: 1483 });
  await finish();
  expect(scroller.scrollTop).toBe(0);
  expect(host.querySelector(".heading-flash")?.textContent).toBe("Last heading");
  expect(host.querySelector(".iris-note")?.textContent).toBe("unique");
});

test("ratio restoration waits for the final height and yields to user input", async () => {
  const ref = React.createRef<DocumentScrollHandle>();
  for (const cancel of [true, false]) {
    await act(async () => root.render(<MarkdownReader {...props} key={String(cancel)} content={content} ref={ref} />));
    const scroller = host.querySelector<HTMLElement>(".document-scroll")!;
    ref.current!.setScrollRatio(0.6);
    if (cancel) scroller.dispatchEvent(new Event("wheel"));
    Object.defineProperties(scroller, { scrollHeight: { value: 1200 }, clientHeight: { value: 200 } });
    await finish();
    expect(scroller.scrollTop).toBe(cancel ? 0 : 600);
  }
});

test("continuous jumps wait for earlier sections but skip later ones", async () => {
  host.innerHTML = [0, 1, 2].map(i => `<section class="cr-doc" data-doc-index="${i}"><article class="markdown-prose" aria-busy="true"></article></section>`).join("");
  const articles = host.querySelectorAll("article");
  let jumps = 0;
  afterReaderLayout(host, () => jumps++, 1);
  articles[1]!.removeAttribute("aria-busy");
  await finish();
  expect(jumps).toBe(0);
  articles[0]!.removeAttribute("aria-busy");
  await finish();
  expect(jumps).toBe(1);
});
