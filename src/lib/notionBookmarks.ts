import { tr } from "../i18n";
import type { NotionSidebarState } from "../mygo";

/**
 * A Notion page bookmark lives in the same per-worktree bookmark list as file
 * bookmarks, as `notion:<32 hex id>`. Files are relative paths, so the prefix
 * plus a canonical id never collides with one, and every folder operation
 * (file into a folder, rename, delete) works on it unchanged.
 */
export const NOTION_BOOKMARK_PREFIX = "notion:";

const ID = /^[0-9a-f]{32}$/;

/** The canonical (dashless, lower-case) id, or null when raw is not a page id. */
export function canonicalNotionId(raw: string | null | undefined): string | null {
  const id = (raw ?? "").trim().replace(/-/g, "").toLowerCase();
  return ID.test(id) ? id : null;
}

/** The bookmark key of a Notion page; "" for an invalid id. */
export function notionBookmarkKey(pageId: string): string {
  const id = canonicalNotionId(pageId);
  return id ? NOTION_BOOKMARK_PREFIX + id : "";
}

/** The page id of a Notion bookmark key, or null for a file bookmark. */
export function parseNotionBookmark(key: string): string | null {
  if (!key.startsWith(NOTION_BOOKMARK_PREFIX)) return null;
  const id = key.slice(NOTION_BOOKMARK_PREFIX.length);
  return ID.test(id) ? id : null;
}

/** The last known title of a page (and the connection it was seen under). */
export interface CachedNotionTitle {
  title: string;
  /** The sidebar scope key (an opaque hash of the connection). */
  scope?: string;
}

/**
 * Why a Notion bookmark cannot be opened right now:
 * - "disconnected": Notion is not connected;
 * - "other-account": it was saved under another Notion connection;
 * - "inaccessible": the page was deleted or is no longer shared.
 */
export type NotionBookmarkStatus = "ok" | "disconnected" | "other-account" | "inaccessible";

export interface NotionBookmarkInfo {
  id: string;
  /** Never the raw id: the sidebar title, the remembered one, or a placeholder. */
  title: string;
  status: NotionBookmarkStatus;
  /** Shown under the title and in the tooltip. */
  hint: string;
}

/** How a Notion bookmark renders and whether it can open. */
export function describeNotionBookmark(id: string, sidebar: NotionSidebarState | null | undefined, cached: CachedNotionTitle | null | undefined): NotionBookmarkInfo {
  const node = sidebar?.nodes?.[id];
  const title = node?.title?.trim() || cached?.title?.trim() || tr("Notion 页面");
  let status: NotionBookmarkStatus = "ok";
  if (!sidebar?.connected) status = "disconnected";
  else if (node?.inaccessible) status = "inaccessible";
  else if (!node && cached?.scope && sidebar.scopeKey && cached.scope !== sidebar.scopeKey) status = "other-account";
  const hint =
    status === "disconnected"
      ? tr("Notion · 未连接")
      : status === "inaccessible"
        ? tr("Notion · 无法访问")
        : status === "other-account"
          ? tr("Notion · 可能来自其他账号")
          : sidebar?.workspaceName
            ? `Notion · ${sidebar.workspaceName}`
            : "Notion";
  return { id, title, status, hint };
}

/**
 * The message for a bookmark that cannot open, or "" when it can. A bookmark
 * saved under another connection is still tried: a new sign-in to the same
 * account changes the scope too, and the reader explains a failed read.
 */
export function notionBookmarkProblem(info: NotionBookmarkInfo): string {
  switch (info.status) {
    case "disconnected":
      return tr("Notion 未连接，无法打开「{0}」。请先在 Notion 设置中连接。", info.title);
    case "inaccessible":
      return tr("「{0}」已无法访问：它可能已被删除，或不再共享给当前 Notion 连接。", info.title);
    default:
      return "";
  }
}

/** The Notion page the reader last loaded (its freshest title and kind). */
export interface LoadedNotionPage {
  id: string;
  title: string;
  kind: string;
}

/**
 * Whether the top bar shows a bookmark button for the open Notion page, and
 * the title to remember with the bookmark: only with a knowledge base open
 * (bookmarks belong to a worktree) and never for a database. The title is the
 * loaded page's, else the sidebar's, else the last remembered one; "" when
 * none is known (no placeholder is ever remembered as a title).
 */
export function notionTopbarBookmark(
  id: string | null | undefined,
  rootDir: string,
  sidebar: NotionSidebarState | null | undefined,
  loaded: LoadedNotionPage | null | undefined,
  cached: CachedNotionTitle | null | undefined,
): { title: string } | null {
  const pageId = canonicalNotionId(id);
  if (!rootDir || !pageId) return null;
  const node = sidebar?.nodes?.[id!] ?? sidebar?.nodes?.[pageId];
  const page = loaded && canonicalNotionId(loaded.id) === pageId ? loaded : null;
  if (node?.kind === "database" || page?.kind === "database") return null;
  return { title: page?.title?.trim() || node?.title?.trim() || cached?.title?.trim() || "" };
}
