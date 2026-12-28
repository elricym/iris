import { cleanup, computed, effect, List, signal, View, windowSize } from "nsh";
import { Editor, type EditorRef, type EditorSelection } from "nsh/base";
import { Article, measure } from "./reader";
import { markdownParts } from "./markdown";
import { settings, t } from "./preferences";
import { Action, Field, Hint, Spacer } from "./ui";
import { edit, prompt, setTab, split, type Page } from "./workbench";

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

function lineStart(text: string, line: number) {
  let offset = 0;
  for (let i = 0; i < line; i++) {
    const at = text.indexOf("\n", offset);
    if (at < 0) return text.length;
    offset = at + 1;
  }
  return offset;
}
export function SourceEditor(p: { page: Page }) {
  const page = p.page;
  let editor: EditorRef | undefined;
  const markdown = page.data.stat.kind === "markdown";
  const writing = () => markdown && page.mode() === "edit";
  const preview = signal(false);
  const wrap = signal(markdown);
  const live = signal(page.buffer.text);
  const size = () => (writing() ? settings().proseSize : settings().codeSize);
  const searchable = computed(() => (page.find() && page.query() ? { query: page.query() } : null));
  effect(() => {
    if (!preview()) return;
    page.change();
    const timer = setTimeout(() => live.set(page.buffer.text), 120);
    return () => clearTimeout(timer);
  });
  page.goTo = (line) => editor?.goToLine(Math.max(0, line - 1));
  page.findNext = (reverse) => editor?.run(reverse ? "findPrevious" : "findNext");
  page.focus = () => editor?.focus();
  cleanup(() => {
    page.goTo = undefined;
    page.findNext = undefined;
    page.focus = undefined;
  });
  function selection(value?: EditorSelection) {
    if (!value) return;
    const { anchor: a, head: b } = value;
    const [from, to] = a.line < b.line || (a.line === b.line && a.column <= b.column) ? [a, b] : [b, a];
    let start = 0,
      text = "";
    if (from.line !== to.line || from.column !== to.column) {
      const src = page.buffer.text;
      start = lineStart(src, from.line) + from.column;
      text = src.slice(start, lineStart(src, to.line) + to.column);
    }
    page.selection.set({
      start,
      text,
      fromLine: from.line + 1,
      toLine: Math.max(from.line + 1, to.line + (to.column ? 1 : 0)),
    });
  }
  async function format(start: string, end = "") {
    if (!editor || !page.editable) return;
    const before = await editor.selectedText();
    editor.insert(start + before + end);
    editor.focus();
  }
  return (
    <View class="flex-1">
      <If when={writing()}>
        <View class="flex-row items-center gap-1 border-b border-border px-3 py-1">
          <Action small title="H1" onPress={() => format("# ")} />
          <Action small title="H2" onPress={() => format("## ")} />
          <Action small title="B" onPress={() => format("**", "**")} />
          <Action small title="I" onPress={() => format("*", "*")} />
          <Action small icon="Code2" compact title={t("行内代码", "Inline code")} onPress={() => format("`", "`")} />
          <Action
            small
            icon="Link2"
            compact
            title={t("链接", "Link")}
            onPress={() =>
              prompt.set({
                title: t("插入链接", "Insert link"),
                action: t("插入", "Insert"),
                field: "https://",
                submit: (url) => format("[", "](" + url + ")"),
              })
            }
          />
          <Action small icon="List" compact title={t("列表", "List")} onPress={() => format("- ")} />
          <Spacer />
          <If when={!split() && windowSize().width >= 940}>
            <Action
              small
              active={preview()}
              title={t("实时预览", "Live preview")}
              icon="Columns2"
              onPress={() => preview.update((x) => !x)}
            />
          </If>
        </View>
      </If>
      <View
        class="flex-1 flex-row"
        style={{
          width: "100%",
          alignSelf: "center",
          maxWidth: writing() && !preview() ? measure() + 64 : undefined,
          paddingHorizontal: writing() ? 24 : 0,
          paddingVertical: writing() ? 16 : 0,
        }}
      >
        <Editor
          testID="editor"
          ref={(node) => {
            editor = node;
          }}
          defaultValue={page.buffer.text}
          language={page.name}
          class="flex-1 bg-background"
          classes={{ activeLine: "bg-muted", selection: "bg-accent" }}
          readOnly={!page.editable}
          highlighting={page.data.stat.ext !== ".txt"}
          autoFocus={writing()}
          lineNumbers={!writing()}
          softWrap={wrap()}
          fontSize={size()}
          lineHeight={Math.ceil(size() * (writing() ? 1.7 : 1.5))}
          folding={!writing()}
          autoClose={!writing()}
          indentGuides={!writing()}
          autoIndent={!writing()}
          search={searchable()}
          onSearchChange={({ result }) => {
            page.count.set(result.count);
            page.index.set(result.current ?? 0);
          }}
          onFindWithSelection={({ query }) => {
            page.query.set(query);
            page.find.set(true);
          }}
          onChange={(e) => edit(page, e.value)}
          onSelectionChange={(e) => selection(e.selections.at(-1))}
        />
        <If when={preview() && !split() && windowSize().width >= 940}>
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
        <If when={page.selection()?.text && markdown}>
          <Action small title={t("批注", "Annotate")} onPress={() => setTab("notes")} />
        </If>
        <If when={page.selection()}>{(s) => <Hint text={t("行 ", "Ln ") + s().fromLine} />}</If>
        <Action small title={t("折行", "Wrap")} active={wrap()} onPress={() => wrap.update((v) => !v)} />
      </View>
    </View>
  );
}
