import { afterAll, beforeAll, expect, test } from "bun:test";
import React, { act } from "react";
import { Window } from "happy-dom";
import { DocumentStats } from "../src/components/DocumentStats";
import { publishDocument, publishSelection } from "../src/lib/documentStats";

const KEYS = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"];
const saved = KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
let win: Window;
let render: (fileType: string | null, hidden?: boolean) => Promise<void>;
let unmount: () => Promise<void>;
let leaving: { text: string; end: () => void }[] = [];

beforeAll(async () => {
  win = new Window({ url: "http://localhost/" });
  for (const key of KEYS) {
    const value = key === "window" ? win : key === "IS_REACT_ACT_ENVIRONMENT" ? true : (win as any)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  // Animations that end when told to.
  (win as any).HTMLElement.prototype.animate = function (this: HTMLElement) {
    const animation: any = { playState: "finished", cancel() {} };
    if (this.classList.contains("is-leaving")) leaving.push({ text: this.textContent!, end: () => animation.onfinish() });
    return animation;
  };
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  render = (fileType, hidden = false) => act(async () => root.render(<DocumentStats side="left" fileType={fileType} hidden={hidden} />));
  unmount = () => act(async () => root.unmount());
});
afterAll(async () => {
  await unmount();
  publishDocument("left", null);
  await win.happyDOM.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as any)[key];
  }
});

const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 180)));
const labels = () => [...document.querySelectorAll(".fade-text-layer:not(.is-leaving)")].map((el) => el.textContent);

test("switching files keeps the old numbers until the new ones are there, then changes all at once", async () => {
  await render("Markdown");
  await act(async () => publishDocument("left", "一二\n三"));
  await settle();
  expect(labels()).toEqual(["", "2 行 · 3 字", "Markdown"]);

  leaving = [];
  await act(async () => publishDocument("left", null));
  await render(null);
  await settle();
  expect(labels()).toEqual(["", "2 行 · 3 字", "Markdown"]);
  expect(leaving).toEqual([]);

  await act(async () => publishDocument("left", "a"));
  await render("Go");
  expect(labels()[2]).toBe("Markdown");
  await settle();
  expect(labels()).toEqual(["", "1 行 · 1 字", "Go"]);
  expect(leaving.map((l) => l.text)).toEqual(["2 行 · 3 字", "Markdown"]);
  await act(async () => leaving.forEach((l) => l.end()));
  expect(document.querySelectorAll(".is-leaving").length).toBe(0);
});

test("a selection replaced within a moment never blinks, and a covered document shows nothing", async () => {
  await act(async () => publishSelection({ lines: 1, text: "one two" }));
  await settle();
  expect(labels()[0]).toBe("选中 1 行 · 2 字");
  leaving = [];
  await act(async () => publishSelection(null));
  await act(async () => publishSelection({ lines: 1, text: "one" }));
  await settle();
  expect(labels()[0]).toBe("选中 1 行 · 1 字");
  expect(leaving.length).toBe(1);
  await render("Go", true);
  await settle();
  expect(labels()).toEqual(["", "", ""]);
});
