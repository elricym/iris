import { effect, keymap, List, Scroll, signal, Text, View, type ListRef } from "nsh";
import type { SearchHit } from "../src/mygo";
import { activeProviders, providerIds, providerNames, toggleProvider, type Plugins } from "../src/lib/plugins";
import { stepSize, CODE_SIZE_RANGE, PROSE_SIZE_RANGE } from "../src/lib/settings";
import { changePlugins, changeSettings, plugins, preferenceError, settings, t } from "./preferences";
import { Action, Field, Heading, Hint, Modal, Row, Spacer } from "./ui";
import { Recent, pickFile } from "./welcome";
import { cancelable } from "./service";
import { ImportDialog, MountPicker, SourceSettings } from "./sources";
import {
  drive,
  notion,
  openFile,
  openSource,
  picker,
  prompt,
  refreshSources,
  refreshStatus,
  root,
  sheet,
  type Prompt,
} from "./workbench";

export function dismiss() {
  sheet.set(null);
}
function Question(p: { request: Prompt }) {
  const req = p.request;
  const value = signal(req.initial ?? "");
  const submitting = signal(false);
  const error = signal("");
  function close() {
    if (!submitting()) prompt.set(null);
  }
  async function submit() {
    if (submitting() || (req.field && !value().trim())) return;
    submitting.set(true);
    try {
      await req.submit(value().trim());
      if (prompt() === req) prompt.set(null);
    } catch (err) {
      error.set(String(err));
    } finally {
      submitting.set(false);
    }
  }
  return (
    <Modal title={req.title} close={close} id="question">
      <If when={req.detail}>
        <Hint text={req.detail!} />
      </If>
      <If when={req.field}>
        <Field id="prompt-input" state={value} autoFocus placeholder={req.field!} submit={submit} />
      </If>
      <If when={error()}>
        <Text class="text-[13px] text-destructive">{error()}</Text>
      </If>
      <View class="flex-row justify-end gap-2">
        <Action title={t("取消", "Cancel")} onPress={close} />
        <Action
          id="confirm"
          danger={req.danger}
          primary={!req.danger}
          title={req.action}
          disabled={submitting() || (!!req.field && !value().trim())}
          onPress={submit}
        />
      </View>
    </Modal>
  );
}

export function Search() {
  const query = signal("");
  const results = signal<SearchHit[]>([]);
  const index = signal(0);
  const pending = signal(false);
  const error = signal("");
  let list: ListRef | undefined;
  effect(() => {
    const value = query().trim(),
      dir = root();
    const n = notion()?.scopeKey,
      d = drive()?.scopeKey;
    const controller = new AbortController();
    index.set(0);
    error.set("");
    pending.set(!!value);
    results.set([]);
    if (!value) return;
    const timer = setTimeout(() => {
      cancelable(controller.signal, "searchAll", dir, value)
        .then((items) => {
          if (!controller.signal.aborted && dir === root() && n === notion()?.scopeKey && d === drive()?.scopeKey) {
            results.set(items);
            pending.set(false);
          }
        })
        .catch((err) => {
          if (!controller.signal.aborted) {
            error.set(String(err));
            pending.set(false);
          }
        });
    }, 90);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  });
  function move(step: number) {
    const length = results().length;
    if (!length) return;
    index.set((index() + step + length) % length);
    list?.scrollToIndex({ index: index(), viewPosition: 0.4, animated: false });
  }
  for (const [key, step] of [
    ["down", 1],
    ["up", -1],
  ] as const)
    keymap.bind(key, () => move(step), { when: "always", overFocused: true });
  async function open(hit?: SearchHit) {
    if (!hit) return;
    if (hit.source === "notion" || hit.source === "gdrive") await openSource(hit.source, hit.sourceId!);
    else await openFile(hit.path, false, hit.line);
    dismiss();
  }
  return (
    <Modal id="search-modal" title={t("搜索", "Search")} close={dismiss} width={620} height={486}>
      <Field
        id="query"
        state={query}
        autoFocus
        placeholder={t("文件名、路径或正文", "File name, path or contents")}
        submit={() => open(results()[index()])}
      />
      <If
        when={results().length}
        else={
          <Hint
            text={
              error() ||
              (pending()
                ? t("正在搜索…", "Searching…")
                : query().trim()
                  ? t("没有匹配结果", "No results")
                  : t("输入关键词搜索本地文件和已挂载的文档", "Search local files and mounted documents"))
            }
          />
        }
      >
        <List
          class="flex-1"
          ref={(node) => {
            list = node;
          }}
          each={results()}
          estimatedItemSize={54}
        >
          {(hit, i) => (
            <Row
              id={"hit-" + i()}
              title={hit().name}
              selected={i() === index()}
              detail={hit().snippet || hit().path}
              icon={hit().source ? "Cloud" : "FileText"}
              onPress={() => open(hit())}
            />
          )}
        </List>
        <Hint text={t("↑ ↓ 选择    ↵ 打开    Esc 关闭", "↑ ↓ Select    ↵ Open    Esc Close")} />
      </If>
    </Modal>
  );
}

function Configure() {
  const pending = signal(false);
  async function update(value: Plugins) {
    if (pending()) return;
    pending.set(true);
    try {
      await changePlugins(value);
      await Promise.all([refreshSources(), refreshStatus()]);
    } finally {
      pending.set(false);
    }
  }
  return (
    <Scroll class="flex-1" contentClass="gap-4 pb-4">
      <Heading text={t("外观", "Appearance")} />
      <View class="flex-row items-center gap-1">
        <Each of={["auto", "light", "dark"] as const}>
          {(item) => (
            <Action
              id={"theme-" + item()}
              active={settings().theme === item()}
              icon={item() === "auto" ? "Monitor" : item() === "light" ? "Sun" : "Moon"}
              title={
                item() === "auto"
                  ? t("跟随系统", "System")
                  : item() === "light"
                    ? t("浅色", "Light")
                    : t("深色", "Dark")
              }
              onPress={() => changeSettings({ theme: item() })}
            />
          )}
        </Each>
        <Spacer />
        <Each of={["auto", "zh-CN", "en"] as const}>
          {(item) => (
            <Action
              active={settings().language === item()}
              id={"lang-" + item()}
              title={item() === "auto" ? t("自动", "Auto") : item() === "zh-CN" ? "中文" : "English"}
              onPress={() => changeSettings({ language: item() })}
            />
          )}
        </Each>
      </View>
      <View class="flex-row items-center gap-1">
        <Hint text={t("配色", "Palette")} />
        <Spacer />
        <Action
          title={t("鸢尾紫", "Iris")}
          active={settings().themeStyle === "default"}
          onPress={() => changeSettings({ themeStyle: "default" })}
        />
        <Action
          title={t("简约", "Minimal")}
          active={settings().themeStyle === "minimal"}
          onPress={() => changeSettings({ themeStyle: "minimal" })}
        />
      </View>
      <Each of={["proseSize", "codeSize"] as const}>
        {(key) => (
          <View class="flex-row items-center gap-2">
            <Hint text={key() === "proseSize" ? t("正文字号", "Body text") : t("代码字号", "Code")} />
            <Spacer />
            <Action
              icon="Minus"
              compact
              small
              title={t("减小", "Decrease")}
              onPress={() =>
                changeSettings({
                  [key()]: stepSize(settings()[key()], -1, key() === "proseSize" ? PROSE_SIZE_RANGE : CODE_SIZE_RANGE),
                })
              }
            />
            <Heading text={settings()[key()] + " px"} />
            <Action
              icon="Plus"
              compact
              small
              title={t("增大", "Increase")}
              onPress={() =>
                changeSettings({
                  [key()]: stepSize(settings()[key()], 1, key() === "proseSize" ? PROSE_SIZE_RANGE : CODE_SIZE_RANGE),
                })
              }
            />
          </View>
        )}
      </Each>
      <View class="flex-row items-center gap-1">
        <Hint text={t("阅读宽度", "Reading width")} />
        <Spacer />
        <Each of={["narrow", "standard", "wide"] as const}>
          {(width) => (
            <Action
              active={settings().proseWidth === width()}
              title={
                width() === "narrow"
                  ? t("窄", "Narrow")
                  : width() === "standard"
                    ? t("标准", "Standard")
                    : t("宽", "Wide")
              }
              onPress={() => changeSettings({ proseWidth: width() })}
            />
          )}
        </Each>
      </View>
      <View class="h-px bg-border" />
      <Heading text={t("本地 Agent", "Local agents")} />
      <Hint
        text={t(
          "仅启用需要的命令行工具。每次在主分支上让 AI 编辑前都需要确认。",
          "Enable the CLIs you use. AI edits on the main branch always require confirmation."
        )}
      />
      <View class="flex-row gap-1">
        <Each of={providerIds}>
          {(id) => (
            <Action
              id={"provider-" + id()}
              active={activeProviders(plugins()).includes(id())}
              disabled={pending()}
              icon={activeProviders(plugins()).includes(id()) ? "Check" : "Plus"}
              title={providerNames[id()]}
              onPress={() => update(toggleProvider(plugins(), id()))}
            />
          )}
        </Each>
      </View>
      <View class="h-px bg-border" />
      <Heading text={t("只读数据源", "Read-only sources")} />
      <Hint
        text={t(
          "授权和挂载缓存与正式版共用。断开连接会同时影响正式版。",
          "Credentials and mount caches are shared with Iris. Disconnecting affects both apps."
        )}
      />
      <Each of={["notion", "gdrive"] as const}>
        {(src) => (
          <View class="gap-2">
            <View class="flex-row items-center">
              <Heading text={src() === "notion" ? "Notion" : "Google Drive"} />
              <Spacer />
              <Action
                id={"toggle-" + src()}
                title={plugins()[src()] ? t("已启用", "Enabled") : t("启用", "Enable")}
                active={plugins()[src()]}
                disabled={pending()}
                onPress={() => update({ ...plugins(), [src()]: !plugins()[src()] })}
              />
            </View>
            <If when={plugins()[src()]}>
              <SourceSettings source={src()} />
            </If>
          </View>
        )}
      </Each>
      <Hint
        text={t(
          "Iris NSH 实验版 · 单独保存偏好和草稿，未开启正式版自动更新。",
          "Iris NSH experiment · Separate preferences and drafts. Production updates are disabled."
        )}
      />
      <If when={preferenceError()}>
        <Text class="text-xs text-destructive">{preferenceError()}</Text>
      </If>
    </Scroll>
  );
}
export function Dialogs() {
  return (
    <>
      <If when={sheet() === "projects"}>
        <Modal title={t("打开知识库", "Open workspace")} height={420} close={dismiss}>
          <View class="flex-row gap-2">
            <Action
              icon="FolderOpen"
              title={t("打开文件夹", "Open folder")}
              primary
              onPress={async () => {
                await picker();
                dismiss();
              }}
            />
            <Action
              icon="FileText"
              title={t("打开文件", "Open file")}
              onPress={async () => {
                await pickFile();
                dismiss();
              }}
            />
          </View>
          <Recent />
        </Modal>
      </If>
      <If when={sheet() === "search"}>
        <Search />
      </If>
      <If when={sheet() === "settings"}>
        <Modal title={t("设置", "Settings")} height={680} width={580} close={dismiss}>
          <Configure />
        </Modal>
      </If>
      <If when={sheet() === "sources"}>
        <MountPicker />
      </If>
      <If when={sheet() === "import"}>
        <ImportDialog />
      </If>
      <If when={prompt()}>{(req) => <Question request={req()} />}</If>
    </>
  );
}
