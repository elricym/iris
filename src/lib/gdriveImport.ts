import { tr } from "../i18n";
import type { GDriveImportRequest, GDriveImportResult } from "../mygo";
import type { ImportConflict } from "./notionImport";
import type { NoticeLevel } from "./notify";

export interface GDriveImportTarget {
  id: string;
  kind: "folder" | "doc" | "sheet" | "slide" | "file";
  title: string;
  extension?: string;
}

export interface GDriveImportForm {
  targetDir: string;
  includeChildren: boolean;
  frontmatter: boolean;
  downloadImages: boolean;
  conflict: ImportConflict;
}

export const DEFAULT_GDRIVE_IMPORT_DIR = "gdrive";

export function defaultGDriveImportForm(): GDriveImportForm {
  return {
    targetDir: DEFAULT_GDRIVE_IMPORT_DIR,
    includeChildren: false,
    frontmatter: true,
    downloadImages: true,
    conflict: "rename",
  };
}

export function gdriveImportRequest(target: GDriveImportTarget, form: GDriveImportForm, dir: string): GDriveImportRequest {
  return {
    id: target.id,
    targetDir: dir,
    includeChildren: target.kind === "folder" && form.includeChildren,
    frontmatter: form.frontmatter,
    downloadImages: form.downloadImages,
    conflict: form.conflict,
  };
}

export function gdriveImportPreviewPath(target: GDriveImportTarget, dir: string): string {
  const base = dir ? `${dir}/` : "";
  const name = target.title.trim() || tr("无标题");
  switch (target.kind) {
    case "folder":
      return `${base}${name}/…`;
    case "doc":
      return `${base}${name}.md`;
    case "sheet":
      return `${base}${name}.csv`;
    case "slide":
      return `${base}${name}.pdf`;
    default: {
      const ext = target.extension ?? "";
      if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) return `${base}${name}${ext}`;
      return `${base}${name}`;
    }
  }
}

export function gdriveImportSummary(result: GDriveImportResult, draftTitle?: string): { message: string; level: NoticeLevel } {
  const parts: string[] = [
    draftTitle
      ? tr("已在新草稿「{0}」中导入 {1} 个 Google Drive 文件", draftTitle, result.items)
      : tr("已导入 {0} 个 Google Drive 文件", result.items),
  ];
  if (result.imagesLocalized > 0) parts.push(tr("本地化 {0} 张图片", result.imagesLocalized));
  if (result.imagesFailed > 0) parts.push(tr("{0} 张图片保留原链接", result.imagesFailed));
  if (result.renamed > 0) parts.push(tr("{0} 个文件因重名已改名", result.renamed));
  if (result.overwritten > 0) parts.push(tr("覆盖 {0} 个已有文件", result.overwritten));
  if (result.skipped.length > 0) parts.push(tr("跳过 {0} 项", result.skipped.length));
  let message = parts.join(tr("，"));
  const notes = [...result.warnings, ...result.skipped].slice(0, 3);
  if (notes.length > 0) message += `\n${notes.join("\n")}`;
  const level: NoticeLevel =
    result.truncated || result.imagesFailed > 0 || result.skipped.length > 0 || result.warnings.length > 0 ? "warning" : "success";
  return { message, level };
}
