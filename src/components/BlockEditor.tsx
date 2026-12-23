import { useLayoutEffect, useRef } from "react";
import { EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { syntaxHighlighting } from "@codemirror/language";
import { useEditorLanguage } from "../i18n/editor";
import { tr } from "../i18n";
import { focusWithoutScroll } from "../lib/scrollAnchor";
import { editorialHighlight, frontmatterField, livePreviewPlugin } from "./MarkdownEditor";

/** Why a block editor closes: Esc / ⌘↩ ("done"), focus left it, or ↑ / ↓ past its edge. */
export type BlockExit = "done" | "blur" | "up" | "down";

export type BlockCaret = number | "start" | "end";

export interface BlockEditorProps {
  /** The block's text ("\n" line breaks); the editor is uncontrolled after mount. */
  value: string;
  caret?: BlockCaret;
  /** The block kind (marked token type, "frontmatter" or "new"), for styling. */
  kind: string;
  onChange: (text: string) => void;
  onExit: (reason: BlockExit) => void;
  onSave: () => void;
  /** Whether there is a block above / below to move to with ↑ / ↓ at the edge. */
  canLeave?: (direction: "up" | "down") => boolean;
}

function caretOffset(caret: BlockCaret | undefined, length: number): number {
  if (caret === "end") return length;
  if (caret === undefined || caret === "start") return 0;
  return Math.max(0, Math.min(length, caret));
}

/**
 * One Markdown block edited in place inside the reader: a small CodeMirror
 * editor as wide and as large as the prose, growing with its text (no inner
 * scrollbar). It is created and focused before the browser paints, without
 * scrolling, so opening a block never moves the page.
 */
export function BlockEditor({ value, caret, kind, onChange, onExit, onSave, canLeave }: BlockEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const language = useEditorLanguage(viewRef);
  const handlers = useRef({ onChange, onExit, onSave, canLeave });
  handlers.current = { onChange, onExit, onSave, canLeave };
  const exited = useRef(false);

  const exit = (reason: BlockExit) => {
    if (exited.current) return;
    exited.current = true;
    handlers.current.onExit(reason);
  };

  useLayoutEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    exited.current = false;

    const blockKeys = Prec.high(
      keymap.of([
        {
          key: "Escape",
          run: (view) => {
            if (view.composing) return false;
            exit("done");
            return true;
          },
        },
        {
          key: "Mod-Enter",
          run: () => {
            exit("done");
            return true;
          },
        },
        {
          key: "Mod-s",
          run: () => {
            handlers.current.onSave();
            return true;
          },
        },
        {
          key: "ArrowUp",
          run: (view) => {
            const sel = view.state.selection.main;
            if (view.composing || !sel.empty || sel.head !== 0) return false;
            if (handlers.current.canLeave && !handlers.current.canLeave("up")) return false;
            exit("up");
            return true;
          },
        },
        {
          key: "ArrowDown",
          run: (view) => {
            const sel = view.state.selection.main;
            if (view.composing || !sel.empty || sel.head !== view.state.doc.length) return false;
            if (handlers.current.canLeave && !handlers.current.canLeave("down")) return false;
            exit("down");
            return true;
          },
        },
      ]),
    );

    const state = EditorState.create({
      doc: value,
      selection: { anchor: caretOffset(caret, value.length) },
      extensions: [
        language,
        history(),
        blockKeys,
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        markdown({ base: markdownLanguage, codeLanguages: languages }),
        syntaxHighlighting(editorialHighlight),
        EditorView.lineWrapping,
        frontmatterField,
        livePreviewPlugin,
        EditorView.contentAttributes.of({
          "aria-label": tr("编辑此段（Esc 完成）"),
          "aria-multiline": "true",
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) handlers.current.onChange(update.state.doc.toString());
        }),
      ],
    });
    const view = new EditorView({ state, parent });
    viewRef.current = view;
    focusWithoutScroll(view, parent.closest<HTMLElement>(".document-scroll"));
    return () => {
      exited.current = true;
      view.destroy();
      viewRef.current = null;
    };
    // The block's text and caret are read once; later changes come from the editor itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      ref={hostRef}
      className="cm-editor-host md-block-editor"
      data-kind={kind}
      onBlur={() => {
        // Wait for focus to land: leaving the window (⌘Tab) keeps the block
        // open, clicking anywhere else in Iris finishes it.
        window.setTimeout(() => {
          const host = hostRef.current;
          if (!host || exited.current || !document.hasFocus()) return;
          if (host.contains(document.activeElement)) return;
          exit("blur");
        }, 0);
      }}
    />
  );
}
