import { batch, computed, effect, signal, windowSize, type Bounds, type Signal } from "nsh";
import { FileDialog } from "nsh/desktop";
import type {
  AgentSession,
  Annotation,
  FileNode,
  GDriveSidebarState,
  LogEvent,
  MainBranchStatus,
  NotionSidebarState,
  RecentRepo,
  RepoInfo,
  TaskInfo,
  WorktreeStatusReport,
} from "../src/mygo";
import {
  initialTreeExpansion,
  isDirExpanded,
  parentDirsOf,
  setDirsExpanded,
  type TreeExpansion,
} from "../src/lib/treeExpansion";
import {
  applyTreeClick,
  continuousDocKind,
  treeFileOrder,
  visibleTreeFiles,
  type TreeClickModifiers,
} from "../src/lib/fileSelection";
import { initialSidebarShell, sidebarShellReducer } from "../src/lib/shellLayout";
import { moveNotes, type Format, type Step, type Transaction } from "./editorModel";
import { locate, type Span } from "../src/lib/annotationAnchor";
import { DocumentBuffer, documentChange } from "./buffer";
import {
  bookmarksChanged,
  plugins,
  reading,
  rememberSession,
  previousSession,
  restorePreferences,
  sections,
  t,
  toggleSection,
} from "./preferences";
import { call, type DocumentData } from "./service";

export type Source = "notion" | "gdrive";
export type Tab = "ai" | "review" | "history" | "outline" | "notes";
export type Sheet = "search" | "settings" | "inbox" | "sources" | "import" | "diff" | "projects";
export type Mode = "read" | "edit" | "source";
export type Selection = { text: string; visible?: string; start: number; fromLine: number; toLine: number };
export type Page = {
  id: number;
  dir: string;
  path: string;
  name: string;
  source?: Source;
  scope?: string;
  data: DocumentData;
  buffer: DocumentBuffer;
  editable: boolean;
  mode: Signal<Mode>;
  dirty: Signal<boolean>;
  saving: Signal<boolean>;
  error: Signal<string>;
  change: Signal<number>;
  selection: Signal<Selection | null>;
  selectionBox: Signal<Bounds | null>;
  notes: Signal<Annotation[]>;
  find: Signal<boolean>;
  query: Signal<string>;
  index: Signal<number>;
  count: Signal<number>;
  notesReady: Signal<boolean>;
  pendingNotes?: Annotation[];
  caseSensitive: Signal<boolean>;
  topLine: number;
  scrollRatio?: number;
  readerHit?: number;
  pendingSelection?: Span;
  pendingFormat?: Transaction;
  format?: (kind: Format, href?: string) => void;
  jumpSelection?: (range: Span) => void;
  dismissSelection?: () => void;
  capturePosition?: () => Promise<void>;
  goTo?: (line: number, quote?: string) => void;
  findNext?: (reverse: boolean) => void;
  focus?: () => void;
};
export type Prompt = {
  title: string;
  detail?: string;
  action: string;
  field?: string;
  initial?: string;
  danger?: boolean;
  submit: (value: string) => Promise<unknown> | void;
};
export const prompt = signal<Prompt | null>(null);
export const sheet = signal<Sheet | null>(null);
export const tab = signal<Tab | null>(null);
export const sidebar = signal(initialSidebarShell);
export const notice = signal("");
export const failure = signal("");
export const progress = signal("");
export const repo = signal<RepoInfo | null>(null);
export const task = signal<TaskInfo | null>(null);
export const root = () => task()?.worktreePath || repo()?.path || "";
export const writable = () => (task() ? task()!.owner === "user" : Boolean(repo()?.isGitRepo));
export const recent = signal<RecentRepo[]>([]);
export const files = signal<FileNode[]>([]);
export const expansion = signal(initialTreeExpansion([]));
export const drafts = signal<TaskInfo[]>([]);
export const sessions = signal<AgentSession[]>([]);
export const report = signal<WorktreeStatusReport | null>(null);
export const mainStatus = signal<MainBranchStatus | null>(null);
export const overview = signal(false);
export const notion = signal<NotionSidebarState | null>(null);
export const drive = signal<GDriveSidebarState | null>(null);
export const pages = signal<Page[]>([]);
export const selected = signal<string[]>([]);
export const stream = () => selected().length > 1;
export const focused = signal(0);
export const current = computed(() => pages()[focused()] ?? pages()[0]);
export const split = () => !stream() && pages().length === 2;
export const fileOrder = computed(() => treeFileOrder(files()));
export const logs = signal<Record<string, LogEvent>>({});
export const runningTasks = computed(
  () =>
    new Set(
      Object.values(logs())
        .filter((ev) => ev.status === "running")
        .map((ev) => ev.taskId)
    ),
  {
    equals: (a, b) => a.size === b.size && [...a].every((key) => b.has(key)),
  }
);
export const ready = signal(false);
export const busy = signal(false);
const folders = new Map<string, TreeExpansion>();
let anchor = "";
let messageTimer: ReturnType<typeof setTimeout> | undefined;

export function notify(message: string) {
  clearTimeout(messageTimer);
  notice.set(message);
  messageTimer = setTimeout(() => notice.set(""), 3600);
}
export function problem(err: unknown) {
  if (err instanceof Error && err.name === "AbortError") return;
  failure.set(err instanceof Error ? err.message : String(err));
}
export function run(action: () => unknown) {
  try {
    Promise.resolve(action()).catch(problem);
  } catch (err) {
    problem(err);
  }
}
export async function perform(label: string, job: () => Promise<unknown>) {
  if (busy()) throw new Error(t("请等待当前操作完成", "Wait for the current operation to finish"));
  busy.set(true);
  progress.set(label);
  try {
    await flush();
    await job();
  } finally {
    progress.set("");
    busy.set(false);
  }
}
export function setTab(next: Tab | null) {
  tab.set(next);
  sidebar.update((s) =>
    sidebarShellReducer(s, { type: "layout", viewportWidth: windowSize().width, rightPanelOpen: !!next })
  );
}
export function toggleSidebar() {
  sidebar.update((s) => sidebarShellReducer(s, { type: "user", open: "toggle" }));
}
export function showFiles() {
  if (!sections().files) toggleSection("files");
  sidebar.update((s) => sidebarShellReducer(s, { type: "reveal" }));
}
export function bookmark(page: Page) {
  return page.source ? page.source + ":" + page.path : page.path;
}
export function isBookmarked(page: Page) {
  bookmarksChanged();
  return reading.bookmarks(root()).includes(bookmark(page));
}
export function toggleBookmark(path: string, folder?: string | null) {
  const dir = root();
  if (folder === undefined || !reading.bookmarks(dir).includes(path)) reading.toggle(dir, path);
  if (folder !== undefined) reading.moveToFolder(dir, path, folder);
  bookmarksChanged.update((n) => n + 1);
}

let pageID = 0;
function makePage(dir: string, path: string, data: DocumentData, write: boolean, source?: Source): Page {
  const dirty = signal(false);
  const buffer = new DocumentBuffer(
    data.text ?? "",
    data.version ?? "",
    (version, text, before) => call("saveDocument", dir, path, version, documentChange(before, text)),
    (changed) => dirty.set(changed)
  );
  const page: Page = {
    id: ++pageID,
    dir,
    path,
    name: data.stat.name,
    data,
    source,
    dirty,
    buffer,
    scope: source === "notion" ? notion()?.scopeKey : source === "gdrive" ? drive()?.scopeKey : undefined,
    editable: write && !!data.version && !source && !data.readOnly,
    mode: signal<Mode>(data.stat.kind === "code" ? "source" : "read"),
    saving: signal(false),
    error: signal(""),
    change: signal(0),
    selection: signal<Selection | null>(null),
    selectionBox: signal<Bounds | null>(null),
    notes: signal<Annotation[]>([]),
    notesReady: signal(false),
    caseSensitive: signal(false),
    topLine: 0,
    query: signal(""),
    find: signal(false),
    index: signal(0),
    count: signal(0),
  };
  if (!source && dir && data.version && data.stat.kind === "markdown") {
    const original = buffer.text;
    run(async () => {
      await noteQueue;
      const saved = await call("readAnnotations", dir, path);
      const notes = (saved ?? []).map((n) => locate(original, n));
      const mapped = moveNotes(original, buffer.text, notes);
      page.notes.set(mapped);
      page.notesReady.set(true);
      if (mapped !== notes && pages().includes(page)) await writeNotes(page, mapped);
    });
  }
  return page;
}
const timers = new Map<Page, ReturnType<typeof setTimeout>>();
// Mutate the local snapshot immediately and serialize saves across reloads.
let noteQueue = Promise.resolve();
export function writeNotes(page: Page, notes: Annotation[]) {
  if (!page.notesReady()) throw Error(t("批注尚未加载", "Notes are not loaded"));
  page.notes.set(notes);
  page.pendingNotes = notes;
  const write = noteQueue.then(async () => {
    await call("saveAnnotations", page.dir, page.path, notes);
    if (page.pendingNotes === notes) page.pendingNotes = undefined;
  });
  noteQueue = write.catch(() => {});
  return write;
}
export function edit(page: Page, text: string, steps?: Step[]) {
  if (!page.editable || text === page.buffer.text) return;
  if (page.notes().length) {
    const next = moveNotes(page.buffer.text, text, page.notes(), steps);
    page.notes.set(next);
    page.pendingNotes = next;
  }
  page.buffer.edit(text);
  page.change.update((n) => n + 1);
  page.selectionBox.set(null);
  page.selection.set(null);
  clearTimeout(timers.get(page));
  timers.set(
    page,
    setTimeout(() => run(() => save(page)), 500)
  );
}
export async function save(page: Page) {
  clearTimeout(timers.get(page));
  timers.delete(page);
  if (!page.buffer.dirty && !page.saving() && !page.pendingNotes) return;
  page.saving.set(true);
  try {
    // A keystroke can arrive while the annotation sidecar is being
    // committed. Do not let a pane close or a file switch miss that edit.
    do {
      await page.buffer.flush();
      page.data.version = page.buffer.revision;
      if (page.pendingNotes) await writeNotes(page, page.pendingNotes);
    } while (page.buffer.dirty || page.pendingNotes);
    page.error.set("");
    if (repo()?.isGitRepo && page.dir === repo()?.path) run(refreshMain);
    else if (page.dir === root() && tab() === "review") run(refreshStatus);
  } catch (err) {
    page.error.set(String(err));
    throw err;
  } finally {
    page.saving.set(false);
  }
}
export async function flush() {
  await Promise.all(pages().map(save));
}
export async function changeMode(page: Page, mode: Mode, selection?: Span, transaction?: Transaction) {
  if (mode === "edit" && !page.editable) return;
  if (page.mode() === mode) {
    page.focus?.();
    return;
  }
  const old = page.mode(),
    text = page.buffer.text;
  await page.capturePosition?.();
  await save(page);
  if (!pages().includes(page) || page.mode() !== old || page.buffer.dirty) return;
  if (transaction && text !== page.buffer.text) return;
  page.readerHit = undefined;
  page.pendingSelection = selection;
  page.pendingFormat = transaction;
  page.selectionBox.set(null);
  page.selection.set(null);
  page.mode.set(mode);
  if (mode !== "read") requestAnimationFrame(() => page.focus?.());
}
export function choosePage(index: number) {
  if (index >= 0 && index < pages().length) focused.set(index);
}
export async function closePane(index: number) {
  const page = pages()[index];
  if (!page) return;
  await save(page);
  if (pages()[index] !== page) return;
  pages.update((list) => list.filter((item) => item !== page));
  focused.set(0);
}

// A slow read cannot replace the result of a newer click. An old page stays
// mounted if saving it failed. Re-check just before replacing the view so an
// edit made during an asynchronous read cannot be lost.
let generation = 0;
export async function navigate<T>(load: () => Promise<T>, apply: (value: T) => void) {
  const id = ++generation;
  await flush();
  if (id !== generation) return;
  const result = await load();
  if (id !== generation) return;
  await flush();
  if (id === generation) batch(() => apply(result));
}
function showPage(page: Page, side = false, line = 0) {
  const prev = current();
  if (side && prev && !stream() && prev.path !== page.path) {
    pages.set([prev, page]);
    focused.set(1);
    if (windowSize().width < 1200) setTab(null);
  } else if (split() && !side) {
    const other = pages().findIndex((p) => p.path === page.path && p.dir === page.dir && p.source === page.source);
    if (other >= 0 && other !== focused()) focused.set(other);
    else pages.update((list) => list.map((item, i) => (i === focused() ? page : item)));
  } else {
    pages.set([page]);
    focused.set(0);
  }
  selected.set([]);
  overview.set(false);
  if (!page.source && page.dir === root()) {
    anchor = page.path;
    expansion.update((s) => setDirsExpanded(s, parentDirsOf(page.path), true));
  }
  if (line > 0) requestAnimationFrame(() => page.goTo?.(line));
}
async function read(dir: string, path: string, write: boolean) {
  return makePage(dir, path, await call("readDocument", dir, path), write);
}
export function openFile(path: string, side = false, line = 0) {
  const dir = root();
  if (!dir || !path) return;
  return navigate(
    () => read(dir, path, writable()),
    (page) => showPage(page, side, line)
  );
}
export function openExternal(file: string) {
  return navigate(
    async () => {
      const target = await call("resolveExternalOpenTarget", file, repo()?.path ?? "", root());
      if (target.kind === "active" && target.relPath) return { page: await read(root(), target.relPath, writable()) };
      if (target.kind === "preview") return { page: await read(target.dir, target.name, false) };
      const data = await checkout(await call("openRepo", target.repoPath!), null, target.relPath);
      return { data };
    },
    (value) => {
      if (value.page) showPage(value.page);
      else applyCheckout(value.data!);
    }
  );
}
export function openSelection(path: string, mods: TreeClickModifiers) {
  const result = applyTreeClick(
    { activeFile: current()?.path ?? "", selected: selected(), anchor },
    path,
    mods,
    visibleTreeFiles(files(), (p) => isDirExpanded(expansion(), p)),
    fileOrder()
  );
  anchor = result.anchor;
  if (result.open) return openFile(result.open);
  return readTogether(result.selected);
}
export function readTogether(paths: string[]) {
  if (paths.length === 1) return openFile(paths[0]!);
  if (!paths.length) return;
  const dir = root();
  const list = paths.slice(0, 50);
  const sequence = generation + 1;
  if (paths.length > list.length) notify(t("连贯阅读最多 50 篇", "Reading the first 50 documents"));
  return navigate(
    async () => {
      let next = 0;
      const result: Page[] = [];
      await Promise.all(
        Array.from({ length: Math.min(4, list.length) }, async () => {
          while (next < list.length && sequence === generation) {
            const i = next++;
            const path = list[i]!;
            try {
              const stat = await call("statFile", dir, path);
              const kind = continuousDocKind(stat, 1048576);
              if (kind === "card") result[i] = makePage(dir, path, { stat }, false);
              else if (kind === "html" || kind === "pdf" || kind === "media" || kind === "image") {
                result[i] = makePage(dir, path, { stat, url: await call("getFileURL", dir, path) }, false);
              } else result[i] = await read(dir, path, false);
            } catch (err) {
              result[i] = makePage(
                dir,
                path,
                { stat: { name: path, path, ext: "", kind: "binary", size: 0, isBinary: true, isDir: false } },
                false
              );
              result[i]!.error.set(String(err));
            }
          }
        })
      );
      return result;
    },
    (result) => {
      pages.set(result);
      selected.set(list);
      focused.set(0);
      overview.set(false);
    }
  );
}

async function checkout(info: RepoInfo, draft: TaskInfo | null, file?: string) {
  const dir = draft?.worktreePath ?? info.path;
  const list = await call("listFiles", dir);
  const order = treeFileOrder(list);
  const path =
    file && order.includes(file)
      ? file
      : (order.find((p) => /^readme\.(md|markdown)$/i.test(p)) ?? order.find((p) => /\.md$/i.test(p)));
  const page = path
    ? await read(dir, path, draft ? draft.owner === "user" : info.isGitRepo).catch((err) => {
        // An unreadable remembered file should not make the folder unreachable.
        problem(err);
        return undefined;
      })
    : undefined;
  return { info, draft, list, page };
}
function applyCheckout({ info, draft, list, page }: Awaited<ReturnType<typeof checkout>>) {
  const changed = info.path !== repo()?.path;
  if (root()) folders.set(root(), expansion());
  if (changed) {
    drafts.set([]);
    report.set(null);
    mainStatus.set(null);
    sessions.set([]);
    setTab(null);
  }
  repo.set(info);
  task.set(draft);
  files.set(list);
  expansion.set(folders.get(root()) ?? initialTreeExpansion(list));
  pages.set([]);
  selected.set([]);
  focused.set(0);
  anchor = "";
  overview.set(false);
  if (page) showPage(page);
  run(refreshStatus);
  run(refreshRecent);
}
export function openRepo(dir: string) {
  return navigate(
    async () => {
      const info = await call("openRepo", dir);
      const saved = previousSession(info.path);
      const draft =
        saved?.task && info.isGitRepo
          ? ((await call("listTasks", info.path)).find((item) => item.id === saved.task) ?? null)
          : null;
      const data = await checkout(info, draft, saved?.paths[0]);
      const path = saved?.paths[1];
      const side =
        path && data.page && path !== data.page.path && treeFileOrder(data.list).includes(path)
          ? await read(data.page.dir, path, data.page.editable).catch(() => undefined)
          : undefined;
      return { data, side, focus: saved?.focus };
    },
    ({ data, side, focus }) => {
      applyCheckout(data);
      if (side) {
        showPage(side, true);
        choosePage(focus ?? 0);
      }
    }
  );
}
export async function picker() {
  const dir = await FileDialog.openFolder({ title: t("打开知识库", "Open folder") });
  if (dir) await openRepo(dir);
}
export async function demo() {
  await perform(t("正在准备示例…", "Preparing the demo…"), () =>
    navigate(async () => checkout(await call("createDemoRepo"), null), applyCheckout)
  );
}
export function switchDraft(draft: TaskInfo | null) {
  const info = repo();
  if (!info) return;
  return navigate(() => checkout(info, draft, current()?.path), applyCheckout);
}
export async function refreshTree() {
  const dir = root();
  if (!dir) return;
  const list = await call("listFiles", dir);
  if (dir === root()) files.set(list);
}
export async function refreshMain() {
  const info = repo();
  if (!info?.isGitRepo) return;
  const status = await call("getMainBranchStatus", info.path);
  if (repo()?.path === info.path) mainStatus.set(status);
}
export async function refreshRecent() {
  recent.set(await call("getRecentRepos"));
}
let statusID = 0;
export async function refreshStatus(remote = false) {
  const info = repo(),
    id = ++statusID;
  if (!info?.isGitRepo) return;
  const valid = () => id === statusID && info.path === repo()?.path;
  await Promise.all([
    refreshMain(),
    call("listTasks", info.path).then((list) => {
      if (valid()) drafts.set(list);
    }),
    call("getWorktreeStatuses", info.path, remote).then((value) => {
      if (valid()) report.set(value);
    }),
    plugins().ai &&
      call("listAgentSessions", info.path).then((list) => {
        if (valid()) sessions.set(list);
      }),
  ]);
}
export function createDraft() {
  const info = repo();
  if (!info?.isGitRepo) return;
  prompt.set({
    title: t("新建草稿", "New draft"),
    field: t("草稿标题", "Draft title"),
    action: t("创建", "Create"),
    submit: (title) =>
      perform(t("创建草稿…", "Creating draft…"), async () => {
        const draft = await call("createTask", info.path, title);
        if (repo()?.path === info.path) await switchDraft(draft);
      }),
  });
}
export function createEntry(folder: boolean, parent = "") {
  if (!writable()) return;
  const dir = root();
  prompt.set({
    title: folder ? t("新建文件夹", "New folder") : t("新建文件", "New file"),
    field: folder ? t("文件夹名称", "Folder name") : t("文件名，例如 Notes.md", "File name, e.g. Notes.md"),
    initial: parent ? parent + "/" : "",
    action: t("创建", "Create"),
    submit: (name) =>
      perform(t("创建中…", "Creating…"), async () => {
        const path = folder ? await call("createDir", dir, name) : await call("createFile", dir, name, "");
        if (dir !== root()) return;
        showFiles();
        await refreshTree();
        if (!folder) {
          await openFile(path);
          if (current()?.path === path) await changeMode(current()!, "edit");
        } else expansion.update((s) => setDirsExpanded(s, parentDirsOf(path + "/_"), true));
      }),
  });
}
export async function openSource(source: Source, id: string, reload = false) {
  const scope = source === "notion" ? notion()?.scopeKey : drive()?.scopeKey;
  if (!plugins()[source] || !scope)
    throw new Error(t("请先在设置中连接数据源", "Connect this source in Settings first"));
  return navigate(
    async () => {
      if (source === "notion") {
        const value = await call("readNotionPage", id, reload);
        return { name: value.title, kind: "markdown", text: value.markdown, url: "", ext: ".md" };
      }
      const value = await call("readGDriveFile", id, reload);
      return {
        name: value.title,
        kind: value.renderMode === "csv" ? "table" : value.renderMode,
        text: value.content,
        url: value.assetUrl,
        ext: value.extension ?? "",
      };
    },
    (item) => {
      if (!plugins()[source] || scope !== (source === "notion" ? notion()?.scopeKey : drive()?.scopeKey)) return;
      if (source === "notion") reading.rememberNotionTitle(id, item.name, scope);
      else reading.rememberGDriveTitle(id, item.name, scope);
      const { name, ext, kind } = item;
      showPage(
        makePage(
          "",
          id,
          {
            stat: { name, path: id, kind, ext, size: item.text?.length ?? 0, isBinary: false, isDir: false },
            text: item.text,
            url: item.url,
          },
          false,
          source
        )
      );
    }
  );
}
export async function refreshSources() {
  if (!plugins().notion) notion.set(null);
  if (!plugins().gdrive) drive.set(null);
  await Promise.all([
    plugins().notion &&
      call("getNotionSidebarState").then((state) => {
        if (plugins().notion) notion.set(state);
      }),
    plugins().gdrive &&
      call("getGDriveSidebarState").then((state) => {
        if (plugins().gdrive) drive.set(state);
      }),
  ]);
}
export function onEvent(name: string, result: unknown) {
  if (name === "notion:sync" && plugins().notion) notion.set((result as { state: NotionSidebarState }).state);
  if (name === "gdrive:sync" && plugins().gdrive) drive.set((result as { state: GDriveSidebarState }).state);
  if (name !== "agent:log") return;
  const event = result as LogEvent;
  const key = event.mode + ":" + event.taskId;
  logs.update((prev) => ({
    ...prev,
    [key]: { ...event, chunk: ((prev[key]?.chunk ?? "") + event.chunk).slice(-64000) },
  }));
  if (event.status !== "running") {
    if (event.taskId === (task()?.id ?? "__main__") || event.mode === "session") run(reloadChanges);
    run(refreshTree);
    run(refreshStatus);
  }
}
export async function initialize() {
  await restorePreferences();
  ready.set(true);
  await Promise.all([refreshRecent(), refreshSources()]);
}

// Preserve clean panes when an agent or an external editor saves. Never
// replace the user's in-flight buffer or a newer navigation.
export async function reloadChanges() {
  const generationAtStart = generation;
  const snapshot = pages();
  if (stream() || overview()) return;
  await Promise.all(
    snapshot.map(async (page) => {
      if (page.source || !page.data.version || page.dirty() || page.saving()) return;
      const data = await call("readDocument", page.dir, page.path);
      if (
        generationAtStart !== generation ||
        data.version === page.data.version ||
        page.dirty() ||
        page.saving() ||
        !pages().includes(page)
      )
        return;
      const next = makePage(page.dir, page.path, data, writable() && page.dir === root());
      next.topLine = page.topLine;
      next.scrollRatio = page.scrollRatio;
      next.mode.set(page.mode());
      pages.update((list) => list.map((old) => (old === page ? next : old)));
    })
  );
}
export function sessionEffects() {
  effect(() => {
    const info = repo();
    if (!ready() || !info || !pages().length || stream()) return;
    const list = pages().filter((p) => !p.source && p.dir === root());
    if (list.length)
      rememberSession(info.path, { task: task()?.id ?? "", paths: list.map((p) => p.path), focus: focused() });
  });
  effect(() => {
    const all = pages();
    const available = all.filter(
      (page) =>
        !page.source ||
        (plugins()[page.source] &&
          page.scope &&
          page.scope === (page.source === "notion" ? notion() : drive())?.scopeKey)
    );
    if (available.length !== all.length) {
      pages.set(available);
      focused.set(0);
    }
  });
}
