import React, { useEffect, useImperativeHandle, useMemo, useRef } from "react";
import { marked, Renderer } from "marked";
import DOMPurify from "dompurify";

export interface OutlineHeading {
  level: number;
  text: string;
  id: string;
  lineNumber: number;
}

export interface DocumentScrollHandle {
  scrollToHeading: (heading: OutlineHeading) => void;
  getScrollRatio: () => number;
  setScrollRatio: (ratio: number) => void;
}

interface MarkdownReaderProps {
  content: string;
  onWikiLink: (target: string) => void;
}

export function extractOutline(md: string): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  let inFence = false;
  const lines = md.split("\n");
  for (let i = 0; i < lines.length; i++) {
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

/**
 * Editorial read-only renderer for the Main Library and External Agent preview.
 * Injects deterministic heading IDs for smooth outline navigation and keeps text selection native.
 */
export const MarkdownReader = React.forwardRef<DocumentScrollHandle, MarkdownReaderProps>(
  function MarkdownReader({ content, onWikiLink }, ref) {
    const scrollRef = useRef<HTMLDivElement>(null);

    useImperativeHandle(ref, () => ({
      scrollToHeading(heading: OutlineHeading) {
        const root = scrollRef.current;
        if (!root) return;
        const el = root.querySelector<HTMLElement>(`#${CSS.escape(heading.id)}`);
        if (!el) return;
        const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
        el.classList.remove("heading-flash");
        void el.offsetWidth;
        el.classList.add("heading-flash");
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
    }));

    const html = useMemo(() => {
      // Protect both fenced code blocks and inline backtick code spans before converting [[WikiLink]]
      const parts = content.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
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
      const renderer = new Renderer();
      renderer.heading = function ({ tokens, depth }) {
        const body = this.parser.parseInline(tokens);
        const idAttr = depth <= 4 ? ` id="h-${headingIndex++}"` : "";
        return `<h${depth}${idAttr}>${body}</h${depth}>\n`;
      };

      const rendered = marked.parse(transformed, {
        async: false,
        gfm: true,
        breaks: false,
        renderer,
      }) as string;

      return DOMPurify.sanitize(rendered, {
        ADD_TAGS: ["button"],
        ADD_ATTR: ["data-wikilink", "type", "class", "id"],
      });
    }, [content]);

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
      const target = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-wikilink]");
      if (target?.dataset.wikilink) {
        e.preventDefault();
        onWikiLink(target.dataset.wikilink);
      }
    };

    return (
      <div ref={scrollRef} className="document-scroll scroller doc-enter">
        <div className="document-measure">
          <article
            className="markdown-prose"
            onClick={handleClick}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </div>
      </div>
    );
  }
);
