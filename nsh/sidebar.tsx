import { computed, effect, List, Text, signal, token, View, type ListRef, type Modifiers } from "nsh";
import { TitleBar } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import type { FileNode, TaskInfo } from "../src/mygo";
import { collectFolderFiles } from "../src/lib/fileSelection";
import {
  dirSubtree,
  hidingDir,
  isDirExpanded,
  setDirsExpanded,
  toggleAllAction,
  toggleAllDirs,
} from "../src/lib/treeExpansion";
import type { SidebarSectionName } from "../src/lib/sidebarSections";
import { bookmarksChanged, plugins, reading, sections, t, toggleSection } from "./preferences";
import { call } from "./service";
import { Action, Icon, Spacer, Tip, type Glyph } from "./ui";
import {
  bookmark,
  createDraft,
  createEntry,
  current,
  drafts,
  drive,
  expansion,
  files,
  flush,
  mainStatus,
  notion,
  openFile,
  openSelection,
  openSource,
  overview,
  prompt,
  readTogether,
  refreshStatus,
  refreshTree,
  repo,
  root,
  run,
  runningTasks,
  selected,
  setTab,
  sheet,
  switchDraft,
  task,
  toggleBookmark,
  toggleSidebar,
  writable,
  type Source,
} from "./workbench";

type Item = {
  key: string;
  label: string;
  icon: Glyph;
  depth?: number;
  expanded?: boolean;
  count?: number;
  section?: SidebarSectionName;
  path?: string;
  draft?: TaskInfo;
  folder?: string;
  main?: boolean;
  menu?: () => (MenuItem | false)[];
  press: (modifiers: Modifiers) => unknown;
};
const fileIcon = (kind?: string): Glyph => {
  switch (kind) {
    case "markdown":
      return "FileText";
    case "image":
      return "FileImage";
    case "code":
      return "FileCode2";
    case "table":
      return "Table2";
    case "media":
      return "Film";
    default:
      return "File";
  }
};
function showOverview() {
  overview.set(true);
  run(refreshStatus);
}
function localRow(node: FileNode, depth: number): Item {
  const open = node.isDir ? isDirExpanded(expansion(), node.path) : undefined;
  return {
    key: "file:" + node.path,
    label: node.name,
    depth,
    path: node.path,
    icon: node.isDir ? (open ? "FolderOpen" : "Folder") : fileIcon(node.kind),
    expanded: open,
    press: (mods) => {
      if (node.isDir) {
        expansion.update((s) => setDirsExpanded(s, mods.alt ? dirSubtree(node) : [node.path], !open));
        return;
      }
      if (mods.alt) return openFile(node.path, true);
      return openSelection(node.path, { toggle: mods.platform, range: mods.shift });
    },
    menu: () => [
      node.isDir && {
        label: t("连贯阅读此目录", "Read folder"),
        onSelect: () => run(() => readTogether(collectFolderFiles(files(), node.path).files)),
      },
      node.isDir && writable() && { label: t("新建文件", "New file"), onSelect: () => createEntry(false, node.path) },
      node.isDir &&
        writable() && { label: t("新建文件夹", "New folder"), onSelect: () => createEntry(true, node.path) },
      !node.isDir && { label: t("在分屏打开", "Open in split"), onSelect: () => run(() => openFile(node.path, true)) },
      !node.isDir && {
        label: t("查看文件历史", "File history"),
        onSelect: () =>
          run(async () => {
            await openFile(node.path);
            setTab("history");
          }),
      },
      !node.isDir && {
        label: reading.bookmarks(root()).includes(node.path) ? t("取消收藏", "Remove bookmark") : t("收藏", "Bookmark"),
        onSelect: () => toggleBookmark(node.path),
      },
      {
        label: t("在 Finder 显示", "Reveal in Finder"),
        onSelect: () => run(() => call("revealInFinder", root() + "/" + node.path)),
      },
    ],
  };
}
function newFolder() {
  const dir = root();
  prompt.set({
    title: t("新建收藏夹", "New bookmark folder"),
    field: t("名称", "Name"),
    action: t("创建", "Create"),
    submit: (name) => {
      if (!reading.createFolder(dir, name)) throw new Error(t("名称已存在", "Name already in use"));
      bookmarksChanged.update((n) => n + 1);
    },
  });
}
function markRow(path: string, depth: number): Item {
  const source = path.startsWith("notion:") ? "notion" : path.startsWith("gdrive:") ? "gdrive" : undefined;
  const id = path.slice(path.indexOf(":") + 1);
  const title =
    source === "notion"
      ? reading.notionTitle(id)?.title
      : source === "gdrive"
        ? reading.gdriveTitle(id)?.title
        : path.split("/").pop();
  return {
    key: "mark:" + path,
    label: title ?? path,
    icon: "Bookmark",
    path,
    depth,
    press: () => (source ? openSource(source, id) : openFile(path)),
    menu: () => [
      ...reading
        .folders(root())
        .map((f) => ({ label: t("移至 ", "Move to ") + f.name, onSelect: () => toggleBookmark(path, f.name) })),
      { label: t("移出收藏夹", "Unfile"), onSelect: () => toggleBookmark(path, null) },
      { label: t("取消收藏", "Remove bookmark"), onSelect: () => toggleBookmark(path) },
    ],
  };
}
const openSources = new Set<string>();
const sourceRevision = signal(0);
export const sourcePicker = signal<Source>("notion");
export function manage(source: Source) {
  sourcePicker.set(source);
  sheet.set("sources");
}
function appendSource(list: Item[], source: Source, ids: string[], depth: number) {
  const state = source === "notion" ? notion() : drive();
  if (!state || depth > 32) return;
  for (const id of ids) {
    const entry = state.nodes?.[id];
    if (!entry) continue;
    const key = source + ":" + id;
    const container = entry.kind === "database" || entry.kind === "folder" || entry.kind === "drive";
    const expanded = openSources.has(key);
    const toggle = async () => {
      if (expanded) openSources.delete(key);
      else {
        if (!entry.childrenLoaded) {
          if (source === "notion") notion.set(await call("expandNotionNode", id));
          else drive.set(await call("expandGDriveFolder", id));
        }
        openSources.add(key);
      }
      sourceRevision.update((n) => n + 1);
    };
    list.push({
      key,
      label: entry.title,
      depth,
      path: key,
      icon: container ? "Folder" : "FileText",
      expanded: container || entry.hasChildren ? expanded : undefined,
      press: (mods) => (container || (entry.hasChildren && mods.alt) ? toggle() : openSource(source, id)),
      menu: () => [
        entry.hasChildren && {
          label: expanded ? t("折叠", "Collapse") : t("展开", "Expand"),
          onSelect: () => run(toggle),
        },
        !container && { label: t("收藏", "Bookmark"), onSelect: () => toggleBookmark(key) },
        { label: t("管理挂载", "Manage mounts"), onSelect: () => manage(source) },
      ],
    });
    if (expanded) appendSource(list, source, entry.childIds ?? [], depth + 1);
  }
}
function buildRows(): Item[] {
  bookmarksChanged();
  sourceRevision();
  const items: Item[] = [];
  const section = (name: SidebarSectionName, label: string, icon: Glyph, count: number, menu?: Item["menu"]) => {
    items.push({
      key: "section:" + name,
      section: name,
      label,
      icon,
      count,
      expanded: sections()[name],
      press: () => toggleSection(name),
      menu,
    });
    return sections()[name];
  };
  if (repo()?.isGitRepo) {
    const branch = mainStatus()?.branch || repo()!.defaultBranch;
    items.push({
      key: "main",
      label: branch === "main" ? t("主分支", "Main branch") : t("主分支", "Main") + "  ·  " + branch,
      icon: "GitBranch",
      main: true,
      press: () => switchDraft(null),
    });
    if (
      section("drafts", t("草稿", "Drafts"), "Files", drafts().length, () => [
        { label: t("草稿总览", "All drafts"), onSelect: showOverview },
        { label: t("刷新", "Refresh"), onSelect: () => run(refreshStatus) },
      ])
    ) {
      items.push({ key: "overview", icon: "GitPullRequest", label: t("草稿总览", "All drafts"), press: showOverview });
      const top = drafts().slice(0, 6);
      if (task() && !top.some((d) => d.id === task()!.id)) top.push(task()!);
      for (const draft of top)
        items.push({
          key: "draft:" + draft.id,
          label: draft.title,
          depth: 1,
          draft,
          icon: draft.owner === "user" ? "GitBranch" : "Bot",
          press: () => switchDraft(draft),
        });
    }
  }
  const marks = reading.bookmarks(root());
  if (
    repo() &&
    (marks.length || reading.folders(root()).length) &&
    section("bookmarks", t("收藏", "Bookmarks"), "Bookmark", marks.length)
  ) {
    const assigned = new Set<string>();
    for (const f of reading.folders(root())) {
      items.push({
        key: "folder:" + f.name,
        label: f.name,
        folder: f.name,
        icon: "Folder",
        expanded: !f.collapsed,
        press: () => {
          reading.collapseFolder(root(), f.name, !f.collapsed);
          bookmarksChanged.update((n) => n + 1);
        },
        menu: () => [
          {
            label: t("重命名", "Rename"),
            onSelect: () =>
              prompt.set({
                title: t("重命名收藏夹", "Rename folder"),
                field: t("名称", "Name"),
                initial: f.name,
                action: t("保存", "Save"),
                submit: (value) => {
                  if (!reading.renameFolder(root(), f.name, value)) throw new Error(t("名称已存在", "Duplicate name"));
                  bookmarksChanged.update((n) => n + 1);
                },
              }),
          },
          {
            label: t("删除分组，保留收藏", "Remove folder, keep bookmarks"),
            onSelect: () => {
              reading.deleteFolder(root(), f.name);
              bookmarksChanged.update((n) => n + 1);
            },
          },
        ],
      });
      for (const path of f.paths) {
        assigned.add(path);
        if (!f.collapsed) items.push(markRow(path, 1));
      }
    }
    for (const path of marks) if (!assigned.has(path)) items.push(markRow(path, 0));
  }
  if (
    repo() &&
    section("files", t("文件", "Files"), "Folder", files().length, () => [
      writable() && { label: t("新建文件夹", "New folder"), onSelect: () => createEntry(true) },
      { label: t("刷新目录", "Refresh files"), onSelect: () => run(refreshTree) },
      { label: t("新建收藏夹", "New bookmark folder"), onSelect: newFolder },
    ])
  ) {
    function walk(nodes: FileNode[], depth: number) {
      for (const node of nodes) {
        const row = localRow(node, depth);
        items.push(row);
        if (row.expanded) walk(node.children ?? [], depth + 1);
      }
    }
    walk(files(), 0);
  }
  for (const src of ["notion", "gdrive"] as const) {
    if (!plugins()[src]) continue;
    const state = src === "notion" ? notion() : drive();
    if (
      !section(src, src === "notion" ? "Notion" : "Google Drive", "Cloud", state?.rootIds?.length ?? 0, () => [
        { label: t("管理挂载", "Manage mounts"), onSelect: () => manage(src) },
        {
          label: t("立即同步", "Sync now"),
          onSelect: () =>
            run(async () => {
              if (src === "notion") notion.set(await call("syncNotionNow"));
              else drive.set(await call("syncGDriveNow"));
            }),
        },
        {
          label: t("折叠全部", "Collapse all"),
          onSelect: () => {
            openSources.clear();
            sourceRevision.update((n) => n + 1);
          },
        },
      ])
    )
      continue;
    if (!state?.connected)
      items.push({
        key: "connect:" + src,
        icon: "Plug",
        label: t("连接…", "Connect…"),
        press: () => sheet.set("settings"),
      });
    else appendSource(items, src, state.rootIds ?? [], 0);
  }
  return items;
}

function active(row: Item) {
  if (row.main) return !task() && !overview();
  if (row.draft) return task()?.id === row.draft.id && !overview();
  if (row.key === "overview") return overview();
  if (!row.path || overview()) return false;
  if (selected().length) return selected().includes(row.path);
  const doc = current();
  return (
    !!doc &&
    (bookmark(doc) === row.path ||
      (row.expanded === false && hidingDir((p) => isDirExpanded(expansion(), p), doc.path) === row.path))
  );
}
function popup(row: Item) {
  if (row.menu) run(() => Menu.popup(row.menu!()));
}
function TreeRow(p: { row: Item }) {
  const create = () => {
    switch (p.row.section) {
      case "files":
        createEntry(false);
        break;
      case "drafts":
        createDraft();
        break;
      case "bookmarks":
        newFolder();
        break;
      case "notion":
      case "gdrive":
        manage(p.row.section);
        break;
    }
  };
  const collapse = () => toggleAllAction(expansion(), files());
  return (
    <View
      class="mx-2 h-7 flex-row items-center rounded-md hover:bg-secondary focus-visible:bg-accent"
      style={{
        paddingLeft: 4 + (p.row.depth ?? 0) * 14,
        backgroundColor: active(p.row) ? token("accent") : "transparent",
      }}
      role="button"
      focusable
      testID={p.row.key}
      tooltip={<Tip text={p.row.path ?? p.row.label} />}
      accessibilityLabel={p.row.label}
      onPress={(e) => run(() => p.row.press(e.modifiers))}
      dragValue={p.row.path ?? null}
      onDrop={(e) => {
        if (p.row.folder && typeof e.value === "string") toggleBookmark(e.value, p.row.folder);
      }}
      onContextMenu={() => popup(p.row)}
    >
      <View class="w-4 items-center">
        <If when={p.row.expanded !== undefined}>
          <Icon name={p.row.expanded ? "ChevronDown" : "ChevronRight"} size={12} />
        </If>
      </View>
      <If when={!p.row.section}>
        <Icon
          name={p.row.icon}
          size={15}
          color={active(p.row) ? token("accent-foreground") : token("muted-foreground")}
        />
      </If>
      <Text
        class="flex-1"
        style={{
          fontSize: p.row.section ? 12 : 13,
          fontWeight: p.row.section || active(p.row) ? "600" : "400",
          marginLeft: p.row.section ? 0 : 6,
          numberOfLines: 1,
          color: token(
            p.row.section ? "muted-foreground" : active(p.row) ? "accent-foreground" : "secondary-foreground"
          ),
        }}
      >
        {p.row.label}
      </Text>
      <If when={(p.row.draft || p.row.main) && runningTasks().has(p.row.draft?.id ?? "__main__")}>
        <View class="mr-2 h-2 w-2 rounded-full bg-primary" accessibilityLabel={t("运行中", "Running")} />
      </If>
      <If when={p.row.section}>
        <Text class="mr-1 text-[11px] text-muted-foreground">{p.row.count}</Text>
        <If when={p.row.section === "files" && collapse()}>
          <Action
            small
            compact
            title={collapse() === "restore" ? t("恢复展开", "Restore folders") : t("折叠全部", "Collapse all")}
            icon={collapse() === "restore" ? "ChevronsUpDown" : "ChevronsDownUp"}
            onPress={() => expansion.update((s) => toggleAllDirs(s, files()))}
          />
        </If>
        <If when={p.row.section !== "files" || writable()}>
          <Action small compact id={"add:" + p.row.section} icon="Plus" title={t("添加", "Add")} onPress={create} />
        </If>
        <If when={p.row.menu}>
          <Action small compact icon="Ellipsis" title={t("更多", "More")} onPress={() => popup(p.row)} />
        </If>
      </If>
    </View>
  );
}
export function Sidebar() {
  const rows = computed(buildRows);
  let list: ListRef | undefined;
  let previous = 0;
  effect(() => {
    const page = current();
    if (!page || previous === page.id || !list) return;
    const index = rows().findIndex((row) => row.key === "file:" + page.path);
    if (index >= 0) {
      previous = page.id;
      if (index > 16) list.scrollToIndex({ index, viewPosition: 0.45, animated: false });
    }
  });
  return (
    <View class="w-[246px] border-r border-border bg-muted">
      <TitleBar class="h-12 items-center gap-1 pr-2">
        <Spacer />
        <Action
          icon="FolderOpen"
          compact
          title={t("切换知识库", "Switch folder")}
          onPress={() => sheet.set("projects")}
        />
        <Action
          icon="PanelLeft"
          id="sidebar-toggle"
          compact
          title={t("收起侧栏", "Hide sidebar")}
          onPress={toggleSidebar}
        />
      </TitleBar>
      <View class="gap-2 px-3 pb-3">
        <View class="flex-row items-center gap-2" role="button" focusable onPress={() => sheet.set("projects")}>
          <Icon name="BookOpen" color={token("primary")} size={18} />
          <Text class="flex-1 text-[15px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
            {repo()?.name ?? "Iris"}
          </Text>
          <Icon name="ChevronDown" size={13} />
        </View>
        <View class="flex-row items-center gap-1">
          <View
            class="h-8 flex-1 flex-row items-center gap-2 rounded-lg border border-border bg-background px-2.5 hover:bg-secondary focus-visible:bg-accent"
            role="button"
            focusable
            testID="search"
            onPress={() => sheet.set("search")}
          >
            <Icon name="Search" size={14} />
            <Text class="flex-1 text-[13px] text-muted-foreground">{t("搜索", "Search")}</Text>
            <Text class="text-xs text-muted-foreground">⌘K</Text>
          </View>
          <Action icon="Inbox" id="inbox" compact title={t("收件箱", "Inbox")} onPress={() => sheet.set("inbox")} />
        </View>
      </View>
      <List
        ref={(node) => {
          list = node;
        }}
        each={rows()}
        keyExtractor={(item) => item.key}
        estimatedItemSize={28}
        class="flex-1"
      >
        {(row) => <TreeRow row={row()} />}
      </List>
      <View class="h-12 flex-row items-center border-t border-border px-2">
        <Action icon="Settings2" id="settings" title={t("设置", "Settings")} onPress={() => sheet.set("settings")} />
        <Spacer />
        <Action
          icon="RefreshCw"
          compact
          title={t("刷新", "Refresh")}
          onPress={async () => {
            await flush();
            await Promise.all([refreshTree(), refreshStatus()]);
          }}
        />
        <Action icon="Plug" compact title={t("连接数据源", "Connect sources")} onPress={() => sheet.set("settings")} />
      </View>
    </View>
  );
}
