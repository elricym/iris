import { Input } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { Scroll, signal, Text, View, windowSize, type PasteEvent } from "nsh";
import type { IngestBlob } from "../src/mygo";
import { t } from "./preferences";
import { call } from "./service";
import { ProviderPicker, runner } from "./agents";
import { Action, Field, Hint, Modal, Row, Spacer } from "./ui";
import { busy, openExternal, perform, repo, run, setTab, sheet, switchDraft } from "./workbench";

const paths = signal<string[]>([]);
const blobs = signal<IngestBlob[]>([]);
const material = signal("");
const instructions = signal("");
const error = signal("");
export const dropping = signal(false);
function filePaths(uris: string[]) {
  return uris.flatMap((value) => {
    try {
      const url = new URL(value);
      if (url.protocol === "file:" && (!url.hostname || url.hostname === "localhost"))
        return [decodeURIComponent(url.pathname)];
    } catch {}
    return [];
  });
}
function add(files: string[]) {
  paths.update((list) => [...new Set([...list, ...files])]);
}
export function drop(e: { uris: string[]; links: string[]; pagePosition?: { x: number; y: number } }) {
  dropping.set(false);
  const files = filePaths(e.uris);
  if (sheet() === "inbox" || e.links.length || (repo() && (e.pagePosition?.x ?? 0) > windowSize().width / 2)) {
    add(files);
    if (e.links.length) material.set([material(), ...e.links].filter(Boolean).join("\n"));
    sheet.set("inbox");
  } else
    run(async () => {
      for (const path of files) await openExternal(path);
    });
}
async function pasted(e: PasteEvent) {
  if (e.tooLarge.length) error.set(t("大文件请从 Finder 拖入", "Drag larger files from Finder"));
  if (e.uris.length) {
    add(filePaths(e.uris));
    return;
  }
  for (const file of e.files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let data = "";
    for (let offset = 0; offset < bytes.length; offset += 0x4000)
      data += String.fromCharCode(...bytes.subarray(offset, offset + 0x4000));
    blobs.update((list) => [...list, { name: file.name || "pasted.png", base64: btoa(data) }]);
  }
}
export function DropHint() {
  return (
    <If when={dropping()}>
      <View class="absolute inset-0 flex-row gap-3 bg-background/90 p-8" style={{ pointerEvents: "none" }}>
        <Each
          of={repo() ? [t("查看", "Open"), t("交给 Agent 整理导入", "Organize with an agent")] : [t("打开", "Open")]}
        >
          {(label) => (
            <View class="flex-1 items-center justify-center rounded-2xl bg-accent">
              <Text class="text-xl font-semibold text-accent-foreground">{label()}</Text>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
export function Inbox() {
  const close = () => sheet.set(null);
  async function submit() {
    const tool = runner(),
      info = repo();
    if (!tool || !info?.isGitRepo) return;
    const urls: string[] = [],
      lines: string[] = [];
    for (const line of material().split("\n")) {
      if (/^https?:\/\/\S+$/i.test(line.trim())) urls.push(line.trim());
      else lines.push(line);
    }
    const text = lines.join("\n").trim();
    try {
      await perform(t("正在创建收件箱草稿…", "Creating an inbox draft…"), async () => {
        const result = await call("ingestToProject", info.path, tool, {
          paths: paths(),
          blobs: blobs(),
          urls,
          texts: text ? [text] : [],
          note: instructions().trim(),
        });
        paths.set([]);
        blobs.set([]);
        material.set("");
        instructions.set("");
        error.set("");
        if (repo()?.path === info.path) await switchDraft(result.task);
        close();
        setTab("ai");
      });
    } catch (err) {
      error.set(String(err));
    }
  }
  return (
    <Modal title={t("交给 Agent 整理导入", "Organize with an agent")} close={close} width={600} height={590}>
      <Hint
        text={
          repo()?.isGitRepo
            ? t(
                "创建独立草稿。所选资料和链接将交给选定的 CLI 处理。",
                "Creates a separate draft. Files and links go to the selected CLI."
              )
            : t("请先打开 Git 仓库", "Open a Git repository first")
        }
      />
      <View class="flex-row items-center">
        <Action
          icon="FilePlus"
          title={t("选择文件", "Add files")}
          onPress={async () => add(await FileDialog.openFiles())}
        />
        <Action
          icon="FolderPlus"
          title={t("选择目录", "Add folder")}
          onPress={async () => add(await FileDialog.openFolders())}
        />
      </View>
      <Scroll class="flex-1">
        <Each of={paths()}>
          {(path) => (
            <Row title={path()} icon="X" onPress={() => paths.update((items) => items.filter((x) => x !== path()))} />
          )}
        </Each>
        <Each of={blobs()}>
          {(blob) => (
            <Row
              title={blob().name}
              icon="X"
              onPress={() => blobs.update((items) => items.filter((x) => x !== blob()))}
            />
          )}
        </Each>
      </Scroll>
      <View onFileDrop={drop}>
        <Input
          testID="materials"
          multiline
          pasteMaxSize={25 * 1024 * 1024}
          onPaste={(e) => run(() => pasted(e))}
          value={material()}
          onChange={(e) => material.set(e.value)}
          placeholder={t("拖入文件、粘贴链接、截图或文本", "Drop files or paste links, images and text")}
          class="h-28 rounded-lg border border-input bg-background p-3 text-[13px] text-foreground focus:border-primary"
        />
      </View>
      <Field state={instructions} lines={2} placeholder={t("整理要求（可选）", "Optional instructions")} />
      <If when={error()}>
        <Text class="text-[13px] text-destructive">{error()}</Text>
      </If>
      <View class="flex-row items-center">
        <ProviderPicker />
        <Spacer />
        <Action
          id="ingest"
          primary
          title={t("开始整理", "Organize")}
          icon="Inbox"
          disabled={
            !runner() || busy() || !repo()?.isGitRepo || !(paths().length || blobs().length || material().trim())
          }
          onPress={submit}
        />
      </View>
    </Modal>
  );
}
