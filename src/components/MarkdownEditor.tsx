import React, { useEffect, useImperativeHandle, useRef } from "react";
import { EditorState, Range } from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
  keymap,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { searchKeymap } from "@codemirror/search";
import {
  extractOutline,
  slugifyHeading,
  type DocumentScrollHandle,
  type OutlineHeading,
} from "./MarkdownReader";
import { formatLanguageLabel, parseFenceInfo } from "../lib/codeIcons";

// Custom editorial highlight style without CodeMirror's default heading underlines.
// Fenced code uses the same github-light / github-dark colours as the reader's Shiki
// highlighting (--gh-* tokens), so code blocks look the same before and after 开始编辑.
const editorialHighlight = HighlightStyle.define([
  { tag: tags.heading, textDecoration: "none", fontWeight: "700" },
  { tag: tags.link, color: "var(--accent)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--text-muted)" },
  { tag: tags.quote, color: "var(--text-secondary)" },
  { tag: tags.monospace, fontFamily: "var(--font-mono)" },
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.modifier], color: "var(--gh-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.attributeValue, tags.regexp], color: "var(--gh-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.propertyName, tags.attributeName], color: "var(--gh-constant)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--gh-comment)" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "var(--gh-func)" },
  { tag: tags.tagName, color: "var(--gh-tag)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--gh-func)" },
  { tag: [tags.inserted], color: "var(--gh-tag)" },
  { tag: [tags.deleted], color: "var(--gh-keyword)" },
  { tag: [tags.operator], color: "var(--gh-keyword)" },
  { tag: [tags.punctuation], color: "var(--text-primary)" },
]);

interface MarkdownEditorProps {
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

/** List bullet / number drawn in the hanging indent, like the reader's list markers. */
class ListMarkerWidget extends WidgetType {
  constructor(readonly text: string, readonly ordered: boolean) {
    super();
  }

  eq(other: ListMarkerWidget) {
    return other.text === this.text && other.ordered === this.ordered;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = `cm-lp-li-marker ${this.ordered ? "is-ordered" : "is-bullet"}`;
    span.textContent = this.text;
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly pos: number
  ) {
    super();
  }

  eq(other: CheckboxWidget) {
    return other.checked === this.checked && other.pos === this.pos;
  }

  toDOM(view: EditorView) {
    const box = document.createElement("span");
    box.className = "cm-lp-li-marker";
    const input = document.createElement("input");
    box.appendChild(input);
    input.type = "checkbox";
    input.checked = this.checked;
    input.className = "cm-lp-checkbox";
    input.setAttribute("aria-label", this.checked ? "已完成待办" : "未完成待办");
    input.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const next = this.checked ? "[ ]" : "[x]";
      view.dispatch({
        changes: { from: this.pos, to: this.pos + 3, insert: next },
      });
    });
    return box;
  }
}

/**
 * Obsidian-style Live Preview plugin for CodeMirror 6:
 * - On lines WITHOUT the cursor/selection: hides Markdown syntax markers (#..####, **, *, `, ~~, [ ])
 *   while applying rich visual typography and interactive checkboxes.
 * - On the active cursor line: reveals the raw Markdown tokens cleanly for exact editing.
 */
function buildLivePreviewDecorations(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const doc = view.state.doc;

  // Raw Markdown is only revealed where the person is editing: before the editor has focus
  // (e.g. right after 「开始编辑」) every line renders like the reader.
  const activeLines = new Set<number>();
  for (const sel of view.hasFocus ? view.state.selection.ranges : []) {
    const startLine = doc.lineAt(sel.from).number;
    const endLine = doc.lineAt(sel.to).number;
    for (let ln = startLine; ln <= endLine; ln++) {
      activeLines.add(ln);
    }
  }

  let inFence = false;
  let fenceFirstLine = false;

  // List items from the Markdown syntax tree: nesting depth per item, and which lines are
  // continuation lines of a multi-line item (they get the same hanging indent as its text).
  const itemDepthByLine = new Map<number, number>();
  const contDepthByLine = new Map<number, number>();
  const tree = syntaxTree(view.state);
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== "ListItem") return;
        let depth = 0;
        for (let p = node.node.parent; p; p = p.parent) if (p.name === "ListItem") depth++;
        const first = doc.lineAt(node.from).number;
        const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
        itemDepthByLine.set(first, depth);
        for (let ln = first + 1; ln <= last; ln++) {
          contDepthByLine.set(ln, Math.max(contDepthByLine.get(ln) ?? -1, depth));
        }
      },
    });
  }

  for (const { from, to } of view.visibleRanges) {
    const firstLine = doc.lineAt(from).number;
    const lastLine = doc.lineAt(to).number;

    inFence = false;
    for (let ln = 1; ln < firstLine; ln++) {
      const t = doc.line(ln).text.trimStart();
      if (t.startsWith("```") || t.startsWith("~~~")) inFence = !inFence;
    }

    for (let ln = firstLine; ln <= lastLine; ln++) {
      const line = doc.line(ln);
      const text = line.text;
      const trimmed = text.trimStart();

      const isActive = activeLines.has(ln);

      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        const opening: boolean = !inFence;
        inFence = opening;
        fenceFirstLine = opening;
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
        } else if (!opening && !isActive && line.to > line.from) {
          // The reader shows no closing fence either.
          ranges.push(Decoration.replace({}).range(line.from, line.to));
        } else if (line.to > line.from) {
          ranges.push(Decoration.mark({ class: "cm-lp-marker" }).range(line.from, line.to));
        }
        continue;
      }
      if (inFence) {
        ranges.push(
          Decoration.line({ class: fenceFirstLine ? "cm-lp-codeblock is-first" : "cm-lp-codeblock" }).range(line.from)
        );
        fenceFirstLine = false;
        continue;
      }

      // 0. Blank lines between blocks: as tall as the reader's paragraph gap
      if (trimmed === "" && !isActive) {
        ranges.push(Decoration.line({ class: "cm-lp-gap" }).range(line.from));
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
        ranges.push(Decoration.line({ class: `cm-lp-line-h${level}` }).range(line.from));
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
      }

      // 2. Blockquotes
      const qMatch = /^>\s?/.exec(text);
      if (qMatch) {
        ranges.push(Decoration.line({ class: "cm-lp-quote" }).range(line.from));
        if (!isActive) {
          ranges.push(Decoration.replace({}).range(line.from, line.from + qMatch[0].length));
        }
      }

      // 3. List items: hanging indent, bullet / number / task checkbox in the indent
      const liMatch = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)/.exec(text);
      if (!liMatch && contDepthByLine.has(ln)) {
        // 3b. Continuation line of a multi-line list item
        ranges.push(
          Decoration.line({
            class: "cm-lp-li-cont",
            attributes: { style: `--li-level: ${Math.min(6, contDepthByLine.get(ln)!)}` },
          }).range(line.from)
        );
        // The source indentation is replaced by the hanging indent while not editing this line.
        const lead = /^[ \t]+/.exec(text);
        if (lead && !isActive) ranges.push(Decoration.replace({}).range(line.from, line.from + lead[0].length));
      }
      if (liMatch) {
        const indent = (liMatch[1] ?? "").replace(/\t/g, "  ").length;
        const level = Math.min(6, itemDepthByLine.get(ln) ?? Math.floor(indent / 2));
        ranges.push(
          Decoration.line({ class: "cm-lp-li", attributes: { style: `--li-level: ${level}` } }).range(line.from)
        );
        const markerEnd = line.from + liMatch[0].length;
        const cbMatch = /^(\s*[-*+]\s+)(\[[ xX]\])(\s?)/.exec(text);
        if (!isActive && cbMatch && cbMatch[1] && cbMatch[2]) {
          // 3a. Task checkboxes (- [ ] / - [x])
          const boxStart = line.from + cbMatch[1].length;
          const checked = cbMatch[2].toLowerCase() === "[x]";
          ranges.push(
            Decoration.replace({
              widget: new CheckboxWidget(checked, boxStart),
            }).range(line.from, boxStart + 3 + (cbMatch[3] ?? "").length)
          );
        } else if (!isActive) {
          const marker = liMatch[2] ?? "-";
          const ordered = /\d/.test(marker);
          ranges.push(
            Decoration.replace({
              widget: new ListMarkerWidget(ordered ? marker.replace(")", ".") : "•", ordered),
            }).range(line.from, markerEnd)
          );
        }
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
                  title: `点击在 Chrome 中打开 ${resolved}`,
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
                  title: `按住 ⌘/Ctrl 点击在 Chrome 中打开 ${resolved}`,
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
                  title: `点击在 Iris 中打开 ${href}`,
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
                  title: `按住 ⌘/Ctrl 点击在 Iris 中打开 ${href}`,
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
                  title: `跳转到小节 ${href}`,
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
                  title: `按住 ⌘/Ctrl 点击跳转到小节 ${href}`,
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
                ? `点击在 Chrome 中打开 ${cleanUrl}`
                : `按住 ⌘/Ctrl 点击在 Chrome 中打开 ${cleanUrl}`,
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
              attributes: { "data-wikilink": target, title: `按住 Cmd/Ctrl 点击跳转 [[${target}]]` },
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

  return Decoration.set(ranges, true);
}

const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildLivePreviewDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged) {
        this.decorations = buildLivePreviewDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

export const MarkdownEditor = React.forwardRef<DocumentScrollHandle, MarkdownEditorProps>(
  function MarkdownEditor(
    { value, fileKey, onChange, onSaveNow, onWikiLink, onOpenExternalURL, onRelativeLink },
    ref
  ) {
    const hostRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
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

    useImperativeHandle(ref, () => ({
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
    }));

    useEffect(() => {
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

      const state = EditorState.create({
        doc: value,
        extensions: [
          history(),
          saveKeymap,
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          markdown({ base: markdownLanguage, codeLanguages: languages }),
          syntaxHighlighting(editorialHighlight),
          EditorView.lineWrapping,
          livePreviewPlugin,
          linkClickHandler,
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              onChangeRef.current(update.state.doc.toString());
            }
          }),
        ],
      });

      const view = new EditorView({ state, parent });
      viewRef.current = view;

      return () => {
        view.destroy();
        viewRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [fileKey]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const cur = view.state.doc.toString();
      if (cur !== value) {
        view.dispatch({
          changes: { from: 0, to: cur.length, insert: value },
        });
      }
    }, [value]);

    return <div ref={hostRef} className="cm-editor-host scroller doc-enter" />;
  }
);
