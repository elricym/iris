import { importDialog } from "./sources";
import { Clipboard, cleanup, List, Text, token, View, windowSize, type ListRef } from "nsh";
import { TitleBar } from "nsh/base";
import { continuousDocKind, docOrdinal } from "../src/lib/fileSelection";
import { markdownParts, type Part } from "./markdown";
import { Action, Hint, Icon, Spacer } from "./ui";
import { t } from "./preferences";
import { call } from "./service";
import { Reader, Article, measure } from "./reader";
import { SelectionTools } from "./selectionTools";
import { SourceEditor, FindBar } from "./editor";
import { Preview } from "./viewer";
import {
  bookmark,
  changeMode,
  choosePage,
  closePane,
  current,
  failure,
  fileOrder,
  focused,
  isBookmarked,
  mainStatus,
  notify,
  openFile,
  pages,
  prompt,
  readTogether,
  refreshTree,
  repo,
  root,
  run,
  save,
  selected,
  setTab,
  sheet,
  sidebar,
  split,
  stream,
  tab,
  task,
  toggleBookmark,
  toggleSidebar,
  type Page,
} from "./workbench";

export function toggleFind() {
  const page = current();
  if (page) {
    const value = page.selection()?.visible ?? page.selection()?.text ?? "";
    if (value.trim() && !value.includes("\n") && value.length <= 120) page.query.set(value);
    page.find.set(true);
  }
}
function Toolbar() {
  const small = () => windowSize().width - (sidebar().open ? 246 : 0) - (tab() ? 336 : 0) < 650;
  function addSplit() {
    if (split()) return closePane(1 - focused());
    const path = fileOrder().find((path) => path !== current()?.path);
    if (path) return openFile(path, true);
  }
  return (
    <TitleBar class="h-12 items-center gap-1 border-b border-border px-3">
      <If when={!sidebar().open || !repo()}>
        <Action
          icon={repo() ? "PanelLeft" : "FolderOpen"}
          id="sidebar-open"
          compact
          title={t("打开侧栏", "Open sidebar")}
          onPress={() => (repo() ? toggleSidebar() : sheet.set("projects"))}
        />
      </If>
      <If when={stream()}>
        <Hint text={String(selected().length) + t(" 篇", " docs")} />
      </If>
      <Text class="flex-1 px-1 text-[13px] font-medium text-secondary-foreground" style={{ numberOfLines: 1 }}>
        {task()?.title ? task()!.title + "  /  " : ""}
        {current()?.name ?? repo()?.name ?? "Iris"}
      </Text>
      <If when={current()}>
        {(page) => (
          <>
            <If when={!stream() && (!!page().data.version || !!page().data.text)}>
              <If when={page().data.stat.kind !== "code"}>
                <Action
                  id="read"
                  active={page().mode() === "read"}
                  compact={small()}
                  title={t("阅读", "Read")}
                  icon="BookOpen"
                  onPress={() => changeMode(page(), "read")}
                />
              </If>
              <If when={page().data.stat.kind === "markdown" && page().editable}>
                <Action
                  id="edit"
                  active={page().mode() === "edit"}
                  compact={small()}
                  title={t("编辑", "Edit")}
                  icon="Pencil"
                  onPress={() => changeMode(page(), "edit")}
                />
              </If>
              <If when={page().data.stat.kind !== "code"}>
                <Action
                  id="source"
                  title={t("源码", "Source")}
                  icon="Code2"
                  compact
                  active={page().mode() === "source"}
                  onPress={() => changeMode(page(), "source")}
                />
              </If>
              <Action id="find" title={t("文内查找", "Find")} icon="Search" compact onPress={toggleFind} />
            </If>
            <If when={repo() && (page().source || page().dir === root())}>
              <Action
                id="bookmark"
                icon={isBookmarked(page()) ? "BookmarkCheck" : "Bookmark"}
                compact
                title={isBookmarked(page()) ? t("取消收藏", "Unbookmark") : t("收藏", "Bookmark")}
                active={isBookmarked(page())}
                onPress={() => toggleBookmark(bookmark(page()))}
              />
            </If>
            <If
              when={stream()}
              else={
                <If when={fileOrder().length > 1 && !page().source}>
                  <Action
                    id="split"
                    icon="Columns2"
                    compact
                    active={split()}
                    title={t("分屏", "Split")}
                    onPress={addSplit}
                  />
                </If>
              }
            >
              <Action
                id="end-stream"
                title={t("退出连贯阅读", "Exit stream")}
                icon="X"
                onPress={() => openFile(page().path)}
              />
            </If>
            <If when={page().source}>
              <Action icon="FolderPlus" title={t("导入", "Import")} onPress={() => importDialog()} />
            </If>
          </>
        )}
      </If>
      <If when={repo()?.isGitRepo && !task() && (mainStatus()?.dirty || mainStatus()?.unpushedCount)}>
        <Action
          id="review-main"
          title={t("提交", "Review")}
          compact={small()}
          active
          icon="GitCommitHorizontal"
          onPress={() => setTab("review")}
        />
      </If>
      <If when={!small() && repo()?.isGitRepo}>
        <Action
          id="history-open"
          compact
          icon="History"
          title={t("历史", "History")}
          onPress={() => setTab("history")}
        />
        <Action id="ai-open" icon="Bot" title="AI" onPress={() => setTab("ai")} />
      </If>
      <Action
        compact
        id="panel"
        title={t("侧边面板", "Inspector")}
        icon="PanelRight"
        active={!!tab()}
        onPress={() => setTab(tab() ? null : "outline")}
      />
    </TitleBar>
  );
}
function Conflict(p: { page: Page }) {
  return (
    <View class="gap-2 border-b border-border bg-muted p-3">
      <Text class="text-[13px] text-destructive">{p.page.error()}</Text>
      <View class="flex-row items-center">
        <Action title={t("重试", "Retry")} onPress={() => save(p.page)} />
        <Action title={t("复制内容", "Copy edits")} onPress={() => Clipboard.writeText(p.page.buffer.content)} />
        <Action
          title={t("另存", "Save a copy")}
          onPress={() => {
            const page = p.page;
            prompt.set({
              title: t("另存到同一工作区", "Save in this workspace"),
              field: t("新文件名", "New filename"),
              action: t("另存", "Save a copy"),
              submit: async (name) => {
                const path = await call("createFile", page.dir, name, page.buffer.content);
                notify(path);
                await refreshTree();
              },
            });
          }}
        />
        <Action
          danger
          title={t("放弃编辑", "Discard edits")}
          onPress={() => {
            const page = p.page;
            prompt.set({
              title: t("放弃当前未保存的更改？", "Discard unsaved edits?"),
              detail: page.path,
              action: t("放弃并重新加载", "Discard and reload"),
              danger: true,
              submit: async () => {
                page.buffer.discard();
                page.error.set("");
                failure.set("");
                await openFile(page.path);
              },
            });
          }}
        />
      </View>
    </View>
  );
}
function Pane(p: { page: Page; index: number }) {
  const page = p.page;
  const canShow = () => !!page.data.version || (page.source && page.data.text != null);
  return (
    <View
      class="flex-1"
      style={{ borderLeftWidth: p.index ? 1 : 0, borderColor: token("border") }}
      onFocusIn={() => choosePage(p.index)}
      onMouseUp={() => choosePage(p.index)}
      onDrop={(e) => {
        if (typeof e.value === "string" && fileOrder().includes(e.value)) run(() => openFile(e.value as string, true));
      }}
    >
      <If when={split()}>
        <View
          class="h-8 flex-row items-center gap-1 border-b border-border px-2"
          onPress={() => choosePage(p.index)}
          style={{ backgroundColor: focused() === p.index ? token("muted") : token("background") }}
        >
          <Icon name="FileText" size={13} />
          <Text class="flex-1 text-xs text-secondary-foreground" style={{ numberOfLines: 1 }}>
            {page.name}
          </Text>
          <Action title={t("关闭分屏", "Close pane")} icon="X" small compact onPress={() => closePane(p.index)} />
        </View>
      </If>
      <If when={page.error()}>
        <Conflict page={page} />
      </If>
      <If when={page.mode() === "read" && !page.source && !!page.selection()?.text && current() === page}>
        <View class="h-9 flex-row items-center border-b border-border px-2">
          <SelectionTools page={page} reader />
        </View>
      </If>
      <If when={page.find()}>
        <FindBar page={page} />
      </If>
      <If
        when={page.mode() !== "read" && canShow()}
        else={
          <If when={page.data.stat.kind === "markdown" && canShow()} else={<Preview page={page} />}>
            <Reader page={page} />
          </If>
        }
      >
        <SourceEditor page={page} />
      </If>
    </View>
  );
}

interface Section {
  page: Page;
  index: number;
  part: Part;
  first: boolean;
}
function Continuous() {
  let list: ListRef | undefined;
  function build(docs: Page[]) {
    const result: Section[] = [];
    docs.forEach((page, index) => {
      const blocks =
        page.data.stat.kind === "markdown"
          ? markdownParts(page.buffer.text)
          : [{ line: 1, text: page.buffer.text, offset: 0 }];
      blocks.forEach((part, i) => result.push({ page, index, part, first: i === 0 }));
      page.goTo = (line) => {
        const target = result.findLastIndex((s) => s.page === page && s.part.line <= line);
        list?.scrollToIndex({ index: Math.max(0, target), viewPosition: 0, animated: false });
      };
    });
    return result;
  }
  const sections = build(pages());
  cleanup(() => {
    for (const section of sections) section.page.goTo = undefined;
  });
  return (
    <List
      class="flex-1"
      each={sections}
      estimatedItemSize={560}
      keyExtractor={(s) => s.page.id + "-" + s.part.offset}
      ref={(ref) => {
        list = ref;
      }}
      onViewableItemsChange={(e) => {
        if (e.viewableItems.length) choosePage(e.viewableItems[0]!.item.index);
      }}
    >
      {(section) => (
        <View class="w-full self-center gap-4 px-8 py-4" style={{ maxWidth: measure() + 64 }}>
          <If when={section().first}>
            <View class="flex-row items-center gap-2 border-b border-border pb-2">
              <Hint text={docOrdinal(section().index)} />
              <Action title={section().page.name} onPress={() => openFile(section().page.path)} />
              <Spacer />
              <Action
                icon="X"
                title={t("移出", "Remove")}
                compact
                onPress={() => readTogether(selected().filter((x) => x !== section().page.path))}
              />
            </View>
          </If>
          <If
            when={section().page.error() || continuousDocKind(section().page.data.stat, 1048576) === "card"}
            else={
              <If
                when={section().page.data.stat.kind === "markdown"}
                else={
                  <If
                    when={continuousDocKind(section().page.data.stat, 1048576) === "text"}
                    else={
                      <View class="h-[400px]">
                        <Preview page={section().page} />
                      </View>
                    }
                  >
                    <View selectable>
                      <Text class="font-mono text-[13px] text-foreground">{section().part.text}</Text>
                    </View>
                  </If>
                }
              >
                <Article page={section().page} part={section().part} />
              </If>
            }
          >
            <Hint text={section().page.error() || t("点击标题单独打开大文件", "Open this large file on its own")} />
          </If>
        </View>
      )}
    </List>
  );
}
export function Documents() {
  return (
    <View class="flex-1">
      <Toolbar />
      <If
        when={pages().length}
        else={
          <View class="flex-1 items-center justify-center gap-3">
            <Icon name="BookOpen" size={40} />
            <Hint text={t("从文件树选择文档", "Choose a file from the sidebar")} />
          </View>
        }
      >
        <If
          when={stream()}
          else={
            <View class="flex-1 flex-row">
              <Each of={pages()} key={(p) => p.id}>
                {(page, index) => <Pane page={page()} index={index()} />}
              </Each>
            </View>
          }
        >
          {/* Rebuild the stream only when its set of documents changes. */}
          {pages().length && <Continuous />}
        </If>
      </If>
    </View>
  );
}
