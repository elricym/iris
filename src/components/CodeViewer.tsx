import { useEditorLanguage } from "../i18n/editor";
import { useTypographyRemeasure } from "../hooks/useTypographyRemeasure";
import { tr } from "../i18n";
import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { Compartment, EditorState, Transaction, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  HighlightStyle,
  LanguageDescription,
  bracketMatching,
  ensureSyntaxTree,
  foldGutter,
  foldKeymap,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { cmFindExtension, createCmFindTarget, editorSearchKeymap } from "../lib/cmFind";
import { tags } from "@lezer/highlight";
import { Check, Copy, WrapText } from "lucide-react";
import { getCodeLanguageIcon } from "../lib/codeIcons";
import { extractCodeOutline, type OutlineHeading } from "../lib/codeOutline";
import { lineRangeOf, type LineRange } from "../lib/history";
import { publishEditorSelection } from "../lib/documentStats";
import type { DocumentScrollHandle } from "./MarkdownReader";
import { IconButton } from "./IconButton";

interface CodeViewerProps {
  value: string;
  filePath: string;
  fileKey: string;
  readOnly: boolean;
  onChange?: (next: string) => void;
  onSaveNow?: () => void;
  onCopy?: (text: string) => void;
  onOutlineChange?: (items: OutlineHeading[]) => void;
  onActiveLineChange?: (lineNumber: number) => void;
  /** The cursor or selection moved (never on scrolling). */
  onLinesChange?: (range: LineRange) => void;
  extraToolbar?: React.ReactNode;
}

const setFlashLineEffect = StateEffect.define<number | null>();

const flashLineField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decos, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setFlashLineEffect)) {
        if (effect.value === null) return Decoration.none;
        const clamped = Math.max(1, Math.min(effect.value, tr.state.doc.lines));
        const line = tr.state.doc.line(clamped);
        return Decoration.set([Decoration.line({ class: "cm-line-flash" }).range(line.from)]);
      }
    }
    return decos.map(tr.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

const codeHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword], color: "var(--syn-keyword)", fontWeight: "500" },
  { tag: [tags.string, tags.special(tags.string), tags.attributeValue], color: "var(--syn-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--syn-number)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: "var(--syn-type)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--syn-func)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--syn-prop)" },
  { tag: [tags.operator, tags.punctuation], color: "var(--text-secondary)" },
]);

export function detectLanguageLabel(filePath: string): string {
  const matched = LanguageDescription.matchFilename(languages, filePath);
  if (matched) return matched.name;
  const ext = filePath.split(".").pop()?.toUpperCase();
  return ext && ext !== filePath.toUpperCase() ? ext : tr("纯文本");
}

export const CodeViewer = React.forwardRef<DocumentScrollHandle, CodeViewerProps>(function CodeViewer(
  {
    value,
    filePath,
    fileKey,
    readOnly,
    onChange,
    onSaveNow,
    onCopy,
    onOutlineChange,
    onActiveLineChange,
    onLinesChange,
    extraToolbar,
  },
  ref
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const language = useEditorLanguage(viewRef);
  const typography = useTypographyRemeasure(viewRef);
  const langCompRef = useRef(new Compartment());
  const wrapCompRef = useRef(new Compartment());
  const flashTimerRef = useRef<number | null>(null);
  const outlineTimerRef = useRef<number | null>(null);
  const suppressScrollSyncUntilRef = useRef<number>(0);

  const filePathRef = useRef(filePath);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSaveNow);
  const onOutlineChangeRef = useRef(onOutlineChange);
  const onActiveLineChangeRef = useRef(onActiveLineChange);
  const onLinesChangeRef = useRef(onLinesChange);
  filePathRef.current = filePath;
  onChangeRef.current = onChange;
  onSaveRef.current = onSaveNow;
  onOutlineChangeRef.current = onOutlineChange;
  onActiveLineChangeRef.current = onActiveLineChange;
  onLinesChangeRef.current = onLinesChange;

  const jumpToLine = (lineNumber: number, flash: boolean) => {
    const view = viewRef.current;
    if (!view) return;
    const clamped = Math.max(1, Math.min(lineNumber, view.state.doc.lines));
    const pos = view.state.doc.line(clamped).from;
    suppressScrollSyncUntilRef.current = performance.now() + 450;
    const effects = [EditorView.scrollIntoView(pos, { y: "center" })];
    if (flash) {
      effects.push(setFlashLineEffect.of(clamped));
    }
    view.dispatch({
      selection: { anchor: pos },
      effects,
    });
    onActiveLineChangeRef.current?.(clamped);
    if (flash) {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => {
        flashTimerRef.current = null;
        if (viewRef.current === view) {
          view.dispatch({ effects: setFlashLineEffect.of(null) });
        }
      }, 750);
    }
  };

  const findTargetRef = useRef<ReturnType<typeof createCmFindTarget> | null>(null);
  if (!findTargetRef.current) {
    findTargetRef.current = createCmFindTarget(() => viewRef.current);
  }

  useImperativeHandle(ref, () => ({
    scrollToHeading(heading: OutlineHeading) {
      jumpToLine(heading.lineNumber, true);
    },
    scrollToLine(lineNumber: number) {
      jumpToLine(lineNumber, true);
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

  const [wordWrap, setWordWrap] = useState(false);
  const [copied, setCopied] = useState(false);

  const langLabel = detectLanguageLabel(filePath);
  const LangIcon = useMemo(() => getCodeLanguageIcon(filePath), [filePath]);
  const lineCount = useMemo(() => (value ? value.split("\n").length : 1), [value]);

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;

    const langComp = langCompRef.current;
    const wrapComp = wrapCompRef.current;

    const emitOutline = (view: EditorView) => {
      const cb = onOutlineChangeRef.current;
      if (!cb) return;
      const doc = view.state.doc;
      const upto = Math.min(doc.length, 400_000);
      const tree = ensureSyntaxTree(view.state, upto, 80) ?? syntaxTree(view.state);
      cb(extractCodeOutline(tree, doc, doc.toString(), filePathRef.current));
    };

    const scheduleOutline = (view: EditorView, delayMs = 180) => {
      if (outlineTimerRef.current !== null) window.clearTimeout(outlineTimerRef.current);
      outlineTimerRef.current = window.setTimeout(() => {
        outlineTimerRef.current = null;
        if (viewRef.current === view) {
          emitOutline(view);
        }
      }, delayMs);
    };

    const saveKeymap = keymap.of([
      {
        key: "Mod-s",
        run: () => {
          onSaveRef.current?.();
          return true;
        },
      },
    ]);

    const extensions = [
      language,
      typography,
      lineNumbers(),
      foldGutter(),
      bracketMatching(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      flashLineField,
      cmFindExtension(),
      syntaxHighlighting(codeHighlightStyle),
      langComp.of([]),
      wrapComp.of(wordWrap ? EditorView.lineWrapping : []),
      keymap.of([...defaultKeymap, ...editorSearchKeymap, ...foldKeymap]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          scheduleOutline(update.view, 180);
        }
        if (update.selectionSet) {
          const line = update.state.doc.lineAt(update.state.selection.main.head).number;
          suppressScrollSyncUntilRef.current = performance.now() + 200;
          onActiveLineChangeRef.current?.(line);
          const { from, to } = update.state.selection.main;
          onLinesChangeRef.current?.(lineRangeOf(update.state.doc, from, to));
        }
        if (update.selectionSet || (update.focusChanged && update.view.hasFocus)) {
          const { from, to } = update.state.selection.main;
          publishEditorSelection(update.state.doc, from, to);
        }
      }),
    ];

    if (readOnly) {
      extensions.push(EditorState.readOnly.of(true), EditorView.editable.of(false));
    } else {
      extensions.push(
        history(),
        saveKeymap,
        keymap.of([...historyKeymap, indentWithTab]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((tr) => tr.annotation(Transaction.remote))) {
            onChangeRef.current?.(update.state.doc.toString());
          }
        })
      );
    }

    const view = new EditorView({
      state: EditorState.create({ doc: value, extensions }),
      parent,
    });
    viewRef.current = view;

    // Emit initial outline immediately (fallback while async language grammar loads)
    emitOutline(view);
    onActiveLineChangeRef.current?.(1);

    // Sync active outline item as the user scrolls through the code
    let scrollRafId: number | null = null;
    const handleScroll = () => {
      if (performance.now() < suppressScrollSyncUntilRef.current) return;
      if (scrollRafId !== null) return;
      scrollRafId = window.requestAnimationFrame(() => {
        scrollRafId = null;
        if (viewRef.current !== view) return;
        const rect = parent.getBoundingClientRect();
        let lineNum = 1;
        const pos = view.posAtCoords({ x: rect.left + 64, y: rect.top + 36 });
        if (pos !== null) {
          lineNum = view.state.doc.lineAt(pos).number;
        } else {
          const block = view.lineBlockAtHeight(Math.max(0, parent.scrollTop + 24));
          lineNum = view.state.doc.lineAt(block.from).number;
        }
        onActiveLineChangeRef.current?.(lineNum);
      });
    };
    parent.addEventListener("scroll", handleScroll, { passive: true });

    // Dynamically load matching language support from @codemirror/language-data
    let cancelled = false;
    const desc = LanguageDescription.matchFilename(languages, filePath);
    if (desc) {
      void desc.load().then((support) => {
        if (!cancelled && viewRef.current === view) {
          view.dispatch({ effects: langComp.reconfigure(support) });
          emitOutline(view);
        }
      });
    }

    return () => {
      cancelled = true;
      parent.removeEventListener("scroll", handleScroll);
      if (scrollRafId !== null) window.cancelAnimationFrame(scrollRafId);
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      if (outlineTimerRef.current !== null) {
        window.clearTimeout(outlineTimerRef.current);
        outlineTimerRef.current = null;
      }
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileKey, readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompRef.current.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur !== value) {
      view.dispatch({
        annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
        changes: { from: 0, to: cur.length, insert: value },
      });
    }
  }, [value]);

  const handleCopy = () => {
    if (onCopy) {
      onCopy(value);
    } else {
      void navigator.clipboard?.writeText(value);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="rich-viewer-shell doc-enter">
      <div className="viewer-toolbar">
        <div className="viewer-toolbar-left">
          <span className="viewer-pill">
            <LangIcon size={12} aria-hidden="true" />
            {langLabel}
          </span>
          <span className="viewer-meta">{tr("{0} 行", lineCount)}</span>
          {readOnly ? <span className="viewer-meta">{tr("只读源码")}</span> : <span className="viewer-meta">{tr("可编辑")}</span>}
        </div>
        <div className="viewer-toolbar-right">
          {extraToolbar}
          <IconButton
            label={tr("切换自动换行")}
            className={wordWrap ? "is-active" : ""}
            aria-pressed={wordWrap}
            onClick={() => setWordWrap((v) => !v)}
          >
            <WrapText size={14} aria-hidden="true" />
          </IconButton>
          <IconButton label={copied ? tr("已复制") : tr("复制")} onClick={handleCopy}>
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          </IconButton>
        </div>
      </div>
      <div ref={hostRef} className="code-cm-host scroller" />
    </div>
  );
});
