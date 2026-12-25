import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  HIGHLIGHT_CURRENT_NAME,
  HIGHLIGHT_MATCH_NAME,
  collectDomMatchRanges,
  createDomFindController,
  extractPrefillSelection,
  findTextMatches,
  pickInitialMatchIndex,
  stepMatchIndex,
} from "../src/lib/inFileFind";
import { cmFindExtension, cmFindField, createCmFindTarget, editorSearchKeymap } from "../src/lib/cmFind";
import { DocumentFindBar, type UseDocumentFindState } from "../src/components/DocumentFindBar";
import { setLocale } from "../src/i18n";

const saved: Record<string, unknown> = {};
const DOM_GLOBALS = [
  "window",
  "document",
  "Node",
  "Element",
  "HTMLElement",
  "Range",
  "NodeFilter",
  "DocumentFragment",
  "MutationObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "getComputedStyle",
  "navigator",
  "CSS",
  "Highlight",
] as const;

beforeAll(() => {
  const win = new Window({ url: "http://localhost/" });
  for (const key of DOM_GLOBALS) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
    if (key in win) {
      Object.defineProperty(globalThis, key, {
        value: (win as unknown as Record<string, unknown>)[key],
        configurable: true,
        writable: true,
      });
    }
  }
  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
});

afterAll(() => {
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, { value: saved[key], configurable: true, writable: true });
  }
});

afterEach(() => {
  setLocale("zh-CN");
  Object.defineProperty(globalThis, "CSS", { value: undefined, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Highlight", { value: undefined, configurable: true, writable: true });
});

describe("pure text matching", () => {
  test("case-insensitive and case-sensitive non-overlapping search", () => {
    expect(findTextMatches("Iris iris IRIS", "iris", { caseSensitive: false })).toEqual({
      spans: [
        { start: 0, end: 4 },
        { start: 5, end: 9 },
        { start: 10, end: 14 },
      ],
      capped: false,
    });
    expect(findTextMatches("Iris iris IRIS", "Iris", { caseSensitive: true })).toEqual({
      spans: [{ start: 0, end: 4 }],
      capped: false,
    });
    expect(findTextMatches("aaaa", "aa", { caseSensitive: false })).toEqual({
      spans: [
        { start: 0, end: 2 },
        { start: 2, end: 4 },
      ],
      capped: false,
    });
    expect(findTextMatches("hello", "", { caseSensitive: false })).toEqual({
      spans: [],
      capped: false,
    });
  });

  test("handles CJK, emoji, and Unicode case-folding length changes safely", () => {
    const cjk = "你好 Iris 世界，Iris 文档";
    expect(findTextMatches(cjk, "iris", { caseSensitive: false }).spans).toEqual([
      { start: 3, end: 7 },
      { start: 11, end: 15 },
    ]);

    // U+0130 "İ" lowercases to 2 UTF-16 code units ("i\u0307"); offsets stay valid in the original string.
    const turkish = "AİB test";
    const found = findTextMatches(turkish, "test", { caseSensitive: false });
    expect(found.spans).toEqual([{ start: 4, end: 8 }]);
    expect(turkish.slice(found.spans[0]!.start, found.spans[0]!.end)).toBe("test");
  });

  test("reports capped only when additional matches exist beyond limit", () => {
    expect(findTextMatches("a a a", "a", { caseSensitive: false }, 3)).toEqual({
      spans: [
        { start: 0, end: 1 },
        { start: 2, end: 3 },
        { start: 4, end: 5 },
      ],
      capped: false,
    });
    expect(findTextMatches("a a a a", "a", { caseSensitive: false }, 3)).toEqual({
      spans: [
        { start: 0, end: 1 },
        { start: 2, end: 3 },
        { start: 4, end: 5 },
      ],
      capped: true,
    });
  });

  test("stepMatchIndex wraps cleanly and pickInitialMatchIndex starts near viewport", () => {
    expect(stepMatchIndex(-1, 0, 1)).toBe(-1);
    expect(stepMatchIndex(0, 3, 1)).toBe(1);
    expect(stepMatchIndex(2, 3, 1)).toBe(0);
    expect(stepMatchIndex(0, 3, -1)).toBe(2);
    expect(stepMatchIndex(-1, 3, -1)).toBe(2);

    expect(pickInitialMatchIndex([], 100)).toBe(-1);
    expect(pickInitialMatchIndex([20, 80, 150, 300], 100)).toBe(2);
    expect(pickInitialMatchIndex([20, 80], 200)).toBe(0);
  });

  test("extractPrefillSelection keeps short single-line selections only", () => {
    expect(extractPrefillSelection("hello")).toBe("hello");
    expect(extractPrefillSelection("  ")).toBe("");
    expect(extractPrefillSelection("line1\nline2")).toBe("");
    expect(extractPrefillSelection("x".repeat(121))).toBe("");
  });
});

describe("DOM block-aware find and highlight controllers", () => {
  test("matches across inline spans while respecting block, br, code line, and UI chrome boundaries", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <div class="doc-find-bar"><span>hello world</span></div>
      <div class="cb-header"><button>hello world</button></div>
      <div aria-hidden="true">hello world</div>
      <p>hello <strong>world</strong></p>
      <p>foo<br>bar</p>
      <pre><code><span class="cb-line"><span>const</span><span> </span><span>foo</span></span><span class="cb-line"><span>bar</span></span></code></pre>
      <table><tbody><tr><td>alpha</td><td>beta</td></tr></tbody></table>
    `;

    const crossInline = collectDomMatchRanges(root, "hello world", { caseSensitive: false });
    expect(crossInline.ranges).toHaveLength(1);
    expect(crossInline.ranges[0]!.toString()).toBe("hello world");

    const codeTokens = collectDomMatchRanges(root, "const foo", { caseSensitive: true });
    expect(codeTokens.ranges).toHaveLength(1);
    expect(codeTokens.ranges[0]!.toString()).toBe("const foo");

    // Must not bridge across <br>, separate .cb-line rows, or table cells.
    expect(collectDomMatchRanges(root, "foobar", { caseSensitive: false }).ranges).toHaveLength(0);
    expect(collectDomMatchRanges(root, "alphabeta", { caseSensitive: false }).ranges).toHaveLength(0);
  });

  test("uses CSS Custom Highlight API when available and keeps multiple owners isolated", () => {
    const registry = new Map<string, { priority: number; ranges: Range[] }>();
    class MockHighlight {
      priority = 0;
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    Object.defineProperty(globalThis, "Highlight", { value: MockHighlight, configurable: true, writable: true });
    Object.defineProperty(globalThis, "CSS", {
      value: { highlights: registry },
      configurable: true,
      writable: true,
    });

    const paneA = document.createElement("div");
    paneA.innerHTML = "<p>alpha beta alpha</p>";
    const paneB = document.createElement("div");
    paneB.innerHTML = "<p>alpha gamma</p>";

    const ctrlA = createDomFindController("pane-a", () => paneA, () => null);
    const ctrlB = createDomFindController("pane-b", () => paneB, () => null);

    expect(ctrlA.search("alpha", { caseSensitive: false })).toEqual({ total: 2, current: 0, capped: false });
    expect(ctrlB.search("alpha", { caseSensitive: false })).toEqual({ total: 1, current: 0, capped: false });

    expect(registry.get(HIGHLIGHT_MATCH_NAME)?.ranges).toHaveLength(3);
    expect(registry.get(HIGHLIGHT_MATCH_NAME)?.priority).toBe(1);
    expect(registry.get(HIGHLIGHT_CURRENT_NAME)?.ranges).toHaveLength(2);
    expect(registry.get(HIGHLIGHT_CURRENT_NAME)?.priority).toBe(2);
    // DOM itself was never mutated.
    expect(paneA.querySelectorAll("mark")).toHaveLength(0);

    expect(ctrlA.step(1)).toEqual({ total: 2, current: 1, capped: false });
    ctrlA.clear();
    expect(registry.get(HIGHLIGHT_MATCH_NAME)?.ranges).toHaveLength(1);
    ctrlB.clear();
    expect(registry.has(HIGHLIGHT_MATCH_NAME)).toBe(false);
    expect(registry.has(HIGHLIGHT_CURRENT_NAME)).toBe(false);
  });

  test("falls back to <mark> wrapping without CSS.highlights and restores DOM cleanly on clear", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>Iris <em>reader</em> and Iris editor</p>";

    const ctrl = createDomFindController("fallback-pane", () => root, () => null);
    expect(ctrl.search("iris", { caseSensitive: false })).toEqual({ total: 2, current: 0, capped: false });

    const marks = root.querySelectorAll("mark.iris-find-mark");
    expect(marks).toHaveLength(2);
    expect(marks[0]!.classList.contains("is-current")).toBe(true);
    expect(marks[1]!.classList.contains("is-current")).toBe(false);

    expect(ctrl.step(1)).toEqual({ total: 2, current: 1, capped: false });
    expect(marks[0]!.classList.contains("is-current")).toBe(false);
    expect(marks[1]!.classList.contains("is-current")).toBe(true);

    ctrl.clear();
    expect(root.querySelectorAll("mark")).toHaveLength(0);
    expect(root.textContent).toBe("Iris reader and Iris editor");
  });
});

describe("CodeMirror 6 find adapter", () => {
  test("editorSearchKeymap strips Mod-f, Mod-g, F3, Escape while preserving editor bindings", () => {
    const keys = editorSearchKeymap.map((b) => b.key);
    expect(keys).not.toContain("Mod-f");
    expect(keys).not.toContain("Mod-g");
    expect(keys).not.toContain("F3");
    expect(keys).not.toContain("Escape");
    expect(keys).toContain("Mod-d");
  });

  test("createCmFindTarget searches, steps, updates cmFindField, and restores selection on close", () => {
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({
      state: EditorState.create({
        doc: "alpha beta\ngamma ALPHA\ndelta alpha",
        extensions: [cmFindExtension()],
      }),
      parent,
    });

    try {
      const target = createCmFindTarget(() => view);
      expect(target.search("alpha", { caseSensitive: false })).toEqual({
        total: 3,
        current: 0,
        capped: false,
      });
      expect(view.state.field(cmFindField)).toEqual({
        query: "alpha",
        caseSensitive: false,
        activeFrom: 0,
        activeTo: 5,
      });

      expect(target.step(1)).toEqual({ total: 3, current: 1, capped: false });
      expect(view.state.field(cmFindField)?.activeFrom).toBe(17);
      expect(view.state.field(cmFindField)?.activeTo).toBe(22);

      expect(target.search("alpha", { caseSensitive: true })).toEqual({
        total: 2,
        current: 0,
        capped: false,
      });

      // Closing with focusActiveMatch=true places selection on the active match in editable views.
      target.step(1);
      target.clear(true);
      expect(view.state.field(cmFindField)).toBeNull();
      expect(view.state.selection.main.from).toBe(29);
      expect(view.state.selection.main.to).toBe(34);
    } finally {
      view.destroy();
      parent.remove();
    }
  });
});

describe("DocumentFindBar UI and i18n", () => {
  const makeState = (overrides: Partial<UseDocumentFindState> = {}): UseDocumentFindState => ({
    open: true,
    query: "iris",
    caseSensitive: false,
    result: { total: 5, current: 1, capped: false },
    focusNonce: 1,
    shakeNonce: 0,
    setQuery: () => {},
    toggleCaseSensitive: () => {},
    openFind: () => {},
    closeFind: () => true,
    step: () => true,
    isOpen: () => true,
    ...overrides,
  });

  test("renders nothing when closed and shows count, ARIA labels, and translations when open", () => {
    expect(renderToStaticMarkup(<DocumentFindBar find={makeState({ open: false })} />)).toBe("");

    const zhHtml = renderToStaticMarkup(<DocumentFindBar find={makeState()} />);
    expect(zhHtml).toContain('role="search"');
    expect(zhHtml).toContain('aria-label="在当前文档中查找"');
    expect(zhHtml).toContain("2 / 5");
    expect(zhHtml).toContain('aria-pressed="false"');

    const emptyHtml = renderToStaticMarkup(
      <DocumentFindBar find={makeState({ result: { total: 0, current: -1, capped: false } })} />
    );
    expect(emptyHtml).toContain("无结果");
    expect(emptyHtml).toContain("disabled");

    setLocale("en");
    const enHtml = renderToStaticMarkup(
      <DocumentFindBar
        find={makeState({
          caseSensitive: true,
          result: { total: 5000, current: 0, capped: true },
        })}
      />
    );
    expect(enHtml).toContain('aria-label="Find in current document"');
    expect(enHtml).toContain("1 / 5000+");
    expect(enHtml).toContain('aria-pressed="true"');
  });
});
