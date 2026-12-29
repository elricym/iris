import type { App } from "nsh/test";
export async function verifyEditor(app: App) {
  const wait = async (id: string) => app.waitFor("id:" + id, { timeout: 9000 });
  const gone = async (id: string) => app.waitFor("id:" + id, { state: "gone", timeout: 9000 });
  const press = async (s: string) => {
    await wait(s);
    await app.press("id:" + s);
  };
  const has = (t: string) => app.texts().some((x) => x.includes(t));
  const check = (ok: boolean, m: string) => {
    if (!ok) throw Error(m + " " + app.texts().slice(-24));
  };
  await app.setViewport(1280, 820);
  await app.waitUntil(() => app.enabled("id:demo"));
  await press("settings");
  await press("lang-en");
  await app.keyboard.press("escape");
  await press("demo");
  await wait("edit");
  // A real, disposable checkout. Switch the same editor through live and
  // source modes. Exercise native input, decorations, selection and disk saves.
  const key = (keys: string) => app.keyboard.press(keys);
  const roadmap = "file:Planning/Product roadmap.md";
  const readme = "file:README.md";
  await app.waitFor("id:reader-block-0");
  const sampleLine =
    "text:Use this sample workspace to explore direct editing, isolated drafts and AI-assisted review.";
  const beforeDrag = app.layout(sampleLine)!;
  await app.drag(sampleLine, { x: 95 });
  await wait("selection-toolbar");
  const bubble = app.layout("id:selection-toolbar")!;
  check(app.layout(sampleLine)?.y === beforeDrag.y, "Reader selection must not move the document");
  check(
    bubble.y + bubble.height <= beforeDrag.y && bubble.x >= 0 && bubble.x + bubble.width <= 1280,
    "Place actions above the selection"
  );
  await press("selection-copy");
  const copied = app.clipboard()?.trim();
  check(!!copied && sampleLine.includes(copied), "Reader selection survived pressing Copy");
  await press("format-bold");
  await wait("editor");
  await app.waitUntil(() => has("**" + copied + "**"));
  await key("mod+z");
  await app.waitFor(sampleLine);
  await app.drag(sampleLine, { x: 95 });
  await wait("selection-toolbar");
  await press("format-italic");
  await app.waitUntil(() => app.texts().some((x) => x.startsWith("Use this") && x.includes("*")));
  await key("mod+z");
  await app.waitFor(sampleLine);
  await key("right");
  await gone("selection-toolbar");
  await key("mod+up");
  await key("mod+shift+right");
  await wait("selection-toolbar");
  await key("escape");
  await gone("selection-toolbar");
  check(app.shows("id:editor"), "Dismissing the selection keeps the editor open");
  await press("read");
  await app.waitFor("id:reader-block-0");
  for (let i = 0; i < 2; i++) await app.press("id:reader-block-0", { position: { x: 61, y: 51 } });
  await wait("editor");
  await key("escape");
  await gone("editor");
  await press(roadmap);
  await press("edit");
  await app.waitUntil(() => has("☑"));
  const checked = () => app.texts().filter((s) => s === "☑").length;
  const before = checked();
  await app.press("text:☑ >> nth=0");
  await app.waitUntil(() => checked() === before - 1 && app.texts().filter((s) => s === "☐").length === 4);
  await key("mod+z");
  await key("mod+up");
  await app.waitUntil(() => checked() === before);
  await key("mod+shift+z");
  await key("mod+up");
  await app.waitUntil(() => checked() === before - 1 && app.texts().filter((s) => s === "☐").length === 4);
  await app.compose("id:editor", "拼音输入");
  await app.compose("id:editor", "");
  check(!has("拼音输入"), "Uncommitted composition survived cancel");
  await key("mod+a");
  const sample = [
    "---",
    "title: Aurora",
    "tags: [Iris]",
    "---",
    "",
    "# Aurora",
    "",
    "Brief **bold** and *italic* with ~~old~~ and `const x`.",
    "",
    "## Second",
    "",
    "> Quote",
    "- [ ] Todo",
    "",
    "[Home](README.md)",
    "",
    '```ts title="main.ts"',
    "const x = 8",
    "```",
    "",
    "最后一行😀",
  ].join("\n");
  await app.paste("id:editor", { text: sample });
  await app.waitUntil(() => has("title: Aurora · tags: [Iris]"));
  check(!app.texts().includes("tags: [Iris]"), "Fold metadata only once");
  check(has("TypeScript") && has("☐"), "Native fenced block and task");
  await key("mod+up");
  await app.waitUntil(() => app.texts().includes("tags: [Iris]"));
  await key("mod+down");
  await key("mod+shift+left");
  await press("format-block");
  await app.chooseMenuItem("Heading 3");
  await app.waitUntil(() => has("### 最后一行"));
  await key("mod+z");
  await key("mod+down");
  await key("mod+shift+left");
  await press("selection-highlight");
  await press("selection-ai");
  await app.waitUntil(() => !!app.value("id:instruction")?.includes("最后一行😀"));
  check(!app.enabled("id:send"), "Quoting text must not start an agent");
  await press("close-panel");
  // A click outside the popup dismisses it, selecting again brings it back.
  await gone("selection-toolbar");
  await key("mod+up");
  await key("mod+down");
  await key("mod+shift+left");
  await wait("selection-toolbar");
  await press("selection-history");
  await wait("history-line");
  await press("close-panel");
  await key("mod+b");
  await app.waitUntil(() => has("**最后一行😀**"));
  await key("mod+i");
  await app.waitUntil(() => has("***最后一行😀***"));
  await key("mod+shift+k");
  await wait("prompt-input");
  await app.type("id:prompt-input", "https://example.invalid/note");
  await press("confirm");
  await gone("question");
  await app.waitUntil(() => has("[最后一行😀](<https://example.invalid/note>)"));
  await key("mod+f");
  await wait("find-input");
  check(app.value("id:find-input") === "最后一行😀", "Find prefill");
  await press("find-case");
  await key("escape");
  await gone("find-input");
  await press("source");
  await app.waitUntil(() => has("**bold**"));
  await press("edit");
  await app.waitUntil(() => !has("**bold**"));
  await press(readme);
  await press(roadmap);
  await press("edit");
  await key("mod+down");
  await app.waitUntil(() => has("[最后一行😀](<https://example.invalid/note>)"));
  await key("mod+up");
  await key("mod+down");
  await press("panel");
  await press("tab-notes");
  await app.waitUntil(() => app.texts().some((s) => s === "最后一行😀"));
  await press("close-panel");
  await app.press("text:Home");
  await app.waitUntil(() => has("Welcome to Iris"));
  await press("edit");
  await key("mod+a");
  const image =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await app.paste("id:editor", {
    text: "# Image test\n\n![icon](" + image + ")\n\n![external](https://example.invalid/never-request.png)\n\nEnd",
  });
  await wait("inline-image");
  await wait("load-external-image");
  await press("inline-image");
  await app.waitUntil(() => has("![icon]"));
  await key("mod+a");
  const longDoc = "## Heading\n\n中文😀 **bold** and `code`\n\n".repeat(700) + "End of file";
  await app.paste("id:editor", { text: longDoc });
  await key("mod+down");
  await app.type("id:editor", "!");
  await key("mod+s");
  await press("read");
  await app.waitUntil(() => has("End of file!"), { timeout: 8000 });
  await press("edit");
  await app.waitUntil(() => has("End of file!"), { timeout: 8000 });
  await app.setViewport(860, 640);
  await press("split");
  check(app.count("id:editor") === 1 && !app.shows("id:preview-side"), "Keep the native editor in its pane");
  await press("split");
  console.log(
    "Live Markdown, metadata, task toggle, Undo/Redo, Unicode, formatting, AI quote, links, saving and find passed"
  );
}
