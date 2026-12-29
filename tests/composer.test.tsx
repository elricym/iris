import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import { useStickToBottom } from "../src/hooks/useStickToBottom";
import { Composer, ComposerMenu } from "../src/components/Composer";

const NAMES = ["window", "document", "HTMLElement", "Node", "Event", "KeyboardEvent", "navigator", "IS_REACT_ACT_ENVIRONMENT"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
beforeAll(() => {
  win = new Window();
  for (const n of NAMES) {
    saved.set(n, Object.getOwnPropertyDescriptor(globalThis, n));
    const value = n === "IS_REACT_ACT_ENVIRONMENT" ? true : n === "window" ? win : (win as unknown as Record<string, unknown>)[n];
    Object.defineProperty(globalThis, n, { value, configurable: true, writable: true });
  }
});
afterAll(() => {
  for (const [n, d] of saved) d ? Object.defineProperty(globalThis, n, d) : delete (globalThis as Record<string, unknown>)[n];
});

async function mount(ui: React.ReactNode) {
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  await act(async () => root.render(ui));
  return { host, update: (next: React.ReactNode) => act(async () => root.render(next)), unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

describe("useStickToBottom", () => {
  let height = 500;
  /** A 100px viewport over `height` px of text; layout does not exist in happy-dom. */
  const size = (el: HTMLElement | null) => {
    if (!el) return;
    Object.defineProperty(el, "clientHeight", { value: 100, configurable: true });
    Object.defineProperty(el, "scrollHeight", { get: () => height, configurable: true });
  };
  function Log({ text, session = "a" }: { text: string; session?: string }) {
    const { ref, away, jump } = useStickToBottom<HTMLDivElement>(text, session);
    const attach = React.useCallback((el: HTMLDivElement | null) => { size(el); return ref(el); }, [ref]);
    return <><div id="log" ref={attach}>{text}</div>{away ? <button onClick={jump}>latest</button> : null}</>;
  }
  const scrollTo = (el: HTMLElement, top: number) => act(async () => { el.scrollTop = top; el.dispatchEvent(new Event("scroll")); });

  test("follows new text until the reader scrolls up, and again once they return", async () => {
    height = 500;
    const p = await mount(<Log text="1" />);
    const log = p.host.querySelector<HTMLElement>("#log")!;
    const button = () => p.host.querySelector("button");
    expect(log.scrollTop).toBe(500);
    await scrollTo(log, 400);
    height = 600;
    await p.update(<Log text="2" />);
    expect(log.scrollTop).toBe(600);

    await scrollTo(log, 500);
    await scrollTo(log, 200);
    height = 700;
    await p.update(<Log text="3" />);
    expect(log.scrollTop).toBe(200);
    expect(button()).toBeTruthy();

    await act(async () => button()!.click());
    expect(log.scrollTop).toBe(700);
    expect(button()).toBeNull();

    // Another conversation starts at its end, wherever this one was left.
    await scrollTo(log, 600);
    await scrollTo(log, 100);
    await p.update(<Log text="4" session="b" />);
    expect(log.scrollTop).toBe(700);
    expect(button()).toBeNull();
    await p.unmount();
  });

  test("text growing between frames is not the reader leaving", async () => {
    height = 500;
    const p = await mount(<Log text="1" />);
    const log = p.host.querySelector<HTMLElement>("#log")!;
    await scrollTo(log, 400);
    height = 900;
    await scrollTo(log, 400);
    expect(p.host.querySelector("button")).toBeNull();
    await p.unmount();
  });
});

describe("Composer", () => {
  const base = { ref: null, id: "c", label: "要求", placeholder: "", sendLabel: "使用 agy 编辑", canSend: true, running: false, value: "", onChange: () => {}, onSend: () => {}, onStop: () => {} };
  const send = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[aria-label="使用 agy 编辑"]');

  test("sends only text that can be sent, by button or ⌘↩, and stops from the same place", async () => {
    let sent = 0, stopped = 0;
    const props = { ...base, onSend: () => sent++, onStop: () => stopped++ };
    const p = await mount(<Composer {...props} value="  " />);
    const press = () => act(async () => { p.host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })); });
    expect(send(p.host)!.disabled).toBe(true);
    await press();
    await p.update(<Composer {...props} value="改写" canSend={false} />);
    expect(send(p.host)!.disabled).toBe(true);
    await press();
    expect(sent).toBe(0);
    await p.update(<Composer {...props} value="改写" />);
    await press();
    await act(async () => send(p.host)!.click());
    expect(sent).toBe(2);
    await p.update(<Composer {...props} value="改写" running />);
    expect(send(p.host)).toBeNull();
    await act(async () => p.host.querySelector<HTMLButtonElement>('[aria-label="停止"]')!.click());
    expect(stopped).toBe(1);
    await p.unmount();
  });

  test("a choice menu names its value, marks it and skips what is missing", async () => {
    const picked: string[] = [];
    const p = await mount(
      <ComposerMenu label="AI 助手" value="b" trigger="B" onPick={(id) => picked.push(id)}
        options={[{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C", note: "未检测到", disabled: true }]} />
    );
    const trigger = p.host.querySelector("button")!;
    expect(trigger.getAttribute("aria-label")).toBe("AI 助手: B");
    await act(async () => trigger.click());
    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(items.map((i) => [i.textContent, i.getAttribute("aria-checked"), i.disabled])).toEqual([["A", "false", false], ["B", "true", false], ["C未检测到", "false", true]]);
    await act(async () => items[0]!.click());
    expect(picked).toEqual(["a"]);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await p.unmount();
  });
});
