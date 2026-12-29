import { timings } from "../lib/performance";
import { cacheMarkdown, getCachedMarkdown } from "../lib/markdownCache";
import { readerLineTarget, readerPositionTop, readerScrollAnchor } from "../lib/readerNotes";
import { tr } from "../i18n";
import { frontmatterPreview, parseFrontmatter, type Frontmatter } from "../lib/frontmatter";
import { scrollTopFor, type ScrollAnchor } from "../lib/scrollAnchor";
import { SelectionToolbar, type NoteProps } from "./SelectionToolbar";
import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { marked, Renderer, type Token, type Tokens, type TokensList } from "marked";
import DOMPurify from "dompurify";
import { MarkdownCodeBlock } from "./CodeBlock";
import { ImageLightbox } from "./ImageLightbox";
import { constrainReaderImage, readerImageFromTarget, type ReaderImage } from "../lib/readerImages";
import type { OutlineHeading, OutlineSymbolKind } from "../lib/codeOutline";
import { resolveLocalMediaPath, type MediaKind } from "../lib/localMedia";
import type { DocumentFindTarget } from "../lib/inFileFind";
import { LocalMedia } from "./Embeds";

export type { OutlineHeading, OutlineSymbolKind };

export interface DocumentScrollHandle {
  scrollToHeading: (heading: OutlineHeading) => void;
  scrollToAnchor?: (fragment: string) => void;
  scrollToLine?: (line: number) => void;
  getScrollRatio: () => number;
  setScrollRatio: (ratio: number) => void;
  /** The first visible text as a source position (reader ↔ editor hand-off). */
  getScrollAnchor?: () => ScrollAnchor | null;
  /** Scrolls so the anchor's text sits where it was; false when it can't be located. */
  setScrollAnchor?: (anchor: ScrollAnchor) => boolean;
  /** Virtualized in-file find adapter (provided by CodeMirror editors). */
  find?: DocumentFindTarget;
}

interface MarkdownReaderProps {
  annotationProps?: NoteProps;
  content: string;
  onWikiLink: (target: string) => void;
  onOpenExternalURL: (url: string) => void;
  onRelativeLink?: (href: string) => void;
  /** Fade in on mount; off when returning from editing the same file. */
  animateEnter?: boolean;
  /** The repository file shown: local audio / video references play inline. */
  localMedia?: LocalMediaSource;
}

export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

export function extractOutline(md: string): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  let inFence = false;
  const lines = md.split("\n");
  // YAML frontmatter (and its `# comments`) is not part of the document.
  for (let i = parseFrontmatter(md)?.endLine ?? 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (m && m[1] && m[2]) {
      const text = m[2].replace(/[#*_`[\]]/g, "").trim();
      headings.push({
        level: m[1].length,
        text,
        id: "h-" + headings.length,
        lineNumber: i + 1,
      });
    }
  }
  return headings;
}

type RenderedSegment =
  | { kind: "html"; html: string }
  | { kind: "code"; code: string; info: string }
  | { kind: "blockquote"; children: RenderedSegment[] }
  | { kind: "list"; ordered: boolean; start: number; items: RenderedListItem[] }
  | { kind: "media"; path: string; media: MediaKind; title: string };

/** Resolves `![](x.mp4)` references to repository paths; null leaves them alone. */
type MediaResolver = (href: string) => { path: string; kind: MediaKind } | null;

/** The media file a paragraph consists of (`![demo](assets/demo.mp4)` on its own), if any. */
function paragraphMedia(token: Token, resolve?: MediaResolver): { path: string; kind: MediaKind; title: string } | null {
  if (!resolve || token.type !== "paragraph") return null;
  const inline = ((token as Tokens.Paragraph).tokens ?? []).filter((t) => !(t.type === "text" && !t.raw.trim()));
  if (inline.length !== 1 || inline[0]!.type !== "image") return null;
  const img = inline[0] as Tokens.Image;
  const hit = resolve(img.href ?? "");
  if (!hit) return null;
  return { ...hit, title: (img.text || "").trim() || (hit.path.split("/").pop() ?? hit.path) };
}

interface RenderedListItem {
  task: boolean;
  checked: boolean;
  children: RenderedSegment[];
}

/** Whether a token holds a block rendered by React (a code block or a local media player). */
function tokenHasCodeBlock(token: Token, resolve?: MediaResolver): boolean {
  if (token.type === "code" || paragraphMedia(token, resolve)) return true;
  if (token.type === "blockquote") {
    return ((token as Tokens.Blockquote).tokens ?? []).some((t) => tokenHasCodeBlock(t, resolve));
  }
  if (token.type === "list") {
    return (token as Tokens.List).items.some((item) =>
      (item.tokens ?? []).some((t) => tokenHasCodeBlock(t, resolve))
    );
  }
  return false;
}

// The reader's own sanitizer instance, so its image hook never affects other
// DOMPurify users.
let readerPurifier: ReturnType<typeof DOMPurify> | null = null;
function purifier(): ReturnType<typeof DOMPurify> {
  if (!readerPurifier) {
    readerPurifier = DOMPurify(window);
    readerPurifier.addHook("afterSanitizeAttributes", (node) => {
      if (node.nodeName === "IMG") constrainReaderImage(node as Element);
    });
  }
  return readerPurifier;
}

function sanitizeHtml(raw: string): string {
  return purifier().sanitize(raw, {
    ADD_TAGS: ["button"],
    ADD_ATTR: ["data-wikilink", "data-file-href", "type", "class", "id", "target", "rel"],
  });
}

function parseTokensToSegments(
  tokens: Token[],
  links: TokensList["links"],
  renderer: Renderer,
  resolveMedia?: MediaResolver
): RenderedSegment[] {
  const segments: RenderedSegment[] = [];
  let htmlBatch: Token[] = [];

  const flushBatch = () => {
    if (htmlBatch.length === 0) return;
    const chunk = htmlBatch as unknown as TokensList;
    chunk.links = links;
    const raw = marked.parser(chunk, { gfm: true, breaks: false, renderer });
    const clean = sanitizeHtml(raw);
    if (clean.trim()) {
      segments.push({ kind: "html", html: clean });
    }
    htmlBatch = [];
  };

  for (const token of tokens) {
    const media = paragraphMedia(token, resolveMedia);
    if (media) {
      flushBatch();
      segments.push({ kind: "media", path: media.path, media: media.kind, title: media.title });
      continue;
    }
    if (token.type === "code") {
      flushBatch();
      const codeTok = token as Tokens.Code;
      segments.push({
        kind: "code",
        code: codeTok.text,
        info: codeTok.lang ?? "",
      });
      continue;
    }

    if (token.type === "blockquote" && tokenHasCodeBlock(token, resolveMedia)) {
      flushBatch();
      const bq = token as Tokens.Blockquote;
      segments.push({
        kind: "blockquote",
        children: parseTokensToSegments(bq.tokens ?? [], links, renderer, resolveMedia),
      });
      continue;
    }

    if (token.type === "list" && tokenHasCodeBlock(token, resolveMedia)) {
      flushBatch();
      const list = token as Tokens.List;
      segments.push({
        kind: "list",
        ordered: list.ordered,
        start: typeof list.start === "number" ? list.start : 1,
        items: list.items.map((item) => ({
          task: Boolean(item.task),
          checked: Boolean(item.checked),
          children: parseTokensToSegments(item.tokens ?? [], links, renderer, resolveMedia),
        })),
      });
      continue;
    }

    htmlBatch.push(token);
    // Keep large documents in browser-sized chunks. This lets CSS content
    // visibility skip layout below the viewport while preserving token order.
    if (htmlBatch.length >= 24) flushBatch();
  }

  flushBatch();
  return segments;
}

/** YAML frontmatter as one compact bar, collapsed by default. */
export function FrontmatterBar({ frontmatter }: { frontmatter: Frontmatter }) {
  const { fields } = frontmatter;
  return (
    <details className="md-frontmatter">
      <summary className="md-frontmatter-summary" aria-label={tr("文档属性（{0} 项）", fields.length)}>
        <span className="md-frontmatter-label">{tr("文档属性")}</span>
        <span className="md-frontmatter-count">{fields.length}</span>
        <span className="md-frontmatter-preview">{frontmatterPreview(fields)}</span>
      </summary>
      {fields.length > 0 ? (
        <dl className="md-frontmatter-fields">
          {fields.map((f, i) => (
            <React.Fragment key={`${f.key}-${i}`}>
              <dt>{f.key}</dt>
              <dd>{f.value}</dd>
            </React.Fragment>
          ))}
        </dl>
      ) : null}
    </details>
  );
}

function renderSegments(segments: RenderedSegment[], keyPrefix = "seg", rootDir = ""): React.ReactNode {
  return segments.map((seg, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (seg.kind) {
      case "media":
        return rootDir ? <LocalMedia key={key} rootDir={rootDir} path={seg.path} kind={seg.media} title={seg.title} /> : null;
      case "html":
        return <div key={key} className="md-html-chunk" dangerouslySetInnerHTML={{ __html: seg.html }} />;
      case "code":
        return <MarkdownCodeBlock key={key} code={seg.code} info={seg.info} />;
      case "blockquote":
        return <blockquote key={key}>{renderSegments(seg.children, `${key}-bq`, rootDir)}</blockquote>;
      case "list": {
        const ListTag = seg.ordered ? "ol" : "ul";
        return (
          <ListTag key={key} start={seg.ordered && seg.start !== 1 ? seg.start : undefined}>
            {seg.items.map((item, itemIdx) => (
              <li key={`${key}-li-${itemIdx}`}>
                {item.task ? <input type="checkbox" disabled checked={item.checked} readOnly /> : null}
                {renderSegments(item.children, `${key}-li-${itemIdx}`, rootDir)}
              </li>
            ))}
          </ListTag>
        );
      }
    }
  });
}

/**
 * Parses Markdown into reader segments. Headings H1–H4 get the ids `h-0`, `h-1`…
 * (the outline's ids), behind `idPrefix` when several documents share one page.
 */
export function renderMarkdownSegments(content: string, idPrefix = "", mediaFrom?: string): RenderedSegment[] {
  const frontmatter = parseFrontmatter(content);
  // Protect fenced code blocks and inline backtick code spans before converting [[WikiLink]]
  const body = frontmatter ? content.slice(frontmatter.end) : content;
  const parts = body.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g);
  const transformed = parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part.replace(/\[\[([^[\]]+)\]\]/g, (_m, inner: string) => {
        const [rawTarget, rawAlias] = inner.split("|");
        const target = (rawTarget ?? "").trim();
        const label = (rawAlias ?? target).trim();
        const safeTarget = target.replace(/"/g, "&quot;");
        const safeLabel = label.replace(/</g, "&lt;").replace(/>/g, "&gt;");
        return `<button type="button" class="wikilink-btn" data-wikilink="${safeTarget}">${safeLabel}</button>`;
      });
    })
    .join("");

  let headingIndex = 0;
  const safePrefix = idPrefix.replace(/[^A-Za-z0-9_-]/g, "");
  const renderer = new Renderer();
  renderer.heading = function ({ tokens, depth }) {
    const body = this.parser.parseInline(tokens);
    const idAttr = depth <= 4 ? ` id="${safePrefix}h-${headingIndex++}"` : "";
    return `<h${depth}${idAttr}>${body}</h${depth}>\n`;
  };
  renderer.link = function (token) {
    const raw = Renderer.prototype.link.call(this, token);
    const href = (token.href ?? "").trim();
    if (/^(https?:\/\/|mailto:|\/\/)/i.test(href)) {
      return raw.replace(/^<a\s/, '<a target="_blank" rel="noopener noreferrer" ');
    }
    if (/^file:\/\//i.test(href)) {
      const safeFileHref = href.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      return raw
        .replace(/\shref="[^"]*"/, ' href="#local-file"')
        .replace(/^<a\s/, `<a data-file-href="${safeFileHref}" `);
    }
    return raw;
  };
  // Local audio / video: a paragraph of its own becomes a player (above);
  // anywhere else it is a link to the file instead of a broken image.
  const resolveMedia: MediaResolver | undefined =
    mediaFrom === undefined ? undefined : (href) => resolveLocalMediaPath(mediaFrom, href);
  if (resolveMedia) {
    renderer.image = function (token) {
      const hit = resolveMedia(token.href ?? "");
      if (!hit) return Renderer.prototype.image.call(this, token);
      const label = (token.text || hit.path.split("/").pop() || hit.path).replace(/&/g, "&amp;").replace(/</g, "&lt;");
      const href = (token.href ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      return `<a href="${href}" class="md-media-link">${label}</a>`;
    };
  }

  const tokens = marked.lexer(transformed, { gfm: true, breaks: false });
  return parseTokensToSegments(tokens, tokens.links, renderer, resolveMedia);
}

/** The repository file a reader shows: local `![](x.mp4)` references play inline. */
export interface LocalMediaSource {
  rootDir: string;
  filePath: string;
}

export interface MarkdownArticleProps {
  content: string;
  /** Without it (Notion pages, previews outside a repository) media references stay as written. */
  localMedia?: LocalMediaSource;
  /** Prefix for heading ids, so several documents on one page never collide. */
  idPrefix?: string;
  onWikiLink: (target: string) => void;
  onOpenExternalURL: (url: string) => void;
  onRelativeLink?: (href: string) => void;
  /** A `#fragment` link inside the document. */
  onAnchor: (fragment: string) => void;
  /** An image was clicked (or activated with the keyboard): show it in the lightbox. */
  onImage: (image: ReaderImage) => void;
}

const LARGE_READER_BYTES = 256 * 1024;
const INITIAL_READER_BYTES = 64 * 1024;

function initialMarkdownContent(content: string): string {
  if (content.length <= LARGE_READER_BYTES) return content;
  const end = content.lastIndexOf("\n", INITIAL_READER_BYTES);
  const prefix = content.slice(0, end > 0 ? end : INITIAL_READER_BYTES);
  let fences = 0;
  for (const line of prefix.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) fences++;
  }
  // Keep an unfinished code block valid in the first paint. The full document
  // replaces it during idle time, so this marker never enters the saved text.
  return prefix + (fences % 2 ? "\n```\n" : "\n");
}

/**
 * One Markdown document as reader HTML: frontmatter bar, Shiki code blocks,
 * bounded images, `[[wikilinks]]` and links routed to the callbacks. The
 * single-document reader and the continuous reader both render through it.
 */
export function MarkdownArticle({ content, localMedia, idPrefix = "", onWikiLink, onOpenExternalURL, onRelativeLink, onAnchor, onImage }: MarkdownArticleProps) {
  const frontmatter = useMemo(() => parseFrontmatter(content), [content]);
  const mediaFrom = localMedia?.rootDir ? localMedia.filePath : undefined;
  const [expandedContent, setExpandedContent] = useState<string | null>(null);
  const isLarge = content.length > LARGE_READER_BYTES;
  const isExpanded = !isLarge || expandedContent === content;
  useEffect(() => {
    if (!isLarge) return;
    setExpandedContent(null);
    const complete = () => setExpandedContent(content);
    const idle = (globalThis as typeof globalThis & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    }).requestIdleCallback;
    if (idle) {
      const id = idle(complete, { timeout: 250 });
      return () => (globalThis as typeof globalThis & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(id);
    }
    const id = window.setTimeout(complete, 50);
    return () => window.clearTimeout(id);
  }, [content, isLarge]);
  const renderContent = isExpanded ? content : initialMarkdownContent(content);
  const rootDir = localMedia?.rootDir;
  const segments = useMemo(() => {
    const start = timings && performance.now();
    const cached = isExpanded ? getCachedMarkdown<RenderedSegment[]>(renderContent, idPrefix, mediaFrom, rootDir) : undefined;
    const result = cached ?? renderMarkdownSegments(renderContent, idPrefix, mediaFrom);
    if (isExpanded && !cached) cacheMarkdown(renderContent, idPrefix, mediaFrom, rootDir, result);
    timings?.end("markdown.segments", start);
    return result;
  }, [renderContent, idPrefix, mediaFrom, rootDir, isExpanded]);

  const handleClick = (e: React.MouseEvent<HTMLElement>) => {
    const targetEl = e.target as HTMLElement;
    const image = readerImageFromTarget(targetEl);
    if (image) {
      e.preventDefault();
      onImage(image);
      return;
    }
    const wikiBtn = targetEl.closest<HTMLButtonElement>("[data-wikilink]");
    if (wikiBtn?.dataset.wikilink) {
      e.preventDefault();
      onWikiLink(wikiBtn.dataset.wikilink);
      return;
    }

    const link = targetEl.closest<HTMLAnchorElement>("a[href]");
    if (!link) return;

    const rawHref = (link.dataset.fileHref ?? link.getAttribute("href") ?? "").trim();
    e.preventDefault();
    if (!rawHref) return;

    if (/^(https?:\/\/|mailto:)/i.test(rawHref)) {
      onOpenExternalURL(rawHref);
      return;
    }
    if (rawHref.startsWith("//")) {
      onOpenExternalURL(`https:${rawHref}`);
      return;
    }
    if (/^file:\/\//i.test(rawHref)) {
      onRelativeLink?.(rawHref);
      return;
    }
    if (rawHref.startsWith("#")) {
      onAnchor(rawHref);
      return;
    }
    if (!/^[a-z][a-z0-9+.-]*:/i.test(rawHref)) {
      onRelativeLink?.(rawHref);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const image = (e.target as HTMLElement).tagName === "IMG" ? readerImageFromTarget(e.target) : null;
    if (!image) return;
    e.preventDefault();
    onImage(image);
  };

  return (
    <article className="markdown-prose" onClick={handleClick} onKeyDown={handleKeyDown}>
      {frontmatter ? <FrontmatterBar frontmatter={frontmatter} /> : null}
      {renderSegments(segments, "seg", localMedia?.rootDir ?? "")}
      {!isExpanded ? <div className="md-reader-continuation" role="status">继续加载文档…</div> : null}
    </article>
  );
}

/** Scrolls a heading (or any target) into view and flashes it. */
export function scrollToReaderElement(el: HTMLElement) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  el.classList.remove("heading-flash");
  void el.offsetWidth;
  el.classList.add("heading-flash");
}

/**
 * The heading a `#fragment` points to inside `root`: an exact id (with or without
 * the document's id prefix), else a heading whose text or slug matches.
 */
export function findFragmentHeading(root: HTMLElement, rawFragment: string, idPrefix = ""): HTMLElement | null {
  let frag = rawFragment.replace(/^#/, "");
  try {
    frag = decodeURIComponent(frag);
  } catch {
    // keep raw fragment
  }
  const trimmedFrag = frag.trim();
  if (!trimmedFrag) return null;
  const byId =
    (idPrefix ? root.querySelector<HTMLElement>(`#${CSS.escape(idPrefix + trimmedFrag)}`) : null) ??
    root.querySelector<HTMLElement>(`#${CSS.escape(trimmedFrag)}`);
  if (byId) return byId;
  const targetSlug = slugifyHeading(trimmedFrag);
  const lowerFrag = trimmedFrag.toLowerCase();
  for (const h of root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
    const text = (h.textContent ?? "").trim();
    if (text.toLowerCase() === lowerFrag || (targetSlug && slugifyHeading(text) === targetSlug)) return h;
  }
  return null;
}

/**
 * Editorial read-only renderer for the Main Library and External Agent preview.
 * Routes fenced code blocks through shadcn-inspired `MarkdownCodeBlock` (Shiki + Lucide)
 * while keeping heading IDs deterministic for outline navigation and native text selection.
 */
export const MarkdownReader = React.forwardRef<DocumentScrollHandle, MarkdownReaderProps>(
  function MarkdownReader({ annotationProps, content, onWikiLink, onOpenExternalURL, onRelativeLink, animateEnter = true, localMedia }, ref) {
    const scrollRef = useRef<HTMLDivElement>(null);
    const [lightbox, setLightbox] = useState<ReaderImage | null>(null);
    // Decided once per mount, so typing-driven re-renders never restart it.
    const [enterClass] = useState(animateEnter ? " doc-enter" : "");
    const stopReanchor = useRef<(() => void) | null>(null);
    useEffect(() => () => stopReanchor.current?.(), []);

    // Puts the anchor's text back where it was; returns false if it isn't rendered.
    const applyAnchor = (anchor: ScrollAnchor) => {
      const el = scrollRef.current;
      if (!el) return false;
      if (anchor.atTop) {
        el.scrollTop = 0;
        return true;
      }
      const top = readerPositionTop(el, content, anchor.pos);
      if (top === null) return false;
      el.scrollTop = scrollTopFor(el.scrollTop, top, el.getBoundingClientRect().top, anchor.delta);
      return true;
    };

    const scrollToElement = scrollToReaderElement;

    const scrollToLine = (line: number) => {
      if (!scrollRef.current) return;
      const target = readerLineTarget(scrollRef.current, content, line);
      if (target) scrollToElement(target);
    };

    const scrollToAnchorFragment = (rawFragment: string) => {
      const root = scrollRef.current;
      if (!root) return;
      let frag = rawFragment.replace(/^#/, "");
      try {
        frag = decodeURIComponent(frag);
      } catch {
        // keep raw fragment
      }
      const trimmedFrag = frag.trim();
      if (!trimmedFrag) return;
      if (!root.querySelector(`#${CSS.escape(trimmedFrag)}`) && /^L[1-9]\d*$/i.test(trimmedFrag)) {
        scrollToLine(Number(trimmedFrag.slice(1)));
        return;
      }
      const headingEl = findFragmentHeading(root, rawFragment);
      if (headingEl) {
        scrollToElement(headingEl);
      }
    };

    useImperativeHandle(ref, () => ({
      scrollToLine,
      scrollToHeading(heading: OutlineHeading) {
        const root = scrollRef.current;
        if (!root) return;
        const el = root.querySelector<HTMLElement>(`#${CSS.escape(heading.id)}`);
        if (!el) return;
        scrollToElement(el);
      },
      scrollToAnchor(fragment: string) {
        scrollToAnchorFragment(fragment);
      },
      getScrollRatio() {
        const el = scrollRef.current;
        if (!el || el.scrollHeight <= el.clientHeight) return 0;
        return el.scrollTop / (el.scrollHeight - el.clientHeight);
      },
      setScrollRatio(ratio: number) {
        const el = scrollRef.current;
        if (!el || el.scrollHeight <= el.clientHeight) return;
        el.scrollTop = Math.max(0, Math.min(1, ratio)) * (el.scrollHeight - el.clientHeight);
      },
      getScrollAnchor() {
        const el = scrollRef.current;
        if (!el) return null;
        const found = readerScrollAnchor(el, content);
        const ratio = el.scrollHeight > el.clientHeight ? el.scrollTop / (el.scrollHeight - el.clientHeight) : 0;
        return found ? { ...found, ratio } : null;
      },
      setScrollAnchor(anchor: ScrollAnchor) {
        const el = scrollRef.current;
        if (!el || !applyAnchor(anchor)) return false;
        // Images above the anchor may still be loading: keep the text in place
        // as they size themselves, until the reader is scrolled or touched.
        stopReanchor.current?.();
        const onLoad = () => applyAnchor(anchor);
        const stop = () => {
          window.clearTimeout(timer);
          el.removeEventListener("load", onLoad, true);
          for (const type of ["wheel", "pointerdown", "keydown", "touchstart"]) el.removeEventListener(type, stop);
          stopReanchor.current = null;
        };
        const timer = window.setTimeout(stop, 1500);
        el.addEventListener("load", onLoad, true);
        for (const type of ["wheel", "pointerdown", "keydown", "touchstart"]) el.addEventListener(type, stop, { passive: true });
        stopReanchor.current = stop;
        return true;
      },
    }));

    useEffect(() => {
      const root = scrollRef.current;
      if (!root) return;
      const onAnimEnd = (e: AnimationEvent) => {
        if (e.animationName === "fr-heading-flash") {
          (e.target as HTMLElement).classList.remove("heading-flash");
        }
      };
      root.addEventListener("animationend", onAnimEnd);
      return () => root.removeEventListener("animationend", onAnimEnd);
    }, []);

    return (
      <>
        <div ref={scrollRef} className={`document-scroll scroller${enterClass}`}>
          <div className="document-measure">
            <MarkdownArticle
              content={content}
              localMedia={localMedia}
              onWikiLink={onWikiLink}
              onOpenExternalURL={onOpenExternalURL}
              onRelativeLink={onRelativeLink}
              onAnchor={scrollToAnchorFragment}
              onImage={setLightbox}
            />
          </div>
        </div>
        {annotationProps && <SelectionToolbar host={scrollRef} {...annotationProps} />}
        {lightbox ? <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} /> : null}
      </>
    );
  }
);
