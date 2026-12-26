import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { ArrowLeft, Download, ExternalLink, File, RefreshCw } from "lucide-react";
import { AppService, type FileStat, type GDriveFile, type GDriveSidebarState } from "../mygo";
import { MarkdownReader, type DocumentScrollHandle } from "./MarkdownReader";
import { DocumentFindBar, useDocumentFind, type DocumentFindHandle } from "./DocumentFindBar";
import { RichFileViewer } from "./RichFileViewer";
import type { Notify } from "../lib/notify";
import { syncedAgo } from "../lib/notionTree";
import { gdriveFileIdFromURL, gdriveKindLabel, gdriveNodeTitle } from "../lib/gdriveTree";
import { LatestRequest, isSafeGDriveURL, runLatest } from "../lib/sourceSearch";

export interface GDriveFileViewProps {
  fileId: string;
  sidebar: GDriveSidebarState | null;
  onOpenFile: (id: string) => void;
  onOpenExternalURL: (url: string) => void;
  onNotify: Notify;
  jump?: { line: number; seq: number } | null;
  onClose?: () => void;
  importAction?: { onImport: (title: string, kind: GDriveFile["kind"], ext?: string) => void; blockedReason?: string };
  onLoaded?: (file: GDriveFile) => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function fileStatFromGDrive(file: GDriveFile): FileStat {
  const kindMap: Record<string, string> = {
    csv: "table",
    code: "code",
    pdf: "pdf",
    image: "image",
    media: "media",
    html: "html",
    markdown: "markdown",
  };
  const ext = file.extension || (file.renderMode === "csv" ? ".csv" : file.renderMode === "pdf" ? ".pdf" : ".txt");
  const name = file.title || tr("无标题");
  return {
    path: name.toLowerCase().endsWith(ext.toLowerCase()) ? name : name + ext,
    name,
    ext,
    size: file.size ?? 0,
    isDir: false,
    isBinary: file.renderMode === "pdf" || file.renderMode === "image" || file.renderMode === "media",
    kind: kindMap[file.renderMode] ?? "binary",
  };
}

/**
 * Read-only viewer for a mounted Google Drive file:
 *  - Google Docs / .md → MarkdownReader (with jump-to-line & internal Drive links)
 *  - Google Sheets (CSV), Google Slides (PDF), uploaded PDF/image/media/HTML/code → RichFileViewer
 *  - Unsupported / oversized files → clean metadata card with Open in Drive & Import actions
 */
export const GDriveFileView = React.forwardRef<DocumentFindHandle, GDriveFileViewProps>(function GDriveFileView(
  {
    fileId,
    sidebar,
    onOpenFile,
    onOpenExternalURL,
    onNotify,
    jump,
    onClose,
    importAction,
    onLoaded,
  },
  ref
) {
  useLocale();
  const bodyRef = useRef<HTMLDivElement>(null);
  const readerRef = useRef<DocumentScrollHandle>(null);
  const appliedJump = useRef(0);
  const req = useRef(new LatestRequest()).current;
  const [file, setFile] = useState<GDriveFile | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const node = sidebar?.nodes[fileId];
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  const findEnabled = Boolean(file && (file.renderMode === "markdown" || file.renderMode === "csv" || file.renderMode === "code"));
  const find = useDocumentFind({
    containerRef: bodyRef,
    contentKey: file ? `${file.id}:${file.syncedAt ?? ""}:${(file.content ?? "").length}` : "",
    scopeKey: file?.id ?? "",
    enabled: findEnabled,
  });

  useImperativeHandle(
    ref,
    () => ({
      openFind: find.openFind,
      findStep: find.step,
      closeFind: find.closeFind,
      isFindOpen: find.isOpen,
    }),
    [find.closeFind, find.isOpen, find.openFind, find.step]
  );

  const load = useCallback(
    async (force: boolean) => {
      if (force) setRefreshing(true);
      const outcome = await runLatest(req, (signal) => AppService.readGDriveFile.with({ signal })(fileId, force));
      if (outcome.status === "stale") return;
      setLoading(false);
      setRefreshing(false);
      setNow(Date.now());
      if (outcome.status === "ok") {
        setFile(outcome.value);
        setError("");
        onLoadedRef.current?.(outcome.value);
        return;
      }
      const text = errorText(outcome.error);
      if (force) onNotify(tr("刷新 Google Drive 文件失败：{0}", text), "error");
      setError(text);
    },
    [fileId, onNotify, req]
  );

  useEffect(() => {
    setFile(null);
    setError("");
    setLoading(true);
    setRefreshing(false);
    void load(false);
    return () => req.invalidate();
  }, [fileId, load, req]);

  const syncedEdit = node?.cached ? node.lastEditedAt ?? "" : "";
  const latest = useRef({ file, refreshing, load });
  latest.current = { file, refreshing, load };
  useEffect(() => {
    const cur = latest.current;
    if (!cur.file || !syncedEdit || cur.refreshing || syncedEdit === (cur.file.lastEditedAt ?? "")) return;
    void cur.load(false);
  }, [syncedEdit]);

  const fileReady = Boolean(file && file.renderMode === "markdown");
  useEffect(() => {
    if (!fileReady || !jump || jump.line <= 0 || appliedJump.current === jump.seq) return;
    appliedJump.current = jump.seq;
    const frame = window.requestAnimationFrame(() => readerRef.current?.scrollToLine?.(jump.line));
    return () => window.cancelAnimationFrame(frame);
  }, [fileReady, jump]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const handleLink = useCallback(
    (url: string) => {
      const id = gdriveFileIdFromURL(url);
      if (id && sidebar?.nodes[id]) onOpenFile(id);
      else onOpenExternalURL(url);
    },
    [onOpenExternalURL, onOpenFile, sidebar?.nodes]
  );

  const title = file?.title || gdriveNodeTitle(node);
  const url = file?.url || node?.url;
  const kind = file?.kind || node?.kind || "file";
  const syncedAt = file?.syncedAt || node?.syncedAt || "";
  const inaccessible = Boolean(node?.inaccessible);
  const richStat = useMemo(() => (file ? fileStatFromGDrive(file) : null), [file]);

  return (
    <section className="notion-view" aria-label={tr("Google Drive 文件：{0}", title)}>
      <div className="notion-view-bar">
        {onClose ? (
          <button type="button" className="btn btn-sm btn-ghost notion-view-back" onClick={onClose}>
            <ArrowLeft size={13} aria-hidden="true" />
            {tr("返回")}
          </button>
        ) : null}
        <span className="notion-mark" aria-hidden="true">
          G
        </span>
        <span className="notion-view-meta">
          <strong>Google Drive</strong>
          <span>{gdriveKindLabel(kind)}</span>
          <span>{tr("只读缓存")}</span>
          {syncedAt ? <span>{syncedAgo(syncedAt, now)}</span> : null}
        </span>
        <span className="notion-view-spacer" />
        {importAction && kind !== "folder" ? (
          <button
            type="button"
            className="btn btn-sm"
            aria-disabled={Boolean(importAction.blockedReason) || undefined}
            title={importAction.blockedReason || tr("将此 Google Drive 文件导入到本地仓库")}
            onClick={() => {
              if (importAction.blockedReason) onNotify(importAction.blockedReason, "info");
              else importAction.onImport(title, kind, file?.extension);
            }}
          >
            <Download size={13} aria-hidden="true" />
            {tr("导入到仓库")}
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => void load(true)}
          disabled={refreshing || loading}
          title={tr("从 Google Drive 重新获取此文件")}
        >
          <RefreshCw size={13} className={refreshing ? "icon-spin" : ""} aria-hidden="true" />
          {refreshing ? tr("正在刷新…") : tr("刷新文件")}
        </button>
        {isSafeGDriveURL(url) ? (
          <button type="button" className="btn btn-sm" onClick={() => void AppService.openExternalURL(url!.trim()).catch(() => {})}>
            <ExternalLink size={13} aria-hidden="true" />
            {tr("在 Google Drive 中打开")}
          </button>
        ) : null}
      </div>

      {inaccessible && file ? (
        <div className="notice-banner warn notion-view-banner" role="status">
          {tr("此文件已无法访问（已删除、移至回收站或不再授权给当前连接），本地缓存已移除。")}
        </div>
      ) : null}
      {file?.truncated ? (
        <div className="notice-banner notion-view-banner" role="status">
          {tr("文件超过预览体积上限，当前仅展示前部分内容。")}
        </div>
      ) : null}
      {file?.note && file.renderMode !== "unsupported" ? (
        <div className="notice-banner notion-view-banner" role="status">
          {file.note}
        </div>
      ) : null}

      <div ref={bodyRef} className="notion-view-body">
        <DocumentFindBar find={find} />
        {file ? (
          file.renderMode === "markdown" ? (
            <MarkdownReader
              ref={readerRef}
              key={file.id}
              content={file.content ?? ""}
              onWikiLink={() => {}}
              onOpenExternalURL={handleLink}
              onRelativeLink={() => {}}
            />
          ) : file.renderMode === "unsupported" ? (
            <div className="document-scroll notion-view-status">
              <div className="gdrive-unsupported-card">
                <File size={28} aria-hidden="true" />
                <h3>{title}</h3>
                <p>{file.note || tr("暂不支持此文件格式的内置预览，可在 Google Drive 中打开或直接导入到仓库。")}</p>
                <div className="gdrive-connect-actions">
                  {isSafeGDriveURL(url) ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void AppService.openExternalURL(url!.trim()).catch(() => {})}
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                      {tr("在 Google Drive 中打开")}
                    </button>
                  ) : null}
                  {importAction && !importAction.blockedReason ? (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => importAction.onImport(title, kind, file.extension)}
                    >
                      <Download size={13} aria-hidden="true" />
                      {tr("导入到仓库")}
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          ) : richStat ? (
            <RichFileViewer
              ref={readerRef}
              stat={richStat}
              content={file.content ?? ""}
              fileUrl={file.assetUrl ?? ""}
              fileKey={`gdrive:${file.id}`}
              readOnly
              onChange={() => {}}
              onSaveNow={() => {}}
              onCopy={(text) => {
                void AppService.copyText(text);
                onNotify(tr("已复制到剪贴板"), "info");
              }}
              onOpenExternal={() => {
                if (isSafeGDriveURL(url)) void AppService.openExternalURL(url!.trim()).catch(() => {});
              }}
              onRevealInFinder={() => {
                if (isSafeGDriveURL(url)) void AppService.openExternalURL(url!.trim()).catch(() => {});
              }}
            />
          ) : null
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
});
