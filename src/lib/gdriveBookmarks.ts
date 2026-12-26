import { tr } from "../i18n";
import type { GDriveSidebarState } from "../mygo";

/**
 * A Google Drive file bookmark lives in the same per-worktree bookmark list
 * and folders as local files and Notion pages, stored as `gdrive:<fileId>`.
 * Google Drive IDs are case-sensitive, so canonicalGDriveId preserves case.
 */
export const GDRIVE_BOOKMARK_PREFIX = "gdrive:";

const ID = /^[A-Za-z0-9_-]{10,128}$/;

/** Validates a case-sensitive Google Drive file ID, or returns null. */
export function canonicalGDriveId(raw: string | null | undefined): string | null {
  const id = (raw ?? "").trim();
  return ID.test(id) ? id : null;
}

/** Bookmark key for a Google Drive file, or "" for an invalid ID. */
export function gdriveBookmarkKey(fileId: string): string {
  const id = canonicalGDriveId(fileId);
  return id ? GDRIVE_BOOKMARK_PREFIX + id : "";
}

/** Extracts the Google Drive file ID from a bookmark key, or null. */
export function parseGDriveBookmark(key: string): string | null {
  if (!key.startsWith(GDRIVE_BOOKMARK_PREFIX)) return null;
  const id = key.slice(GDRIVE_BOOKMARK_PREFIX.length);
  return ID.test(id) ? id : null;
}

export interface CachedGDriveTitle {
  title: string;
  scope?: string;
}

export type GDriveBookmarkStatus = "ok" | "disconnected" | "other-account" | "inaccessible";

export interface GDriveBookmarkInfo {
  id: string;
  title: string;
  status: GDriveBookmarkStatus;
  hint: string;
}

export function describeGDriveBookmark(
  id: string,
  sidebar: GDriveSidebarState | null | undefined,
  cached: CachedGDriveTitle | null | undefined
): GDriveBookmarkInfo {
  const node = sidebar?.nodes?.[id];
  const title = node?.title?.trim() || cached?.title?.trim() || tr("Google Drive 文件");
  let status: GDriveBookmarkStatus = "ok";
  if (!sidebar?.connected) status = "disconnected";
  else if (node?.inaccessible) status = "inaccessible";
  else if (!node && cached?.scope && sidebar.scopeKey && cached.scope !== sidebar.scopeKey) status = "other-account";
  const hint =
    status === "disconnected"
      ? tr("Google Drive · 未连接")
      : status === "inaccessible"
        ? tr("Google Drive · 无法访问")
        : status === "other-account"
          ? tr("Google Drive · 可能来自其他账号")
          : sidebar?.accountLabel
            ? `Google Drive · ${sidebar.accountLabel}`
            : "Google Drive";
  return { id, title, status, hint };
}

export function gdriveBookmarkProblem(info: GDriveBookmarkInfo): string {
  switch (info.status) {
    case "disconnected":
      return tr("Google Drive 未连接，无法打开「{0}」。请先在数据源设置中连接。", info.title);
    case "inaccessible":
      return tr("「{0}」已无法访问：它可能已被删除、移至回收站，或不再授权给当前连接。", info.title);
    default:
      return "";
  }
}

export interface LoadedGDriveFile {
  id: string;
  title: string;
  kind: string;
}

export function gdriveTopbarBookmark(
  id: string | null | undefined,
  rootDir: string,
  sidebar: GDriveSidebarState | null | undefined,
  loaded: LoadedGDriveFile | null | undefined,
  cached: CachedGDriveTitle | null | undefined
): { title: string } | null {
  const fileId = canonicalGDriveId(id);
  if (!rootDir || !fileId) return null;
  const node = sidebar?.nodes?.[fileId];
  const file = loaded && canonicalGDriveId(loaded.id) === fileId ? loaded : null;
  if (node?.kind === "folder" || file?.kind === "folder") return null;
  return { title: file?.title?.trim() || node?.title?.trim() || cached?.title?.trim() || "" };
}
