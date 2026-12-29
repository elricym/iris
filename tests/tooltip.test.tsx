import { afterAll, beforeAll, expect, test } from "bun:test";
import React, { act } from "react";
import { Window } from "happy-dom";
import { TIP_LEAVE_GRACE, TIP_OPEN_DELAY, TooltipLayer } from "../src/components/Tooltip";

const KEYS = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event", "IS_REACT_ACT_ENVIRONMENT"];
const saved = KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
let win: Window;
let unmount: () => Promise<void>;

beforeAll(async () => {
  win = new Window({ url: "http://localhost/" });
  for (const key of KEYS) {
    const value = key === "window" ? win : key === "IS_REACT_ACT_ENVIRONMENT" ? true : (win as any)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <>
      <button id="a" aria-label="编辑" data-tip="编辑">A</button>
      <button id="b" aria-label="同步" data-tip="已同步">B</button>
      <button id="c">C</button>
      <TooltipLayer />
    </>
  ));
  unmount = () => act(async () => root.unmount());
});
afterAll(async () => {
  await unmount();
  await win.happyDOM.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as any)[key];
  }
});

const el = (id: string) => document.getElementById(id)!;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const send = (id: string, type: string, Ctor: "PointerEvent" | "KeyboardEvent" | "FocusEvent" = "PointerEvent", init = {}) =>
  el(id).dispatchEvent(new (win as any)[Ctor](type, { bubbles: true, ...init }));
const label = () => (el("app-tooltip").hasAttribute("data-open") ? el("app-tooltip").textContent : null);

test("a label waits for a rest, then follows the pointer at once and is quiet after a press", async () => {
  send("a", "pointerover");
  send("c", "pointerover");
  await wait(TIP_OPEN_DELAY + 40);
  expect(label()).toBeNull(); // passing over opens nothing

  send("a", "pointerover");
  expect(label()).toBeNull();
  await wait(TIP_OPEN_DELAY + 40);
  expect(label()).toBe("编辑");
  expect(el("a").hasAttribute("aria-describedby")).toBe(false); // it only repeats the name

  send("c", "pointerover");
  send("b", "pointerover");
  expect(label()).toBe("已同步");
  expect(el("b").getAttribute("aria-describedby")).toBe("app-tooltip");

  send("b", "pointerdown");
  expect(label()).toBeNull();
  expect(el("b").hasAttribute("aria-describedby")).toBe(false);
  send("b", "pointerover");
  await wait(TIP_OPEN_DELAY + 40);
  expect(label()).toBeNull();
});

test("keyboard focus shows the label at once; mouse focus does not", async () => {
  send("c", "pointerdown");
  send("a", "focusin", "FocusEvent");
  expect(label()).toBeNull();
  send("c", "keydown", "KeyboardEvent", { key: "Tab" });
  send("a", "focusin", "FocusEvent");
  expect(label()).toBe("编辑");
  send("a", "keydown", "KeyboardEvent", { key: "Escape" });
  expect(label()).toBeNull();
  await wait(TIP_LEAVE_GRACE);
});
