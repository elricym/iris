import { tr } from "../i18n";
import React, { useEffect, useRef, useState } from "react";
import { ExternalLink, Eye, FolderOpen, Inbox, RefreshCw } from "lucide-react";
import { AppService, type DefaultAppStatus, type FileStat } from "../mygo";
import { NativeDialog } from "./NativeDialog";
import { MarkdownReader, type DocumentScrollHandle } from "./MarkdownReader";
import { CodeViewer } from "./CodeViewer";
import { RichFileViewer } from "./RichFileViewer";
import { DocumentFindBar, useDocumentFind } from "./DocumentFindBar";
import { splitPath } from "../lib/inbox";
import type { Notify } from "../lib/notify";

const MAX_TEXT_BYTES = 3 * 1024 * 1024;

interface Loaded {
  stat: FileStat;
  content: string;
  url: string;
}

interface FilePreviewDialogProps {
  /** Absolute path of a file or folder opened or dropped from outside the open project; null when closed. */
  path: string | null;
  hasRepo?: boolean;
  defaultAppStatus?: DefaultAppStatus | null;
  onClose: () => void;
  onSendToInbox: (path: string) => void;
  onOpenAsRepo: (dir: string, initialFile?: string) => void;
  onNotify: Notify;
}

function isIrisDefaultForFile(stat: FileStat | undefined, status: DefaultAppStatus | null | undefined): boolean {
  if (!stat || stat.isDir || !status?.supported) return false;
  return stat.kind === "markdown" && Boolean(status.isDefault);
}

const noop = () => {};

/**
 * Read-only preview of a file opened or dropped from anywhere on disk, using the same viewers as the main
 * document area. The file's own folder serves as the root, so relative assets (HTML, images) load.
 */
export function FilePreviewDialog({
  path,
  hasRepo = true,
  defaultAppStatus,
  onClose,
  onSendToInbox,
  onOpenAsRepo,
  onNotify,
}: FilePreviewDialogProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const findHostRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<DocumentScrollHandle | null>(null);

  const { dir, name } = path ? splitPath(path) : { dir: "", name: "" };

  useEffect(() => {
    if (!path) {
      setLoaded(null);
      setError("");
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    setLoaded(null);
    (async () => {
      try {
        const stat = await AppService.statFile(dir, name);
        let url = "";
        let content = "";
        if (!stat.isDir) {
          if (["pdf", "image", "media", "html"].includes(stat.kind)) {
            url = await AppService.getFileURL(dir, name).catch(() => "");
          }
          if ((!stat.isBinary || stat.ext === ".svg") && stat.size <= MAX_TEXT_BYTES) {
            content = await AppService.readFile(dir, name);
          }
        }
        if (!cancelled) setLoaded({ stat, content, url });
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dir, name, path]);

  const stat = loaded?.stat;
  const canFind = Boolean(path && loaded && stat && !stat.isDir);
  const find = useDocumentFind({
    containerRef: findHostRef,
    getFindTarget: () => viewerRef.current?.find,
    contentKey: loaded ? `${path ?? ""}:${stat?.kind ?? ""}:${loaded.content.length}` : "",
    scopeKey: path ?? "",
    enabled: canFind,
  });

  useEffect(() => {
    if (!canFind) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        find.openFind();
      } else if (
        find.isOpen() &&
        (((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "g") ||
          (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === "F3"))
      ) {
        e.preventDefault();
        e.stopPropagation();
        find.step(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [canFind, find]);

  const copy = (text: string) => {
    void AppService.copyText(text);
    onNotify(tr("已复制到剪贴板"));
  };
  const openExternal = () => {
    AppService.openFileExternal(dir, name).catch((err) => onNotify(tr("打开失败：{0}", err instanceof Error ? err.message : String(err)), "error"));
  };
  const reveal = () => {
    if (path) void AppService.revealInFinder(path);
  };

  let body: React.ReactNode;
  if (loading) {
    body = (
      <div className="file-preview-state">
        <RefreshCw size={18} className="icon-spin" aria-hidden="true" />
        {tr("正在读取…")}
      </div>
    );
  } else if (error) {
    body = (
      <div className="file-preview-state">
        <div className="notice-banner warn">{tr("无法读取文件：")}{error}</div>
      </div>
    );
  } else if (stat?.isDir) {
    body = (
      <div className="file-preview-state">
        <FolderOpen size={28} strokeWidth={1.6} aria-hidden="true" />
        <p>{tr("文件夹不支持直接预览。可将其作为知识库打开，或使用 Agent 导入至当前项目。")}</p>
        <button type="button" className="btn" onClick={() => path && onOpenAsRepo(path)}>
          <FolderOpen size={14} aria-hidden="true" />
          {tr("作为知识库打开")}
        </button>
      </div>
    );
  } else if (stat && loaded) {
    const fileKey = `preview::${path}`;
    if (stat.kind === "markdown") {
      body = (
        <MarkdownReader
          ref={viewerRef}
          content={loaded.content}
          onWikiLink={() => onNotify(tr("外部文件不支持双链跳转"), "warning")}
          onOpenExternalURL={(url) => void AppService.openExternalURL(url)}
          onRelativeLink={() => onNotify(tr("外部文件不支持相对链接跳转"), "warning")}
        />
      );
    } else if (stat.kind === "code") {
      body = <CodeViewer ref={viewerRef} value={loaded.content} filePath={name} fileKey={fileKey} readOnly onCopy={copy} />;
    } else {
      body = (
        <RichFileViewer
          ref={viewerRef}
          stat={stat}
          content={loaded.content}
          fileUrl={loaded.url}
          fileKey={fileKey}
          readOnly
          onChange={noop}
          onSaveNow={noop}
          onCopy={copy}
          onOpenExternal={openExternal}
          onRevealInFinder={reveal}
        />
      );
    }
  }

  return (
    <NativeDialog
      open={Boolean(path)}
      onClose={onClose}
      lightDismiss
      size="wide"
      bodyClassName="file-preview-body"
      title={
        <>
          <Eye size={16} />
          <span className="file-preview-title">{name || tr("预览")}</span>
          <span className="file-preview-badge">{tr("只读预览")}</span>
        </>
      }
      subtitle={<span title={path ?? ""}>{dir}</span>}
      footer={
        <>
          <button type="button" className="btn" onClick={reveal} disabled={!path}>
            <FolderOpen size={14} aria-hidden="true" />
            {tr("在 Finder 中显示")}
          </button>
          {stat && !stat.isDir && !isIrisDefaultForFile(stat, defaultAppStatus) ? (
            <button type="button" className="btn" onClick={openExternal}>
              <ExternalLink size={14} aria-hidden="true" />
              {tr("使用默认应用打开")}
            </button>
          ) : null}
          {stat && !stat.isDir && dir ? (
            <button
              type="button"
              className={`btn ${!hasRepo ? "btn-primary" : ""}`}
              onClick={() => onOpenAsRepo(dir, name)}
              title={tr("将所在文件夹作为知识库打开并定位到当前文件")}
            >
              <FolderOpen size={14} aria-hidden="true" />
              {tr("打开所在文件夹")}
            </button>
          ) : null}
          {hasRepo ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => path && onSendToInbox(path)}
              disabled={!path || Boolean(error)}
              title={tr("使用 Agent 将资料导入当前项目的新草稿")}
            >
              <Inbox size={14} aria-hidden="true" />
              {tr("导入至草稿")}
            </button>
          ) : null}
        </>
      }
    >
      <div ref={findHostRef} className="file-preview-find-shell">
        <DocumentFindBar find={find} />
        {body}
      </div>
    </NativeDialog>
  );
}
