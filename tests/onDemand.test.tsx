import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createRef, useEffect } from "react";
import { createUseOnDemand } from "../src/hooks/useOnDemand";
import { NotionImportDialog } from "../src/components/OnDemand";

const win = new Window({ url: "http://localhost/" });
const globals = { window: win, document: win.document, HTMLElement: win.HTMLElement,
  HTMLDialogElement: win.HTMLDialogElement, requestAnimationFrame: win.requestAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true };
const saved = Object.getOwnPropertyDescriptors(globalThis);
beforeAll(() => {
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});
afterAll(() => {
  for (const key of Object.keys(globals)) {
    if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
    else Reflect.deleteProperty(globalThis, key);
  }
  void win.happyDOM.close();
});

async function setup() {
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  return {
    host,
    render: (node: React.ReactNode) => act(async () => root.render(node)),
    close: () => act(async () => { root.unmount(); host.remove(); }),
  };
}

test("a failed import is scoped to one opening, retries share work and stale views never take focus", async () => {
  const first = Promise.withResolvers<string>();
  const retry = Promise.withResolvers<string>();
  let calls = 0;
  const useEditor = createUseOnDemand(() => ++calls === 1 ? first.promise : retry.promise);
  const errors: string[] = [];
  const ref = createRef<HTMLInputElement>();
  function Pane({ active }: { active: boolean }) {
    const { module, error } = useEditor(active);
    useEffect(() => { if (error) errors.push(error.message); }, [error]);
    return active && module ? <input ref={ref} autoFocus defaultValue={module} /> : <article />;
  }
  const { host, render, close } = await setup();
  await render(<Pane active={false} />);
  expect(calls).toBe(0);
  await render(<Pane active />);
  await act(async () => first.reject("missing chunk"));
  expect(errors).toEqual(["missing chunk"]);
  await render(<Pane active={false} />);
  await render(<><Pane active /><Pane active /></>);
  expect(calls).toBe(2);
  expect(errors).toEqual(["missing chunk"]);
  await render(<Pane active={false} />);
  await act(async () => retry.resolve("editor"));
  expect(host.querySelector("input")).toBeNull();
  await render(<Pane active />);
  expect(ref.current?.value).toBe("editor");
  expect(document.activeElement).toBe(ref.current);
  expect(calls).toBe(2);
  await close();
});

test("an import dialog waits for a target, focuses on first open and remembers the folder on reopen", async () => {
  const { host, render, close } = await setup();
  const dialog = (open: boolean) => <NotionImportDialog
    target={open ? { id: "1", title: "A", kind: "page", hasChildren: false } : null}
    folders={["docs"]} destination="draft" busy={false} onClose={() => {}} onSubmit={() => {}} />;
  await render(dialog(false));
  expect(host.querySelector("dialog")).toBeNull();
  await render(dialog(true));
  await act(async () => { await import("../src/components/NotionImportDialog"); });
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  await act(frame);
  const input = () => host.querySelector<HTMLInputElement>("dialog[open] [data-autofocus]")!;
  expect(input()).toBeTruthy();
  expect(document.activeElement).toBe(input());
  const folder = [...host.querySelectorAll("button")].find(b => b.textContent === "docs")!;
  await act(async () => folder.click());
  expect(input().value).toBe("docs");
  await render(dialog(false));
  await render(dialog(true));
  await act(frame);
  expect(input().value).toBe("docs");
  expect(document.activeElement).toBe(input());
  await close();
});
