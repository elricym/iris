import { timings } from "../lib/performance";
import { useEditorLanguage } from "../i18n/editor";
import { useTypographyRemeasure } from "../hooks/useTypographyRemeasure";
import { tr, getLocale } from "../i18n";
import type { MarkdownEditStart } from "../hooks/useMarkdownMode";
import * as selection from "../lib/selectionTools";
import { publishEditorSelection } from "../lib/documentStats";
import { SelectionToolbar, type NoteProps } from "./SelectionToolbar";
import { annotationLayer, syncAnnotations } from "../lib/annotationMarks";
import React, { useEffect, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { EditorState, StateField, Transaction, Range, type Text } from "@codemirror/state";
import {
  BlockType,
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
  keymap,
} from "@codemirror/view";
import { frontmatterFoldEnd, frontmatterPreview, parseFrontmatter } from "../lib/frontmatter";
import { focusWithoutScroll, initialCursor, scrollTopFor, topAnchor, type ScrollAnchor } from "../lib/scrollAnchor";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { cmFindExtension, createCmFindTarget, editorSearchKeymap } from "../lib/cmFind";
import {
  extractOutline,
  slugifyHeading,
  type DocumentScrollHandle,
  type OutlineHeading,
} from "./MarkdownReader";
import { formatLanguageLabel, parseFenceInfo } from "../lib/codeIcons";

// Custom editorial highlight style without CodeMirror's default heading underlines,
// paired with the full Iris syntax token palette for fenced code blocks.
const editorialHighlight = HighlightStyle.define([
  { tag: tags.heading, textDecoration: "none", fontWeight: "700" },
  { tag: tags.link, color: "var(--accent)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--text-muted)" },
  { tag: tags.quote, color: "var(--text-secondary)" },
  { tag: tags.monospace, fontFamily: "var(--font-mono)" },
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword], color: "var(--syn-keyword)", fontWeight: "500" },
  { tag: [tags.string, tags.special(tags.string), tags.attributeValue], color: "var(--syn-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--syn-number)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: "var(--syn-type)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--syn-func)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--syn-prop)" },
  { tag: [tags.operator, tags.punctuation], color: "var(--text-secondary)" },
]);

interface MarkdownEditorProps extends NoteProps {
  start: MarkdownEditStart;
  focusOnMount?: boolean;
  onFinish: () => void;
  value: string;
  fileKey: string;
  onChange: (next: string) => void;
  onSaveNow: () => void;
  onWikiLink: (target: string) => void;
  onOpenExternalURL: (url: string) => void;
  onRelativeLink?: (href: string) => void;
}

type TextSpan = [number, number];

function overlapsAny(start: number, end: number, spans: TextSpan[]): boolean {
  return spans.some(([s, e]) => start < e && end > s);
}

function isInsideAny(pos: number, spans: TextSpan[]): boolean {
  return spans.some(([s, e]) => pos >= s && pos < e);
}

function extractMarkdownDestination(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    return end > 1 ? trimmed.slice(1, end).trim() : "";
  }
  const spaceIdx = trimmed.search(/\s/);
  return spaceIdx >= 0 ? trimmed.slice(0, spaceIdx) : trimmed;
}

function trimTrailingUrlPunctuation(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (last === "." || last === "," || last === ";" || last === ":" || last === "!" || last === "?") {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    if (last === "]") {
      const opens = (url.match(/\[/g) ?? []).length;
      const closes = (url.match(/\]/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

class CodeFenceBadgeWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly langBadge?: string
  ) {
    super();
  }

  eq(other: CodeFenceBadgeWidget) {
    return other.label === this.label && other.langBadge === this.langBadge;
  }

  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-lp-codeblock-badge";
    const title = document.createElement("span");
    title.className = "cm-lp-codeblock-badge-title";
    title.textContent = this.label;
    wrap.appendChild(title);
    if (this.langBadge) {
      const lang = document.createElement("span");
      lang.className = "cm-lp-codeblock-badge-lang";
      lang.textContent = this.langBadge;
      wrap.appendChild(lang);
    }
    return wrap;
  }
}

class CheckboxWidget extends WidgetType {
  readonly locale = getLocale();
  constructor(
    readonly checked: boolean,
    readonly pos: number
  ) {
    super();
  }

  eq(other: CheckboxWidget) {
    return other.locale === this.locale && other.checked === this.checked && other.pos === this.pos;
  }

  toDOM(view: EditorView) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = this.checked;
    input.className = "cm-lp-checkbox";
    input.setAttribute("aria-label", this.checked ? tr("已完成待办") : tr("未完成待办"));
    input.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const next = this.checked ? "[ ]" : "[x]";
      view.dispatch({
        changes: { from: this.pos, to: this.pos + 3, insert: next },
      });
    });
    return input;
  }
}

// ---- YAML frontmatter: folded into one bar the height of the reader's ----

export interface FrontmatterFold {
  /** Last line of the fold (the closing fence, or the blank lines after it). */
  lastLine: number;
  /** End offset of the fold. */
  to: number;
  /** Where the body starts. */
  bodyStart: number;
  count: number;
  preview: string;
}

const foldCache = new WeakMap<Text, FrontmatterFold | null>();

/** The frontmatter fold of a document, or null (cached per document version). */
export function frontmatterFold(doc: Text): FrontmatterFold | null {
  const cached = foldCache.get(doc);
  if (cached !== undefined) return cached;
  let fold: FrontmatterFold | null = null;
  if (doc.length >= 3 && doc.sliceString(0, 3) === "---") {
    const head = doc.sliceString(0, Math.min(doc.length, 32768));
    const fm = parseFrontmatter(head);
    if (fm) {
      const bodyStart = frontmatterFoldEnd(head, fm);
      const to = Math.max(fm.fenceEnd, bodyStart - 1);
      fold = {
        lastLine: doc.lineAt(to).number,
        to,
        bodyStart,
        count: fm.fields.length,
        preview: frontmatterPreview(fm.fields),
      };
    }
  }
  foldCache.set(doc, fold);
  return fold;
}

/** Folded unless a cursor or selection touches the frontmatter. */
export function frontmatterFolded(fold: FrontmatterFold, ranges: readonly { from: number; to: number }[]): boolean {
  return ranges.every((r) => r.from > fold.to);
}

class FrontmatterWidget extends WidgetType {
  readonly locale = getLocale();
  constructor(
    readonly count: number,
    readonly preview: string
  ) {
    super();
  }

  eq(other: FrontmatterWidget) {
    return other.locale === this.locale && other.count === this.count && other.preview === this.preview;
  }

  toDOM(view: EditorView) {
    // Same classes and box as the reader's collapsed bar (MarkdownReader's FrontmatterBar).
    const wrap = document.createElement("div");
    wrap.className = "md-frontmatter cm-lp-frontmatter-fold";
    const bar = document.createElement("div");
    bar.className = "md-frontmatter-summary";
    bar.title = tr("点击编辑文档属性");
    bar.setAttribute("aria-label", tr("文档属性（{0} 项）", this.count));
    const label = document.createElement("span");
    label.className = "md-frontmatter-label";
    label.textContent = tr("文档属性");
    const count = document.createElement("span");
    count.className = "md-frontmatter-count";
    count.textContent = String(this.count);
    const preview = document.createElement("span");
    preview.className = "md-frontmatter-preview";
    preview.textContent = this.preview;
    bar.append(label, count, preview);
    wrap.appendChild(bar);
    bar.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const doc = view.state.doc;
      view.dispatch({ selection: { anchor: doc.line(Math.min(2, doc.lines)).to } });
      view.focus();
    });
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

function frontmatterDecorations(state: EditorState): DecorationSet {
  const fold = frontmatterFold(state.doc);
  if (!fold) return Decoration.none;
  if (frontmatterFolded(fold, state.selection.ranges)) {
    return Decoration.set(
      Decoration.replace({ widget: new FrontmatterWidget(fold.count, fold.preview), block: true }).range(0, fold.to)
    );
  }
  const lines: Range<Decoration>[] = [];
  for (let ln = 1; ln <= fold.lastLine; ln++) {
    lines.push(Decoration.line({ class: "cm-lp-frontmatter" }).range(state.doc.line(ln).from));
  }
  return Decoration.set(lines);
}

// Block widgets must come from state, not from a view plugin.
export const frontmatterField = StateField.define<DecorationSet>({
  create: frontmatterDecorations,
  update: (deco, tr) => (tr.docChanged || tr.selection ? frontmatterDecorations(tr.state) : deco),
  provide: (field) => EditorView.decorations.from(field),
});

// ---- Image-only lines show the image, as the reader does ----

const IMAGE_LINE = /^\s*!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)\s*$/;

/** The image an image-only Markdown line shows, if its source is one the editor may load. */
export function imageOnlyLine(text: string): { alt: string; src: string } | null {
  const m = IMAGE_LINE.exec(text);
  if (!m) return null;
  const src = m[2] ?? "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^(https?:|file:|data:image\/)/i.test(src)) return null;
  return { alt: m[1] ?? "", src };
}

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string
  ) {
    super();
  }

  eq(other: ImageWidget) {
    return other.src === this.src && other.alt === this.alt;
  }

  toDOM(view: EditorView) {
    const img = document.createElement("img");
    img.className = "cm-lp-image";
    img.src = this.src;
    img.alt = this.alt;
    img.decoding = "async";
    img.addEventListener("load", () => view.requestMeasure());
    return img;
  }

  // Clicking the image puts the cursor on its line, which shows the source.
  ignoreEvent() {
    return false;
  }
}

/**
 * Obsidian-style Live Preview plugin for CodeMirror 6:
 * - On lines WITHOUT the cursor/selection: hides Markdown syntax markers (#..####, **, *, `, ~~, [ ])
 *   while applying rich visual typography and interactive checkboxes.
 * - On the active cursor line: reveals the raw Markdown tokens cleanly for exact editing.
 */
// List markers are measured in the editor's own font (in em, so text size changes keep it right).
let markerCanvas: CanvasRenderingContext2D | null | undefined;
const markerWidthCache = new Map<string, number>();
function markerWidthEm(font: string, marker: string, tabSize: number): number {
  const expanded = marker.includes("\t") ? marker.replace(/\t/g, " ".repeat(tabSize)) : marker;
  const key = `${font}|${expanded}`;
  let w = markerWidthCache.get(key);
  if (w === undefined) {
    if (markerCanvas === undefined) markerCanvas = document.createElement("canvas").getContext("2d");
    if (!markerCanvas) return expanded.length * 0.5;
    markerCanvas.font = `100px ${font}`;
    w = markerCanvas.measureText(expanded).width / 100;
    markerWidthCache.set(key, w);
  }
  return w;
}

const fenceStateCache = new WeakMap<Text, Map<number, boolean>>();

function fenceStateBefore(doc: Text, firstLine: number, startLine: number): boolean {
  if (firstLine <= startLine) return false;
  let checkpoints = fenceStateCache.get(doc);
  if (!checkpoints) {
    checkpoints = new Map([[startLine, false]]);
    fenceStateCache.set(doc, checkpoints);
  }
  const stride = 256;
  const targetCheckpoint = startLine + Math.floor((firstLine - startLine) / stride) * stride;
  let nearest = startLine;
  let state = checkpoints.get(startLine) ?? false;
  for (const [line, value] of checkpoints) {
    if (line <= targetCheckpoint && line >= nearest) {
      nearest = line;
      state = value;
    }
  }
  for (let ln = nearest; ln < firstLine; ln++) {
    const trimmed = doc.line(ln).text.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) state = !state;
    const next = ln + 1;
    if (next >= startLine && next % stride === startLine % stride) checkpoints.set(next, state);
  }
  return state;
}

export function buildLivePreviewDecorations(view: Pick<EditorView, "state" | "visibleRanges">, contentFont: string): DecorationSet {
  const started = timings && performance.now();
  const ranges: Range<Decoration>[] = [];
  const doc = view.state.doc;
  const tabSize = view.state.tabSize;

  const activeLines = new Set<number>();
  for (const sel of view.state.selection.ranges) {
    const startLine = doc.lineAt(sel.from).number;
    const endLine = doc.lineAt(sel.to).number;
    for (let ln = startLine; ln <= endLine; ln++) {
      activeLines.add(ln);
    }
  }

  let inFence = false;
  // The frontmatter is decorated by frontmatterField (folded or as YAML).
  const fmLast = frontmatterFold(doc)?.lastLine ?? 0;

  for (const { from, to } of view.visibleRanges) {
    const firstLine = Math.max(doc.lineAt(from).number, fmLast + 1);
    const lastLine = doc.lineAt(to).number;

    inFence = fenceStateBefore(doc, firstLine, fmLast + 1);

    for (let ln = firstLine; ln <= lastLine; ln++) {
      const line = doc.line(ln);
      const text = line.text;
      const trimmed = text.trimStart();

      const isActive = activeLines.has(ln);

      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        const opening: boolean = !inFence;
        inFence = opening;
        ranges.push(
          Decoration.line({
            class: opening ? "cm-lp-codeblock-start" : "cm-lp-codeblock-end",
          }).range(line.from)
        );
        if (opening && !isActive) {
          const info = trimmed.replace(/^(`{3,}|~{3,})/, "").trim();
          const meta = parseFenceInfo(info);
          const label = meta.title ?? formatLanguageLabel(meta.lang);
          const badge = meta.title && meta.lang ? formatLanguageLabel(meta.lang) : undefined;
          ranges.push(
            Decoration.replace({
              widget: new CodeFenceBadgeWidget(label, badge),
            }).range(line.from, line.to)
          );
        } else {
          ranges.push(Decoration.mark({ class: "cm-lp-marker" }).range(line.from, line.to));
        }
        continue;
      }
      if (inFence) {
        ranges.push(Decoration.line({ class: "cm-lp-codeblock" }).range(line.from));
        continue;
      }

      // An image on a line of its own shows the image (as tall as in the reader)
      // instead of a long ![…](assets/…) link that wraps over several lines.
      const image = !isActive ? imageOnlyLine(text) : null;
      if (image) {
        ranges.push(Decoration.replace({ widget: new ImageWidget(image.src, image.alt) }).range(line.from, line.to));
        continue;
      }

      // 1. Headings (# .. ####)
      const hMatch = /^(#{1,4})\s+/.exec(text);
      if (hMatch && hMatch[1]) {
        const level = hMatch[1].length;
        const cls =
          level === 1
            ? "cm-lp-h1"
            : level === 2
            ? "cm-lp-h2"
            : level === 3
            ? "cm-lp-h3"
            : "cm-lp-h4";
        if (!isActive) {
          ranges.push(Decoration.replace({}).range(line.from, line.from + hMatch[0].length));
        } else {
          ranges.push(
            Decoration.mark({ class: "cm-lp-marker" }).range(
              line.from,
              line.from + hMatch[0].length
            )
          );
        }
        if (line.from + hMatch[0].length < line.to) {
          ranges.push(
            Decoration.mark({ class: cls }).range(line.from + hMatch[0].length, line.to)
          );
        }
        // Same space above headings as the reader, so 开始编辑 doesn't reflow the page.
        ranges.push(Decoration.line({ class: `cm-lp-line-h${level}` }).range(line.from));
      }

      // List items: wrapped lines hang under the text, not under the bullet / number.
      const liMatch = /^(\s*)([-*+]|\d{1,9}[.)])\s+(\[[ xX]\](\s+))?/.exec(text);
      if (liMatch && !hMatch) {
        // Inactive task items replace everything up to "[x]" with a 15px + 6px checkbox widget.
        const isCheckboxWidget = !isActive && Boolean(liMatch[3]) && /^[-*+]$/.test(liMatch[2] ?? "");
        const indent = isCheckboxWidget
          ? `calc(21px + ${markerWidthEm(contentFont, liMatch[4] ?? " ", tabSize).toFixed(3)}em)`
          : `${markerWidthEm(contentFont, liMatch[0], tabSize).toFixed(3)}em`;
        ranges.push(
          Decoration.line({
            class: "cm-lp-li",
            attributes: { style: `--lp-indent: ${indent}` },
          }).range(line.from)
        );
      }

      // 2. Blockquotes
      const qMatch = /^>\s?/.exec(text);
      if (qMatch) {
        ranges.push(Decoration.line({ class: "cm-lp-quote" }).range(line.from));
        if (!isActive) {
          ranges.push(Decoration.replace({}).range(line.from, line.from + qMatch[0].length));
        }
      }

      // 3. Task checkboxes (- [ ] / - [x])
      const cbMatch = /^(\s*[-*+]\s+)(\[[ xX]\])/.exec(text);
      if (cbMatch && cbMatch[1] && cbMatch[2] && !isActive) {
        const boxStart = line.from + cbMatch[1].length;
        const checked = cbMatch[2].toLowerCase() === "[x]";
        ranges.push(
          Decoration.replace({
            widget: new CheckboxWidget(checked, boxStart),
          }).range(line.from, boxStart + 3)
        );
      }

      // 4. Inline patterns: `code`, [label](url), bare URLs, **bold**, *italic*, ~~strike~~, [[WikiLink]]
      const codeSpans: TextSpan[] = [];
      const mdLinkSpans: TextSpan[] = [];
      const protectedSyntaxSpans: TextSpan[] = [];

      const codeRe = /`([^`]+)`/g;
      let m: RegExpExecArray | null;
      while ((m = codeRe.exec(text)) !== null) {
        const localStart = m.index;
        const localEnd = localStart + m[0].length;
        codeSpans.push([localStart, localEnd]);
        const start = line.from + localStart;
        const end = line.from + localEnd;
        if (!isActive) {
          ranges.push(Decoration.replace({}).range(start, start + 1));
          ranges.push(Decoration.mark({ class: "cm-lp-code" }).range(start + 1, end - 1));
          ranges.push(Decoration.replace({}).range(end - 1, end));
        } else {
          ranges.push(Decoration.mark({ class: "cm-lp-code" }).range(start, end));
        }
      }

      const mdLinkRe = /(?<!!)\[([^\]\n]+)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g;
      while ((m = mdLinkRe.exec(text)) !== null) {
        const localStart = m.index;
        const localEnd = localStart + m[0].length;
        const labelLen = (m[1] ?? "").length;
        const labelEndLocal = localStart + 1 + labelLen;
        if (isInsideAny(localStart, codeSpans) || overlapsAny(labelEndLocal, localEnd, codeSpans)) {
          continue;
        }
        const href = extractMarkdownDestination(m[2] ?? "");
        if (!href) continue;

        mdLinkSpans.push([localStart, localEnd]);
        protectedSyntaxSpans.push([labelEndLocal, localEnd]);

        const start = line.from + localStart;
        const labelEnd = line.from + labelEndLocal;
        const end = line.from + localEnd;

        const isExternal = /^(https?:\/\/|mailto:|\/\/)/i.test(href);
        const isLocalFile =
          !isExternal &&
          !href.startsWith("#") &&
          (/^file:\/\//i.test(href) || !/^[a-z][a-z0-9+.-]*:/i.test(href));
        const isAnchor = href.startsWith("#") && href.length > 1;

        if (isExternal) {
          const resolved = href.startsWith("//") ? `https:${href}` : href;
          if (!isActive) {
            ranges.push(Decoration.replace({}).range(start, start + 1));
            ranges.push(
              Decoration.mark({
                class: "cm-lp-extlink",
                attributes: {
                  "data-external-url": resolved,
                  "data-live-link": "true",
                  title: tr("在 Chrome 中打开 {0}", resolved),
                },
              }).range(start + 1, labelEnd)
            );
            ranges.push(Decoration.replace({}).range(labelEnd, end));
          } else {
            ranges.push(
              Decoration.mark({
                class: "cm-lp-extlink",
                attributes: {
                  "data-external-url": resolved,
                  title: tr("按住 ⌘/Ctrl 点击在 Chrome 中打开 {0}", resolved),
                },
              }).range(start, end)
            );
          }
        } else if (isLocalFile) {
          if (!isActive) {
            ranges.push(Decoration.replace({}).range(start, start + 1));
            ranges.push(
              Decoration.mark({
                class: "cm-lp-extlink",
                attributes: {
                  "data-relative-link": href,
                  "data-live-link": "true",
                  title: tr("在 Iris 中打开 {0}", href),
                },
              }).range(start + 1, labelEnd)
            );
            ranges.push(Decoration.replace({}).range(labelEnd, end));
          } else {
            ranges.push(
              Decoration.mark({
                class: "cm-lp-extlink",
                attributes: {
                  "data-relative-link": href,
                  title: tr("按住 ⌘/Ctrl 点击在 Iris 中打开 {0}", href),
                },
              }).range(start, end)
            );
          }
        } else if (isAnchor) {
          if (!isActive) {
            ranges.push(Decoration.replace({}).range(start, start + 1));
            ranges.push(
              Decoration.mark({
                class: "cm-lp-extlink",
                attributes: {
                  "data-anchor-link": href,
                  "data-live-link": "true",
                  title: tr("跳转到小节 {0}", href),
                },
              }).range(start + 1, labelEnd)
            );
            ranges.push(Decoration.replace({}).range(labelEnd, end));
          } else {
            ranges.push(
              Decoration.mark({
                class: "cm-lp-extlink",
                attributes: {
                  "data-anchor-link": href,
                  title: tr("按住 ⌘/Ctrl 点击跳转到小节 {0}", href),
                },
              }).range(start, end)
            );
          }
        }
      }

      const bareUrlRe = /https?:\/\/[^\s<>"'`]+/g;
      while ((m = bareUrlRe.exec(text)) !== null) {
        const cleanUrl = trimTrailingUrlPunctuation(m[0]);
        if (!cleanUrl) continue;
        const localStart = m.index;
        const localEnd = localStart + cleanUrl.length;
        if (overlapsAny(localStart, localEnd, codeSpans) || overlapsAny(localStart, localEnd, mdLinkSpans)) {
          continue;
        }
        protectedSyntaxSpans.push([localStart, localEnd]);
        ranges.push(
          Decoration.mark({
            class: "cm-lp-extlink",
            attributes: {
              "data-external-url": cleanUrl,
              ...(!isActive ? { "data-live-link": "true" } : {}),
              title: !isActive
                ? tr("在 Chrome 中打开 {0}", cleanUrl)
                : tr("按住 ⌘/Ctrl 点击在 Chrome 中打开 {0}", cleanUrl),
            },
          }).range(line.from + localStart, line.from + localEnd)
        );
      }

      const boldRe = /\*\*([^*]+)\*\*/g;
      while ((m = boldRe.exec(text)) !== null) {
        const localStart = m.index;
        const localEnd = localStart + m[0].length;
        if (
          overlapsAny(localStart, localEnd, codeSpans) ||
          overlapsAny(localStart, localStart + 2, protectedSyntaxSpans) ||
          overlapsAny(localEnd - 2, localEnd, protectedSyntaxSpans)
        ) {
          continue;
        }
        const start = line.from + localStart;
        const end = line.from + localEnd;
        if (!isActive) {
          ranges.push(Decoration.replace({}).range(start, start + 2));
          ranges.push(Decoration.mark({ class: "cm-lp-strong" }).range(start + 2, end - 2));
          ranges.push(Decoration.replace({}).range(end - 2, end));
        } else {
          ranges.push(Decoration.mark({ class: "cm-lp-strong" }).range(start, end));
        }
      }

      const italicRe = /(?<!\*)\*(?!\*)([^*\n]+)(?<!\*)\*(?!\*)/g;
      while ((m = italicRe.exec(text)) !== null) {
        const localStart = m.index;
        const localEnd = localStart + m[0].length;
        if (
          overlapsAny(localStart, localEnd, codeSpans) ||
          overlapsAny(localStart, localStart + 1, protectedSyntaxSpans) ||
          overlapsAny(localEnd - 1, localEnd, protectedSyntaxSpans)
        ) {
          continue;
        }
        const start = line.from + localStart;
        const end = line.from + localEnd;
        if (!isActive) {
          ranges.push(Decoration.replace({}).range(start, start + 1));
          ranges.push(Decoration.mark({ class: "cm-lp-em" }).range(start + 1, end - 1));
          ranges.push(Decoration.replace({}).range(end - 1, end));
        } else {
          ranges.push(Decoration.mark({ class: "cm-lp-em" }).range(start, end));
        }
      }

      const strikeRe = /~~([^~]+)~~/g;
      while ((m = strikeRe.exec(text)) !== null) {
        const localStart = m.index;
        const localEnd = localStart + m[0].length;
        if (
          overlapsAny(localStart, localEnd, codeSpans) ||
          overlapsAny(localStart, localStart + 2, protectedSyntaxSpans) ||
          overlapsAny(localEnd - 2, localEnd, protectedSyntaxSpans)
        ) {
          continue;
        }
        const start = line.from + localStart;
        const end = line.from + localEnd;
        if (!isActive) {
          ranges.push(Decoration.replace({}).range(start, start + 2));
          ranges.push(Decoration.mark({ class: "cm-lp-strike" }).range(start + 2, end - 2));
          ranges.push(Decoration.replace({}).range(end - 2, end));
        } else {
          ranges.push(Decoration.mark({ class: "cm-lp-strike" }).range(start, end));
        }
      }

      const wikiRe = /\[\[([^[\]]+)\]\]/g;
      while ((m = wikiRe.exec(text)) !== null) {
        const localStart = m.index;
        const localEnd = localStart + m[0].length;
        if (
          overlapsAny(localStart, localEnd, codeSpans) ||
          overlapsAny(localStart, localEnd, protectedSyntaxSpans)
        ) {
          continue;
        }
        const start = line.from + localStart;
        const end = line.from + localEnd;
        const target = (m[1] ?? "").split("|")[0]?.trim() ?? "";
        if (!isActive) {
          ranges.push(Decoration.replace({}).range(start, start + 2));
          ranges.push(
            Decoration.mark({
              class: "cm-lp-wikilink",
              attributes: { "data-wikilink": target, title: tr("按住 ⌘/Ctrl 并单击以打开 [[{0}]]", target) },
            }).range(start + 2, end - 2)
          );
          ranges.push(Decoration.replace({}).range(end - 2, end));
        } else {
          ranges.push(
            Decoration.mark({
              class: "cm-lp-wikilink",
              attributes: { "data-wikilink": target },
            }).range(start, end)
          );
        }
      }
    }
  }

  const result = Decoration.set(ranges, true);
  timings?.end("editor.decorations", started);
  return result;
}

const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    contentFont: string;
    constructor(view: EditorView) {
      this.contentFont = getComputedStyle(view.contentDOM).fontFamily;
      this.decorations = buildLivePreviewDecorations(view, this.contentFont);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.startState.phrase("Find") !== update.state.phrase("Find")) {
        this.decorations = buildLivePreviewDecorations(update.view, this.contentFont);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

/**
 * Scrolls the editor so the anchor's text sits `delta` px below the top edge:
 * an estimate right away (so the first frame is already in place), then
 * CodeMirror's exact alignment on its first measure, which also runs before
 * the browser paints.
 */
function anchorEditor(view: EditorView, host: HTMLElement, anchor: ScrollAnchor) {
  if (anchor.atTop) {
    host.scrollTop = 0;
    return;
  }
  const pos = Math.min(Math.max(0, anchor.pos), view.state.doc.length);
  const block = view.lineBlockAt(pos);
  host.scrollTop = scrollTopFor(host.scrollTop, view.documentTop + block.top, host.getBoundingClientRect().top, anchor.delta);
  view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: anchor.delta }) });
}

/** The editor's first visible text as a source position (see ScrollAnchor). */
function editorScrollAnchor(view: EditorView, host: HTMLElement): ScrollAnchor {
  const ratio = host.scrollHeight > host.clientHeight ? host.scrollTop / (host.scrollHeight - host.clientHeight) : 0;
  if (host.scrollTop < 1) return { ...topAnchor(), ratio };
  const edge = host.getBoundingClientRect().top;
  const block = view.lineBlockAtHeight(edge - view.documentTop);
  let pos = block.from;
  if (block.type === BlockType.Text && view.documentTop + block.top < edge - 1) {
    // A wrapped line straddling the edge: its first visible visual line.
    const left = view.contentDOM.getBoundingClientRect().left;
    const hit = view.posAtCoords({ x: left + 1, y: edge + 1 }, false);
    if (hit >= block.from && hit <= block.to) pos = hit;
  }
  const coords = block.type === BlockType.Text ? view.coordsAtPos(pos, 1) : null;
  const top = coords ? coords.top : view.documentTop + block.top;
  return { pos, delta: top - edge, atTop: false, ratio };
}

const editorTools = { selection, scrollIntoView: EditorView.scrollIntoView };

export const MarkdownEditor = React.forwardRef<DocumentScrollHandle, MarkdownEditorProps>(
  function MarkdownEditor(
    { notes, onAI, onHistory, start, focusOnMount = true, onFinish, value, fileKey, onChange, onSaveNow, onWikiLink, onOpenExternalURL, onRelativeLink },
    ref
  ) {
    const finishRef = useRef(onFinish);
    finishRef.current = onFinish;
    const notesRef = useRef(notes);
    notesRef.current = notes;
    const hostRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    const language = useEditorLanguage(viewRef);
    const typography = useTypographyRemeasure(viewRef);
    const onChangeRef = useRef(onChange);
    const onSaveRef = useRef(onSaveNow);
    const onWikiLinkRef = useRef(onWikiLink);
    const onOpenExternalURLRef = useRef(onOpenExternalURL);
    const onRelativeLinkRef = useRef(onRelativeLink);

    onChangeRef.current = onChange;
    onSaveRef.current = onSaveNow;
    onWikiLinkRef.current = onWikiLink;
    onOpenExternalURLRef.current = onOpenExternalURL;
    onRelativeLinkRef.current = onRelativeLink;

    const jumpToLine = (lineNumber: number, focusEditor = false) => {
      const view = viewRef.current;
      if (!view) return;
      const clamped = Math.max(1, Math.min(lineNumber, view.state.doc.lines));
      const pos = view.state.doc.line(clamped).from;
      view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 32 }),
      });
      if (focusEditor) view.focus();
    };

    const jumpToAnchor = (rawFragment: string) => {
      const view = viewRef.current;
      if (!view) return;
      let frag = rawFragment.replace(/^#/, "");
      try {
        frag = decodeURIComponent(frag);
      } catch {
        // keep raw fragment
      }
      const trimmedFrag = frag.trim();
      if (!trimmedFrag) return;
      const headings = extractOutline(view.state.doc.toString());
      const targetSlug = slugifyHeading(trimmedFrag);
      const lowerFrag = trimmedFrag.toLowerCase();
      const matched = headings.find(
        (h) =>
          h.id === trimmedFrag ||
          h.text.toLowerCase() === lowerFrag ||
          (targetSlug !== "" && slugifyHeading(h.text) === targetSlug)
      );
      if (matched) {
        jumpToLine(matched.lineNumber, false);
      }
    };

    const findTargetRef = useRef<ReturnType<typeof createCmFindTarget> | null>(null);
    if (!findTargetRef.current) {
      findTargetRef.current = createCmFindTarget(() => viewRef.current);
    }

    useImperativeHandle(ref, () => ({
      getScrollAnchor() {
        const view = viewRef.current;
        const host = hostRef.current;
        return view && host ? editorScrollAnchor(view, host) : null;
      },
      setScrollAnchor(anchor: ScrollAnchor) {
        const view = viewRef.current;
        const host = hostRef.current;
        if (!view || !host) return false;
        anchorEditor(view, host, anchor);
        return true;
      },
      scrollToHeading(heading: OutlineHeading) {
        jumpToLine(heading.lineNumber, true);
      },
      scrollToAnchor(fragment: string) {
        jumpToAnchor(fragment);
      },
      scrollToLine(line: number) {
        jumpToLine(line, false);
      },
      getScrollRatio() {
        const el = hostRef.current;
        if (!el || el.scrollHeight <= el.clientHeight) return 0;
        return el.scrollTop / (el.scrollHeight - el.clientHeight);
      },
      setScrollRatio(ratio: number) {
        const el = hostRef.current;
        if (!el || el.scrollHeight <= el.clientHeight) return;
        el.scrollTop = Math.max(0, Math.min(1, ratio)) * (el.scrollHeight - el.clientHeight);
      },
      find: findTargetRef.current ?? undefined,
    }));

    // A layout effect: the editor is created, scrolled and focused before the
    // browser paints it, so 开始编辑 never shows a frame at the top of the file.
    useLayoutEffect(() => {
      const parent = hostRef.current;
      if (!parent) return;

      const saveKeymap = keymap.of([
        {
          key: "Mod-s",
          run: () => {
            onSaveRef.current();
            return true;
          },
        },
      ]);

      const linkClickHandler = EditorView.domEventHandlers({
        mousedown: (e) => {
          if (e.button !== 0) return false;
          const target = e.target as HTMLElement;

          if (!e.metaKey && !e.ctrlKey && target.closest(".iris-note")) return false;
          const extEl = target.closest<HTMLElement>("[data-external-url]");
          if (extEl?.dataset.externalUrl && (extEl.dataset.liveLink === "true" || e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onOpenExternalURLRef.current(extEl.dataset.externalUrl);
            return true;
          }

          const relEl = target.closest<HTMLElement>("[data-relative-link]");
          if (relEl?.dataset.relativeLink && (relEl.dataset.liveLink === "true" || e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onRelativeLinkRef.current?.(relEl.dataset.relativeLink);
            return true;
          }

          const anchorEl = target.closest<HTMLElement>("[data-anchor-link]");
          if (anchorEl?.dataset.anchorLink && (anchorEl.dataset.liveLink === "true" || e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            jumpToAnchor(anchorEl.dataset.anchorLink);
            return true;
          }

          const wikiEl = target.closest<HTMLElement>("[data-wikilink]");
          if (wikiEl?.dataset.wikilink && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onWikiLinkRef.current(wikiEl.dataset.wikilink);
            return true;
          }
          return false;
        },
      });

      // CodeMirror stores "\n" line breaks; anchors use the same offsets.
      const docText = value.replace(/\r\n?/g, "\n");
      const cursor = initialCursor(docText, start.anchor);
      const state = EditorState.create({
        doc: value,
        selection: start.span ? { anchor: start.span.from, head: start.span.to } : { anchor: cursor },
        extensions: [
          language,
          typography,
          history(),
          saveKeymap,
          keymap.of([...defaultKeymap, ...historyKeymap, ...editorSearchKeymap, indentWithTab]),
          keymap.of([{
            key: "Escape",
            run: (view) => {
              if (!view.state.selection.main.empty || view.composing) return false;
              finishRef.current();
              return true;
            },
          }]),
          markdown({ base: markdownLanguage, codeLanguages: languages }),
          syntaxHighlighting(editorialHighlight),
          EditorView.lineWrapping,
          frontmatterField,
          livePreviewPlugin,
          annotationLayer,
          cmFindExtension(),
          linkClickHandler,
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !update.transactions.some((tr) => tr.annotation(Transaction.remote))) {
              const next = update.state.doc.toString();
              onChangeRef.current(next);
              notesRef.current.mapChanges(next, update.changes);
            }
            if (update.selectionSet || (update.focusChanged && update.view.hasFocus)) {
              const { from, to } = update.state.selection.main;
              publishEditorSelection(update.state.doc, from, to);
            }
          }),
        ],
      });

      const view = new EditorView({ state, parent });
      viewRef.current = view;
      // DOM input events only. CodeMirror commands may skip the input event.
      const onInput = () => timings?.frame("editor.input.frame", performance.now());
      if (timings) view.contentDOM.addEventListener("input", onInput, true);
      // A format chosen in the reader is the first undoable editor transaction.
      if (start.format) view.dispatch(start.format);
      if (start.span) {
        view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: "center" }) });
      } else if (start.anchor && !start.anchor.atTop) {
        anchorEditor(view, parent, start.anchor);
      } else if (!start.anchor && start.ratio > 0) {
        parent.scrollTop = start.ratio * (parent.scrollHeight - parent.clientHeight);
      } else {
        parent.scrollTop = 0;
      }
      if (focusOnMount) focusWithoutScroll(view, parent);

      return () => {
        if (timings) view.contentDOM.removeEventListener("input", onInput, true);
        view.destroy();
        viewRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [fileKey]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const cur = view.state.doc.toString();
      if (cur !== value.replace(/\r\n?/g, "\n")) {
        view.dispatch({
          annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
          changes: { from: 0, to: cur.length, insert: value },
        });
      }
    }, [value]);

    useEffect(() => {
      if (viewRef.current) syncAnnotations(viewRef.current, notes.notes);
    }, [fileKey, notes.notes]);

    return (
      <>
        <div ref={hostRef} className="cm-editor-host scroller" />
        <SelectionToolbar key={fileKey} host={hostRef} editor={viewRef} editorTools={editorTools} notes={notes} onAI={onAI} onHistory={onHistory} />
      </>
    );
  }
);
