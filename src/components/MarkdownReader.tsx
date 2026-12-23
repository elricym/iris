import { readerLineTarget, readerPositionTop, readerScrollAnchor } from "../lib/readerNotes";
import { tr } from "../i18n";
import { frontmatterPreview, parseFrontmatter, type Frontmatter } from "../lib/frontmatter";
import { scrollTopFor, type ScrollAnchor } from "../lib/scrollAnchor";
import { SelectionToolbar, type NoteProps } from "./SelectionToolbar";
import React, { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { marked, Renderer, type Token, type Tokens, type TokensList } from "marked";
import { PencilLine } from "lucide-react";
import DOMPurify from "dompurify";
import { MarkdownCodeBlock } from "./CodeBlock";
import { ImageLightbox } from "./ImageLightbox";
import { constrainReaderImage, readerImageFromTarget, type ReaderImage } from "../lib/readerImages";
import type { OutlineHeading, OutlineSymbolKind } from "../lib/codeOutline";
import {
  applyBlockEdit,
  blockAt,
  diffChange,
  lexBlock,
  lineBreakFor,
  mapOffset,
  neighborBlock,
  newBlockAt,
  normalizedOffset,
  sliceMarkdownBlocks,
  type MarkdownBlock,
  type SlicedMarkdown,
  type TextChange,
} from "../lib/markdownBlocks";
import { BlockEditor, type BlockCaret, type BlockExit } from "./BlockEditor";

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
  /** Opens the block at a file offset for inline editing (editable readers only). */
  editBlockAt?: (pos: number) => void;
  /** Finishes the block being edited, if any (before full-page editing). */
  commitBlockEdit?: () => void;
}

/**
 * What an editable reader needs from its document: block edits are applied to
 * the file as they are typed (so saving, notes and the outline follow along),
 * and each finished block edit is one document-level undo step.
 */
export interface BlockEditHost {
  /** Applies one change to the file and returns the new file. */
  apply: (change: TextChange) => string;
  /** A block edit finished: the file when it was opened and now (equal when nothing changed). */
  commit: (before: string, after: string) => void;
  /** Saves now (⌘S inside a block). */
  save: () => void;
}

interface MarkdownReaderProps {
  annotationProps?: NoteProps;
  content: string;
  onWikiLink: (target: string) => void;
  onOpenExternalURL: (url: string) => void;
  onRelativeLink?: (href: string) => void;
  /** Fade in on mount; off when returning from editing the same file. */
  animateEnter?: boolean;
  /** Block-level inline editing; absent for read-only documents. */
  blockEdit?: BlockEditHost;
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
  | { kind: "list"; ordered: boolean; start: number; items: RenderedListItem[] };

interface RenderedListItem {
  task: boolean;
  checked: boolean;
  children: RenderedSegment[];
}

function tokenHasCodeBlock(token: Token): boolean {
  if (token.type === "code") return true;
  if (token.type === "blockquote") {
    return ((token as Tokens.Blockquote).tokens ?? []).some(tokenHasCodeBlock);
  }
  if (token.type === "list") {
    return (token as Tokens.List).items.some((item) =>
      (item.tokens ?? []).some(tokenHasCodeBlock)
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
  renderer: Renderer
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

    if (token.type === "blockquote" && tokenHasCodeBlock(token)) {
      flushBatch();
      const bq = token as Tokens.Blockquote;
      segments.push({
        kind: "blockquote",
        children: parseTokensToSegments(bq.tokens ?? [], links, renderer),
      });
      continue;
    }

    if (token.type === "list" && tokenHasCodeBlock(token)) {
      flushBatch();
      const list = token as Tokens.List;
      segments.push({
        kind: "list",
        ordered: list.ordered,
        start: typeof list.start === "number" ? list.start : 1,
        items: list.items.map((item) => ({
          task: Boolean(item.task),
          checked: Boolean(item.checked),
          children: parseTokensToSegments(item.tokens ?? [], links, renderer),
        })),
      });
      continue;
    }

    htmlBatch.push(token);
  }

  flushBatch();
  return segments;
}

/** YAML frontmatter as one compact bar, collapsed by default. */
export function FrontmatterBar({ frontmatter, onEdit }: { frontmatter: Frontmatter; onEdit?: () => void }) {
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
      {onEdit ? (
        <button type="button" className="md-frontmatter-edit" onMouseDown={(e) => e.preventDefault()} onClick={onEdit}>
          <PencilLine size={12} aria-hidden="true" />
          {tr("编辑属性")}
        </button>
      ) : null}
    </details>
  );
}

/**
 * A block of an editable document: a hover pencil (outside the text column,
 * absolutely positioned, so it never moves the layout) opens it for editing.
 * Read-only documents render the block's content without a wrapper.
 */
export function ReaderBlock({
  editable,
  kind,
  onEdit,
  children,
}: {
  editable: boolean;
  kind: string;
  onEdit?: () => void;
  children: React.ReactNode;
}) {
  if (!editable || !onEdit) return <>{children}</>;
  return (
    <div className="md-block" data-kind={kind}>
      <button
        type="button"
        className="md-block-edit"
        title={tr("编辑此段（也可双击）")}
        aria-label={tr("编辑此段")}
        // Keep the focus where it is: an open block is finished by this click, not by a blur first.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation();
          onEdit();
        }}
      >
        <PencilLine size={13} aria-hidden="true" />
      </button>
      {children}
    </div>
  );
}

// ---- Rendering a document block by block ----

export interface RenderedBlock {
  block: MarkdownBlock;
  /** Stable across edits of other blocks, so unchanged blocks keep their DOM. */
  key: string;
  segments: RenderedSegment[];
}

function hashText(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// Converts [[WikiLink]] to buttons, leaving fenced code and inline code spans alone.
function transformWikiLinks(body: string): string {
  const parts = body.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g);
  return parts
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
}

function readerRenderer(): Renderer {
  let headingIndex = 0;
  const renderer = new Renderer();
  renderer.heading = function ({ tokens, depth }) {
    const body = this.parser.parseInline(tokens);
    const idAttr = depth <= 4 ? ` id="h-${headingIndex++}"` : "";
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
  return renderer;
}

/**
 * Renders each block on its own, in document order: one renderer numbers the
 * headings across blocks (h-0, h-1, … as the outline expects) and the whole
 * document's reference definitions are known to every block.
 */
export function renderBlocks(sliced: SlicedMarkdown): RenderedBlock[] {
  const renderer = readerRenderer();
  const seen = new Map<string, number>();
  return sliced.blocks.map((block) => {
    const source = block.raw.replace(/\r\n?/g, "\n");
    const base = `${block.kind}:${hashText(source)}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const key = `${base}:${n}`;
    if (block.hidden) return { block, key, segments: [] };
    const tokens = lexBlock(transformWikiLinks(source), sliced.links);
    return { block, key, segments: parseTokensToSegments(tokens, tokens.links, renderer) };
  });
}

/** A block being edited in place. Offsets are in the file as it is now. */
interface BlockSession {
  id: number;
  kind: string;
  from: number;
  /** End of the edited text in the file now. */
  to: number;
  /** End of the block in `startContent`. */
  origTo: number;
  /** The editor's text ("\n" line breaks). */
  text: string;
  caret?: BlockCaret;
  /** The file when the block was opened (the rest of the page is rendered from it). */
  startContent: string;
  eol: string;
}

function renderSegments(segments: RenderedSegment[], keyPrefix = "seg"): React.ReactNode {
  return segments.map((seg, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (seg.kind) {
      case "html":
        return <div key={key} className="md-html-chunk" dangerouslySetInnerHTML={{ __html: seg.html }} />;
      case "code":
        return <MarkdownCodeBlock key={key} code={seg.code} info={seg.info} />;
      case "blockquote":
        return <blockquote key={key}>{renderSegments(seg.children, `${key}-bq`)}</blockquote>;
      case "list": {
        const ListTag = seg.ordered ? "ol" : "ul";
        return (
          <ListTag key={key} start={seg.ordered && seg.start !== 1 ? seg.start : undefined}>
            {seg.items.map((item, itemIdx) => (
              <li key={`${key}-li-${itemIdx}`}>
                {item.task ? <input type="checkbox" disabled checked={item.checked} readOnly /> : null}
                {renderSegments(item.children, `${key}-li-${itemIdx}`)}
              </li>
            ))}
          </ListTag>
        );
      }
    }
  });
}

/**
 * Editorial read-only renderer for the Main Library and External Agent preview.
 * Routes fenced code blocks through shadcn-inspired `MarkdownCodeBlock` (Shiki + Lucide)
 * while keeping heading IDs deterministic for outline navigation and native text selection.
 */
export const MarkdownReader = React.forwardRef<DocumentScrollHandle, MarkdownReaderProps>(
  function MarkdownReader(
    { annotationProps, content, onWikiLink, onOpenExternalURL, onRelativeLink, animateEnter = true, blockEdit },
    ref
  ) {
    const scrollRef = useRef<HTMLDivElement>(null);
    const [lightbox, setLightbox] = useState<ReaderImage | null>(null);
    // Decided once per mount, so typing-driven re-renders never restart it.
    const [enterClass] = useState(animateEnter ? " doc-enter" : "");
    const stopReanchor = useRef<(() => void) | null>(null);
    useEffect(() => () => stopReanchor.current?.(), []);

    // ---- Block-level inline editing ----
    const editable = Boolean(blockEdit);
    const host = useRef(blockEdit);
    host.current = blockEdit;
    // The file as last written by a block edit; the `content` prop catches up on the next render.
    const latest = useRef(content);
    const [session, setSessionState] = useState<BlockSession | null>(null);
    const sessionRef = useRef<BlockSession | null>(null);
    const sessionIds = useRef(0);
    const setSession = (next: BlockSession | null) => {
      sessionRef.current = next;
      setSessionState(next);
    };

    // The file changed some other way (an agent, a reload): an open block no longer matches it.
    useLayoutEffect(() => {
      if (content === latest.current) return;
      latest.current = content;
      if (sessionRef.current) setSession(null);
    }, [content]);

    // Leaving the document with a block open still records its undo step.
    useEffect(
      () => () => {
        const open = sessionRef.current;
        if (open) host.current?.commit(open.startContent, latest.current);
      },
      []
    );

    const openBlock = (block: MarkdownBlock, caret: BlockCaret | undefined, file = latest.current) => {
      if (!host.current) return;
      setSession({
        id: ++sessionIds.current,
        kind: block.kind,
        from: block.from,
        to: block.to,
        origTo: block.to,
        text: block.raw.replace(/\r\n?/g, "\n"),
        caret,
        startContent: file,
        eol: lineBreakFor(block.raw, file),
      });
    };

    /** Writes the open block back (tidied: no stray blank lines, an emptied block removed) and closes it. */
    const finishSession = (): { content: string; change: TextChange | null; session: BlockSession } | null => {
      const open = sessionRef.current;
      if (!open) return null;
      const file = latest.current;
      const result = applyBlockEdit(file, { from: open.from, to: open.to, kind: open.kind }, open.text);
      let next = file;
      if (result.change && host.current) next = latest.current = host.current.apply(result.change);
      host.current?.commit(open.startContent, next);
      setSession(null);
      return { content: next, change: result.change, session: open };
    };

    const focusReader = () => scrollRef.current?.focus({ preventScroll: true });

    /** Opens the block starting at (or containing) a file offset, finishing an open block first. */
    const editAt = (
      pos: number,
      caret?: (block: MarkdownBlock, file: string, pos: number) => BlockCaret,
      exact = false
    ) => {
      if (!host.current) return;
      let file = latest.current;
      const finished = finishSession();
      if (finished) {
        file = finished.content;
        pos = mapOffset(pos, finished.change);
      }
      const sliced = sliceMarkdownBlocks(file);
      if (sliced.frontmatterBlock && pos < sliced.bodyStart) {
        openBlock(sliced.frontmatterBlock, caret?.(sliced.frontmatterBlock, file, pos), file);
        return;
      }
      const block = (exact ? sliced.blocks.find((b) => b.from === pos && !b.hidden) : undefined) ?? blockAt(sliced.blocks, pos);
      if (block) openBlock(block, caret?.(block, file, pos), file);
      else openBlock(newBlockAt(file), "start", file);
    };

    /** A block from the page as rendered: while a block is open, blocks after it have shifted. */
    const editRendered = (block: MarkdownBlock) => {
      const open = sessionRef.current;
      const pos = open && block.from >= open.origTo ? block.from + (open.to - open.origTo) : block.from;
      editAt(pos, () => "start", true);
    };

    const handleBlockChange = (text: string) => {
      const open = sessionRef.current;
      if (!open || !host.current) return;
      const file = latest.current;
      const region = open.eol === "\n" ? text : text.replace(/\n/g, open.eol);
      const change = diffChange(file.slice(open.from, open.to), region, open.from);
      open.text = text;
      open.to = open.from + region.length;
      if (change.from === change.to && !change.insert) return;
      latest.current = host.current.apply(change);
    };

    const handleBlockExit = (reason: BlockExit) => {
      const finished = finishSession();
      if (!finished) return;
      if (reason === "blur") return;
      if (reason === "up" || reason === "down") {
        const { content: file, change, session: closed } = finished;
        const sliced = sliceMarkdownBlocks(file);
        const range = { from: mapOffset(closed.from, change), to: mapOffset(closed.to, change) };
        const target =
          closed.kind === "frontmatter"
            ? reason === "down"
              ? sliced.blocks.find((b) => !b.hidden)
              : undefined
            : neighborBlock(sliced.blocks, range, reason) ?? (reason === "up" ? sliced.frontmatterBlock ?? undefined : undefined);
        if (target) {
          openBlock(target, reason === "up" ? "end" : "start", file);
          return;
        }
      }
      focusReader();
    };

    /** Whether ↑ / ↓ past the open block's edge has a block to move to (else the cursor stays). */
    const canLeave = (direction: "up" | "down") => {
      const open = sessionRef.current;
      if (!open) return false;
      const base = sliceMarkdownBlocks(open.startContent);
      if (open.kind === "frontmatter") return direction === "down" && base.blocks.some((b) => !b.hidden);
      if (direction === "up") {
        return Boolean(base.frontmatterBlock) || base.blocks.some((b) => !b.hidden && b.to <= open.from && b.from < open.from);
      }
      return base.blocks.some((b) => !b.hidden && b.from >= open.origTo && b.to > open.origTo);
    };

    const blockEditor = session ? (
      <BlockEditor
        key={session.id}
        value={session.text}
        caret={session.caret}
        kind={session.kind === "heading" ? `h${/^#{1,6}/.exec(session.text)?.[0].length ?? 1}` : session.kind}
        onChange={handleBlockChange}
        onExit={handleBlockExit}
        canLeave={canLeave}
        onSave={() => host.current?.save()}
      />
    ) : null;

    // While a block is open the rest of the page stays as it was rendered when it opened.
    const baseContent = session?.startContent ?? content;
    const frontmatter = useMemo(() => parseFrontmatter(baseContent), [baseContent]);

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

    const scrollToElement = (el: HTMLElement) => {
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
      el.classList.remove("heading-flash");
      void el.offsetWidth;
      el.classList.add("heading-flash");
    };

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
      let headingEl = root.querySelector<HTMLElement>(`#${CSS.escape(trimmedFrag)}`);
      if (!headingEl && /^L[1-9]\d*$/i.test(trimmedFrag)) {
        scrollToLine(Number(trimmedFrag.slice(1)));
        return;
      }
      if (!headingEl) {
        const targetSlug = slugifyHeading(trimmedFrag);
        const lowerFrag = trimmedFrag.toLowerCase();
        const headings = root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6");
        for (const h of headings) {
          const text = (h.textContent ?? "").trim();
          if (text.toLowerCase() === lowerFrag || (targetSlug && slugifyHeading(text) === targetSlug)) {
            headingEl = h;
            break;
          }
        }
      }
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
      ...(editable
        ? {
            editBlockAt(pos: number) {
              editAt(pos, (block, file, at) =>
                Math.max(0, normalizedOffset(file, at) - normalizedOffset(file, block.from))
              );
            },
            commitBlockEdit() {
              finishSession();
            },
          }
        : {}),
    }));

    const sliced = useMemo(() => sliceMarkdownBlocks(baseContent), [baseContent]);
    const rendered = useMemo(() => renderBlocks(sliced), [sliced]);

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

    const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
      const targetEl = e.target as HTMLElement;
      // Inside an open block, clicks place the cursor (its images and links are source).
      if (targetEl.closest(".md-block-editor")) return;
      const image = readerImageFromTarget(targetEl);
      if (image) {
        e.preventDefault();
        setLightbox(image);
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
        scrollToAnchorFragment(rawHref);
        return;
      }
      if (!/^[a-z][a-z0-9+.-]*:/i.test(rawHref)) {
        onRelativeLink?.(rawHref);
      }
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if ((e.target as HTMLElement).closest(".md-block-editor")) return;
      const image = (e.target as HTMLElement).tagName === "IMG" ? readerImageFromTarget(e.target) : null;
      if (!image) return;
      e.preventDefault();
      setLightbox(image);
    };

    return (
      <>
        <div ref={scrollRef} className={`document-scroll scroller${enterClass}`} tabIndex={editable ? -1 : undefined}>
          <div className="document-measure">
            <article
              className={`markdown-prose${editable ? " is-block-editable" : ""}`}
              onClick={handleClick}
              onKeyDown={handleKeyDown}
            >
              {session?.kind === "frontmatter"
                ? blockEditor
                : frontmatter
                  ? (
                    <FrontmatterBar
                      frontmatter={frontmatter}
                      onEdit={editable && sliced.frontmatterBlock ? () => editRendered(sliced.frontmatterBlock!) : undefined}
                    />
                  )
                  : null}
              {rendered.map((item, i) => {
                const { block } = item;
                if (session && session.kind !== "frontmatter" && session.kind !== "new") {
                  // The open block replaces the blocks it started as.
                  if (block.to > session.from && block.from < session.origTo) {
                    const first = !rendered
                      .slice(0, i)
                      .some((b) => b.block.to > session.from && b.block.from < session.origTo);
                    return first ? <React.Fragment key={`edit-${session.id}`}>{blockEditor}</React.Fragment> : null;
                  }
                }
                if (block.hidden) return null;
                const nodes = renderSegments(item.segments, item.key);
                return (
                  <ReaderBlock key={item.key} editable={editable} kind={block.kind} onEdit={() => editRendered(block)}>
                    {nodes}
                  </ReaderBlock>
                );
              })}
              {session?.kind === "new" ? blockEditor : null}
              {editable && !session && !rendered.some((b) => !b.block.hidden) ? (
                <button
                  type="button"
                  className="md-block-empty"
                  onClick={() => openBlock(newBlockAt(latest.current), "start")}
                >
                  <PencilLine size={14} aria-hidden="true" />
                  {tr("这里还没有内容，点击开始写作")}
                </button>
              ) : null}
            </article>
          </div>
        </div>
        {annotationProps && <SelectionToolbar host={scrollRef} {...annotationProps} />}
        {lightbox ? <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} /> : null}
      </>
    );
  }
);
