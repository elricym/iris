import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BookmarkSection } from "../src/components/BookmarkSection";
import { setLocale } from "../src/i18n";
import type { BookmarkFolder } from "../src/lib/reading";

afterEach(() => setLocale("zh-CN"));

const render = (bookmarks: string[], folders: BookmarkFolder[], open = true) => renderToStaticMarkup(
  <BookmarkSection root="main" bookmarks={bookmarks} folders={folders} activePath="" dropTarget={null} open={open}
    onOpenChange={() => {}} onSelect={() => {}} onBookmarkPointerDown={() => {}} onRemove={() => {}} onChanged={() => {}} />
);

test("filed bookmarks appear once, inside their folder, before unfiled ones", () => {
  const html = render(["docs/a.md", "b.md"], [{ name: "设计", paths: ["b.md"] }]);
  expect(html.match(/title="b\.md"/g)).toHaveLength(1);
  expect(html.indexOf('title="设计"')).toBeLessThan(html.indexOf('title="b.md"'));
  expect(html.indexOf('title="b.md"')).toBeLessThan(html.indexOf('title="docs/a.md"'));
});

test("collapsed folders hide their bookmarks and empty folders stay reachable", () => {
  const collapsed = render(["b.md"], [{ name: "设计", paths: ["b.md"], collapsed: true }]);
  expect(collapsed).toContain('title="设计"');
  expect(collapsed).not.toContain('title="b.md"');
  setLocale("en");
  expect(render([], [{ name: "Specs", paths: [] }])).toContain("No bookmarks");
  expect(render([], [])).toBe("");
  expect(render(["b.md"], [], false)).not.toContain('title="b.md"');
});
