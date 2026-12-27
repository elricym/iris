import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import type { FileNode, FileStat } from "../src/mygo";
import {
  FOLDER_READ_CAP,
  applyTreeClick,
  buildContinuousOutline,
  clickModifiers,
  collectFolderFiles,
  continuousDocKind,
  docHeadingPrefix,
  docOrdinal,
  docSectionId,
  docTitle,
  filterContinuousOutline,
  inTreeOrder,
  positionAt,
  reconcileSelection,
  removeFromSelection,
  selectionJoins,
  treeFileOrder,
  visibleTreeFiles,
  type TreeSelectionState,
} from "../src/lib/fileSelection";
import { extractOutline, renderMarkdownSegments } from "../src/components/MarkdownReader";
import { ContinuousSection, CONTINUOUS_MAX_TEXT_BYTES, type ContinuousDoc } from "../src/components/ContinuousReader";
import { ContinuousOutlineList, FocusFilesHint } from "../src/components/RightPanel";
import { initialTreeExpansion } from "../src/lib/treeExpansion";
import { FileTree } from "../src/components/FileTree";

// The reader's sanitizer needs a DOM; install one for this file only. (happy-dom
// unwraps the first element DOMPurify returns, which WebKit does not, so the
// rendered documents below start with a paragraph.)
const saved: Record<string, unknown> = {};
const DOM_GLOBALS = ["window", "document", "Node", "Element", "HTMLElement", "DOMParser", "NodeFilter", "DocumentFragment", "HTMLTemplateElement", "navigator", "localStorage"] as const;
beforeAll(() => {
  const win = new Window({ url: "http://localhost/" });
  for (const key of DOM_GLOBALS) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value: (win as unknown as Record<string, unknown>)[key] ?? win, configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
});
afterAll(() => {
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, { value: saved[key], configurable: true, writable: true });
  }
});

const file = (path: string, kind = "markdown"): FileNode => ({
  name: path.split("/").pop()!,
  path,
  isDir: false,
  isMd: kind === "markdown",
  kind,
});
const dir = (path: string, children: FileNode[]): FileNode => ({
  name: path.split("/").pop()!,
  path,
  isDir: true,
  isMd: false,
  children,
});

// README.md, docs/{a.md, b.md, deep/{c.md, d.png}}, notes/{e.md}, z.csv
const TREE: FileNode[] = [
  file("README.md"),
  dir("docs", [file("docs/a.md"), file("docs/b.md"), dir("docs/deep", [file("docs/deep/c.md"), file("docs/deep/d.png", "image")])]),
  dir("notes", [file("notes/e.md")]),
  file("z.csv", "table"),
];
const ORDER = treeFileOrder(TREE);
const ALL_OPEN = visibleTreeFiles(TREE, () => true);
const PLAIN = { toggle: false, range: false };
const CMD = { toggle: true, range: false };
const SHIFT = { toggle: false, range: true };
const CMD_SHIFT = { toggle: true, range: true };

const state = (selected: string[], anchor = "", activeFile = ""): TreeSelectionState => ({ selected, anchor, activeFile });

describe("file tree selection model", () => {
  test("tree order and visible files", () => {
    expect(ORDER).toEqual(["README.md", "docs/a.md", "docs/b.md", "docs/deep/c.md", "docs/deep/d.png", "notes/e.md", "z.csv"]);
    // Collapsed folders hide their files; folder rows are never files.
    expect(visibleTreeFiles(TREE, (d) => d !== "docs/deep")).toEqual(["README.md", "docs/a.md", "docs/b.md", "notes/e.md", "z.csv"]);
    expect(visibleTreeFiles(TREE, (d) => d !== "docs")).toEqual(["README.md", "notes/e.md", "z.csv"]);
    expect(inTreeOrder(["z.csv", "README.md", "z.csv", "gone.md", "docs/a.md"], ORDER)).toEqual(["README.md", "docs/a.md", "z.csv"]);
  });

  test("adjacent selected rows join into one block; folder rows and gaps end it", () => {
    const joins = (selected: string[], isOpen: (d: string) => boolean = () => true) =>
      Object.fromEntries([...selectionJoins(TREE, isOpen, new Set(selected))].map(([p, j]) => [p, `${j.above ? "above" : ""}${j.below ? "below" : ""}`]));
    expect(joins(["README.md", "docs/a.md", "docs/b.md", "docs/deep/c.md"])).toEqual({
      "README.md": "",
      "docs/a.md": "below",
      "docs/b.md": "above",
      "docs/deep/c.md": "",
    });
    // The last file of an open folder touches the file below the folder.
    expect(joins(["notes/e.md", "z.csv"])).toEqual({ "notes/e.md": "below", "z.csv": "above" });
    // A collapsed folder hides its files, and its own row still separates.
    expect(joins(["notes/e.md", "z.csv", "README.md"], () => false)).toEqual({ "README.md": "", "z.csv": "" });
    const flat = [file("1.md"), file("2.md"), file("3.md")];
    expect([...selectionJoins(flat, () => true, new Set(["1.md", "2.md", "3.md"])).values()]).toEqual([
      { above: false, below: true },
      { above: true, below: true },
      { above: true, below: false },
    ]);
    expect([...selectionJoins(flat, () => true, new Set(["1.md", "3.md"])).values()]).toEqual([
      { above: false, below: false },
      { above: false, below: false },
    ]);
  });

  test("platform modifiers: ⌘ toggles on macOS, Ctrl elsewhere", () => {
    expect(clickModifiers({ metaKey: true, ctrlKey: false, shiftKey: false }, true)).toEqual(CMD);
    expect(clickModifiers({ metaKey: false, ctrlKey: true, shiftKey: false }, true)).toEqual(PLAIN);
    expect(clickModifiers({ metaKey: false, ctrlKey: true, shiftKey: true }, false)).toEqual(CMD_SHIFT);
    expect(clickModifiers({ metaKey: true, ctrlKey: false, shiftKey: false }, false)).toEqual(PLAIN);
  });

  test("a plain click clears the selection, opens the file and moves the anchor", () => {
    const r = applyTreeClick(state(["docs/a.md", "docs/b.md"], "docs/a.md", "README.md"), "notes/e.md", PLAIN, ALL_OPEN, ORDER);
    expect(r).toEqual({ selected: [], anchor: "notes/e.md", open: "notes/e.md" });
  });

  test("⌘ click from single-document reading merges the open file into a two-file selection", () => {
    const r = applyTreeClick(state([], "", "notes/e.md"), "README.md", CMD, ALL_OPEN, ORDER);
    // Tree order, not click order.
    expect(r).toEqual({ selected: ["README.md", "notes/e.md"], anchor: "README.md", open: null });
  });

  test("⌘ click adds and removes single files, keeping tree order", () => {
    let r = applyTreeClick(state(["docs/a.md", "notes/e.md"], "docs/a.md", "docs/a.md"), "docs/b.md", CMD, ALL_OPEN, ORDER);
    expect(r.selected).toEqual(["docs/a.md", "docs/b.md", "notes/e.md"]);
    r = applyTreeClick(state(r.selected, r.anchor, "docs/a.md"), "docs/a.md", CMD, ALL_OPEN, ORDER);
    expect(r.selected).toEqual(["docs/b.md", "notes/e.md"]);
    expect(r.open).toBeNull();
  });

  test("dropping to one file leaves continuous reading and opens it", () => {
    const r = applyTreeClick(state(["docs/a.md", "notes/e.md"], "docs/a.md", "docs/a.md"), "notes/e.md", CMD, ALL_OPEN, ORDER);
    expect(r).toEqual({ selected: [], anchor: "docs/a.md", open: "docs/a.md" });
    // ⌘ clicking the only open file deselects it without opening anything.
    expect(applyTreeClick(state([], "", "README.md"), "README.md", CMD, ALL_OPEN, ORDER)).toEqual({ selected: [], anchor: "README.md", open: null });
  });

  test("Shift click selects the visible range forward and backward from the anchor", () => {
    const forward = applyTreeClick(state([], "", "docs/a.md"), "notes/e.md", SHIFT, ALL_OPEN, ORDER);
    expect(forward.selected).toEqual(["docs/a.md", "docs/b.md", "docs/deep/c.md", "docs/deep/d.png", "notes/e.md"]);
    expect(forward.anchor).toBe("docs/a.md");
    const backward = applyTreeClick(state([], "", "notes/e.md"), "README.md", SHIFT, ALL_OPEN, ORDER);
    expect(backward.selected).toEqual(["README.md", "docs/a.md", "docs/b.md", "docs/deep/c.md", "docs/deep/d.png", "notes/e.md"]);
    // A second Shift click resizes the same range around the kept anchor.
    const resized = applyTreeClick(state(forward.selected, forward.anchor, "docs/a.md"), "docs/b.md", SHIFT, ALL_OPEN, ORDER);
    expect(resized.selected).toEqual(["docs/a.md", "docs/b.md"]);
  });

  test("Shift ranges skip files inside collapsed folders", () => {
    const visible = visibleTreeFiles(TREE, (d) => d !== "docs/deep");
    const r = applyTreeClick(state([], "docs/a.md", "docs/a.md"), "notes/e.md", SHIFT, visible, ORDER);
    expect(r.selected).toEqual(["docs/a.md", "docs/b.md", "notes/e.md"]);
  });

  test("⌘ Shift click adds a range to the existing selection", () => {
    const r = applyTreeClick(state(["README.md", "z.csv"], "docs/a.md", "README.md"), "docs/b.md", CMD_SHIFT, ALL_OPEN, ORDER);
    expect(r.selected).toEqual(["README.md", "docs/a.md", "docs/b.md", "z.csv"]);
    expect(r.anchor).toBe("docs/a.md");
  });

  test("Shift with no usable anchor selects only the clicked file", () => {
    const r = applyTreeClick(state([], "", ""), "docs/b.md", SHIFT, ALL_OPEN, ORDER);
    expect(r).toEqual({ selected: [], anchor: "docs/b.md", open: "docs/b.md" });
  });

  test("removing from the stream and reconciling after the tree reloads", () => {
    expect(removeFromSelection(["a.md", "b.md", "c.md"], "b.md")).toEqual({ selected: ["a.md", "c.md"], anchor: "b.md", open: null });
    expect(removeFromSelection(["a.md", "b.md"], "a.md")).toEqual({ selected: [], anchor: "b.md", open: "b.md" });

    const sel = ["docs/a.md", "docs/b.md", "notes/e.md"];
    expect(reconcileSelection(sel, ORDER)).toEqual({ selected: sel, anchor: "", open: null });
    const afterDelete = ORDER.filter((p) => p !== "docs/b.md");
    expect(reconcileSelection(sel, afterDelete).selected).toEqual(["docs/a.md", "notes/e.md"]);
    const afterTwoDeleted = ORDER.filter((p) => p !== "docs/b.md" && p !== "notes/e.md");
    expect(reconcileSelection(sel, afterTwoDeleted)).toEqual({ selected: [], anchor: "docs/a.md", open: "docs/a.md" });
    expect(reconcileSelection(sel, ["README.md"])).toEqual({ selected: [], anchor: "", open: null });
  });

  test("folders are collected recursively in tree order, with a cap", () => {
    expect(collectFolderFiles(TREE, "docs")).toEqual({
      files: ["docs/a.md", "docs/b.md", "docs/deep/c.md", "docs/deep/d.png"],
      total: 4,
      truncated: false,
    });
    expect(collectFolderFiles(TREE, "docs/deep/")).toEqual({ files: ["docs/deep/c.md", "docs/deep/d.png"], total: 2, truncated: false });
    expect(collectFolderFiles(TREE, "notes").files).toEqual(["notes/e.md"]);
    expect(collectFolderFiles(TREE, "missing")).toEqual({ files: [], total: 0, truncated: false });
    expect(collectFolderFiles(TREE, "", 3)).toEqual({ files: ["README.md", "docs/a.md", "docs/b.md"], total: 7, truncated: true });

    const big = [dir("big", Array.from({ length: 80 }, (_, i) => file(`big/${String(i).padStart(3, "0")}.md`)))];
    const capped = collectFolderFiles(big, "big");
    expect(FOLDER_READ_CAP).toBe(50);
    expect(capped.files.length).toBe(50);
    expect(capped.files[49]).toBe("big/049.md");
    expect(capped).toMatchObject({ total: 80, truncated: true });
  });
});

describe("two-level outline", () => {
  const docA = "---\ntitle: A\n# not a heading\n---\n# Alpha\n\n## Shared\n\n```\n# code\n```\n\n##### too deep\n";
  const docB = "# Beta\n\n## Shared\n\n### Detail\n";

  test("documents in reading order, headings prefixed per document", () => {
    const outlines: Record<string, ReturnType<typeof extractOutline>> = { "x/a.md": extractOutline(docA), "b.md": extractOutline(docB) };
    const docs = buildContinuousOutline(["x/a.md", "pic.png", "b.md"], (p) => outlines[p]);
    expect(docs.map((d) => [d.index, d.id, d.title])).toEqual([
      [0, "doc-0", "a"],
      [1, "doc-1", "pic.png"],
      [2, "doc-2", "b"],
    ]);
    expect(docs[0]!.headings.map((h) => [h.id, h.text, h.level])).toEqual([
      ["doc-0-h-0", "Alpha", 1],
      ["doc-0-h-1", "Shared", 2],
    ]);
    expect(docs[1]!.headings).toEqual([]);
    expect(docs[2]!.headings.map((h) => h.id)).toEqual(["doc-2-h-0", "doc-2-h-1", "doc-2-h-2"]);
    // Same heading text in two documents never shares an id.
    const ids = docs.flatMap((d) => d.headings.map((h) => h.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("rendered heading ids match the outline ids", () => {
    const rendered = "Lead.\n\n" + docB;
    const html = renderMarkdownSegments(rendered, docHeadingPrefix(2))
      .map((s) => (s.kind === "html" ? s.html : ""))
      .join("");
    expect(html).toContain('id="doc-2-h-0"');
    expect(html).toContain('id="doc-2-h-2"');
    // Unprefixed (single-document) rendering is unchanged.
    expect(renderMarkdownSegments(rendered).map((s) => (s.kind === "html" ? s.html : "")).join("")).toContain('id="h-0"');
  });

  test("filtering keeps matching documents whole and matching headings of others", () => {
    const docs = buildContinuousOutline(["guide/intro.md", "ref.md"], (p) =>
      p === "ref.md" ? extractOutline("# API\n## Intro to auth\n## Errors\n") : extractOutline("# Start\n")
    );
    const byTitle = filterContinuousOutline(docs, "intro");
    expect(byTitle.map((d) => [d.path, d.headings.map((h) => h.text)])).toEqual([
      ["guide/intro.md", ["Start"]],
      ["ref.md", ["Intro to auth"]],
    ]);
    expect(filterContinuousOutline(docs, "guide/").map((d) => d.path)).toEqual(["guide/intro.md"]);
    expect(filterContinuousOutline(docs, "nothing")).toEqual([]);
    expect(filterContinuousOutline(docs, "  ")).toEqual(docs);
  });

  test("scroll-spy picks the section and heading at the reading line", () => {
    const sections = [
      { path: "a.md", top: -900, headings: [{ id: "doc-0-h-0", top: -880 }, { id: "doc-0-h-1", top: -300 }] },
      { path: "b.md", top: 40, headings: [{ id: "doc-1-h-0", top: 90 }, { id: "doc-1-h-1", top: 600 }] },
      { path: "c.md", top: 1400, headings: [] },
    ];
    expect(positionAt(sections, 20)).toEqual({ path: "a.md", headingId: "doc-0-h-1" });
    expect(positionAt(sections, 60)).toEqual({ path: "b.md", headingId: null });
    expect(positionAt(sections, 96)).toEqual({ path: "b.md", headingId: "doc-1-h-0" });
    // Above the first section the first document counts.
    expect(positionAt([{ path: "a.md", top: 200, headings: [] }], 96)).toEqual({ path: "a.md", headingId: null });
    expect(positionAt([], 96)).toBeNull();
  });

  test("names and numbers", () => {
    expect(docOrdinal(0)).toBe("01");
    expect(docOrdinal(11)).toBe("12");
    expect(docSectionId(3)).toBe("doc-3");
    expect(docTitle("a/b/Guide.markdown")).toBe("Guide");
    expect(docTitle("notes.txt")).toBe("notes.txt");
  });
});

describe("continuous reader rendering", () => {
  const stat = (path: string, kind: string, size = 200, isBinary = false): FileStat => ({
    path,
    name: path.split("/").pop()!,
    ext: path.slice(path.lastIndexOf(".")),
    kind,
    size,
    isBinary,
    isDir: false,
  });

  test("file kinds map to the way the stream shows them", () => {
    expect(continuousDocKind(stat("a.md", "markdown"), CONTINUOUS_MAX_TEXT_BYTES)).toBe("markdown");
    expect(continuousDocKind(stat("a.ts", "code"), CONTINUOUS_MAX_TEXT_BYTES)).toBe("text");
    expect(continuousDocKind(stat("a.csv", "table"), CONTINUOUS_MAX_TEXT_BYTES)).toBe("text");
    expect(continuousDocKind(stat("a.png", "image", 5_000_000, true), CONTINUOUS_MAX_TEXT_BYTES)).toBe("image");
    expect(continuousDocKind(stat("a.png", "image", 30_000_000, true), CONTINUOUS_MAX_TEXT_BYTES)).toBe("card");
    expect(continuousDocKind(stat("a.pdf", "pdf", 100, true), CONTINUOUS_MAX_TEXT_BYTES)).toBe("pdf");
    expect(continuousDocKind(stat("a.mp4", "media", 900_000_000, true), CONTINUOUS_MAX_TEXT_BYTES)).toBe("media");
    expect(continuousDocKind(stat("a.html", "html", CONTINUOUS_MAX_TEXT_BYTES * 4), CONTINUOUS_MAX_TEXT_BYTES)).toBe("html");
    expect(continuousDocKind(stat("big.md", "markdown", CONTINUOUS_MAX_TEXT_BYTES + 1), CONTINUOUS_MAX_TEXT_BYTES)).toBe("card");
    expect(continuousDocKind(stat("a.bin", "code", 10, true), CONTINUOUS_MAX_TEXT_BYTES)).toBe("card");
  });

  const noop = () => {};
  const section = (index: number, path: string, doc: ContinuousDoc) =>
    renderToStaticMarkup(
      <ContinuousSection
        index={index}
        path={path}
        doc={doc}
        rootDir="/repo"
        scrollRoot={{ current: null }}
        onOpenFile={noop}
        onRemove={noop}
        onWikiLink={noop}
        onRelativeLink={noop}
        onOpenExternalURL={noop}
        onNotify={noop}
        onImage={noop}
      />
    );

  test("a mixed stream renders every kind, read-only, with unique heading ids", () => {
    const md = section(0, "docs/guide.md", {
      status: "ready",
      kind: "markdown",
      stat: stat("docs/guide.md", "markdown"),
      content: "---\ntags: a\n---\nLead.\n\n# Guide\n\nSee [[Other]] and [next](b.md#part).\n\n![pic](img/p.png)\n\n```ts\nconst x = 1;\n```\n",
    });
    expect(md).toContain('id="doc-0"');
    expect(md).toContain('data-doc-path="docs/guide.md"');
    expect(md).toContain(">01<");
    expect(md).toContain(">guide<");
    expect(md).toContain(">docs<");
    expect(md).toContain('id="doc-0-h-0"');
    expect(md).toContain('class="md-frontmatter"');
    expect(md).toContain('data-wikilink="Other"');
    expect(md).toContain('href="b.md#part"');
    expect(md).toContain('<img src="img/p.png"');
    expect(md).toContain("cb-root"); // Shiki code block

    const second = section(1, "b.md", { status: "ready", kind: "markdown", stat: stat("b.md", "markdown"), content: "Lead.\n\n# Guide\n" });
    expect(second).toContain('id="doc-1-h-0"');
    expect(second).not.toContain('id="doc-0-h-0"');

    const code = section(2, "src/x.ts", { status: "ready", kind: "text", stat: stat("src/x.ts", "code"), content: "export const y = 2;" });
    expect(code).toContain("cb-root");
    expect(code).toContain("export const y");

    const image = section(3, "p.png", { status: "ready", kind: "image", stat: stat("p.png", "image", 10, true), url: "mygo://f/p.png" });
    expect(image).toContain('src="mygo://f/p.png"');
    expect(image).toContain('tabindex="0"');

    const pdf = section(4, "r.pdf", { status: "ready", kind: "card", stat: stat("r.pdf", "pdf", 2048, true) });
    expect(pdf).toContain("cr-doc-card");
    expect(pdf).toContain("PDF 文档");
    expect(pdf).toContain("2.0 KB");

    const big = section(5, "huge.md", { status: "ready", kind: "card", stat: stat("huge.md", "markdown", 5 * 1024 * 1024) });
    expect(big).toContain("文件过大（5.0 MB）");

    const failed = section(6, "lost.md", { status: "error", message: "permission denied" });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("permission denied");

    const loading = section(7, "slow.md", { status: "loading" });
    expect(loading).toContain('role="status"');

    // The stream never offers editing: no editor, inputs or contenteditable.
    for (const html of [md, second, code, image, pdf, big, failed, loading]) {
      expect(html).not.toMatch(/contenteditable|<textarea|<input|cm-editor/);
      expect(html).toContain("cr-doc-remove");
    }
  });

  test("the outline list and the AI focus hint", () => {
    const docs = buildContinuousOutline(["a.md", "b/c.md"], (p) => (p === "a.md" ? extractOutline("# One\n## Two\n") : []));
    const html = renderToStaticMarkup(
      <ContinuousOutlineList docs={docs} filtered={docs} query="" onQueryChange={noop} activeId="doc-0-h-1" activePath="a.md" onJump={noop} />
    );
    expect(html).toContain('data-outline-id="doc:a.md"');
    expect(html).toContain('data-outline-id="doc-0-h-1"');
    expect(html).toContain('aria-current="location"');
    expect(html).toContain(">01<");
    expect(html).toContain(">02<");
    expect(html).toContain("co-doc is-current");
    expect(html).not.toContain("outline-filter-input"); // fewer than six entries

    expect(renderToStaticMarkup(<FocusFilesHint files={["a.md"]} />)).toBe("");
    const hint = renderToStaticMarkup(<FocusFilesHint files={["a.md", "b/c.md"]} />);
    expect(hint).toContain("当前聚焦连贯阅读中的 2 篇文档");
    expect(hint).toContain('aria-expanded="false"');
  });

  test("the file tree marks the selection as one block, without a bar over the files", () => {
    const html = renderToStaticMarkup(
      <FileTree
        rootDir="/repo"
        nodes={TREE}
        expansion={initialTreeExpansion(TREE)}
        onExpansionChange={noop}
        activePath="README.md"
        changedPaths={new Set()}
        inlineCreate={null}
        onSelect={noop}
        onRequestCreate={noop}
        onSubmitInlineCreate={async () => {}}
        onCancelInlineCreate={noop}
        selectedPaths={["docs/a.md", "docs/b.md", "notes/e.md"]}
        onMultiSelect={noop}
        onReadFolder={noop}
      />
    );
    expect(html).not.toContain("tree-multi-bar");
    expect(html).not.toContain("清空多选");
    expect(html.match(/is-multi-selected/g)?.length).toBe(3);
    expect(html.match(/joins-above/g)?.length).toBe(1);
    expect(html.match(/joins-below/g)?.length).toBe(1);
    // The single-file highlight steps back while several files are selected.
    expect(html).not.toMatch(/tree-file-row active/);

    const single = renderToStaticMarkup(
      <FileTree rootDir="/repo" nodes={TREE} expansion={initialTreeExpansion(TREE)} onExpansionChange={noop} activePath="README.md" changedPaths={new Set()} inlineCreate={null} onSelect={noop}
        onRequestCreate={noop} onSubmitInlineCreate={async () => {}} onCancelInlineCreate={noop} selectedPaths={[]} />
    );
    expect(single).not.toContain("is-multi-selected");
    expect(single).toMatch(/tree-file-row active/);
  });
});
