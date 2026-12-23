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
import { ChangeSet, EditorState, type TransactionSpec } from "@codemirror/state";
import { reading, trackPosition } from "../lib/reading";
import { BlockHistories } from "../lib/blockHistory";
import { diffChange, sourceOffset, type TextChange } from "../lib/markdownBlocks";
import type { Span } from "../lib/annotations";
import { AppService, type FileStat } from "../mygo";
import { SaveQueue } from "../lib/saveQueue";
import { useMarkdownMode, type StartEditing } from "../hooks/useMarkdownMode";
import { useAnnotations } from "../hooks/useAnnotations";
import { findActiveOutlineId } from "../lib/codeOutline";
import { getCodeLanguageIcon } from "../lib/codeIcons";
import type { Notify } from "../lib/notify";
import type { PaneSide } from "../lib/splitView";
import { MarkdownEditor } from "./MarkdownEditor";
import {
  MarkdownReader,
  extractOutline,
  type BlockEditHost,
  type DocumentScrollHandle,
  type OutlineHeading,
} from "./MarkdownReader";
import { CodeViewer } from "./CodeViewer";
import { RichFileViewer } from "./RichFileViewer";
import type { NoteProps } from "./SelectionToolbar";

export const MAX_TEXT_BYTES = 3 * 1024 * 1024;

export type PaneSaveState = "saved" | "saving" | "dirty" | "error";

export interface PaneSnapshot {
  filePath: string;
  fileStat: FileStat | null;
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

export interface DocumentPaneHandle {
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
  onAISelection: (side: PaneSide, filePath: string, text: string) => void;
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
  const [fileStat, setFileStat] = useState<FileStat | null>(null);
  const [fileUrl, setFileUrl] = useState<string>("");
  const [content, setContent] = useState<string>("");
  const [loadedKey, setLoadedKey] = useState<string>("");
  const [codeOutline, setCodeOutline] = useState<OutlineHeading[]>([]);
  const [activeCodeLine, setActiveCodeLine] = useState<number>(0);
  const [saveState, setSaveState] = useState<PaneSaveState>("saved");

  const [saves] = useState(() => new SaveQueue());
  const [histories] = useState(() => new BlockHistories());
  const sectionRef = useRef<HTMLElement>(null);
  // The file as last written, ahead of `content` until the next render.
  const textRef = useRef(content);
  textRef.current = content;
  const saveTimerRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const docScrollRef = useRef<DocumentScrollHandle | null>(null);
  const pendingLinkRef = useRef<{ line?: number; fragment?: string } | null>(null);
  const pendingScrollRef = useRef<number | null>(null);
  const lastConsumedLinkNonceRef = useRef(0);
  const lastConsumedScrollNonceRef = useRef(0);
  const currentRef = useRef({ rootDir, filePath, loadedKey });
  currentRef.current = { rootDir, filePath, loadedKey };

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
  const readingKey = loadedKey === `${rootDir}::${filePath}` ? JSON.stringify([rootDir, filePath]) : "";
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

  const isEditableCurrent = Boolean(editRoot);
  const isMarkdownFile = !fileStat || fileStat.kind === "markdown";

  useEffect(() => {
    setCodeOutline([]);
    setActiveCodeLine(0);
  }, [rootDir, filePath]);

  const loadFileContent = useCallback(
    async (targetRoot: string, targetPath: string) => {
      if (!targetRoot || !targetPath) {
        setFileStat(null);
        setFileUrl("");
        setContent("");
        setLoadedKey("");
        setSaveState("saved");
        return;
      }
      if (saves.dirty) return;
      const seq = ++loadSeqRef.current;
      try {
        const stat = await AppService.statFile(targetRoot, targetPath);
        const needsUrl =
          stat.kind === "pdf" ||
          stat.kind === "image" ||
          stat.kind === "media" ||
          stat.kind === "html";

        const url = needsUrl ? await AppService.getFileURL(targetRoot, targetPath).catch(() => "") : "";
        const readableText = !stat.isBinary || stat.ext === ".svg";
        const text =
          readableText && stat.size <= MAX_TEXT_BYTES
            ? await AppService.readFile(targetRoot, targetPath)
            : "";
        if (seq !== loadSeqRef.current || saves.dirty) return;
        setFileStat(stat);
        setFileUrl(url);
        setContent(text);
        setLoadedKey(`${targetRoot}::${targetPath}`);
        setSaveState("saved");
      } catch {
        if (seq !== loadSeqRef.current || saves.dirty) return;
        setFileStat(null);
        setFileUrl("");
        setContent("");
        setLoadedKey("");
        onFileMissing(side, targetRoot, targetPath);
      }
    },
    [onFileMissing, saves, side]
  );

  useEffect(() => {
    void loadFileContent(rootDir, filePath);
    return () => {
      loadSeqRef.current++;
    };
  }, [rootDir, filePath, loadFileContent]);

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

  const writeContent = useCallback(
    (next: string) => {
      if (!editRoot || !filePath) return;
      textRef.current = next;
      setContent(next);
      loadSeqRef.current++;
      saves.enqueue(() => AppService.writeFile(editRoot, filePath, next));
      setSaveState("dirty");
      onContentEdited?.(side, editRoot, filePath, next);
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        void flushSave();
      }, 450);
    },
    [editRoot, filePath, flushSave, onContentEdited, saves, side]
  );

  // The full-page editor and code views change the file outside block history.
  const handleEditorChange = useCallback(
    (next: string) => {
      histories.clear(currentRef.current.loadedKey);
      writeContent(next);
    },
    [histories, writeContent]
  );

  const markdownPath =
    fileStat?.kind === "markdown" &&
    fileStat.size <= MAX_TEXT_BYTES &&
    loadedKey === `${rootDir}::${filePath}`
      ? filePath
      : "";

  const handleAnnotationError = useCallback((msg: string) => onNotify(msg, "error"), [onNotify]);
  const annotations = useAnnotations(rootDir, markdownPath, content, handleAnnotationError);
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;

  /** Writes one change made in the reader (block edit, format, undo) and moves the notes with it. */
  const applyReaderChange = useCallback(
    (key: string, change: TextChange): string => {
      const prev = textRef.current;
      if (currentRef.current.loadedKey !== key) return prev;
      const next = prev.slice(0, change.from) + change.insert + prev.slice(change.to);
      if (next === prev) return prev;
      writeContent(next);
      const notes = annotationsRef.current;
      if (notes.notes.length) {
        // Notes address the file with "\n" line breaks.
        const crlf = prev.includes("\r") || next.includes("\r");
        const before = crlf ? prev.replace(/\r\n?/g, "\n") : prev;
        const after = crlf ? next.replace(/\r\n?/g, "\n") : next;
        const mapped = crlf ? diffChange(before, after) : change;
        notes.mapChanges(after, ChangeSet.of([mapped], before.length).desc);
      }
      return textRef.current;
    },
    [writeContent]
  );

  const markdownMode = useMarkdownMode(
    markdownPath ? loadedKey : "",
    isEditableCurrent,
    docScrollRef,
    flushSave
  );

  const canBlockEdit = Boolean(markdownMode.start) && Boolean(markdownPath);
  const blockEdit: BlockEditHost | undefined = useMemo(
    () =>
      canBlockEdit
        ? {
            apply: (change) => applyReaderChange(loadedKey, change),
            commit: (before, after) => {
              if (before !== after) histories.get(loadedKey).record(before, after);
            },
            save: () => void flushSave(),
          }
        : undefined,
    [applyReaderChange, canBlockEdit, flushSave, histories, loadedKey]
  );

  // Full-page editing starts from the reader with no block left open.
  const startMarkdownEdit = markdownMode.start;
  const startFullEdit = useCallback(
    (span?: Span, format?: TransactionSpec) => {
      docScrollRef.current?.commitBlockEdit?.();
      startMarkdownEdit?.(span, format);
    },
    [startMarkdownEdit]
  );

  // The reader's double-click and selection-toolbar formats act on one block, in place.
  const readerEdit: StartEditing = useCallback(
    (span, format) => {
      if (!span) return;
      if (!format) {
        docScrollRef.current?.editBlockAt?.(sourceOffset(textRef.current, span.from));
        return;
      }
      docScrollRef.current?.commitBlockEdit?.();
      const file = textRef.current;
      if (file.includes("\r")) {
        startFullEdit(span, format);
        return;
      }
      const next = EditorState.create({ doc: file, selection: { anchor: span.from, head: span.to } })
        .update(format)
        .state.doc.toString();
      if (next === file) return;
      const key = currentRef.current.loadedKey;
      applyReaderChange(key, diffChange(file, next));
      histories.get(key).record(file, next);
    },
    [applyReaderChange, histories, startFullEdit]
  );

  // ⌘Z / ⌘⇧Z in the reader undo and redo whole block edits (inside an open block CodeMirror handles them).
  const fullEditing = Boolean(markdownMode.active);
  useEffect(() => {
    if (!isActive || !blockEdit || fullEditing) return;
    const key = loadedKey;
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== "z") return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest("input, textarea, select, [contenteditable], .cm-editor")) return;
      const focused = document.activeElement;
      if (focused && focused !== document.body && !sectionRef.current?.contains(focused)) return;
      const history = histories.get(key);
      const result = e.shiftKey ? history.redo(textRef.current) : history.undo(textRef.current);
      if (!result) return;
      e.preventDefault();
      applyReaderChange(key, result.change);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [applyReaderChange, blockEdit, fullEditing, histories, isActive, loadedKey]);

  const handleSelectionAI = useCallback(
    (text: string) => {
      onAISelection(side, filePath, text);
    },
    [filePath, onAISelection, side]
  );

  const annotationProps: NoteProps = useMemo(
    () => ({
      notes: annotations,
      onAI: handleSelectionAI,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      annotations.doc,
      annotations.ready,
      annotations.notes,
      annotations.pending,
      annotations.jump,
      handleSelectionAI,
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

  // Switching between reading and editing the same file swaps views in place:
  // the reader that comes back after editing does not fade in again.
  const editedKeyRef = useRef("");
  if (markdownMode.active) editedKeyRef.current = loadedKey;

  const markdownEditing = Boolean(markdownMode.active);
  const canEditMarkdown = Boolean(markdownMode.start);

  useEffect(() => {
    onSnapshotChange(side, {
      filePath,
      fileStat,
      loadedKey,
      markdownPath,
      saveState,
      outline,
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
    loadedKey,
    markdownEditing,
    markdownPath,
    onSnapshotChange,
    outline,
    outlineAvailable,
    outlineEmptyHint,
    outlineMode,
    saveState,
    side,
  ]);

  useImperativeHandle(
    ref,
    () => ({
      flushSave,
      reload: () => loadFileContent(currentRef.current.rootDir, currentRef.current.filePath),
      getScrollRatio: () => docScrollRef.current?.getScrollRatio() ?? 0,
      setScrollRatio: (ratio: number) => docScrollRef.current?.setScrollRatio(ratio),
      scrollToHeading: (heading: OutlineHeading) => docScrollRef.current?.scrollToHeading(heading),
      scrollToLine: (line: number) => docScrollRef.current?.scrollToLine?.(line),
      scrollToAnchor: (fragment: string) => docScrollRef.current?.scrollToAnchor?.(fragment),
      startEdit: () => startFullEdit(),
      finishEdit: () => markdownMode.finish(),
      syncExternalContent: (targetRoot: string, targetPath: string, nextContent: string) => {
        if (
          currentRef.current.rootDir === targetRoot &&
          currentRef.current.filePath === targetPath &&
          currentRef.current.loadedKey === `${targetRoot}::${targetPath}` &&
          !saves.dirty
        ) {
          setContent(nextContent);
        }
      },
      isDirty: () => saves.dirty,
    }),
    [flushSave, loadFileContent, markdownMode, saves, startFullEdit]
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
      ref={sectionRef}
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
                onClick={() => (markdownMode.active ? void markdownMode.finish() : startFullEdit())}
                title={markdownMode.active ? tr("保存并返回阅读") : tr("编辑全文（双击段落可只改这一段）")}
                aria-label={markdownMode.active ? tr("完成编辑") : tr("编辑全文")}
              >
                {markdownMode.active ? <BookOpen size={13} /> : <PencilLine size={13} />}
              </button>
            ) : null}

            {onSwapPanes ? (
              <button
                type="button"
                className="icon-btn pane-header-btn"
                onClick={onSwapPanes}
                title={tr("交换左右分栏")}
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
                title={tr("关闭此栏")}
                aria-label={tr("关闭此栏")}
              >
                <X size={13} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div ref={contentRef} className="document-pane-content">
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
        ) : !fileStat || loadedKey !== `${rootDir}::${filePath}` ? (
          <div className="document-scroll" role="status">
            {tr("正在读取文件…")}
          </div>
        ) : !fileStat.isBinary && fileStat.size > MAX_TEXT_BYTES && fileStat.kind !== "html" ? (
          <div className="document-scroll">{tr("文件大小超过 3 MB。请使用外部编辑器打开。")}</div>
        ) : fileStat.kind === "markdown" ? (
          markdownMode.active ? (
            <MarkdownEditor
              start={markdownMode.active}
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
            <MarkdownReader
              key={loadedKey}
              annotationProps={{ ...annotationProps, onEdit: blockEdit ? readerEdit : undefined }}
              ref={docScrollRef}
              content={content}
              blockEdit={blockEdit}
              animateEnter={editedKeyRef.current !== loadedKey}
              onWikiLink={handlePaneWikiLink}
              onOpenExternalURL={onOpenExternalURL}
              onRelativeLink={handlePaneRelativeLink}
            />
          )
        ) : fileStat.kind === "code" ? (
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
