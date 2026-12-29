import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Code2, ExternalLink, File, FileText, Film, Globe, Image as ImageIcon, PanelTop, RefreshCw, X } from "lucide-react";
import { AppService, type FileStat } from "../mygo";
import { useAnnotations } from "../hooks/useAnnotations";
import type { Notify } from "../lib/notify";
import type { ReaderImage } from "../lib/readerImages";
import {
  buildContinuousOutline,
  continuousDocKind,
  docHeadingPrefix,
  docOrdinal,
  docSectionId,
  docTitle,
  positionAt,
  type ContinuousDocKind,
  type ContinuousOutlineDoc,
  type ContinuousPosition,
} from "../lib/fileSelection";
import { MarkdownCodeBlock } from "./CodeBlock";
import { ImageLightbox } from "./ImageLightbox";
import {
  MarkdownArticle,
  extractOutline,
  findFragmentHeading,
  scrollToReaderElement,
  useReaderNavigation,
  type OutlineHeading,
} from "./MarkdownReader";
import type { LineRange } from "../lib/history";
import { SelectionToolbar } from "./SelectionToolbar";
import { MediaPlayer, ScrollTrapFrame } from "./Embeds";
import { DocumentFindBar, useDocumentFind, type DocumentFindHandle } from "./DocumentFindBar";
import { mediaKindOf } from "../lib/localMedia";

/** Text larger than this is not inlined in the stream (it opens on its own instead). */
export const CONTINUOUS_MAX_TEXT_BYTES = 1024 * 1024;
/** How many files load at once. */
const LOAD_CONCURRENCY = 4;
/** Where (from the scroller's top) a section counts as the one being read. */
const SPY_LINE = 96;

export type ContinuousDoc =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; kind: "markdown" | "text"; stat: FileStat; content: string }
  | { status: "ready"; kind: "image" | "media" | "html" | "pdf"; stat: FileStat; url: string }
  | { status: "ready"; kind: "card"; stat: FileStat };

export interface ContinuousReaderHandle extends DocumentFindHandle {
  /** Scrolls to a document (and a `#fragment` inside it); false when it is not in the stream. */
  scrollToDoc: (path: string, fragment?: string) => boolean;
  /** Scrolls to a heading by its prefixed id (`doc-0-h-2`). */
  scrollToHeading: (headingId: string) => void;
}

export interface ContinuousReaderProps {
  rootDir: string;
  /** The selected files, in file tree order (at least two). */
  files: string[];
  /** A new value reloads every document (after an AI edit or a sync). */
  reloadToken?: number;
  /** Opens one document on its own (to edit it, or to view a PDF / video). */
  onOpenFile: (path: string) => void;
  /** Takes a document out of the stream. */
  onRemove: (path: string) => void;
  onWikiLink: (fromPath: string, target: string) => void;
  onRelativeLink: (fromPath: string, href: string) => void;
  onOpenExternalURL: (url: string) => void;
  /** Sends selected text to the AI panel; undefined without the AI plugin. */
  onAISelection?: (path: string, text: string) => void;
  onLineHistory?: (path: string, range: LineRange) => void;
  onNotify: Notify;
  /** The two-level outline, whenever a document finishes loading. */
  onOutlineChange?: (docs: ContinuousOutlineDoc[]) => void;
  /** The document and heading being read, as the stream scrolls. */
  onPositionChange?: (position: ContinuousPosition | null) => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbort(err: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (err instanceof DOMException && err.name === "AbortError");
}

async function loadContinuousDoc(rootDir: string, path: string, signal: AbortSignal): Promise<ContinuousDoc> {
  const stat = await AppService.statFile.with({ signal })(rootDir, path);
  const kind: ContinuousDocKind = continuousDocKind(stat, CONTINUOUS_MAX_TEXT_BYTES);
  if (kind === "image" || kind === "media" || kind === "html" || kind === "pdf") {
    const url = await AppService.getFileURL.with({ signal })(rootDir, path);
    return url ? { status: "ready", kind, stat, url } : { status: "ready", kind: "card", stat };
  }
  if (kind === "markdown" || kind === "text") {
    const content = await AppService.readFile.with({ signal })(rootDir, path);
    return { status: "ready", kind, stat, content };
  }
  return { status: "ready", kind: "card", stat };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Why a file is a card instead of inline content. */
function cardReason(stat: FileStat): string {
  if (stat.kind === "pdf") return tr("PDF 文档");
  if (stat.kind === "media") return tr("音视频文件");
  if (stat.kind === "html") return tr("网页文件");
  if (stat.kind === "image") return tr("图片过大，无法内嵌");
  if (stat.isBinary) return tr("二进制文件");
  return tr("文件过大（{0}），无法内嵌", formatSize(stat.size));
}

/** Opens a file with the system's default application. */
function openExternal(rootDir: string, path: string, onNotify: Notify) {
  void AppService.openFileExternal(rootDir, path).catch((err) =>
    onNotify(tr("无法使用默认应用打开：{0}", errorText(err)), "error")
  );
}

/** An HTML page in the stream: sandboxed preview (scroll-locked) or its source. */
function HtmlEmbed({ rootDir, path, url, stat, onOpenFile }: { rootDir: string; path: string; url: string; stat: FileStat; onOpenFile: (path: string) => void }) {
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [source, setSource] = useState<{ status: "idle" | "loading" | "ready" | "error"; text: string }>({ status: "idle", text: "" });
  const tooLarge = stat.size > CONTINUOUS_MAX_TEXT_BYTES;
  useEffect(() => {
    if (mode !== "source" || source.status !== "idle" || tooLarge) return;
    const controller = new AbortController();
    setSource({ status: "loading", text: "" });
    AppService.readFile
      .with({ signal: controller.signal })(rootDir, path)
      .then((text) => !controller.signal.aborted && setSource({ status: "ready", text }))
      .catch((err) => !controller.signal.aborted && setSource({ status: "error", text: errorText(err) }));
    return () => controller.abort();
    // Loaded once per section; later toggles reuse it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);
  return (
    <div className="cr-embed">
      <div className="cr-embed-bar">
        <div className="segmented-control" role="tablist" aria-label={tr("切换 HTML 视图")}>
          <button type="button" role="tab" aria-selected={mode === "preview"} className={`seg-btn ${mode === "preview" ? "active" : ""}`} onClick={() => setMode("preview")}>
            <Globe size={12} aria-hidden="true" />
            {tr("预览")}
          </button>
          <button type="button" role="tab" aria-selected={mode === "source"} className={`seg-btn ${mode === "source" ? "active" : ""}`} onClick={() => setMode("source")}>
            <Code2 size={12} aria-hidden="true" />
            {tr("源码")}
          </button>
        </div>
        <span className="cr-embed-spacer" />
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => onOpenFile(path)}>
          <PanelTop size={13} aria-hidden="true" />
          {tr("单独打开")}
        </button>
      </div>
      {mode === "preview" ? (
        <ScrollTrapFrame variant="html" src={url} title={docTitle(path)} sandbox="allow-scripts allow-forms allow-popups" />
      ) : tooLarge ? (
        <div className="cr-doc-status">{tr("源码过大（{0}），请单独打开查看", formatSize(stat.size))}</div>
      ) : source.status === "ready" ? (
        <div className="markdown-prose">
          <MarkdownCodeBlock code={source.text} info="html" />
        </div>
      ) : source.status === "error" ? (
        <div className="cr-doc-status">
          <div className="notice-banner warn" role="alert">{tr("无法读取此文件：{0}", source.text)}</div>
        </div>
      ) : (
        <div className="cr-doc-status" role="status">
          <RefreshCw size={13} className="icon-spin" aria-hidden="true" />
          {tr("正在读取…")}
        </div>
      )}
    </div>
  );
}

/** A PDF in the stream: WebKit's own viewer in a scroll-locked frame. */
function PdfEmbed({ rootDir, path, url, onOpenFile, onNotify }: { rootDir: string; path: string; url: string; onOpenFile: (path: string) => void; onNotify: Notify }) {
  return (
    <div className="cr-embed">
      <div className="cr-embed-bar">
        <span className="cr-embed-kind">
          <FileText size={12} aria-hidden="true" />
          PDF
        </span>
        <span className="cr-embed-spacer" />
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => onOpenFile(path)}>
          <PanelTop size={13} aria-hidden="true" />
          {tr("单独打开")}
        </button>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => openExternal(rootDir, path, onNotify)}>
          <ExternalLink size={13} aria-hidden="true" />
          {tr("默认应用打开")}
        </button>
      </div>
      <ScrollTrapFrame variant="pdf" src={url} title={docTitle(path)} />
    </div>
  );
}

function CardIcon({ stat }: { stat: FileStat }) {
  if (stat.kind === "pdf") return <FileText size={18} aria-hidden="true" />;
  if (stat.kind === "media") return <Film size={18} aria-hidden="true" />;
  if (stat.kind === "image") return <ImageIcon size={18} aria-hidden="true" />;
  return <File size={18} aria-hidden="true" />;
}

interface SectionProps {
  index: number;
  path: string;
  doc: ContinuousDoc;
  rootDir: string;
  scrollRoot: React.RefObject<HTMLDivElement | null>;
  onOpenFile: (path: string) => void;
  onRemove: (path: string) => void;
  onWikiLink: (fromPath: string, target: string) => void;
  onRelativeLink: (fromPath: string, href: string) => void;
  onOpenExternalURL: (url: string) => void;
  onAISelection?: (path: string, text: string) => void;
  onLineHistory?: (path: string, range: LineRange) => void;
  onNotify: Notify;
  onImage: (image: ReaderImage) => void;
  navigate?: ReturnType<typeof useReaderNavigation>;
}

/** The section head: number, file name (opens it on its own), folder, remove. */
function SectionHead({ index, path, onOpenFile, onRemove }: Pick<SectionProps, "index" | "path" | "onOpenFile" | "onRemove">) {
  const slash = path.lastIndexOf("/");
  const folder = slash >= 0 ? path.slice(0, slash) : "";
  const title = docTitle(path);
  return (
    <header className="cr-doc-head">
      <span className="cr-doc-ordinal" aria-hidden="true">{docOrdinal(index)}</span>
      <div className="cr-doc-titles">
        <button
          type="button"
          className="cr-doc-title"
          onClick={() => onOpenFile(path)}
          title={tr("单独打开「{0}」（可编辑）", path)}
        >
          {title}
        </button>
        <span className="cr-doc-path" title={path}>{folder || tr("根目录")}</span>
      </div>
      <button
        type="button"
        className="icon-btn cr-doc-remove"
        onClick={() => onRemove(path)}
        data-tip={tr("从连贯阅读中移除")}
        aria-label={tr("从连贯阅读中移除「{0}」", title)}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </header>
  );
}

/**
 * One Markdown document in the stream. It owns its annotations, so a highlight
 * or comment made here is written to this file's notes and to no other.
 */
function MarkdownSection({ index, path, content, rootDir, scrollRoot, onWikiLink, onRelativeLink, onOpenExternalURL, onAISelection, onLineHistory, onNotify, onImage, navigate }: Omit<SectionProps, "doc" | "onOpenFile" | "onRemove"> & { content: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const handleError = useCallback((msg: string) => onNotify(msg, "error"), [onNotify]);
  const notes = useAnnotations(rootDir, path, content, handleError);
  const prefix = docHeadingPrefix(index);
  const localMedia = useMemo(() => ({ rootDir, filePath: path }), [rootDir, path]);
  const handleAI = useMemo(
    () => (onAISelection ? (text: string) => onAISelection(path, text) : undefined),
    [onAISelection, path]
  );
  const handleHistory = useMemo(
    () => (onLineHistory ? (range: LineRange) => onLineHistory(path, range) : undefined),
    [onLineHistory, path]
  );
  const handleAnchor = useCallback(
    (fragment: string) => {
      const jump = () => {
        const host = hostRef.current;
        const target = host ? findFragmentHeading(host, fragment, prefix) : null;
        if (target) scrollToReaderElement(target);
      };
      if (navigate) navigate(jump, index);
      else jump();
    },
    [prefix, navigate, index]
  );
  return (
    <>
      <div ref={hostRef} className="cr-doc-body">
        <MarkdownArticle
          content={content}
          localMedia={localMedia}
          idPrefix={prefix}
          onWikiLink={(target) => onWikiLink(path, target)}
          onRelativeLink={(href) => onRelativeLink(path, href)}
          onOpenExternalURL={onOpenExternalURL}
          onAnchor={handleAnchor}
          onImage={onImage}
        />
      </div>
      {/* Read-only: no onEdit, so the toolbar offers highlight / comment / copy / history / AI only. */}
      <SelectionToolbar key={prefix} host={hostRef} scrollRoot={scrollRoot} notes={notes} onAI={handleAI} onHistory={handleHistory} />
    </>
  );
}

/** The body of one document, by kind; Markdown goes through MarkdownSection. */
export function ContinuousDocBody(props: SectionProps) {
  const { doc, path, rootDir, onOpenFile, onImage, onNotify } = props;
  if (doc.status === "loading") {
    return (
      <div className="cr-doc-status" role="status">
        <RefreshCw size={13} className="icon-spin" aria-hidden="true" />
        {tr("正在读取…")}
      </div>
    );
  }
  if (doc.status === "error") {
    return (
      <div className="cr-doc-status">
        <div className="notice-banner warn" role="alert">
          {tr("无法读取此文件：{0}", doc.message)}
        </div>
      </div>
    );
  }
  if (doc.kind === "markdown") {
    return <MarkdownSection {...props} content={doc.content} />;
  }
  if (doc.kind === "text") {
    const info = doc.stat.ext.replace(/^\./, "") || "text";
    return (
      <div className="cr-doc-body markdown-prose">
        <MarkdownCodeBlock code={doc.content} info={info} />
      </div>
    );
  }
  if (doc.kind === "media") {
    // Video unless the extension says audio.
    const kind = mediaKindOf(path) ?? "video";
    return (
      <div className="cr-doc-body">
        <MediaPlayer src={doc.url} kind={kind} title={path.split("/").pop() ?? path} onOpenExternal={() => openExternal(rootDir, path, onNotify)} />
      </div>
    );
  }
  if (doc.kind === "html") {
    return <HtmlEmbed rootDir={rootDir} path={path} url={doc.url} stat={doc.stat} onOpenFile={onOpenFile} />;
  }
  if (doc.kind === "pdf") {
    return <PdfEmbed rootDir={rootDir} path={path} url={doc.url} onOpenFile={onOpenFile} onNotify={onNotify} />;
  }
  if (doc.kind === "image") {
    const image = { src: doc.url, alt: docTitle(path) };
    return (
      <div className="cr-doc-body markdown-prose cr-doc-image">
        <img
          src={doc.url}
          alt={image.alt}
          loading="lazy"
          decoding="async"
          role="button"
          tabIndex={0}
          title={tr("查看原图")}
          onClick={() => onImage(image)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== " ") return;
            e.preventDefault();
            onImage(image);
          }}
        />
      </div>
    );
  }
  return (
    <button type="button" className="cr-doc-card" onClick={() => onOpenFile(path)}>
      <span className="cr-doc-card-icon"><CardIcon stat={doc.stat} /></span>
      <span className="cr-doc-card-text">
        <strong>{cardReason(doc.stat)}</strong>
        <span>{tr("单独打开查看 · {0}", formatSize(doc.stat.size))}</span>
      </span>
      <ArrowUpRight size={15} aria-hidden="true" />
    </button>
  );
}

/** One section of the stream: head and body. */
export function ContinuousSection(props: SectionProps) {
  return (
    <section
      id={docSectionId(props.index)}
      className="cr-doc"
      data-doc-path={props.path}
      data-doc-index={props.index}
      aria-label={tr("第 {0} 篇：{1}", props.index + 1, docTitle(props.path))}
    >
      <SectionHead index={props.index} path={props.path} onOpenFile={props.onOpenFile} onRemove={props.onRemove} />
      <ContinuousDocBody {...props} />
    </section>
  );
}

/**
 * Continuous reading: the selected files as one read-only stream, in file tree
 * order, inside the reader's own scroller and column. Files load a few at a
 * time; leaving a file out of the selection (or switching folders) cancels its
 * request, and one file that fails to load only marks its own section.
 */
export const ContinuousReader = React.forwardRef<ContinuousReaderHandle, ContinuousReaderProps>(function ContinuousReader(
  { rootDir, files, reloadToken = 0, onOpenFile, onRemove, onWikiLink, onRelativeLink, onOpenExternalURL, onAISelection, onLineHistory, onNotify, onOutlineChange, onPositionChange },
  ref
) {
  useLocale();
  const shellRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [docs, setDocs] = useState<Record<string, ContinuousDoc>>({});
  const [lightbox, setLightbox] = useState<ReaderImage | null>(null);
  // Requests belong to one root and one reload: changing either starts over.
  const gen = useRef({ key: "", requested: new Set<string>(), controllers: new Map<string, AbortController>() });

  const readyDocsCount = useMemo(
    () => files.reduce((n, p) => (docs[p]?.status === "ready" ? n + 1 : n), 0),
    [docs, files]
  );

  const scope = JSON.stringify([rootDir, reloadToken, files]);
  const navigate = useReaderNavigation(scrollRef, scope);
  const find = useDocumentFind({
    containerRef: shellRef,
    getScroller: () => scrollRef.current,
    contentKey: `${rootDir}:${reloadToken}:${files.join("\n")}:${readyDocsCount}`,
    scopeKey: `${rootDir}:${files.join("\n")}`,
    enabled: files.length > 0,
  });

  useEffect(() => {
    const key = `${rootDir}\n${reloadToken}`;
    let g = gen.current;
    if (g.key !== key) {
      for (const c of g.controllers.values()) c.abort();
      g = gen.current = { key, requested: new Set(), controllers: new Map() };
      setDocs({});
    }
    const wanted = new Set(files);
    for (const p of [...g.requested]) {
      if (wanted.has(p)) continue;
      g.requested.delete(p);
      g.controllers.get(p)?.abort();
      g.controllers.delete(p);
    }
    setDocs((prev) => {
      const stale = Object.keys(prev).filter((p) => !wanted.has(p));
      if (!stale.length) return prev;
      const next = { ...prev };
      for (const p of stale) delete next[p];
      return next;
    });

    const queue = files.filter((p) => !g.requested.has(p));
    if (!queue.length || !rootDir) return;
    for (const p of queue) g.requested.add(p);
    setDocs((prev) => {
      const next = { ...prev };
      for (const p of queue) next[p] = { status: "loading" };
      return next;
    });
    const mine = g;
    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length) {
        const path = queue[cursor++]!;
        if (gen.current !== mine || !mine.requested.has(path)) continue;
        const controller = new AbortController();
        mine.controllers.set(path, controller);
        let result: ContinuousDoc;
        try {
          result = await loadContinuousDoc(rootDir, path, controller.signal);
        } catch (err) {
          if (isAbort(err, controller.signal)) continue;
          result = { status: "error", message: errorText(err) };
        } finally {
          if (mine.controllers.get(path) === controller) mine.controllers.delete(path);
        }
        if (controller.signal.aborted || gen.current !== mine || !mine.requested.has(path)) continue;
        setDocs((prev) => ({ ...prev, [path]: result }));
      }
    };
    for (let i = 0; i < Math.min(LOAD_CONCURRENCY, queue.length); i++) void worker();
  }, [files, rootDir, reloadToken]);

  // Leaving continuous reading cancels whatever is still loading.
  useEffect(
    () => () => {
      for (const c of gen.current.controllers.values()) c.abort();
      gen.current = { key: "", requested: new Set(), controllers: new Map() };
    },
    []
  );

  const outline = useMemo(() => {
    const headings = new Map<string, OutlineHeading[]>();
    for (const p of files) {
      const d = docs[p];
      if (d?.status === "ready" && d.kind === "markdown") headings.set(p, extractOutline(d.content));
    }
    return buildContinuousOutline(files, (p) => headings.get(p));
  }, [docs, files]);

  const onOutlineChangeRef = useRef(onOutlineChange);
  onOutlineChangeRef.current = onOutlineChange;
  useEffect(() => {
    onOutlineChangeRef.current?.(outline);
  }, [outline]);

  // Scroll-spy: the document and heading at the reading line.
  const onPositionRef = useRef(onPositionChange);
  onPositionRef.current = onPositionChange;
  const lastPosition = useRef<string>("");
  const measure = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const base = scroller.getBoundingClientRect().top;
    const sections = Array.from(scroller.querySelectorAll<HTMLElement>("section.cr-doc")).map((el) => {
      const prefix = docHeadingPrefix(Number(el.dataset.docIndex));
      return {
        path: el.dataset.docPath ?? "",
        top: el.getBoundingClientRect().top - base,
        headings: Array.from(el.querySelectorAll<HTMLElement>("h1[id], h2[id], h3[id], h4[id]"))
          .filter((h) => h.id.startsWith(prefix))
          .map((h) => ({ id: h.id, top: h.getBoundingClientRect().top - base })),
      };
    });
    // At the very bottom the last document is current, however short it is.
    const atEnd = scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
    const pos = atEnd && sections.length
      ? positionAt(sections.slice(-1), Number.POSITIVE_INFINITY)
      : positionAt(sections, SPY_LINE);
    const key = pos ? `${pos.path}\n${pos.headingId ?? ""}` : "";
    if (key === lastPosition.current) return;
    lastPosition.current = key;
    onPositionRef.current?.(pos);
  }, []);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [measure]);

  // Loading documents moves everything below them.
  useEffect(() => {
    const frame = window.requestAnimationFrame(measure);
    return () => window.cancelAnimationFrame(frame);
  }, [docs, files, measure]);

  useEffect(
    () => () => {
      lastPosition.current = "";
      onPositionRef.current?.(null);
    },
    []
  );

  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const onAnimEnd = (e: AnimationEvent) => {
      if (e.animationName === "fr-heading-flash") (e.target as HTMLElement).classList.remove("heading-flash");
    };
    root.addEventListener("animationend", onAnimEnd);
    return () => root.removeEventListener("animationend", onAnimEnd);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      scrollToDoc(path, fragment) {
        const scroller = scrollRef.current;
        const index = files.indexOf(path);
        if (!scroller || index < 0) return false;
        const section = scroller.querySelector<HTMLElement>(`#${docSectionId(index)}`);
        if (!section) return false;
        navigate(() => {
          const heading = fragment ? findFragmentHeading(section, fragment, docHeadingPrefix(index)) : null;
          scrollToReaderElement(heading ?? section);
        }, fragment ? index : index - 1);
        return true;
      },
      scrollToHeading(headingId) {
        const index = /^doc-(\d+)-/.exec(headingId)?.[1];
        navigate(() => {
          const el = scrollRef.current?.querySelector<HTMLElement>(`#${CSS.escape(headingId)}`);
          if (el) scrollToReaderElement(el);
        }, index ? Number(index) : undefined);
      },
      openFind: find.openFind,
      findStep: find.step,
      closeFind: find.closeFind,
      isFindOpen: find.isOpen,
    }),
    [files, navigate, find.closeFind, find.isOpen, find.openFind, find.step]
  );

  return (
    <div ref={shellRef} className="continuous-reader-shell">
      <DocumentFindBar find={find} />
      <div ref={scrollRef} className="document-scroll scroller continuous-reader" aria-label={tr("连贯阅读：共 {0} 篇", files.length)}>
        <div className="document-measure">
          {files.map((path, index) => (
            <ContinuousSection
              key={path}
              index={index}
              path={path}
              doc={docs[path] ?? { status: "loading" }}
              rootDir={rootDir}
              scrollRoot={scrollRef}
              onOpenFile={onOpenFile}
              onRemove={onRemove}
              onWikiLink={onWikiLink}
              onRelativeLink={onRelativeLink}
              onOpenExternalURL={onOpenExternalURL}
              onAISelection={onAISelection}
              onLineHistory={onLineHistory}
              onNotify={onNotify}
              onImage={setLightbox}
              navigate={navigate}
            />
          ))}
          <div className="cr-end" aria-hidden="true">{tr("— 共 {0} 篇 · 已读完 —", files.length)}</div>
        </div>
      </div>
      {lightbox ? <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} /> : null}
    </div>
  );
});
