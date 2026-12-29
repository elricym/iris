import { Clipboard, effect, Scroll, signal, Text, token, View } from "nsh";
import { DiffView, Editor, TitleBar } from "nsh/base";
import type {
  Commit,
  CommitDetail,
  CommitFile,
  CommitPage,
  LineHistory,
  SubmitResult,
  WorktreeStatus,
} from "../src/mygo";
import { call, cancelable } from "./service";
import { t } from "./preferences";
import { Action, Field, Heading, Hint, Modal, Row, Tip } from "./ui";
import { Log, ProviderPicker, runner } from "./agents";
import {
  busy,
  createDraft,
  current,
  drafts,
  flush,
  logs,
  mainStatus,
  notify,
  openRepo,
  overview,
  perform,
  prompt,
  refreshStatus,
  repo,
  report,
  root,
  run,
  sheet,
  sidebar,
  switchDraft,
  task,
  toggleSidebar,
} from "./workbench";

type Scope = "repo" | "file" | "line";
export const historyScope = signal<Scope>("file");
type DiffTarget = {
  dir: string;
  path: string;
  oldPath?: string;
  sha?: string;
  label: string;
  base?: string;
  patch?: string;
};
const target = signal<DiffTarget | null>(null);
function diff(item: DiffTarget) {
  target.set(item);
  sheet.set("diff");
}

export function Changes() {
  const item = target()!;
  const value = signal("");
  const truncated = signal(false);
  const error = signal("");
  const loading = signal(true);
  const side = signal(false);
  const raw = signal(false);
  const plain = () => raw() || truncated() || !/^@@ /m.test(value());
  run(async () => {
    try {
      await flush();
      if (item.patch !== undefined) value.set(item.patch);
      else if (item.base !== undefined) value.set(await call("getTaskDiff", item.dir, item.base, item.path));
      else {
        const result = await call("getCommitDiff", item.dir, item.sha ?? "", item.path, item.oldPath ?? "");
        value.set(result.diff);
        truncated.set(result.truncated);
      }
    } catch (err) {
      error.set(String(err));
    } finally {
      loading.set(false);
    }
  });
  return (
    <Modal title={item.label} width={1100} height={760} close={() => sheet.set(null)}>
      <View class="flex-row items-center">
        <Text class="flex-1 text-[13px] text-secondary-foreground" style={{ numberOfLines: 1 }}>
          {item.path}
        </Text>
        <If when={truncated()}>
          <Hint text={t("差异已截断", "Diff truncated")} />
        </If>
        <Action
          small
          active={plain()}
          icon="Code2"
          title={t("原始补丁", "Raw patch")}
          onPress={() => raw.update((v) => !v)}
        />
        <Action
          small
          disabled={plain()}
          active={side()}
          icon="Columns2"
          title={t("并排", "Side by side")}
          onPress={() => side.update((v) => !v)}
        />
      </View>
      <If
        when={value()}
        else={
          <Hint text={loading() ? t("正在读取…", "Loading…") : error() || t("没有文本差异", "No textual changes")} />
        }
      >
        <If
          when={plain()}
          else={
            <DiffView
              testID="diff-content"
              patch={value()}
              layout={side() ? "split" : "unified"}
              class="flex-1 rounded-lg bg-background"
            />
          }
        >
          <Editor language="diff" readOnly defaultValue={value()} class="flex-1" />
        </If>
      </If>
    </Modal>
  );
}
export function History() {
  const limit = signal(40);
  const page = signal<CommitPage | null>(null);
  const lines = signal<LineHistory | null>(null);
  const commit = signal<Commit | null>(null);
  const detail = signal<CommitDetail | null>(null);
  const error = signal("");
  const loading = signal(false);
  const local = () => (current()?.dir === root() && !current()?.source ? current() : undefined);
  const scope = () => (local() ? historyScope() : "repo");
  effect(() => {
    const selected = commit(),
      dir = root();
    detail.set(null);
    if (!selected) return;
    const controller = new AbortController();
    cancelable(controller.signal, "getCommitDetail", dir, selected.sha)
      .then((data) => {
        if (!controller.signal.aborted) detail.set(data);
      })
      .catch((err) => {
        if (!controller.signal.aborted) error.set(String(err));
      });
    return () => controller.abort();
  });
  effect(() => {
    const dir = root(),
      path = local()?.path ?? "",
      base = task()?.baseBranch ?? "",
      mode = scope(),
      count = limit();
    const range = mode === "line" ? local()?.selection() : undefined;
    commit.set(null);
    page.set(null);
    lines.set(null);
    error.set("");
    loading.set(false);
    if (!repo()?.isGitRepo || (mode === "line" && !range)) return;
    const controller = new AbortController();
    const signal = controller.signal;
    loading.set(true);
    const timer = setTimeout(
      async () => {
        try {
          if (mode === "line" && range) {
            const value = await cancelable(signal, "getLineHistory", dir, path, range.fromLine, range.toLine, count);
            if (!signal.aborted) lines.set(value);
          } else {
            const value =
              mode === "file"
                ? await cancelable(signal, "getFileHistory", dir, path, base, count)
                : await cancelable(signal, "getRepoHistory", dir, base, count);
            if (!signal.aborted) page.set(value);
          }
        } catch (err) {
          if (!signal.aborted) error.set(String(err));
        } finally {
          if (!signal.aborted) loading.set(false);
        }
      },
      mode === "line" ? 160 : 0
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  });
  function open(item: CommitFile) {
    diff({
      dir: root(),
      path: item.path,
      oldPath: item.oldPath,
      sha: commit()?.sha,
      label: commit()?.subject ?? item.path,
    });
  }
  const fileList = () =>
    [...(detail()?.files ?? [])].sort((a, b) => Number(b.path === local()?.path) - Number(a.path === local()?.path));
  return (
    <View class="flex-1 gap-2 p-2">
      <View class="flex-row items-center gap-0.5">
        <Each of={["repo", "file", "line"] as const}>
          {(kind) => (
            <Action
              small
              active={scope() === kind()}
              id={"history-" + kind()}
              disabled={kind() !== "repo" && !local()}
              title={
                kind() === "repo"
                  ? t("全部提交", "All")
                  : kind() === "file"
                    ? t("当前文件", "File")
                    : t("选中行", "Lines")
              }
              onPress={() => {
                historyScope.set(kind());
                limit.set(40);
                commit.set(null);
              }}
            />
          )}
        </Each>
      </View>
      <If when={error()}>
        <Hint text={error()} />
      </If>
      <If when={loading()}>
        <Hint text={t("正在读取…", "Loading…")} />
      </If>
      <If
        when={commit()}
        else={
          <Scroll class="flex-1" contentClass="gap-1">
            <If when={page()?.uncommitted}>
              <Row
                title={t("未提交的更改", "Uncommitted changes")}
                icon="Pencil"
                id="uncommitted"
                onPress={() =>
                  diff({ dir: root(), path: local()?.path ?? "", label: t("未提交的更改", "Uncommitted changes") })
                }
              />
            </If>
            <Each of={page()?.commits ?? []} key={(c) => c.sha}>
              {(c) => (
                <Row
                  title={c().subject}
                  icon="GitCommitHorizontal"
                  id={"commit-" + c().shortSha}
                  detail={c().shortSha + "  ·  " + c().author + "  ·  " + c().date.slice(0, 10)}
                  suffix={c().unshared ? (task() ? t("仅草稿", "Draft") : t("待推送", "Local")) : ""}
                  onPress={() => commit.set(c())}
                />
              )}
            </Each>
            <If when={scope() === "line" && !local()?.selection()}>
              <Hint
                text={t("请在正文中选择文字，或将光标放在源码行。", "Select text or place the caret in a source line.")}
              />
            </If>
            <If when={lines()?.uncommitted}>
              <Hint text={t("选中行有未提交的变化。", "There are local edits on these lines.")} />
            </If>
            <Each of={lines()?.commits ?? []}>
              {(entry) => (
                <Row
                  title={entry().commit.subject}
                  detail={entry().commit.shortSha + " · " + entry().commit.author}
                  icon="History"
                  onPress={() =>
                    diff({ dir: root(), path: local()!.path, label: entry().commit.subject, patch: entry().diff })
                  }
                />
              )}
            </Each>
            <If when={page()?.commits?.length === 0 || lines()?.commits?.length === 0}>
              <Hint text={t("暂无提交记录", "No commits yet")} />
            </If>
            <If when={page()?.hasMore || lines()?.hasMore}>
              <Action title={t("加载更多", "Load more")} onPress={() => limit.update((n) => n + 40)} />
            </If>
          </Scroll>
        }
      >
        {(c) => (
          <Scroll class="flex-1" contentClass="gap-2">
            <View class="flex-row">
              <Action title={t("返回", "Back")} icon="ChevronLeft" onPress={() => commit.set(null)} />
            </View>
            <Heading text={c().subject} />
            <If when={detail()?.commit.body}>
              <Hint text={detail()!.commit.body} />
            </If>
            <Each of={fileList()}>
              {(file) => (
                <Row
                  icon="FileCode2"
                  title={file().path}
                  suffix={"+" + file().additions + "  −" + file().deletions}
                  onPress={() => open(file())}
                />
              )}
            </Each>
          </Scroll>
        )}
      </If>
    </View>
  );
}

export function initGit() {
  const info = repo();
  if (!info) return;
  prompt.set({
    title: t("初始化 Git？", "Initialize Git?"),
    detail: info.path + t(" 将创建本地基准提交。", " will get a local baseline commit."),
    action: t("初始化", "Initialize"),
    submit: () =>
      perform(t("初始化…", "Initializing…"), async () => {
        await call("initRepo", info.path);
        await openRepo(info.path);
      }),
  });
}
function cleanupDraft(item: WorktreeStatus) {
  const dir = repo()!.path;
  prompt.set({
    title: t("清理草稿？", "Clean up draft?"),
    detail:
      item.worktreePath + "\n" + t("移除工作树，保留本地分支。", "Removes this worktree and keeps the local branch."),
    danger: true,
    action: t("清理", "Clean up"),
    submit: () =>
      perform(t("正在清理…", "Cleaning…"), async () => {
        if (task()?.worktreePath === item.worktreePath) await switchDraft(null);
        await call("cleanupWorktree", dir, item.worktreePath, item.branch, !item.isManaged, false, false);
        await refreshStatus();
      }),
  });
}
function Progress(p: { item: WorktreeStatus }) {
  return (
    <View class="gap-1" tooltip={<Tip text={p.item.statusSummary} />}>
      <View class="flex-row items-center">
        <Text class="flex-1 text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
          {p.item.statusSummary}
        </Text>
        <Hint text={Math.round(p.item.progressPercent) + "%"} />
      </View>
      <View class="flex-row gap-1">
        <Each of={p.item.steps ?? []}>
          {(step) => (
            <View class="flex-1 gap-1">
              <View
                class="h-1.5 rounded-full"
                style={{
                  backgroundColor: token(
                    step().state === "done"
                      ? "success"
                      : step().state === "active"
                        ? "primary"
                        : step().state === "warning"
                          ? "destructive"
                          : "border"
                  ),
                }}
              />
              <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {step().label}
              </Text>
            </View>
          )}
        </Each>
      </View>
      <If when={!p.item.steps?.length}>
        <View class="h-1.5 rounded-full bg-border">
          <View
            class="h-full rounded-full bg-primary"
            style={{ width: (Math.min(100, Math.max(0, p.item.progressPercent)) + "%") as `${number}%` }}
          />
        </View>
      </If>
    </View>
  );
}
export function Overview() {
  return (
    <View class="flex-1">
      <TitleBar class="h-12 items-center gap-1 border-b border-border px-3">
        <If when={!sidebar().open}>
          <Action title={t("显示侧栏", "Sidebar")} compact icon="PanelLeft" onPress={toggleSidebar} />
        </If>
        <Text class="flex-1 text-sm font-semibold text-foreground">{t("草稿总览", "All drafts")}</Text>
        <Action icon="RefreshCw" title={t("刷新状态", "Refresh")} onPress={() => refreshStatus(true)} />
        <Action id="new-draft" icon="Plus" primary title={t("新建草稿", "New draft")} onPress={createDraft} />
        <Action title={t("关闭", "Close")} compact icon="X" onPress={() => overview.set(false)} />
      </TitleBar>
      <Scroll class="flex-1" contentClass="gap-4 p-7">
        <Heading text={repo()?.name ?? ""} />
        <If when={!report()?.items?.length}>
          <Hint
            text={t(
              "暂无草稿。新建草稿后，可以在独立工作树中修改文档。",
              "No drafts yet. Each new draft gets an isolated worktree."
            )}
          />
        </If>
        <Each of={report()?.items ?? []} key={(item) => item.worktreePath}>
          {(item) => (
            <View class="gap-2 rounded-xl border border-border bg-popover p-4">
              <View class="flex-row items-center gap-1">
                <View class="flex-1">
                  <Heading text={item().title || item().branch} />
                  <Hint
                    text={
                      item().branch +
                      " · " +
                      (item().isManaged ? t("我的草稿", "My draft") : t("外部工作树", "External worktree"))
                    }
                  />
                </View>
                <If when={item().pr}>
                  <Action
                    title={"#" + item().pr!.number}
                    icon="ArrowUpRight"
                    onPress={() => call("openExternalURL", item().pr!.url)}
                  />
                </If>
                <Action
                  title={t("打开", "Open")}
                  id={"worktree-" + item().id}
                  disabled={item().isPrunable}
                  onPress={() => {
                    const draft = drafts().find((x) => x.worktreePath === item().worktreePath);
                    if (draft) return switchDraft(draft);
                    return call("revealInFinder", item().worktreePath);
                  }}
                />
                <Action
                  title={t("清理", "Clean up")}
                  icon="Trash2"
                  danger
                  disabled={!item().canCleanSafely}
                  onPress={() => cleanupDraft(item())}
                />
              </View>
              <Progress item={item()} />
              <If when={item().warnings?.length}>
                <Hint text={item().warnings!.join(" · ")} />
              </If>
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}

const submissions = signal<Record<string, SubmitResult>>({});
export function Review() {
  const info = repo()!;
  const initial = task();
  const draft = () => drafts().find((item) => item.id === initial?.id) ?? initial;
  const changes = () => (draft() ? (draft()?.changedFiles ?? []) : (mainStatus()?.changedFiles ?? []));
  const title = signal(initial?.title ?? "");
  const note = signal(initial?.note ?? "");
  const id = initial?.id ?? "";
  const result = () => submissions()[id];
  const readOnly = () => !!initial && initial.owner !== "user";
  run(async () => {
    await flush();
    await refreshStatus();
  });
  function commit(push: boolean) {
    const description = title().trim();
    prompt.set({
      title: push
        ? t("提交并推送到远端？", "Commit and push to the remote?")
        : t("提交全部本地更改？", "Commit all local changes?"),
      detail: description + "\n" + info.path,
      action: push ? t("提交并推送", "Commit and push") : t("提交", "Commit"),
      submit: () =>
        perform(t("提交中…", "Committing…"), async () => {
          const outcome = await call("commitMain", info.path, description, push);
          mainStatus.set(outcome.status);
          title.set("");
          await refreshStatus();
          notify(
            outcome.pushError || (outcome.pushed ? t("已推送", "Pushed") : t("已在本地提交", "Committed locally"))
          );
        }),
    });
  }
  function submit() {
    prompt.set({
      title: info.hasRemote
        ? t("提交、推送并创建 PR？", "Commit, push and open a PR?")
        : t("提交草稿更改？", "Commit draft changes?"),
      detail: title() + "\n" + initial!.branch,
      action: t("提交审核", "Submit for review"),
      submit: () =>
        perform(t("提交审核…", "Submitting…"), async () => {
          const value = await call("submitTask", info.path, id, title(), note());
          submissions.update((prev) => ({ ...prev, [id]: value }));
          await refreshStatus();
        }),
    });
  }
  function merge() {
    const tool = runner();
    if (!tool || !initial) return;
    prompt.set({
      title: t("让 Agent 执行合并？", "Let the agent merge this draft?"),
      detail: t(
        "会修改主分支。请先确认差异和合并指令。",
        "This changes the main branch. Review the diff and instructions first."
      ),
      action: t("执行合并", "Run merge"),
      submit: async () => {
        await flush();
        const text = await call("generateMergePrompt", info.path, id);
        await call("runMergeAgent", id, tool, initial.worktreePath, text);
      },
    });
  }
  function move() {
    prompt.set({
      title: t("将主分支更改移至新草稿", "Move changes to a new draft"),
      field: t("草稿标题", "Draft name"),
      action: t("移动", "Move"),
      submit: (value) =>
        perform(t("移动中…", "Moving…"), async () => {
          const created = await call("moveMainChangesToDraft", info.path, value);
          await switchDraft(created);
        }),
    });
  }
  function discard() {
    prompt.set({
      title: initial
        ? t("删除草稿及其分支？", "Delete draft and its branch?")
        : t("放弃主分支的所有更改？", "Discard all changes on main?"),
      detail:
        (initial?.worktreePath ?? info.path) +
        "\n" +
        t("本地未提交的内容将丢失，此操作不可撤销。", "Uncommitted content will be lost. This cannot be undone."),
      danger: true,
      action: t("确认放弃", "Discard"),
      submit: () =>
        perform(t("处理中…", "Working…"), async () => {
          if (initial) {
            await call("discardTask", info.path, initial.id);
            await switchDraft(null);
          } else {
            await call("discardMainChanges", info.path);
            await switchDraft(null);
          }
          await refreshStatus();
        }),
    });
  }
  return (
    <Scroll class="flex-1" contentClass="gap-3 p-3">
      <View class="flex-row items-center">
        <Text class="flex-1 text-[14px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
          {initial?.title ?? mainStatus()?.branch ?? info.defaultBranch}
        </Text>
        <Action
          compact
          icon="RefreshCw"
          title={t("刷新", "Refresh")}
          onPress={async () => {
            await flush();
            await refreshStatus(true);
          }}
        />
      </View>
      <Heading text={t("1. 检查改动", "1. Review changes")} />
      <If when={!changes().length}>
        <Hint text={t("暂无更改", "No changes")} />
      </If>
      <Each of={changes()}>
        {(file) => (
          <Row
            icon="FileCode2"
            title={file().path}
            suffix={file().status}
            id={"change-" + file().path}
            onPress={() =>
              diff({
                dir: root(),
                path: file().path,
                base: initial?.baseBranch ?? "HEAD",
                label: t("文件更改", "Changes"),
              })
            }
          />
        )}
      </Each>
      <If
        when={readOnly()}
        else={
          <>
            <Heading
              text={initial ? t("2. 提交审核", "2. Submit for review") : t("2. 提交到主分支", "2. Commit to main")}
            />
            <Field id="commit-title" state={title} placeholder={t("说明这次改动", "Describe this change")} />
            <If
              when={initial}
              else={
                <>
                  <View class="flex-row flex-wrap gap-1">
                    <Action
                      id="commit-local"
                      primary
                      title={t("本地提交", "Commit locally")}
                      disabled={!title().trim() || !changes().length || busy()}
                      onPress={() => commit(false)}
                    />
                    <If when={info.hasRemote}>
                      <Action
                        title={t("提交并推送", "Commit and push")}
                        disabled={
                          busy() ||
                          (!mainStatus()?.unpushedCount && !changes().length) ||
                          (!!changes().length && !title().trim())
                        }
                        onPress={() => commit(true)}
                      />
                    </If>
                  </View>
                  <If when={!!changes().length}>
                    <Action title={t("移至新草稿", "Move to draft")} icon="GitBranch" onPress={move} />
                  </If>
                </>
              }
            >
              <Field state={note} lines={3} placeholder={t("审核说明（可选）", "Review notes (optional)")} />
              <Action
                primary
                id="submit"
                title={
                  info.hasRemote ? t("提交并创建 PR", "Commit and open PR") : t("提交到草稿分支", "Commit to draft")
                }
                disabled={busy() || !title().trim()}
                onPress={submit}
              />
              <If when={result()?.warning}>
                <Hint text={result()!.warning!} />
              </If>
              <If when={draft()?.pr}>
                {(pr) => (
                  <Action
                    icon="ArrowUpRight"
                    title={"PR #" + pr().number + " · " + pr().state}
                    onPress={() => call("openExternalURL", pr().url)}
                  />
                )}
              </If>
              <View class="h-px bg-border" />
              <Heading text={t("合并指令", "Merge instructions")} />
              <If when={result()?.prompt}>
                <View class="max-h-44" selectable>
                  <Scroll>
                    <Hint text={result()!.prompt} />
                  </Scroll>
                </View>
              </If>
              <Action
                icon="Copy"
                title={t("复制最新合并指令", "Copy merge instructions")}
                onPress={async () => {
                  await Clipboard.writeText(await call("generateMergePrompt", info.path, id));
                  notify(t("已复制", "Copied"));
                }}
              />
              <ProviderPicker />
              <Action
                title={t("让 Agent 合并", "Merge with agent")}
                disabled={!runner() || logs()["merge:" + id]?.status === "running"}
                onPress={merge}
              />
              <Log id={"merge:" + id} />
            </If>
            <If when={initial || !!changes().length}>
              <Action
                danger
                title={initial ? t("删除草稿", "Delete draft") : t("放弃全部更改", "Discard all changes")}
                icon="Trash2"
                onPress={discard}
              />
            </If>
          </>
        }
      >
        <Hint text={t("外部工作树仅供查看", "External worktrees are read only")} />
      </If>
    </Scroll>
  );
}
