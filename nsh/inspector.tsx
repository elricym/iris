import { computed, PanResponder, Scroll, signal, Text, token, View, windowSize } from "nsh";
import { TitleBar } from "nsh/base";
import { anchor, locate } from "../src/lib/annotationAnchor";
import { clampRightPanelWidth } from "../src/lib/rightPanel";
import type { Annotation } from "../src/mygo";
import { panelWidth, saveWidth, t } from "./preferences";
import { swatches } from "./livePreview";
import { Action, Field, Hint, Row, Spacer } from "./ui";
import { outline } from "./markdown";
import { AgentPanel } from "./agents";
import { History, initGit, Review } from "./revisions";
import {
  choosePage,
  writeNotes,
  current,
  pages,
  prompt,
  repo,
  root,
  setTab,
  sidebar,
  split,
  stream,
  tab,
  type Page,
  type Tab,
} from "./workbench";

function Outline() {
  const query = signal("");
  const docs = () => (stream() ? pages() : current() ? [current()!] : []);
  const entries = computed(() =>
    docs().map((page) => {
      page.change();
      return { page, heads: outline(page.buffer.text, page.path, page.data.stat.kind === "markdown") };
    })
  );
  return (
    <View class="flex-1 gap-2 p-3">
      <Field id="outline-search" state={query} placeholder={t("筛选大纲", "Filter outline")} />
      <Scroll class="flex-1">
        <Each of={entries()}>
          {(entry) => (
            <>
              <If when={stream()}>
                <Row
                  icon="BookOpenText"
                  title={entry().page.name}
                  selected={current() === entry().page}
                  onPress={() => {
                    choosePage(pages().indexOf(entry().page));
                    entry().page.goTo?.(1);
                  }}
                />
              </If>
              <If when={!entry().heads.length}>
                <Hint text={t("暂无大纲", "No outline")} />
              </If>
              <Each
                of={entry()
                  .heads.filter((h) => h.text.toLowerCase().includes(query().toLowerCase()))
                  .slice(0, 500)}
              >
                {(h) => (
                  <View style={{ paddingLeft: Math.max(0, h().level - 1) * 12 }}>
                    <Row
                      title={h().text}
                      suffix={String(h().lineNumber)}
                      id={"heading-" + h().lineNumber}
                      onPress={() => {
                        choosePage(pages().indexOf(entry().page));
                        entry().page.goTo?.(h().lineNumber, h().text);
                      }}
                    />
                  </View>
                )}
              </Each>
            </>
          )}
        </Each>
      </Scroll>
    </View>
  );
}

function Notes(p: { page: Page }) {
  const page = p.page;
  const comment = signal("");
  const color = signal("yellow");
  const pending = signal(false);
  const selection = () => page.selection();
  async function add() {
    const range = selection();
    if (!range?.text || pending() || !page.notesReady()) return;
    const doc = page.buffer.text;
    if (doc.slice(range.start, range.start + range.text.length) !== range.text)
      throw new Error(t("请在源码中重新选择该段文字", "Select the passage again in Source"));
    const previous = page.notes().find((n) => n.from === range.start && n.to === range.start + range.text.length);
    const note: Annotation = {
      id: previous?.id ?? "nsh-" + Date.now(),
      createdAt: previous?.createdAt ?? new Date().toISOString(),
      comment: comment().trim() || previous?.comment || "",
      color: previous?.color ?? color(),
      ...anchor(doc, { from: range.start, to: range.start + range.text.length }),
    };
    pending.set(true);
    try {
      await writeNotes(page, [note, ...page.notes().filter((n) => n.id !== note.id)]);
      comment.set("");
    } finally {
      pending.set(false);
    }
  }

  return (
    <Scroll class="flex-1" contentClass="gap-3 p-3">
      <If
        when={page.dir && page.data.stat.kind === "markdown"}
        else={<Hint text={t("本地 Markdown 支持批注", "Notes are available for local Markdown")} />}
      >
        <If
          when={selection()?.text}
          else={<Hint text={t("在正文中选择一段文字添加批注", "Select a passage to add a note")} />}
        >
          <Text class="text-[13px] text-secondary-foreground" style={{ numberOfLines: 3 }}>
            {selection()?.text}
          </Text>
          <Field id="note-input" state={comment} placeholder={t("写下批注…", "Add a note…")} lines={3} />
          <View class="flex-row items-center gap-1.5">
            <Each of={Object.entries(swatches)}>
              {(entry) => (
                <View
                  role="button"
                  focusable
                  accessibilityLabel={entry()[0]}
                  class="h-6 w-6 items-center justify-center rounded-lg focus-visible:bg-accent"
                  style={{ backgroundColor: color() === entry()[0] ? token("accent") : "transparent" }}
                  onPress={() => color.set(entry()[0])}
                >
                  <View class="h-3.5 w-3.5 rounded-full" style={{ backgroundColor: entry()[1] }} />
                </View>
              )}
            </Each>
            <Spacer />
            <Action
              id="add-note"
              primary
              small
              title={t("保存批注", "Save note")}
              disabled={pending() || !page.notesReady()}
              onPress={add}
            />
          </View>
        </If>
        <Each of={page.notes()} key={(note) => note.id}>
          {(note) => (
            <View class="gap-2 rounded-lg bg-background p-3">
              <View
                class="flex-row items-start gap-2 rounded-md focus-visible:bg-accent"
                role="button"
                focusable
                onPress={() => {
                  const resolved = locate(page.buffer.text, note());
                  if (resolved.from >= 0 && page.jumpSelection) page.jumpSelection(resolved);
                  else if (resolved.from >= 0)
                    page.goTo?.(page.buffer.text.slice(0, resolved.from).split("\n").length, resolved.quote);
                }}
              >
                <View
                  class="mt-1.5 h-2 w-2 rounded-full"
                  style={{ backgroundColor: swatches[note().color as keyof typeof swatches] }}
                />
                <View class="flex-1">
                  <If when={note().from < 0}>
                    <Hint text={t("原文已更改，无法定位", "Passage no longer found")} />
                  </If>
                  <Hint text={note().quote} />
                </View>
              </View>
              <Text class="text-[13px] text-foreground">{note().comment}</Text>
              <View class="flex-row items-center gap-1">
                <Hint text={note().createdAt.slice(0, 10)} />
                <Spacer />
                <Action
                  small
                  compact
                  title={t("编辑批注", "Edit note")}
                  icon="Pencil"
                  onPress={() =>
                    prompt.set({
                      title: t("编辑批注", "Edit note"),
                      field: t("内容", "Text"),
                      action: t("保存", "Save"),
                      initial: note().comment,
                      submit: (text) =>
                        writeNotes(
                          page,
                          page.notes().map((n) => (n.id === note().id ? { ...n, comment: text } : n))
                        ),
                    })
                  }
                />
                <Action
                  small
                  compact
                  title={t("删除批注", "Delete note")}
                  icon="Trash2"
                  danger
                  onPress={() =>
                    prompt.set({
                      title: t("删除这条批注？", "Delete this note?"),
                      action: t("删除", "Delete"),
                      danger: true,
                      submit: () =>
                        writeNotes(
                          page,
                          page.notes().filter((n) => n.id !== note().id)
                        ),
                    })
                  }
                />
              </View>
            </View>
          )}
        </Each>
      </If>
    </Scroll>
  );
}
const tabs: Tab[] = ["ai", "review", "history", "outline", "notes"];
const label = (name: Tab) =>
  ({
    ai: "AI",
    review: t("提交", "Review"),
    history: t("历史", "History"),
    outline: t("大纲", "Outline"),
    notes: t("批注", "Notes"),
  })[name];
export function Inspector() {
  const width = () => clampRightPanelWidth(panelWidth(), windowSize().width - (sidebar().open ? 246 : 0), split());
  let initial = 0;
  const resize = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderGrant: () => {
      initial = width();
    },
    onPanResponderMove: (_, g) => panelWidth.set(Math.round(Math.max(280, Math.min(600, initial - g.dx)))),
    onPanResponderRelease: () => saveWidth(panelWidth()),
  });
  return (
    <View class="flex-row border-l border-border bg-muted" style={{ width: width() }}>
      <View class="w-1 hover:bg-accent" {...resize.panHandlers} />
      <View class="flex-1">
        <TitleBar class="h-12 items-center justify-between border-b border-border px-1">
          <Each of={tabs}>
            {(name) => (
              <Action
                id={"tab-" + name()}
                small
                title={label(name())}
                active={tab() === name()}
                onPress={() => setTab(name())}
              />
            )}
          </Each>
          <Action
            id="close-panel"
            small
            compact
            icon="X"
            title={t("关闭面板", "Close panel")}
            onPress={() => {
              setTab(null);
              current()?.focus?.();
            }}
          />
        </TitleBar>
        <If when={tab() === "ai"}>
          <AgentPanel />
        </If>
        <If when={tab() === "review" || tab() === "history"}>
          <If
            when={repo()?.isGitRepo}
            else={
              <View class="gap-3 p-4">
                <Hint text={t("提交和历史需要使用 Git", "Commit and history require Git")} />
                <If when={repo()}>
                  <Action primary title={t("在本地初始化 Git", "Initialize Git locally")} onPress={initGit} />
                </If>
              </View>
            }
          >
            <Each of={[root()]}>
              {() => (
                <If when={tab() === "review"} else={<History />}>
                  <Review />
                </If>
              )}
            </Each>
          </If>
        </If>
        <If when={tab() === "outline"}>
          <Outline />
        </If>
        <If when={tab() === "notes"}>
          <Each of={current() ? [current()!] : []} key={(page) => page.id}>
            {(page) => <Notes page={page()} />}
          </Each>
        </If>
        <If when={!current() && (tab() === "notes" || tab() === "outline")}>
          <View class="p-4">
            <Hint text={t("请选择文档", "Choose a document")} />
          </View>
        </If>
      </View>
    </View>
  );
}
