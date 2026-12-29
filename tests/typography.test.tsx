import { afterAll, beforeAll, expect, test } from "bun:test";
import { act, useRef } from "react";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { Window } from "happy-dom";
import { SettingsPage } from "../src/components/SettingsPage";
import { setLocale } from "../src/i18n";
import { parsePlugins } from "../src/lib/plugins";
import { DEFAULT_SETTINGS, type Settings } from "../src/lib/settings";
import { useTypographyRemeasure } from "../src/hooks/useTypographyRemeasure";
import { applyTypography } from "../src/lib/typography";

const DOM_GLOBALS = [
  "window", "document", "navigator", "localStorage", "Node", "Element", "HTMLElement", "HTMLButtonElement", "HTMLDialogElement",
  "Event", "MouseEvent", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle",
] as const;
const saved: Record<string, unknown> = {};
let win: Window;
beforeAll(() => {
  setLocale("zh-CN");
  win = new Window({ url: "http://localhost/" });
  const w = win as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
    const value = key === "window" ? win : typeof w[key] === "function" && /^[a-z]/.test(key) ? (w[key] as Function).bind(win) : w[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
  for (const key of DOM_GLOBALS) Object.defineProperty(globalThis, key, { value: saved[key], configurable: true, writable: true });
  delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  void win.happyDOM.close();
});

async function mount(node: React.ReactNode) {
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return { host, unmount: () => act(async () => { root.unmount(); host.remove(); }) };
}

test("text sizes reach the page, and the default leaves prose unscaled", () => {
  const css = (name: string) => document.documentElement.style.getPropertyValue(name);
  applyTypography(DEFAULT_SETTINGS);
  expect([css("--prose-size"), css("--prose-scale"), css("--code-size")]).toEqual(["14.5px", "1", "12px"]);
  applyTypography({ ...DEFAULT_SETTINGS, proseSize: 17.4, codeSize: 16 });
  expect(css("--prose-size")).toBe("17.4px");
  expect(Number(css("--prose-scale"))).toBeCloseTo(1.2);
  expect(css("--code-size")).toBe("16px");
});

test("a size change makes an open editor measure again and keeps its text and cursor", async () => {
  let state = EditorState.create();
  function Host() {
    const ref = useRef<EditorView | null>(null);
    const extension = useTypographyRemeasure(ref);
    if (!ref.current) {
      state = EditorState.create({ doc: "一\n二", selection: { anchor: 2 }, extensions: extension });
      ref.current = { dispatch: (spec: TransactionSpec) => { state = state.update(spec).state; } } as unknown as EditorView;
    }
    return null;
  }
  const { unmount } = await mount(<Host />);
  const themes = () => state.facet(EditorView.styleModule);
  const before = themes();
  applyTypography({ ...DEFAULT_SETTINGS, codeSize: 18 });
  const after = themes();
  expect(after).not.toEqual(before);
  applyTypography(DEFAULT_SETTINGS);
  expect(themes()).not.toBe(after);
  expect(state.doc.toString()).toBe("一\n二");
  expect(state.selection.main.head).toBe(2);
  await unmount();
});

test("the size steppers change one size, stop at the ends and reset", async () => {
  const render = async (settings: Settings) => {
    const changes: Settings[] = [];
    const noop = () => {};
    const view = await mount(
      <SettingsPage open section="appearance" plugins={parsePlugins(null)} onNavigate={noop} onClose={noop}
        settings={settings} onChange={(next) => changes.push(next)} onPlugins={noop} busy={false} running={false} env={null}>
        {null}
      </SettingsPage>,
    );
    const [prose, code] = [...view.host.querySelectorAll(".settings-stepper")];
    const button = (group: Element, label: string) => group.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    return { ...view, changes, prose: prose!, code: code!, button };
  };

  let page = await render(DEFAULT_SETTINGS);
  expect(page.prose.textContent).toBe("14.5 px");
  expect(page.button(page.prose, "恢复默认字号").disabled).toBe(true);
  page.button(page.prose, "增大字号").click();
  page.button(page.code, "减小字号").click();
  expect(page.changes).toEqual([{ ...DEFAULT_SETTINGS, proseSize: 15 }, { ...DEFAULT_SETTINGS, codeSize: 11 }]);
  await page.unmount();

  page = await render({ ...DEFAULT_SETTINGS, proseSize: 24, codeSize: 10 });
  expect(page.button(page.prose, "增大字号").disabled).toBe(true);
  expect(page.button(page.code, "减小字号").disabled).toBe(true);
  page.button(page.prose, "恢复默认字号").click();
  expect(page.changes).toEqual([{ ...DEFAULT_SETTINGS, codeSize: 10 }]);
  await page.unmount();
});
