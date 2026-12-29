import { tr } from "../i18n";
import React, { useEffect, useMemo, useState } from "react";
import {
  Code2,
  ExternalLink,
  File,
  FileText,
  Film,
  FolderOpen,
  Globe,
  Grid,
  Image as ImageIcon,
  Music,
  RefreshCw,
  Table as TableIcon,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { FileStat } from "../mygo";
import type { DocumentScrollHandle, OutlineHeading } from "./MarkdownReader";
import { CodeViewer } from "./CodeViewer";
import type { LineRange } from "../lib/history";

interface RichFileViewerProps {
  stat: FileStat;
  content: string;
  fileUrl: string;
  fileKey: string;
  readOnly: boolean;
  onChange: (next: string) => void;
  onSaveNow: () => void;
  onCopy: (text: string) => void;
  onOpenExternal: () => void;
  onRevealInFinder: () => void;
  onOutlineChange?: (items: OutlineHeading[]) => void;
  onActiveLineChange?: (lineNumber: number) => void;
  onLinesChange?: (range: LineRange) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && next === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.trim() !== "")) rows.push(row);
  }
  return rows;
}

export const RichFileViewer = React.forwardRef<DocumentScrollHandle, RichFileViewerProps>(function RichFileViewer(
  {
    stat,
    content,
    fileUrl,
    fileKey,
    readOnly,
    onChange,
    onSaveNow,
    onCopy,
    onOpenExternal,
    onRevealInFinder,
    onOutlineChange,
    onActiveLineChange,
  onLinesChange,
  },
  ref
) {
  const [subMode, setSubMode] = useState<"preview" | "source">("preview");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [checkerboard, setCheckerboard] = useState(true);
  const [tableFilter, setTableFilter] = useState("");

  useEffect(() => {
    setSubMode("preview");
    setZoom(1);
    setTableFilter("");
  }, [fileKey]);

  const isSourceCodeMode =
    subMode === "source" &&
    (stat.kind === "html" || (stat.kind === "image" && stat.ext === ".svg") || stat.kind === "table");

  useEffect(() => {
    if (!isSourceCodeMode) {
      onOutlineChange?.([]);
      onActiveLineChange?.(0);
    }
  }, [isSourceCodeMode, fileKey, onOutlineChange, onActiveLineChange]);

  // --- 1. HTML / Web Preview + Source ---
  if (stat.kind === "html") {
    const modeSwitch = (
      <div className="segmented-control" role="tablist" aria-label={tr("切换 HTML 视图")}>
        <button
          type="button"
          role="tab"
          aria-selected={subMode === "preview"}
          className={`seg-btn ${subMode === "preview" ? "active" : ""}`}
          onClick={() => setSubMode("preview")}
        >
          <Globe size={12} />
          {tr("网页预览")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subMode === "source"}
          className={`seg-btn ${subMode === "source" ? "active" : ""}`}
          onClick={() => setSubMode("source")}
        >
          <Code2 size={12} />
          {tr("源码")}
        </button>
      </div>
    );

    if (subMode === "source") {
      return (
        <CodeViewer
          ref={ref}
          value={content}
          filePath={stat.path}
          fileKey={fileKey}
          readOnly={readOnly}
          onChange={onChange}
          onSaveNow={onSaveNow}
          onCopy={onCopy}
          onOutlineChange={onOutlineChange}
          onActiveLineChange={onActiveLineChange}
          onLinesChange={onLinesChange}
          extraToolbar={modeSwitch}
        />
      );
    }

    const useLiveURL = Boolean(fileUrl && fileUrl.startsWith("http"));
    const iframeSrc = useLiveURL
      ? `${fileUrl}${fileUrl.includes("?") ? "&" : "?"}r=${reloadNonce}`
      : undefined;

    return (
      <div className="rich-viewer-shell doc-enter">
        <div className="viewer-toolbar">
          <div className="viewer-toolbar-left">
            <span className="viewer-pill">
              <Globe size={12} />
              {tr("HTML 网页预览")}
            </span>
            <span className="viewer-meta">{formatBytes(stat.size)}</span>
          </div>
          <div className="viewer-toolbar-right">
            {modeSwitch}
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setReloadNonce((n) => n + 1)}
              title={tr("重新加载网页预览")}
            >
              <RefreshCw size={13} />
              {tr("刷新")}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenExternal}>
              <ExternalLink size={13} />
              {tr("在外部应用中打开")}
            </button>
          </div>
        </div>
        <div className="web-preview-stage">
          <iframe
            key={`${fileKey}:${reloadNonce}:${useLiveURL ? "url" : "srcdoc"}`}
            className="web-preview-frame"
            title={stat.name}
            src={iframeSrc}
            srcDoc={useLiveURL ? undefined : content}
            sandbox="allow-scripts allow-forms allow-popups"
          />
        </div>
      </div>
    );
  }

  // --- 2. PDF Native Viewer ---
  if (stat.kind === "pdf") {
    return (
      <div className="rich-viewer-shell doc-enter">
        <div className="viewer-toolbar">
          <div className="viewer-toolbar-left">
            <span className="viewer-pill">
              <FileText size={12} />
              {tr("PDF 文档")}
            </span>
            <span className="viewer-meta">{formatBytes(stat.size)}</span>
          </div>
          <div className="viewer-toolbar-right">
            <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenExternal}>
              <ExternalLink size={13} />
              {tr("在「预览」中打开")}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={onRevealInFinder}>
              <FolderOpen size={13} />
              {tr("在 Finder 中显示")}
            </button>
          </div>
        </div>
        {fileUrl ? (
          <div className="pdf-stage">
            <iframe key={fileUrl} className="pdf-frame" src={fileUrl} title={stat.name} />
          </div>
        ) : (
          <div className="binary-card-stage">
            <div className="binary-card">
              <FileText size={32} style={{ color: "var(--accent)" }} />
              <h2>{stat.name}</h2>
              <p>{tr("正在加载 PDF 预览…")}</p>
            </div>
          </div>
        )}
      </div>
    );
  }

  // --- 3. Image Viewer (with SVG source toggle & zoom) ---
  if (stat.kind === "image") {
    const isSvg = stat.ext === ".svg";
    const svgSwitch = isSvg ? (
      <div className="segmented-control" role="tablist" aria-label={tr("切换 SVG 视图")}>
        <button
          type="button"
          role="tab"
          aria-selected={subMode === "preview"}
          className={`seg-btn ${subMode === "preview" ? "active" : ""}`}
          onClick={() => setSubMode("preview")}
        >
          <ImageIcon size={12} />
          {tr("图像")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subMode === "source"}
          className={`seg-btn ${subMode === "source" ? "active" : ""}`}
          onClick={() => setSubMode("source")}
        >
          <Code2 size={12} />
          {tr("SVG 源码")}
        </button>
      </div>
    ) : null;

    if (isSvg && subMode === "source") {
      return (
        <CodeViewer
          ref={ref}
          value={content}
          filePath={stat.path}
          fileKey={fileKey}
          readOnly={readOnly}
          onChange={onChange}
          onSaveNow={onSaveNow}
          onCopy={onCopy}
          onOutlineChange={onOutlineChange}
          onActiveLineChange={onActiveLineChange}
          onLinesChange={onLinesChange}
          extraToolbar={svgSwitch}
        />
      );
    }

    const imgSrc =
      fileUrl ||
      (isSvg && content
        ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`
        : "");

    return (
      <div className="rich-viewer-shell doc-enter">
        <div className="viewer-toolbar">
          <div className="viewer-toolbar-left">
            <span className="viewer-pill">
              <ImageIcon size={12} />
              {stat.ext.replace(".", "").toUpperCase()} {tr("图像")}
            </span>
            <span className="viewer-meta">{formatBytes(stat.size)}</span>
          </div>
          <div className="viewer-toolbar-right">
            {svgSwitch}
            <button
              type="button"
              className={`btn btn-sm ${checkerboard ? "btn-soft-active" : "btn-ghost"}`}
              onClick={() => setCheckerboard((v) => !v)}
              title={tr("切换透明背景网格")}
            >
              <Grid size={13} />
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
              aria-label={tr("缩小")}
            >
              <ZoomOut size={13} />
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              style={{ fontVariantNumeric: "tabular-nums", minWidth: 52 }}
              onClick={() => setZoom(1)}
              title={tr("重置缩放")}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}
              aria-label={tr("放大")}
            >
              <ZoomIn size={13} />
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenExternal}>
              <ExternalLink size={13} />
              {tr("打开")}
            </button>
          </div>
        </div>
        <div className={`image-stage scroller ${checkerboard ? "checkerboard" : ""}`}>
          {imgSrc ? (
            <img
              src={imgSrc}
              alt={stat.name}
              className="image-preview-el"
              style={{ transform: `scale(${zoom})` }}
            />
          ) : (
            <div style={{ color: "var(--text-muted)" }}>{tr("正在加载图像…")}</div>
          )}
        </div>
      </div>
    );
  }

  // --- 4. Audio / Video Media Viewer ---
  if (stat.kind === "media") {
    const isAudio = [".mp3", ".wav", ".m4a", ".ogg", ".flac"].includes(stat.ext);
    return (
      <div className="rich-viewer-shell doc-enter">
        <div className="viewer-toolbar">
          <div className="viewer-toolbar-left">
            <span className="viewer-pill">
              {isAudio ? <Music size={12} aria-hidden="true" /> : <Film size={12} aria-hidden="true" />}
              {stat.ext.replace(".", "").toUpperCase()} {tr("媒体")}
            </span>
            <span className="viewer-meta">{formatBytes(stat.size)}</span>
          </div>
          <div className="viewer-toolbar-right">
            <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenExternal}>
              <ExternalLink size={13} />
              {tr("使用默认播放器打开")}
            </button>
          </div>
        </div>
        <div className="binary-card-stage">
          {isAudio ? (
            <div className="binary-card" style={{ maxWidth: 460 }}>
              <h2 style={{ margin: "0 0 12px" }}>{stat.name}</h2>
              <audio controls src={fileUrl} style={{ width: "100%" }} />
            </div>
          ) : (
            <video controls src={fileUrl} className="media-video-el" />
          )}
        </div>
      </div>
    );
  }

  // --- 5. CSV / TSV Table Viewer + Source ---
  if (stat.kind === "table") {
    const delimiter = stat.ext === ".tsv" ? "\t" : ",";
    const modeSwitch = (
      <div className="segmented-control" role="tablist" aria-label={tr("切换表格视图")}>
        <button
          type="button"
          role="tab"
          aria-selected={subMode === "preview"}
          className={`seg-btn ${subMode === "preview" ? "active" : ""}`}
          onClick={() => setSubMode("preview")}
        >
          <TableIcon size={12} />
          {tr("表格")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subMode === "source"}
          className={`seg-btn ${subMode === "source" ? "active" : ""}`}
          onClick={() => setSubMode("source")}
        >
          <Code2 size={12} />
          {tr("源码")}
        </button>
      </div>
    );

    if (subMode === "source") {
      return (
        <CodeViewer
          ref={ref}
          value={content}
          filePath={stat.path}
          fileKey={fileKey}
          readOnly={readOnly}
          onChange={onChange}
          onSaveNow={onSaveNow}
          onCopy={onCopy}
          onOutlineChange={onOutlineChange}
          onActiveLineChange={onActiveLineChange}
          onLinesChange={onLinesChange}
          extraToolbar={modeSwitch}
        />
      );
    }

    return (
      <CsvTableView
        stat={stat}
        content={content}
        delimiter={delimiter}
        filter={tableFilter}
        onFilterChange={setTableFilter}
        modeSwitch={modeSwitch}
      />
    );
  }

  // --- 6. Generic Binary Fallback ---
  return (
    <div className="rich-viewer-shell doc-enter">
      <div className="binary-card-stage">
        <div className="binary-card">
          <File size={34} style={{ color: "var(--accent)" }} />
          <h2 style={{ margin: "10px 0 4px", fontSize: 17 }}>{stat.name}</h2>
          <p style={{ margin: "0 0 18px", color: "var(--text-secondary)", fontSize: 13 }}>
            {stat.ext ? tr("{0} 文件", stat.ext.replace(".", "").toUpperCase()) : tr("二进制文件")} · {formatBytes(stat.size)}
            <br />
            {tr("不支持预览此文件格式。请使用系统默认应用打开。")}
          </p>
          <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
            <button type="button" className="btn btn-primary" onClick={onOpenExternal}>
              <ExternalLink size={14} />
              {tr("使用默认应用打开")}
            </button>
            <button type="button" className="btn" onClick={onRevealInFinder}>
              <FolderOpen size={14} />
              {tr("在 Finder 中显示")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});

function CsvTableView({
  stat,
  content,
  delimiter,
  filter,
  onFilterChange,
  modeSwitch,
}: {
  stat: FileStat;
  content: string;
  delimiter: string;
  filter: string;
  onFilterChange: (v: string) => void;
  modeSwitch: React.ReactNode;
}) {
  const rows = useMemo(() => parseDelimited(content, delimiter), [content, delimiter]);
  const header = rows[0] ?? [];
  const body = rows.slice(1);
  const q = filter.trim().toLowerCase();
  const filtered = useMemo(
    () => (q ? body.filter((r) => r.some((c) => c.toLowerCase().includes(q))) : body),
    [body, q]
  );

  return (
    <div className="rich-viewer-shell doc-enter">
      <div className="viewer-toolbar">
        <div className="viewer-toolbar-left">
          <span className="viewer-pill">
            <TableIcon size={12} />
            {stat.ext.replace(".", "").toUpperCase()} {tr("表格")}
          </span>
          <span className="viewer-meta">
            {tr("{0} / {1} 行 · {2} 列", filtered.length, body.length, header.length)}
          </span>
        </div>
        <div className="viewer-toolbar-right">
          <input
            type="search"
            className="input viewer-filter-input"
            value={filter}
            onChange={(e) => onFilterChange(e.target.value)}
            placeholder={tr("筛选表格内容…")}
          />
          {modeSwitch}
        </div>
      </div>
      <div className="csv-stage scroller">
        <table className="csv-table">
          <thead>
            <tr>
              <th className="csv-row-num">#</th>
              {header.map((col, idx) => (
                <th key={idx}>{col}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((r, rIdx) => (
              <tr key={rIdx}>
                <td className="csv-row-num">{rIdx + 1}</td>
                {header.map((_, cIdx) => (
                  <td key={cIdx}>{r[cIdx] ?? ""}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
