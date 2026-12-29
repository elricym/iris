import { computed, effect, keymap } from "nsh";
import { Menu, type MenuItem } from "nsh/desktop";
import { t } from "./preferences";
import { enlarged } from "./viewer";
import { pickFile } from "./welcome";
import { formatPage } from "./selectionTools";
import { toggleFind } from "./documents";
import { call } from "./service";
import {
  createDraft,
  createEntry,
  current,
  flush,
  openFile,
  overview,
  perform,
  picker,
  prompt,
  repo,
  ready,
  run,
  setTab,
  sheet,
  stream,
  switchDraft,
  task,
  toggleSidebar,
  writable,
  type Tab,
} from "./workbench";

export function commands() {
  const hasSelection = computed(() => !!current()?.selection()?.text);
  const closeLayer = () => {
    if (sheet() || prompt()) return;
    if (current()?.find()) {
      current()!.find.set(false);
      current()!.query.set("");
      current()!.focus?.();
    } else if (overview()) overview.set(false);
    else if (stream()) run(() => openFile(current()!.path));
    else if (current()?.mode() === "edit") current()?.dismissSelection?.();
    else if (current()?.selection()?.text) current()?.selection.set(null);
    else setTab(null);
  };
  // A modal owns Escape (including its native dismiss/cancel behaviour).
  effect(() => {
    if (!sheet() && !prompt() && !enlarged()) return keymap.bind("escape", closeLayer, { when: "always" });
  });
  effect(() => {
    const file = current();
    if (!file?.find() || sheet() || prompt()) return;
    return keymap.bind(
      {
        f3: () => file.findNext?.(false),
        "shift+f3": () => file.findNext?.(true),
        "mod+g": () => file.findNext?.(false),
        "mod+shift+g": () => file.findNext?.(true),
      },
      { when: "always", overFocused: true }
    );
  });
  effect(() => {
    const blocked = !ready() || !!sheet() || !!prompt();
    const app = (label: string, shortcut: string, action: () => unknown, disabled = false): MenuItem => ({
      label,
      shortcut,
      disabled: blocked || disabled,
      onSelect: () => run(action),
    });
    const panel = (name: Tab) => () => {
      overview.set(false);
      setTab(name);
    };
    const git = !repo()?.isGitRepo;
    const file = current();
    const selected = hasSelection() && file?.editable && file.mode() === "edit";
    const findStep = (back: boolean) => () => (file?.find() ? file.findNext?.(back) : toggleFind());
    Menu.setApplicationMenu([
      {
        label: "Iris NSH",
        submenu: [
          { role: "about" },
          app(t("设置…", "Settings…"), "mod+,", () => sheet.set("settings")),
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: t("文件", "File"),
        submenu: [
          app(t("打开文件夹…", "Open Folder…"), "mod+shift+o", picker),
          app(t("打开文件…", "Open File…"), "mod+o", pickFile),
          app(t("新建文件", "New File"), "mod+n", () => createEntry(false), !writable()),
          app(t("新建草稿", "New Draft"), "mod+shift+n", createDraft, git),
          app(t("保存", "Save"), "mod+s", flush, !current()),
          app(t("提交审核", "Review Changes"), "mod+shift+enter", panel("review"), git),
          app(
            t("同步仓库", "Sync Repository"),
            "mod+shift+r",
            () =>
              perform(t("同步中…", "Syncing…"), async () => {
                const info = await call("syncRepo", repo()!.path);
                if (info.path === repo()?.path) {
                  repo.set(info);
                  await switchDraft(task());
                }
              }),
            git
          ),
          { type: "separator" },
          { role: "close" },
        ],
      },
      {
        label: t("编辑", "Edit"),
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
          { type: "separator" },
          app(t("搜索…", "Search…"), "mod+k", () => sheet.set("search")),
          app(t("文内查找", "Find"), "mod+f", toggleFind, !current()),
          app(t("下一处", "Find next"), "mod+g", findStep(false), !file),
          app(t("上一处", "Find previous"), "mod+shift+g", findStep(true), !file),
          app(t("加粗", "Bold"), "mod+b", () => file && formatPage(file, "bold"), !selected),
          app(t("插入链接", "Insert link"), "mod+shift+k", () => file && formatPage(file, "link"), !selected),
          selected
            ? app(t("斜体", "Italic"), "mod+i", () => file && formatPage(file, "italic"))
            : app(t("AI 编辑", "AI Edit"), "mod+i", panel("ai"), git),
        ],
      },
      {
        label: t("显示", "View"),
        submenu: [
          app(t("显示或隐藏侧栏", "Toggle Sidebar"), "mod+\\", toggleSidebar, !repo()),
          app(t("草稿总览", "All Drafts"), "mod+shift+d", () => overview.set(true), git),
          app(t("历史", "History"), "mod+shift+h", panel("history"), git),
          app(t("大纲", "Outline"), "mod+shift+l", panel("outline"), !current()),
          app(t("批注", "Notes"), "mod+shift+m", panel("notes"), !current()),
          { role: "toggleFullScreen" },
        ],
      },
      { label: t("窗口", "Window"), submenu: [{ role: "minimize" }, { role: "zoom" }] },
    ]);
  });
}
