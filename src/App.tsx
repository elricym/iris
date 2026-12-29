import { timings } from "./lib/performance";
import { tr, useLocale } from "./i18n";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { currentWindow, isMyGo, onFileDrop } from "mygo-runtime";
import {
  ArrowLeft,
  BookOpen,
  BookOpenText,
  CheckCircle2,
  ChevronRight,
  Columns2,
  Compass,
  FileDiff,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  History,
  Inbox,
  Layers,
  Lock,
  ListTree,
  MessageSquareCode,
  PanelLeft,
  PencilLine,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  AppService,
  events,
  type AgentSession,
  type AuthInfo,
  type GDriveMount,
  type GDriveSidebarState,
  type NotionMount,
  type NotionSidebarState,
  type DefaultAppChangeEvent,
  type DefaultAppStatus,
  type EnvStatus,
  type ProviderStatus,
  type ExternalOpenTarget,
  type FileNode,
  type IngestResult,
  type MainBranchStatus,
  type RecentRepo,
  type RepoInfo,
  type State as UpdateState,
  type SubmitResult,
  type TaskInfo,
  type WorktreeStatus,
  type WorktreeStatusReport,
} from "./mygo";
import {
  agentLabel,
  draftContextKey,
  editableRoot,
  MAIN_EDIT_TASK_ID,
  sessionContextKey,
  sessionsForContext,
  summarizeDraftActivity,
  busyDraftKeys,
  recentDrafts,
} from "./lib/drafts";
import { WorktreeStatusPage } from "./components/WorktreeStatusPage";
import { anchorBelow, BookmarkFolderPicker, type MenuAnchor } from "./components/BookmarkFolderPicker";
import { BOOKMARK_DROP_ATTR, BookmarkSection } from "./components/BookmarkSection";
import type { InlineCreateState } from "./components/FileTree";
import { FileTreeSection } from "./components/FileTreeSection";
import { ConnectSourcesRow } from "./components/SourceSection";
import { SidebarSection } from "./components/SidebarSection";
import { ContinuousReader, type ContinuousReaderHandle } from "./components/ContinuousReader";
import {
  applyTreeClick,
  collectFolderFiles,
  docTitle,
  reconcileSelection,
  removeFromSelection,
  treeFileOrder,
  type ContinuousOutlineDoc,
  type ContinuousPosition,
  type TreeClickModifiers,
} from "./lib/fileSelection";
import { IrisLogo } from "./components/IrisLogo";
import {
  DocumentPane,
  type DocumentPaneHandle,
  type PaneSnapshot,
} from "./components/DocumentPane";
import { SplitDropOverlay, type InternalDragPayload } from "./components/SplitDropOverlay";
import { reading } from "./lib/reading";
import type { OutlineHeading } from "./components/MarkdownReader";
import {
  SPLIT_RATIO_DEFAULT,
  activeFileOf,
  clampSplitRatio,
  closePane,
  dropFileOnSide,
  fileOfPane,
  initialSplitState,
  loadSavedSplitRatio,
  navigateInPane,
  otherSide,
  reconcileSplitWithTree,
  resolveDropSide,
  saveSplitRatio,
  selectFileInActivePane,
  swapPanes,
  toggleSplitMode,
  type PaneSide,
  type SplitState,
} from "./lib/splitView";
import {
  RIGHT_PANEL_MIN_WIDTH,
  clampRightPanelWidth,
  getDefaultRightPanelWidth,
  getRightPanelMaxWidth,
  loadRightPanelWidth,
  saveRightPanelWidth,
} from "./lib/rightPanel";
import { NARROW_SHELL_WIDTH, SPLIT_SHELL_WIDTH, initialSidebarShell, sidebarShellReducer } from "./lib/shellLayout";
import { RightPanel, type RightPanelTab } from "./components/RightPanel";
import { followCursor, type HistoryScope, type LineRange, type LineTarget } from "./lib/history";
import { InboxCapture, type InboxCaptureHandle, type InboxJob } from "./components/InboxCapture";
import { NotionSettings, NOTION, isSourceConnected } from "./components/NotionSettings";
import { NotionSidebarTree } from "./components/NotionSidebarTree";
import { NotionPageView } from "./components/NotionPageView";
import type { DocumentFindHandle } from "./components/DocumentFindBar";
import { describeNotionBookmark, notionBookmarkKey, notionBookmarkProblem, notionTopbarBookmark, parseNotionBookmark, type LoadedNotionPage } from "./lib/notionBookmarks";
import { GDriveSettings, GDRIVE } from "./components/GDriveSettings";
import { GDriveSidebarTree } from "./components/GDriveSidebarTree";
import { GDriveFileView } from "./components/GDriveFileView";
import { describeGDriveBookmark, gdriveBookmarkKey, gdriveBookmarkProblem, gdriveTopbarBookmark, parseGDriveBookmark, type LoadedGDriveFile } from "./lib/gdriveBookmarks";
import { gdriveImportRequest, gdriveImportSummary, type GDriveImportForm, type GDriveImportTarget } from "./lib/gdriveImport";
import { removeGDriveMount } from "./lib/gdriveTree";
import { loadSidebarSections, saveSidebarSections, type SidebarSectionName } from "./lib/sidebarSections";
import { BookmarkToggle } from "./components/BookmarkToggle";
import { importRequest, importSummary, repoFolders, type NotionImportForm, type NotionImportTarget } from "./lib/notionImport";
import { removeMount } from "./lib/notionMounts";
import { connectionChanged } from "./lib/notionTree";
import { NotionMountPicker, NotionImportDialog, GDriveMountPicker, GDriveImportDialog, FilePreviewDialog } from "./components/OnDemand";
import { FileDropOverlay } from "./components/FileDropOverlay";
import { decideDropAction, isInInboxDropZone, payloadFromDrop, resolveDroppedFile, splitPath, INBOX_DROP_ZONE_ATTR, type DropZone } from "./lib/inbox";
import { DiffModal } from "./components/DiffModal";
import { SearchModal } from "./components/SearchModal";
import { NativeDialog } from "./components/NativeDialog";
import { UpdateButton } from "./components/UpdateButton";
import { RepoMenu } from "./components/RepoMenu";
import { SyncStatusButton } from "./components/SyncStatusButton";
import { prStateLabel } from "./lib/labels";
import { Toaster } from "./components/Toaster";
import { SettingsPage, SettingsButton, type Section } from "./components/SettingsPage";
import { activeProviders, pluginKey, providerNames, type Plugins } from "./lib/plugins";
import { loadSettings, resolveTheme, saveSettings, type Settings } from "./lib/settings";
import { applyTypography } from "./lib/typography";
import { pushNotice, toNotice, type Notice, type Notify } from "./lib/notify";
import { updateFollowUp } from "./lib/updateFlow";

type ActiveContext =
  | { kind: "main" }
  | { kind: "task"; taskId: string }
  | { kind: "worktrees" };

interface SavedRepoSession {
  activeFile?: string;
  taskId?: string | null;
  split?: boolean;
  rightFile?: string;
  activePane?: PaneSide;
}

const EMPTY_PANE_SNAPSHOT: PaneSnapshot = {
  filePath: "",
  fileStat: null,
  loadedKey: "",
  markdownPath: "",
  saveState: "saved",
  outline: [],
  outlineMode: "markdown",
  get outlineEmptyHint() { return tr("文档中暂无标题"); },
  outlineAvailable: true,
  activeOutlineId: null,
  markdownEditing: false,
  canEditMarkdown: false,
};

const REPO_SESSIONS_STORAGE_KEY = "iris:repo-sessions:v1";
const SIDEBAR_WIDTH_STORAGE_KEY = "iris:sidebar-width:v1";
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 520;
const SIDEBAR_DEFAULT_WIDTH = 276;
const SIDEBAR_NARROW_DEFAULT_WIDTH = 232;
// Keep room for files. The overview lists all drafts.
const SIDEBAR_DRAFT_LIMIT = 4;

function getSidebarMaxWidth(viewportWidth = window.innerWidth): number {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.floor(viewportWidth * 0.45)));
}

function getDefaultSidebarWidth(viewportWidth = window.innerWidth): number {
  return viewportWidth <= 1080 ? SIDEBAR_NARROW_DEFAULT_WIDTH : SIDEBAR_DEFAULT_WIDTH;
}

function clampSidebarWidth(width: number, viewportWidth = window.innerWidth): number {
  const max = getSidebarMaxWidth(viewportWidth);
  return Math.round(Math.min(max, Math.max(SIDEBAR_MIN_WIDTH, width)));
}

function loadSavedSidebarWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return null;
    return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, parsed)));
  } catch {
    return null;
  }
}

function saveSidebarWidth(width: number | null): void {
  try {
    if (width === null) {
      window.localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
    } else {
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(Math.round(width)));
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function readAllRepoSessions(): Record<string, SavedRepoSession> {
  try {
    const raw = window.localStorage.getItem(REPO_SESSIONS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, SavedRepoSession>) : {};
  } catch {
    return {};
  }
}

function loadSavedRepoSession(repoPath: string): SavedRepoSession | null {
  if (!repoPath) return null;
  const all = readAllRepoSessions();
  return all[repoPath] ?? null;
}

function saveRepoSession(repoPath: string, session: SavedRepoSession): void {
  if (!repoPath) return;
  try {
    const all = readAllRepoSessions();
    all[repoPath] = session;
    window.localStorage.setItem(REPO_SESSIONS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function treeContainsPath(nodes: FileNode[], target: string): boolean {
  for (const n of nodes) {
    if (!n.isDir && n.path === target) return true;
    if (n.isDir && n.children && treeContainsPath(n.children, target)) return true;
  }
  return false;
}

function findFirstMarkdown(nodes: FileNode[]): string {
  for (const n of nodes) {
    if (!n.isDir && n.name.toLowerCase() === "readme.md") return n.path;
  }
  for (const n of nodes) {
    if (!n.isDir && n.isMd) return n.path;
  }
  for (const n of nodes) {
    if (n.isDir && n.children) {
      const inner = findFirstMarkdown(n.children);
      if (inner) return inner;
    }
  }
  return "";
}

function fileBaseName(relPath: string): string {
  const seg = relPath.split("/").pop() ?? relPath;
  return seg.replace(/\.(md|markdown|mdx)$/i, "");
}

function normalizeNewFilePath(raw: string): { path: string; error: string | null } {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed) return { path: "", error: tr("文件名不能为空") };
  if (trimmed.endsWith("/")) return { path: "", error: tr("请在路径末尾输入文件名") };
  if (trimmed.startsWith("/")) return { path: "", error: tr("请输入相对路径，不能以 / 开头") };
  const parts = trimmed.split("/");
  const stack: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return { path: "", error: tr("路径中不能包含 ..") };
    stack.push(seg);
  }
  if (stack.length === 0) return { path: "", error: tr("请输入有效的文件名") };
  const last = stack[stack.length - 1]!;
  if (!last.includes(".")) {
    stack[stack.length - 1] = `${last}.md`;
  }
  return { path: stack.join("/"), error: null };
}

function treeContainsDir(nodes: FileNode[], target: string): boolean {
  for (const n of nodes) {
    if (n.isDir && n.path === target) return true;
    if (n.isDir && n.children && treeContainsDir(n.children, target)) return true;
  }
  return false;
}

function normalizeNewDirPath(raw: string): { path: string; error: string | null } {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!trimmed) return { path: "", error: tr("文件夹名不能为空") };
  if (trimmed.startsWith("/")) return { path: "", error: tr("请输入相对路径，不能以 / 开头") };
  const parts = trimmed.split("/");
  const stack: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return { path: "", error: tr("路径中不能包含 ..") };
    stack.push(seg);
  }
  if (stack.length === 0) return { path: "", error: tr("请输入有效的文件夹名") };
  return { path: stack.join("/"), error: null };
}

export function App({ initialPlugins }: { initialPlugins: Plugins }) {
  const [plugins, setPlugins] = useState(initialPlugins);
  // Which sidebar sections are open, remembered across restarts.
  const [sections, setSections] = useState(() => loadSidebarSections());
  useEffect(() => saveSidebarSections(sections), [sections]);
  const setSectionOpen = useCallback((name: SidebarSectionName, open: boolean) => {
    setSections((cur) => (cur[name] === open ? cur : { ...cur, [name]: open }));
  }, []);
  const [pluginBusy, setPluginBusy] = useState(false);
  // Keep the selected panel mounted while the native dialog animates out.
  const [section, setSection] = useState<Section>("appearance");
  const [settingsFocusSource, setSettingsFocusSource] = useState<"notion" | "gdrive" | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const openSettings = useCallback((target: Section, source?: "notion" | "gdrive") => {
    setSection(target);
    setSettingsFocusSource(source ?? null);
    setSettingsOpen(true);
  }, []);
  const providers = useMemo(() => activeProviders(plugins), [plugins.ai, plugins.providers]);
  const providersRef = useRef(providers);
  providersRef.current = providers;
  const [bootstrapping, setBootstrapping] = useState(true);
  const [tools, setTools] = useState<ProviderStatus | null>(null);
  const [env, setEnv] = useState<EnvStatus | null>(null);
  const [recentRepos, setRecentRepos] = useState<RecentRepo[]>([]);
  const [repo, setRepo] = useState<RepoInfo | null>(null);
  const [tasks, setTasks] = useState<TaskInfo[]>([]);
  // The overview sits above the current document, preserving its editor and AI sessions.
  const [overviewOpen, setOverviewOpenState] = useState(false);
  // A Notion page or Google Drive file open in the main pane (read-only); like the overview
  // they sit above the documents, which stay mounted behind them.
  const [notionView, setNotionView] = useState<string | null>(null);
  const notionViewRef = useRef<DocumentFindHandle | null>(null);
  // The page NotionPageView last loaded: the top bar's bookmark uses its title and kind.
  const [notionLoaded, setNotionLoaded] = useState<LoadedNotionPage | null>(null);
  const [gdriveView, setGDriveView] = useState<string | null>(null);
  const gdriveViewRef = useRef<DocumentFindHandle | null>(null);
  const [gdriveLoaded, setGDriveLoaded] = useState<LoadedGDriveFile | null>(null);
  // Every navigation goes through here (open a file, switch context, the
  // overview…), so it also leaves any Notion or Google Drive view.
  const setOverviewOpen = useCallback((open: boolean) => {
    setNotionView(null);
    setGDriveView(null);
    setOverviewOpenState(open);
  }, []);
  const [activeCtx, setDocumentContext] = useState<Exclude<ActiveContext, { kind: "worktrees" }>>({ kind: "main" });
  const setActiveCtx = useCallback((next: Exclude<ActiveContext, { kind: "worktrees" }>, restoring = false) => {
    setOverviewOpen(false);
    // Opening a draft shows it in the list; reopening the last session keeps the list as it was left.
    if (next.kind === "task" && !restoring) setSectionOpen("drafts", true);
    setDocumentContext(next);
  }, []);

  // The listed tree together with its root: while another root loads, the old tree is still shown.
  const [tree, setTree] = useState<{ root: string; nodes: FileNode[] }>({ root: "", nodes: [] });
  const files = tree.nodes;
  const filesRef = useRef(files);
  filesRef.current = files;
  const [splitState, setSplitState] = useState<SplitState>(() => initialSplitState());
  const splitStateRef = useRef(splitState);
  splitStateRef.current = splitState;
  const activeFile = activeFileOf(splitState);
  // Continuous reading: two or more files selected in the tree (⌘ / Shift click,
  // or a folder's "连贯阅读此目录"), read as one stream in tree order.
  const [treeSelection, setTreeSelection] = useState<{ selected: string[]; anchor: string }>({ selected: [], anchor: "" });
  const treeSelectionRef = useRef(treeSelection);
  treeSelectionRef.current = treeSelection;
  const selectedFiles = treeSelection.selected;
  const continuousRef = useRef<ContinuousReaderHandle | null>(null);
  const [continuousOutline, setContinuousOutline] = useState<ContinuousOutlineDoc[]>([]);
  const [continuousPosition, setContinuousPosition] = useState<ContinuousPosition | null>(null);
  const continuousPositionRef = useRef(continuousPosition);
  continuousPositionRef.current = continuousPosition;
  const [continuousReload, setContinuousReload] = useState(0);
  const [splitRatio, setSplitRatio] = useState<number>(() => loadSavedSplitRatio());
  const splitRatioRef = useRef(splitRatio);
  splitRatioRef.current = splitRatio;
  const [resizingSplit, setResizingSplit] = useState(false);
  const [paneSnapshots, setPaneSnapshots] = useState<Record<PaneSide, PaneSnapshot>>({
    left: EMPTY_PANE_SNAPSHOT,
    right: EMPTY_PANE_SNAPSHOT,
  });
  const [pendingLinks, setPendingLinks] = useState<
    Record<PaneSide, { line?: number; fragment?: string; nonce: number } | null>
  >({ left: null, right: null });
  const [pendingScrolls, setPendingScrolls] = useState<
    Record<PaneSide, { ratio: number; nonce: number } | null>
  >({ left: null, right: null });
  const navNonceRef = useRef(0);
  const [internalDrag, setInternalDrag] = useState<{
    payload: InternalDragPayload;
    x: number;
    y: number;
    hoverSide: PaneSide | null;
    bookmarkFolder: string | null;
  } | null>(null);

  const [sidebarShell, dispatchSidebar] = useReducer(sidebarShellReducer, initialSidebarShell);
  const sidebarOpen = sidebarShell.open;
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(() => loadSavedSidebarWidth());
  const [resizingSidebar, setResizingSidebar] = useState(false);
  // The outline starts closed on narrow windows instead of squeezing the text.
  const [rightPanelOpen, setRightPanelOpen] = useState(() => window.innerWidth >= NARROW_SHELL_WIDTH);
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>("outline");
  const rightPanelTabRef = useRef(rightPanelTab);
  rightPanelTabRef.current = rightPanelTab;
  // One width for every tab; null follows the default.
  const [rightPanelWidth, setRightPanelWidth] = useState<number | null>(() => loadRightPanelWidth());
  const [resizingRightPanel, setResizingRightPanel] = useState(false);
  const [historyScope, setHistoryScope] = useState<HistoryScope>("file");
  // Line numbers of the open document. Anything that may shift them clears it.
  const [historyLines, setHistoryLines] = useState<LineTarget | null>(null);
  const [runningTaskIds, setRunningTaskIds] = useState<string[]>([]);
  const [agentSessions, setAgentSessions] = useState<AgentSession[]>([]);
  // Selected conversation per draft (`task:<id>`) or main version (`main`), so each draft remembers its own
  const [sessionByContext, setSessionByContext] = useState<Record<string, string>>({});
  const [runningSessionKeys, setRunningSessionKeys] = useState<string[]>([]);
  const [settings, setSettings] = useState<Settings>(() => loadSettings());
  const locale = useLocale();
  const theme = settings.theme;
  const themeStyle = settings.themeStyle;
  const [syncing, setSyncing] = useState(false);
  const [openingTarget, setOpeningTarget] = useState<string | null>(null);
  const [creatingTask, setCreatingTask] = useState(false);
  const [initGitOpen, setInitGitOpen] = useState(false);
  const [initializingGit, setInitializingGit] = useState(false);

  // Worktree status tracker state
  const [worktreeReport, setWorktreeReport] = useState<WorktreeStatusReport | null>(null);
  const [loadingWorktrees, setLoadingWorktrees] = useState(false);
  const [refreshingWorktreesRemote, setRefreshingWorktreesRemote] = useState(false);

  // Auxiliary modals
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffTarget, setDiffTarget] = useState<TaskInfo | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [inlineCreate, setInlineCreate] = useState<InlineCreateState | null>(null);
  const pendingInlineCreateRef = useRef<InlineCreateState | null>(null);
  const [cleanupTarget, setCleanupTarget] = useState<TaskInfo | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [relaunchingUpdate, setRelaunchingUpdate] = useState(false);
  const [relaunchConfirmCount, setRelaunchConfirmCount] = useState<number | null>(null);
  const prevUpdateStatusRef = useRef<string | null>(null);
  /** Set by the update button: restart as soon as the download it started is ready. */
  const relaunchWhenReadyRef = useRef(false);
  const requestRelaunchRef = useRef<() => Promise<void>>(async () => {});
  const [defaultAppStatus, setDefaultAppStatus] = useState<DefaultAppStatus | null>(null);
  const [togglingDefaultApp, setTogglingDefaultApp] = useState(false);

  const [ingestJobs, setIngestJobs] = useState<InboxJob[]>([]);
  const sourcesOpen = settingsOpen && section === "sources";
  const [notionStatus, setNotionStatus] = useState<AuthInfo | null>(null);
  const [notionSidebar, setNotionSidebar] = useState<NotionSidebarState | null>(null);
  // Global search covers the mounted Notion pages too, even without a knowledge base.
  const notionSearchable = Boolean(plugins.notion && notionSidebar?.connected && (notionSidebar.rootIds?.length ?? 0) > 0);
  // A Notion search hit in a page's text scrolls the reader to that line.
  const [notionJump, setNotionJump] = useState<{ line: number; seq: number } | null>(null);
  const notionJumpSeq = useRef(0);
  const [mountPicker, setMountPicker] = useState<{ open: boolean; query: string }>({ open: false, query: "" });
  const [gdriveStatus, setGDriveStatus] = useState<AuthInfo | null>(null);
  const [gdriveSidebar, setGDriveSidebar] = useState<GDriveSidebarState | null>(null);
  const gdriveSearchable = Boolean(plugins.gdrive && gdriveSidebar?.connected && (gdriveSidebar.rootIds?.length ?? 0) > 0);
  const [gdriveJump, setGDriveJump] = useState<{ line: number; seq: number } | null>(null);
  const gdriveJumpSeq = useRef(0);
  const [gdriveMountPicker, setGDriveMountPicker] = useState<{ open: boolean; query: string }>({ open: false, query: "" });
  const inboxRef = useRef<InboxCaptureHandle>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [fileDragging, setFileDragging] = useState(false);
  const [inboxDropHover, setInboxDropHover] = useState(false);
  const [dropHoverZone, setDropHoverZone] = useState<DropZone | null>(null);
  const [dragItemCount, setDragItemCount] = useState(0);
  // The overlay half the user let go on; MyGo's native paths arrive a moment after the DOM drop.
  const lastDropZoneRef = useRef<{ zone: DropZone; at: number } | null>(null);
  const ingestTaskIdsRef = useRef<Set<string>>(new Set());

  const [notices, setNotices] = useState<Notice[]>([]);
  const noticeIdRef = useRef(0);
  const leftPaneRef = useRef<DocumentPaneHandle | null>(null);
  const rightPaneRef = useRef<DocumentPaneHandle | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const splitStageRef = useRef<HTMLDivElement | null>(null);
  const splitPanesRef = useRef<HTMLDivElement | null>(null);
  const splitResizerRef = useRef<HTMLDivElement | null>(null);
  const splitDragRef = useRef<{
    pointerId: number;
    startX: number;
    startRatio: number;
    latestRatio: number;
    moved: boolean;
  } | null>(null);
  const openSeqRef = useRef(0);
  const appShellRef = useRef<HTMLDivElement | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const sidebarResizerRef = useRef<HTMLDivElement | null>(null);
  const sidebarDragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
    moved: boolean;
  } | null>(null);
  const documentBodyRef = useRef<HTMLDivElement | null>(null);
  const rightPanelRef = useRef<HTMLElement | null>(null);
  const sidebarExpandRef = useRef<HTMLButtonElement | null>(null);
  const rightPanelResizerRef = useRef<HTMLDivElement | null>(null);
  const rightPanelDragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
    moved: boolean;
  } | null>(null);

  const notify = useCallback<Notify>((msg, level = "info", source) => {
    noticeIdRef.current += 1;
    const notice = { ...toNotice(msg, level, noticeIdRef.current), source };
    setNotices((prev) => pushNotice(prev, notice));
  }, []);
  const dismissNotice = useCallback((id: number) => {
    setNotices((prev) => prev.filter((n) => n.id !== id));
  }, []);

  // Theme application
  useEffect(() => {
    const root = document.documentElement;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => root.setAttribute("data-theme", resolveTheme(theme, media.matches));
    apply();
    if (theme !== "auto") return;

    const onChange = () => apply();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }, [theme]);

  useEffect(() => {
    const root = document.documentElement;
    if (themeStyle === "minimal") {
      root.setAttribute("data-style", "minimal");
    } else {
      root.removeAttribute("data-style");
    }
  }, [themeStyle]);

  // Text sizes and width from 显示设置, shared by the reader and the editors.
  const { proseSize, codeSize, proseWidth } = settings;
  useEffect(() => {
    applyTypography({ proseSize, codeSize, proseWidth });
  }, [proseSize, codeSize, proseWidth]);

  useEffect(() => {
    void AppService.setLocale(settings.language).catch(console.error);
  }, [settings.language]);

  const handleSettingsChange = useCallback((next: Settings) => {
    setSettings(next);
    saveSettings(next);
  }, []);

  const activeTask = useMemo(() => {
    if (activeCtx.kind !== "task") return null;
    return tasks.find((t) => t.id === activeCtx.taskId) ?? null;
  }, [activeCtx, tasks]);

  const activeRootDir = useMemo(() => {
    if (activeTask) return activeTask.worktreePath;
    return repo?.path ?? "";
  }, [activeTask, repo]);

  const repoPathRef = useRef(repo?.path ?? "");
  repoPathRef.current = repo?.path ?? "";
  const activeRootDirRef = useRef(activeRootDir);
  activeRootDirRef.current = activeRootDir;
  // The tree on screen still belongs to the previous root until the new one is listed.
  const treeStale = tree.root !== activeRootDir;
  const treeRef = useRef(tree);
  treeRef.current = tree;
  /** Whether a bookmarked file can be opened; unknown (so yes) while the tree is loading. */
  const mayOpenFile = useCallback(
    (path: string) => treeRef.current.root !== activeRootDirRef.current || treeContainsPath(treeRef.current.nodes, path),
    []
  );
  const activeCtxKindRef = useRef(activeCtx.kind);
  activeCtxKindRef.current = activeCtx.kind;

  const [bookmarkVersion, setBookmarkVersion] = useState(0);
  const bookmarks = useMemo(() => reading.bookmarks(activeRootDir), [activeRootDir, bookmarkVersion]);
  const bookmarkFolders = useMemo(() => reading.folders(activeRootDir), [activeRootDir, bookmarkVersion]);
  const bookmarked = bookmarks.includes(activeFile);
  const bookmarkedPaths = useMemo(() => new Set(bookmarks), [bookmarks]);
  const [folderPicker, setFolderPicker] = useState<{ root: string; path: string; anchor: MenuAnchor } | null>(null);
  const toggleBookmark = useCallback((path: string) => {
    const root = activeRootDirRef.current;
    if (!reading.bookmarks(root).includes(path)) setSectionOpen("bookmarks", true);
    reading.toggle(root, path);
    setBookmarkVersion(v => v + 1);
  }, []);
  const fileBookmark = useCallback((path: string, folder: string | null) => {
    const root = activeRootDirRef.current;
    if (!reading.canFile(root, path, folder)) return;
    if (!reading.bookmarks(root).includes(path)) reading.toggle(root, path);
    reading.moveToFolder(root, path, folder);
    setSectionOpen("bookmarks", true);
    setBookmarkVersion(v => v + 1);
  }, []);

  const currentFile = useRef({ activeRootDir, activeFile });
  currentFile.current = { activeRootDir, activeFile };

  const [mainBranchStatus, setMainBranchStatus] = useState<MainBranchStatus | null>(null);
  const [discardMainOpen, setDiscardMainOpen] = useState(false);
  const [discardingMain, setDiscardingMain] = useState(false);
  const [movingMainToDraft, setMovingMainToDraft] = useState(false);

  useEffect(() => {
    setMainBranchStatus(null);
  }, [repo?.path]);

  const isGitRepo = Boolean(repo?.isGitRepo);
  const isEditableTask = Boolean(activeTask && activeTask.owner === "user");
  const isExternalAgent = Boolean(activeTask && activeTask.owner === "external");
  const runningSet = useMemo(() => new Set(runningTaskIds), [runningTaskIds]);
  const runningSessionSet = useMemo(() => new Set(runningSessionKeys), [runningSessionKeys]);

  const mainBranchName = mainBranchStatus?.branch || repo?.defaultBranch || "main";
  const mainHasChanges = Boolean(mainBranchStatus?.dirty);
  const mainHasUnpushed = Boolean((mainBranchStatus?.unpushedCount ?? 0) > 0);
  const mainAIRunning = runningSet.has(MAIN_EDIT_TASK_ID);
  const showMainInProgress = isGitRepo && (mainHasChanges || mainHasUnpushed || mainAIRunning);
  const editRoot = editableRoot(activeCtx.kind, repo, activeTask);
  const isEditableMain = activeCtx.kind === "main" && Boolean(editRoot);
  const isEditableCurrent = Boolean(editRoot);

  const mainDiffTask = useMemo<TaskInfo | null>(() => {
    if (!repo || !isGitRepo) return null;
    return {
      id: MAIN_EDIT_TASK_ID,
      title: tr("主分支 ({0})", mainBranchName),
      note: "",
      owner: "user",
      branch: mainBranchName,
      baseBranch: "HEAD",
      worktreePath: repo.path,
      status: "draft",
      createdAt: "",
      updatedAt: "",
      changedFiles: mainBranchStatus?.changedFiles ?? [],
    };
  }, [isGitRepo, mainBranchName, mainBranchStatus, repo]);

  // Conversations always follow the open draft (or the main version); the overview page has none
  const activeContextKey = useMemo(() => {
    if (activeCtx.kind === "task") return draftContextKey(activeCtx.taskId);
    if (activeCtx.kind === "main") return draftContextKey(null);
    return null;
  }, [activeCtx]);
  const contextSessions = useMemo(
    () => (activeContextKey ? sessionsForContext(agentSessions, activeContextKey) : []),
    [activeContextKey, agentSessions]
  );
  const activeSession = useMemo(() => {
    const key = activeContextKey ? sessionByContext[activeContextKey] : undefined;
    return key ? contextSessions.find((s) => s.key === key) ?? null : null;
  }, [activeContextKey, contextSessions, sessionByContext]);
  const draftActivity = useMemo(
    () => summarizeDraftActivity(agentSessions, runningSessionSet),
    [agentSessions, runningSessionSet]
  );

  const changedFileSet = useMemo(() => {
    const set = new Set<string>();
    if (activeTask) {
      for (const f of activeTask.changedFiles) set.add(f.path);
    } else if (activeCtx.kind === "main" && mainBranchStatus?.changedFiles) {
      for (const f of mainBranchStatus.changedFiles) set.add(f.path);
    }
    return set;
  }, [activeCtx.kind, activeTask, mainBranchStatus]);

  const busyDrafts = useMemo(
    () => busyDraftKeys(runningSet, agentSessions, runningSessionSet),
    [runningSet, agentSessions, runningSessionSet]
  );
  const sidebarDrafts = useMemo(
    () => recentDrafts(tasks, worktreeReport?.items ?? [], busyDrafts, activeTask?.id ?? null, SIDEBAR_DRAFT_LIMIT),
    [activeTask, busyDrafts, tasks, worktreeReport]
  );

  const userTasks = useMemo(() => tasks.filter((t) => t.owner === "user"), [tasks]);

  const activePaneSide: PaneSide = splitState.split ? splitState.activePane : "left";
  // Pane snapshots arrive after commit. Hide the previous document's actions
  // and notes immediately, including when switching roots at the same path.
  const snapshot = paneSnapshots[activePaneSide];
  const activeSnapshot = snapshot.filePath === activeFile && snapshot.loadedKey === `${activeRootDir}::${activeFile}`
    ? snapshot : EMPTY_PANE_SNAPSHOT;
  const outline = activeSnapshot.outline;
  const outlineMode = activeSnapshot.outlineMode;
  const outlineEmptyHint = activeSnapshot.outlineEmptyHint;
  const outlineAvailable = activeSnapshot.outlineAvailable;
  const activeOutlineId = activeSnapshot.activeOutlineId;
  const saveState = activeSnapshot.saveState;
  const annotationProps = activeSnapshot.annotationProps;
  const continuousActive = selectedFiles.length >= 2 && !overviewOpen && !notionView && !gdriveView;
  const [aiSelection, setAISelection] = useState<{ text: string }>();
  useEffect(() => { setAISelection(undefined); }, [activeRootDir, activeFile, activePaneSide]);
  useEffect(() => { setHistoryLines(null); }, [activeRootDir, activeFile, continuousActive]);
  // Continuous reading always has its two-level outline; its notes stay with each file.
  const panelOutlineAvailable = continuousActive || outlineAvailable;
  // Why the notes tab is empty; nothing while the file is still loading.
  const notesEmptyHint = !activeFile
    ? tr("打开 Markdown 文档后，可在此查看批注")
    : activeSnapshot.loadedKey !== `${activeRootDir}::${activeFile}`
    ? ""
    : activeSnapshot.fileStat?.kind === "markdown"
    ? tr("文件过大，暂不支持批注")
    : tr("当前文件不支持批注。可为 Markdown 文档添加高亮和批注。");

  const getPaneRef = useCallback(
    (side: PaneSide): DocumentPaneHandle | null => (side === "right" ? rightPaneRef.current : leftPaneRef.current),
    []
  );

  const getActivePaneRef = useCallback((): DocumentPaneHandle | null => {
    const s = splitStateRef.current;
    return s.split && s.activePane === "right" ? rightPaneRef.current : leftPaneRef.current;
  }, []);

  const handlePaneSnapshotChange = useCallback((side: PaneSide, snapshot: PaneSnapshot) => {
    setPaneSnapshots((prev) => ({ ...prev, [side]: snapshot }));
  }, []);

  const handleActivatePane = useCallback((side: PaneSide) => {
    setSplitState((prev) => (prev.split && prev.activePane !== side ? { ...prev, activePane: side } : prev));
  }, []);

  const handleDismissSaveErrors = useCallback(() => {
    setNotices((prev) => prev.filter((notice) => notice.source !== "save"));
  }, []);

  // A new identity on each successful open (including reopening the same path).
  // A failed open leaves the current repository and its pending reads intact.
  const repoLoad = useRef({ path: "", requested: 0, applied: 0, tasks: [] as TaskInfo[] });
  const statusSeq = useRef(0);
  const replaceRepo = useCallback((info: RepoInfo | null, list: TaskInfo[] = []) => {
    repoLoad.current = { path: info?.path ?? "", requested: 0, applied: 0, tasks: list };
    statusSeq.current++;
    setRepo(info);
    setTasks(list);
    setSyncing(false);
    setWorktreeReport(null);
    setLoadingWorktrees(false);
    setRefreshingWorktreesRemote(false);
    setSessionByContext({});
    setAgentSessions([]);
    setOpeningTarget(null);
  }, []);

  const refreshMainBranchStatus = useCallback(async (repoPath: string) => {
    if (!repoPath || repoPath !== repoLoad.current.path) return null;
    const seq = ++statusSeq.current;
    try {
      const st = await AppService.getMainBranchStatus(repoPath);
      if (seq !== statusSeq.current) return null;
      setMainBranchStatus(st);
      setRepo((prev) =>
        prev && prev.path === repoPath && prev.mainDirty !== st.dirty
          ? { ...prev, mainDirty: st.dirty }
          : prev
      );
      return st;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (!repo?.path || !isGitRepo) return;
    void refreshMainBranchStatus(repo.path);
    return () => { statusSeq.current++; };
  }, [repo?.path, isGitRepo, refreshMainBranchStatus]);

  // Startup, explicit refreshes and remote reconciliation all publish to the
  // same list. Allow a fast local result while a slower sync is pending, but
  // never roll back a newer snapshot (e.g. one containing a just-created draft).
  const loadTasks = useCallback(async (repoPath: string, read = AppService.listTasks) => {
    const load = repoLoad.current;
    if (!repoPath || repoPath !== load.path) return;
    const seq = ++load.requested;
    const list = (await read(repoPath)) ?? [];
    if (repoLoad.current !== load || seq <= load.applied) return;
    load.applied = seq;
    load.tasks = list;
    setTasks(list);
  }, []);

  // Refresh tasks list (and main-branch status so external edits are picked up immediately)
  const refreshTasks = useCallback(async (repoPath: string) => {
    const load = repoLoad.current;
    if (repoPath !== load.path) return [];
    await Promise.all([
      loadTasks(repoPath).catch(() => {}),
      refreshMainBranchStatus(repoPath),
    ]);
    return repoLoad.current === load ? load.tasks : [];
  }, [loadTasks, refreshMainBranchStatus]);

  // Refresh local Agent CLI sessions (agy / claude / codex) associated with repoPath & its worktrees
  const refreshSessions = useCallback(async (repoPath: string) => {
    const allowed = providersRef.current;
    const load = repoLoad.current;
    if (!repoPath || repoPath !== load.path || !allowed.length) return [];
    try {
      const list = (await AppService.listAgentSessions(repoPath) ?? []).filter(session => allowed.some(id => id === session.agent));
      if (load !== repoLoad.current || allowed !== providersRef.current) return [];
      setAgentSessions(list);
      return list;
    } catch {
      return [];
    }
  }, []);

  // Refresh full Worktree lifecycle report (fast local pass or remote batch PR sync)
  const refreshWorktreeStatuses = useCallback(async (repoPath: string, refreshRemote: boolean) => {
    const load = repoLoad.current;
    if (!repoPath || repoPath !== load.path) return null;
    if (refreshRemote) {
      setRefreshingWorktreesRemote(true);
    } else {
      setLoadingWorktrees(true);
    }
    try {
      const rep = await AppService.getWorktreeStatuses(repoPath, refreshRemote);
      if (load !== repoLoad.current) return null;
      setWorktreeReport(rep ?? null);
      return rep ?? null;
    } catch {
      return null;
    } finally {
      if (load === repoLoad.current) {
        if (refreshRemote) setRefreshingWorktreesRemote(false);
        else setLoadingWorktrees(false);
      }
    }
  }, []);

  // Load file tree when active root changes. Only the latest request for the
  // open root counts: a slow answer for the previous one must not replace its
  // tree or split panes.
  const treeSeq = useRef(0);
  const refreshTree = useCallback(
    async (rootDir: string, preferredFile?: string) => {
      if (!rootDir || rootDir !== activeRootDirRef.current) return;
      const seq = ++treeSeq.current;
      const isCurrent = () => seq === treeSeq.current && rootDir === activeRootDirRef.current;
      try {
        const started = timings && performance.now();
        const list = (await AppService.listFiles(rootDir)) ?? [];
        timings?.end("tree.list", started);
        if (!isCurrent()) return;
        setTree({ root: rootDir, nodes: list });
        const fallback = findFirstMarkdown(list);
        setSplitState((prev) =>
          reconcileSplitWithTree(prev, (p) => treeContainsPath(list, p), fallback, preferredFile)
        );
      } catch (err) {
        if (!isCurrent()) return;
        // Never leave another root's files under this one.
        setTree((cur) => (cur.root === rootDir ? cur : { root: rootDir, nodes: [] }));
        notify(tr("无法读取文件夹：{0}", err instanceof Error ? err.message : String(err)), "error");
      }
    },
    [notify]
  );

  const reloadOpenPanes = useCallback(async () => {
    setHistoryLines(null);
    setContinuousReload((n) => n + 1);
    await Promise.all([
      leftPaneRef.current?.reload(),
      splitStateRef.current.split ? rightPaneRef.current?.reload() : Promise.resolve(),
    ]);
  }, []);

  useEffect(() => {
    if (!activeRootDir) return;
    refreshTree(activeRootDir);
  }, [activeRootDir, refreshTree]);

  const flushSave = useCallback(async () => {
    const leftOk = await (leftPaneRef.current?.flushSave() ?? Promise.resolve(true));
    const rightOk = splitStateRef.current.split
      ? await (rightPaneRef.current?.flushSave() ?? Promise.resolve(true))
      : true;
    return leftOk && rightOk;
  }, []);

  const handlePaneSaved = useCallback(() => {
    if (!repo) return;
    if (isEditableMain) void refreshMainBranchStatus(repo.path);
    else void refreshTasks(repo.path);
  }, [isEditableMain, refreshMainBranchStatus, refreshTasks, repo]);

  const handlePaneContentEdited = useCallback(
    (side: PaneSide, targetRoot: string, targetPath: string, nextContent: string) => {
      // The code cursor reports its own new position.
      setHistoryLines((prev) => (prev && !prev.followsCursor && prev.path === targetPath ? null : prev));
      if (!splitStateRef.current.split) return;
      getPaneRef(otherSide(side))?.syncExternalContent(targetRoot, targetPath, nextContent);
    },
    [getPaneRef]
  );

  const handlePaneFileMissing = useCallback(
    (_side: PaneSide, targetRoot: string) => {
      if (targetRoot === currentFile.current.activeRootDir) {
        void refreshTree(targetRoot);
      }
    },
    [refreshTree]
  );

  const schedulePaneScroll = useCallback((side: PaneSide, ratio: number) => {
    const nonce = ++navNonceRef.current;
    setPendingScrolls((prev) => ({ ...prev, [side]: { ratio, nonce } }));
  }, []);

  const schedulePaneLink = useCallback((side: PaneSide, linkTarget?: { line?: number; fragment?: string }) => {
    const nonce = ++navNonceRef.current;
    setPendingLinks((prev) => ({
      ...prev,
      [side]: linkTarget && (linkTarget.line || linkTarget.fragment) ? { ...linkTarget, nonce } : null,
    }));
  }, []);

  // Safe context & file switchers: always flush pending debounced edits before switching
  const switchContext = useCallback(
    async (next: ActiveContext, preserveScroll = false) => {
      if (!(await flushSave())) return;
      if (next.kind === "worktrees") {
        setOverviewOpen(true);
        return true;
      }
      if (preserveScroll) {
        schedulePaneScroll("left", leftPaneRef.current?.getScrollRatio() ?? 0);
        if (splitStateRef.current.split) {
          schedulePaneScroll("right", rightPaneRef.current?.getScrollRatio() ?? 0);
        }
      } else {
        setPendingScrolls({ left: null, right: null });
      }
      setActiveCtx(next);
      return true;
    },
    [flushSave, schedulePaneScroll]
  );

  const switchFile = useCallback(
    async (relPath: string, linkTarget?: { line?: number; fragment?: string }) => {
      setOverviewOpen(false);
      // Opening one file leaves continuous reading; it is the next Shift range's anchor.
      setTreeSelection({ selected: [], anchor: relPath });
      const s = splitStateRef.current;
      const targetSide: PaneSide = s.split ? s.activePane : "left";
      if (relPath === fileOfPane(s, targetSide)) {
        const pane = getPaneRef(targetSide);
        if (linkTarget?.line && linkTarget.line > 0) {
          pane?.scrollToLine(linkTarget.line);
        } else if (linkTarget?.fragment) {
          pane?.scrollToAnchor(linkTarget.fragment);
        }
        return;
      }
      const started = timings && performance.now();
      if (!(await (getPaneRef(targetSide)?.flushSave() ?? Promise.resolve(true)))) return;
      if (started !== undefined) timings?.beginSwitch(targetSide, activeRootDirRef.current, relPath, started);
      schedulePaneLink(targetSide, linkTarget);
      setSplitState((prev) => selectFileInActivePane(prev, relPath));
    },
    [getPaneRef, schedulePaneLink]
  );

  const navigatePaneFile = useCallback(
    async (side: PaneSide, relPath: string, linkTarget?: { line?: number; fragment?: string }) => {
      setOverviewOpen(false);
      setTreeSelection({ selected: [], anchor: relPath });
      const s = splitStateRef.current;
      const targetSide: PaneSide = s.split ? side : "left";
      if (relPath === fileOfPane(s, targetSide)) {
        setSplitState((prev) => (prev.split && prev.activePane !== targetSide ? { ...prev, activePane: targetSide } : prev));
        const pane = getPaneRef(targetSide);
        if (linkTarget?.line && linkTarget.line > 0) {
          pane?.scrollToLine(linkTarget.line);
        } else if (linkTarget?.fragment) {
          pane?.scrollToAnchor(linkTarget.fragment);
        }
        return;
      }
      if (!(await (getPaneRef(targetSide)?.flushSave() ?? Promise.resolve(true)))) return;
      schedulePaneLink(targetSide, linkTarget);
      setSplitState((prev) => navigateInPane(prev, targetSide, relPath));
    },
    [getPaneRef, schedulePaneLink]
  );

  // Two documents need the space: whatever tab is open, the right panel closes in smaller windows.
  const makeRoomForSplit = useCallback(() => {
    if (window.innerWidth < SPLIT_SHELL_WIDTH) setRightPanelOpen(false);
  }, []);

  const handleOpenInSide = useCallback(
    async (relPath: string, side: PaneSide) => {
      if (!relPath) return;
      setOverviewOpen(false);
      setTreeSelection({ selected: [], anchor: relPath });
      const wasSplit = splitStateRef.current.split;
      if (!(await flushSave())) return;
      if (!wasSplit) makeRoomForSplit();
      setSplitState((prev) => dropFileOnSide(prev, relPath, side));
    },
    [flushSave, makeRoomForSplit]
  );

  const handleToggleSplit = useCallback(async () => {
    setOverviewOpen(false);
    setTreeSelection((prev) => (prev.selected.length ? { ...prev, selected: [] } : prev));
    const wasSplit = splitStateRef.current.split;
    if (wasSplit) {
      if (!(await flushSave())) return;
    } else {
      makeRoomForSplit();
    }
    setSplitState((prev) => toggleSplitMode(prev));
  }, [flushSave, makeRoomForSplit]);

  const handleClosePane = useCallback(
    async (side: PaneSide) => {
      if (!(await (getPaneRef(side)?.flushSave() ?? Promise.resolve(true)))) return;
      setSplitState((prev) => closePane(prev, side));
    },
    [getPaneRef]
  );

  const handleSwapPanes = useCallback(async () => {
    if (!splitStateRef.current.split) return;
    if (!(await flushSave())) return;
    setSplitState((prev) => swapPanes(prev));
  }, [flushSave]);

  // Flush unsaved debounced edits before window unload
  useEffect(() => {
    const onBeforeUnload = () => {
      if (leftPaneRef.current?.isDirty() || rightPaneRef.current?.isDirty()) {
        void flushSave();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [flushSave]);

  // The name input lives in the file tree, so both the sidebar and its files must be open.
  const revealFiles = useCallback(() => {
    dispatchSidebar({ type: "reveal" });
    setSectionOpen("files", true);
  }, []);

  const startInlineCreate = useCallback(
    (kind: "file" | "folder", parentDir = "") => {
      if (!repo) return;
      setOverviewOpen(false);
      const cleanDir = parentDir.replace(/^\/+|\/+$/g, "");
      if (!repo.isGitRepo) {
        pendingInlineCreateRef.current = { kind, parentDir: cleanDir };
        setInitGitOpen(true);
        return;
      }
      revealFiles();
      setInlineCreate({ kind, parentDir: cleanDir });
    },
    [repo]
  );

  // Cancel any active inline tree input if the workspace root changes manually
  useEffect(() => {
    setInlineCreate(null);
  }, [activeRootDir]);

  // Show a right-panel tab (never toggles); ⌘I and the topbar share this.
  const revealRightTab = useCallback((tab: RightPanelTab) => {
    setRightPanelTab(tab);
    setRightPanelOpen(true);
  }, []);

  const handleContinuousAISelection = useCallback(
    (filePath: string, text: string) => {
      setAISelection({ text: tr("文件：{0}\n{1}", filePath, text) });
      revealRightTab("ai");
    },
    [revealRightTab]
  );

  const handlePaneAISelection = useCallback(
    (side: PaneSide, filePath: string, text: string) => {
      setSplitState((prev) => (prev.split && prev.activePane !== side ? { ...prev, activePane: side } : prev));
      setAISelection({ text: tr("文件：{0}\n{1}", filePath, text) });
      revealRightTab("ai");
    },
    [revealRightTab]
  );

  const handleLineHistory = useCallback(
    (path: string, range: LineRange) => {
      setHistoryLines({ ...range, path });
      setHistoryScope("line");
      revealRightTab("history");
    },
    [revealRightTab]
  );
  const handlePaneLineHistory = useCallback(
    (side: PaneSide, path: string, range: LineRange) => {
      handleActivatePane(side);
      handleLineHistory(path, range);
    },
    [handleActivatePane, handleLineHistory]
  );
  const handleCodeLinesChange = useCallback((path: string, range: LineRange) => {
    setHistoryLines((prev) => followCursor(prev, { ...range, path, followsCursor: true }));
  }, []);

  const getActiveFindHandle = useCallback((): DocumentFindHandle | null => {
    if (notionView) return notionViewRef.current;
    if (gdriveView) return gdriveViewRef.current;
    if (!repo || overviewOpen) return null;
    if (continuousActive) return continuousRef.current;
    return getActivePaneRef();
  }, [continuousActive, gdriveView, getActivePaneRef, notionView, overviewOpen, repo]);

  // Global keyboard shortcuts (Cmd+F in-file find, Cmd+K search, Cmd+N new file, Cmd+\ sidebar, Cmd+Shift+\ split view, Cmd+I AI Edit panel, Cmd+Shift+G worktree tracker, Cmd+W hide window on macOS)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        openSettings("appearance");
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        const target = getActiveFindHandle();
        if (target) {
          e.preventDefault();
          target.openFind();
        }
        return;
      }
      if (
        ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "g") ||
        (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === "F3")
      ) {
        const target = getActiveFindHandle();
        if (target?.isFindOpen()) {
          e.preventDefault();
          target.findStep(e.shiftKey ? -1 : 1);
          return;
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (repo || notionSearchable || gdriveSearchable) setSearchOpen(true);
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "g") {
        e.preventDefault();
        if (repo) {
          void switchContext(
            overviewOpen ? activeCtx : { kind: "worktrees" },
            false
          );
        }
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        if (repo) {
          const curDir = activeFile.includes("/") ? activeFile.slice(0, activeFile.lastIndexOf("/")) : "";
          startInlineCreate("file", curDir);
        }
      } else if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        !e.altKey &&
        (e.key === "\\" || e.key === "|" || e.code === "Backslash")
      ) {
        e.preventDefault();
        if (repo) void handleToggleSplit();
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "\\") {
        e.preventDefault();
        dispatchSidebar({ type: "user", open: "toggle" });
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "i") {
        e.preventDefault();
        if (repo && plugins.ai) {
          setOverviewOpen(false);
          revealRightTab("ai");
        }
      } else if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "w" && isMyGo()) {
        e.preventDefault();
        void flushSave().then((ok) => {
          if (!ok) return;
          void currentWindow.close();
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openSettings, plugins.ai, activeCtx, overviewOpen, activeFile, flushSave, getActiveFindHandle, handleToggleSplit, notionSearchable, gdriveSearchable, repo, revealRightTab, startInlineCreate, switchContext]);

  const openRightTab = (tab: RightPanelTab) => {
    if (rightPanelOpen && rightPanelTab === tab) {
      setRightPanelOpen(false);
    } else {
      revealRightTab(tab);
    }
  };

  // In a narrow window the sidebar makes room for the right panel and comes back
  // with the space. Views that cover the documents hide the panel, so they change nothing.
  // Neither does anything while a new file is being named: its input is in the sidebar.
  const namingFile = inlineCreate !== null;
  const documentsCovered = overviewOpen || Boolean(notionView) || Boolean(gdriveView);
  useLayoutEffect(() => {
    if (documentsCovered || namingFile) return;
    const syncLayout = () => dispatchSidebar({ type: "layout", viewportWidth: window.innerWidth, rightPanelOpen });
    syncLayout();
    window.addEventListener("resize", syncLayout);
    return () => window.removeEventListener("resize", syncLayout);
  }, [documentsCovered, namingFile, rightPanelOpen]);

  // A closing side panel becomes inert, so focus inside it moves to the button that reopens it.
  useLayoutEffect(() => {
    if (sidebarOpen || !sidebarRef.current?.contains(document.activeElement)) return;
    sidebarExpandRef.current?.focus({ preventScroll: true });
  }, [sidebarOpen]);
  useLayoutEffect(() => {
    if (rightPanelOpen || !rightPanelRef.current?.contains(document.activeElement)) return;
    // Not every tab has its own button in the top bar; the outline button is always there.
    const trigger = (tab: RightPanelTab) =>
      document.querySelector<HTMLButtonElement>(`.topbar [data-right-tab-trigger="${tab}"]`);
    (trigger(rightPanelTabRef.current) ?? trigger("outline"))?.focus({ preventScroll: true });
  }, [rightPanelOpen]);

  const handleJumpHeading = useCallback(
    (heading: OutlineHeading) => {
      getActivePaneRef()?.scrollToHeading(heading);
    },
    [getActivePaneRef]
  );

  // Background remote sync (non-blocking after instant local open)
  const runBackgroundSync = useCallback(
    async (repoPath: string, silent = false) => {
      const load = repoLoad.current;
      if (repoPath !== load.path) return;
      setSyncing(true);
      try {
        const synced = await AppService.syncRepo(repoPath);
        if (load !== repoLoad.current) return;
        setRepo((cur) => (cur && cur.path === synced.path ? synced : cur));
        await loadTasks(repoPath, AppService.reconcileTasks);
        if (load !== repoLoad.current) return;
        void refreshMainBranchStatus(repoPath);
        if (synced.lastSync.updated && currentFile.current.activeRootDir === synced.path) {
          await refreshTree(synced.path);
          if (load !== repoLoad.current || currentFile.current.activeRootDir !== synced.path) return;
          await reloadOpenPanes();
          if (load !== repoLoad.current) return;
          notify(tr("已同步：{0}", synced.lastSync.message));
        } else if (!silent) {
          notify(synced.lastSync.message || tr("已是最新版本"));
        }
      } catch (err) {
        if (!silent && load === repoLoad.current) {
          notify(tr("同步失败：{0}", err instanceof Error ? err.message : String(err)), "error");
        }
      } finally {
        if (load === repoLoad.current) setSyncing(false);
      }
    },
    [loadTasks, notify, refreshTree, refreshMainBranchStatus, reloadOpenPanes]
  );

  // Open any local folder immediately (Git repository or plain directory; remote sync runs in background)
  const handleOpenRepoPath = useCallback(
    async (
      dir: string,
      options?: { sourceKey?: string; silent?: boolean; initialFile?: string }
    ): Promise<boolean> => {
      if (!dir) return false;
      const seq = ++openSeqRef.current;
      const silent = Boolean(options?.silent);
      let draftId: string | null = null;
      if (!silent) {
        setOpeningTarget(options?.sourceKey ?? dir);
      }
      try {
        const info = await AppService.openRepo(dir);
        if (openSeqRef.current !== seq) return false;

        const initialFile = options?.initialFile?.trim() || "";
        const saved = initialFile ? null : loadSavedRepoSession(info.path);
        // Only a draft needs the list to determine its document root. Publishing
        // main even briefly would read the wrong files and persist over the draft.
        draftId = info.isGitRepo ? saved?.taskId ?? null : null;
        const list = draftId ? await AppService.listTasks(info.path) : [];
        if (openSeqRef.current !== seq) return false;
        // Only a successful list with no match confirms the draft is gone.
        if (!Array.isArray(list)) throw new Error(tr("请稍后重试"));
        const restoredTask = draftId && list.find((t) => t.id === draftId);
        if (restoredTask && (!restoredTask.worktreePath || restoredTask.worktreePath === info.path)) {
          throw new Error(tr("请稍后重试"));
        }

        replaceRepo(info, list);
        if (initialFile) {
          setActiveCtx({ kind: "main" });
          setSplitState(initialSplitState(initialFile));
        } else {
          setActiveCtx(restoredTask ? { kind: "task", taskId: restoredTask.id } : { kind: "main" }, true);
          if (saved?.split) makeRoomForSplit();
          setSplitState(
            saved?.split
              ? {
                  split: true,
                  leftFile: saved.activeFile ?? "",
                  rightFile: saved.rightFile ?? "",
                  activePane: saved.activePane === "right" ? "right" : "left",
                }
              : initialSplitState(saved?.activeFile ?? "")
          );
        }

        void AppService.getRecentRepos().then((r) => setRecentRepos(r ?? [])).catch(() => {});
        if (info.isGitRepo) {
          if (!draftId) void loadTasks(info.path).catch(() => {});
          void refreshWorktreeStatuses(info.path, false);
          if (info.hasRemote) {
            void runBackgroundSync(info.path, true);
          } else if (!silent) {
            notify(tr("已打开知识库「{0}」", info.name));
          }
        } else if (!silent) {
          notify(tr("已打开文件夹「{0}」。初始化 Git 后可创建草稿并使用 AI 编辑。", info.name));
        }
        return true;
      } catch (err) {
        if (openSeqRef.current !== seq) return false;
        setOpeningTarget(null);
        if (!silent || draftId) {
          notify(tr("无法打开文件夹：{0}", err instanceof Error ? err.message : String(err)), "error");
        }
        return false;
      }
    },
    [loadTasks, makeRoomForSplit, notify, replaceRepo, refreshWorktreeStatuses, runBackgroundSync, setActiveCtx]
  );

  // When entering the Worktree Status Tracking page, load local Git state immediately then batch-sync remote PRs
  useEffect(() => {
    if (!overviewOpen || !repo?.path || !repo.isGitRepo) return;
    let cancelled = false;
    void (async () => {
      await refreshWorktreeStatuses(repo.path, false);
      if (!cancelled && repo.hasRemote) {
        await refreshWorktreeStatuses(repo.path, true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [overviewOpen, refreshWorktreeStatuses, repo?.hasRemote, repo?.isGitRepo, repo?.path]);

  // Initial environment check + cold-start opened files + auto-restore last opened session repository
  useEffect(() => {
    let cancelled = false;
    AppService.checkEnv()
      .then((res) => {
        if (!cancelled) setEnv(res);
      })
      .catch(() => {});

    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setTools(null);
    if (providers.length) {
      void AppService.checkProviders().then(result => {
        if (!cancelled) setTools(result);
      }).catch(() => { if (!cancelled) notify(tr("未检测到"), "warning"); });
    }
    return () => { cancelled = true; };
  }, [providers, notify]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [recentsRes, pendingRes] = await Promise.all([
          AppService.getRecentRepos().catch(() => []),
          AppService.takePendingOpenFiles().catch(() => []),
        ]);
        if (cancelled) return;
        const recents = recentsRes ?? [];
        const pendingFiles = pendingRes ?? [];
        setRecentRepos(recents);

        if (pendingFiles.length > 0) {
          const firstPath = pendingFiles[0]!;
          if (pendingFiles.length > 1) {
            notify(tr("每次仅支持打开一个文件。已打开「{0}」。", splitPath(firstPath).name));
          }
          try {
            const target = await AppService.resolveExternalOpenTarget(firstPath, "", "");
            if (cancelled) return;
            if (target.kind === "repo" && target.repoPath) {
              await handleOpenRepoPath(target.repoPath, {
                silent: true,
                initialFile: target.isDir ? undefined : target.relPath,
              });
              return;
            }
            if (recents[0]?.path) {
              await handleOpenRepoPath(recents[0].path, { silent: true });
            }
            if (!cancelled) {
              setPreviewPath(target.path);
            }
            return;
          } catch (err) {
            if (!cancelled) {
              notify(tr("无法打开文件：{0}", err instanceof Error ? err.message : String(err)), "error");
            }
          }
        }

        const lastRepo = recents[0];
        if (lastRepo?.path) {
          await handleOpenRepoPath(lastRepo.path, { silent: true });
        }
      } catch {
        // Fall back to welcome screen
      } finally {
        if (!cancelled) setBootstrapping(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [handleOpenRepoPath, notify]);

  // Persist active file, split layout & draft context per repository for seamless session restore
  useEffect(() => {
    if (!repo) return;
    saveRepoSession(repo.path, {
      activeFile: splitState.leftFile || undefined,
      taskId: activeCtx.kind === "task" ? activeCtx.taskId : null,
      split: splitState.split || undefined,
      rightFile: splitState.split && splitState.rightFile ? splitState.rightFile : undefined,
      activePane: splitState.split ? splitState.activePane : undefined,
    });
  }, [activeCtx, repo, splitState]);

  const handleInitGitConfirm = async () => {
    if (!repo || initializingGit) return;
    setInitializingGit(true);
    try {
      const initialized = await AppService.initRepo(repo.path);
      setRepo(initialized);
      setInitGitOpen(false);
      await refreshTasks(initialized.path);
      void AppService.getRecentRepos().then((r) => setRecentRepos(r ?? [])).catch(() => {});
      const pendingCreate = pendingInlineCreateRef.current;
      pendingInlineCreateRef.current = null;
      if (pendingCreate) {
        revealFiles();
        setInlineCreate(pendingCreate);
        notify(
          tr("已在「{0}」初始化 Git。请在侧边栏输入{1}。", initialized.name, pendingCreate.kind === "folder" ? tr("文件夹名称") : tr("文件名"))
        );
      } else {
        notify(tr("已在「{0}」初始化 Git。可直接编辑主分支或新建草稿。", initialized.name));
      }
    } catch (err) {
      notify(tr("初始化 Git 失败：{0}", err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setInitializingGit(false);
    }
  };

  const handlePickRepo = async () => {
    if (openingTarget) return;
    if (!(await flushSave())) return;
    setOpeningTarget("__pick__");
    try {
      const dir = await AppService.pickRepoFolder();
      if (dir) {
        await handleOpenRepoPath(dir, { sourceKey: "__pick__" });
      } else {
        setOpeningTarget(null);
      }
    } catch (err) {
      setOpeningTarget(null);
      notify(tr("无法选择文件夹：{0}", err instanceof Error ? err.message : String(err)), "error");
    }
  };

  const handleSwitchToRecentRepo = (path: string) => {
    if (openingTarget || path === repo?.path) return;
    void flushSave().then((ok) => { if (ok) void handleOpenRepoPath(path); });
  };

  const handleCloseRepo = () => {
    const seq = ++openSeqRef.current;
    void flushSave().then((ok) => {
      if (!ok || seq !== openSeqRef.current) return;
      setNotices([]);
      replaceRepo(null);
    });
  };

  const handleOpenDemo = async () => {
    if (openingTarget) return;
    const seq = ++openSeqRef.current;
    setOpeningTarget("__demo__");
    try {
      const info = await AppService.createDemoRepo();
      if (openSeqRef.current !== seq) return;
      replaceRepo(info);
      setActiveCtx({ kind: "main" });
      setSplitState(initialSplitState(""));
      void loadTasks(info.path).catch(() => {});
      void refreshWorktreeStatuses(info.path, false);
      void AppService.getRecentRepos().then((r) => setRecentRepos(r ?? [])).catch(() => {});
      notify(tr("已打开示例知识库。双击 Markdown 正文开始编辑，变更将自动保存到本地主分支。"));
    } catch (err) {
      if (openSeqRef.current !== seq) return;
      setOpeningTarget(null);
      notify(tr("无法创建示例知识库：{0}", err instanceof Error ? err.message : String(err)), "error");
    }
  };

  const handleSyncRepo = async () => {
    if (!repo || syncing || !(await flushSave())) return;
    void refreshSessions(repo.path);
    if (!repo.isGitRepo) {
      if (activeRootDir) {
        await refreshTree(activeRootDir);
        await reloadOpenPanes();
      }
      notify(tr("文件和对话已刷新"));
      return;
    }
    await runBackgroundSync(repo.path, false);
    if (activeRootDir && currentFile.current.activeRootDir === activeRootDir) {
      await refreshTree(activeRootDir);
      if (!isEditableTask) {
        await reloadOpenPanes();
      }
    }
  };

  // Create an isolated draft and preserve the current reading position.
  const handleNewDraft = async () => {
    if (!repo || creatingTask || !(await flushSave())) return;
    if (!repo.isGitRepo) {
      setInitGitOpen(true);
      return;
    }
    setCreatingTask(true);
    try {
      const leftRatio = leftPaneRef.current?.getScrollRatio() ?? 0;
      const rightRatio = rightPaneRef.current?.getScrollRatio() ?? 0;
      const suggested = activeFile ? tr("编辑 {0}", fileBaseName(activeFile)) : tr("新建草稿");
      const created = await AppService.createTask(repo.path, suggested);
      await refreshTasks(repo.path);
      if (!(await flushSave())) return;
      schedulePaneScroll("left", leftRatio);
      if (splitStateRef.current.split) schedulePaneScroll("right", rightRatio);
      setActiveCtx({ kind: "task", taskId: created.id });
      notify(tr("已创建草稿「{0}」", created.title));
    } catch (err) {
      notify(tr("创建草稿失败：{0}", err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setCreatingTask(false);
    }
  };

  // AI edits use a draft unless the user explicitly opts into direct editing.
  const handleEnsureTaskForAI = useCallback(async (): Promise<TaskInfo | null> => {
    if (!repo) return null;
    if (!repo.isGitRepo) {
      setInitGitOpen(true);
      return null;
    }
    if (activeTask && activeTask.owner === "user") return activeTask;
    try {
      const leftRatio = leftPaneRef.current?.getScrollRatio() ?? 0;
      const rightRatio = rightPaneRef.current?.getScrollRatio() ?? 0;
      const suggested = activeFile ? tr("AI 编辑：{0}", fileBaseName(activeFile)) : tr("AI 协作草稿");
      const created = await AppService.createTask(repo.path, suggested);
      await refreshTasks(repo.path);
      if (!(await flushSave())) return null;
      schedulePaneScroll("left", leftRatio);
      if (splitStateRef.current.split) schedulePaneScroll("right", rightRatio);
      setActiveCtx({ kind: "task", taskId: created.id });
      notify(tr("已创建独立草稿「{0}」，正在启动 AI 编辑…", created.title));
      return created;
    } catch (err) {
      notify(tr("创建草稿失败：{0}", err instanceof Error ? err.message : String(err)), "error");
      return null;
    }
  }, [activeFile, activeTask, flushSave, notify, refreshTasks, repo, schedulePaneScroll]);

  const handleCreateNamedTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repo || !newTaskTitle.trim() || !(await flushSave())) return;
    setCreatingTask(true);
    try {
      const created = await AppService.createTask(repo.path, newTaskTitle.trim());
      setNewTaskOpen(false);
      setNewTaskTitle("");
      await refreshTasks(repo.path);
      await switchContext({ kind: "task", taskId: created.id });
      notify(tr("已创建独立草稿「{0}」", created.title));
    } catch (err) {
      notify(tr("创建草稿失败：{0}", err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setCreatingTask(false);
    }
  };

  const handleMainStatusChanged = useCallback(async () => {
    if (!repo) return;
    await refreshMainBranchStatus(repo.path);
  }, [refreshMainBranchStatus, repo]);

  const handleMoveMainToDraft = useCallback(async () => {
    if (!repo || movingMainToDraft) return;
    setMovingMainToDraft(true);
    try {
      if (!(await flushSave())) return;
      const leftRatio = leftPaneRef.current?.getScrollRatio() ?? 0;
      const rightRatio = rightPaneRef.current?.getScrollRatio() ?? 0;
      const suggested = activeFile ? tr("主分支变更：{0}", fileBaseName(activeFile)) : tr("来自主分支的草稿");
      const created = await AppService.moveMainChangesToDraft(repo.path, suggested);
      await refreshTasks(repo.path);
      void refreshWorktreeStatuses(repo.path, false);
      schedulePaneScroll("left", leftRatio);
      if (splitStateRef.current.split) schedulePaneScroll("right", rightRatio);
      setActiveCtx({ kind: "task", taskId: created.id });
      notify(tr("已将变更移至独立草稿「{0}」。主分支无未提交的变更。", created.title), "success");
    } catch (err) {
      notify(tr("无法将变更移至草稿：{0}", err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setMovingMainToDraft(false);
    }
  }, [activeFile, flushSave, movingMainToDraft, notify, refreshTasks, refreshWorktreeStatuses, repo, schedulePaneScroll]);

  const handleDiscardMainConfirm = useCallback(async () => {
    if (!repo || discardingMain) return;
    setDiscardingMain(true);
    try {
      if (!(await flushSave())) return;
      await AppService.discardMainChanges(repo.path);
      setDiscardMainOpen(false);
      await refreshTasks(repo.path);
      await refreshTree(repo.path);
      if (activeCtx.kind === "main") {
        await reloadOpenPanes();
      }
      notify(tr("已丢弃主分支（{0}）上的所有未提交变更", mainBranchName), "success");
    } catch (err) {
      notify(tr("无法丢弃变更：{0}", err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setDiscardingMain(false);
    }
  }, [activeCtx.kind, discardingMain, flushSave, mainBranchName, notify, refreshTasks, refreshTree, reloadOpenPanes, repo]);

  // Reload document, tree, and changed files automatically when AI finishes editing
  const handleAgentEditFinished = useCallback(
    async (taskId: string) => {
      if (!repo) return;
      const latestTasks = await refreshTasks(repo.path);
      void refreshSessions(repo.path);
      if (taskId === MAIN_EDIT_TASK_ID) {
        if (activeCtx.kind === "main") {
          await refreshTree(repo.path);
          await reloadOpenPanes();
        }
        notify(tr("AI 已完成对主分支（{0}）的编辑。请在提交前检查变更。", mainBranchName));
        return;
      }
      const t = latestTasks.find((item) => item.id === taskId);
      if (t && activeCtx.kind === "task" && activeCtx.taskId === taskId) {
        await refreshTree(t.worktreePath);
        await reloadOpenPanes();
      }
      // Inbox runs report their own outcome (see the inbox agent log listener).
      if (!ingestTaskIdsRef.current.has(taskId)) {
        notify(tr("AI 编辑已完成，文档已刷新"));
      }
    },
    [activeCtx, mainBranchName, notify, refreshSessions, refreshTasks, refreshTree, reloadOpenPanes, repo]
  );

  // Open a conversation: remember it for its own draft (or the main version), jump there if needed,
  // and show it in the right panel. Used by the right-panel switcher and the drafts overview page.
  const handleSelectSession = useCallback(
    async (session: AgentSession) => {
      const ctxKey = sessionContextKey(session);
      setSessionByContext((prev) => (prev[ctxKey] === session.key ? prev : { ...prev, [ctxKey]: session.key }));

      let target: ActiveContext | null = null;
      if (session.taskId) {
        const inDraft = activeCtx.kind === "task" && activeCtx.taskId === session.taskId;
        if (!inDraft && tasks.some((t) => t.id === session.taskId)) {
          target = { kind: "task", taskId: session.taskId };
        }
      } else if (activeCtx.kind !== "main") {
        target = { kind: "main" };
      }
      if (target && !(await switchContext(target, true))) return;
      setOverviewOpen(false);
      revealRightTab("ai");
    },
    [activeCtx, revealRightTab, switchContext, tasks]
  );

  // Reload tasks, files, and sessions when a resumed Agent session finishes replying
  const handleSessionFinished = useCallback(
    async (sessionKey: string) => {
      if (!repo) return;
      const latestTasks = await refreshTasks(repo.path);
      const latestSessions = await refreshSessions(repo.path);
      const sess = latestSessions.find((s) => s.key === sessionKey);
      const targetDir = sess?.worktreePath || sess?.cwd || activeRootDir;
      if (targetDir && targetDir === activeRootDir) {
        await refreshTree(targetDir);
        await reloadOpenPanes();
      } else if (sess?.taskId && activeCtx.kind === "task" && activeCtx.taskId === sess.taskId) {
        const t = latestTasks.find((item) => item.id === sess.taskId);
        if (t) {
          await refreshTree(t.worktreePath);
          await reloadOpenPanes();
        }
      }
      notify(tr("AI 已回复"));
    },
    [activeCtx, activeRootDir, notify, refreshSessions, refreshTasks, refreshTree, reloadOpenPanes, repo]
  );

  const handleSubmitInlineCreate = useCallback(
    async (kind: "file" | "folder", parentDir: string, rawName: string) => {
      if (!repo) return;
      if (!repo.isGitRepo) {
        pendingInlineCreateRef.current = { kind, parentDir };
        setInlineCreate(null);
        setInitGitOpen(true);
        return;
      }

      const combined = parentDir ? `${parentDir}/${rawName.trim()}` : rawName.trim();
      const normalized =
        kind === "folder" ? normalizeNewDirPath(combined) : normalizeNewFilePath(combined);
      if (normalized.error) {
        throw new Error(normalized.error);
      }
      const targetPath = normalized.path;

      if (!isEditableCurrent) {
        if (kind === "file" && treeContainsPath(files, targetPath)) {
          throw new Error(tr("「{0}」已存在", targetPath));
        }
        if (kind === "folder" && (treeContainsDir(files, targetPath) || treeContainsPath(files, targetPath))) {
          throw new Error(tr("「{0}」已存在", targetPath));
        }
      }

      let autoCreatedTask: TaskInfo | null = null;
      try {
        if (!(await flushSave())) throw new Error(tr("请先保存当前文件"));

        let targetTask: TaskInfo | null = isEditableTask ? activeTask : null;
        let targetDir = editRoot;
        if (!targetDir) {
          const draftTitle =
            kind === "folder"
              ? tr("新建文件夹 {0}", targetPath.split("/").pop() ?? targetPath)
              : tr("新建 {0}", fileBaseName(targetPath));
          targetTask = await AppService.createTask(repo.path, draftTitle);
          autoCreatedTask = targetTask;
          targetDir = targetTask.worktreePath;
        }

        if (kind === "folder") {
          const createdDir = await AppService.createDir(targetDir, targetPath);
          setInlineCreate(null);
          await refreshTasks(repo.path);
          if (autoCreatedTask && targetTask) {
            setActiveCtx({ kind: "task", taskId: targetTask.id });
            notify(tr("已在新草稿「{0}」中创建文件夹「{1}」", targetTask.title, createdDir));
          } else {
            await refreshTree(targetDir);
            notify(isEditableMain ? tr("已在主分支创建文件夹「{0}」", createdDir) : tr("已创建文件夹「{0}」", createdDir));
          }
          return;
        }

        const createdPath = await AppService.createFile(targetDir, targetPath, "");
        setInlineCreate(null);
        await refreshTasks(repo.path);
        if (autoCreatedTask && targetTask) {
          setPendingScrolls({ left: null, right: null });
          setPendingLinks({ left: null, right: null });
          setSplitState((prev) => selectFileInActivePane(prev, createdPath));
          setActiveCtx({ kind: "task", taskId: targetTask.id });
          notify(tr("已在新草稿「{0}」中创建文件「{1}」", targetTask.title, createdPath));
        } else {
          await refreshTree(targetDir, createdPath);
          setSplitState((prev) => selectFileInActivePane(prev, createdPath));
          notify(isEditableMain ? tr("已在主分支创建文件「{0}」", createdPath) : tr("已在当前草稿中创建文件「{0}」", createdPath));
        }
      } catch (err) {
        if (autoCreatedTask) {
          await AppService.discardTask(repo.path, autoCreatedTask.id).catch(() => {});
          await refreshTasks(repo.path);
        }
        throw err instanceof Error ? err : new Error(String(err));
      }
    },
    [activeTask, editRoot, files, flushSave, isEditableCurrent, isEditableMain, isEditableTask, notify, refreshTasks, refreshTree, repo]
  );

  const handleCancelInlineCreate = useCallback(() => {
    setInlineCreate(null);
  }, []);

  const handleRevealTreePath = useCallback(
    (relPath: string) => {
      if (!activeRootDir) return;
      const target = relPath ? `${activeRootDir}/${relPath}` : activeRootDir;
      void AppService.revealInFinder(target);
    },
    [activeRootDir]
  );

  const handleWikiLink = useCallback(
    async (target: string, side?: PaneSide) => {
      if (!activeRootDir) return;
      try {
        const resolved = await AppService.resolveWikiLink(activeRootDir, target);
        if (side) await navigatePaneFile(side, resolved);
        else await switchFile(resolved);
      } catch {
        notify(tr("未找到双链引用的文档 [[{0}]]", target));
      }
    },
    [activeRootDir, navigatePaneFile, notify, switchFile]
  );

  const handlePaneWikiLink = useCallback(
    (side: PaneSide, target: string) => {
      void handleWikiLink(target, side);
    },
    [handleWikiLink]
  );

  const handleOpenExternalURL = useCallback(
    (url: string) => {
      void AppService.openExternalURL(url).catch((err) => {
        notify(tr("打开链接失败：{0}", err instanceof Error ? err.message : String(err)), "error");
      });
    },
    [notify]
  );

  const handleRelativeLink = useCallback(
    async (rawHref: string, fromFile?: string, side?: PaneSide) => {
      if (!activeRootDir) return;
      try {
        const resolved = await AppService.resolveLocalLink(
          activeRootDir,
          repo?.path ?? "",
          fromFile ?? activeFile,
          rawHref
        );
        if (resolved.isDir) {
          const fullDir =
            resolved.path === "." ? activeRootDir : `${activeRootDir}/${resolved.path}`;
          void AppService.revealInFinder(fullDir);
          notify(tr("已在 Finder 中显示文件夹「{0}」", resolved.path));
          return;
        }
        const linkTarget = { line: resolved.line, fragment: resolved.fragment };
        if (side) await navigatePaneFile(side, resolved.path, linkTarget);
        else await switchFile(resolved.path, linkTarget);
      } catch (err) {
        notify(err instanceof Error ? err.message : tr("未找到项目内文件：{0}", rawHref), "warning");
      }
    },
    [activeFile, activeRootDir, navigatePaneFile, notify, repo?.path, switchFile]
  );

  const handlePaneRelativeLink = useCallback(
    (side: PaneSide, fromFile: string, rawHref: string) => {
      void handleRelativeLink(rawHref, fromFile, side);
    },
    [handleRelativeLink]
  );

  // Stable callbacks for memoized sidebar & right panel children
  const handleSelectSessionClick = useCallback(
    (session: AgentSession) => {
      void handleSelectSession(session);
    },
    [handleSelectSession]
  );

  const handleSelectFileClick = useCallback(
    (relPath: string) => {
      void switchFile(relPath);
    },
    [switchFile]
  );

  const handleShowFileHistory = useCallback(
    (relPath: string) => {
      void switchFile(relPath);
      setHistoryScope("file");
      revealRightTab("history");
    },
    [revealRightTab, switchFile]
  );

  // --- Continuous reading ---
  const enterContinuous = useCallback(
    (selected: string[], anchor: string) => {
      setOverviewOpen(false);
      setTreeSelection({ selected, anchor });
      // The document behind the stream keeps its pending edits.
      void flushSave();
    },
    [flushSave, setOverviewOpen]
  );

  const handleTreeMultiSelect = useCallback(
    (path: string, mods: TreeClickModifiers, visible: string[]) => {
      const cur = treeSelectionRef.current;
      const result = applyTreeClick(
        { selected: cur.selected, anchor: cur.anchor, activeFile: currentFile.current.activeFile },
        path,
        mods,
        visible,
        treeFileOrder(filesRef.current)
      );
      if (result.selected.length >= 2) {
        enterContinuous(result.selected, result.anchor);
        return;
      }
      setTreeSelection({ selected: [], anchor: result.anchor });
      if (result.open) void switchFile(result.open);
    },
    [enterContinuous, switchFile]
  );

  const handleClearTreeSelection = useCallback(() => {
    const cur = treeSelectionRef.current.selected;
    const target = continuousPositionRef.current?.path || currentFile.current.activeFile || cur[0] || "";
    if (target) void switchFile(target);
    else setTreeSelection((prev) => ({ ...prev, selected: [] }));
  }, [switchFile]);

  const handleRemoveFromStream = useCallback(
    (path: string) => {
      const result = removeFromSelection(treeSelectionRef.current.selected, path);
      if (result.selected.length >= 2) {
        setTreeSelection((prev) => ({ ...prev, selected: result.selected }));
        return;
      }
      if (result.open) void switchFile(result.open);
      else setTreeSelection((prev) => ({ ...prev, selected: [] }));
    },
    [switchFile]
  );

  const handleReadFolder = useCallback(
    (dir: string) => {
      const { files: list, total, truncated } = collectFolderFiles(filesRef.current, dir);
      if (list.length === 0) {
        notify(tr("「{0}」中没有可阅读的文件", dir));
        return;
      }
      if (list.length === 1) {
        void switchFile(list[0]!);
        return;
      }
      enterContinuous(list, list[0]!);
      if (truncated) notify(tr("「{0}」共有 {1} 个文件，已按文件树顺序选取前 {2} 篇", dir, total, list.length), "warning");
    },
    [enterContinuous, notify, switchFile]
  );

  const handleContinuousWikiLink = useCallback(
    async (_fromPath: string, target: string) => {
      if (!activeRootDir) return;
      try {
        const resolved = await AppService.resolveWikiLink(activeRootDir, target);
        // A document already in the stream is scrolled to, not opened.
        if (treeSelectionRef.current.selected.includes(resolved) && continuousRef.current?.scrollToDoc(resolved)) return;
        await switchFile(resolved);
      } catch {
        notify(tr("未找到双链引用的文档 [[{0}]]", target));
      }
    },
    [activeRootDir, notify, switchFile]
  );

  const handleContinuousRelativeLink = useCallback(
    async (fromPath: string, rawHref: string) => {
      if (!activeRootDir) return;
      try {
        const resolved = await AppService.resolveLocalLink(activeRootDir, repo?.path ?? "", fromPath, rawHref);
        if (resolved.isDir) {
          void AppService.revealInFinder(resolved.path === "." ? activeRootDir : `${activeRootDir}/${resolved.path}`);
          notify(tr("已在 Finder 中显示文件夹「{0}」", resolved.path));
          return;
        }
        if (
          treeSelectionRef.current.selected.includes(resolved.path) &&
          continuousRef.current?.scrollToDoc(resolved.path, resolved.fragment || undefined)
        ) {
          return;
        }
        await switchFile(resolved.path, { line: resolved.line, fragment: resolved.fragment });
      } catch (err) {
        notify(err instanceof Error ? err.message : tr("未找到项目内文件：{0}", rawHref), "warning");
      }
    },
    [activeRootDir, notify, repo?.path, switchFile]
  );

  const handleContinuousWikiLinkClick = useCallback(
    (fromPath: string, target: string) => void handleContinuousWikiLink(fromPath, target),
    [handleContinuousWikiLink]
  );
  const handleContinuousRelativeLinkClick = useCallback(
    (fromPath: string, href: string) => void handleContinuousRelativeLink(fromPath, href),
    [handleContinuousRelativeLink]
  );

  const handleJumpContinuous = useCallback((target: { path: string; headingId?: string }) => {
    if (target.headingId) continuousRef.current?.scrollToHeading(target.headingId);
    else continuousRef.current?.scrollToDoc(target.path);
  }, []);

  // Drop deleted or moved files from the selection whenever the tree reloads.
  useEffect(() => {
    const cur = treeSelectionRef.current.selected;
    if (cur.length === 0) return;
    const result = reconcileSelection(cur, treeFileOrder(files));
    if (result.selected.length === cur.length && result.selected.every((p, i) => p === cur[i])) return;
    if (result.selected.length >= 2) {
      setTreeSelection((prev) => ({ ...prev, selected: result.selected }));
    } else if (result.open) {
      void switchFile(result.open);
    } else {
      setTreeSelection((prev) => ({ ...prev, selected: [] }));
    }
  }, [files, switchFile]);

  // Another knowledge base starts without a selection. Drafts of the same one
  // share relative paths (sending "用 AI 一起读" from the main version opens a
  // new draft), so the stream follows into them and the tree reconcile above
  // drops whatever the draft does not have.
  useEffect(() => {
    setTreeSelection({ selected: [], anchor: "" });
  }, [repo?.path]);

  // Notes stay with each file: the stream shows the outline instead.
  useEffect(() => {
    if (continuousActive && rightPanelTab === "notes") setRightPanelTab("outline");
  }, [continuousActive, rightPanelTab]);

  // Esc (outside inputs, menus and dialogs) returns to the document being read.
  useEffect(() => {
    if (!continuousActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (document.querySelector("dialog[open], .selection-box, .tree-context-menu")) return;
      if (continuousRef.current?.closeFind()) {
        e.preventDefault();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true'], .cm-editor")) return;
      e.preventDefault();
      handleClearTreeSelection();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [continuousActive, handleClearTreeSelection]);

  // "New conversation": forget the selected conversation of the current draft only
  const handleClearSession = useCallback(() => {
    if (!activeContextKey) return;
    setSessionByContext((prev) => {
      if (!(activeContextKey in prev)) return prev;
      const next = { ...prev };
      delete next[activeContextKey];
      return next;
    });
  }, [activeContextKey]);
  const handleCloseRightPanel = useCallback(() => setRightPanelOpen(false), []);
  const handleRequestInitGit = useCallback(() => setInitGitOpen(true), []);
  const handleOpenDiffModal = useCallback(() => {
    setDiffTarget(null);
    setDiffOpen(true);
  }, []);
  const handleSelectTaskFromPanel = useCallback(
    (taskId: string) => {
      void switchContext({ kind: "task", taskId }, true);
    },
    [switchContext]
  );
  const handleFlushSave = useCallback(() => flushSave(), [flushSave]);

  const handleOpenWorktreeFromTracker = useCallback(
    async (item: WorktreeStatus, filePath?: string) => {
      if (!repo) return;
      let list = tasks;
      if (!list.some((t) => t.id === item.id)) {
        list = await refreshTasks(repo.path);
      }
      const matched = list.find((t) => t.id === item.id || t.worktreePath === item.worktreePath);
      if (matched) {
        if (!(await switchContext({ kind: "task", taskId: matched.id }, false))) return false;
        if (filePath) setSplitState((prev) => selectFileInActivePane(prev, filePath));
        return true;
      } else {
        notify(tr("未找到指定草稿，草稿状态已刷新"), "warning");
        void refreshWorktreeStatuses(repo.path, false);
      }
    },
    [notify, refreshTasks, refreshWorktreeStatuses, repo, switchContext, tasks]
  );

  const handleOpenSubmitFromTracker = useCallback(
    async (item: WorktreeStatus) => {
      if (await handleOpenWorktreeFromTracker(item)) revealRightTab("submit");
    },
    [handleOpenWorktreeFromTracker, revealRightTab]
  );

  const handleOpenDiffFromTracker = useCallback((item: WorktreeStatus) => {
    setDiffTarget({
      id: item.id,
      title: item.title,
      note: item.note,
      owner: item.owner,
      branch: item.branch,
      baseBranch: item.baseBranch,
      worktreePath: item.worktreePath,
      status: item.stage,
      createdAt: item.createdAt ?? "",
      updatedAt: item.lastActivityAt ?? "",
      changedFiles: item.changedFiles,
      pr: item.pr,
    });
    setDiffOpen(true);
  }, []);

  const handleWorktreeCleanupDone = useCallback(
    async (summary: string) => {
      if (!repo) return;
      const synced = await AppService.syncRepo(repo.path).catch(() => null);
      if (synced) setRepo(synced);
      const [remaining] = await Promise.all([
        refreshTasks(repo.path),
        refreshSessions(repo.path),
        refreshWorktreeStatuses(repo.path, false),
      ]);
      if (activeTask && !remaining.some((task) => task.id === activeTask.id)) {
        setDocumentContext({ kind: "main" });
      }
      notify(summary);
    },
    [activeTask, notify, refreshSessions, refreshTasks, refreshWorktreeStatuses, repo]
  );

  const handleRefreshWorktreesFromPage = useCallback(
    async (refreshRemote: boolean) => {
      if (!repo) return;
      await Promise.all([
        refreshTasks(repo.path),
        refreshSessions(repo.path),
        refreshWorktreeStatuses(repo.path, refreshRemote),
      ]);
    },
    [refreshSessions, refreshTasks, refreshWorktreeStatuses, repo]
  );

  // Subscribe to native auto-updater state transitions
  useEffect(() => {
    let active = true;
    const applyUpdateState = (next: UpdateState) => {
      if (!active) return;
      const prev = prevUpdateStatusRef.current;
      prevUpdateStatusRef.current = next.status;
      setUpdateState(next);

      const followUp = updateFollowUp(prev, next, relaunchWhenReadyRef.current);
      if (followUp === "relaunch") {
        relaunchWhenReadyRef.current = false;
        void requestRelaunchRef.current();
        return;
      }

      if (followUp === "ready") {
        const tag = next.latestVersion
          ? next.latestVersion.startsWith("v")
            ? next.latestVersion
            : `v${next.latestVersion}`
          : tr("新版本");
        notify(tr("Iris {0} 已下载。选择「重启并更新」立即安装，或在下次退出 Iris 时自动安装。", tag));
        return;
      }

      if (followUp === "download-failed") {
        relaunchWhenReadyRef.current = false;
        notify(tr("更新下载失败：{0}", next.error || tr("请检查网络连接后重试")), "error");
        return;
      }

      if (next.manualCheck) {
        if (next.status === "idle") {
          const cur = next.currentVersion ? ` (v${next.currentVersion.replace(/^v/, "")})` : "";
          notify(tr("已是最新版本{0}", cur));
        } else if (next.status === "disabled") {
          if (next.disabledReason === "readonly_location") {
            notify(tr("请将 Iris 移至「应用程序」文件夹以启用自动更新"));
          } else if (next.disabledReason === "dev_build") {
            notify(tr("开发模式下不支持自动更新"));
          } else {
            notify(tr("当前版本未启用自动更新"));
          }
        } else if (next.status === "error") {
          notify(tr("检查更新失败：{0}", next.error || tr("请稍后重试")), "error");
        }
      }
    };

    void AppService.getUpdateState()
      .then((initial) => {
        if (!active || !initial) return;
        prevUpdateStatusRef.current = initial.status;
        setUpdateState(initial);
      })
      .catch(() => {});

    const off = events.updateState.on(applyUpdateState);
    return () => {
      active = false;
      off();
    };
  }, [notify]);

  // External sources: learn the Notion connection once so the sidebar entry can show it.
  useEffect(() => {
    if (!plugins.notion) return;
    let active = true;
    void AppService.getSourceAuthStatus(NOTION)
      .then((st) => {
        if (active) setNotionStatus((cur) => cur ?? st);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [plugins.notion]);
  // Whether each source has a tree to show; null until its state has been read.
  const notionConnected = notionSidebar ? notionSidebar.connected : notionStatus && !isSourceConnected(notionStatus) ? false : null;
  const gdriveConnected = gdriveSidebar ? gdriveSidebar.connected : gdriveStatus && !isSourceConnected(gdriveStatus) ? false : null;
  const externalSources = [
    ...(plugins.notion ? [{ id: "notion" as const, name: "Notion", connected: notionConnected }] : []),
    ...(plugins.gdrive ? [{ id: "gdrive" as const, name: "Google Drive", connected: gdriveConnected }] : []),
  ];
  const openSourceSettings = () => openSettings("sources", externalSources.length === 1 ? externalSources[0]!.id : undefined);

  // The Notion sidebar mirror: read the cached tree once, then follow sync events.
  const refreshNotionSidebar = useCallback(() => {
    if (!plugins.notion) return;
    void AppService.getNotionSidebarState()
      .then(setNotionSidebar)
      .catch(() => {});
  }, [plugins.notion]);
  useEffect(() => {
    if (!plugins.notion) return;
    refreshNotionSidebar();
    return events.notionSync.on((ev) => setNotionSidebar(ev.state));
  }, [plugins.notion, refreshNotionSidebar]);
  // Connecting or disconnecting in the settings dialog changes the mirror too.
  useEffect(() => {
    if (notionStatus) refreshNotionSidebar();
  }, [notionStatus?.state, notionStatus?.method, refreshNotionSidebar]);
  // A disconnected mirror has no pages to show, and another connection (a
  // re-login into a different account keeps `connected` true) must not keep
  // showing the previous account's page.
  const notionScopeRef = useRef<string | null>(null);
  const notionScopeKey = notionSidebar?.scopeKey ?? "";
  useEffect(() => {
    if (!notionSidebar) return;
    if (!notionSidebar.connected || connectionChanged(notionScopeRef.current, notionScopeKey)) setNotionView(null);
    notionScopeRef.current = notionScopeKey;
  }, [notionSidebar, notionScopeKey]);
  // Another knowledge base starts on its own documents.
  useEffect(() => {
    setNotionView(null);
  }, [repo?.path]);

  const notionSidebarRef = useRef(notionSidebar);
  notionSidebarRef.current = notionSidebar;
  const handleOpenNotionPage = useCallback(
    (id: string) => {
      // A database is a container, never a page: it is expanded in the sidebar.
      if (notionSidebarRef.current?.nodes[id]?.kind === "database") {
        notify(tr("这是一个数据库：请在侧栏中展开它查看其中的页面。"));
        return;
      }
      setOverviewOpenState(false);
      setGDriveView(null);
      setNotionJump(null);
      setNotionView(id);
    },
    [notify]
  );

  const handleSearchNotionPage = useCallback(
    (id: string, line?: number) => {
      handleOpenNotionPage(id);
      if (line && line > 0) setNotionJump({ line, seq: ++notionJumpSeq.current });
    },
    [handleOpenNotionPage]
  );

  const handleOpenMountPicker = useCallback((query?: string) => {
    setMountPicker({ open: true, query: query ?? "" });
  }, []);

  const handleSaveMounts = useCallback(async (mounts: NotionMount[]) => {
    const st = await AppService.setNotionMounts(mounts);
    setNotionSidebar(st);
    setNotionView((cur) => (cur && !st.nodes[cur] ? null : cur));
  }, []);

  const handleUnmount = useCallback(
    (id: string) => {
      const cur = notionSidebarRef.current?.mounts ?? [];
      void handleSaveMounts(removeMount(cur, id)).catch((err) =>
        notify(tr("无法保存挂载：{0}", err instanceof Error ? err.message : String(err)), "error")
      );
    },
    [handleSaveMounts, notify]
  );

  const handleExpandNotionNode = useCallback(
    async (id: string) => {
      try {
        setNotionSidebar(await AppService.expandNotionNode(id));
      } catch (err) {
        notify(tr("无法展开 Notion 页面：{0}", err instanceof Error ? err.message : String(err)), "error");
        refreshNotionSidebar();
        throw err;
      }
    },
    [notify, refreshNotionSidebar]
  );

  const handleSyncNotion = useCallback(() => {
    setNotionSidebar((cur) => (cur ? { ...cur, syncing: true } : cur));
    void AppService.syncNotionNow()
      .then((st) => {
        setNotionSidebar(st);
        if (st.lastError) notify(tr("Notion 同步失败：{0}", st.lastError), "error");
      })
      .catch((err) => {
        notify(tr("Notion 同步失败：{0}", err instanceof Error ? err.message : String(err)), "error");
        refreshNotionSidebar();
      });
  }, [notify, refreshNotionSidebar]);

  // ---- Notion bookmarks: `notion:<id>` entries of the worktree's bookmark list ----
  const describeNotion = useCallback(
    (id: string) => describeNotionBookmark(id, notionSidebar, reading.notionTitle(id)),
    // bookmarkVersion: a remembered title changed.
    [notionSidebar, bookmarkVersion]
  );
  const isNotionBookmarked = useCallback((id: string) => bookmarks.includes(notionBookmarkKey(id)), [bookmarks]);
  // The top bar's bookmark for the open Notion page (same place as a file's).
  const notionBookmarkTarget = notionView
    ? notionTopbarBookmark(notionView, activeRootDir, notionSidebar, notionLoaded, reading.notionTitle(notionView))
    : null;
  const rememberNotionTitle = useCallback((id: string, title: string) => {
    if (reading.rememberNotionTitle(id, title, notionSidebarRef.current?.scopeKey || undefined)) setBookmarkVersion((v) => v + 1);
  }, []);
  // Bookmarked pages keep the title the sidebar last saw (renames in Notion follow).
  useEffect(() => {
    if (!notionSidebar?.connected) return;
    let changed = false;
    for (const key of bookmarks) {
      const id = parseNotionBookmark(key);
      const title = id ? notionSidebar.nodes[id]?.title?.trim() : "";
      if (id && title && reading.rememberNotionTitle(id, title, notionSidebar.scopeKey || undefined)) changed = true;
    }
    if (changed) setBookmarkVersion((v) => v + 1);
  }, [bookmarks, notionSidebar]);

  /** Adds or removes a Notion page bookmark; returns true when it was added. */
  const toggleNotionBookmark = useCallback(
    (id: string, title?: string) => {
      const key = notionBookmarkKey(id);
      const root = activeRootDirRef.current;
      if (!key || !root) return false;
      const pageId = parseNotionBookmark(key)!;
      if (title?.trim()) reading.rememberNotionTitle(pageId, title, notionSidebarRef.current?.scopeKey || undefined);
      const adding = !reading.bookmarks(root).includes(key);
      if (adding) setSectionOpen("bookmarks", true);
      reading.toggle(root, key);
      setBookmarkVersion((v) => v + 1);
      return adding;
    },
    []
  );

  const handleSelectNotionBookmark = useCallback(
    (id: string) => {
      const problem = notionBookmarkProblem(describeNotion(id));
      if (problem) {
        notify(problem, "warning");
        return;
      }
      handleOpenNotionPage(id);
    },
    [describeNotion, handleOpenNotionPage, notify]
  );

  const handleToggleNotionTreeBookmark = useCallback(
    (node: { id: string; title: string }) => {
      const title = node.title?.trim() || tr("无标题");
      const added = toggleNotionBookmark(node.id, node.title);
      notify(added ? tr("已将「{0}」加入书签", title) : tr("已移除书签「{0}」", title));
    },
    [notify, toggleNotionBookmark]
  );

  // ---- Import Notion into the repository ----
  const [notionImportTarget, setNotionImportTarget] = useState<NotionImportTarget | null>(null);
  const [importingNotion, setImportingNotion] = useState(false);
  const notionImportBlocked = !repo
    ? tr("请先打开一个本地知识库")
    : !repo.isGitRepo
      ? tr("请先将此文件夹初始化为 Git 仓库，再导入 Notion 内容")
      : "";
  const importDestination = editRoot
    ? isEditableMain
      ? tr("将直接导入到主分支（{0}）的工作目录，导入后可在变更中审阅。", mainBranchName)
      : tr("将导入到当前草稿「{0}」。", activeTask?.title ?? "")
    : tr("将自动新建草稿「{0}」并导入，审阅后再合并进主分支。", tr("导入 Notion：{0}", notionImportTarget?.title ?? ""));
  const importFolders = useMemo(() => (notionImportTarget ? repoFolders(files) : []), [files, notionImportTarget]);

  const openNotionImport = useCallback(
    (target: NotionImportTarget) => {
      if (notionImportBlocked) {
        notify(notionImportBlocked, "info");
        return;
      }
      setNotionImportTarget(target);
    },
    [notify, notionImportBlocked]
  );

  const handleImportNotionNode = useCallback(
    (node: { id: string; kind: string; title: string; childrenLoaded?: boolean; childIds?: string[] }) => {
      openNotionImport({
        id: node.id,
        kind: node.kind === "database" ? "database" : "page",
        title: node.title?.trim() || tr("无标题"),
        hasChildren: !node.childrenLoaded || (node.childIds?.length ?? 0) > 0,
      });
    },
    [openNotionImport]
  );

  const handleSubmitNotionImport = useCallback(
    async (form: NotionImportForm, dir: string) => {
      const target = notionImportTarget;
      if (!repo || !target || importingNotion) return;
      setImportingNotion(true);
      let autoTask: TaskInfo | null = null;
      try {
        if (!(await flushSave())) throw new Error(tr("请先保存当前文件"));
        let root = editRoot;
        if (!root) {
          autoTask = await AppService.createTask(repo.path, tr("导入 Notion：{0}", target.title));
          root = autoTask.worktreePath;
        }
        const result = await AppService.importNotionToRepo(root, importRequest(target, form, dir));
        setNotionImportTarget(null);
        await refreshTasks(repo.path);
        const main = result.mainPath;
        if (autoTask) {
          setPendingScrolls({ left: null, right: null });
          setPendingLinks({ left: null, right: null });
          setSplitState((prev) => selectFileInActivePane(prev, main));
          setActiveCtx({ kind: "task", taskId: autoTask.id });
        } else {
          setOverviewOpen(false);
          await refreshTree(root, main);
          setSplitState((prev) => selectFileInActivePane(prev, main));
        }
        const summary = importSummary(result, autoTask?.title);
        notify(summary.message, summary.level);
      } catch (err) {
        if (autoTask) {
          await AppService.discardTask(repo.path, autoTask.id).catch(() => {});
          await refreshTasks(repo.path);
        }
        notify(tr("导入 Notion 失败：{0}", err instanceof Error ? err.message : String(err)), "error");
      } finally {
        setImportingNotion(false);
      }
    },
    [editRoot, flushSave, importingNotion, notify, notionImportTarget, refreshTasks, refreshTree, repo, setActiveCtx, setOverviewOpen]
  );

  // ---- Google Drive sidebar mirror, OnePick, bookmarks, and repo import ----
  useEffect(() => {
    if (!plugins.gdrive) return;
    let active = true;
    void AppService.getSourceAuthStatus(GDRIVE)
      .then((info) => {
        if (active) setGDriveStatus(info);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [plugins.gdrive]);

  const refreshGDriveSidebar = useCallback(() => {
    if (!plugins.gdrive) return;
    void AppService.getGDriveSidebarState()
      .then(setGDriveSidebar)
      .catch(() => {});
  }, [plugins.gdrive]);
  useEffect(() => {
    if (!plugins.gdrive) return;
    refreshGDriveSidebar();
    return events.gdriveSync.on((ev) => setGDriveSidebar(ev.state));
  }, [plugins.gdrive, refreshGDriveSidebar]);
  useEffect(() => {
    if (gdriveStatus) refreshGDriveSidebar();
  }, [gdriveStatus?.state, gdriveStatus?.method, refreshGDriveSidebar]);

  const gdriveScopeRef = useRef<string | null>(null);
  const gdriveScopeKey = gdriveSidebar?.scopeKey ?? "";
  useEffect(() => {
    if (!gdriveSidebar) return;
    if (!gdriveSidebar.connected || connectionChanged(gdriveScopeRef.current, gdriveScopeKey)) setGDriveView(null);
    gdriveScopeRef.current = gdriveScopeKey;
  }, [gdriveSidebar, gdriveScopeKey]);
  useEffect(() => {
    setGDriveView(null);
  }, [repo?.path]);

  const gdriveSidebarRef = useRef(gdriveSidebar);
  gdriveSidebarRef.current = gdriveSidebar;
  const handleOpenGDriveFile = useCallback(
    (id: string) => {
      if (gdriveSidebarRef.current?.nodes[id]?.kind === "folder") {
        notify(tr("这是一个文件夹：请在侧栏中展开它查看其中的文件。"));
        return;
      }
      setOverviewOpenState(false);
      setNotionView(null);
      setGDriveJump(null);
      setGDriveView(id);
    },
    [notify]
  );

  const handleSearchGDriveFile = useCallback(
    (id: string, line?: number) => {
      handleOpenGDriveFile(id);
      if (line && line > 0) setGDriveJump({ line, seq: ++gdriveJumpSeq.current });
    },
    [handleOpenGDriveFile]
  );

  const handleOpenGDriveMountPicker = useCallback((query?: string) => {
    setGDriveMountPicker({ open: true, query: query ?? "" });
  }, []);

  const handlePickGDriveFiles = useCallback(async () => {
    try {
      const st = await AppService.pickGDriveFiles();
      setGDriveSidebar(st);
      notify(tr("已更新 Google Drive 挂载文件"), "success");
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (text !== tr("已取消连接")) notify(text, "error");
    }
  }, [notify]);

  const handleSaveGDriveMounts = useCallback(async (mounts: GDriveMount[]) => {
    const st = await AppService.setGDriveMounts(mounts);
    setGDriveSidebar(st);
    setGDriveView((cur) => (cur && !st.nodes[cur] ? null : cur));
  }, []);

  const handleUnmountGDrive = useCallback(
    (id: string) => {
      const cur = gdriveSidebarRef.current?.mounts ?? [];
      void handleSaveGDriveMounts(removeGDriveMount(cur, id)).catch((err) =>
        notify(tr("无法保存挂载：{0}", err instanceof Error ? err.message : String(err)), "error")
      );
    },
    [handleSaveGDriveMounts, notify]
  );

  const handleExpandGDriveFolder = useCallback(
    async (id: string) => {
      try {
        setGDriveSidebar(await AppService.expandGDriveFolder(id));
      } catch (err) {
        notify(tr("无法展开 Google Drive 文件夹：{0}", err instanceof Error ? err.message : String(err)), "error");
        refreshGDriveSidebar();
        throw err;
      }
    },
    [notify, refreshGDriveSidebar]
  );

  const handleSyncGDrive = useCallback(() => {
    setGDriveSidebar((cur) => (cur ? { ...cur, syncing: true } : cur));
    void AppService.syncGDriveNow()
      .then((st) => {
        setGDriveSidebar(st);
        if (st.lastError) notify(tr("Google Drive 同步失败：{0}", st.lastError), "error");
      })
      .catch((err) => {
        notify(tr("Google Drive 同步失败：{0}", err instanceof Error ? err.message : String(err)), "error");
        refreshGDriveSidebar();
      });
  }, [notify, refreshGDriveSidebar]);

  // Google Drive bookmarks (`gdrive:<fileId>`)
  const describeGDrive = useCallback(
    (id: string) => describeGDriveBookmark(id, gdriveSidebar, reading.gdriveTitle(id)),
    [gdriveSidebar, bookmarkVersion]
  );
  const isGDriveBookmarked = useCallback((id: string) => bookmarks.includes(gdriveBookmarkKey(id)), [bookmarks]);
  const gdriveBookmarkTarget = gdriveView
    ? gdriveTopbarBookmark(gdriveView, activeRootDir, gdriveSidebar, gdriveLoaded, reading.gdriveTitle(gdriveView))
    : null;
  const rememberGDriveTitle = useCallback((id: string, title: string) => {
    if (reading.rememberGDriveTitle(id, title, gdriveSidebarRef.current?.scopeKey || undefined)) setBookmarkVersion((v) => v + 1);
  }, []);
  useEffect(() => {
    if (!gdriveSidebar?.connected) return;
    let changed = false;
    for (const key of bookmarks) {
      const id = parseGDriveBookmark(key);
      const title = id ? gdriveSidebar.nodes[id]?.title?.trim() : "";
      if (id && title && reading.rememberGDriveTitle(id, title, gdriveSidebar.scopeKey || undefined)) changed = true;
    }
    if (changed) setBookmarkVersion((v) => v + 1);
  }, [bookmarks, gdriveSidebar]);

  const toggleGDriveBookmark = useCallback((id: string, title?: string) => {
    const key = gdriveBookmarkKey(id);
    const root = activeRootDirRef.current;
    if (!key || !root) return false;
    const fileId = parseGDriveBookmark(key)!;
    if (title?.trim()) reading.rememberGDriveTitle(fileId, title, gdriveSidebarRef.current?.scopeKey || undefined);
    const adding = !reading.bookmarks(root).includes(key);
    if (adding) setSectionOpen("bookmarks", true);
    reading.toggle(root, key);
    setBookmarkVersion((v) => v + 1);
    return adding;
  }, []);

  const handleSelectGDriveBookmark = useCallback(
    (id: string) => {
      const problem = gdriveBookmarkProblem(describeGDrive(id));
      if (problem) {
        notify(problem, "warning");
        return;
      }
      handleOpenGDriveFile(id);
    },
    [describeGDrive, handleOpenGDriveFile, notify]
  );

  const handleToggleGDriveTreeBookmark = useCallback(
    (node: { id: string; title: string }) => {
      const title = node.title?.trim() || tr("无标题");
      const added = toggleGDriveBookmark(node.id, node.title);
      notify(added ? tr("已将「{0}」加入书签", title) : tr("已移除书签「{0}」", title));
    },
    [notify, toggleGDriveBookmark]
  );

  // Import Google Drive into the repository
  const [gdriveImportTarget, setGDriveImportTarget] = useState<GDriveImportTarget | null>(null);
  const [importingGDrive, setImportingGDrive] = useState(false);
  const gdriveImportBlocked = !repo
    ? tr("请先打开一个本地知识库")
    : !repo.isGitRepo
      ? tr("请先将此文件夹初始化为 Git 仓库，再导入 Google Drive 内容")
      : "";
  const gdriveImportDestination = editRoot
    ? isEditableMain
      ? tr("将直接导入到主分支（{0}）的工作目录，导入后可在变更中审阅。", mainBranchName)
      : tr("将导入到当前草稿「{0}」。", activeTask?.title ?? "")
    : tr("将自动新建草稿「{0}」并导入，审阅后再合并进主分支。", tr("导入 Google Drive：{0}", gdriveImportTarget?.title ?? ""));
  const gdriveImportFolders = useMemo(() => (gdriveImportTarget ? repoFolders(files) : []), [files, gdriveImportTarget]);

  const openGDriveImport = useCallback(
    (target: GDriveImportTarget) => {
      if (gdriveImportBlocked) {
        notify(gdriveImportBlocked, "info");
        return;
      }
      setGDriveImportTarget(target);
    },
    [notify, gdriveImportBlocked]
  );

  const handleImportGDriveNode = useCallback(
    (node: { id: string; kind: string; title: string }) => {
      const k = (node.kind === "folder" || node.kind === "doc" || node.kind === "sheet" || node.kind === "slide" ? node.kind : "file") as GDriveImportTarget["kind"];
      openGDriveImport({ id: node.id, kind: k, title: node.title?.trim() || tr("无标题") });
    },
    [openGDriveImport]
  );

  const handleSubmitGDriveImport = useCallback(
    async (form: GDriveImportForm, dir: string) => {
      const target = gdriveImportTarget;
      if (!repo || !target || importingGDrive) return;
      setImportingGDrive(true);
      let autoTask: TaskInfo | null = null;
      try {
        if (!(await flushSave())) throw new Error(tr("请先保存当前文件"));
        let root = editRoot;
        if (!root) {
          autoTask = await AppService.createTask(repo.path, tr("导入 Google Drive：{0}", target.title));
          root = autoTask.worktreePath;
        }
        const result = await AppService.importGDriveToRepo(root, gdriveImportRequest(target, form, dir));
        setGDriveImportTarget(null);
        await refreshTasks(repo.path);
        const main = result.mainPath;
        if (autoTask) {
          setPendingScrolls({ left: null, right: null });
          setPendingLinks({ left: null, right: null });
          setSplitState((prev) => selectFileInActivePane(prev, main));
          setActiveCtx({ kind: "task", taskId: autoTask.id });
        } else {
          setOverviewOpen(false);
          await refreshTree(root, main);
          setSplitState((prev) => selectFileInActivePane(prev, main));
        }
        const summary = gdriveImportSummary(result, autoTask?.title);
        notify(summary.message, summary.level);
      } catch (err) {
        if (autoTask) {
          await AppService.discardTask(repo.path, autoTask.id).catch(() => {});
          await refreshTasks(repo.path);
        }
        notify(tr("导入 Google Drive 失败：{0}", err instanceof Error ? err.message : String(err)), "error");
      } finally {
        setImportingGDrive(false);
      }
    },
    [editRoot, flushSave, gdriveImportTarget, importingGDrive, notify, refreshTasks, refreshTree, repo, setActiveCtx, setOverviewOpen]
  );

  const refreshDefaultAppStatus = useCallback(() => {
    void AppService.getDefaultMarkdownAppStatus()
      .then((st) => {
        if (st) setDefaultAppStatus(st);
      })
      .catch(() => {});
  }, []);

  const handleToggleDefaultApp = useCallback(
    async (enable: boolean) => {
      setTogglingDefaultApp(true);
      try {
        if (enable) {
          const st = await AppService.setDefaultMarkdownApp();
          setDefaultAppStatus(st);
          if (st.isDefault) {
            notify(tr("已将 Iris 设为默认应用"));
          }
        } else {
          const st = await AppService.restoreDefaultMarkdownApp();
          setDefaultAppStatus(st);
          if (!st.isDefault) {
            notify(tr("已恢复原有的默认应用设置"));
          }
        }
      } catch (err) {
        refreshDefaultAppStatus();
        notify(tr("无法更改默认应用：{0}", err instanceof Error ? err.message : String(err)), "error");
      } finally {
        setTogglingDefaultApp(false);
      }
    },
    [notify, refreshDefaultAppStatus]
  );

  useEffect(() => {
    refreshDefaultAppStatus();
    const off = events.defaultAppChanged.on((ev: DefaultAppChangeEvent) => {
      if (ev?.status) setDefaultAppStatus(ev.status);
      if (ev?.error) {
        notify(tr("设置默认应用失败：{0}", ev.error), "error");
      } else if (ev?.message) {
        notify(ev.message);
      }
    });
    return () => off();
  }, [notify, refreshDefaultAppStatus]);

  const openExternalFilePath = useCallback(
    async (filePath: string) => {
      if (!filePath) return;
      let target: ExternalOpenTarget;
      try {
        target = await AppService.resolveExternalOpenTarget(
          filePath,
          repoPathRef.current,
          activeRootDirRef.current
        );
      } catch (err) {
        notify(tr("无法打开文件：{0}", err instanceof Error ? err.message : String(err)), "error");
        return;
      }
      if (target.kind === "preview") {
        setPreviewPath(target.path);
        return;
      }
      setPreviewPath(null);
      if (target.kind === "active" && target.relPath) {
        await switchFile(target.relPath);
        return;
      }
      if (target.kind === "main" && target.relPath) {
        if (await switchContext({ kind: "main" }, false)) {
          setOverviewOpen(false);
          setSplitState((prev) => selectFileInActivePane(prev, target.relPath!));
        }
        if (activeCtxKindRef.current === "task") {
          notify(tr("已切换至正式版并打开「{0}」", target.name));
        }
        return;
      }
      if (target.kind === "repo" && target.repoPath) {
        if (repoPathRef.current && !(await flushSave())) return;
        await handleOpenRepoPath(target.repoPath, {
          initialFile: target.isDir ? undefined : target.relPath,
        });
      }
    },
    [flushSave, handleOpenRepoPath, notify, switchContext, switchFile]
  );

  const openExternalFileRef = useRef<(filePath: string) => Promise<void>>(openExternalFilePath);
  openExternalFileRef.current = openExternalFilePath;

  useEffect(() => {
    const off = events.fileOpened.on((filePath) => {
      void openExternalFileRef.current(filePath);
    });
    return () => off();
  }, []);

  const handleStartUpdateDownload = useCallback(async () => {
    relaunchWhenReadyRef.current = true;
    try {
      await AppService.startUpdateDownload();
    } catch (err) {
      relaunchWhenReadyRef.current = false;
      notify(tr("无法开始下载更新：{0}", err instanceof Error ? err.message : String(err)), "error");
    }
  }, [notify]);

  const executeRelaunchToUpdate = useCallback(async () => {
    setRelaunchConfirmCount(null);
    setRelaunchingUpdate(true);
    try {
      if (!(await flushSave())) {
        setRelaunchingUpdate(false);
        return;
      }
      await AppService.relaunchToUpdate();
      if (!isMyGo()) {
        notify(tr("预览模式下已模拟重启和更新"));
        setRelaunchingUpdate(false);
      }
    } catch (err) {
      setRelaunchingUpdate(false);
      notify(tr("无法重启并安装更新：{0}", err instanceof Error ? err.message : String(err)), "error");
    }
  }, [flushSave, notify]);

  const handleRequestRelaunchUpdate = useCallback(async () => {
    let backendActive = 0;
    try {
      backendActive = await AppService.getActiveAgentCount();
    } catch {
      backendActive = 0;
    }
    const localActive = runningTaskIds.length + runningSessionKeys.length;
    const totalActive = Math.max(backendActive, localActive);
    if (totalActive > 0) {
      setRelaunchConfirmCount(totalActive);
      return;
    }
    await executeRelaunchToUpdate();
  }, [executeRelaunchToUpdate, runningSessionKeys.length, runningTaskIds.length]);
  requestRelaunchRef.current = handleRequestRelaunchUpdate;

  // --- Global inbox agent (drag & drop / paste → organized into a fresh draft) ---
  const handleIngestStarted = useCallback(
    (res: IngestResult, runner: string) => {
      ingestTaskIdsRef.current.add(res.task.id);
      setIngestJobs((prev) => [
        {
          taskId: res.task.id,
          title: res.task.title,
          runner,
          status: "running",
          itemCount: res.items.length + res.urls.length,
          startedAt: new Date().toISOString(),
        },
        ...prev.filter((j) => j.taskId !== res.task.id),
      ]);
      if (repo) void refreshTasks(repo.path);
      const skipped = res.skipped.length > 0 ? tr("（已跳过 {0} 个无法读取的项目）", res.skipped.length) : "";
      notify(tr("{0} 正在整理资料。结果将保存至草稿「{1}」{2}", runner, res.task.title, skipped));
    },
    [notify, refreshTasks, repo]
  );

  const handleOpenIngestJob = useCallback(
    async (taskId: string) => {
      if (!repo) return;
      let list = tasks;
      if (!list.some((t) => t.id === taskId)) {
        list = await refreshTasks(repo.path);
      }
      if (!list.some((t) => t.id === taskId)) {
        notify(tr("未找到导入草稿，可能已合并或清理"), "warning");
        return;
      }
      await switchContext({ kind: "task", taskId }, false);
      revealRightTab("ai");
    },
    [notify, refreshTasks, repo, revealRightTab, switchContext, tasks]
  );

  // --- Dropped files: view them, unless they land on the inbox (its sheet or the 导入资料 button) ---
  const viewDroppedPaths = useCallback(
    async (paths: string[]) => {
      if (settingsOpen || !repo || paths.length === 0) return;
      const first = paths[0]!;
      const target = resolveDroppedFile(first, activeRootDir, repo.path);
      // Dot-folders like .github show in the file tree, so only what the tree never lists opens in the preview dialog.
      const hidden = (rel: string) =>
        rel.split("/").some((seg) => seg === ".git" || seg === ".iris-inbox" || seg === "node_modules");
      if (paths.length > 1) {
        notify(tr("已打开「{0}」。如需批量导入，请将文件拖至右侧导入区或侧边栏的「导入资料」。", splitPath(first).name));
      }
      if (target.kind === "external" || hidden(target.rel)) {
        setPreviewPath(first);
        return;
      }
      const root = target.kind === "active" ? activeRootDir : repo.path;
      try {
        const st = await AppService.statFile(root, target.rel);
        if (st.isDir) {
          notify(tr("「{0}」是项目文件夹，可在侧边栏中展开。", target.rel));
          return;
        }
      } catch (err) {
        notify(tr("无法打开：{0}", err instanceof Error ? err.message : String(err)), "error");
        return;
      }
      if (target.kind === "active") {
        await switchFile(target.rel);
        return;
      }
      // In the main version (from a draft or the drafts overview): switch there and open it.
      if (await switchContext({ kind: "main" }, false)) {
        setSplitState((prev) => selectFileInActivePane(prev, target.rel));
      }
      if (target.kind === "main" && activeCtx.kind === "task") {
        notify(tr("已切换至正式版并打开「{0}」", splitPath(first).name));
      }
    },
    [activeCtx.kind, activeRootDir, notify, repo, settingsOpen, switchContext, switchFile]
  );

  const dropRouterRef = useRef<(paths: string[], x: number, y: number) => void>(() => {});
  dropRouterRef.current = (paths, x, y) => {
    const picked = lastDropZoneRef.current;
    lastDropZoneRef.current = null;
    if (settingsOpen || !repo || paths.length === 0) return;
    const inbox = inboxRef.current;
    const action = decideDropAction({
      sheetOpen: Boolean(inbox?.isOpen()),
      zone: picked?.zone ?? null,
      zoneAgeMs: picked ? Date.now() - picked.at : Infinity,
      onInboxTarget: isInInboxDropZone(document.elementFromPoint(x, y)),
    });
    if (plugins.ai && action === "import" && inbox) {
      inbox.add({ paths });
      return;
    }
    void viewDroppedPaths(paths);
  };

  const handleOverlayDragOver = useCallback((zone: DropZone, e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDropHoverZone((prev) => (prev === zone ? prev : zone));
  }, []);

  const handleOverlayDrop = useCallback(
    (zone: DropZone, e: React.DragEvent) => {
      e.preventDefault();
      lastDropZoneRef.current = { zone, at: Date.now() };
      if (isMyGo()) return; // the native router takes it from here, with real paths
      // Browser preview: no paths, only in-memory files.
      const files = Array.from(e.dataTransfer.files ?? []);
      lastDropZoneRef.current = null;
      if (files.length === 0) return;
      if (zone === "import") inboxRef.current?.add({ files });
      else notify(tr("浏览器预览模式无法访问本地文件路径。请使用 Iris 桌面版打开文件。"), "warning");
    },
    [notify]
  );

  // MyGo delivers the real paths of files dropped from Finder (folders included) with the drop point.
  useEffect(() => {
    if (!isMyGo()) return;
    const off = onFileDrop(({ paths, x, y }) => dropRouterRef.current(paths ?? [], x, y));
    return () => {
      off?.();
    };
  }, []);

  // Track external file drags for the drop hint; never take the drop here (the native router does).
  useEffect(() => {
    let hideTimer: number | null = null;
    let internal = false;
    const isFileDrag = (e: DragEvent) => !internal && Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onStart = () => {
      internal = true;
    };
    const onEnd = () => {
      internal = false;
      setFileDragging(false);
    };
    const onOver = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      setFileDragging(true);
      setDragItemCount(e.dataTransfer?.items?.length ?? 0);
      if (hideTimer) window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => {
        setFileDragging(false);
        setInboxDropHover(false);
        setDropHoverZone(null);
      }, 220);
    };
    const onDrop = () => {
      if (hideTimer) window.clearTimeout(hideTimer);
      setFileDragging(false);
      setInboxDropHover(false);
      setDropHoverZone(null);
    };
    // Outside MyGo (browser preview) nothing stops the browser from navigating to a dropped file.
    const keepPage = (e: DragEvent) => {
      if (isFileDrag(e) && !e.defaultPrevented) e.preventDefault();
    };
    document.addEventListener("dragstart", onStart, true);
    document.addEventListener("dragend", onEnd, true);
    window.addEventListener("dragenter", onOver, true);
    window.addEventListener("dragover", onOver, true);
    window.addEventListener("drop", onDrop, true);
    window.addEventListener("dragover", keepPage);
    window.addEventListener("drop", keepPage);
    return () => {
      if (hideTimer) window.clearTimeout(hideTimer);
      document.removeEventListener("dragstart", onStart, true);
      document.removeEventListener("dragend", onEnd, true);
      window.removeEventListener("dragenter", onOver, true);
      window.removeEventListener("dragover", onOver, true);
      window.removeEventListener("drop", onDrop, true);
      window.removeEventListener("dragover", keepPage);
      window.removeEventListener("drop", keepPage);
    };
  }, []);

  const inboxButtonDropHandlers = {
    onDragOver: (e: React.DragEvent<HTMLButtonElement>) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!inboxDropHover) setInboxDropHover(true);
    },
    onDragLeave: () => setInboxDropHover(false),
    onDrop: (e: React.DragEvent<HTMLButtonElement>) => {
      e.preventDefault();
      setInboxDropHover(false);
      // Files arrive through the native router (it sees the drop point is on this button).
      const incoming = payloadFromDrop(e.dataTransfer, !isMyGo());
      if (Object.values(incoming).some((v) => Array.isArray(v) && v.length > 0)) inboxRef.current?.add(incoming);
    },
  };

  // Inbox jobs belong to the open knowledge base.
  useEffect(() => {
    setIngestJobs([]);
  }, [repo?.path]);

  const inboxCtxRef = useRef({ repo, activeCtx, tasks, refreshTasks, refreshTree, notify });
  inboxCtxRef.current = { repo, activeCtx, tasks, refreshTasks, refreshTree, notify };
  useEffect(() => {
    const off = events.agentLog.on((ev) => {
      if (ev.mode !== "edit" || ev.status === "running" || !ingestTaskIdsRef.current.has(ev.taskId)) return;
      const status = ev.status as InboxJob["status"];
      let title = "";
      setIngestJobs((prev) =>
        prev.map((j) => {
          if (j.taskId !== ev.taskId) return j;
          title = j.title;
          return { ...j, status };
        })
      );
      const ctx = inboxCtxRef.current;
      if (!ctx.repo) return;
      void ctx.refreshTasks(ctx.repo.path).then((latest) => {
        const t = latest.find((item) => item.id === ev.taskId);
        if (t && ctx.activeCtx.kind === "task" && ctx.activeCtx.taskId === ev.taskId && status !== "done") {
          void ctx.refreshTree(t.worktreePath);
        }
        const name = title || t?.title || tr("资料导入");
        if (status === "done") {
          ctx.notify(tr("「{0}」已整理完成。可在「草稿总览」或「导入资料」中查看结果。", name), "success");
        } else if (status === "error") {
          ctx.notify(tr("「{0}」整理失败。原始文件已保存至草稿的 inbox/ 文件夹。", name), "error");
        }
      });
    });
    return off;
  }, []);

  const handleSubmitted = useCallback(
    async (_res: SubmitResult) => {
      if (!repo) return;
      await refreshTasks(repo.path);
      void refreshWorktreeStatuses(repo.path, false);
    },
    [refreshTasks, refreshWorktreeStatuses, repo]
  );

  // Merge confirmed by the backend: pull the merged result into the main view.
  const handleMergeFinished = useCallback(
    async (_taskId: string) => {
      if (!repo) return;
      notify(tr("已合并到正式版"), "success");
      await refreshTasks(repo.path);
      void refreshWorktreeStatuses(repo.path, false);
      void runBackgroundSync(repo.path, true);
    },
    [notify, refreshTasks, refreshWorktreeStatuses, repo, runBackgroundSync]
  );

  const handleCleanupConfirm = async () => {
    if (!repo || !cleanupTarget || !(await flushSave())) return;
    try {
      await AppService.discardTask(repo.path, cleanupTarget.id);
      setCleanupTarget(null);
      setActiveCtx({ kind: "main" });
      const info = await AppService.syncRepo(repo.path);
      setRepo(info);
      await refreshTasks(repo.path);
      void refreshWorktreeStatuses(repo.path, false);
      await refreshTree(info.path);
      await reloadOpenPanes();
      notify(tr("草稿已清理，正式版已同步"));
    } catch (err) {
      notify(tr("清理草稿失败：{0}", err instanceof Error ? err.message : String(err)), "error");
    }
  };

  const commitSidebarWidth = useCallback((next: number | null) => {
    const shell = appShellRef.current;
    if (next === null) {
      shell?.style.removeProperty("--sidebar-width");
      setSidebarWidth(null);
      saveSidebarWidth(null);
      return;
    }
    const clamped = clampSidebarWidth(next);
    shell?.style.setProperty("--sidebar-width", `${clamped}px`);
    setSidebarWidth(clamped);
    saveSidebarWidth(clamped);
  }, []);

  const handleSidebarResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !sidebarOpen) return;
      e.preventDefault();
      const measured =
        sidebarRef.current?.getBoundingClientRect().width ??
        sidebarWidth ??
        getDefaultSidebarWidth();
      const startWidth = clampSidebarWidth(measured);
      sidebarDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startWidth,
        latestWidth: startWidth,
        moved: false,
      };
      setResizingSidebar(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without an active pointer ID
      }
    },
    [sidebarOpen, sidebarWidth]
  );

  const handleSidebarResizeMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = sidebarDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    if (!drag.moved && Math.abs(dx) < 2) return;
    drag.moved = true;
    const nextWidth = clampSidebarWidth(drag.startWidth + dx);
    if (nextWidth !== drag.latestWidth) {
      drag.latestWidth = nextWidth;
      appShellRef.current?.style.setProperty("--sidebar-width", `${nextWidth}px`);
      e.currentTarget.setAttribute("aria-valuenow", String(nextWidth));
    }
  }, []);

  const finishSidebarResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const drag = sidebarDragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      sidebarDragRef.current = null;
      setResizingSidebar(false);
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // Already released
        }
      }
      if (cancelled) {
        if (sidebarWidth === null) {
          appShellRef.current?.style.removeProperty("--sidebar-width");
        } else {
          appShellRef.current?.style.setProperty("--sidebar-width", `${sidebarWidth}px`);
        }
        return;
      }
      if (drag.moved) {
        commitSidebarWidth(drag.latestWidth);
      }
    },
    [commitSidebarWidth, sidebarWidth]
  );

  const handleSidebarResizeDoubleClick = useCallback(() => {
    commitSidebarWidth(null);
  }, [commitSidebarWidth]);

  const handleSidebarResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? 48 : 16;
      const measured =
        sidebarRef.current?.getBoundingClientRect().width ??
        sidebarWidth ??
        getDefaultSidebarWidth();
      const current = clampSidebarWidth(measured);

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        commitSidebarWidth(current - step);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        commitSidebarWidth(current + step);
      } else if (e.key === "Home") {
        e.preventDefault();
        commitSidebarWidth(SIDEBAR_MIN_WIDTH);
      } else if (e.key === "End") {
        e.preventDefault();
        commitSidebarWidth(getSidebarMaxWidth());
      } else if (e.key === "Enter" || e.key === "0") {
        e.preventDefault();
        commitSidebarWidth(null);
      }
    },
    [commitSidebarWidth, sidebarWidth]
  );

  // Keep splitter ARIA bounds synced when the window is resized without re-rendering App
  useEffect(() => {
    const syncResizerAria = () => {
      const el = sidebarResizerRef.current;
      if (!el || sidebarDragRef.current) return;
      const max = getSidebarMaxWidth(window.innerWidth);
      const current = clampSidebarWidth(
        sidebarWidth ?? getDefaultSidebarWidth(window.innerWidth),
        window.innerWidth
      );
      el.setAttribute("aria-valuemax", String(max));
      el.setAttribute("aria-valuenow", String(current));
    };
    window.addEventListener("resize", syncResizerAria);
    return () => window.removeEventListener("resize", syncResizerAria);
  }, [sidebarWidth]);

  const appShellStyle = useMemo(
    () =>
      sidebarWidth !== null
        ? ({ "--sidebar-width": `${sidebarWidth}px` } as React.CSSProperties)
        : undefined,
    [sidebarWidth]
  );

  const commitRightPanelWidth = useCallback((next: number | null) => {
    const bodyEl = documentBodyRef.current;
    if (next === null) {
      bodyEl?.style.removeProperty("--right-panel-width");
      setRightPanelWidth(null);
      saveRightPanelWidth(null);
      return;
    }
    const clamped = clampRightPanelWidth(next, bodyEl?.getBoundingClientRect().width, splitStateRef.current.split);
    bodyEl?.style.setProperty("--right-panel-width", `${clamped}px`);
    setRightPanelWidth(clamped);
    saveRightPanelWidth(clamped);
  }, []);

  const handleRightPanelResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !rightPanelOpen) return;
      e.preventDefault();
      const bodyWidth = documentBodyRef.current?.getBoundingClientRect().width;
      const measured =
        rightPanelRef.current?.getBoundingClientRect().width ??
        rightPanelWidth ??
        getDefaultRightPanelWidth();
      const startWidth = clampRightPanelWidth(measured, bodyWidth, splitStateRef.current.split);
      rightPanelDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startWidth,
        latestWidth: startWidth,
        moved: false,
      };
      setResizingRightPanel(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without an active pointer ID
      }
    },
    [rightPanelOpen, rightPanelWidth]
  );

  const handleRightPanelResizeMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = rightPanelDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = drag.startX - e.clientX;
    if (!drag.moved && Math.abs(dx) < 2) return;
    drag.moved = true;
    const bodyWidth = documentBodyRef.current?.getBoundingClientRect().width;
    const nextWidth = clampRightPanelWidth(drag.startWidth + dx, bodyWidth, splitStateRef.current.split);
    if (nextWidth !== drag.latestWidth) {
      drag.latestWidth = nextWidth;
      documentBodyRef.current?.style.setProperty("--right-panel-width", `${nextWidth}px`);
      e.currentTarget.setAttribute("aria-valuenow", String(nextWidth));
    }
  }, []);

  const finishRightPanelResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const drag = rightPanelDragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      rightPanelDragRef.current = null;
      setResizingRightPanel(false);
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // Already released
        }
      }
      // Ending where the drag began (or pulling against a limit) changes nothing. The
      // start may be clamped, so put back the preference instead of saving it.
      if (cancelled || !drag.moved || drag.latestWidth === drag.startWidth) {
        if (rightPanelWidth === null) {
          documentBodyRef.current?.style.removeProperty("--right-panel-width");
        } else {
          documentBodyRef.current?.style.setProperty("--right-panel-width", `${rightPanelWidth}px`);
        }
        return;
      }
      commitRightPanelWidth(drag.latestWidth);
    },
    [commitRightPanelWidth, rightPanelWidth]
  );

  const handleRightPanelResizeDoubleClick = useCallback(() => {
    commitRightPanelWidth(null);
  }, [commitRightPanelWidth]);

  const handleRightPanelResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? 48 : 16;
      const bodyWidth = documentBodyRef.current?.getBoundingClientRect().width;
      const measured =
        rightPanelRef.current?.getBoundingClientRect().width ??
        rightPanelWidth ??
        getDefaultRightPanelWidth();
      const current = clampRightPanelWidth(measured, bodyWidth, splitStateRef.current.split);

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        // Already as wide as this window allows: keep the saved preference.
        if (current < getRightPanelMaxWidth(bodyWidth, splitStateRef.current.split)) commitRightPanelWidth(current + step);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        commitRightPanelWidth(current - step);
      } else if (e.key === "Home") {
        e.preventDefault();
        commitRightPanelWidth(RIGHT_PANEL_MIN_WIDTH);
      } else if (e.key === "End") {
        e.preventDefault();
        commitRightPanelWidth(getRightPanelMaxWidth(bodyWidth, splitStateRef.current.split));
      } else if (e.key === "Enter" || e.key === "0") {
        e.preventDefault();
        commitRightPanelWidth(null);
      }
    },
    [commitRightPanelWidth, rightPanelWidth]
  );

  // Keep right splitter ARIA bounds synced when the window is resized without re-rendering App
  useEffect(() => {
    const syncRightResizerAria = () => {
      const el = rightPanelResizerRef.current;
      if (!el || rightPanelDragRef.current) return;
      const bodyWidth = documentBodyRef.current?.getBoundingClientRect().width;
      const max = getRightPanelMaxWidth(bodyWidth, splitState.split);
      const current = clampRightPanelWidth(
        rightPanelWidth ?? getDefaultRightPanelWidth(),
        bodyWidth,
        splitState.split
      );
      el.setAttribute("aria-valuemax", String(max));
      el.setAttribute("aria-valuenow", String(current));
    };
    syncRightResizerAria();
    window.addEventListener("resize", syncRightResizerAria);
    return () => window.removeEventListener("resize", syncRightResizerAria);
  }, [rightPanelOpen, rightPanelWidth, splitState.split]);

  // --- Split Pane Divider Resizer ---
  const commitSplitRatio = useCallback((next: number | null) => {
    const stageWidth = splitStageRef.current?.getBoundingClientRect().width;
    if (next === null) {
      splitPanesRef.current?.style.setProperty("--split-left-pct", `${SPLIT_RATIO_DEFAULT * 100}%`);
      setSplitRatio(SPLIT_RATIO_DEFAULT);
      saveSplitRatio(null);
      return;
    }
    const clamped = clampSplitRatio(next, stageWidth);
    splitPanesRef.current?.style.setProperty("--split-left-pct", `${(clamped * 100).toFixed(3)}%`);
    setSplitRatio(clamped);
    saveSplitRatio(clamped);
  }, []);

  const handleSplitResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !splitStateRef.current.split) return;
      e.preventDefault();
      const stageWidth = splitStageRef.current?.getBoundingClientRect().width;
      const startRatio = clampSplitRatio(splitRatioRef.current, stageWidth);
      splitDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startRatio,
        latestRatio: startRatio,
        moved: false,
      };
      setResizingSplit(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without an active pointer ID
      }
    },
    []
  );

  const handleSplitResizeMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = splitDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    if (!drag.moved && Math.abs(dx) < 2) return;
    drag.moved = true;
    const stageWidth = splitStageRef.current?.getBoundingClientRect().width ?? 0;
    if (stageWidth <= 0) return;
    const nextRatio = clampSplitRatio(drag.startRatio + dx / stageWidth, stageWidth);
    if (nextRatio !== drag.latestRatio) {
      drag.latestRatio = nextRatio;
      splitPanesRef.current?.style.setProperty("--split-left-pct", `${(nextRatio * 100).toFixed(3)}%`);
      e.currentTarget.setAttribute("aria-valuenow", String(Math.round(nextRatio * 100)));
    }
  }, []);

  const finishSplitResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const drag = splitDragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      splitDragRef.current = null;
      setResizingSplit(false);
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // Already released
        }
      }
      if (cancelled) {
        splitPanesRef.current?.style.setProperty("--split-left-pct", `${(splitRatioRef.current * 100).toFixed(3)}%`);
        return;
      }
      if (drag.moved) {
        commitSplitRatio(drag.latestRatio);
      }
    },
    [commitSplitRatio]
  );

  const handleSplitResizeDoubleClick = useCallback(() => {
    commitSplitRatio(null);
  }, [commitSplitRatio]);

  const handleSplitResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? 0.08 : 0.03;
      const stageWidth = splitStageRef.current?.getBoundingClientRect().width;
      const current = clampSplitRatio(splitRatioRef.current, stageWidth);
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        commitSplitRatio(current - step);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        commitSplitRatio(current + step);
      } else if (e.key === "Home") {
        e.preventDefault();
        commitSplitRatio(0.25);
      } else if (e.key === "End") {
        e.preventDefault();
        commitSplitRatio(0.75);
      } else if (e.key === "Enter" || e.key === "0") {
        e.preventDefault();
        commitSplitRatio(null);
      }
    },
    [commitSplitRatio]
  );

  // --- Internal Pointer Drag Controller (FileTree file -> Left/Right, Pane Header -> Swap) ---
  const internalDragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      internalDragCleanupRef.current?.();
      document.documentElement.classList.remove("is-file-dragging");
    };
  }, []);
  // A drag that began in one root must not drop its path into another.
  useEffect(() => {
    internalDragCleanupRef.current?.();
  }, [activeRootDir]);

  // Where a dragged file opens in a split. A Notion page, Drive file or the draft
  // overview may cover the documents; it stays until the file is really dropped.
  const getDropArea = useCallback(() => {
    const stage = splitStageRef.current?.getBoundingClientRect();
    if (stage && stage.width > 0) return stage;
    const main = mainRef.current?.getBoundingClientRect();
    const top = mainRef.current?.querySelector(".topbar")?.getBoundingClientRect().bottom;
    return main && top !== undefined ? { left: main.left, right: main.right, top, bottom: main.bottom, width: main.width } : null;
  }, []);

  const startInternalDrag = useCallback(
    (payload: InternalDragPayload, e: React.PointerEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      internalDragCleanupRef.current?.();

      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      let active = false;
      let latestHover: PaneSide | null = null;
      // Bookmark folder under the pointer: "" is unfiled, null is no folder.
      let latestFolder: string | null = null;
      let pointer = { x: startX, y: startY };
      let scrollTimer: number | undefined;

      const suppressClick = (ev: MouseEvent) => {
        ev.preventDefault();
        ev.stopPropagation();
      };

      const cleanup = (cancelled: boolean) => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("blur", onBlur);
        window.clearInterval(scrollTimer);
        internalDragCleanupRef.current = null;
        document.documentElement.classList.remove("is-file-dragging");

        if (active) {
          setInternalDrag(null);
          window.addEventListener("click", suppressClick, { capture: true, once: true });
          window.setTimeout(() => {
            window.removeEventListener("click", suppressClick, true);
          }, 200);
          const isExternalDrag = payload.kind === "notion-page" || payload.kind === "gdrive-file";
          if (!cancelled && (payload.kind === "tree-file" || isExternalDrag) && latestFolder !== null) {
            if (payload.kind === "notion-page") {
              const pageId = parseNotionBookmark(payload.path);
              const sidebarState = notionSidebarRef.current;
              const title = pageId ? sidebarState?.nodes[pageId]?.title : "";
              if (pageId && title) reading.rememberNotionTitle(pageId, title, sidebarState?.scopeKey || undefined);
            } else if (payload.kind === "gdrive-file") {
              const fileId = parseGDriveBookmark(payload.path);
              const sidebarState = gdriveSidebarRef.current;
              const title = fileId ? sidebarState?.nodes[fileId]?.title : "";
              if (fileId && title) reading.rememberGDriveTitle(fileId, title, sidebarState?.scopeKey || undefined);
            }
            fileBookmark(payload.path, latestFolder || null);
          } else if (!cancelled && latestHover && !isExternalDrag) {
            if (payload.kind === "tree-file" && !mayOpenFile(payload.path)) {
              // Bookmarks can outlive their file.
              notify(tr("文件已移动或删除：{0}", payload.path), "error");
            } else if (payload.kind === "tree-file") {
              void handleOpenInSide(payload.path, latestHover);
            } else if (payload.kind === "pane-header" && latestHover !== payload.fromSide) {
              void handleSwapPanes();
            }
          }
        }
      };

      const updateHover = () => {
        const { x, y } = pointer;
        const isExternalDrag = payload.kind === "notion-page" || payload.kind === "gdrive-file";
        const filable = payload.kind === "tree-file" || isExternalDrag;
        const zone = filable
          ? document.elementFromPoint(x, y)?.closest(`[${BOOKMARK_DROP_ATTR}]`)
          : null;
        const folder = zone?.getAttribute(BOOKMARK_DROP_ATTR) ?? null;
        latestFolder = filable && folder !== null && reading.canFile(activeRootDirRef.current, payload.path, folder || null)
          ? folder
          : null;
        const rect = getDropArea();
        // External source items only go into bookmark folders, never into a split pane.
        latestHover = isExternalDrag ? null : resolveDropSide(x, y, rect, splitStateRef.current.split, splitRatioRef.current);
        setInternalDrag({ payload, x, y, hoverSide: latestHover, bookmarkFolder: latestFolder });
      };

      // Holding a file near the sidebar's top or bottom edge scrolls it, so folders far from the file stay reachable.
      const scrollSidebar = () => {
        const list = sidebarRef.current?.querySelector(".sidebar-scroll");
        if (!list) return;
        const rect = list.getBoundingClientRect();
        if (pointer.x < rect.left || pointer.x > rect.right) return;
        const step = pointer.y < rect.top + 28 ? -8 : pointer.y > rect.bottom - 28 ? 8 : 0;
        const before = list.scrollTop;
        if (step) list.scrollTop += step;
        if (list.scrollTop !== before) updateHover();
      };

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (!active) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
          active = true;
          document.documentElement.classList.add("is-file-dragging");
          if (payload.kind !== "pane-header") scrollTimer = window.setInterval(scrollSidebar, 16);
        }
        ev.preventDefault();
        pointer = { x: ev.clientX, y: ev.clientY };
        updateHover();
      };

      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup(false);
      };

      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup(true);
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          cleanup(true);
        }
      };

      const onBlur = () => cleanup(true);

      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("blur", onBlur);
      internalDragCleanupRef.current = () => cleanup(true);
    },
    [fileBookmark, handleOpenInSide, handleSwapPanes]
  );

  const handleTreeFilePointerDown = useCallback(
    (path: string, name: string, e: React.PointerEvent<HTMLButtonElement>) => {
      startInternalDrag({ kind: "tree-file", path, name }, e);
    },
    [startInternalDrag]
  );

  const handlePaneHeaderPointerDown = useCallback(
    (side: PaneSide, e: React.PointerEvent<HTMLDivElement>) => {
      const path = fileOfPane(splitStateRef.current, side);
      const name = path ? path.split("/").pop() ?? path : side === "left" ? tr("左栏") : tr("右栏");
      startInternalDrag({ kind: "pane-header", fromSide: side, path, name }, e);
    },
    [startInternalDrag]
  );

  const handleOpenInSideClick = useCallback(
    (path: string, side: PaneSide) => {
      void handleOpenInSide(path, side);
    },
    [handleOpenInSide]
  );

  const splitTreeFiles = useMemo(
    () =>
      splitState.split
        ? { left: splitState.leftFile, right: splitState.rightFile, active: splitState.activePane }
        : null,
    [splitState.activePane, splitState.leftFile, splitState.rightFile, splitState.split]
  );

  const documentBodyStyle = useMemo(
    () =>
      rightPanelWidth !== null
        ? ({ "--right-panel-width": `${rightPanelWidth}px` } as React.CSSProperties)
        : undefined,
    [rightPanelWidth]
  );

  const previousLocale = useRef(locale);
  useEffect(() => {
    if (previousLocale.current === locale) return;
    previousLocale.current = locale;
    refreshDefaultAppStatus();
    if (repo?.isGitRepo) void refreshWorktreeStatuses(repo.path, false);
  }, [locale, repo, refreshDefaultAppStatus, refreshWorktreeStatuses]);

  const searchScopeLabel = activeTask
    ? activeTask.owner === "user"
      ? tr("草稿「{0}」", activeTask.title)
      : tr("并行 Agent「{0}」", activeTask.title)
    : isGitRepo
    ? tr("知识库正式版")
    : tr("当前文件夹");

  const searchModal = (
    <SearchModal
      open={searchOpen}
      onClose={() => setSearchOpen(false)}
      rootDir={repo ? activeRootDir : ""}
      scopeLabel={
        !repo
          ? notionSearchable && gdriveSearchable
            ? tr("已挂载的 Notion 与 Google Drive")
            : gdriveSearchable
              ? tr("已挂载的 Google Drive 文件")
              : tr("已挂载的 Notion 页面")
          : notionSearchable || gdriveSearchable
            ? tr("{0} 与外部数据源", searchScopeLabel)
            : searchScopeLabel
      }
      includesNotion={notionSearchable}
      includesGDrive={gdriveSearchable}
      onSelectFile={(p, line) => void switchFile(p, line && line > 0 ? { line } : undefined)}
      onSelectNotionPage={handleSearchNotionPage}
      onSelectGDriveFile={handleSearchGDriveFile}
    />
  );

  useEffect(() => {
    setAgentSessions([]);
    if (repo && providers.length) void refreshSessions(repo.path);
  }, [providers, repo?.path, refreshSessions]);

  // --- Bootstrapping (prevent welcome screen flash while restoring last session repo) ---
  if (bootstrapping && !repo) {
    return (
      <div className="welcome-screen" aria-busy="true">
        <div className="welcome-drag-strip" aria-hidden="true" />
        <div className="top-loading-bar" role="progressbar" aria-label={tr("正在恢复上次会话")} />
      </div>
    );
  }

  const relaunchConfirmDialog = (
    <NativeDialog
      open={relaunchConfirmCount !== null}
      onClose={() => !relaunchingUpdate && setRelaunchConfirmCount(null)}
      lightDismiss={!relaunchingUpdate}
      title={
        <>
          <RotateCw size={16} style={{ color: "var(--accent)" }} />
          {tr("正在运行 {0} 个 AI 任务", relaunchConfirmCount ?? 0)}
        </>
      }
      footer={
        <>
          <button
            type="button"
            className="btn btn-danger"
            disabled={relaunchingUpdate}
            onClick={() => void executeRelaunchToUpdate()}
          >
            {relaunchingUpdate ? tr("正在重启…") : tr("保存并重启")}
          </button>
          <button
            type="button"
            className="btn"
            disabled={relaunchingUpdate}
            onClick={() => setRelaunchConfirmCount(null)}
            data-autofocus=""
            autoFocus
          >
            {tr("稍后重启")}
          </button>
        </>
      }
    >
      <p style={{ margin: 0, lineHeight: 1.65 }}>
        <strong>{tr("立即重启将中断正在执行的 AI 编辑或合并任务。")}</strong>{tr("可在任务完成后重启，或在下次退出 Iris 时自动安装更新。")}
      </p>
    </NativeDialog>
  );

  const changePlugins = async (next: Plugins) => {
    setPluginBusy(true);
    try {
      await AppService.configurePlugins(next.notion, next.gdrive, activeProviders(next));
      setPlugins(next);
      if (!next.notion) {
        setNotionView(null);
        setNotionSidebar(null);
        setNotionStatus(null);
      }
      if (!next.gdrive) {
        setGDriveView(null);
        setGDriveSidebar(null);
        setGDriveStatus(null);
        setGDriveMountPicker({ open: false, query: "" });
        setGDriveImportTarget(null);
      }
      if (!next.ai && rightPanelTab === "ai") setRightPanelTab("outline");
      localStorage.setItem(pluginKey, JSON.stringify(next));
    } catch {
      notify(tr("无法保存插件设置"), "error");
    } finally {
      setPluginBusy(false);
    }
  };
  const preferences = (
    <>
      <SettingsPage
        open={settingsOpen}
        settings={settings}
        onChange={handleSettingsChange}
        section={section}
        onNavigate={(next) => {
          setSection(next);
          setSettingsFocusSource(null);
        }}
        onClose={() => setSettingsOpen(false)}
        focusSource={settingsFocusSource}
        plugins={plugins}
        onPlugins={changePlugins}
        busy={pluginBusy}
        running={Boolean(runningTaskIds.length || runningSessionKeys.length || ingestJobs.some(j => j.status === "running"))}
        env={tools}
        defaultAppStatus={defaultAppStatus}
        togglingDefaultApp={togglingDefaultApp}
        onRefreshDefaultApp={refreshDefaultAppStatus}
        onToggleDefaultApp={handleToggleDefaultApp}
        gdriveChildren={
          <GDriveSettings
            open={sourcesOpen}
            status={gdriveStatus}
            onStatusChange={setGDriveStatus}
            sidebar={gdriveSidebar}
            onSyncNow={handleSyncGDrive}
            onPickFiles={() => void handlePickGDriveFiles()}
            onOpenPicker={() => handleOpenGDriveMountPicker()}
            onNotify={notify}
          />
        }
      >
        <NotionSettings
          open={sourcesOpen}
          status={notionStatus}
          onStatusChange={setNotionStatus}
          sidebar={notionSidebar}
          onSyncNow={handleSyncNotion}
          onOpenPicker={() => handleOpenMountPicker()}
          onNotify={notify}
        />
      </SettingsPage>
      <NotionMountPicker
        open={mountPicker.open}
        onClose={() => setMountPicker((cur) => ({ ...cur, open: false }))}
        initialQuery={mountPicker.query}
        mounts={notionSidebar?.mounts ?? []}
        onSave={handleSaveMounts}
        onNotify={notify}
      />
      <GDriveMountPicker
        open={gdriveMountPicker.open}
        pickerOnly={Boolean(gdriveSidebar?.pickerOnly)}
        onClose={() => setGDriveMountPicker((cur) => ({ ...cur, open: false }))}
        initialQuery={gdriveMountPicker.query}
        mounts={gdriveSidebar?.mounts ?? []}
        onSave={handleSaveGDriveMounts}
        onPickViaGoogle={handlePickGDriveFiles}
        onNotify={notify}
      />
      <Toaster notices={notices} onDismiss={dismissNotice} />
    </>
  );

  // --- Welcome Screen ---
  if (!repo) {
    const readyAgents = providers.filter(id => tools?.[id].available).map(id => providerNames[id]);
    const externalSearchable = notionSearchable || gdriveSearchable;
    const externalWelcomeOpen = Boolean(notionView || gdriveView);

    return (
      <>
      <div className="welcome-screen">
        <div className="welcome-drag-strip" aria-hidden="true" />
        <div className="welcome-top-actions">
          {externalSearchable && !externalWelcomeOpen ? (
            <button type="button" className="search-trigger welcome-search-trigger" onClick={() => setSearchOpen(true)}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <Search size={13} aria-hidden="true" />
                {notionSearchable && gdriveSearchable
                  ? tr("搜索外部数据源…")
                  : gdriveSearchable
                    ? tr("搜索 Google Drive 文件…")
                    : tr("搜索 Notion 页面…")}
              </span>
              <span className="kbd-hint">⌘K</span>
            </button>
          ) : null}
          <UpdateButton
            state={updateState}
            relaunching={relaunchingUpdate}
            onDownload={() => void handleStartUpdateDownload()}
            onRelaunch={() => void handleRequestRelaunchUpdate()}
          />
          <SettingsButton onOpen={() => openSettings("appearance")} />
        </div>
        {openingTarget ? <div className="top-loading-bar" role="progressbar" aria-label={tr("正在打开知识库")} /> : null}
        {notionView ? (
          <div className="welcome-notion-reader">
            <NotionPageView
              ref={notionViewRef}
              key={`${notionScopeKey}:${notionView}`}
              pageId={notionView}
              sidebar={notionSidebar}
              jump={notionJump}
              onOpenPage={handleOpenNotionPage}
              onOpenExternalURL={handleOpenExternalURL}
              onNotify={notify}
              onClose={() => setNotionView(null)}
              importAction={{ onImport: () => {}, blockedReason: tr("请先打开一个本地知识库") }}
            />
          </div>
        ) : gdriveView ? (
          <div className="welcome-notion-reader">
            <GDriveFileView
              ref={gdriveViewRef}
              key={`${gdriveScopeKey}:${gdriveView}`}
              fileId={gdriveView}
              sidebar={gdriveSidebar}
              jump={gdriveJump}
              onOpenFile={handleOpenGDriveFile}
              onOpenExternalURL={handleOpenExternalURL}
              onNotify={notify}
              onClose={() => setGDriveView(null)}
              importAction={{ onImport: () => {}, blockedReason: tr("请先打开一个本地知识库") }}
            />
          </div>
        ) : null}
        <div className="welcome-panel" hidden={externalWelcomeOpen}>
          <div>
            <div className="welcome-brand">
              <IrisLogo size={42} className="welcome-logo" />
              <h1 className="welcome-title">Iris</h1>
            </div>
            <p className="welcome-sub">
              {plugins.ai ? tr("打开本地文件夹，直接编辑主分支，或在独立草稿中与 AI 协作，审核后再合并。") : tr("打开本地文件夹，直接编辑文档，或在独立草稿中修改并审核。")}
            </p>
          </div>

          <div className="welcome-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={handlePickRepo}
              disabled={Boolean(openingTarget)}
            >
              {openingTarget === "__pick__" ? (
                <>
                  <RefreshCw size={15} className="icon-spin" />
                  {tr("正在打开文件夹…")}
                </>
              ) : (
                <>
                  <FolderOpen size={15} />
                  {tr("打开本地文件夹")}
                </>
              )}
            </button>
            <button
              type="button"
              className="btn"
              onClick={handleOpenDemo}
              disabled={Boolean(openingTarget)}
            >
              {openingTarget === "__demo__" ? (
                <>
                  <RefreshCw size={15} className="icon-spin" />
                  {tr("正在打开示例知识库…")}
                </>
              ) : (
                <>
                  <Compass size={15} aria-hidden="true" />
                  {tr("打开示例知识库")}
                </>
              )}
            </button>
          </div>

          {recentRepos.length > 0 ? (
            <div className="recent-list">
              <div className="nav-section-header" style={{ paddingLeft: 0 }}>
                {tr("最近打开的知识库")}
              </div>
              {recentRepos.map((r) => {
                const isOpeningThis = openingTarget === r.path;
                return (
                  <button
                    key={r.path}
                    type="button"
                    className={`recent-row ${isOpeningThis ? "selected" : ""}`}
                    disabled={Boolean(openingTarget)}
                    onClick={() => void handleOpenRepoPath(r.path)}
                  >
                    <span style={{ fontWeight: 500, display: "inline-flex", alignItems: "center", gap: 7 }}>
                      {isOpeningThis ? <RefreshCw size={13} className="icon-spin" style={{ color: "var(--accent)" }} /> : null}
                      {r.name}
                    </span>
                    <span className="recent-path">
                      {isOpeningThis ? tr("正在打开…") : r.path}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {env ? (
            <details className="env-summary">
              <summary>
                <CheckCircle2 size={13} style={{ color: env.git.available ? "var(--success)" : "var(--danger)" }} />
                <span>
                  {tr("本地环境：")}{env.git.available ? tr("已就绪") : tr("缺少 Git")}
                  {readyAgents.length > 0 ? tr(" · 可用 AI 助手：{0}", readyAgents.join(" / ")) : ""}
                </span>
              </summary>
              <div className="env-row">
                <span className={`env-pill ${env.git.available ? "ok" : ""}`}>
                  <CheckCircle2 size={12} /> Git {env.git.available ? tr("就绪") : tr("未安装")}
                </span>
                <span className={`env-pill ${env.ghAuth ? "ok" : ""}`}>
                  <GitPullRequest size={12} /> GitHub CLI{" "}
                  {env.ghAuth ? tr("已登录 {0}", env.ghUser || "") : env.gh.available ? tr("未登录") : tr("未安装")}
                </span>
                {providers.map(id => <span key={id} className={`env-pill ${tools?.[id].available ? "ok" : ""}`}>
                  {providerNames[id]} {tools?.[id].available ? tr("可用") : tr("未检测到")}
                </span>)}
              </div>
            </details>
          ) : null}
        </div>
        {relaunchConfirmDialog}
        {searchModal}
        <FilePreviewDialog
          path={previewPath}
          hasRepo={false}
          defaultAppStatus={defaultAppStatus}
          onClose={() => setPreviewPath(null)}
          onSendToInbox={() => setPreviewPath(null)}
          onOpenAsRepo={(dir, initialFile) => {
            setPreviewPath(null);
            void handleOpenRepoPath(dir, { initialFile });
          }}
          onNotify={notify}
        />
      </div>
      {preferences}
      </>
    );
  }

  const dropOverlay = internalDrag ? (
    <SplitDropOverlay
      drag={internalDrag.payload}
      hoverSide={internalDrag.hoverSide}
      bookmarkLabel={internalDrag.bookmarkFolder === null ? undefined : internalDrag.bookmarkFolder || tr("未分类")}
      pointer={{ x: internalDrag.x, y: internalDrag.y }}
      split={splitState.split}
      splitRatio={splitRatio}
      leftFile={splitState.leftFile}
      rightFile={splitState.rightFile}
    />
  ) : null;

  const bodyGridClass = rightPanelOpen ? "document-body with-right" : "document-body";

  const draftCount = worktreeReport?.items.length ?? tasks.length;
  const hasAnyRunningAgent = runningTaskIds.length > 0 || runningSessionKeys.length > 0;
  const runningIngestCount = ingestJobs.filter((j) => j.status === "running").length;

  // --- Main App Shell ---
  return (
    <>
    <div
      ref={appShellRef}
      className={`app-shell ${sidebarOpen ? "" : "sidebar-collapsed"} ${
        resizingSidebar ? "is-resizing-sidebar" : ""
      } ${resizingRightPanel ? "is-resizing-right-panel" : ""}`}
      style={appShellStyle}
    >
      {openingTarget || syncing ? (
        <div
          className="top-loading-bar"
          role="progressbar"
          aria-label={openingTarget ? tr("正在打开知识库") : tr("正在后台同步远程仓库")}
        />
      ) : null}
      {/* Left Sidebar */}
      <aside
        ref={sidebarRef}
        className="sidebar"
        aria-label={tr("知识库导航")}
        aria-hidden={!sidebarOpen}
        inert={!sidebarOpen}
      >
        <div className="sidebar-inner">
          {/* Integrated macOS traffic-light strip */}
          <div className="sidebar-titlebar drag-region">
            <button
              type="button"
              className="icon-btn"
              onClick={() => dispatchSidebar({ type: "user", open: false })}
              aria-label={tr("收起侧边栏")}
              title={tr("收起侧边栏 (⌘\\)")}
            >
              <PanelLeft size={15} />
            </button>
            <div className="sidebar-actions">
              {externalSources.length > 0 ? (
                <button
                  type="button"
                  className="icon-btn"
                  aria-haspopup="dialog"
                  aria-label={tr("管理外部数据源")}
                  title={tr("管理外部数据源")}
                  onClick={openSourceSettings}
                >
                  <Plug size={15} />
                </button>
              ) : null}
              <SettingsButton onOpen={() => openSettings("appearance")} />
            </div>
          </div>

          <div className="sidebar-top">
            <RepoMenu
              repo={repo}
              recentRepos={recentRepos}
              busy={Boolean(openingTarget)}
              onOpenRecent={handleSwitchToRecentRepo}
              onPickFolder={() => void handlePickRepo()}
              onRevealInFinder={() => void AppService.revealInFinder(repo.path)}
              onClose={handleCloseRepo}
            />

            <div className="sidebar-search-row">
              <button
                type="button"
                className="search-trigger"
                onClick={() => setSearchOpen(true)}
              >
                <span className="search-trigger-label">
                  <Search size={13} aria-hidden="true" />
                  <span className="nav-item-label">{externalSources.some((s) => s.connected) ? tr("搜索全部内容…") : tr("搜索文件…")}</span>
                </span>
                <span className="kbd-hint">⌘K</span>
              </button>
              {plugins.ai && <button
                type="button"
                className={`icon-btn sidebar-inbox-btn ${inboxDropHover ? "is-drop-hover" : ""}`}
                onClick={() => inboxRef.current?.open()}
                title={tr("拖入文件、文件夹、链接或文本，或在空白区域按 ⌘V 粘贴。Agent 将在独立草稿中整理资料。")}
                aria-label={tr("导入资料")}
                {...{ [INBOX_DROP_ZONE_ATTR]: "" }}
                {...inboxButtonDropHandlers}
              >
                <Inbox size={14} />
              </button>}
            </div>
          </div>

          <div className="sidebar-scroll scroller">
            {/* Primary Library View */}
            <div className="nav-section">
              <button
                type="button"
                className={`nav-item ${!overviewOpen && activeCtx.kind === "main" ? "active" : ""}`}
                onClick={() => void switchContext({ kind: "main" }, true)}
              >
                {isGitRepo ? <GitBranch size={14} /> : <FolderOpen size={14} />}
                <span className="nav-item-label">{isGitRepo ? tr("主分支") : tr("浏览文件夹")}</span>
                {mainHasChanges || mainHasUnpushed ? (
                  <span className="count-pill warn">
                    {mainHasChanges ? tr("{0} 未提交", mainBranchStatus?.changedFiles.length) : tr("↑{0} 待推送", mainBranchStatus?.unpushedCount)}
                  </span>
                ) : isGitRepo ? null : (
                  <span className="count-pill readonly-pill"><Lock size={10} />{tr("只读")}</span>
                )}
              </button>
              {!isGitRepo ? (
                <div className="sidebar-init-card">
                  <p>{tr("初始化 Git 后可创建草稿并使用 AI 编辑。")}</p>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setInitGitOpen(true)}
                    disabled={initializingGit}
                  >
                    <GitBranch size={12} />
                    {initializingGit ? tr("正在初始化…") : tr("初始化 Git")}
                  </button>
                </div>
              ) : null}
            </div>

            {isGitRepo ? (
              <SidebarSection
                bodyId="recent-drafts"
                label={tr("最近草稿")}
                title={tr("草稿总览")}
                hint={tr("查看所有草稿的进度、合并和清理状态 (⌘⇧G)")}
                open={sections.drafts}
                onOpenChange={(open) => setSectionOpen("drafts", open)}
                page={{
                  active: overviewOpen,
                  onOpen: () => void switchContext({ kind: "worktrees" }),
                  toggleLabel: sections.drafts ? tr("收起最近草稿") : tr("展开最近草稿"),
                  emptyIcon: sidebarDrafts.length === 0 ? <Layers size={12} /> : undefined,
                }}
                meta={draftCount > 0 ? <span className="side-section-count">{draftCount}</span> : null}
                actions={
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => setNewTaskOpen(true)}
                    title={tr("新建草稿")}
                    aria-label={tr("新建草稿")}
                  >
                    <Plus size={14} aria-hidden="true" />
                  </button>
                }
              >
                {sidebarDrafts.map((t) => {
                  const isSelected = !overviewOpen && activeCtx.kind === "task" && activeCtx.taskId === t.id;
                  const activity = draftActivity.get(t.id);
                  const isRunning = busyDrafts.has(t.id) || busyDrafts.has(t.worktreePath);
                  const byAgent = t.owner === "external";
                  const creator = byAgent ? (activity ? agentLabel(activity.latestAgent) : "Agent") : "";
                  const dotClass = byAgent
                    ? "external"
                    : t.status === "merged"
                    ? "merged"
                    : t.status === "submitted"
                    ? "submitted"
                    : "draft";
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className={`nav-item ${isSelected ? "active" : ""}`}
                      onClick={() => void switchContext({ kind: "task", taskId: t.id }, true)}
                      title={tr("{0}{1}{2}\n路径：{3}", t.title, byAgent ? tr("\n由 {0} 创建，仅支持在 Iris 中查看", creator) : "", t.branch ? tr("\n分支：{0}", t.branch) : "", t.worktreePath)}
                    >
                      <span className={`status-dot ${dotClass} ${isRunning ? "is-pulsing" : ""}`} />
                      <span className="nav-item-label">{t.title}</span>
                      {byAgent ? (
                        <span className={`agent-mini-tag ${activity ? `agent-${activity.latestAgent}` : ""}`}>
                          {creator}
                        </span>
                      ) : null}
                      {isRunning ? (
                        <span className="count-pill accent">{tr("AI 运行中")}</span>
                      ) : t.pr ? (
                        <span className="count-pill accent">#{t.pr.number}</span>
                      ) : t.changedFiles.length > 0 ? (
                        <span className="side-section-count" title={tr("{0} 项变更", t.changedFiles.length)}>
                          {t.changedFiles.length}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </SidebarSection>
            ) : null}

            <BookmarkSection
              key={activeRootDir}
              root={activeRootDir}
              bookmarks={bookmarks.filter((path) => (plugins.notion || !parseNotionBookmark(path)) && (plugins.gdrive || !parseGDriveBookmark(path)))}
              folders={bookmarkFolders}
              activePath={overviewOpen || notionView || gdriveView ? "" : activeFile}
              activeNotionId={notionView}
              describeNotion={describeNotion}
              onSelectNotion={handleSelectNotionBookmark}
              activeGDriveId={gdriveView}
              describeGDrive={describeGDrive}
              onSelectGDrive={handleSelectGDriveBookmark}
              dropTarget={internalDrag?.bookmarkFolder ?? null}
              open={sections.bookmarks}
              onOpenChange={(open) => setSectionOpen("bookmarks", open)}
              onSelect={(path) => {
                if (mayOpenFile(path)) handleSelectFileClick(path);
                else notify(tr("文件已移动或删除：{0}", path), "error");
              }}
              onBookmarkPointerDown={(path, e) => {
                const notionId = parseNotionBookmark(path);
                const gdriveId = notionId ? null : parseGDriveBookmark(path);
                startInternalDrag(
                  notionId
                    ? { kind: "notion-page", path, name: describeNotion(notionId).title }
                    : gdriveId
                      ? { kind: "gdrive-file", path, name: describeGDrive(gdriveId).title }
                      : { kind: "tree-file", path, name: fileBaseName(path) },
                  e
                );
              }}
              onRemove={toggleBookmark}
              onChanged={() => setBookmarkVersion(v => v + 1)}
            />

            <FileTreeSection
              detail={activeTask ? activeTask.title : isGitRepo ? tr("主分支") : undefined}
              hint={activeTask?.title}
              open={sections.files}
              onOpenChange={(open) => setSectionOpen("files", open)}
              createNote={!isGitRepo ? tr("需先初始化 Git") : isEditableCurrent ? undefined : tr("将自动创建草稿")}
              rootDir={tree.root}
              nodes={files}
              stale={treeStale}
              activePath={overviewOpen || notionView || gdriveView ? "" : activeFile}
              splitFiles={splitTreeFiles}
              changedPaths={changedFileSet}
              inlineCreate={inlineCreate}
              onSelect={handleSelectFileClick}
              onOpenInSide={handleOpenInSideClick}
              onFilePointerDown={handleTreeFilePointerDown}
              onRequestCreate={startInlineCreate}
              onSubmitInlineCreate={handleSubmitInlineCreate}
              onCancelInlineCreate={handleCancelInlineCreate}
              onRevealInFinder={handleRevealTreePath}
              selectedPaths={selectedFiles}
              onMultiSelect={handleTreeMultiSelect}
              onReadFolder={handleReadFolder}
              onShowHistory={isGitRepo ? handleShowFileHistory : undefined}
              bookmarkedPaths={bookmarkedPaths}
              onToggleBookmark={toggleBookmark}
            />

            {plugins.notion && notionConnected && <NotionSidebarTree
              state={notionSidebar}
              activeId={notionView}
              open={sections.notion}
              onOpenChange={(open) => setSectionOpen("notion", open)}
              onOpenPage={handleOpenNotionPage}
              onExpand={handleExpandNotionNode}
              onSync={handleSyncNotion}
              onOpenSettings={() => openSettings("sources", "notion")}
              onOpenPicker={handleOpenMountPicker}
              onUnmount={handleUnmount}
              isBookmarked={activeRootDir ? isNotionBookmarked : undefined}
              onToggleBookmark={activeRootDir ? handleToggleNotionTreeBookmark : undefined}
              onImport={handleImportNotionNode}
              importBlockedReason={notionImportBlocked}
              onRowPointerDown={(node, e) => {
                const key = notionBookmarkKey(node.id);
                if (!key || !activeRootDir) return;
                startInternalDrag({ kind: "notion-page", path: key, name: node.title?.trim() || tr("无标题") }, e);
              }}
            />}

            {plugins.gdrive && gdriveConnected && <GDriveSidebarTree
              state={gdriveSidebar}
              activeId={gdriveView}
              open={sections.gdrive}
              onOpenChange={(open) => setSectionOpen("gdrive", open)}
              onOpenFile={handleOpenGDriveFile}
              onExpand={handleExpandGDriveFolder}
              onSync={handleSyncGDrive}
              onOpenSettings={() => openSettings("sources", "gdrive")}
              onPickFiles={() => void handlePickGDriveFiles()}
              onOpenPicker={handleOpenGDriveMountPicker}
              onUnmount={handleUnmountGDrive}
              isBookmarked={activeRootDir ? isGDriveBookmarked : undefined}
              onToggleBookmark={activeRootDir ? handleToggleGDriveTreeBookmark : undefined}
              onImport={handleImportGDriveNode}
              importBlockedReason={gdriveImportBlocked}
              onRowPointerDown={(node, e) => {
                const key = gdriveBookmarkKey(node.id);
                if (!key || !activeRootDir) return;
                startInternalDrag({ kind: "gdrive-file", path: key, name: node.title?.trim() || tr("无标题") }, e);
              }}
            />}

            <ConnectSourcesRow sources={externalSources} onConnect={openSourceSettings} />
          </div>

          <div className="sidebar-footer">
            <SyncStatusButton repo={repo} syncing={syncing} onSync={() => void handleSyncRepo()} />
            <UpdateButton
              compact
              state={updateState}
              relaunching={relaunchingUpdate}
              onDownload={() => void handleStartUpdateDownload()}
              onRelaunch={() => void handleRequestRelaunchUpdate()}
            />
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <main ref={mainRef} className="workspace-main doc-enter">
        {sidebarOpen ? (
          <div
            ref={sidebarResizerRef}
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={tr("调整左侧边栏宽度")}
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={getSidebarMaxWidth()}
            aria-valuenow={clampSidebarWidth(sidebarWidth ?? getDefaultSidebarWidth())}
            className={`sidebar-resizer no-drag ${resizingSidebar ? "is-dragging" : ""}`}
            title={tr("拖动以调整侧边栏宽度，双击恢复默认宽度")}
            onPointerDown={handleSidebarResizeStart}
            onPointerMove={handleSidebarResizeMove}
            onPointerUp={(e) => finishSidebarResize(e, false)}
            onPointerCancel={(e) => finishSidebarResize(e, true)}
            onLostPointerCapture={(e) => finishSidebarResize(e, false)}
            onDoubleClick={handleSidebarResizeDoubleClick}
            onKeyDown={handleSidebarResizeKeyDown}
          />
        ) : null}
        {/* Top Bar (integrated draggable window titlebar strip) */}
        <header className="topbar drag-region">
          <div className="topbar-left">
            {!sidebarOpen ? (
              <button
                ref={sidebarExpandRef}
                type="button"
                className="icon-btn"
                onClick={() => dispatchSidebar({ type: "user", open: true })}
                aria-label={tr("展开侧边栏")}
                title={tr("展开侧边栏 (⌘\\)")}
              >
                <PanelLeft size={16} />
              </button>
            ) : null}

            {!sidebarOpen && <SettingsButton onOpen={() => openSettings("appearance")} />}
            {notionView ? (
              <>
                <button type="button" className="icon-btn" onClick={() => setNotionView(null)}
                  aria-label={tr("返回文档")} title={tr("返回 {0}", activeFile || tr("工作区"))}>
                  <ArrowLeft size={16} />
                </button>
                <span className="mode-badge notion">{tr("Notion · 只读")}</span>
                {notionBookmarkTarget ? (
                  <BookmarkToggle
                    active={isNotionBookmarked(notionView)}
                    onToggle={(trigger) => {
                      const added = toggleNotionBookmark(notionView, notionBookmarkTarget.title);
                      setFolderPicker(added ? { root: activeRootDir, path: notionBookmarkKey(notionView), anchor: anchorBelow(trigger) } : null);
                    }}
                  />
                ) : null}
                {folderPicker && folderPicker.root === activeRootDir && folderPicker.path === notionBookmarkKey(notionView) && isNotionBookmarked(notionView) ? (
                  <BookmarkFolderPicker
                    root={folderPicker.root}
                    path={folderPicker.path}
                    folders={bookmarkFolders}
                    anchor={folderPicker.anchor}
                    heading={tr("已添加书签，选择文件夹")}
                    onClose={() => setFolderPicker(null)}
                    onChanged={() => setBookmarkVersion((v) => v + 1)}
                  />
                ) : null}
                <div className="breadcrumb" title={notionSidebar?.nodes[notionView]?.title}>
                  <strong>{notionSidebar?.nodes[notionView]?.title || tr("无标题")}</strong>
                  {notionSidebar?.workspaceName ? <span className="breadcrumb-folder">{notionSidebar.workspaceName}</span> : null}
                </div>
              </>
            ) : gdriveView ? (
              <>
                <button type="button" className="icon-btn" onClick={() => setGDriveView(null)}
                  aria-label={tr("返回文档")} title={tr("返回 {0}", activeFile || tr("工作区"))}>
                  <ArrowLeft size={16} />
                </button>
                <span className="mode-badge gdrive">{tr("Google Drive · 只读")}</span>
                {gdriveBookmarkTarget ? (
                  <BookmarkToggle
                    active={isGDriveBookmarked(gdriveView)}
                    onToggle={(trigger) => {
                      const added = toggleGDriveBookmark(gdriveView, gdriveBookmarkTarget.title);
                      setFolderPicker(added ? { root: activeRootDir, path: gdriveBookmarkKey(gdriveView), anchor: anchorBelow(trigger) } : null);
                    }}
                  />
                ) : null}
                {folderPicker && folderPicker.root === activeRootDir && folderPicker.path === gdriveBookmarkKey(gdriveView) && isGDriveBookmarked(gdriveView) ? (
                  <BookmarkFolderPicker
                    root={folderPicker.root}
                    path={folderPicker.path}
                    folders={bookmarkFolders}
                    anchor={folderPicker.anchor}
                    heading={tr("已添加书签，选择文件夹")}
                    onClose={() => setFolderPicker(null)}
                    onChanged={() => setBookmarkVersion((v) => v + 1)}
                  />
                ) : null}
                <div className="breadcrumb" title={gdriveSidebar?.nodes[gdriveView]?.title}>
                  <strong>{gdriveSidebar?.nodes[gdriveView]?.title || gdriveLoaded?.title || tr("无标题")}</strong>
                  {gdriveSidebar?.accountLabel ? <span className="breadcrumb-folder">{gdriveSidebar.accountLabel}</span> : null}
                </div>
              </>
            ) : overviewOpen ? (
              <>
                <button type="button" className="icon-btn" onClick={() => setOverviewOpen(false)}
                  aria-label={tr("返回文档")} title={tr("返回 {0} (⌘⇧G)", activeFile || tr("工作区"))}>
                  <ArrowLeft size={16} />
                </button>
                <div className="breadcrumb"><strong>{tr("草稿总览")}</strong></div>
              </>
            ) : continuousActive ? (
              <>
                <span className="mode-badge continuous">
                  <BookOpenText size={12} aria-hidden="true" />
                  {tr("连贯阅读")}
                </span>
                <span className="continuous-count">{tr("共 {0} 篇", selectedFiles.length)}</span>
                {continuousPosition ? (
                  <div className="breadcrumb" title={continuousPosition.path} aria-live="polite">
                    <strong>{docTitle(continuousPosition.path)}</strong>
                    {continuousPosition.path.includes("/") && (
                      <span className="breadcrumb-folder">
                        {continuousPosition.path.slice(0, continuousPosition.path.lastIndexOf("/"))}
                      </span>
                    )}
                  </div>
                ) : null}
              </>
            ) : (
              <>
                <span className={`mode-badge ${isEditableTask ? "task" : isExternalAgent ? "external" : isGitRepo ? "main" : "plain"}`}>
                  {isEditableTask ? tr("草稿") : isExternalAgent ? tr("Agent 草稿") : isGitRepo ? tr("主分支") : tr("本地文件夹")}
                </span>
                {activeFile && (
                  <BookmarkToggle
                    active={bookmarked}
                    onToggle={(trigger) => {
                      toggleBookmark(activeFile);
                      setFolderPicker(bookmarked ? null
                        : { root: activeRootDir, path: activeFile, anchor: anchorBelow(trigger) });
                    }}
                  />
                )}
                {folderPicker && bookmarked && folderPicker.root === activeRootDir && folderPicker.path === activeFile && (
                  <BookmarkFolderPicker
                    root={folderPicker.root}
                    path={folderPicker.path}
                    folders={bookmarkFolders}
                    anchor={folderPicker.anchor}
                    heading={tr("已添加书签，选择文件夹")}
                    onClose={() => setFolderPicker(null)}
                    onChanged={() => setBookmarkVersion(v => v + 1)}
                  />
                )}
                <div className="breadcrumb" title={activeFile}>
                  <strong>{activeFile ? fileBaseName(activeFile) : tr("未打开文件")}</strong>
                  {activeFile.includes("/") && (
                    <span className="breadcrumb-folder">{activeFile.slice(0, activeFile.lastIndexOf("/"))}</span>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="topbar-right">
            {notionView || gdriveView ? (
              !sidebarOpen ? (
                <UpdateButton
                  compact
                  state={updateState}
                  relaunching={relaunchingUpdate}
                  onDownload={() => void handleStartUpdateDownload()}
                  onRelaunch={() => void handleRequestRelaunchUpdate()}
                />
              ) : null
            ) : overviewOpen ? (
              <>
                {!sidebarOpen ? (
                  <UpdateButton
                    compact
                    state={updateState}
                    relaunching={relaunchingUpdate}
                    onDownload={() => void handleStartUpdateDownload()}
                    onRelaunch={() => void handleRequestRelaunchUpdate()}
                  />
                ) : null}
                <button
                  type="button"
                  className="btn"
                  disabled={loadingWorktrees || refreshingWorktreesRemote}
                  onClick={() => void handleRefreshWorktreesFromPage(true)}
                  title={tr("重新扫描本地 Git 仓库并同步 GitHub PR 状态")}
                >
                  <RefreshCw
                    size={14}
                    className={loadingWorktrees || refreshingWorktreesRemote ? "icon-spin" : ""}
                    aria-hidden="true"
                  />
                  {refreshingWorktreesRemote ? tr("正在同步 PR…") : tr("刷新状态")}
                </button>
                {isGitRepo ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setNewTaskOpen(true)}
                  >
                    <Plus size={14} aria-hidden="true" />
                    {tr("新建草稿")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setInitGitOpen(true)}
                  >
                    <GitBranch size={14} aria-hidden="true" />
                    {tr("初始化 Git")}
                  </button>
                )}
              </>
            ) : continuousActive ? (
              <>
                {!sidebarOpen ? (
                  <UpdateButton
                    compact
                    state={updateState}
                    relaunching={relaunchingUpdate}
                    onDownload={() => void handleStartUpdateDownload()}
                    onRelaunch={() => void handleRequestRelaunchUpdate()}
                  />
                ) : null}
                {plugins.ai && (
                  <button
                    type="button"
                    data-right-tab-trigger="ai"
                    className={`btn ${rightPanelOpen && rightPanelTab === "ai" ? "btn-soft-active" : ""}`}
                    onClick={() => revealRightTab("ai")}
                    title={tr("让 AI 围绕这 {0} 篇文档总结、对比或修改 (⌘I)", selectedFiles.length)}
                  >
                    {hasAnyRunningAgent ? <span className="pulse-dot" aria-hidden="true" /> : <MessageSquareCode size={14} aria-hidden="true" />}
                    {tr("用 AI 一起读")}
                  </button>
                )}
                <button
                  type="button"
                  className="btn"
                  onClick={handleClearTreeSelection}
                  title={tr("返回单篇阅读 (Esc)")}
                >
                  <X size={14} aria-hidden="true" />
                  {tr("退出连贯阅读")}
                </button>
                <button
                  type="button"
                  data-right-tab-trigger="outline"
                  className={`icon-btn ${rightPanelOpen && rightPanelTab === "outline" ? "is-active" : ""}`}
                  onClick={() => openRightTab("outline")}
                  title={tr("大纲")}
                  aria-label={rightPanelOpen && rightPanelTab === "outline" ? tr("隐藏大纲") : tr("显示大纲")}
                  aria-pressed={rightPanelOpen && rightPanelTab === "outline"}
                >
                  <ListTree size={16} />
                </button>
              </>
            ) : (
              <>
                {activeSnapshot.canEditMarkdown && (
                  <button
                    type="button"
                    className={`btn btn-sm ${activeSnapshot.markdownEditing ? "btn-soft-active" : ""}`}
                    title={activeSnapshot.markdownEditing ? tr("保存并返回阅读") : tr("编辑 Markdown 文档（也可双击正文）")}
                    onClick={() => {
                      const pane = getActivePaneRef();
                      if (activeSnapshot.markdownEditing) void pane?.finishEdit();
                      else pane?.startEdit();
                    }}
                  >
                    {activeSnapshot.markdownEditing ? <BookOpen size={14} /> : <PencilLine size={14} />}
                    {activeSnapshot.markdownEditing ? tr("完成") : tr("编辑")}
                  </button>
                )}
                {saveState === "error" ? (
                  <button className="btn btn-sm btn-danger" onClick={() => void flushSave()}>{tr("重试保存")}</button>
                ) : saveState !== "saved" ? (
                  <span className="save-label" role="status">{saveState === "saving" ? tr("正在保存…") : tr("未保存")}</span>
                ) : null}

                {!sidebarOpen ? (
                  <UpdateButton
                    compact
                    state={updateState}
                    relaunching={relaunchingUpdate}
                    onDownload={() => void handleStartUpdateDownload()}
                    onRelaunch={() => void handleRequestRelaunchUpdate()}
                  />
                ) : null}

                {/* Importing is occasional, so it lives in the file area; the topbar only shows it while it runs */}
                {runningIngestCount > 0 || inboxOpen ? (
                  <button
                    type="button"
                    className="btn btn-soft-active"
                    onClick={() => inboxRef.current?.open()}
                    title={runningIngestCount > 0 ? tr("查看资料导入进度") : tr("导入资料")}
                  >
                    {runningIngestCount > 0 ? <span className="pulse-dot" aria-hidden="true" /> : <Inbox size={14} aria-hidden="true" />}
                    {runningIngestCount > 0 ? tr("整理中") : tr("导入资料")}
                  </button>
                ) : null}

                {/* Direct AI Edit Sidebar Launcher — uses soft active style so only 1 solid btn-primary exists */}
                {plugins.ai && <button
                  type="button"
                  data-right-tab-trigger="ai"
                  className={`btn ${rightPanelOpen && rightPanelTab === "ai" ? "btn-soft-active" : ""}`}
                  onClick={() => openRightTab("ai")}
                  title={hasAnyRunningAgent ? tr("查看 AI 编辑进度 (⌘I)") : tr("使用 AI 编辑当前文档 (⌘I)")}
                >
                  {hasAnyRunningAgent ? <span className="pulse-dot" aria-hidden="true" /> : <MessageSquareCode size={14} aria-hidden="true" />}
                  {tr("AI 编辑")}
                </button>}

                {activeCtx.kind === "main" && !isGitRepo ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setInitGitOpen(true)}
                    disabled={initializingGit}
                  >
                    {initializingGit ? (
                      <>
                        <RefreshCw size={14} className="icon-spin" />
                        {tr("正在初始化…")}
                      </>
                    ) : (
                      <>
                        <GitBranch size={14} />
                        {tr("初始化 Git")}
                      </>
                    )}
                  </button>
                ) : activeCtx.kind === "main" ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={handleNewDraft}
                    disabled={creatingTask || movingMainToDraft}
                    title={tr("基于已提交的版本创建独立草稿，不包含本地未提交的变更")}
                  >
                    <GitBranch size={14} />
                    {creatingTask ? tr("正在创建…") : tr("新建草稿")}
                  </button>
                ) : isEditableTask && activeTask ? (
                  // While the merge tab is open its own button is the primary action, so this one goes soft.
                  <button
                    type="button"
                    data-right-tab-trigger="submit"
                    className={`btn ${rightPanelOpen && rightPanelTab === "submit" ? "btn-soft-active" : "btn-primary"}`}
                    onClick={async () => {
                      if (!(await flushSave())) return;
                      revealRightTab("submit");
                    }}
                  >
                    <GitMerge size={14} aria-hidden="true" />
                    {activeTask.status === "submitted" || activeTask.pr ? tr("合并进度") : plugins.ai ? tr("合并到正式版…") : tr("提交草稿…")}
                  </button>
                ) : null}

                <button
                  type="button"
                  className={`icon-btn ${splitState.split ? "is-active" : ""}`}
                  onClick={() => void handleToggleSplit()}
                  title={
                    splitState.split
                      ? tr("退出分栏视图 (⌘⇧\\)")
                      : tr("启用分栏视图 (⌘⇧\\)，或将文件拖至任一栏")
                  }
                  aria-label={splitState.split ? tr("退出分栏视图") : tr("启用分栏视图")}
                  aria-pressed={splitState.split}
                >
                  <Columns2 size={16} />
                </button>

                {isGitRepo ? (
                  <button
                    type="button"
                    data-right-tab-trigger="history"
                    className={`icon-btn ${rightPanelOpen && rightPanelTab === "history" ? "is-active" : ""}`}
                    onClick={() => openRightTab("history")}
                    title={tr("历史")}
                    aria-label={rightPanelOpen && rightPanelTab === "history" ? tr("隐藏历史") : tr("显示历史")}
                    aria-pressed={rightPanelOpen && rightPanelTab === "history"}
                  >
                    <History size={16} />
                  </button>
                ) : null}

                <button
                  type="button"
                  data-right-tab-trigger="outline"
                  className={`icon-btn ${rightPanelOpen && rightPanelTab === "outline" ? "is-active" : ""}`}
                  onClick={() => openRightTab("outline")}
                  title={outlineAvailable ? tr("大纲") : tr("当前文件无可用大纲")}
                  aria-label={rightPanelOpen && rightPanelTab === "outline" ? tr("隐藏大纲") : tr("显示大纲")}
                  aria-pressed={rightPanelOpen && rightPanelTab === "outline"}
                >
                  <ListTree size={16} />
                </button>
              </>
            )}
          </div>
        </header>

        {/* Smooth Grid-Animated Task / External Agent / Direct Main-Branch Warning Context Banner */}
        <div
          style={overviewOpen || notionView || gdriveView ? { display: "none" } : undefined}
          className={`context-banner-wrap ${
            (activeTask && activeCtx.kind === "task") || (activeCtx.kind === "main" && showMainInProgress)
              ? "open"
              : ""
          }`}
        >
          <div className="context-banner-inner">
            {activeTask && activeCtx.kind === "task" ? (
              <div className={`context-banner ${isEditableTask ? "task" : "external"}`}>
                <div className="context-banner-info">
                  <button type="button" className="draft-breadcrumb"
                    onClick={() => void switchContext({ kind: "worktrees" })}
                    title={tr("打开草稿总览\n{0}路径：{1}", activeTask.branch ? tr("分支：{0}\n", activeTask.branch) : "", activeTask.worktreePath)}
                  >
                    <GitBranch size={14} />
                    <span>{activeTask.title}</span>
                    <Layers size={13} aria-label={tr("草稿总览")} />
                  </button>
                  <span style={{ color: "var(--text-secondary)" }}>
                    {activeTask.changedFiles.length > 0
                      ? tr("{0} 个文件已变更", activeTask.changedFiles.length)
                      : tr("暂无变更")}
                  </span>
                  {activeTask.pr ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      title={prStateLabel(activeTask.pr.state)}
                      onClick={() => activeTask.pr && AppService.openExternalURL(activeTask.pr.url)}
                    >
                      #{activeTask.pr.number}
                    </button>
                  ) : null}
                </div>

                <div className="context-banner-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={async () => { if (await flushSave()) handleOpenDiffModal(); }}
                  >
                    <FileDiff size={13} aria-hidden="true" />
                    {tr("查看变更")}
                  </button>
                </div>
              </div>
            ) : activeCtx.kind === "main" && showMainInProgress ? (
              <div className={`context-banner ${mainAIRunning ? "main-warn" : "main-summary"}`}>
                <div className="context-banner-info" role="status">
                  <GitBranch size={14} aria-hidden="true" />
                  <strong className="branch-name" title={mainBranchName}>{mainBranchName}</strong>
                  {mainAIRunning ? tr("AI 正在编辑主分支") : tr("自动保存至本地")}
                  {mainHasChanges && <span>{tr("{0} 个文件未提交", mainBranchStatus?.changedFiles.length)}</span>}
                  {mainHasUnpushed && <span>{tr("{0} 个提交待推送", mainBranchStatus?.unpushedCount)}</span>}
                </div>
                <div className="context-banner-actions">
                  {mainHasChanges && (
                    <button type="button" className="btn btn-sm" onClick={async () => {
                      if (await flushSave()) handleOpenDiffModal();
                    }}><FileDiff size={13} />{tr("查看变更")}</button>
                  )}
                  {mainHasChanges || mainHasUnpushed ? (
                    <button type="button" className={`btn btn-sm ${rightPanelOpen && rightPanelTab === "submit" ? "btn-soft-active" : "btn-primary"}`}
                      disabled={mainAIRunning} onClick={async () => {
                        if (await flushSave()) revealRightTab("submit");
                      }}>
                      <GitCommitHorizontal size={13} />{mainHasChanges ? tr("提交…") : tr("推送…")}
                    </button>
                  ) : <span>{tr("不会自动提交或推送变更")}</span>}
                </div>
              </div>
            ) : null}
          </div>
        </div>

        {notionView ? (
          <NotionPageView
            ref={notionViewRef}
            key={`${notionScopeKey}:${notionView}`}
            pageId={notionView}
            sidebar={notionSidebar}
            jump={notionJump}
            onOpenPage={handleOpenNotionPage}
            onOpenExternalURL={handleOpenExternalURL}
            onNotify={notify}
            onLoaded={(page) => {
              setNotionLoaded({ id: page.id, title: page.title, kind: page.kind });
              if (isNotionBookmarked(page.id)) rememberNotionTitle(page.id, page.title);
            }}
            importAction={{
              blockedReason: notionImportBlocked,
              onImport: (title, hasChildren) => openNotionImport({ id: notionView, kind: "page", title, hasChildren }),
            }}
          />
        ) : gdriveView ? (
          <GDriveFileView
            ref={gdriveViewRef}
            key={`${gdriveScopeKey}:${gdriveView}`}
            fileId={gdriveView}
            sidebar={gdriveSidebar}
            jump={gdriveJump}
            onOpenFile={handleOpenGDriveFile}
            onOpenExternalURL={handleOpenExternalURL}
            onNotify={notify}
            onLoaded={(file) => {
              setGDriveLoaded({ id: file.id, title: file.title, kind: file.kind });
              if (isGDriveBookmarked(file.id)) rememberGDriveTitle(file.id, file.title);
            }}
            importAction={{
              blockedReason: gdriveImportBlocked,
              onImport: (title, kind, extension) => {
                const k = (kind === "folder" || kind === "doc" || kind === "sheet" || kind === "slide" ? kind : "file") as GDriveImportTarget["kind"];
                openGDriveImport({ id: gdriveView, kind: k, title, extension });
              },
            }}
          />
        ) : null}
        {/* Keep editor history, scroll and running conversations mounted behind the overview. */}
        {overviewOpen ? (
          <WorktreeStatusPage
            repo={repo}
            currentPath={activeTask?.worktreePath}
            report={worktreeReport}
            loading={loadingWorktrees}
            refreshingRemote={refreshingWorktreesRemote}
            busyDrafts={busyDrafts}
            agentSessions={agentSessions}
            onRefresh={handleRefreshWorktreesFromPage}
            onCreateTask={() => setNewTaskOpen(true)}
            onInitGit={() => setInitGitOpen(true)}
            onOpenWorktree={(item, filePath) => void handleOpenWorktreeFromTracker(item, filePath)}
            onOpenSubmit={(item) => void handleOpenSubmitFromTracker(item)}
            onOpenDiff={handleOpenDiffFromTracker}
            onSelectSession={handleSelectSessionClick}
            onCleanupDone={handleWorktreeCleanupDone}
            onNotify={notify}
          />
        ) : null}
        <div
          ref={documentBodyRef}
          className={`${bodyGridClass} ${splitState.split ? "is-split-mode" : ""} ${
            resizingRightPanel ? "is-resizing-right-panel" : ""
          }`}
          style={overviewOpen || notionView || gdriveView ? { ...documentBodyStyle, display: "none" } : documentBodyStyle}
        >
          <div
            ref={splitStageRef}
            className={`document-panes-stage ${splitState.split ? "is-split" : ""} ${
              resizingSplit ? "is-resizing-split" : ""
            }`}
          >
            {continuousActive ? (
              <ContinuousReader
                ref={continuousRef}
                rootDir={activeRootDir}
                files={selectedFiles}
                reloadToken={continuousReload}
                onOpenFile={handleSelectFileClick}
                onRemove={handleRemoveFromStream}
                onWikiLink={handleContinuousWikiLinkClick}
                onRelativeLink={handleContinuousRelativeLinkClick}
                onOpenExternalURL={handleOpenExternalURL}
                onAISelection={plugins.ai ? handleContinuousAISelection : undefined}
                onLineHistory={isGitRepo ? handleLineHistory : undefined}
                onNotify={notify}
                onOutlineChange={setContinuousOutline}
                onPositionChange={setContinuousPosition}
              />
            ) : null}
            {/* The documents stay mounted behind the stream, keeping their editor state. */}
            <div
              ref={splitPanesRef}
              className={`split-panes ${splitState.split ? "is-split" : "is-single"} ${
                resizingSplit ? "is-resizing" : ""
              }`}
              style={
                continuousActive
                  ? { display: "none" }
                  : splitState.split
                  ? ({ "--split-left-pct": `${(splitRatio * 100).toFixed(3)}%` } as React.CSSProperties)
                  : undefined
              }
            >
              <DocumentPane
                key="left"
                ref={leftPaneRef}
                side="left"
                rootDir={activeRootDir}
                filePath={splitState.leftFile}
                editRoot={editRoot}
                isActive={!splitState.split || activePaneSide === "left"}
                visible={!overviewOpen && !notionView && !continuousActive}
                showHeader={splitState.split}
                isModified={Boolean(splitState.leftFile && changedFileSet.has(splitState.leftFile))}
                siblingFile={splitState.split ? splitState.rightFile : undefined}
                pendingLinkTarget={pendingLinks.left}
                pendingScrollRatio={pendingScrolls.left}
                onActivate={handleActivatePane}
                onSnapshotChange={handlePaneSnapshotChange}
                onSaved={handlePaneSaved}
                onContentEdited={handlePaneContentEdited}
                onFileMissing={handlePaneFileMissing}
                onWikiLink={handlePaneWikiLink}
                onOpenExternalURL={handleOpenExternalURL}
                onRelativeLink={handlePaneRelativeLink}
                onAISelection={plugins.ai ? handlePaneAISelection : undefined}
                onLineHistory={isGitRepo ? handlePaneLineHistory : undefined}
                onCodeLinesChange={handleCodeLinesChange}
                onNotify={notify}
                onDismissSaveErrors={handleDismissSaveErrors}
                onRequestCreateFile={() => startInlineCreate("file", "")}
                onRequestSearch={() => setSearchOpen(true)}
                onDuplicateSibling={
                  splitState.split && splitState.rightFile
                    ? () => void handleOpenInSide(splitState.rightFile, "left")
                    : undefined
                }
                onSwapPanes={splitState.split ? () => void handleSwapPanes() : undefined}
                onClosePane={splitState.split ? (s) => void handleClosePane(s) : undefined}
                onHeaderPointerDown={splitState.split ? handlePaneHeaderPointerDown : undefined}
              />

              {splitState.split ? (
                <>
                  <div
                    ref={splitResizerRef}
                    role="separator"
                    tabIndex={0}
                    aria-orientation="vertical"
                    aria-label={tr("调整分栏宽度")}
                    aria-valuemin={25}
                    aria-valuemax={75}
                    aria-valuenow={Math.round(splitRatio * 100)}
                    className={`split-pane-resizer no-drag ${resizingSplit ? "is-dragging" : ""}`}
                    title={tr("拖动以调整分栏宽度，双击恢复等宽布局")}
                    onPointerDown={handleSplitResizeStart}
                    onPointerMove={handleSplitResizeMove}
                    onPointerUp={(e) => finishSplitResize(e, false)}
                    onPointerCancel={(e) => finishSplitResize(e, true)}
                    onLostPointerCapture={(e) => finishSplitResize(e, false)}
                    onDoubleClick={handleSplitResizeDoubleClick}
                    onKeyDown={handleSplitResizeKeyDown}
                  />

                  <DocumentPane
                    key="right"
                    ref={rightPaneRef}
                    side="right"
                    rootDir={activeRootDir}
                    filePath={splitState.rightFile}
                    editRoot={editRoot}
                    isActive={activePaneSide === "right"}
                    visible={!overviewOpen && !notionView && !continuousActive}
                    showHeader
                    isModified={Boolean(splitState.rightFile && changedFileSet.has(splitState.rightFile))}
                    siblingFile={splitState.leftFile}
                    pendingLinkTarget={pendingLinks.right}
                    pendingScrollRatio={pendingScrolls.right}
                    onActivate={handleActivatePane}
                    onSnapshotChange={handlePaneSnapshotChange}
                    onSaved={handlePaneSaved}
                    onContentEdited={handlePaneContentEdited}
                    onFileMissing={handlePaneFileMissing}
                    onWikiLink={handlePaneWikiLink}
                    onOpenExternalURL={handleOpenExternalURL}
                    onRelativeLink={handlePaneRelativeLink}
                    onAISelection={plugins.ai ? handlePaneAISelection : undefined}
                    onLineHistory={isGitRepo ? handlePaneLineHistory : undefined}
                    onCodeLinesChange={handleCodeLinesChange}
                    onNotify={notify}
                    onDismissSaveErrors={handleDismissSaveErrors}
                    onRequestCreateFile={() => startInlineCreate("file", "")}
                    onRequestSearch={() => setSearchOpen(true)}
                    onDuplicateSibling={
                      splitState.leftFile
                        ? () => void handleOpenInSide(splitState.leftFile, "right")
                        : undefined
                    }
                    onSwapPanes={() => void handleSwapPanes()}
                    onClosePane={(s) => void handleClosePane(s)}
                    onHeaderPointerDown={handlePaneHeaderPointerDown}
                  />
                </>
              ) : null}
            </div>

            {documentsCovered ? null : dropOverlay}
          </div>

          {rightPanelOpen ? (
            <div
              ref={rightPanelResizerRef}
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label={tr("调整右侧边栏宽度")}
              aria-valuemin={RIGHT_PANEL_MIN_WIDTH}
              aria-valuemax={getRightPanelMaxWidth(undefined, splitState.split)}
              aria-valuenow={clampRightPanelWidth(
                rightPanelWidth ?? getDefaultRightPanelWidth(),
                undefined,
                splitState.split
              )}
              className={`right-panel-resizer no-drag ${resizingRightPanel ? "is-dragging" : ""}`}
              title={tr("拖动以调整右侧栏宽度，双击恢复默认宽度")}
              onPointerDown={handleRightPanelResizeStart}
              onPointerMove={handleRightPanelResizeMove}
              onPointerUp={(e) => finishRightPanelResize(e, false)}
              onPointerCancel={(e) => finishRightPanelResize(e, true)}
              onLostPointerCapture={(e) => finishRightPanelResize(e, false)}
              onDoubleClick={handleRightPanelResizeDoubleClick}
              onKeyDown={handleRightPanelResizeKeyDown}
            />
          ) : null}

          <RightPanel
            annotationProps={continuousActive ? undefined : annotationProps}
            notesAvailable={!continuousActive}
            notesEmptyHint={notesEmptyHint}
            aiSelection={aiSelection}
            open={rightPanelOpen}
            tab={rightPanelTab}
            panelRef={rightPanelRef}
            onTabChange={revealRightTab}
            outlineAvailable={panelOutlineAvailable}
            onClose={handleCloseRightPanel}
            repoPath={repo.path}
            hasRemote={repo.hasRemote}
            isGitRepo={isGitRepo}
            onRequestInitGit={handleRequestInitGit}
            activeTask={activeTask}
            userTasks={userTasks}
            activeFile={activeFile}
            outline={outline}
            outlineMode={outlineMode}
            outlineEmptyHint={outlineEmptyHint}
            activeOutlineId={activeOutlineId}
            env={tools}
            providers={providers}
            contextSessions={contextSessions}
            activeSession={activeSession}
            onSelectSession={handleSelectSessionClick}
            onClearSession={handleClearSession}
            onSessionFinished={handleSessionFinished}
            onRunningSessionsChange={setRunningSessionKeys}
            onSelectTask={handleSelectTaskFromPanel}
            onSelectFile={handleSelectFileClick}
            onWikiLink={handleWikiLink}
            onRelativeLink={handleRelativeLink}
            onJumpHeading={handleJumpHeading}
            onEnsureTaskForAI={handleEnsureTaskForAI}
            onFlushSave={handleFlushSave}
            onSubmitted={handleSubmitted}
            onRequestCleanup={setCleanupTarget}
            onAgentEditFinished={handleAgentEditFinished}
            onMergeFinished={handleMergeFinished}
            onRunningTasksChange={setRunningTaskIds}
            onOpenDiff={handleOpenDiffModal}
            onNotify={notify}
            isMainContext={isEditableMain}
            mainBranchStatus={mainBranchStatus}
            onMainStatusChanged={handleMainStatusChanged}
            onMoveMainToDraft={handleMoveMainToDraft}
            onRequestDiscardMain={() => setDiscardMainOpen(true)}
            continuousOutline={continuousActive ? continuousOutline : null}
            continuousPosition={continuousActive ? continuousPosition : null}
            onJumpContinuous={handleJumpContinuous}
            focusFiles={continuousActive ? selectedFiles : undefined}
            historyScope={historyScope}
            onHistoryScopeChange={setHistoryScope}
            historyFile={continuousActive ? continuousPosition?.path ?? selectedFiles[0]! : activeFile}
            historyLines={historyLines}
          />
        </div>
        {documentsCovered && dropOverlay ? <div className="covered-drop-stage">{dropOverlay}</div> : null}
      </main>

      {plugins.ai && fileDragging && !inboxOpen && !previewPath ? (
        <FileDropOverlay
          hoverZone={dropHoverZone}
          itemCount={dragItemCount}
          isGitRepo={isGitRepo}
          onDragOverZone={handleOverlayDragOver}
          onDropZone={handleOverlayDrop}
        />
      ) : null}

      <FilePreviewDialog
        path={previewPath}
        hasRepo={plugins.ai}
        defaultAppStatus={defaultAppStatus}
        onClose={() => setPreviewPath(null)}
        onSendToInbox={(p) => {
          setPreviewPath(null);
          inboxRef.current?.add({ paths: [p] });
        }}
        onOpenAsRepo={(dir, initialFile) => {
          setPreviewPath(null);
          void handleOpenRepoPath(dir, { initialFile });
        }}
        onNotify={notify}
      />

      <InboxCapture
        ref={inboxRef}
        providers={providers}
        enabled={plugins.ai && !settingsOpen}
        repoPath={repo.path}
        isGitRepo={isGitRepo}
        env={tools}
        onOpenChange={setInboxOpen}
        jobs={ingestJobs}
        onRequestInitGit={handleRequestInitGit}
        onStarted={handleIngestStarted}
        onOpenJob={(taskId) => void handleOpenIngestJob(taskId)}
        onNotify={notify}
      />


      <NotionImportDialog
        target={notionImportTarget}
        folders={importFolders}
        blockedReason={notionImportBlocked}
        destination={importDestination}
        busy={importingNotion}
        onClose={() => setNotionImportTarget(null)}
        onSubmit={(form, dir) => void handleSubmitNotionImport(form, dir)}
      />

      <GDriveImportDialog
        target={gdriveImportTarget}
        folders={gdriveImportFolders}
        blockedReason={gdriveImportBlocked}
        destination={gdriveImportDestination}
        busy={importingGDrive}
        onClose={() => setGDriveImportTarget(null)}
        onSubmit={(form, dir) => void handleSubmitGDriveImport(form, dir)}
      />

      {/* Auxiliary Light-Dismiss Modals */}
      <DiffModal
        open={diffOpen}
        onClose={() => {
          setDiffOpen(false);
          setDiffTarget(null);
        }}
        task={diffTarget ?? activeTask ?? (activeCtx.kind === "main" ? mainDiffTask : null)}
      />

      {searchModal}

      {/* Init Git Repository Confirmation Dialog */}
      <NativeDialog
        open={initGitOpen}
        onClose={() => {
          if (initializingGit) return;
          pendingInlineCreateRef.current = null;
          setInitGitOpen(false);
        }}
        lightDismiss={!initializingGit}
        title={
          <>
            <GitBranch size={16} />
            {tr("初始化 Git 版本管理")}
          </>
        }
        subtitle={repo.path}
        footer={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => {
                pendingInlineCreateRef.current = null;
                setInitGitOpen(false);
              }}
              disabled={initializingGit}
            >
              {tr("取消")}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleInitGitConfirm()}
              disabled={initializingGit || (env !== null && !env.git.available)}
              data-autofocus=""
              autoFocus
            >
              {initializingGit ? (
                <>
                  <RefreshCw size={14} className="icon-spin" />
                  {tr("正在初始化…")}
                </>
              ) : (
                <>
                  <GitBranch size={14} />
                  {tr("初始化 Git")}
                </>
              )}
            </button>
          </>
        }
      >
        {env && !env.git.available ? (
          <div className="notice-banner warn">
            {tr("未检测到 Git。请先安装 Git，再初始化仓库。在 macOS 上可运行以下命令。")} <code>xcode-select --install</code>
          </div>
        ) : null}
        <div className="notice-banner">
          {tr("Iris 将在当前文件夹创建本地 Git 仓库，默认分支为 main，并将现有文件记录为初始版本。")}
        </div>
        <p style={{ margin: 0, lineHeight: 1.65, color: "var(--text-secondary)", fontSize: "13px" }}>
          <strong>{tr("现有文件不会被修改或删除")}</strong>{tr("，也不会上传至远程仓库。初始化后可创建文件和草稿、使用 AI 编辑并查看变更。")}
        </p>
      </NativeDialog>

      {/* Create Named Draft Dialog */}
      <NativeDialog
        open={newTaskOpen}
        onClose={() => setNewTaskOpen(false)}
        lightDismiss
        title={
          <>
            <GitBranch size={16} />
            {tr("新建草稿")}
          </>
        }
        footer={
          <>
            <button type="button" className="btn" onClick={() => setNewTaskOpen(false)}>
              {tr("取消")}
            </button>
            <button
              type="submit"
              form="new-task-form"
              className="btn btn-primary"
              disabled={creatingTask || !newTaskTitle.trim()}
            >
              {creatingTask ? tr("正在创建…") : tr("创建草稿")}
            </button>
          </>
        }
      >
        <form id="new-task-form" onSubmit={handleCreateNamedTask}>
          <div className="notice-banner">
            {tr("草稿基于正式版的最新提交创建。草稿中的编辑不会影响正式版或其他草稿，审核后可合并至正式版。")}
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="new-task-title">{tr("草稿名称")}</label>
            <input
              id="new-task-title"
              className="input"
              value={newTaskTitle}
              onChange={(e) => setNewTaskTitle(e.target.value)}
              placeholder={tr("例如：修订产品介绍")}
              required
              data-autofocus=""
              autoFocus
            />
          </div>
        </form>
      </NativeDialog>

      {/* Post-Merge Cleanup Confirmation Dialog (P0 Error Prevention!) */}
      <NativeDialog
        open={Boolean(cleanupTarget)}
        onClose={() => setCleanupTarget(null)}
        title={
          <>
            <Trash2 size={16} style={{ color: "var(--danger)" }} />
            {tr("清理当前草稿？")}
          </>
        }
        footer={
          <>
            <button type="button" className="btn btn-danger" onClick={handleCleanupConfirm}>
              {tr("清理草稿")}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setCleanupTarget(null)}
              data-autofocus=""
              autoFocus
            >
              {tr("取消")}
            </button>
          </>
        }
      >
        {cleanupTarget?.pr && cleanupTarget.pr.state !== "MERGED" ? (
          <div className="notice-banner warn">
            <strong>{tr("PR #{0} 当前状态：{1}。", cleanupTarget.pr.number, prStateLabel(cleanupTarget.pr.state))}</strong>{tr("尚未确认合并结果。清理前请确认所需变更已合并或另行保存。")}
          </div>
        ) : null}
        <p style={{ margin: 0, lineHeight: 1.65 }}>
          {tr("将删除草稿「{0}」及其本地分支，并同步正式版。", cleanupTarget?.title)}<strong>{tr("此操作无法撤销。")}</strong>
        </p>
      </NativeDialog>

      {/* Discard Main-Branch Uncommitted Changes Confirmation Dialog */}
      <NativeDialog
        open={discardMainOpen}
        onClose={() => {
          if (discardingMain) return;
          setDiscardMainOpen(false);
        }}
        title={
          <>
            <RotateCcw size={16} style={{ color: "var(--danger)" }} />
            {tr("丢弃主分支上的所有未提交变更？")}
          </>
        }
        footer={
          <>
            <button
              type="button"
              className="btn btn-danger"
              disabled={discardingMain}
              onClick={() => void handleDiscardMainConfirm()}
            >
              {discardingMain ? tr("正在丢弃变更…") : tr("丢弃所有变更")}
            </button>
            <button
              type="button"
              className="btn"
              disabled={discardingMain}
              onClick={() => setDiscardMainOpen(false)}
              data-autofocus=""
              autoFocus
            >
              {tr("取消")}
            </button>
          </>
        }
      >
        <p style={{ margin: 0, lineHeight: 1.65 }}>
          {tr("将丢弃分支 {0} 上 {1} 个文件的未提交变更，并删除其中未跟踪的新文件。", mainBranchName, mainBranchStatus?.changedFiles.length ?? 0)}<strong>{tr("此操作无法撤销。")}</strong>
        </p>
      </NativeDialog>

      {relaunchConfirmDialog}

    </div>
    {preferences}
    </>
  );
}
