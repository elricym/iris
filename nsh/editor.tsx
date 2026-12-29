import { Clipboard, cleanup, computed, effect, keymap, List, signal, View, windowSize } from "nsh";
import { Menu } from "nsh/desktop";
import { Editor, type EditorRef, type EditorSelection, type EditorTextPressEvent, type EditorBlock } from "nsh/base";
import { Article, measure, openWiki, link } from "./reader";
import { markdownParts } from "./markdown";
import { settings, t } from "./preferences";
import { Action, Field, Hint, Spacer } from "./ui";
import { type Span } from "../src/lib/annotationAnchor";
import { initialCursor } from "../src/lib/scrollAnchor";
import { Lines, apply, edits, format, type Transaction } from "./editorModel";
import { type Hit, activeRows, MarkdownIndex, preview } from "./livePreview";
import { EditorImage } from "./viewer";
import { SelectionTools, formatPage } from "./selectionTools";
import { edit, notify, changeMode, current, sheet, prompt, run, setTab, split, type Page } from "./workbench";

export function FindBar(p: { page: Page }) {
  const page = p.page;
  return (
    <View class="flex-row items-center gap-1 border-b border-border px-3 py-2">
      <View class="flex-1">
        <Field
          id="find-input"
          state={page.query}
          autoFocus
          placeholder={t("在文档内查找", "Find in document")}
          submit={() => page.findNext?.(false)}
        />
      </View>
      <Action
        compact
        small
        id="find-case"
        title={t("区分大小写", "Match case")}
        icon="CaseSensitive"
        active={page.caseSensitive()}
        onPress={() => page.caseSensitive.update((v) => !v)}
      />
      <Hint text={page.count() ? page.index() + 1 + " / " + page.count() : "0"} />
      <Action compact icon="ChevronUp" title={t("上一处", "Previous")} onPress={() => page.findNext?.(true)} />
      <Action compact icon="ChevronDown" title={t("下一处", "Next")} onPress={() => page.findNext?.(false)} />
      <Action
        compact
        icon="X"
        title={t("关闭查找", "Close find")}
        onPress={() => {
          page.find.set(false);
          page.query.set("");
          page.focus?.();
        }}
      />
    </View>
  );
}

export function SourceEditor(p: { page: Page }) {
  const page = p.page;
  const writing = () => page.data.stat.kind === "markdown" && page.mode() === "edit";
  const wrap = signal(page.data.stat.kind === "markdown");
  const side = signal(false);
  const parallel = () => side() && writing() && !split() && windowSize().width >= 940;
  const live = signal(page.buffer.text);
  const searchable = computed(() =>
    page.find() && page.query() ? { query: page.query(), caseSensitive: page.caseSensitive() } : null
  );
  const size = () => (writing() ? settings().proseSize : settings().codeSize);
  const selections = signal<EditorSelection[]>([]);
  const viewport = signal({ first: 0, last: 110 });
  const source = computed(() => {
    page.change();
    return new MarkdownIndex(page.buffer.text);
  });
  // A move within one line changes neither its styling nor any labels.
  const activeLines = computed(() => selections(), {
    equals: (a, b) =>
      a.length === b.length &&
      a.every((s, i) => s.anchor.line === b[i]!.anchor.line && s.head.line === b[i]!.head.line),
  });
  const hasSelection = computed(() => !!page.selection()?.text);
  const layout = computed(() =>
    writing() ? preview(source(), viewport(), activeLines(), settings(), page.notes(), t("纯文本", "Plain Text")) : null
  );
  let editor: EditorRef | undefined;
  let pending: { value: string; tx: Transaction } | undefined;
  let composing = false;
  const focused = signal(false);
  // NSH binds Shift+Cmd+K to DeleteLine. Claim formatting keys before
  // the editor so a link shortcut can never delete the selected text.
  effect(() => {
    if (!focused() || current() !== page || sheet() || prompt()) return;
    const bindings: Record<string, () => void> = {};
    if (writing()) {
      bindings["mod+shift+k"] = () => formatPage(page, "link");
      bindings["ctrl+shift+k"] = () => formatPage(page, "link");
      if (hasSelection()) {
        bindings["mod+b"] = bindings["ctrl+b"] = () => formatPage(page, "bold");
        bindings["mod+i"] = bindings["ctrl+i"] = () => formatPage(page, "italic");
      }
    }
    bindings["mod+shift+l"] = () => editor?.run("selectAllOccurrences");
    bindings["mod+alt+g"] = () =>
      prompt.set({
        title: t("跳转到行", "Go to line"),
        field: "1",
        action: t("跳转", "Go"),
        submit: (value) => {
          const n = Number(value);
          if (!Number.isInteger(n) || n < 1 || n > source().last + 1)
            throw Error(t("行号超出范围", "Line out of range"));
          page.goTo?.(n);
        },
      });
    return keymap.bind(bindings, { when: "always", overFocused: true });
  });
  let scrollX = 0,
    scrollY = 0;
  let readGeneration = 0;
  // The editor reports UTF-16 line/column positions, not screen boxes.
  // Measure after the drag settles. Cap work to the visible rows for Cmd+A.
  effect(() => {
    const selected = page.selection();
    const ref = editor;
    page.selectionBox.set(null);
    if (!ref || !selected?.text.trim() || page.data.stat.kind !== "markdown" || page.find() || current() !== page)
      return;
    const doc = source();
    const from = selected.start,
      to = from + selected.text.length;
    let stale = false;
    const timer = setTimeout(
      () =>
        run(async () => {
          const visible = await ref.visibleRange();
          if (stale) return;
          const a = Math.max(from, doc.offset(visible.start)),
            b = Math.min(to, doc.offset(visible.end));
          if (a >= b) return;
          const rows = await ref.rangeBounds(doc.range(a, b));
          if (stale || !rows.length || page.selection() !== selected) return;
          const top = rows[0]!.pageBounds;
          const last = rows[rows.length - 1]!.pageBounds;
          page.selectionBox.set({
            origin: top.origin,
            size: {
              width: top.size.width,
              height: Math.max(top.size.height, last.origin.y + last.size.height - top.origin.y),
            },
          });
        }),
      65
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  });
  let scheduled = false;
  let closed = false;
  let lastFold = -1;
  let selectionAtPress: EditorSelection[] = [];
  let initial: Span | undefined;
  let oldHits: Hit[] = [];
  effect(() => {
    if (!parallel()) return;
    page.change();
    const timer = setTimeout(() => live.set(page.buffer.text), 120);
    return () => clearTimeout(timer);
  });
  function scrollWindow(start: number, end: number) {
    page.topLine = start;
    const bounds = viewport();
    if ((start >= bounds.first + 12 || bounds.first === 0) && end <= bounds.last - 12) return;
    viewport.set({ first: Math.max(0, start - 48), last: end + 48 });
  }
  async function refreshPosition() {
    const ref = editor;
    if (!ref || closed) return;
    const generation = ++readGeneration;
    const { start, end } = await ref.visibleRange();
    if (ref === editor && !closed && generation === readGeneration) scrollWindow(start.line, end.line);
  }
  page.capturePosition = refreshPosition;
  function scheduleWindow() {
    if (scheduled || closed) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      run(refreshPosition);
    });
  }
  function select(range: Span) {
    if (!editor || closed) return;
    const doc = source(),
      sel = doc.selection(range);
    editor.setSelections([sel]);
    editor.revealPosition(sel.head, false);
    editor.focus();
  }
  page.jumpSelection = select;
  page.goTo = (line, quote) => {
    const doc = source(),
      start = doc.start(Math.max(0, line - 1));
    const index = quote ? doc.text.indexOf(quote, start) : -1;
    const pos = index < 0 ? start : index;
    select({ from: pos, to: pos });
    editor?.revealLineAtTop(doc.position(pos).line);
  };
  page.findNext = (reverse) => editor?.run(reverse ? "findPrevious" : "findNext");
  page.focus = () => editor?.focus();
  page.dismissSelection = () => {
    if (composing) return;
    const sel = selections().at(-1);
    if (sel && (page.selection()?.text || selections().length > 1)) {
      editor?.setSelections([{ anchor: sel.head, head: sel.head }]);
      editor?.focus();
    } else if (writing()) run(() => changeMode(page, "read"));
  };
  function dispatch(tx: Transaction) {
    if (!editor || closed || !page.editable || composing) return;
    const doc = source();
    const value = apply(doc.text, tx.changes);
    if (value === doc.text) return;
    pending = { value, tx };
    editor.edit(edits(doc, tx.changes));
    editor.setSelections([new Lines(value).selection(tx.selection)]);
    editor.focus();
  }
  page.format = (kind, href) => {
    if (!editor || !writing()) return;
    const doc = source(),
      sel = selections().at(-1);
    const tx = format(doc, sel ? doc.span(sel) : (initial ?? { from: 0, to: 0 }), kind, href);
    if (tx) dispatch(tx);
  };
  function change(value: string) {
    oldHits = [];
    const known = pending?.value === value ? pending.tx : undefined;
    pending = undefined;
    edit(page, value, known?.changes);
  }
  function selection(next: EditorSelection[]) {
    // NSH sends the new selection before the click handler. Keep the prior
    // visual targets so a label that just exposed its source can be pressed.
    selectionAtPress = selections();
    oldHits = layout()?.hits ?? [];
    selections.set(next);
    const last = next.at(-1);
    if (last && (last.head.line < viewport().first || last.head.line > viewport().last)) {
      scrollWindow(Math.max(0, last.head.line - 45), last.head.line + 45);
      scheduleWindow();
    }
    page.selection.set(last ? source().selected(last) : null);
  }
  function press(event: EditorTextPressEvent) {
    if (!writing() || !editor || composing || event.clicks !== 1) return;
    const doc = source(),
      { offset, position, modifiers } = event,
      mod = modifiers.platform || modifiers.control;
    const line = position.line;
    const wasActive = activeRows(selectionAtPress, line, line).has(line);
    const targets = layout()?.hits ?? [];
    const hit =
      targets.find((h) => h.from <= offset && offset < h.to) ??
      targets.find((h) => h.to === offset && h.kind === "task") ??
      oldHits.find((h) => h.kind === "meta" && h.from <= offset && offset <= h.to);
    oldHits = [];
    if (!mod) {
      const notes = page.notes().filter((n) => n.from >= 0 && n.from <= offset && offset < n.to);
      if (notes.length > 1) {
        Menu.popup(
          notes.map((note) => ({
            label: (note.comment || note.quote).slice(0, 80),
            onSelect: () => {
              select(note);
              setTab("notes");
            },
          })),
          event.pagePosition
        );
        return;
      }
      if (notes.length) {
        select(notes[0]!);
        setTab("notes");
        return;
      }
    }
    if (!hit || modifiers.shift || modifiers.alt) return;
    if (hit.kind === "meta") {
      editor.unfold(0);
      select({ from: doc.start(1), to: doc.start(1) });
    } else if (hit.kind === "task" && !wasActive) {
      const from = Number(hit.target);
      if (!/^[ xX]$/.test(doc.text[from] ?? "")) return;
      const text = doc.text[from] === " " ? "x" : " ";
      const restore = selectionAtPress.at(-1);
      dispatch({
        changes: [{ from, to: from + 1, text }],
        selection: restore ? doc.span(restore) : { from: hit.to, to: hit.to },
      });
    } else if (hit.kind === "wiki" && mod) run(() => openWiki(page, hit.target));
    else if (hit.kind === "link" && (!wasActive || mod)) run(() => link(page, hit.target));
  }
  function attach(ref: EditorRef) {
    editor = ref;
    const doc = source();
    const top = Math.min(page.topLine, doc.last);
    const pos = writing()
      ? initialCursor(doc.text, { pos: doc.start(top), atTop: top === 0, delta: 0, ratio: 0 })
      : doc.start(top);
    initial = page.pendingSelection ?? { from: pos, to: pos };
    const transaction = page.pendingFormat;
    page.pendingSelection = undefined;
    page.pendingFormat = undefined;
    const sel = doc.selection(initial);
    selections.set([sel]);
    scrollWindow(top, top + 60);
    ref.setSelections([sel]);
    if (top > 0) ref.revealLineAtTop(top);
    if (transaction) dispatch(transaction);
    scheduleWindow();
  }
  effect(() => {
    const doc = source(),
      rows = activeLines();
    const end = writing() ? doc.metaEnd : -1;
    const show = end > 0 && rows.length > 0 && !rows.some((s) => Math.min(s.anchor.line, s.head.line) <= end);
    if (!editor) return;
    if (show && lastFold !== end) {
      editor.foldRange({ startLine: 0, endLine: end });
      lastFold = end;
    } else if (!show && lastFold !== -1) {
      editor.unfold(0);
      lastFold = -1;
    }
  });
  cleanup(() => {
    closed = true;
    page.selectionBox.set(null);
    page.goTo = undefined;
    page.focus = undefined;
    page.capturePosition = undefined;
    page.findNext = undefined;
    page.format = undefined;
    page.jumpSelection = undefined;
    page.dismissSelection = undefined;
  });
  function image(block: EditorBlock) {
    const asset = layout()?.images.get(block.id);
    if (!asset) return <View />;
    return (
      <View class="flex-1">
        <EditorImage
          page={page}
          src={asset.src}
          alt={asset.alt}
          onPress={() => {
            const pos = source().start(asset.line);
            select({ from: pos, to: pos });
          }}
        />
      </View>
    );
  }
  return (
    <View class="flex-1">
      <If when={writing()}>
        <View class="flex-row items-center gap-1 border-b border-border px-2 py-1">
          <SelectionTools page={page} />
          <Spacer />
          <If when={!split() && windowSize().width >= 940}>
            <Action
              id="preview-side"
              small
              active={parallel()}
              title={t("实时预览", "Live preview")}
              icon="Columns2"
              onPress={() => side.update((x) => !x)}
            />
          </If>
        </View>
      </If>
      <View
        class="flex-1 flex-row"
        style={{
          width: "100%",
          alignSelf: "center",
          maxWidth: writing() && !parallel() ? measure() + 64 : undefined,
          paddingHorizontal: writing() ? 24 : 0,
          paddingVertical: writing() ? 16 : 0,
        }}
      >
        <Editor
          testID="editor"
          accessibilityLabel={page.name}
          ref={attach}
          defaultValue={page.buffer.text}
          language={page.name}
          class="flex-1 bg-background"
          classes={{ activeLine: "bg-muted", selection: "bg-accent" }}
          readOnly={!page.editable}
          highlighting={page.data.stat.ext !== ".txt"}
          autoFocus={writing()}
          lineNumbers={!writing()}
          softWrap={wrap()}
          fontFamily={writing() ? "Helvetica Neue" : "Menlo"}
          fontSize={size()}
          lineHeight={Math.ceil(size() * (writing() ? 1.7 : 1.5))}
          folding={true}
          foldRanges={writing() ? [] : null}
          autoClose={!writing()}
          indentGuides={!writing()}
          autoIndent={!writing()}
          gutterDecorationsWidth={writing() && page.notes().some((n) => !!n.comment) ? 3 : 0}
          decorations={layout()?.decorations ?? []}
          blocks={layout()?.blocks ?? []}
          renderBlock={image}
          onFocus={() => focused.set(true)}
          onBlur={() => focused.set(false)}
          onCompositionChange={(e) => {
            composing = e.composing;
          }}
          onTextPress={press}
          onScroll={(e) => {
            // NSH also reports a scroll when only the viewport size
            // changed (e.g. a toast closed), even at an unchanged offset.
            if (scrollX !== e.offset.x || scrollY !== e.offset.y) page.selectionBox.set(null);
            scrollX = e.offset.x;
            scrollY = e.offset.y;
            const total = e.contentSize.height - e.size.height;
            page.scrollRatio = total > 0 ? Math.max(0, Math.min(1, e.offset.y / total)) : 0;
            scheduleWindow();
          }}
          onLayout={scheduleWindow}
          search={searchable()}
          onSearchChange={({ result }) => {
            page.count.set(result.count);
            page.index.set(result.current ?? -1);
          }}
          onFindWithSelection={({ query }) => {
            page.query.set(query);
            page.find.set(true);
          }}
          onChange={(e) => change(e.value)}
          onSelectionChange={(e) => selection(e.selections)}
        />
        <If when={parallel()}>
          <List
            class="flex-1 border-l border-border"
            each={markdownParts(live())}
            keyExtractor={(part) => String(part.offset)}
            estimatedItemSize={400}
          >
            {(part) => (
              <View class="px-5 py-3">
                <Article page={page} part={part()} />
              </View>
            )}
          </List>
        </If>
      </View>
      <View class="h-8 flex-row items-center gap-2 border-t border-border px-3">
        <Hint
          text={
            page.editable
              ? page.saving()
                ? t("保存中…", "Saving…")
                : page.dirty()
                  ? t("未保存", "Unsaved")
                  : t("已保存至本地", "Saved locally")
              : t("只读", "Read only")
          }
        />
        <Spacer />
        <If when={!writing()}>
          <Hint
            text={
              (page.data.stat.ext.replace(/^\./, "").toUpperCase() || t("文本", "Text")) +
              " · " +
              source().starts.length +
              t(" 行", " lines")
            }
          />
          <Action
            small
            compact
            id="copy-source"
            icon="Copy"
            title={t("复制源码", "Copy source")}
            onPress={async () => {
              await Clipboard.writeText(page.buffer.text);
              notify(t("源码已复制", "Source copied"));
            }}
          />
        </If>
        <If when={page.selection()}>{(s) => <Hint text={t("行 ", "Ln ") + s().fromLine} />}</If>
        <Action
          small
          compact
          id="wrap"
          icon="TextWrap"
          title={t("折行", "Wrap")}
          active={wrap()}
          onPress={() => wrap.update((v) => !v)}
        />
      </View>
    </View>
  );
}
