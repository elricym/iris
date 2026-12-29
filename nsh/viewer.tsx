import { computed, effect, Image, signal, Text, Video, View, WebView, windowSize } from "nsh";
import { DataTable } from "nsh/base";
import { parseDelimited } from "../src/lib/delimited";
import { mediaKindOf } from "../src/lib/localMedia";
import { t } from "./preferences";
import { call, cancelable } from "./service";
import { Action, Field, Hint, Modal } from "./ui";
import { repo, type Page } from "./workbench";

const playing = signal("");
export const enlarged = signal("");
export function Lightbox() {
  return (
    <If when={enlarged()}>
      <Modal
        title={t("图片", "Image")}
        width={windowSize().width - 90}
        height={windowSize().height - 95}
        close={() => enlarged.set("")}
      >
        <Image src={enlarged()} class="flex-1" style={{ objectFit: "contain" }} />
      </Modal>
    </If>
  );
}

function Picture(p: { url: string; alt: string; inline?: boolean }) {
  const size = signal({ width: 560, height: 260 });
  const width = signal(720);
  const height = () => Math.min(windowSize().height - 110, size().height * Math.min(1, width() / size().width));
  return (
    <View
      role="button"
      focusable
      accessibilityLabel={p.alt}
      class="items-center justify-center rounded-lg focus-visible:bg-secondary"
      style={{ height: p.inline ? height() : undefined, flex: p.inline ? undefined : 1 }}
      onLayout={(e) => width.set(e.bounds.size.width)}
      onPress={() => enlarged.set(p.url)}
    >
      <Image
        src={p.url}
        accessibilityLabel={p.alt}
        onLoad={(e) => {
          if (e.size.width > 0) size.set(e.size);
        }}
        style={{ objectFit: "contain", width: Math.min(width(), size().width), height: height() }}
      />
    </View>
  );
}
function Player(p: { url: string; name: string; inline?: boolean }) {
  const failed = signal(false);
  return (
    <View
      style={{
        height: p.inline ? (mediaKindOf(p.name) === "audio" ? 92 : 340) : undefined,
        flex: p.inline ? undefined : 1,
      }}
      class="gap-2 py-2"
    >
      <Video
        src={p.url}
        controls
        paused={playing() !== p.url}
        onEnd={() => playing.set("")}
        onError={() => failed.set(true)}
        class="flex-1 rounded-lg bg-secondary"
      />
      <View class="flex-row items-center gap-2">
        <Action
          icon={playing() === p.url ? "Square" : "Film"}
          title={playing() === p.url ? t("暂停", "Pause") : t("播放", "Play")}
          onPress={() => playing.set(playing() === p.url ? "" : p.url)}
        />
        <Hint
          text={
            failed()
              ? t("此格式无法播放，请使用系统应用打开", "Unsupported media. Open with the system player.")
              : p.name
          }
        />
      </View>
    </View>
  );
}
export function EditorImage(p: { page: Page; src: string; alt: string; onPress: () => void }) {
  return <InlineAsset page={p.page} url={p.src} alt={p.alt} edit={p.onPress} />;
}
export function InlineAsset(p: { page: Page; url: string; alt: string; edit?: () => void }) {
  const url = signal("");
  const loading = signal(false);
  let pending: AbortController | undefined;
  async function loadPicture() {
    if (loading() || p.page.source || !/^https?:\/\//i.test(p.url)) return;
    const active = (pending = new AbortController());
    loading.set(true);
    try {
      const data = await cancelable(active.signal, "loadRemotePicture", p.url);
      if (!active.signal.aborted) url.set(data);
    } finally {
      if (pending === active) loading.set(false);
    }
  }
  effect(() => {
    const page = p.page,
      src = p.url;
    let live = true;
    url.set("");
    loading.set(false);
    // Markdown from a remote source cannot acquire local file permissions.
    // Never request arbitrary network images while rendering a document.
    if (page.source === "gdrive" && /^http:\/\/127\.0\.0\.1:\d+\/v\//.test(src)) url.set(src);
    else if (/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(src)) url.set(src);
    else if (page.dir && !page.source && (/^file:\/\//i.test(src) || !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(src))) {
      call("resolveLocalLink", page.dir, repo()?.path ?? page.dir, page.path, src)
        .then((link) => call("getFileURL", page.dir, link.path))
        .then((value) => {
          if (live) url.set(value);
        })
        .catch(() => {});
    }
    return () => {
      live = false;
      pending?.abort();
      pending = undefined;
    };
  });
  return (
    <If
      when={url()}
      else={
        <If
          when={!p.page.source && /^https?:\/\//i.test(p.url)}
          else={<Hint text={p.alt || t("图片不可用", "Image unavailable")} />}
        >
          <Action
            id="load-external-image"
            small
            icon="FileImage"
            disabled={loading()}
            title={loading() ? t("正在加载图片…", "Loading image…") : t("加载外部图片", "Load external image")}
            onPress={loadPicture}
          />
        </If>
      }
    >
      <If
        when={mediaKindOf(p.url)}
        else={
          <If when={p.edit} else={<Picture url={url()} inline alt={p.alt} />}>
            <View
              testID="inline-image"
              class="flex-1 items-center"
              role="button"
              focusable
              accessibilityLabel={p.alt || t("编辑图片", "Edit image")}
              onPress={() => p.edit?.()}
            >
              <Image src={url()} class="w-full" style={{ height: 200, objectFit: "contain" }} />
            </View>
          </If>
        }
      >
        <Player url={url()} name={p.url} inline />
      </If>
    </If>
  );
}
function Table(p: { page: Page }) {
  const filter = signal("");
  const [head = [], ...rows] = parseDelimited(p.page.buffer.text, p.page.data.stat.ext === ".tsv" ? "\t" : ",");
  const columns = head.map((title, i) => ({
    key: String(i),
    title,
    width: Math.min(350, Math.max(145, title.length * 9 + 35)),
  }));
  const data = computed(() => {
    const q = filter().trim().toLowerCase();
    return q ? rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(q))) : rows;
  });
  return (
    <View class="flex-1 gap-2 p-3">
      <View class="flex-row items-center gap-3">
        <View class="flex-1">
          <Field state={filter} placeholder={t("筛选表格内容", "Filter rows")} />
        </View>
        <Hint text={data().length + " / " + rows.length} />
      </View>
      <DataTable
        columns={columns}
        data={data()}
        resizableColumns
        rowHeader
        stripe
        class="flex-1 rounded-lg border border-border"
        classes={{
          header: "bg-secondary",
          headerCell: "px-3 text-secondary-foreground font-semibold",
          row: "bg-background",
          rowOdd: "bg-muted",
          rowHover: "bg-secondary",
          rowHeader: "bg-muted text-muted-foreground",
          cell: "px-3 text-foreground",
          cellSelected: "bg-accent text-accent-foreground",
          resizeHandle: "bg-border",
        }}
      />
    </View>
  );
}
export function Preview(p: { page: Page }) {
  const page = p.page;
  const kind = page.data.stat.kind,
    url = page.data.url ?? "";
  if (kind === "table" && page.data.text != null) return <Table page={page} />;
  if (url && /^http:\/\/127\.0\.0\.1:\d+\/v\//.test(url)) {
    if (kind === "image") return <Picture url={url} alt={page.name} />;
    if (kind === "media") return <Player url={url} name={page.name} />;
    if (kind === "html" || kind === "pdf") {
      // No postMessage bridge or injected JS. Limit this one embedded preview
      // to the current, tokenized asset server, never the RPC transport.
      return (
        <WebView
          src={url}
          allowOrigin={new URL(url).origin}
          javaScriptEnabled={false}
          incognito
          zoomable
          class="flex-1 bg-white"
        />
      );
    }
  }
  return (
    <View class="flex-1 items-center justify-center gap-3">
      <Text class="text-lg text-foreground">{page.name}</Text>
      <Hint text={page.error() || t("此文件过大或不支持预览", "Too large or unsupported for preview")} />
      <If when={page.dir}>
        <Action
          icon="ArrowUpRight"
          title={t("使用默认应用打开", "Open externally")}
          onPress={() => call("openFileExternal", page.dir, page.path)}
        />
      </If>
    </View>
  );
}
