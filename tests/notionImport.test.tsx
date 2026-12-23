import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { FileNode, ImportResult } from "../src/mygo";
import { setLocale } from "../src/i18n";
import { NotionImportDialog } from "../src/components/NotionImportDialog";
import {
  defaultImportForm,
  importPreviewPath,
  importRequest,
  importSummary,
  normalizeImportDir,
  repoFolders,
  type NotionImportTarget,
} from "../src/lib/notionImport";

afterEach(() => setLocale("zh-CN"));

const page: NotionImportTarget = { id: "a".repeat(32), kind: "page", title: "Roadmap", hasChildren: true };
const database: NotionImportTarget = { id: "b".repeat(32), kind: "database", title: "Tasks", hasChildren: true };

test("the target folder is relative, clean, and never escapes the repository", () => {
  expect(normalizeImportDir("")).toEqual({ dir: "", error: null });
  expect(normalizeImportDir(" notion/ ")).toEqual({ dir: "notion", error: null });
  expect(normalizeImportDir("./docs//imports/")).toEqual({ dir: "docs/imports", error: null });
  expect(normalizeImportDir("docs\\imports")).toEqual({ dir: "docs/imports", error: null });
  for (const bad of ["/etc", "~/notes", "C:\\notes", "../outside", "docs/../../x", ".git", "a/.GIT/b", "a\u0000b"]) {
    expect(normalizeImportDir(bad).error).not.toBeNull();
  }
});

test("defaults: frontmatter and local images on, rename on conflict, no subpages", () => {
  const form = defaultImportForm();
  expect(form).toEqual({ targetDir: "notion", includeChildren: false, frontmatter: true, downloadImages: true, conflict: "rename" });
  expect(importRequest(page, { ...form, includeChildren: true }, "notion")).toEqual({
    id: page.id,
    targetDir: "notion",
    includeChildren: true,
    frontmatter: true,
    downloadImages: true,
    conflict: "rename",
  });
  // Subpages only apply to pages: a database imports its entries.
  expect(importRequest(database, { ...form, includeChildren: true, conflict: "overwrite" }, "").includeChildren).toBe(false);
  expect(importPreviewPath(page, "notion")).toBe("notion/Roadmap.md");
  expect(importPreviewPath(database, "")).toBe("Tasks/…");
});

test("quick picks list the repository's folders, not files or hidden folders", () => {
  const tree: FileNode[] = [
    { name: ".github", path: ".github", isDir: true, isMd: false, children: [] },
    { name: "docs", path: "docs", isDir: true, isMd: false, children: [{ name: "specs", path: "docs/specs", isDir: true, isMd: false }, { name: "a.md", path: "docs/a.md", isDir: false, isMd: true }] },
    { name: "README.md", path: "README.md", isDir: false, isMd: true },
  ];
  expect(repoFolders(tree)).toEqual(["docs", "docs/specs"]);
  expect(repoFolders(tree, 1)).toEqual(["docs"]);
});

const result = (extra: Partial<ImportResult> = {}): ImportResult => ({
  title: "Roadmap",
  kind: "page",
  mainPath: "notion/Roadmap.md",
  files: ["notion/Roadmap.md"],
  assets: [],
  pages: 1,
  imagesLocalized: 0,
  imagesFailed: 0,
  renamed: 0,
  overwritten: 0,
  skipped: [],
  warnings: [],
  truncated: false,
  ...extra,
});

test("the toast says how many pages and images were imported, and what went wrong", () => {
  expect(importSummary(result())).toEqual({ message: "已导入 1 篇 Notion 页面", level: "success" });
  const busy = importSummary(result({ pages: 12, imagesLocalized: 4, imagesFailed: 1, renamed: 2, truncated: true, warnings: ["已达到上限"], skipped: ["「A」无法访问，已跳过"] }), "导入 Notion：Roadmap");
  expect(busy.level).toBe("warning");
  expect(busy.message).toContain("已在新草稿「导入 Notion：Roadmap」中导入 12 篇 Notion 页面");
  expect(busy.message).toContain("本地化 4 张图片");
  expect(busy.message).toContain("1 张图片保留原链接");
  expect(busy.message).toContain("已达到上限");
  setLocale("en");
  expect(importSummary(result({ pages: 2, imagesLocalized: 1 })).message).toBe("Imported 2 Notion pages, 1 image saved locally");
});

const renderDialog = (props: Partial<Parameters<typeof NotionImportDialog>[0]> = {}) =>
  renderToStaticMarkup(
    <NotionImportDialog target={page} folders={["docs", "notion"]} destination="将导入到当前草稿「Spec」。" busy={false} onClose={() => {}} onSubmit={() => {}} {...props} />
  );

test("the import dialog offers the target folder, options and conflict policy", () => {
  const html = renderDialog();
  expect(html).toContain("导入到仓库");
  expect(html).toContain('value="notion"');
  expect(html).toContain("将写入：notion/Roadmap.md");
  expect(html).toContain("同时导入子页面");
  expect(html).toContain("保留来源信息（frontmatter）");
  expect(html).toContain("下载图片到本地 assets/ 文件夹");
  expect(html).toContain("自动改名（不覆盖）");
  expect(html).toContain("将导入到当前草稿「Spec」。");
  // Defaults: frontmatter, images and "rename" are checked, subpages are not.
  expect(html.match(/type="checkbox" checked=""/g)).toHaveLength(2);
  expect(html.match(/type="radio"[^>]*checked=""/g)).toHaveLength(1);
  // Quick picks: notion (active), the root, then the repository's folders.
  expect(html).toMatch(/class="ni-pick is-active" aria-pressed="true"[^>]*>notion</);
  expect(html).toContain(">根目录<");
  expect(html).toContain(">docs<");
  expect(html).not.toMatch(/disabled="" title=""/);

  const db = renderDialog({ target: database });
  expect(db).toContain("导入数据库条目到仓库");
  expect(db).not.toContain("同时导入子页面");
  expect(db).toContain("数据库本身不会导入为页面");
  expect(db).toContain("将写入：notion/Tasks/…");

  expect(renderDialog({ target: null })).toBe("");
});

test("the import dialog is blocked without a knowledge base and while importing", () => {
  const blocked = renderDialog({ blockedReason: "请先打开一个本地知识库" });
  expect(blocked).toContain('role="alert">请先打开一个本地知识库');
  expect(blocked).toMatch(/class="btn btn-primary" disabled="" title="请先打开一个本地知识库"/);
  const busy = renderDialog({ busy: true });
  expect(busy).toContain("正在导入…");
  expect(busy).toMatch(/<fieldset class="ni-options" disabled="">/);
});
