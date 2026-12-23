import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Bookmark, BookmarkMinus, Download, ExternalLink, RefreshCw } from "lucide-react";
import { AppService, type NotionPage, type NotionSidebarState } from "../mygo";
import { MarkdownReader, type DocumentScrollHandle } from "./MarkdownReader";
import type { Notify } from "../lib/notify";
import { nodeTitle, notionPageId, syncedAgo } from "../lib/notionTree";
import { LatestRequest, isSafeNotionURL, runLatest } from "../lib/sourceSearch";

export interface NotionPageViewProps {
  pageId: string;
  sidebar: NotionSidebarState | null;
  /** Opens another Notion page inside Iris (links between pages). */
  onOpenPage: (id: string) => void;
  /** Opens any other link in the browser. */
  onOpenExternalURL: (url: string) => void;
  onNotify: Notify;
  /**
   * Scrolls to a line of the page's Markdown once it is shown (a search hit
   * in its text). A new `seq` repeats the jump on the same page.
   */
  jump?: { line: number; seq: number } | null;
  /** Shows a back button (the page is open without a knowledge base around it). */
  onClose?: () => void;
  /**
   * The bookmark button (only with a knowledge base: bookmarks belong to a
   * worktree). onToggle gets the page title and the button, to anchor the
   * folder menu after adding.
   */
  bookmark?: { active: boolean; onToggle: (title: string, trigger: HTMLElement) => void };
  /**
   * "导入到仓库". blockedReason disables it with an explanation (no
   * knowledge base open).
   */
  importAction?: { onImport: (title: string, hasChildren: boolean) => void; blockedReason?: string };
  /** A page was read (its title is remembered for bookmarks). */
  onLoaded?: (page: NotionPage) => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A Notion page in the main pane: the locally cached Markdown in Iris's
 * reader, read-only, under a slim bar with its sync time, a refresh button
 * and a link to the page in Notion. Only the latest request for the latest
 * page may land, so switching pages (or leaving) never shows a stale page.
 */
export function NotionPageView({ pageId, sidebar, onOpenPage, onOpenExternalURL, onNotify, jump, onClose, bookmark, importAction, onLoaded }: NotionPageViewProps) {
  useLocale();
  const readerRef = useRef<DocumentScrollHandle>(null);
  const appliedJump = useRef(0);
  const req = useRef(new LatestRequest()).current;
  const [page, setPage] = useState<NotionPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const node = sidebar?.nodes[pageId];
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  const load = useCallback(
    async (force: boolean) => {
      if (force) setRefreshing(true);
      const outcome = await runLatest(req, (signal) => AppService.readNotionPage.with({ signal })(pageId, force));
      if (outcome.status === "stale") return;
      setLoading(false);
      setRefreshing(false);
      setNow(Date.now());
      if (outcome.status === "ok") {
        setPage(outcome.value);
        setError("");
        onLoadedRef.current?.(outcome.value);
        return;
      }
      const text = errorText(outcome.error);
      if (force) onNotify(tr("刷新 Notion 页面失败：{0}", text), "error");
      setError(text);
    },
    [onNotify, pageId, req]
  );

  // A new page starts from a clean slate; leaving voids whatever is in flight.
  useEffect(() => {
    setPage(null);
    setError("");
    setLoading(true);
    setRefreshing(false);
    void load(false);
    return () => req.invalidate();
  }, [pageId, load, req]);

  // The background sync rewrote the cached copy: show the new version. Only a
  // change of the synced version triggers a reload.
  const syncedEdit = node?.cached ? node.lastEditedAt ?? "" : "";
  const latest = useRef({ page, refreshing, load });
  latest.current = { page, refreshing, load };
  useEffect(() => {
    const cur = latest.current;
    if (!cur.page || !syncedEdit || cur.refreshing || syncedEdit === (cur.page.lastEditedAt ?? "")) return;
    void cur.load(false);
  }, [syncedEdit]);

  // Jump to the matched line once the page is rendered.
  const pageReady = Boolean(page);
  useEffect(() => {
    if (!pageReady || !jump || jump.line <= 0 || appliedJump.current === jump.seq) return;
    appliedJump.current = jump.seq;
    const frame = window.requestAnimationFrame(() => readerRef.current?.scrollToLine?.(jump.line));
    return () => window.cancelAnimationFrame(frame);
  }, [pageReady, jump]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const handleLink = useCallback(
    (url: string) => {
      const id = notionPageId(url);
      if (id) onOpenPage(id);
      else onOpenExternalURL(url);
    },
    [onOpenExternalURL, onOpenPage]
  );

  const title = page?.title || nodeTitle(node);
  const url = page?.url || node?.url;
  const syncedAt = page?.syncedAt || node?.syncedAt || "";
  const inaccessible = Boolean(node?.inaccessible);
  // A database never opens here, but an old link could still point to one.
  const isPage = page?.kind !== "database" && node?.kind !== "database";
  const hasChildren = Boolean(node && (!node.childrenLoaded || (node.childIds?.length ?? 0) > 0));

  return (
    <section className="notion-view" aria-label={tr("Notion 页面：{0}", title)}>
      <div className="notion-view-bar">
        {onClose ? (
          <button type="button" className="btn btn-sm btn-ghost notion-view-back" onClick={onClose}>
            <ArrowLeft size={13} aria-hidden="true" />
            {tr("返回")}
          </button>
        ) : null}
        <span className="notion-mark" aria-hidden="true">
          N
        </span>
        <span className="notion-view-meta">
          <strong>Notion</strong>
          <span>{tr("只读缓存")}</span>
          {syncedAt ? <span>{syncedAgo(syncedAt, now)}</span> : null}
        </span>
        <span className="notion-view-spacer" />
        {bookmark && isPage ? (
          <button
            type="button"
            className={`icon-btn bookmark-toggle ${bookmark.active ? "is-active" : ""}`}
            aria-label={tr("书签")}
            aria-pressed={bookmark.active}
            aria-haspopup="menu"
            title={bookmark.active ? tr("取消书签") : tr("添加书签")}
            onClick={(e) => bookmark.onToggle(title, e.currentTarget)}
          >
            <Bookmark size={16} fill={bookmark.active ? "currentColor" : "none"} aria-hidden="true" />
            {bookmark.active && <BookmarkMinus size={16} aria-hidden="true" />}
          </button>
        ) : null}
        {importAction && isPage ? (
          <button
            type="button"
            className="btn btn-sm"
            aria-disabled={Boolean(importAction.blockedReason) || undefined}
            title={importAction.blockedReason || tr("把这个页面导入为仓库中的 Markdown 文件")}
            onClick={() => {
              if (importAction.blockedReason) onNotify(importAction.blockedReason, "info");
              else importAction.onImport(title, hasChildren);
            }}
          >
            <Download size={13} aria-hidden="true" />
            {tr("导入到仓库")}
          </button>
        ) : null}
        <button type="button" className="btn btn-sm" onClick={() => void load(true)} disabled={refreshing || loading} title={tr("从 Notion 重新获取此页面")}>
          <RefreshCw size={13} className={refreshing ? "icon-spin" : ""} aria-hidden="true" />
          {refreshing ? tr("正在刷新…") : tr("刷新页面")}
        </button>
        {isSafeNotionURL(url) ? (
          <button type="button" className="btn btn-sm" onClick={() => void AppService.openExternalURL(url!.trim()).catch(() => {})}>
            <ExternalLink size={13} aria-hidden="true" />
            {tr("在 Notion 中打开")}
          </button>
        ) : null}
      </div>

      {inaccessible && page ? (
        <div className="notice-banner warn notion-view-banner" role="status">
          {tr("此页面已无法访问（已删除或不再共享给当前连接），本地缓存已移除。")}
        </div>
      ) : null}
      {page?.truncated ? (
        <div className="notice-banner notion-view-banner" role="status">
          {tr("Notion 只返回了此页面的部分内容。")}
        </div>
      ) : null}
      {page?.kind === "database" ? (
        <div className="notice-banner notion-view-banner" role="status">
          {tr("数据库条目暂不在 Iris 中展示，请在 Notion 中查看。")}
        </div>
      ) : null}

      <div className="notion-view-body">
        {page ? (
          <MarkdownReader ref={readerRef} key={page.id} content={page.markdown} onWikiLink={() => {}} onOpenExternalURL={handleLink} onRelativeLink={() => {}} />
        ) : loading ? (
          <div className="document-scroll notion-view-status" role="status">
            <RefreshCw size={14} className="icon-spin" aria-hidden="true" />
            {tr("正在读取「{0}」…", title)}
          </div>
        ) : (
          <div className="document-scroll notion-view-status">
            <div className="notice-banner warn" role="alert">
              {error}
            </div>
            <button type="button" className="btn btn-sm" onClick={() => void load(false)}>
              <RefreshCw size={12} aria-hidden="true" />
              {tr("重试")}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
