import { expect, test } from "bun:test";
import { build } from "vite";

// Follow the actual static chunk graph, including shared chunks. Checking
// just the entry's size misses a dependency moved to a modulepreload.
test("the production entry leaves editor, highlighter and closed dialogs on demand", async () => {
  const result = await build({ logLevel: "silent", build: { write: false, reportCompressedSize: false } });
  if (!("output" in result)) throw new Error("Expected a single Vite build");
  const chunks = result.output.filter(item => item.type === "chunk");
  const initial = new Set(chunks.filter(chunk => chunk.isEntry).map(chunk => chunk.fileName));
  expect(initial.size).toBeGreaterThan(0);
  for (const file of initial) {
    const chunk = chunks.find(item => item.fileName === file)!;
    for (const dep of chunk.imports) initial.add(dep);
  }
  const modules = chunks.filter(chunk => initial.has(chunk.fileName)).flatMap(chunk => Object.keys(chunk.modules));
  expect(modules.some(id => id.endsWith("/src/main.tsx"))).toBe(true);
  expect(modules.filter(id => /node_modules\/(?:@codemirror|@lezer|@shikijs|shiki)\//.test(id))).toEqual([]);
  expect(modules.filter(id => /\/(?:MarkdownEditor|CodeViewer|FilePreviewDialog|(?:Notion|GDrive)(?:MountPicker|ImportDialog))\.tsx$/.test(id))).toEqual([]);
}, 30_000);
