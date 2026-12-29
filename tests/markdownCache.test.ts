import { expect, test } from "bun:test";
import { cacheMarkdown, getCachedMarkdown } from "../src/lib/markdownCache";

const html = (text: string) => [{ kind: "html", html: text }];

test("only the exact complete source hits, including edits far from either end", () => {
  const path = ["", "file.md", "/exact"] as const;
  const padding = "文".repeat(150_000);
  const original = padding + "A" + padding;
  const edited = padding + "B" + padding;
  const first = html("A"), second = html("B");
  cacheMarkdown(original, ...path, first);
  expect(getCachedMarkdown(edited, ...path)).toBeUndefined();
  cacheMarkdown(edited, ...path, second);
  expect(getCachedMarkdown(original, ...path)).toBeUndefined();
  expect(getCachedMarkdown(edited, ...path)).toBe(second);
});

test("workspace, relative path and heading prefix are independent even with delimiters", () => {
  const value = html("A");
  cacheMarkdown("A", "doc-1-", "b:c.md", "/a", value);
  expect(getCachedMarkdown("A", "doc-1-", "b:c.md", "/other")).toBeUndefined();
  expect(getCachedMarkdown("A", "doc-1-", "c.md", "/a:b")).toBeUndefined();
  expect(getCachedMarkdown("A", "", "b:c.md", "/a")).toBeUndefined();
  expect(getCachedMarkdown("A", "doc-1-", "b:c.md", "/a")).toBe(value);
});

test("external sources and unscoped previews bypass the cache", () => {
  for (const [path, root] of [[undefined, undefined], ["x.md", ""], [undefined, "/repo"], ["", "/repo"]]) {
    cacheMarkdown("A", "", path, root, html("A"));
    expect(getCachedMarkdown("A", "", path, root)).toBeUndefined();
  }
});

test("missing optional fields do not disable caching", () => {
  const key = ["A", "", "a.md", "/optional"] as const;
  const value = [{ kind: "code", code: "A", info: undefined, title: null }];
  cacheMarkdown(...key, value);
  expect(getCachedMarkdown(...key)).toBe(value);
});

test("the 21st document evicts the least recently used, and a miss does not promote it", () => {
  const put = (i: number) => cacheMarkdown("A", "", i + ".md", "/count", html(String(i)));
  const read = (i: number, text = "A") => getCachedMarkdown(text, "", i + ".md", "/count");
  for (let i = 0; i < 20; i++) put(i);
  expect(read(0)).toEqual(html("0"));
  expect(read(1, "B")).toBeUndefined();
  put(20);
  expect(read(1)).toBeUndefined();
  for (let i = 0; i <= 20; i++) if (i !== 1) expect(read(i)).toEqual(html(String(i)));
});

test("32 MiB counts source and nested output, refunds replacements and skips oversized entries", () => {
  const mib = 1024 * 1024;
  const source = "文".repeat(2 * mib);
  const value = [{ kind: "blockquote", children: html("字".repeat(4 * mib)) }];
  const put = (path: string) => cacheMarkdown(source, "", path, "/bytes", value);
  const read = (path: string) => getCachedMarkdown(source, "", path, "/bytes");
  // About 12 MiB each. Two fit, three do not, even below the document cap.
  put("A");
  put("B");
  put("B");
  expect(read("A")).toBe(value);
  put("C");
  expect(read("B")).toBeUndefined();
  cacheMarkdown(source, "", "huge", "/bytes", html("字".repeat(15 * mib)));
  expect(read("huge")).toBeUndefined();
  expect(read("A")).toBe(value);
  expect(read("C")).toBe(value);
});
