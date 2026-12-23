import { tr } from "../i18n";
import type { FileNode, ImportRequest, ImportResult } from "../mygo";
import type { NoticeLevel } from "./notify";

/** What the import dialog imports: a page (optionally with subpages) or a database's entries. */
export interface NotionImportTarget {
  id: string;
  kind: "page" | "database";
  title: string;
  /** The page has (or may have) subpages: offers "include subpages". */
  hasChildren: boolean;
}

export type ImportConflict = "rename" | "overwrite";

export interface NotionImportForm {
  targetDir: string;
  includeChildren: boolean;
  frontmatter: boolean;
  downloadImages: boolean;
  conflict: ImportConflict;
}

export const DEFAULT_IMPORT_DIR = "notion";

export function defaultImportForm(): NotionImportForm {
  return { targetDir: DEFAULT_IMPORT_DIR, includeChildren: false, frontmatter: true, downloadImages: true, conflict: "rename" };
}

/**
 * The target folder relative to the repository root ("" is the root), as
 * the backend expects it; mirrors its checks so mistakes show in the form.
 */
export function normalizeImportDir(raw: string): { dir: string; error: string | null } {
  const s = raw.trim().replace(/\\/g, "/");
  if (s.startsWith("/") || s.startsWith("~") || /^[A-Za-z]:/.test(s)) return { dir: "", error: tr("请填写仓库内的相对路径") };
  const parts: string[] = [];
  for (const raw of s.split("/")) {
    const seg = raw.trim();
    if (!seg || seg === ".") continue;
    if (seg === "..") return { dir: "", error: tr("路径中不能包含 ..") };
    if (seg.toLowerCase() === ".git") return { dir: "", error: tr("不能导入到 .git 目录") };
    if (/[\u0000-\u001f\u007f]/.test(seg)) return { dir: "", error: tr("目标目录包含无效字符") };
    parts.push(seg);
  }
  return { dir: parts.join("/"), error: null };
}

/** The repository's folders (relative paths, tree order), for quick picks. */
export function repoFolders(files: readonly FileNode[], limit = 200): string[] {
  const out: string[] = [];
  const visit = (nodes: readonly FileNode[]) => {
    for (const n of nodes) {
      if (out.length >= limit) return;
      if (!n.isDir || n.name.startsWith(".")) continue;
      out.push(n.path);
      if (n.children) visit(n.children);
    }
  };
  visit(files);
  return out;
}

/** The backend request for a form. */
export function importRequest(target: NotionImportTarget, form: NotionImportForm, dir: string): ImportRequest {
  return {
    id: target.id,
    targetDir: dir,
    includeChildren: target.kind === "page" && form.includeChildren,
    frontmatter: form.frontmatter,
    downloadImages: form.downloadImages,
    conflict: form.conflict,
  };
}

/** Where the files land, for the dialog's preview line. */
export function importPreviewPath(target: NotionImportTarget, dir: string): string {
  const base = dir ? `${dir}/` : "";
  const name = target.title.trim() || tr("无标题");
  return target.kind === "database" ? `${base}${name}/…` : `${base}${name}.md`;
}

/** The toast after an import: what was written, plus images and warnings. */
export function importSummary(result: ImportResult, draftTitle?: string): { message: string; level: NoticeLevel } {
  const parts: string[] = [
    draftTitle
      ? tr("已在新草稿「{0}」中导入 {1} 篇 Notion 页面", draftTitle, result.pages)
      : tr("已导入 {0} 篇 Notion 页面", result.pages),
  ];
  if (result.imagesLocalized > 0) parts.push(tr("本地化 {0} 张图片", result.imagesLocalized));
  if (result.imagesFailed > 0) parts.push(tr("{0} 张图片保留原链接", result.imagesFailed));
  if (result.renamed > 0) parts.push(tr("{0} 个文件因重名已改名", result.renamed));
  if (result.overwritten > 0) parts.push(tr("覆盖 {0} 个已有文件", result.overwritten));
  if (result.skipped.length > 0) parts.push(tr("跳过 {0} 项", result.skipped.length));
  let message = parts.join(tr("，"));
  const notes = [...result.warnings, ...result.skipped].slice(0, 3);
  if (notes.length > 0) message += `\n${notes.join("\n")}`;
  const level: NoticeLevel = result.truncated || result.imagesFailed > 0 || result.skipped.length > 0 || result.warnings.length > 0 ? "warning" : "success";
  return { message, level };
}
