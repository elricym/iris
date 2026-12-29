import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import { MarkdownCodeBlock } from "../src/components/CodeBlock";
import { MarkdownArticle } from "../src/components/MarkdownReader";
import * as shiki from "../src/lib/highlighter";
import { collectDomMatchRanges, createDomFindController } from "../src/lib/inFileFind";
import { indexReader, readerLineTarget } from "../src/lib/readerNotes";

const observers: Observer[] = [];
class Observer {
  targets = new Set<Element>();
  disconnected = false;
  constructor(
    readonly notify: (entries: Partial<IntersectionObserverEntry>[]) => void,
    readonly options: IntersectionObserverInit,
  ) { observers.push(this); }
  observe(el: Element) { this.targets.add(el); }
  unobserve(el: Element) { this.targets.delete(el); }
  disconnect() { this.disconnected = true; }
  async show(...visible: Element[]) {
    await act(async () => this.notify([...this.targets].map(target => ({
      target, isIntersecting: visible.includes(target),
    }))));
  }
}

const win = new Window({ url: "http://localhost/" });
let clipboard = "";
const globals = {
  window: win, document: win.document, Node: win.Node, NodeFilter: win.NodeFilter,
  HTMLElement: win.HTMLElement, Element: win.Element, Range: win.Range,
  navigator: { userAgent: win.navigator.userAgent, clipboard: { writeText: async (value: string) => { clipboard = value; } } },
  requestAnimationFrame: (fn: FrameRequestCallback) => fn(0),
  IntersectionObserver: Observer, IS_REACT_ACT_ENVIRONMENT: true,
};
const saved = Object.getOwnPropertyDescriptors(globalThis);
let host: HTMLElement;
let root: Root;
const render = (node: React.ReactNode) => act(async () => root.render(node));

beforeAll(async () => {
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  await shiki.loadHighlighter("ts");
});
beforeEach(async () => {
  const { createRoot } = await import("react-dom/client");
  observers.length = 0;
  clipboard = "";
  host = document.createElement("div");
  host.className = "document-scroll";
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.set(globalThis, "IntersectionObserver", Observer);
});
afterAll(() => {
  for (const key of Object.keys(globals)) {
    if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
    else Reflect.deleteProperty(globalThis, key);
  }
  void win.happyDOM.close();
});

const noop = () => {};
test("mixed article shares an observer and retains find, line links and prose notes while scrolling", async () => {
  const content = Array.from({ length: 32 }, (_, i) =>
    "Section " + i + "\n\n```ts {2}\nconst v" + i + " = 42;\nuse(v" + i + ");\n```\n\n"
  ).join("");
  await render(<MarkdownArticle content={content} onAnchor={noop} onWikiLink={noop}
    onOpenExternalURL={noop} onImage={noop} />);
  expect(observers).toHaveLength(1);
  const observer = observers[0]!;
  expect(observer.options.root).toBe(host);
  expect(parseInt(observer.options.rootMargin!)).toBeGreaterThan(0);
  expect(observer.targets.size).toBe(32);
  const blocks = [...host.querySelectorAll("pre")];
  const matches = () => collectDomMatchRanges(host, "const v", { caseSensitive: true }).ranges.length;
  expect(matches()).toBe(32);
  expect(host.querySelector(".cb-line-content")).toBeNull();
  expect(readerLineTarget(host, content, 5)?.textContent).toBe("use(v0);");
  const from = content.indexOf("Section 7");
  const notes = indexReader(host, content, [{
    id: "test", from, to: from + 9, comment: "", color: "yellow",
    quote: "Section 7", prefix: "", suffix: "", createdAt: "",
  }]);
  const mark = host.querySelector(".iris-note")!;
  expect(mark.textContent).toBe("Section 7");
  for (const i of [0, 16, 31, 0]) {
    await observer.show(blocks[i]!);
    expect(host.querySelectorAll(".cb-line-content")).toHaveLength(2);
    expect(host.querySelector(".cb-token")?.closest("pre")).toBe(blocks[i]!);
    expect(blocks[i]!.querySelector('[data-variant="highlighted"]')?.textContent).toBe("use(v" + i + ");");
    const style = blocks[i]!.querySelector(".cb-token")!.getAttribute("style");
    expect(style).toContain("--shiki-dark");
    expect(style).toContain("--shiki-light");
    expect(matches()).toBe(32);
    expect(notes.sourceOffset(mark.firstChild!, 0)).toBe(from);
  }
  await observer.show();
  expect(host.querySelector(".cb-token")).toBeNull();
  notes.clear();
  await render(null);
  expect(observer.targets.size).toBe(0);
  expect(observer.disconnected).toBe(true);
});

test("a folded fence only highlights its head and keeps the tail, copy and scroll state", async () => {
  const code = Array.from({ length: 80 }, (_, i) => i === 27 ? "" : "let line" + i + " = 1;").join("\n");
  await render(<MarkdownCodeBlock code={code + "\n"} info="ts startLine=8" />);
  const pre = host.querySelector("pre")!;
  const toggle = host.querySelector<HTMLButtonElement>(".cb-expand-btn")!;
  const click = async (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  const observer = observers[0]!;
  await click(".cb-copy-btn");
  expect(clipboard).toBe(code);
  await observer.show(pre);
  expect(pre.classList.contains("cb-collapsed")).toBe(true);
  expect(pre.querySelectorAll(".cb-line-content")).toHaveLength(28);
  expect(pre.querySelectorAll(".cb-line")).toHaveLength(80);
  expect(collectDomMatchRanges(pre, "line79", { caseSensitive: true }).ranges).toHaveLength(1);
  await click(".cb-expand-btn");
  expect(pre.querySelector(".cb-line:last-child .cb-token")).toBeTruthy();
  await click('[data-slot="code-block-action"]:nth-child(2)');
  await click('[data-slot="code-block-action"]:first-child');
  pre.scrollTop = 120;
  await observer.show();
  expect(pre.querySelector(".cb-token")).toBeNull();
  await observer.show(pre);
  expect(host.querySelector("pre")).toBe(pre);
  expect(pre.scrollTop).toBe(120);
  expect(pre.hasAttribute("data-wrap")).toBe(true);
  expect(pre.hasAttribute("data-numbered")).toBe(false);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  await click(".cb-expand-btn");
  expect(pre.querySelectorAll(".cb-line-content")).toHaveLength(28);
});

test("a late grammar cannot tokenize a departed block or overwrite a replacement diff", async () => {
  const pending = Promise.withResolvers<shiki.LoadedCodeHighlighter | null>();
  const load = spyOn(shiki, "loadHighlighter").mockReturnValue(pending.promise);
  try {
    await render(<MarkdownCodeBlock code="old" info="js" />);
    expect(load).not.toHaveBeenCalled();
    const observer = observers[0]!;
    const pre = host.querySelector("pre")!;
    await observer.show(pre);
    expect(load).toHaveBeenCalledTimes(1);
    await observer.show();
    const patch = "@@\n-removed\n+added";
    await render(<MarkdownCodeBlock code={patch} info="patch" />);
    await observer.show(pre);
    let calls = 0;
    await act(async () => pending.resolve({ highlight() {
      calls++;
      return { lines: ["stale"], state: undefined };
    } }));
    expect(calls).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
    expect(pre.querySelector('[data-variant="removed"]')?.textContent).toBe("removed");
    expect(pre.querySelector('[data-variant="added"]')?.textContent).toBe("added");
    await act(async () => host.querySelector<HTMLButtonElement>(".cb-copy-btn")!.click());
    expect(clipboard).toBe(patch);
  } finally {
    load.mockRestore();
  }
});

test("without IntersectionObserver the reader still highlights immediately", async () => {
  Reflect.deleteProperty(globalThis, "IntersectionObserver");
  await render(<MarkdownCodeBlock code="const x = 42;" info="ts" />);
  expect(observers).toHaveLength(0);
  expect(host.querySelector(".cb-token")).toBeTruthy();
});

test("find can rebuild its marks after upgrading and releasing ANSI content", async () => {
  await render(<MarkdownCodeBlock code={"a\x1b[31mred\x1b[0mz"} info="ansi" />);
  const pre = host.querySelector("pre")!;
  const find = createDomFindController("code-test", () => host, () => null);
  const options = { caseSensitive: true };
  expect(find.search("aredz", options).total).toBe(1);
  await observers[0]!.show(pre);
  expect(find.search("aredz", options, true).total).toBe(1);
  await observers[0]!.show();
  expect(find.search("aredz", options, true).total).toBe(1);
  find.clear();
  expect(pre.textContent).toBe("aredz");
  await act(async () => host.querySelector<HTMLButtonElement>(".cb-copy-btn")!.click());
  expect(clipboard).toBe("aredz");
});
