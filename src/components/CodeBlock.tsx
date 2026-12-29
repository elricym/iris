import { tr } from "../i18n";
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  ListOrdered,
  WrapText,
} from "lucide-react";
import { AppService } from "../mygo";
import { useHighlightedCode } from "../hooks/useHighlightedCode";
import {
  formatLanguageLabel,
  getCodeLanguageIcon,
  isTerminalLanguage,
  parseFenceInfo,
  stripAnsi,
} from "../lib/codeIcons";

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

// Track the last announced message page-wide so VoiceOver does not suppress repeat announcements.
let lastCopyAnnouncement = "";

function fallbackExecCopy(text: string): boolean {
  const prevFocus = document.activeElement as HTMLElement | null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0;pointer-events:none";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    prevFocus?.focus?.({ preventScroll: true });
  }
}

async function copyTextToClipboard(text: string): Promise<void> {
  if ("mygo" in globalThis) {
    try {
      await AppService.copyText(text);
      return;
    } catch {
      // Fall through to Web Clipboard API
    }
  }
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (!fallbackExecCopy(text)) {
    throw new Error("Copy failed");
  }
}

export interface CodeBlockProps extends React.ComponentPropsWithoutRef<"div"> {
  variant?: "default" | "destructive";
  size?: "default" | "sm";
}

export function CodeBlock({
  className,
  variant = "default",
  size = "default",
  ...props
}: CodeBlockProps) {
  return (
    <div
      data-slot="code-block"
      data-variant={variant}
      data-size={size}
      className={cx("cb-root", className)}
      {...props}
    />
  );
}

export function CodeBlockHeader({
  className,
  ...props
}: React.ComponentPropsWithoutRef<"div">) {
  return (
    <div
      data-slot="code-block-header"
      className={cx("cb-header", className)}
      {...props}
    />
  );
}

export function CodeBlockTitle({
  className,
  ...props
}: React.ComponentPropsWithoutRef<"div">) {
  return (
    <div
      data-slot="code-block-title"
      className={cx("cb-title", className)}
      {...props}
    />
  );
}

export function CodeBlockActions({
  className,
  ...props
}: React.ComponentPropsWithoutRef<"div">) {
  return (
    <div
      data-slot="code-block-actions"
      className={cx("cb-actions", className)}
      {...props}
    />
  );
}

export function CodeBlockActionButton({
  className,
  type = "button",
  ...props
}: React.ComponentPropsWithoutRef<"button">) {
  return (
    <button
      type={type}
      data-slot="code-block-action"
      className={cx("cb-icon-btn", className)}
      {...props}
    />
  );
}

export interface CodeBlockCopyButtonProps
  extends Omit<React.ComponentPropsWithoutRef<"button">, "value"> {
  value: string;
  label?: string;
  onCopied?: () => void;
}

/**
 * Accessible copy button aligned with shadcn/ui's `CodeBlockCopyButton` and modern-web-guidance:
 * - Never disabled during feedback so focus stays intact and repeat clicks work.
 * - Live region lives outside `<button>` with VoiceOver repeat-announcement deduplication.
 * - Shows both copied and failed states with Lucide icon swaps (not color alone).
 */
export function CodeBlockCopyButton({
  value,
  label = tr("复制代码"),
  className,
  onClick,
  onCopied,
  ...props
}: CodeBlockCopyButtonProps) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [announcement, setAnnouncement] = useState("");
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const report = useCallback((ok: boolean) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    setStatus(ok ? "copied" : "failed");
    let msg = ok ? tr("已复制") : tr("复制失败");
    if (msg === lastCopyAnnouncement) {
      msg += "\u00A0";
    }
    lastCopyAnnouncement = msg;
    setAnnouncement("");
    requestAnimationFrame(() => setAnnouncement(msg));

    timerRef.current = window.setTimeout(() => {
      setStatus("idle");
      setAnnouncement("");
      timerRef.current = null;
    }, 2000);
  }, []);

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    void copyTextToClipboard(value)
      .then(() => {
        report(true);
        onCopied?.();
      })
      .catch(() => {
        report(false);
      });
  };

  return (
    <>
      <button
        type="button"
        data-slot="code-block-copy-button"
        data-copied={status === "copied" ? "" : undefined}
        data-failed={status === "failed" ? "" : undefined}
        aria-label={status === "copied" ? tr("已复制") : status === "failed" ? tr("复制失败") : label}
        data-tip={status === "copied" ? tr("已复制") : status === "failed" ? tr("复制失败") : label}
        className={cx("cb-icon-btn cb-copy-btn", className)}
        onClick={handleClick}
        {...props}
      >
        {status === "copied" ? (
          <Check size={14} aria-hidden="true" />
        ) : status === "failed" ? (
          <AlertCircle size={14} aria-hidden="true" />
        ) : (
          <Copy size={14} aria-hidden="true" />
        )}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>
    </>
  );
}

export interface CodeBlockContentProps extends React.ComponentPropsWithoutRef<"pre"> {
  wrap?: boolean;
  lineNumbers?: boolean;
  startLine?: number;
}

export const CodeBlockContent = React.forwardRef<HTMLPreElement, CodeBlockContentProps>(
  function CodeBlockContent(
    {
      className,
      children,
      style,
      wrap = false,
      lineNumbers = false,
      startLine = 1,
      tabIndex = 0,
      ...props
    },
    ref
  ) {
    return (
      <pre
        ref={ref}
        data-slot="code-block-content"
        data-wrap={wrap ? "" : undefined}
        data-numbered={lineNumbers ? "" : undefined}
        dir="ltr"
        tabIndex={tabIndex}
        style={{ counterReset: `line ${startLine - 1}`, ...style }}
        className={cx("cb-content scroller", className)}
        {...props}
      >
        <code data-slot="code-block-code" className="cb-code">
          {lineNumbers && typeof children === "string"
            ? children
                .replace(/\n$/, "")
                .split("\n")
                .map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>)
            : children}
        </code>
      </pre>
    );
  }
);

export type CodeBlockLineVariant = "default" | "added" | "removed" | "highlighted";

export interface CodeBlockLineProps extends React.ComponentPropsWithoutRef<"span"> {
  variant?: CodeBlockLineVariant;
}

export function CodeBlockLine({
  className,
  variant = "default",
  children,
  ...props
}: CodeBlockLineProps) {
  // Preserve blank lines when the user selects & copies code.
  const empty =
    children === undefined ||
    children === null ||
    children === "" ||
    (Array.isArray(children) && children.length === 0);

  return (
    <span
      data-slot="code-block-line"
      data-variant={variant}
      className={cx("cb-line", className)}
      {...props}
    >
      <span data-slot="code-block-line-content" className="cb-line-content">
        {empty ? "\n" : children}
      </span>
    </span>
  );
}

export function CodeBlockFooter({
  className,
  ...props
}: React.ComponentPropsWithoutRef<"div">) {
  return (
    <div
      data-slot="code-block-footer"
      className={cx("cb-footer", className)}
      {...props}
    />
  );
}

// --- High-level Markdown Fenced Code Block (Shiki + Lucide + Wrap / Line Numbers / Show More) ---

const COLLAPSE_LINE_THRESHOLD = 28;

export interface MarkdownCodeBlockProps {
  code: string;
  info?: string;
}

function classifyDiffLine(line: string): { variant: CodeBlockLineVariant; text: string } {
  if (line.startsWith("diff --git") || line.startsWith("@@") || line.startsWith("+++") || line.startsWith("---")) {
    return { variant: "highlighted", text: line };
  }
  if (line.startsWith("+")) {
    return { variant: "added", text: line.slice(1) };
  }
  if (line.startsWith("-")) {
    return { variant: "removed", text: line.slice(1) };
  }
  if (line.startsWith(" ")) {
    return { variant: "default", text: line.slice(1) };
  }
  return { variant: "default", text: line };
}

// Share one observer per reader (including split panes). Using the scroll
// container as root lets the preload margin extend past its clipping edge.
type VisibilityHandler = (near: boolean) => void;
const readers = new WeakMap<Element | Document, {
  observer: IntersectionObserver;
  handlers: Map<Element, VisibilityHandler>;
}>();

function observeCodeBlock(pre: HTMLElement, onChange: VisibilityHandler) {
  const root = pre.closest(".document-scroll");
  const key = root ?? pre.ownerDocument;
  let reader = readers.get(key);
  if (!reader) {
    const handlers = new Map<Element, VisibilityHandler>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) handlers.get(entry.target)?.(entry.isIntersecting);
    }, { root, rootMargin: "600px 0px" });
    reader = { observer, handlers };
    readers.set(key, reader);
  }
  reader.handlers.set(pre, onChange);
  reader.observer.observe(pre);
  return () => {
    reader.handlers.delete(pre);
    reader.observer.unobserve(pre);
    if (!reader.handlers.size) {
      reader.observer.disconnect();
      readers.delete(key);
    }
  };
}

// Keep line targets for #L links, scroll anchors and block-aware find, even
// when the tokenizer and the rich line tree have been unmounted.
function plainLines(lines: string[], lang: string) {
  return lines.map((line, idx) => {
    const text = lang === "diff" || lang === "patch" ? classifyDiffLine(line).text
      : lang === "ansi" ? stripAnsi(line) : line;
    return <span className="cb-line" key={idx}>{text || "\n"}</span>;
  });
}

function HighlightedLines({ code, meta }: {
  code: string;
  meta: ReturnType<typeof parseFenceInfo>;
}) {
  const lines = useHighlightedCode(code, meta.lang);
  return lines.map((line, idx) => (
    <CodeBlockLine
      key={idx}
      variant={meta.highlightLines.has(meta.startLine + idx) ? "highlighted" : "default"}
    >
      {line}
    </CodeBlockLine>
  ));
}

export function MarkdownCodeBlock({ code, info }: MarkdownCodeBlockProps) {
  const meta = useMemo(() => parseFenceInfo(info), [info]);
  const normalizedCode = useMemo(() => (code.endsWith("\n") ? code.slice(0, -1) : code), [code]);
  const rawLines = useMemo(() => normalizedCode.split("\n"), [normalizedCode]);
  const lineCount = rawLines.length;

  const lang = meta.lang.toLowerCase();
  const isDiff = lang === "diff" || lang === "patch";
  const isTerminal = isTerminalLanguage(meta.lang);
  const hasHeader = Boolean(meta.title || meta.lang);

  const defaultNumbered = Boolean(
    meta.showLineNumbers ?? (!isDiff && !isTerminal && Boolean(meta.lang) && lineCount >= 3)
  );

  const [wrap, setWrap] = useState(false);
  const [lineNumbers, setLineNumbers] = useState(defaultNumbered);
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();

  const isCollapsible = lineCount > COLLAPSE_LINE_THRESHOLD;

  const pre = useRef<HTMLPreElement>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (!pre.current || typeof IntersectionObserver === "undefined") return;
    return observeCodeBlock(pre.current, setNear);
  }, []);

  const copyValue = useMemo(
    () => (lang === "ansi" ? stripAnsi(normalizedCode) : normalizedCode),
    [lang, normalizedCode]
  );

  // The collapsed tail stays searchable and copyable without paying for
  // tokenization. Keep the same pre, scroll position and controls throughout.
  const collapsed = isCollapsible && !expanded;
  const head = collapsed ? rawLines.slice(0, COLLAPSE_LINE_THRESHOLD) : rawLines;
  const tail = useMemo(() => collapsed
    ? plainLines(rawLines.slice(COLLAPSE_LINE_THRESHOLD), lang)
    : null, [collapsed, rawLines, lang]);

  let lines: React.ReactNode;
  if (!near) {
    lines = plainLines(head, lang);
  } else if (isDiff) {
    lines = head.map((line, idx) => {
      const { text, variant } = classifyDiffLine(line);
      return <CodeBlockLine key={idx} variant={variant}>{text}</CodeBlockLine>;
    });
  } else {
    // The hook trims one final newline. Preserve blank lines at the fold.
    lines = <HighlightedLines code={collapsed ? head.join("\n") + "\n" : code} meta={meta} />;
  }

  const Icon = getCodeLanguageIcon(isDiff ? "diff" : (meta.title ?? meta.lang));
  const headerLabel = meta.title ?? formatLanguageLabel(meta.lang);

  const actions = (
    <CodeBlockActions>
      {lineCount > 1 && !isDiff ? (
        <CodeBlockActionButton
          aria-label={tr("切换行号")}
          aria-pressed={lineNumbers}
          title={lineNumbers ? tr("隐藏行号") : tr("显示行号")}
          onClick={() => setLineNumbers((v) => !v)}
        >
          {near && <ListOrdered size={14} aria-hidden="true" />}
        </CodeBlockActionButton>
      ) : null}
      <CodeBlockActionButton
        aria-label={tr("切换自动换行")}
        aria-pressed={wrap}
        title={wrap ? tr("关闭自动换行") : tr("开启自动换行")}
        onClick={() => setWrap((v) => !v)}
      >
        {near && <WrapText size={14} aria-hidden="true" />}
      </CodeBlockActionButton>
      <CodeBlockCopyButton value={copyValue} label={tr("复制 {0} 代码", headerLabel)} />
    </CodeBlockActions>
  );

  // WebKit sizes flex children before accounting for a horizontal scrollbar.
  // Normal block flow reserves its height on the very first layout.
  return (
    <CodeBlock className="cb-markdown-block" style={{ display: "block" }}>
      {hasHeader ? (
        <CodeBlockHeader>
          <CodeBlockTitle title={headerLabel}>
            {near && <Icon size={14} aria-hidden="true" />}
            <span className="cb-title-text">{headerLabel}</span>
            {meta.title && meta.lang ? (
              <span className="cb-lang-badge">{formatLanguageLabel(meta.lang)}</span>
            ) : null}
          </CodeBlockTitle>
          {actions}
        </CodeBlockHeader>
      ) : (
        actions
      )}

      <CodeBlockContent
        ref={pre}
        id={contentId}
        wrap={wrap}
        lineNumbers={lineNumbers}
        startLine={meta.startLine}
        className={cx(
          collapsed && "cb-collapsed",
          isCollapsible && expanded && "cb-expanded-scroll"
        )}
      >
        {lines}
        {tail}
      </CodeBlockContent>

      {isCollapsible ? (
        <CodeBlockFooter className="cb-footer-center">
          <button
            type="button"
            className="cb-expand-btn"
            aria-expanded={expanded}
            aria-controls={contentId}
            onClick={() => setExpanded((v) => !v)}
          >
            <ChevronDown
              size={14}
              aria-hidden="true"
              className={cx("cb-expand-chevron", expanded && "is-open")}
            />
            {expanded ? tr("收起代码") : tr("展开全部 ({0} 行)", lineCount)}
          </button>
        </CodeBlockFooter>
      ) : null}
    </CodeBlock>
  );
}
