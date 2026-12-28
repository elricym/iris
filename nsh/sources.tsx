import { cleanup, effect, List, Scroll, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { readFile } from "fs/promises";
import type { GDriveBrowseItem, GDriveMount, GDriveOAuthClientStatus, NotionMount, RemoteItem } from "../src/mygo";
import { mountFromItem } from "../src/lib/notionMounts";
import { t } from "./preferences";
import { call, cancelable } from "./service";
import { Action, Field, Heading, Hint, Modal, Row, Spacer } from "./ui";
import { manage, sourcePicker } from "./sidebar";
import {
  busy,
  current,
  drive,
  flush,
  notion,
  notify,
  openFile,
  pages,
  perform,
  prompt,
  refreshSources,
  refreshTree,
  repo,
  root,
  run,
  sheet,
  switchDraft,
  writable,
  type Source,
} from "./workbench";

const title = (source: Source) => (source === "notion" ? "Notion" : "Google Drive");
const state = (source: Source) => (source === "notion" ? notion() : drive());

export function SourceSettings(p: { source: Source }) {
  const src = p.source;
  const status = () => state(src);
  const error = signal("");
  const pending = signal(false);
  const client = signal<GDriveOAuthClientStatus | null>(null);
  const secret = signal("");
  if (src === "gdrive")
    call("getGDriveOAuthClientStatus")
      .then((value) => client.set(value))
      .catch((err) => error.set(String(err)));
  cleanup(() => {
    if (pending()) run(() => call("cancelSourceAuth", src));
  });
  async function connect(mode: string) {
    error.set("");
    pending.set(true);
    const token = secret().trim();
    secret.set("");
    try {
      await call("connectSource", src, mode, mode === "rest-token" ? token : "");
      await refreshSources();
    } catch (err) {
      error.set(String(err));
    } finally {
      pending.set(false);
    }
  }
  function disconnect() {
    prompt.set({
      title: t("断开连接并清除缓存？", "Disconnect and clear cache?"),
      detail:
        title(src) + t(" 的本机授权和挂载会从两个版本移除。", " access and mounts will be removed from both versions."),
      danger: true,
      action: t("断开", "Disconnect"),
      submit: async () => {
        await flush();
        await call("disconnectSource", src);
        pages.update((all) => all.filter((page) => page.source !== src));
        await refreshSources();
      },
    });
  }
  async function loadCredentials() {
    const path = await FileDialog.openFile({
      title: "credentials.json",
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!path) return;
    const raw = await readFile(path, "utf8");
    client.set(await call("configureGDriveOAuthClient", raw, "", ""));
  }
  return (
    <View class="gap-2 rounded-lg bg-muted p-3">
      <If when={status()?.connected}>
        <Hint text={status()?.accountLabel || status()?.workspaceName || title(src)} />
        <View class="flex-row items-center gap-1">
          <Action title={t("管理挂载", "Manage mounts")} icon="FolderPlus" onPress={() => manage(src)} />
          <Action
            title={t("同步", "Sync")}
            icon="RefreshCw"
            onPress={async () => {
              if (src === "notion") notion.set(await call("syncNotionNow"));
              else drive.set(await call("syncGDriveNow"));
            }}
          />
          <Spacer />
          <Action title={t("断开", "Disconnect")} danger onPress={disconnect} />
        </View>
        <Hint text={status()?.lastError || status()?.lastSyncedAt || ""} />
      </If>
      <If when={!status()?.connected || status()?.needsReauth}>
        <If
          when={pending()}
          else={
            <If
              when={src === "notion"}
              else={
                <View class="gap-2">
                  <View class="flex-row items-center">
                    <Action
                      title={t("选择授权文件", "Pick files")}
                      primary
                      disabled={!client()?.configured}
                      onPress={() => connect("google-picker")}
                    />
                    <Action
                      title={t("只读访问整个云盘", "Full Drive · read only")}
                      disabled={!client()?.configured}
                      onPress={() => connect("google-oauth")}
                    />
                  </View>
                  <View class="flex-row items-center">
                    <Action
                      title={t("导入桌面 OAuth 配置", "Choose desktop OAuth JSON")}
                      icon="File"
                      onPress={loadCredentials}
                    />
                    <If when={client()?.source === "custom"}>
                      <Action
                        title={t("清除", "Clear")}
                        onPress={() =>
                          prompt.set({
                            title: t("清除 OAuth 配置？", "Clear OAuth client?"),
                            action: t("清除", "Clear"),
                            danger: true,
                            submit: async () => client.set(await call("clearGDriveOAuthClient")),
                          })
                        }
                      />
                    </If>
                  </View>
                  <Hint
                    text={
                      client()?.clientIdHint ??
                      t("需要 Google 桌面客户端的 credentials.json", "Requires a Google Desktop credentials.json")
                    }
                  />
                </View>
              }
            >
              <View class="flex-row">
                <Action title={t("浏览器授权", "Authorize in browser")} primary onPress={() => connect("mcp-oauth")} />
              </View>
              <View class="flex-row items-center gap-1">
                <View class="flex-1">
                  <Field id="notion-token" state={secret} secret placeholder="Notion Internal Token" />
                </View>
                <Action
                  title={t("用令牌连接", "Connect with token")}
                  disabled={!secret().trim()}
                  onPress={() => connect("rest-token")}
                />
              </View>
            </If>
          }
        >
          <Action title={t("取消授权", "Cancel sign-in")} onPress={() => call("cancelSourceAuth", src)} />
        </If>
      </If>
      <If when={error()}>
        <Text class="text-xs text-destructive">{error()}</Text>
      </If>
    </View>
  );
}

type Candidate = GDriveBrowseItem | RemoteItem;
interface ImportTarget {
  source: Source;
  id: string;
  kind: string;
  name: string;
}
export const importing = signal<ImportTarget | null>(null);
export function importDialog(target?: ImportTarget) {
  const page = current();
  importing.set(
    target ?? (page?.source ? { source: page.source, id: page.path, kind: page.data.stat.kind, name: page.name } : null)
  );
  if (importing()) sheet.set("import");
}

export function MountPicker() {
  const src = sourcePicker(),
    original = state(src),
    scopeKey = original?.scopeKey;
  const pickOnly = src === "gdrive" && !!drive()?.pickerOnly;
  const mounts = signal<(GDriveMount | NotionMount)[]>(original?.mounts ?? []);
  const query = signal("");
  const busy = signal(false);
  const scope = signal("my-drive");
  const trail = signal<Candidate[]>([]);
  const items = signal<Candidate[]>([]);
  const message = signal("");
  const close = () => sheet.set(null);
  effect(() => {
    if (pickOnly || !original?.connected) return;
    const q = query().trim(),
      parent = trail().at(-1),
      area = scope();
    const controller = new AbortController();
    busy.set(true);
    message.set("");
    const timer = setTimeout(
      async () => {
        try {
          const list =
            src === "gdrive"
              ? await cancelable(controller.signal, "browseGDrive", area, parent?.id ?? "", q, "")
              : parent
                ? await cancelable(controller.signal, "listNotionDatabaseEntries", parent.id)
                : await cancelable(controller.signal, "browseNotion", q);
          if (!controller.signal.aborted)
            items.set(
              parent && src === "notion" && q
                ? list.filter((item) => item.title.toLowerCase().includes(q.toLowerCase()))
                : list
            );
        } catch (err) {
          if (!controller.signal.aborted) message.set(String(err));
        } finally {
          if (!controller.signal.aborted) busy.set(false);
        }
      },
      q ? 220 : 0
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  });
  const has = (id: string) => mounts().some((item) => item.id === id);
  const remove = (id: string) => mounts.update((all) => all.filter((item) => item.id !== id));
  function toggle(item: Candidate) {
    if (has(item.id)) {
      remove(item.id);
      return;
    }
    const parentTitle = trail().at(-1)?.title;
    const mount =
      src === "notion"
        ? mountFromItem(item, parentTitle)
        : {
            id: item.id,
            kind: item.kind,
            title: item.title,
            mimeType: (item as GDriveBrowseItem).mimeType,
            url: item.url,
            parentTitle,
          };
    mounts.update((all) => [...all, mount]);
  }
  async function apply() {
    if (!scopeKey || scopeKey !== state(src)?.scopeKey)
      throw new Error(t("账号已变化，请重新打开", "Account changed. Reopen the picker."));
    busy.set(true);
    try {
      if (src === "notion") notion.set(await call("setNotionMounts", mounts()));
      else drive.set(await call("setGDriveMounts", mounts()));
      close();
    } catch (err) {
      message.set(String(err));
    } finally {
      busy.set(false);
    }
  }
  return (
    <Modal title={title(src) + "  ·  " + t("挂载", "Mounts")} width={720} height={600} close={close}>
      <If
        when={!original?.connected}
        else={
          <>
            <If
              when={pickOnly}
              else={
                <>
                  <If when={src === "gdrive"}>
                    <View class="flex-row gap-1">
                      <Each of={["my-drive", "shared-with-me", "shared-drives"]}>
                        {(key) => (
                          <Action
                            active={scope() === key()}
                            title={
                              key() === "my-drive"
                                ? t("我的云端硬盘", "My Drive")
                                : key() === "shared-with-me"
                                  ? t("与我共享", "Shared with me")
                                  : t("共享云端硬盘", "Shared drives")
                            }
                            onPress={() => {
                              scope.set(key());
                              trail.set([]);
                            }}
                          />
                        )}
                      </Each>
                    </View>
                  </If>
                  <If when={trail().length}>
                    <Action
                      icon="ChevronLeft"
                      title={trail().at(-1)?.title ?? ""}
                      onPress={() => {
                        trail.update((all) => all.slice(0, -1));
                        query.set("");
                      }}
                    />
                  </If>
                  <Field state={query} placeholder={t("搜索或粘贴链接", "Search or paste a link")} autoFocus />
                  <List each={items()} estimatedItemSize={46} class="flex-1">
                    {(item) => (
                      <View class="flex-row items-center">
                        <View class="flex-1">
                          <Row
                            title={item().title || item().id}
                            detail={item().kind}
                            selected={has(item().id)}
                            icon={has(item().id) ? "Check" : "Plus"}
                            onPress={() => toggle(item())}
                          />
                        </View>
                        <If when={item().kind === "folder" || item().kind === "database"}>
                          <Action
                            icon="ChevronRight"
                            title={t("展开", "Browse")}
                            compact
                            onPress={() => {
                              trail.update((all) => [...all, item()]);
                              query.set("");
                            }}
                          />
                        </If>
                      </View>
                    )}
                  </List>
                </>
              }
            >
              <Action
                icon="Plus"
                primary
                title={t("在 Google 中选择文件", "Choose files with Google")}
                onPress={async () => {
                  drive.set(await call("pickGDriveFiles"));
                  mounts.set(drive()?.mounts ?? []);
                }}
              />
            </If>
            <Heading text={t("已选择 ", "Selected ") + mounts().length} />
            <Scroll style={{ height: pickOnly ? 260 : 114 }}>
              <Each of={mounts()} key={(m) => m.id}>
                {(m) => (
                  <View class="flex-row items-center">
                    <Text class="flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                      {m().title || m().id}
                    </Text>
                    <Action
                      small
                      icon="FolderPlus"
                      title={t("导入", "Import")}
                      onPress={() =>
                        importDialog({ source: src, id: m().id, kind: m().kind, name: m().title ?? m().id })
                      }
                    />
                    <Action small icon="X" compact title={t("移除", "Remove")} onPress={() => remove(m().id)} />
                  </View>
                )}
              </Each>
            </Scroll>
            <View class="flex-row items-center">
              <Hint text={message() || (busy() ? t("载入中…", "Loading…") : "")} />
              <Spacer />
              <Action title={t("保存挂载", "Save mounts")} primary disabled={busy()} onPress={apply} />
            </View>
          </>
        }
      >
        <Action title={t("连接数据源", "Connect")} onPress={() => sheet.set("settings")} />
      </If>
    </Modal>
  );
}

export function ImportDialog() {
  const item = importing()!;
  const dir = signal<string>(item.source);
  const children = signal(item.kind === "folder" || item.kind === "database");
  const metadata = signal(true);
  const images = signal(false);
  const overwrite = signal(false);
  const scope = state(item.source)?.scopeKey;
  const error = signal("");
  const close = () => {
    if (!busy()) sheet.set(null);
  };
  async function save() {
    const info = repo();
    if (!info?.isGitRepo || !scope || state(item.source)?.scopeKey !== scope) return;
    const req = {
      id: item.id,
      targetDir: dir().trim(),
      includeChildren: children(),
      frontmatter: metadata(),
      downloadImages: images(),
      conflict: overwrite() ? "overwrite" : "rename",
    };
    try {
      await perform(t("正在导入…", "Importing…"), async () => {
        if (!writable()) await switchDraft(await call("createTask", info.path, t("导入 ", "Import ") + item.name));
        const dest = root();
        if (!writable() || info.path !== repo()?.path) throw new Error(t("工作区已切换", "Workspace changed"));
        const result =
          item.source === "gdrive"
            ? await call("importGDriveToRepo", dest, req)
            : await call("importNotionToRepo", dest, req);
        if (dest === root()) {
          await refreshTree();
          if (result.mainPath) await openFile(result.mainPath);
        }
        sheet.set(null);
        notify(
          t("已导入 ", "Imported ") +
            (result.files?.length ?? 0) +
            t(" 个文件", " files") +
            (result.warnings?.length ? " · " + result.warnings.join(" · ") : "")
        );
      });
    } catch (err) {
      error.set(String(err));
    }
  }
  const options = [
    { state: children, label: t("包含子项", "Include children") },
    { state: metadata, label: t("保留来源信息", "Add source frontmatter") },
    { state: images, label: t("下载文中图片", "Download images") },
    { state: overwrite, label: t("覆盖同名文件", "Overwrite conflicts") },
  ];
  return (
    <Modal title={t("导入到仓库", "Import to repository")} width={550} close={close}>
      <Heading text={item.name} />
      <Hint
        text={
          repo()?.isGitRepo
            ? writable()
              ? root()
              : t("导入到新草稿", "Import into a new draft")
            : t("请先打开 Git 仓库", "Open a Git repository first")
        }
      />
      <Field state={dir} placeholder={t("目标文件夹", "Destination folder")} />
      <View class="flex-row flex-wrap gap-1">
        <Each of={options}>
          {(opt) => (
            <Action
              title={opt().label}
              active={opt().state()}
              icon={opt().state() ? "Check" : "Square"}
              onPress={() => opt().state.update((v) => !v)}
            />
          )}
        </Each>
      </View>
      <Hint
        text={
          error() ||
          (overwrite()
            ? t("同名文件将被替换", "Existing files will be replaced")
            : t("遇到同名文件时自动改名", "Rename on conflict"))
        }
      />
      <View class="flex-row justify-end">
        <Action
          title={t("导入", "Import")}
          primary
          disabled={busy() || !repo()?.isGitRepo || !dir().trim()}
          onPress={() => {
            if (overwrite())
              prompt.set({
                title: t("确认覆盖已有文件？", "Replace existing files?"),
                action: t("覆盖并导入", "Overwrite and import"),
                danger: true,
                submit: save,
              });
            else return save();
          }}
        />
      </View>
    </Modal>
  );
}
