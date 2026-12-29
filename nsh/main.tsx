import { effect, mount, Text, View, windowSize } from "nsh";
import { Application, Window } from "nsh/desktop";
import { sidebarShellReducer } from "../src/lib/shellLayout";
import { commands } from "./menu";
import { call, connect, shutdown } from "./service";
import { t, finishPreferences } from "./preferences";
import { Inspector } from "./inspector";
import { Changes, Overview } from "./revisions";
import { Sidebar } from "./sidebar";
import { Dialogs } from "./dialogs";
import { Inbox, DropHint, drop, dropping } from "./inbox";
import { Lightbox } from "./viewer";
import { Documents } from "./documents";
import { Welcome } from "./welcome";
import { Action } from "./ui";
import {
  failure,
  flush,
  overview,
  initialize,
  notice,
  onEvent,
  prompt,
  busy,
  openExternal,
  pages,
  problem,
  ready,
  repo,
  run,
  sheet,
  sidebar,
  tab,
  recent,
  openRepo,
  sessionEffects,
  reloadChanges,
} from "./workbench";

function Shell() {
  commands();
  sessionEffects();
  effect(() => {
    const width = windowSize().width;
    const rightPanelOpen = !!tab();
    sidebar.update((s) => sidebarShellReducer(s, { type: "layout", viewportWidth: width, rightPanelOpen }));
  });
  return (
    <View
      class="flex-1 bg-background"
      onFileDragEnter={() => dropping.set(true)}
      onFileDragLeave={() => dropping.set(false)}
      onFileDrop={drop}
    >
      <If when={repo() || pages().length} else={<Welcome />}>
        <View class="flex-1 flex-row">
          <If when={repo() && sidebar().open}>
            <Sidebar />
          </If>
          <If when={overview()} else={<Documents />}>
            <Overview />
          </If>
          <If when={tab() && !overview()}>
            <Inspector />
          </If>
        </View>
      </If>
      <DropHint />
      <If when={sheet() === "inbox"}>
        <Inbox />
      </If>
      <If when={sheet() === "diff"}>
        <Changes />
      </If>
      <Dialogs />
      <Lightbox />
      <If when={failure() || notice()}>
        <View class="mx-3 mb-3 flex-row items-center gap-2 rounded-lg border border-border bg-popover p-2">
          <Text class="flex-1 text-[13px] text-foreground">{failure() || notice()}</Text>
          <Action
            title={t("关闭", "Dismiss")}
            icon="X"
            compact
            onPress={() => {
              failure.set("");
              notice.set("");
            }}
          />
        </View>
      </If>
    </View>
  );
}
function show() {
  const window = Window.get("main");
  window?.show();
  window?.focus();
}
async function requestQuit() {
  show();
  if (busy()) throw new Error(t("请等待当前操作完成后退出", "Wait for the active operation before quitting"));
  await flush();
  if (await call("getActiveAgentCount").catch(() => 0)) {
    prompt.set({
      title: t("停止运行中的 Agent 并退出？", "Stop running agents and quit?"),
      action: t("停止并退出", "Stop and quit"),
      danger: true,
      submit: quit,
    });
  } else await quit();
}
async function quit() {
  await flush();
  await finishPreferences();
  await shutdown();
  Application.quit();
}
export function start(program: string) {
  mount(() => {
    const pending: string[] = [];
    const receive = (paths: string[]) => {
      if (!ready()) {
        pending.push(...paths);
        return;
      }
      run(async () => {
        for (const path of paths) await openExternal(path);
      });
    };
    Application.on("openFiles", ({ paths }) => {
      show();
      receive(paths);
    });
    Application.on("quitRequest", () => run(requestQuit));
    Application.on("reopen", show);
    run(async () => {
      connect(program, onEvent, problem);
      await initialize();
      const launch = Application.launch();
      const args = launch.args.filter((path) => path.startsWith("/"));
      const paths = [...new Set([...pending, ...args])];
      if (paths.length) receive(paths);
      else if (!repo() && !pages().length && recent()[0]) await openRepo(recent()[0]!.path);
    });
    return (
      <Window
        id="main"
        title="Iris NSH"
        titleBar={{ style: "hidden" }}
        defaultSize={{ width: 1280, height: 820 }}
        onFocusChange={(e) => {
          if (e.focused && ready()) run(reloadChanges);
        }}
        closeOnPress={false}
        onClosePress={() =>
          run(async () => {
            await flush();
            Window.get("main")?.hide();
          })
        }
      >
        {Shell}
      </Window>
    );
  });
}
