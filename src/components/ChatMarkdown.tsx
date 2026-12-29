import React, { useLayoutEffect, useMemo, useRef } from "react";
import { marked, Renderer } from "marked";
import { stabilizeStreamingMarkdown } from "../lib/streamMarkdown";

interface ChatMarkdownProps {
  content: string;
  streaming?: boolean;
  onWikiLink?: (target: string) => void;
  onOpenExternalURL?: (url: string) => void;
  onRelativeLink?: (href: string) => void;
  onAsyncRendered?: () => void;
}

const CHAT_MD_ELEMENTS = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "br",
  "hr",
  "blockquote",
  "pre",
  "div",
  "ul",
  "ol",
  "li",
  "code",
  "strong",
  "b",
  "em",
  "i",
  "del",
  "s",
  "span",
  "sub",
  "sup",
  "kbd",
  "mark",
  "a",
  "button",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "input",
  "details",
  "summary",
];

const CHAT_MD_ATTRIBUTES = [
  "class",
  "href",
  "title",
  "target",
  "rel",
  "type",
  "checked",
  "disabled",
  "start",
  "align",
  "colspan",
  "rowspan",
  "open",
  "data-wikilink",
  "data-file-href",
];

const CHAT_SANITIZER_CONFIG = {
  elements: CHAT_MD_ELEMENTS,
  attributes: CHAT_MD_ATTRIBUTES,
};

type DOMPurifyLike = typeof import("dompurify").default;
let domPurifyPromise: Promise<DOMPurifyLike> | null = null;
let domPurifySync: DOMPurifyLike | null = null;

function loadDOMPurify(): Promise<DOMPurifyLike> {
  domPurifyPromise ??= import("dompurify").then((mod) => {
    const inst = (mod.default ?? mod) as DOMPurifyLike;
    domPurifySync = inst;
    return inst;
  });
  return domPurifyPromise;
}

function sanitizeWithDOMPurify(DOMPurify: DOMPurifyLike, html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [...CHAT_MD_ELEMENTS, "#text"],
    ALLOWED_ATTR: CHAT_MD_ATTRIBUTES,
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    KEEP_CONTENT: false,
  });
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderChatMarkdownHtml(content: string): string {
  // Protect fenced code blocks and inline code spans before transforming [[WikiLink]]
  const parts = content.split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)/g);
  const transformed = parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part.replace(/\[\[([^[\]]+)\]\]/g, (_m, inner: string) => {
        const [rawTarget, rawAlias] = inner.split("|");
        const target = (rawTarget ?? "").trim();
        const label = (rawAlias ?? target).trim();
        if (!target) return _m;
        return `<button type="button" class="wikilink-btn" data-wikilink="${escapeAttr(target)}">${escapeHtml(label)}</button>`;
      });
    })
    .join("");

  const renderer = new Renderer();
  renderer.link = function (token) {
    const raw = Renderer.prototype.link.call(this, token);
    const href = (token.href ?? "").trim();
    if (/^(https?:\/\/|mailto:|\/\/)/i.test(href)) {
      return raw.replace(/^<a\s/, '<a target="_blank" rel="noopener noreferrer" ');
    }
    if (/^file:\/\//i.test(href)) {
      return raw
        .replace(/\shref="[^"]*"/, ' href="#local-file"')
        .replace(/^<a\s/, `<a data-file-href="${escapeAttr(href)}" `);
    }
    return raw;
  };

  renderer.table = function (token) {
    return `<div class="chat-md-table-wrap scroller">${Renderer.prototype.table.call(this, token)}</div>`;
  };

  return marked.parse(transformed, {
    async: false,
    gfm: true,
    breaks: true,
    renderer,
  }) as string;
}

type SetHTMLCapableElement = HTMLElement & {
  setHTML: (html: string, options?: { sanitizer?: typeof CHAT_SANITIZER_CONFIG }) => void;
};

/**
 * Memoized Markdown renderer for AI conversation bubbles (both history and live streaming).
 * Uses native Element.setHTML() when available and falls back to DOMPurify with matching rules.
 */
export const ChatMarkdown = React.memo(function ChatMarkdown({
  content,
  streaming = false,
  onWikiLink,
  onOpenExternalURL,
  onRelativeLink,
  onAsyncRendered,
}: ChatMarkdownProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const onAsyncRenderedRef = useRef(onAsyncRendered);
  onAsyncRenderedRef.current = onAsyncRendered;

  const effectiveContent = useMemo(
    () => (streaming ? stabilizeStreamingMarkdown(content) : content),
    [content, streaming]
  );
  const renderedHtml = useMemo(() => renderChatMarkdownHtml(effectiveContent), [effectiveContent]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    if ("setHTML" in Element.prototype) {
      (el as unknown as SetHTMLCapableElement).setHTML(renderedHtml, { sanitizer: CHAT_SANITIZER_CONFIG });
      return;
    }

    if (domPurifySync) {
      el.innerHTML = sanitizeWithDOMPurify(domPurifySync, renderedHtml);
      return;
    }

    let cancelled = false;
    void loadDOMPurify().then((DOMPurify) => {
      if (cancelled || !containerRef.current) return;
      containerRef.current.innerHTML = sanitizeWithDOMPurify(DOMPurify, renderedHtml);
      onAsyncRenderedRef.current?.();
    });

    return () => {
      cancelled = true;
    };
  }, [renderedHtml]);

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const wikiBtn = target.closest<HTMLButtonElement>("[data-wikilink]");
    if (wikiBtn?.dataset.wikilink) {
      e.preventDefault();
      onWikiLink?.(wikiBtn.dataset.wikilink);
      return;
    }

    const link = target.closest<HTMLAnchorElement>("a[href]");
    if (link) {
      e.preventDefault();
      const href = (link.dataset.fileHref ?? link.getAttribute("href") ?? "").trim();
      if (!href) return;
      if (/^(https?:\/\/|mailto:)/i.test(href)) {
        onOpenExternalURL?.(href);
      } else if (href.startsWith("//")) {
        onOpenExternalURL?.(`https:${href}`);
      } else if (/^file:\/\//i.test(href) || (!href.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(href))) {
        onRelativeLink?.(href);
      }
    }
  };

  return (
    <div
      ref={containerRef}
      className={`chat-msg-body chat-markdown${streaming ? " is-streaming" : ""}`}
      aria-busy={streaming || undefined}
      onClick={handleClick}
    />
  );
});
