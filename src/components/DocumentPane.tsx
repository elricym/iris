import { timings } from "../lib/performance";
import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  BookOpen,
  Columns2,
  Copy,
  File,
  FilePlus2,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  PencilLine,
  Search,
  Table as TableIcon,
  X,
} from "lucide-react";
import { reading, trackPosition } from "../lib/reading";
import { publishDocument, publishSelection } from "../lib/documentStats";
import { fileTypeLabel } from "../lib/fileType";
import { AppService, type FileStat } from "../mygo";
import { SaveQueue } from "../lib/saveQueue";
import { MAX_TEXT_BYTES, usePaneFile } from "../hooks/usePaneFile";
import { useMarkdownMode } from "../hooks/useMarkdownMode";
import { useAnnotations } from "../hooks/useAnnotations";
import { findActiveOutlineId } from "../lib/codeOutline";
import { getCodeLanguageIcon } from "../lib/codeIcons";
import type { Notify } from "../lib/notify";
import type { PaneSide } from "../lib/splitView";
import type { LineRange } from "../lib/history";
import { useCodeViewer, useMarkdownEditor } from "./OnDemand";
import {
  MarkdownReader,
  extractOutline,
  type DocumentScrollHandle,
  type OutlineHeading,
} from "./MarkdownReader";
import { RichFileViewer } from "./RichFileViewer";
import type { NoteProps } from "./SelectionToolbar";
import { DocumentFindBar, useDocumentFind, type DocumentFindHandle } from "./DocumentFindBar";

export { MAX_TEXT_BYTES };

function PendingFile() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 100);
    return () => window.clearTimeout(timer);
  }, []);
  return slow ? <div className="pane-loading" role="status">{tr("正在读取文件…")}</div> : null;
}

// While inert, parent snapshots and slow-load hints need no reader work.
const PaneReader = React.memo(MarkdownReader);
const ignoreLink = () => {};

export type PaneSaveState = "saved" | "saving" | "dirty" | "error";

export interface PaneSnapshot {
  filePath: string;
  fileStat: FileStat | null;
  /** "Markdown", "Go", "PNG 图片"; empty until the file is on screen. */
  /** Null while the file loads. */
  fileType: string | null;
  loadedKey: string;
  markdownPath: string;
  saveState: PaneSaveState;
  outline: OutlineHeading[];
  outlineMode: "markdown" | "code";
  outlineEmptyHint: string;
  outlineAvailable: boolean;
  activeOutlineId: string | null;
  markdownEditing: boolean;
  canEditMarkdown: boolean;
  annotationProps?: NoteProps;
}

export interface DocumentPaneHandle extends DocumentFindHandle {
  flushSave: () => Promise<boolean>;
  reload: () => Promise<void>;
  getScrollRatio: () => number;
  setScrollRatio: (ratio: number) => void;
  scrollToHeading: (heading: OutlineHeading) => void;
  scrollToLine: (line: number) => void;
  scrollToAnchor: (fragment: string) => void;
  startEdit: () => void;
  finishEdit: () => Promise<void>;
  syncExternalContent: (targetRoot: string, targetPath: string, nextContent: string) => void;
  isDirty: () => boolean;
}

export interface DocumentPaneProps {
  side: PaneSide;
  rootDir: string;
  filePath: string;
  editRoot: string;
  isActive: boolean;
  visible?: boolean;
  showHeader: boolean;
  isModified: boolean;
  siblingFile?: string;
  pendingLinkTarget?: { line?: number; fragment?: string; nonce: number } | null;
  pendingScrollRatio?: { ratio: number; nonce: number } | null;
  onActivate: (side: PaneSide) => void;
  onSnapshotChange: (side: PaneSide, snapshot: PaneSnapshot) => void;
  onSaved: (side: PaneSide) => void;
  onContentEdited?: (side: PaneSide, rootDir: string, filePath: string, nextContent: string) => void;
  onFileMissing: (side: PaneSide, rootDir: string, filePath: string) => void;
  onWikiLink: (side: PaneSide, target: string) => void;
  onOpenExternalURL: (url: string) => void;
  onRelativeLink: (side: PaneSide, fromFile: string, href: string) => void;
  onAISelection?: (side: PaneSide, filePath: string, text: string) => void;
  /** Show the Git history of lines selected in a Markdown document. */
  onLineHistory?: (side: PaneSide, filePath: string, range: LineRange) => void;
  /** The cursor moved in a code view. */
  onCodeLinesChange?: (filePath: string, range: LineRange) => void;
  onNotify: Notify;
  onDismissSaveErrors: () => void;
  onRequestCreateFile: () => void;
  onRequestSearch: () => void;
  onDuplicateSibling?: () => void;
  onSwapPanes?: () => void;
  onClosePane?: (side: PaneSide) => void;
  onHeaderPointerDown?: (side: PaneSide, e: React.PointerEvent<HTMLDivElement>) => void;
}

function fileDisplayName(relPath: string): string {
  return relPath.split("/").pop() ?? relPath;
}

function renderPaneFileIcon(kind: string | undefined, path: string) {
  const style: React.CSSProperties = { flexShrink: 0 };
  switch (kind) {
    case "markdown":
      return <FileText size={13} style={{ ...style, opacity: 0.85 }} aria-hidden="true" />;
    case "code": {
      const CodeIcon = getCodeLanguageIcon(path);
      return <CodeIcon size={13} style={{ ...style, color: "var(--agent)", opacity: 0.9 }} aria-hidden="true" />;
    }
    case "html":
      return <Globe size={13} style={{ ...style, color: "var(--accent)", opacity: 0.9 }} aria-hidden="true" />;
    case "pdf":
      return <FileText size={13} style={{ ...style, color: "var(--danger)", opacity: 0.9 }} aria-hidden="true" />;
    case "image":
      return <ImageIcon size={13} style={{ ...style, color: "var(--success)", opacity: 0.9 }} aria-hidden="true" />;
    case "media":
      return <Film size={13} style={{ ...style, color: "var(--warning)", opacity: 0.9 }} aria-hidden="true" />;
    case "table":
      return <TableIcon size={13} style={{ ...style, color: "var(--success)", opacity: 0.9 }} aria-hidden="true" />;
    default:
      return <File size={13} style={{ ...style, opacity: 0.6 }} aria-hidden="true" />;
  }
}

export const DocumentPane = React.forwardRef<DocumentPaneHandle, DocumentPaneProps>(function DocumentPane(
  {
    side,
    rootDir,
    filePath,
    editRoot,
    isActive,
    visible = true,
    showHeader,
    isModified,
    siblingFile,
    pendingLinkTarget,
    pendingScrollRatio,
    onActivate,
    onSnapshotChange,
    onSaved,
    onContentEdited,
    onFileMissing,
    onWikiLink,
    onOpenExternalURL,
    onRelativeLink,
    onAISelection,
    onLineHistory,
    onCodeLinesChange,
    onNotify,
    onDismissSaveErrors,
    onRequestCreateFile,
    onRequestSearch,
    onDuplicateSibling,
    onSwapPanes,
    onClosePane,
    onHeaderPointerDown,
  },
  ref
) {
  const [codeOutline, setCodeOutline] = useState<OutlineHeading[]>([]);
  const [activeCodeLine, setActiveCodeLine] = useState<number>(0);
  const [saveState, setSaveState] = useState<PaneSaveState>("saved");

  const [saves] = useState(() => new SaveQueue());
  const saveTimerRef = useRef<number | null>(null);
  const { fileStat, fileUrl, content, setContent, error: fileError, reload, switchStart } =
    usePaneFile(side, rootDir, filePath, saves, onFileMissing);
  const loadedKey = fileStat ? `${rootDir}::${filePath}` : "";
  const docScrollRef = useRef<DocumentScrollHandle | null>(null);
  const pendingLinkRef = useRef<{ line?: number; fragment?: string } | null>(null);
  const pendingScrollRef = useRef<number | null>(null);
  const lastConsumedLinkNonceRef = useRef(0);
  const lastConsumedScrollNonceRef = useRef(0);
  const currentRef = useRef({ rootDir, filePath });
  if (currentRef.current.rootDir !== rootDir || currentRef.current.filePath !== filePath) {
    // A file can change again before the previous viewer finishes importing.
    pendingLinkRef.current = null;
    pendingScrollRef.current = null;
  }
  currentRef.current = { rootDir, filePath };

  if (pendingLinkTarget && pendingLinkTarget.nonce !== lastConsumedLinkNonceRef.current) {
    lastConsumedLinkNonceRef.current = pendingLinkTarget.nonce;
    pendingLinkRef.current =
      pendingLinkTarget.line || pendingLinkTarget.fragment
        ? { line: pendingLinkTarget.line, fragment: pendingLinkTarget.fragment }
        : null;
  }

  if (pendingScrollRatio && pendingScrollRatio.nonce !== lastConsumedScrollNonceRef.current) {
    lastConsumedScrollNonceRef.current = pendingScrollRatio.nonce;
    pendingScrollRef.current = pendingScrollRatio.ratio;
  }

  const contentRef = useRef<HTMLDivElement>(null);
  const currentFile = !!fileStat;
  const tooLarge = fileStat && !fileStat.isBinary && fileStat.size > MAX_TEXT_BYTES && fileStat.kind !== "html";
  const needsCode = currentFile && fileStat.kind === "code" && !tooLarge;
  const { module: code, error: codeError } = useCodeViewer(needsCode);
  const CodeViewer = code?.CodeViewer;
  const error = fileError ?? codeError;
  const pending = !!filePath && !error && (!currentFile || (needsCode && !CodeViewer));
  // Don't consume a pending jump or report a committed switch on a loading placeholder.
  const readingKey = currentFile && !pending && !error ? JSON.stringify([rootDir, filePath]) : "";
  useLayoutEffect(() => {
    if (!readingKey) return;
    const start = switchStart.current;
    switchStart.current = undefined;
    if (!timings || start === undefined || !visible) return;
    timings.end("switch.commit", start);
    return timings.frame("switch.frame", start);
  }, [readingKey, visible]);

  useEffect(() => {
    if (!readingKey) return;

    // Wait for the viewer to mount. Cancel a stale jump when quickly switching files.
    let frame = requestAnimationFrame(() => {
      const target = pendingLinkRef.current;
      const ratio = pendingScrollRef.current ?? reading.position(readingKey);
      pendingLinkRef.current = null;
      pendingScrollRef.current = null;
      if (target) {
        frame = requestAnimationFrame(() => {
          if (target.line && target.line > 0) docScrollRef.current?.scrollToLine?.(target.line);
          else if (target.fragment) docScrollRef.current?.scrollToAnchor?.(target.fragment);
        });
      } else if (ratio > 0) {
        const table = contentRef.current?.querySelector<HTMLElement>(".csv-stage");
        if (table) table.scrollTop = ratio * (table.scrollHeight - table.clientHeight);
        else docScrollRef.current?.setScrollRatio(ratio);
      }
    });

    return () => cancelAnimationFrame(frame);
  }, [readingKey]);

  useLayoutEffect(() => {
    const host = contentRef.current;
    if (!readingKey || !host) return;
    // Capture both reader and editor scrolls, ignoring nested code blocks.
    const tracker = trackPosition(ratio => reading.remember(readingKey, ratio));
    function onScroll(event: Event) {
      const el = event.target;
      if (!(el instanceof HTMLElement) || !el.clientHeight || el.scrollHeight <= el.clientHeight) return;
      if (!el.matches(".document-scroll, .cm-editor-host, .code-cm-host, .csv-stage")) return;
      tracker.update(el.scrollTop / (el.scrollHeight - el.clientHeight));
    }
    host.addEventListener("scroll", onScroll, true);
    window.addEventListener("pagehide", tracker.flush);
    return () => {
      host.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("pagehide", tracker.flush);
      tracker.flush();
    };
  }, [readingKey]);

  const fileType = pending ? null : readingKey && fileStat
    ? fileTypeLabel(fileStat, needsCode ? code?.detectLanguageLabel(filePath) : undefined)
    : "";

  // Counted in the status bar; formats without text of their own have no length.
  const countable = Boolean(readingKey && !tooLarge && fileStat && (!fileStat.isBinary || fileStat.ext === ".svg"));
  useEffect(() => publishDocument(side, countable ? content : null), [side, countable, content]);
  useEffect(() => () => publishDocument(side, null), [side]);

  const isEditableCurrent = !!editRoot && editRoot === rootDir;
  const isMarkdownFile = !fileStat || fileStat.kind === "markdown";

  useEffect(() => {
    setCodeOutline(prev => prev.length ? [] : prev);
    setActiveCodeLine(0);
  }, [rootDir, filePath]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, []);

  const flushSave = useCallback(async () => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!saves.dirty) return true;
    setSaveState("saving");
    try {
      await saves.flush();
      onDismissSaveErrors();
      setSaveState("saved");
      onSaved(side);
      return true;
    } catch (err) {
      setSaveState("error");
      onNotify(tr("保存失败：{0}", err instanceof Error ? err.message : String(err)), "error", "save");
      return false;
    }
  }, [onDismissSaveErrors, onNotify, onSaved, saves, side]);

  const handleEditorChange = useCallback(
    (next: string) => {
      if (!isEditableCurrent || !loadedKey || !setContent(next)) return;
      saves.enqueue(() => AppService.writeFile(editRoot, filePath, next));
      setSaveState("dirty");
      onContentEdited?.(side, editRoot, filePath, next);
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        void flushSave();
      }, 450);
    },
    [editRoot, filePath, flushSave, isEditableCurrent, loadedKey, onContentEdited, saves, setContent, side]
  );

  const markdownPath = fileStat?.kind === "markdown" && fileStat.size <= MAX_TEXT_BYTES ? filePath : "";

  const localMediaSource = useMemo(
    () => (rootDir && markdownPath ? { rootDir, filePath: markdownPath } : undefined),
    [markdownPath, rootDir]
  );
  const handleAnnotationError = useCallback((msg: string) => onNotify(msg, "error"), [onNotify]);
  const annotations = useAnnotations(rootDir, markdownPath, content, handleAnnotationError);

  const markdownMode = useMarkdownMode(
    markdownPath ? loadedKey : "",
    isEditableCurrent,
    docScrollRef,
    flushSave
  );

  // A selection belongs to the view it was made in.
  useEffect(() => () => publishSelection(null), [readingKey, markdownMode.active]);

  const { module: editor, error: editorError } = useMarkdownEditor(!!markdownMode.active);
  const MarkdownEditor = editor?.MarkdownEditor;
  useEffect(() => {
    if (editorError && markdownMode.active) {
      onNotify(tr("无法打开：{0}", editorError.message), "error");
      void markdownMode.finish();
    }
  }, [editorError, markdownMode.active]);

  const handleSelectionAI = useCallback(
    (text: string) => {
      onAISelection?.(side, filePath, text);
    },
    [filePath, onAISelection, side]
  );

  const handleSelectionHistory = useCallback(
    (range: LineRange) => onLineHistory?.(side, filePath, range),
    [filePath, onLineHistory, side]
  );
  const handleCodeLinesChange = useCallback(
    (range: LineRange) => onCodeLinesChange?.(filePath, range),
    [filePath, onCodeLinesChange]
  );

  const annotationProps: NoteProps = useMemo(
    () => ({
      notes: annotations,
      onAI: onAISelection ? handleSelectionAI : undefined,
      onHistory: onLineHistory ? handleSelectionHistory : undefined,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      annotations.doc,
      annotations.ready,
      annotations.notes,
      annotations.pending,
      annotations.jump,
      handleSelectionAI,
      handleSelectionHistory,
    ]
  );

  const outline = useMemo(
    () => (isMarkdownFile ? extractOutline(content) : codeOutline),
    [codeOutline, content, isMarkdownFile]
  );
  const outlineMode: "markdown" | "code" = isMarkdownFile ? "markdown" : "code";
  const locale = useLocale();
  const outlineEmptyHint = useMemo(() => {
    if (!fileStat || fileStat.kind === "markdown") return tr("文档中暂无标题");
    if (fileStat.kind === "code") return tr("未检测到代码符号");
    if (fileStat.kind === "html" || (fileStat.kind === "image" && fileStat.ext === ".svg")) {
      return tr("切换至「源码」视图以查看大纲");
    }
    return tr("当前文件格式不支持大纲");
  }, [fileStat, locale]);

  const outlineAvailable =
    !fileStat ||
    fileStat.kind === "markdown" ||
    fileStat.kind === "code" ||
    fileStat.kind === "html" ||
    (fileStat.kind === "image" && fileStat.ext === ".svg");

  const activeOutlineId = useMemo(
    () => (isMarkdownFile ? null : findActiveOutlineId(codeOutline, activeCodeLine)),
    [activeCodeLine, codeOutline, isMarkdownFile]
  );

  const markdownEditing = Boolean(markdownMode.active && MarkdownEditor);
  const canEditMarkdown = Boolean(markdownMode.start);

  // Retain only the mounted reader's data, never its edit/selection/link
  // callbacks or imperative handle. A code import can outlive the file read.
  const previous = useRef<{ key: string; content: string; source: NonNullable<typeof localMediaSource> } | null>(null);
  const [discarded, setDiscarded] = useState(false);
  const held = pending && visible && !discarded && previous.current?.source.rootDir === rootDir
    ? previous.current : null;
  useLayoutEffect(() => {
    if (held) {
      // Modal dialogs escape inert, and media could continue playing.
      if (contentRef.current?.querySelector("dialog, .media-embed, audio, video, iframe")) setDiscarded(true);
      return;
    }
    previous.current = visible && localMediaSource && !markdownMode.active
      ? { key: loadedKey, content, source: localMediaSource } : null;
    if (!pending && discarded) setDiscarded(false);
  }, [held, discarded, visible, pending, localMediaSource, markdownMode.active, loadedKey, content]);

  useEffect(() => {
    onSnapshotChange(side, {
      filePath,
      fileStat,
      fileType,
      loadedKey,
      markdownPath,
      saveState,
      outline: readingKey ? outline : [],
      outlineMode,
      outlineEmptyHint,
      outlineAvailable,
      activeOutlineId,
      markdownEditing,
      canEditMarkdown,
      annotationProps: markdownPath ? annotationProps : undefined,
    });
  }, [
    activeOutlineId,
    annotationProps,
    canEditMarkdown,
    filePath,
    fileStat,
    fileType,
    loadedKey,
    markdownEditing,
    markdownPath,
    onSnapshotChange,
    readingKey,
    outline,
    outlineAvailable,
    outlineEmptyHint,
    outlineMode,
    saveState,
    side,
  ]);

  const find = useDocumentFind({
    containerRef: contentRef,
    getFindTarget: () => docScrollRef.current?.find,
    contentKey: `${loadedKey}:${markdownEditing ? "edit" : "read"}:${fileStat?.kind ?? ""}:${content.length}`,
    scopeKey: loadedKey,
    enabled: visible && !!readingKey,
  });

  useImperativeHandle(
    ref,
    () => ({
      flushSave,
      reload,
      getScrollRatio: () => docScrollRef.current?.getScrollRatio() ?? 0,
      setScrollRatio: (ratio: number) => docScrollRef.current?.setScrollRatio(ratio),
      scrollToHeading: (heading: OutlineHeading) => docScrollRef.current?.scrollToHeading(heading),
      scrollToLine: (line: number) => docScrollRef.current?.scrollToLine?.(line),
      scrollToAnchor: (fragment: string) => docScrollRef.current?.scrollToAnchor?.(fragment),
      startEdit: () => markdownMode.start?.(),
      finishEdit: () => markdownMode.finish(),
      syncExternalContent: (targetRoot: string, targetPath: string, nextContent: string) => {
        if (rootDir === targetRoot && filePath === targetPath && loadedKey && !saves.dirty) {
          setContent(nextContent);
        }
      },
      isDirty: () => saves.dirty,
      openFind: find.openFind,
      findStep: find.step,
      closeFind: find.closeFind,
      isFindOpen: find.isOpen,
    }),
    [find.closeFind, find.isOpen, find.openFind, find.step, flushSave, reload, markdownMode, filePath, loadedKey, rootDir, saves, setContent]
  );

  const handlePaneWikiLink = useCallback(
    (target: string) => onWikiLink(side, target),
    [onWikiLink, side]
  );

  const handlePaneRelativeLink = useCallback(
    (href: string) => onRelativeLink(side, filePath, href),
    [filePath, onRelativeLink, side]
  );

  const folderPrefix = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : "";

  return (
    <section
      className={`document-pane ${showHeader ? "is-split" : ""} ${isActive ? "is-active" : ""}`}
      data-pane-side={side}
      aria-label={showHeader ? (side === "left" ? tr("左栏文档") : tr("右栏文档")) : tr("当前文档")}
      onPointerDownCapture={() => {
        if (!isActive) onActivate(side);
      }}
      onFocusCapture={() => {
        if (!isActive) onActivate(side);
      }}
    >
      {showHeader ? (
        <div
          className={`pane-header ${isActive ? "is-active" : ""}`}
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("button")) return;
            onHeaderPointerDown?.(side, e);
          }}
        >
          <div className="pane-header-title" title={filePath || (side === "left" ? tr("左栏（空）") : tr("右栏（空）"))}>
            {filePath ? renderPaneFileIcon(fileStat?.kind, filePath) : <Columns2 size={13} style={{ opacity: 0.55, flexShrink: 0 }} aria-hidden="true" />}
            <span className="pane-header-name">
              {filePath ? fileDisplayName(filePath) : tr("拖入文件或选择文件")}
            </span>
            {folderPrefix ? <span className="pane-header-folder">{folderPrefix}</span> : null}
            {isModified ? <span className="modified-dot" title={tr("已修改")} /> : null}
          </div>

          <div className="pane-header-actions">
            {saveState === "error" ? (
              <button
                type="button"
                className="pane-header-pill is-error"
                onClick={() => void flushSave()}
                title={tr("保存失败，请重试")}
              >
                {tr("重试保存")}
              </button>
            ) : saveState !== "saved" ? (
              <span className="pane-save-label" role="status">
                {saveState === "saving" ? tr("正在保存…") : tr("未保存")}
              </span>
            ) : null}

            {markdownMode.start ? (
              <button
                type="button"
                className={`icon-btn pane-header-btn ${markdownMode.active ? "is-active" : ""}`}
                onClick={() => (markdownMode.active ? void markdownMode.finish() : markdownMode.start?.())}
                data-tip={markdownMode.active ? tr("保存并返回阅读") : tr("编辑此文件")}
                aria-label={markdownMode.active ? tr("完成编辑") : tr("编辑此文件")}
              >
                {markdownMode.active ? <BookOpen size={13} /> : <PencilLine size={13} />}
              </button>
            ) : null}

            {onSwapPanes ? (
              <button
                type="button"
                className="icon-btn pane-header-btn"
                onClick={onSwapPanes}
                data-tip={tr("交换左右分栏")}
                aria-label={tr("交换左右分栏")}
              >
                <ArrowLeftRight size={13} />
              </button>
            ) : null}

            {onClosePane ? (
              <button
                type="button"
                className="icon-btn pane-header-btn"
                onClick={() => onClosePane(side)}
                data-tip={tr("关闭此栏")}
                aria-label={tr("关闭此栏")}
              >
                <X size={13} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {pending && <PendingFile key={JSON.stringify([rootDir, filePath])} />}
      <div
        ref={contentRef}
        className="document-pane-content"
        inert={!!held}
        onClickCapture={held ? e => { e.preventDefault(); e.stopPropagation(); } : undefined}
      >
        <DocumentFindBar find={find} />
        {!filePath ? (
          <div className="document-scroll scroller document-pane-empty">
            {showHeader ? (
              <div className="pane-empty-card">
                <Columns2 size={24} strokeWidth={1.6} aria-hidden="true" />
                <strong>{side === "left" ? tr("左栏未打开文件") : tr("右栏未打开文件")}</strong>
                <p>{tr("从侧边栏拖入文件或选择文件，即可并排查看。")}</p>
                <div className="pane-empty-actions">
                  {siblingFile && onDuplicateSibling ? (
                    <button type="button" className="btn btn-sm" onClick={onDuplicateSibling}>
                      <Copy size={13} aria-hidden="true" />
                      {tr("打开与另一栏相同的文件")}
                    </button>
                  ) : null}
                  <button type="button" className="btn btn-sm" onClick={onRequestSearch}>
                    <Search size={13} aria-hidden="true" />
                    {tr("搜索文件")}
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ textAlign: "center", color: "var(--text-muted)" }}>
                <p>{tr("在侧边栏选择文件以开始阅读")}</p>
                <button type="button" className="btn" onClick={onRequestCreateFile}>
                  <FilePlus2 size={14} aria-hidden="true" />
                  {tr("新建文件")}
                </button>
              </div>
            )}
          </div>
        ) : error ? (
          <div className="document-scroll" role="alert">{tr("无法打开：{0}", error.message)}</div>
        ) : held ? (
          <PaneReader
            key={held.key}
            content={held.content}
            localMedia={held.source}
            animateEnter={false}
            onWikiLink={ignoreLink}
            onOpenExternalURL={ignoreLink}
          />
        ) : !currentFile || pending ? null : tooLarge ? (
          <div className="document-scroll">{tr("文件大小超过 3 MB。请使用外部编辑器打开。")}</div>
        ) : fileStat.kind === "markdown" ? (
          markdownMode.active && MarkdownEditor ? (
            <MarkdownEditor
              start={markdownMode.active}
              focusOnMount={isActive && visible}
              onFinish={() => void markdownMode.finish()}
              {...annotationProps}
              ref={docScrollRef}
              value={content}
              fileKey={loadedKey}
              onChange={handleEditorChange}
              onSaveNow={() => void flushSave()}
              onWikiLink={handlePaneWikiLink}
              onOpenExternalURL={onOpenExternalURL}
              onRelativeLink={handlePaneRelativeLink}
            />
          ) : (
            <PaneReader
              key={loadedKey}
              annotationProps={{ ...annotationProps, onEdit: markdownMode.start }}
              ref={docScrollRef}
              content={content}
              animateEnter={false}
              localMedia={localMediaSource}
              onWikiLink={handlePaneWikiLink}
              onOpenExternalURL={onOpenExternalURL}
              onRelativeLink={handlePaneRelativeLink}
            />
          )
        ) : fileStat.kind === "code" && CodeViewer ? (
          <CodeViewer
            ref={docScrollRef}
            value={content}
            filePath={filePath}
            fileKey={`${rootDir}::${filePath}`}
            readOnly={!isEditableCurrent || fileStat.size > MAX_TEXT_BYTES}
            onChange={handleEditorChange}
            onSaveNow={() => void flushSave()}
            onCopy={(text) => {
              void AppService.copyText(text);
              onNotify(tr("源码已复制到剪贴板"));
            }}
            onOutlineChange={setCodeOutline}
            onActiveLineChange={setActiveCodeLine}
            onLinesChange={handleCodeLinesChange}
          />
        ) : (
          <RichFileViewer
            ref={docScrollRef}
            stat={fileStat}
            content={content}
            fileUrl={fileUrl}
            fileKey={`${rootDir}::${filePath}`}
            readOnly={!isEditableCurrent || fileStat.size > MAX_TEXT_BYTES}
            onChange={handleEditorChange}
            onSaveNow={() => void flushSave()}
            onCopy={(text) => {
              void AppService.copyText(text);
              onNotify(tr("已复制到剪贴板"));
            }}
            onOutlineChange={setCodeOutline}
            onActiveLineChange={setActiveCodeLine}
            onLinesChange={handleCodeLinesChange}
            onOpenExternal={() => {
              void AppService.openFileExternal(rootDir, filePath).catch((err) =>
                onNotify(tr("打开失败：{0}", err instanceof Error ? err.message : String(err)), "error")
              );
            }}
            onRevealInFinder={() => {
              void AppService.revealInFinder(`${rootDir}/${filePath}`);
            }}
          />
        )}
      </div>
    </section>
  );
});
