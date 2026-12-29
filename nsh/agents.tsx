import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Menu } from "nsh/desktop";
import { TextView } from "nsh/base";
import type { AgentSession, ProviderStatus, SessionMessage } from "../src/mygo";
import { activeProviders, providerNames, type ProviderId } from "../src/lib/plugins";
import { plugins, t } from "./preferences";
import { call } from "./service";
import { Action, Field, Heading, Hint, Row, Spacer } from "./ui";
import {
  current,
  flush,
  logs,
  prompt,
  readTogether,
  refreshStatus,
  repo,
  run,
  selected,
  sessions,
  sheet,
  task,
  switchDraft,
} from "./workbench";

export const quotedPassage = signal<{ pageID: number; text: string; instruction: string } | null>(null);
export const provider = signal<ProviderId | null>(null);
const tools = signal<ProviderStatus | null>(null);
export const runner = () =>
  activeProviders(plugins()).find((id) => id === provider() && tools()?.[id].available) ??
  activeProviders(plugins()).find((id) => tools()?.[id].available);
export const targetID = () => task()?.id ?? "__main__";
const conversations = signal<Record<string, string>>({});
const context = () => repo()?.path + "\n" + targetID();
const threadKey = () => conversations()[context()] ?? "";
const choose = (key: string) => conversations.update((prev) => ({ ...prev, [context()]: key }));
const texts = signal<Record<string, string>>({});
export function ProviderPicker() {
  effect(() => {
    if (!plugins().ai) {
      tools.set(null);
      return;
    }
    run(async () => tools.set(await call("checkProviders")));
  });
  function chooseProvider() {
    return Menu.popup(
      activeProviders(plugins()).map((id) => ({
        label: providerNames[id] + (tools()?.[id].available ? "" : t(" · 未安装", " · not installed")),
        checked: runner() === id,
        disabled: !tools()?.[id].available,
        onSelect: () => provider.set(id),
      }))
    );
  }
  return (
    <If
      when={plugins().ai}
      else={
        <Action
          id="enable-ai"
          title={t("在设置中启用 Agent", "Enable agents in Settings")}
          icon="Settings2"
          onPress={() => sheet.set("settings")}
        />
      }
    >
      <Action
        icon="ChevronDown"
        id="provider"
        title={runner() ? providerNames[runner()!] : t("未检测到 CLI", "No CLI found")}
        onPress={chooseProvider}
      />
    </If>
  );
}

export function Log(p: { id: string }) {
  const event = () => logs()[p.id];
  return (
    <If when={event()}>
      {(value) => (
        <View class="gap-2 rounded-lg bg-secondary p-3" selectable>
          <View class="flex-row items-center">
            <Heading text={value().runner} />
            <Spacer />
            <Hint text={value().status} />
            <If when={value().status === "running"}>
              <Action
                icon="Square"
                danger
                id="stop-agent"
                title={t("停止", "Stop")}
                onPress={() =>
                  value().mode === "session"
                    ? call("stopAgentSession", value().taskId)
                    : call("stopMergeAgent", value().taskId, value().mode)
                }
              />
            </If>
          </View>
          <Text class="font-mono text-[12px] leading-5 text-secondary-foreground">{value().chunk}</Text>
        </View>
      )}
    </If>
  );
}
async function resume(active: AgentSession, message: string, focus: string[]) {
  const args = [active.key, active.agent, active.sessionId, active.worktreePath || active.cwd, message] as const;
  if (focus.length > 1) await call("resumeAgentSessionWithFocus", ...args, focus);
  else await call("resumeAgentSession", ...args);
}
export function AgentPanel() {
  const choices = computed(() => sessions().filter((item) => (item.taskId || "") === (task()?.id ?? "")));
  const active = () => choices().find((item) => item.key === threadKey());
  const messages = signal<SessionMessage[]>([]);
  const id = () => (active() ? "session:" + active()!.key : "edit:" + targetID());
  const running = () => logs()[id()]?.status === "running";
  const input = signal("");
  const submitting = signal(false);
  const direct = signal(false);
  const textKey = () => context() + "\n" + threadKey();
  const expanded = signal(false);
  effect(() => {
    const key = textKey();
    input.set(untracked(() => texts()[key] ?? ""));
    direct.set(false);
  });
  effect(() => {
    const key = textKey(),
      message = input();
    texts.update((prev) => (prev[key] === message ? prev : { ...prev, [key]: message }));
  });
  effect(() => {
    const item = active();
    messages.set([]);
    if (!item) return;
    let fresh = true;
    run(async () => {
      const result = await call("getSessionMessages", item.agent, item.sessionId, item.worktreePath || item.cwd, 80);
      if (fresh) messages.set(result);
    });
    return () => {
      fresh = false;
    };
  });
  function selectConversation() {
    return Menu.popup([
      { label: t("新对话", "New conversation"), checked: !active(), onSelect: () => choose("") },
      ...choices().map((item) => ({
        label: item.agent + "  ·  " + (item.title || item.preview || item.key).slice(0, 72),
        checked: item.key === threadKey(),
        onSelect: () => choose(item.key),
      })),
    ]);
  }
  effect(() => {
    const quote = quotedPassage();
    if (!quote) return;
    quotedPassage.set(null);
    if (current()?.id !== quote.pageID) return;
    const existing = untracked(input);
    input.set(
      (existing ? existing + "\n\n" : "") +
        quote.instruction +
        "\n" +
        quote.text
          .split("\n")
          .map((s) => "> " + s)
          .join("\n") +
        "\n\n"
    );
  });
  function send() {
    const info = repo(),
      text = input().trim(),
      tool = runner(),
      conversation = active();
    if (!info || !text || !tool || submitting() || running()) return;
    const snapshot = context(),
      key = textKey(),
      focus = selected(),
      file = current();
    const existing = task();
    const main = direct() && !existing;
    const execute = async () => {
      if (snapshot !== context() || key !== textKey())
        throw new Error(t("工作区或会话已切换", "Workspace or conversation changed"));
      submitting.set(true);
      try {
        await flush();
        if (conversation) {
          await resume(conversation, text, focus);
          messages.update((list) => [
            ...list,
            { id: "input-" + Date.now(), role: "user", content: text, timestamp: new Date().toISOString() },
          ]);
        } else {
          let draft = existing;
          if (!main && (!draft || draft.owner !== "user")) {
            draft = await call("createTask", info.path, text.slice(0, 60));
            if (snapshot !== context())
              throw new Error(t("草稿已创建，工作区已切换", "Draft created. Workspace changed."));
            await switchDraft(draft);
            if (focus.length > 1) await readTogether(focus);
          }
          const params = [
            draft?.id ?? "__main__",
            tool,
            draft?.worktreePath ?? info.path,
            draft?.title ?? info.defaultBranch,
          ] as const;
          if (focus.length > 1) await call("runEditAgentWithFocus", ...params, focus, text);
          else await call("runEditAgent", ...params, file?.dir && !file.source ? file.path : "", text);
        }
        texts.update((prev) => ({ ...prev, [key]: "" }));
        if (key === textKey()) input.set("");
      } finally {
        submitting.set(false);
      }
    };
    if (main || (conversation && !existing)) {
      prompt.set({
        title: t("允许 Agent 直接修改主分支？", "Allow direct edits to the main branch?"),
        detail: conversation?.cwd || info.path,
        action: t("允许本次编辑", "Allow this edit"),
        submit: execute,
      });
    } else return execute();
  }
  return (
    <View class="flex-1 gap-2 p-3">
      <View class="flex-row items-center">
        <View class="flex-1">
          <Row
            id="sessions"
            title={active()?.title || t("新对话", "New conversation")}
            icon="MessageSquare"
            onPress={selectConversation}
          />
        </View>
        <Action compact icon="RefreshCw" title={t("刷新对话", "Refresh sessions")} onPress={() => refreshStatus()} />
      </View>
      <If when={selected().length}>
        <Action
          small
          icon="BookOpenText"
          title={t("已聚焦 ", "Reading ") + selected().length + t(" 篇文档", " documents")}
          onPress={() => expanded.update((x) => !x)}
        />
        <If when={expanded()}>
          <Scroll class="max-h-28">
            <Hint text={selected().join("\n")} />
          </Scroll>
        </If>
      </If>
      <Scroll class="flex-1" contentClass="gap-3 pb-3">
        <If when={!active() && !logs()[id()]}>
          <Heading text={t("一起读写", "Work with these documents")} />
          <Hint
            text={t(
              "选择模板后可继续修改指令。点击发送才会运行本地 CLI。",
              "Templates fill the composer. Only Send starts a local CLI."
            )}
          />
          <Each
            of={[
              t("概括重点并标出待确认的问题", "Summarize key points and open questions"),
              t("润色表达，保留事实和原有结构", "Improve clarity without changing facts or structure"),
              t("找出不一致的地方，并给出修改建议", "Find inconsistencies and suggest changes"),
            ]}
          >
            {(label) => <Row title={label()} icon="ArrowRight" onPress={() => input.set(label())} />}
          </Each>
        </If>
        <Each of={messages()} key={(m) => m.id}>
          {(msg) => (
            <View class="gap-1">
              <Heading text={msg().role === "user" ? t("你", "You") : (active()?.agent ?? "Agent")} />
              <TextView
                selectable
                markdown={msg().content}
                options={{ images: false }}
                links="report"
                class="text-[13px] text-foreground"
              />
            </View>
          )}
        </Each>
        <Log id={id()} />
      </Scroll>
      <If when={!task() && !active()}>
        <View class="flex-row gap-1">
          <Action
            id="ai-draft"
            small
            title={t("在新草稿中", "New draft")}
            active={!direct()}
            onPress={() => direct.set(false)}
          />
          <Action
            id="ai-main"
            small
            title={t("直接修改主分支", "Edit main")}
            active={direct()}
            onPress={() => direct.set(true)}
          />
        </View>
      </If>
      <Field id="instruction" state={input} placeholder={t("描述需要的修改…", "Describe the changes…")} lines={4} />
      <View class="flex-row items-center">
        <ProviderPicker />
        <Spacer />
        <Action
          icon="Send"
          primary
          id="send"
          title={t("发送", "Send")}
          disabled={!repo()?.isGitRepo || !runner() || running() || !input().trim() || submitting()}
          onPress={send}
        />
      </View>
    </View>
  );
}
