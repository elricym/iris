import { Clipboard, computed, effect, Overlay, signal, View, windowSize } from "nsh";
import { Menu } from "nsh/desktop";
import { anchor } from "../src/lib/annotationAnchor";
import { blocks, blockAt, format, Lines, marked, type Format } from "./editorModel";
import { swatches } from "./livePreview";
import { t } from "./preferences";
import { Action, type Glyph } from "./ui";
import {
  changeMode,
  current,
  notify,
  prompt,
  repo,
  run,
  setTab,
  sheet,
  stream,
  writeNotes,
  type Page,
} from "./workbench";
import { quotedPassage } from "./agents";
import { historyScope } from "./revisions";

const color = signal<keyof typeof swatches>("yellow");
function selectionSpan(page: Page) {
  const s = page.selection();
  if (!s || page.buffer.text.slice(s.start, s.start + s.text.length) !== s.text) return;
  return { from: s.start, to: s.start + s.text.length };
}

export function formatPage(page: Page, kind: Format, href = "") {
  if (!page.editable || stream() || page.data.stat.kind !== "markdown" || current() !== page) return;
  if (kind === "link" && !href) {
    const prior = page.selection(),
      version = page.change();
    prompt.set({
      title: t("插入链接", "Insert link"),
      action: t("插入", "Insert"),
      field: "https://",
      submit: (url) => {
        if (
          current() !== page ||
          version !== page.change() ||
          prior?.start !== page.selection()?.start ||
          prior?.text !== page.selection()?.text
        )
          throw Error(t("选区已更改，请重新选择", "Selection changed. Select the text again."));
        if (/[\r\n\0]/.test(url) || /^(?!https?:|mailto:|file:)[a-z][\w+.-]*:/i.test(url))
          throw Error(t("不支持的链接", "Unsupported link"));
        formatPage(page, kind, url);
      },
    });
    return;
  }
  if (page.mode() !== "read") return page.format?.(kind, href);
  const span = selectionSpan(page);
  if (!span) return;
  const tx = format(new Lines(page.buffer.text), span, kind, href);
  if (tx) run(() => changeMode(page, "edit", span, tx));
}

/** Use the same tools in both native text surfaces. Anchors are always
 * root coordinates, independent of split pane offsets and scroll position. */
export function SelectionPopup() {
  const active = computed(() => {
    const page = current();
    if (!page || page.source || page.data.stat.kind !== "markdown" || page.find() || sheet() || prompt()) return null;
    return page.selection()?.text.trim() && page.selectionBox() ? page : null;
  });
  return (
    <Each of={active() ? [active()!] : []} key={(page) => page.id}>
      {(item) => <FloatingTools page={item()} />}
    </Each>
  );
}

function FloatingTools(p: { page: Page }) {
  const page = p.page;
  const close = () => page.selectionBox.set(null);
  const reader = () => page.mode() === "read";
  // A resize invalidates the measured text coordinates. Wait for a fresh
  // selection rather than leaving controls on top of an unrelated line.
  const size = windowSize();
  effect(() => {
    const next = windowSize();
    if (next.width !== size.width || next.height !== size.height || page !== current()) close();
  });
  return (
    <Overlay
      anchor={page.selectionBox()}
      placement="top"
      align="center"
      offset={8}
      margin={10}
      onPressOutside={close}
      onCancel={close}
    >
      <View
        testID="selection-toolbar"
        class="flex-row items-center gap-0.5 rounded-xl border border-border bg-popover p-1"
        style={{ boxShadow: "0 4px 16px #23173c26" }}
      >
        <SelectionTools page={page} reader={reader()} floating />
      </View>
    </Overlay>
  );
}

export function SelectionTools(p: { page: Page; reader?: boolean; floating?: boolean }) {
  const page = p.page;
  const selection = () => page.selection();
  const chosen = () => p.floating && !!selection()?.text;
  const canFormat = () => page.editable && !stream() && page.mode() !== "source";
  const id = (kind: string) => (p.floating ? "" : "dock-") + "format-" + kind;
  const quote = () => selection()?.visible ?? selection()?.text ?? "";
  const span = () => selectionSpan(page);
  const exact = computed(() => {
    const s = span();
    return s ? page.notes().find((n) => n.from === s.from && n.to === s.to) : undefined;
  });
  const kind = () => {
    page.change();
    const position = selection()?.start ?? 0;
    const text = page.buffer.text;
    const start = position ? text.lastIndexOf("\n", position - 1) + 1 : 0;
    const end = text.indexOf("\n", position);
    return blockAt(text.slice(start, end < 0 ? undefined : end));
  };
  const classes: Record<(typeof blocks)[number], Glyph> = {
    body: "Pilcrow",
    h1: "Heading1",
    h2: "Heading2",
    h3: "Heading3",
    h4: "Heading4",
    quote: "Quote",
    bullet: "List",
    ordered: "ListOrdered",
    task: "ListTodo",
  };
  function paragraph() {
    const names = [
      t("正文", "Paragraph"),
      t("一级标题", "Heading 1"),
      t("二级标题", "Heading 2"),
      t("三级标题", "Heading 3"),
      t("四级标题", "Heading 4"),
      t("引用", "Quote"),
      t("无序列表", "Bullet list"),
      t("有序列表", "Numbered list"),
      t("任务列表", "Task list"),
    ];
    return Menu.popup(
      blocks.map((block, i) => ({
        label: names[i]!,
        checked: kind() === block,
        onSelect: () => formatPage(page, block),
      }))
    );
  }
  const saveMark = async (shade: keyof typeof swatches) => {
    const range = span();
    if (!range || range.from === range.to || !page.notesReady()) return;
    const note = exact();
    color.set(shade);
    const item = {
      id: note?.id ?? "nsh-" + Date.now(),
      createdAt: note?.createdAt ?? new Date().toISOString(),
      comment: note?.comment ?? "",
      color: shade,
      ...anchor(page.buffer.text, range),
    };
    await writeNotes(page, [item, ...page.notes().filter((n) => n.id !== item.id)]);
  };
  function palette() {
    const names = [t("黄色", "Yellow"), t("绿色", "Green"), t("蓝色", "Blue"), t("紫色", "Purple"), t("红色", "Red")];
    const items = (Object.keys(swatches) as (keyof typeof swatches)[]).map((shade, i) => ({
      label: names[i]!,
      checked: shade === (exact()?.color ?? color()),
      onSelect: () => run(() => saveMark(shade)),
    }));
    const old = exact();
    return Menu.popup([
      ...items,
      ...(old && !old.comment
        ? [
            {
              label: t("移除高亮", "Remove highlight"),
              onSelect: () =>
                run(() =>
                  writeNotes(
                    page,
                    page.notes().filter((n) => n.id !== old.id)
                  )
                ),
            },
          ]
        : []),
    ]);
  }
  const inline = [
    ["bold", "Bold", t("加粗", "Bold")],
    ["italic", "Italic", t("斜体", "Italic")],
    ["strike", "Strikethrough", t("删除线", "Strikethrough")],
    ["code", "Code2", t("行内代码", "Inline code")],
    ["link", "Link2", t("链接", "Link")],
  ] as const;
  const active = (key: (typeof inline)[number][0]) => {
    const s = span();
    return !!s && key !== "link" && marked(page.buffer.text, s, key);
  };
  return (
    <View class="flex-row items-center gap-0.5">
      <If when={canFormat()}>
        <Action
          id={id("block")}
          small
          compact
          icon={classes[kind()]}
          title={t("段落类型", "Paragraph style")}
          onPress={paragraph}
        />
        <Each of={inline}>
          {(item) => (
            <Action
              small
              compact
              id={id(item()[0])}
              icon={item()[1]}
              title={item()[2]}
              disabled={!!selection()?.text.includes("\n")}
              active={active(item()[0])}
              onPress={() => formatPage(page, item()[0])}
            />
          )}
        </Each>
      </If>
      <If when={chosen()}>
        <If when={canFormat()}>
          <View class="h-4 w-px bg-border mx-1" />
        </If>
        <Action
          small
          compact
          id="selection-copy"
          icon="Copy"
          title={t("复制", "Copy")}
          onPress={async () => {
            await Clipboard.writeText(quote());
            notify(t("已复制", "Copied"));
          }}
        />
        <If when={page.notesReady()}>
          <Action
            small
            compact
            id="selection-highlight"
            icon="Highlighter"
            title={t("高亮", "Highlight")}
            active={!!exact()}
            onPress={() => (exact() ? palette() : saveMark(color()))}
          />
          <Action
            small
            compact
            id="selection-palette"
            icon="ChevronDown"
            title={t("高亮颜色", "Highlight color")}
            onPress={palette}
          />
          <Action
            small
            compact
            id="selection-note"
            icon="MessageSquare"
            title={t("批注", "Annotate")}
            onPress={() => {
              page.selectionBox.set(null);
              setTab("notes");
            }}
          />
        </If>
        <If when={repo()?.isGitRepo && page.dir && !page.source}>
          <Action
            small
            compact
            id="selection-history"
            icon="History"
            title={t("选中行历史", "Line history")}
            onPress={() => {
              page.selectionBox.set(null);
              historyScope.set("line");
              setTab("history");
            }}
          />
          <Action
            small
            active
            id="selection-ai"
            icon="Bot"
            title={p.reader ? t("询问 AI", "Ask AI") : t("AI 编辑", "AI edit")}
            onPress={() => {
              const instruction = p.reader
                ? t("请解释选中的内容，保持文件不变。", "Explain this passage without modifying the file.")
                : t("请修订选中的内容。", "Please revise this passage.");
              page.selectionBox.set(null);
              quotedPassage.set({ pageID: page.id, text: quote(), instruction });
              setTab("ai");
            }}
          />
        </If>
        <If when={p.reader}>
          <Action
            small
            compact
            icon="X"
            title={t("取消选择", "Dismiss selection")}
            onPress={() => page.selection.set(null)}
          />
        </If>
      </If>
    </View>
  );
}
