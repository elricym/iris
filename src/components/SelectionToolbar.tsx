import { tr } from "../i18n";
import { createUseOnDemand } from "../hooks/useOnDemand";
import type { StartEditing } from "../hooks/useMarkdownMode";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import {
  Bold,
  ChevronDown,
  Code,
  Copy,
  Highlighter,
  History,
  Italic,
  Link2,
  MessageSquarePlus,
  Sparkles,
  Strikethrough,
  Trash2,
} from "lucide-react";
import { AppService, type Annotation } from "../mygo";
import type { Notes } from "../hooks/useAnnotations";
import { colors, exactNote, type Span } from "../lib/annotations";
import { afterReaderLayout } from "../lib/readerProgress";
import { indexReader } from "../lib/readerNotes";
import { lineRangeOf, type LineRange } from "../lib/history";
import type { Inline } from "../lib/markdownFormat";
import "./annotations.css";

// Index notes and handle double-clicks immediately. Only a selection needs
// CodeMirror's text model. The editor already has it for synchronous shortcuts.
const useSelectionTools = createUseOnDemand(() => import("../lib/selectionTools"));

export interface NoteProps {
  onEdit?: StartEditing;
  notes: Notes;
  onAI?: (text: string) => void;
  /** Shows the Git history of the selected lines. */
  onHistory?: (range: LineRange) => void;
}

type Menu = "choose" | "tools" | "blocks" | "colors" | "link" | "comment";
type Popup = Span & {
  x: number;
  top: number;
  bottom: number;
  note?: Annotation;
  choices?: Annotation[];
  menu: Menu;
  text: string;
};
const inline = () => [
  ["bold", tr("加粗"), Bold],
  ["italic", tr("斜体"), Italic],
  ["strike", tr("删除线"), Strikethrough],
  ["code", tr("行内代码"), Code],
] as const;

export function SelectionToolbar({
  notes,
  onAI,
  onHistory,
  onEdit,
  host,
  editor,
  editorTools,
  scrollRoot,
}: NoteProps & {
  host: RefObject<HTMLDivElement | null>;
  editor?: RefObject<EditorView | null>;
  editorTools?: {
    selection: typeof import("../lib/selectionTools");
    scrollIntoView: typeof EditorView.scrollIntoView;
  };
  /**
   * The scroller around `host` when it is not `host` itself (several documents
   * in one reading stream): scrolling it closes the popup too.
   */
  scrollRoot?: RefObject<HTMLElement | null>;
}) {
  const [popup, setPopup] = useState<Popup>();
  const { module, error } = useSelectionTools(!!popup && !editorTools);
  const tools = editorTools?.selection ?? module;
  const [color, setColor] = useState(() => localStorage.getItem("iris.highlight") || "yellow");
  const box = useRef<HTMLDivElement>(null);
  const blockMenu = useRef<HTMLDivElement>(null);
  const reader = useRef<ReturnType<typeof indexReader> | null>(null);
  const view = editor?.current;
  const lastDoc = useRef(notes.doc);
  useLayoutEffect(() => {
    if (lastDoc.current === notes.doc) return;
    lastDoc.current = notes.doc;
    setPopup((p) => {
      if (!p || p.note || !editor?.current) return undefined;
      const sel = editor.current.state.selection.main;
      return !sel.empty && sel.from === p.from && sel.to === p.to ? p : undefined;
    });
  }, [notes.doc, editor]);
  const close = () => setPopup(undefined);
  const editRef = useRef(onEdit);
  editRef.current = onEdit;
  const latest = useRef(notes);
  latest.current = notes;

  useLayoutEffect(() => {
    reader.current = null;
    if (editor || !host.current) return;
    if (notes.notes.length) reader.current = indexReader(host.current, notes.doc, notes.notes);
    // The index can also be created lazily by a selection or double click.
    const article = host.current.querySelector("article.markdown-prose");
    let observer: MutationObserver | undefined;
    if (article?.getAttribute("aria-busy") === "true") {
      observer = new MutationObserver((changes) => {
        if (reader.current) {
          for (const change of changes) for (const node of change.addedNodes) reader.current.append(node);
        }
        if (!article.hasAttribute("aria-busy")) observer?.disconnect();
      });
      observer.observe(article, { childList: true });
    }
    return () => {
      observer?.disconnect();
      reader.current?.clear();
      reader.current = null;
    };
  }, [editor, host, notes.doc, notes.notes]);

  const restoreScroll = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    // Run after the reader has replaced its marks, before the next paint.
    const restore = restoreScroll.current;
    restoreScroll.current = null;
    restore?.();
  });

  // A view change should not replay the last sidebar jump.
  const previousJump = useRef(notes.jump);
  useEffect(() => {
    if (!notes.jump || previousJump.current === notes.jump) return;
    previousJump.current = notes.jump;
    const note = latest.current.notes.find((n) => n.id === notes.jump?.id);
    if (!note || note.from < 0) return;
    const v = editor?.current;
    if (v && editorTools) {
      v.dispatch({ effects: editorTools.scrollIntoView(note.from, { y: "center" }) });
    }
    const showMark = () => {
      const mark = Array.from(host.current?.querySelectorAll<HTMLElement>(".iris-note") ?? []).find(
        (el) => el.dataset.noteId?.split(" ").includes(note.id),
      );
      if (!mark) {
        latest.current.error(tr("当前视图无法显示该批注"));
        return;
      }
      mark.scrollIntoView({ block: "center", behavior: "smooth" });
      mark.animate([{ backgroundColor: "var(--accent)" }, { backgroundColor: "transparent" }], {
        duration: 850,
      });
    };
    let timer: number | undefined;
    const schedule = () => { timer = window.setTimeout(showMark, 80); };
    const cancel = host.current ? afterReaderLayout(host.current, schedule) : undefined;
    return () => {
      cancel?.();
      window.clearTimeout(timer);
    };
  }, [notes.jump, host, editor, editorTools, notes.doc]);

  useEffect(() => {
    const root = host.current!;
    let timer = 0;
    function show(menu: Menu = "tools") {
      const selection = window.getSelection();
      const v = editor?.current;
      if (
        !selection?.rangeCount ||
        selection.isCollapsed ||
        !root.contains(selection.anchorNode) ||
        !root.contains(selection.focusNode)
      )
        return;
      const range = selection.getRangeAt(0);
      if (!v && !reader.current) reader.current = indexReader(root, latest.current.doc, []);
      const span = v?.state.selection.main ?? reader.current?.span(range);
      if (!span || span.to <= span.from || !latest.current.doc.slice(span.from, span.to).trim()) return;
      const rect = range.getBoundingClientRect();
      setPopup({
        from: span.from,
        to: span.to,
        x: rect.left + rect.width / 2,
        top: rect.top,
        bottom: rect.bottom,
        menu,
        text: "",
      });
    }
    function doubleClick(event: MouseEvent) {
      const start = editRef.current;
      const target = event.target as HTMLElement;
      if (
        !start ||
        editor ||
        event.button !== 0 ||
        event.defaultPrevented ||
        target.closest("a, button, input, textarea, .iris-note, .cb-root")
      )
        return;
      clearTimeout(timer);
      close();
      reader.current ??= indexReader(root, latest.current.doc, []);
      const doc = root.ownerDocument;
      const caret = doc.caretPositionFromPoint?.(event.clientX, event.clientY);
      const range = !caret ? doc.caretRangeFromPoint?.(event.clientX, event.clientY) : null;
      const selection = doc.getSelection();
      const fallback = selection?.rangeCount ? selection.getRangeAt(0) : null;
      const pos =
        (caret && reader.current.sourceOffset(caret.offsetNode, caret.offset)) ??
        (range && reader.current.sourceOffset(range.startContainer, range.startOffset)) ??
        (fallback ? reader.current.span(fallback)?.from : undefined);
      start(pos === undefined ? undefined : { from: pos, to: pos });
    }
    function queue() {
      clearTimeout(timer);
      timer = window.setTimeout(() => show(), 120);
    }
    function down(e: PointerEvent) {
      if (box.current?.contains(e.target as Node)) return;
      clearTimeout(timer);
      close();
    }
    function click(e: MouseEvent) {
      if (!window.getSelection()?.isCollapsed) return;
      const target = (e.target as HTMLElement).closest<HTMLElement>(".iris-note, .note-pin");
      const ids = target?.dataset.noteId?.split(" ");
      const choices = latest.current.notes.filter((n) => ids?.includes(n.id));
      const note = choices[0];
      if (!note || !target || e.metaKey || e.ctrlKey) return;
      clearTimeout(timer);
      e.preventDefault();
      e.stopPropagation();
      const rect = target.getBoundingClientRect();
      setPopup({
        ...note,
        note,
        choices,
        menu: choices.length > 1 ? "choose" : note.comment ? "comment" : "tools",
        text: note.comment,
        x: e.clientX,
        top: rect.top,
        bottom: rect.bottom,
      });
    }
    function keys(e: KeyboardEvent) {
      if (e.key === "Escape") {
        clearTimeout(timer);
        if (!box.current) close(); // A selection may still be loading its tools.
        else {
          e.preventDefault();
          e.stopPropagation();
          if (blockMenu.current?.querySelector(".note-blocks")) {
            if (blockMenu.current.contains(document.activeElement)) {
              blockMenu.current.querySelector("button")?.focus();
            }
            setPopup((p) => p && { ...p, menu: "tools" });
            return;
          }
          if (editor?.current) editor.current.focus();
          close();
        }
        return;
      }
      if (e.key === "Tab" && !e.shiftKey && box.current && root.contains(e.target as Node)) {
        e.preventDefault();
        box.current.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
        return;
      }
      const v = editor?.current;
      if (!v || !editorTools || !v.hasFocus || v.state.selection.main.empty || !(e.metaKey || e.ctrlKey) || e.altKey)
        return;
      const key = e.key.toLowerCase();
      if (e.shiftKey ? key !== "k" : key !== "i" && key !== "b") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (key === "k") show("link");
      else {
        const transaction = editorTools.selection.formatInline(v.state, key === "i" ? "italic" : "bold");
        if (transaction) v.dispatch(transaction);
        queue();
      }
    }
    function keyup(e: KeyboardEvent) {
      if (
        (e.shiftKey && e.key.startsWith("Arrow")) ||
        ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a")
      )
        queue();
      else if (!window.getSelection()?.toString()) close();
    }
    function dismiss() {
      setPopup((p) => (p?.menu === "comment" || p?.menu === "link" ? p : undefined));
    }
    root.addEventListener("dblclick", doubleClick);
    root.addEventListener("pointerup", queue);
    root.addEventListener("keyup", keyup);
    root.addEventListener("click", click, true);
    root.addEventListener("scroll", dismiss, true);
    const outer = scrollRoot?.current ?? null;
    outer?.addEventListener("scroll", dismiss, { passive: true });
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", keys, true);
    window.addEventListener("resize", dismiss);
    return () => {
      clearTimeout(timer);
      root.removeEventListener("dblclick", doubleClick);
      root.removeEventListener("pointerup", queue);
      root.removeEventListener("keyup", keyup);
      root.removeEventListener("click", click, true);
      root.removeEventListener("scroll", dismiss, true);
      outer?.removeEventListener("scroll", dismiss);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", keys, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [host, editor, editorTools, scrollRoot]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!popup || !el) return;
    el.style.left =
      Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, popup.x - el.offsetWidth / 2)) + "px";
    const above = popup.top - el.offsetHeight - 8;
    el.style.top =
      Math.max(8, Math.min(innerHeight - el.offsetHeight - 8, above >= 8 ? above : popup.bottom + 8)) +
      "px";
    const trigger = blockMenu.current;
    const list = trigger?.querySelector<HTMLElement>(".note-blocks");
    if (trigger && list) {
      const rect = trigger.getBoundingClientRect();
      const below = innerHeight - rect.bottom - 16;
      const above = rect.top - 16;
      const up = below < list.scrollHeight + 2 && above > below;
      trigger.classList.toggle("opens-up", up);
      list.style.maxHeight = Math.max(0, up ? above : below) + "px";
    }
  }, [popup, tools]);

  const canFormatSelection = Boolean(onEdit && !popup?.note && !editor);
  const readerState = useMemo(() => {
    const from = popup?.from,
      to = popup?.to;
    if (
      !canFormatSelection ||
      from === undefined ||
      to === undefined ||
      from < 0 ||
      to > notes.doc.length
    )
      return;
    return tools?.EditorState.create({ doc: notes.doc, selection: { anchor: from, head: to } });
  }, [canFormatSelection, popup?.from, popup?.to, notes.doc, tools]);

  useEffect(() => {
    if (error) latest.current.error(tr("无法打开：{0}", error.message));
  }, [error]);

  if (!popup || !tools) return null;
  const {
    blocks, blockIndex, formatBlock, activeFormat, formatInline, Text,
    captureAnnotationScroll, collapseAnnotatedSelection,
  } = tools;
  const { menu, text, from, to } = popup;
  const note = popup.note ?? exactNote(notes.notes, popup);
  function open(menu: Menu) {
    setPopup((p) => p && { ...p, menu, text: menu === "comment" ? (note?.comment ?? "") : p.text });
  }
  const quote = notes.doc.slice(from, to);
  const formatState = view?.state ?? readerState;
  function finishAnnotation() {
    if (host.current) restoreScroll.current = captureAnnotationScroll(host.current);
    if (view) collapseAnnotatedSelection(view, from, to);
    else if (host.current?.contains(window.getSelection()?.anchorNode ?? null)) {
      window.getSelection()?.removeAllRanges();
    }
    close();
  }
  function save(shade: string, comment: string) {
    finishAnnotation();
    notes.update({ from, to }, shade, comment, note);
  }
  function format(kind: Inline) {
    if (!formatState) return;
    if (kind === "link" && /^(?!https?:|mailto:|file:)[a-z][a-z0-9+.-]*:/i.test(text.trim())) {
      notes.error(tr("请输入网页地址、电子邮件地址或本地文件路径"));
      return;
    }
    const spec = formatInline(formatState, kind, text.trim());
    if (!spec) return;
    if (!view) {
      onEdit?.({ from, to }, spec);
      close();
      return;
    }
    view.dispatch(spec);
    view.focus();
    const sel = view.state.selection.main;
    setPopup((p) => p && { ...p, from: sel.from, to: sel.to, menu: "tools", text: "" });
  }
  const activeColor = note?.color ?? color;
  const multi = quote.includes("\n");
  return createPortal(
    <div
      className="selection-box no-drag"
      ref={box}
      role="group"
      aria-label={tr("选区操作")}
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest("button")) e.preventDefault();
      }}
    >
      {menu === "choose" && (
        <div className="note-choices scroller">
          {popup.choices?.map((item) => (
            <button
              key={item.id}
              onClick={() =>
                setPopup({
                  ...popup,
                  from: item.from,
                  to: item.to,
                  note: item,
                  menu: item.comment ? "comment" : "tools",
                  text: item.comment,
                })
              }
            >
              <span className={"note-dot note-" + item.color} />
              <span>{item.comment || item.quote}</span>
            </button>
          ))}
        </div>
      )}
      {(menu === "tools" || menu === "blocks") && (
        <>
          {formatState && !popup.note && (
            <>
              <div
                className="note-block-menu"
                ref={blockMenu}
                onMouseEnter={() => open("blocks")}
                onMouseLeave={(event) => {
                  if (!event.currentTarget.contains(document.activeElement)) open("tools");
                }}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) open("tools");
                }}
              >
                <button
                  title={tr("段落类型")}
                  aria-expanded={menu === "blocks"}
                  onClick={() => open("blocks")}
                >
                  {blockIndex(formatState) >= 1 && blockIndex(formatState) <= 4
                    ? "H" + blockIndex(formatState)
                    : (blocks()[blockIndex(formatState)] ?? tr("标题"))}
                  <ChevronDown />
                </button>
                {menu === "blocks" && (
                  <div className="note-block-popover">
                    <div className="note-blocks">
                      {blocks().map((label, index) => (
                        <button
                          key={label}
                          aria-pressed={index === blockIndex(formatState)}
                          onClick={() => {
                            const spec = formatBlock(formatState, index);
                            if (view) {
                              view.dispatch(spec);
                              view.focus();
                            } else onEdit?.({ from, to }, spec);
                            close();
                          }}
                        >
                          {index >= 1 && index <= 4 ? "H" + index + " " : ""}
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
              <i />
              {inline().map(([kind, label, Icon]) => (
                <button
                  key={kind}
                  title={label}
                  aria-label={label}
                  disabled={multi}
                  aria-pressed={activeFormat(formatState, kind)}
                  onClick={() => format(kind)}
                >
                  <Icon />
                </button>
              ))}
              <button
                disabled={multi}
                title={tr("插入链接")}
                aria-label={tr("插入链接")}
                onClick={() => open("link")}
              >
                <Link2 />
              </button>
              <i />
            </>
          )}
          {!view && (
            <button
              onClick={() => {
                void AppService.copyText(window.getSelection()?.toString() || quote);
                close();
              }}
            >
              <Copy />
              {tr("复制")}
            </button>
          )}
          {notes.ready && (
            <>
              <button
                title={tr("高亮")}
                aria-label={tr("高亮")}
                onClick={() => (note ? open("colors") : save(color, ""))}
              >
                <Highlighter className={"note-" + activeColor} />
              </button>
              <button title={tr("高亮颜色")} aria-label={tr("高亮颜色")} onClick={() => open("colors")}>
                <ChevronDown />
              </button>
              <button
                title={note?.comment ? tr("编辑批注") : tr("添加批注")}
                aria-label={note?.comment ? tr("编辑批注") : tr("添加批注")}
                onClick={() => open("comment")}
              >
                <MessageSquarePlus />
              </button>
              {note && !note.comment && (
                <button
                  title={tr("移除高亮")}
                  aria-label={tr("移除高亮")}
                  onClick={() => {
                    finishAnnotation();
                    notes.remove(note.id);
                  }}
                >
                  <Trash2 />
                </button>
              )}
              {notes.pending && !popup.note && (
                <button
                  onClick={() => {
                    const n = notes.pending!;
                    finishAnnotation();
                    notes.update({ from, to }, n.color, n.comment, n);
                  }}
                >
                  {tr("关联原文")}
                </button>
              )}
              <i />
            </>
          )}
          {onHistory && (
            <button
              title={tr("查看这些行的历史")}
              aria-label={tr("查看这些行的历史")}
              onClick={() => {
                onHistory(lineRangeOf(Text.of(notes.doc.split("\n")), from, to));
                close();
              }}
            >
              <History />
            </button>
          )}
          {onAI && <button
            className="note-ai"
            onClick={() => {
              onAI(
                view
                  ? tr("请修订以下选中文本：\n") + quote
                  : tr("请解释以下选中文本，保留文件内容不变：\n") + quote,
              );
              close();
            }}
          >
            <Sparkles />
            {view ? tr("AI 编辑") : tr("询问 AI")}
          </button>}
        </>
      )}
      {menu === "colors" &&
        Object.entries(colors).map(([shade, label]) => (
          <button
            key={shade}
            title={label + tr("色")}
            aria-label={label + tr("色")}
            aria-pressed={shade === activeColor}
            onClick={() => {
              localStorage.setItem("iris.highlight", shade);
              setColor(shade);
              save(shade, text.trim() || note?.comment || "");
            }}
          >
            <span className={"note-dot note-" + shade} />
          </button>
        ))}
      {(menu === "comment" || menu === "link") && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!text.trim()) return;
            if (menu === "comment") save(activeColor, text.trim());
            else format("link");
          }}
        >
          {menu === "comment" ? (
            <textarea
              autoFocus
              aria-label={tr("批注内容")}
              placeholder={tr("输入批注…")}
              rows={3}
              value={text}
              onChange={(e) => setPopup({ ...popup, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
            />
          ) : (
            <input
              autoFocus
              aria-label={tr("链接地址")}
              placeholder={tr("https:// 或相对路径")}
              value={text}
              onChange={(e) => setPopup({ ...popup, text: e.target.value })}
            />
          )}
          <div>
            {note && (
              <>
                <button type="button" onClick={() => open("colors")}>
                  {tr("颜色")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    finishAnnotation();
                    notes.remove(note.id);
                  }}
                >
                  {tr("删除")}
                </button>
              </>
            )}
            <button type="button" onClick={close}>
              {tr("取消")}
            </button>
            <button className="note-ai" disabled={!text.trim()}>
              {tr("保存 ↵")}
            </button>
          </div>
        </form>
      )}
    </div>,
    document.body,
  );
}
