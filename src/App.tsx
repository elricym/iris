import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { currentWindow, isMyGo, onFileDrop } from "mygo-runtime";
import {
  ArrowLeft,
  Asterisk,
  BookOpen,
  Bookmark,
  BookmarkMinus,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns2,
  Compass,
  FileDiff,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Inbox,
  Layers,
  Lock,
  ListTree,
  MessageSquareCode,
  Orbit,
  PanelLeft,
  PencilLine,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Search,
  SquareTerminal,
  Trash2,
  X,
} from "lucide-react";
import {
  AppService,
  events,
  type AgentSession,
  type DefaultAppChangeEvent,
  type DefaultAppStatus,
  type EnvStatus,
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
import { FileTree, type InlineCreateState } from "./components/FileTree";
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
import { RightPanel, type RightPanelTab } from "./components/RightPanel";
import { InboxCapture, type InboxCaptureHandle, type InboxJob } from "./components/InboxCapture";
import { FilePreviewDialog } from "./components/FilePreviewDialog";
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
import { SettingsMenu } from "./components/SettingsMenu";
import { loadSettings, PROSE_SIZE_VALUE, PROSE_WIDTH_VALUE, saveSettings, type Settings } from "./lib/settings";
import { pushNotice, toNotice, type Notice, type Notify } from "./lib/notify";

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
  outlineEmptyHint: "当前文档暂无标题大纲",
  outlineAvailable: true,
  activeOutlineId: null,
  markdownEditing: false,
  canEditMarkdown: false,
};

const REPO_SESSIONS_STORAGE_KEY = "iris:repo-sessions:v1";
const SIDEBAR_WIDTH_STORAGE_KEY = "iris:sidebar-width:v1";
const SIDEBAR_OPEN_STORAGE_KEY = "iris:sidebar-open:v1";

function loadSavedSidebarOpen(): boolean {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_OPEN_STORAGE_KEY);
    if (raw === "false") return false;
  } catch {
    // ignore storage errors
  }
  return true;
}

function saveSidebarOpen(open: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_OPEN_STORAGE_KEY, open ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 520;
const SIDEBAR_DEFAULT_WIDTH = 276;
const SIDEBAR_NARROW_DEFAULT_WIDTH = 232;
// Keep room for files. The overview lists all drafts.
const SIDEBAR_DRAFT_LIMIT = 4;
/** Below this width a wide right panel (AI / merge) collapses the left sidebar. */
const NARROW_SHELL_WIDTH = 1080;
/** The outline panel only opens on its own when the window is at least this wide. */
const OUTLINE_AUTO_OPEN_WIDTH = 1000;

type RightPanelSizeMode = "compact" | "wide";

interface SavedRightPanelWidths {
  compact?: number;
  wide?: number;
}

const RIGHT_PANEL_WIDTH_STORAGE_KEY = "iris:right-panel-width:v1";
const RIGHT_PANEL_MIN_WIDTH = 252;
const RIGHT_PANEL_MAX_WIDTH = 720;
const RIGHT_PANEL_COMPACT_DEFAULT_WIDTH = 276;
const RIGHT_PANEL_COMPACT_NARROW_DEFAULT_WIDTH = 252;
const RIGHT_PANEL_WIDE_DEFAULT_WIDTH = 390;
const RIGHT_PANEL_WIDE_NARROW_DEFAULT_WIDTH = 330;
const DOCUMENT_MIN_MAIN_WIDTH = 260;
const DOCUMENT_SPLIT_MIN_MAIN_WIDTH = 460;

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

function getRightPanelMaxWidth(bodyWidth?: number, split = false): number {
  const containerWidth = bodyWidth && bodyWidth > 0 ? bodyWidth : window.innerWidth;
  const minMain = split ? DOCUMENT_SPLIT_MIN_MAIN_WIDTH : DOCUMENT_MIN_MAIN_WIDTH;
  return Math.max(
    RIGHT_PANEL_MIN_WIDTH,
    Math.min(RIGHT_PANEL_MAX_WIDTH, Math.floor(containerWidth - minMain))
  );
}

function getDefaultRightPanelWidth(mode: RightPanelSizeMode, viewportWidth = window.innerWidth): number {
  if (mode === "compact") {
    return viewportWidth <= 1080 ? RIGHT_PANEL_COMPACT_NARROW_DEFAULT_WIDTH : RIGHT_PANEL_COMPACT_DEFAULT_WIDTH;
  }
  return viewportWidth <= 1080 ? RIGHT_PANEL_WIDE_NARROW_DEFAULT_WIDTH : RIGHT_PANEL_WIDE_DEFAULT_WIDTH;
}

function clampRightPanelWidth(width: number, bodyWidth?: number, split = false): number {
  const max = getRightPanelMaxWidth(bodyWidth, split);
  return Math.round(Math.min(max, Math.max(RIGHT_PANEL_MIN_WIDTH, width)));
}

function loadSavedRightPanelWidths(): SavedRightPanelWidths {
  try {
    const raw = window.localStorage.getItem(RIGHT_PANEL_WIDTH_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const result: SavedRightPanelWidths = {};
    for (const key of ["compact", "wide"] as const) {
      const val = Number((parsed as Record<string, unknown>)[key]);
      if (Number.isFinite(val)) {
        result[key] = Math.round(Math.min(RIGHT_PANEL_MAX_WIDTH, Math.max(RIGHT_PANEL_MIN_WIDTH, val)));
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveRightPanelWidths(widths: SavedRightPanelWidths): void {
  try {
    if (widths.compact === undefined && widths.wide === undefined) {
      window.localStorage.removeItem(RIGHT_PANEL_WIDTH_STORAGE_KEY);
    } else {
      window.localStorage.setItem(RIGHT_PANEL_WIDTH_STORAGE_KEY, JSON.stringify(widths));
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
  if (!trimmed) return { path: "", error: "文件名不能为空" };
  if (trimmed.endsWith("/")) return { path: "", error: "请输入具体文件名，不能以目录结尾" };
  if (trimmed.startsWith("/")) return { path: "", error: "请使用相对路径，不能以 / 开头" };
  const parts = trimmed.split("/");
  const stack: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return { path: "", error: "路径不能包含 .." };
    stack.push(seg);
  }
  if (stack.length === 0) return { path: "", error: "请输入有效的文件名" };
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
  if (!trimmed) return { path: "", error: "文件夹名不能为空" };
  if (trimmed.startsWith("/")) return { path: "", error: "请使用相对路径，不能以 / 开头" };
  const parts = trimmed.split("/");
  const stack: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return { path: "", error: "路径不能包含 .." };
    stack.push(seg);
  }
  if (stack.length === 0) return { path: "", error: "请输入有效的文件夹名" };
  return { path: stack.join("/"), error: null };
}

export function App() {
  const [bootstrapping, setBootstrapping] = useState(true);
  const [env, setEnv] = useState<EnvStatus | null>(null);
  const [recentRepos, setRecentRepos] = useState<RecentRepo[]>([]);
  const [repo, setRepo] = useState<RepoInfo | null>(null);
  const [tasks, setTasks] = useState<TaskInfo[]>([]);
  // The overview sits above the current document, preserving its editor and AI sessions.
  const [draftsExpanded, setDraftsExpanded] = useState(true);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [activeCtx, setDocumentContext] = useState<Exclude<ActiveContext, { kind: "worktrees" }>>({ kind: "main" });
  const setActiveCtx = useCallback((next: Exclude<ActiveContext, { kind: "worktrees" }>) => {
    setOverviewOpen(false);
    if (next.kind === "task") setDraftsExpanded(true);
    setDocumentContext(next);
  }, []);

  const [files, setFiles] = useState<FileNode[]>([]);
  const [splitState, setSplitState] = useState<SplitState>(() => initialSplitState());
  const splitStateRef = useRef(splitState);
  splitStateRef.current = splitState;
  const activeFile = activeFileOf(splitState);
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
  } | null>(null);

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => loadSavedSidebarOpen());
  const autoFoldedSidebarRef = useRef(false);
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(() => loadSavedSidebarWidth());
  const [resizingSidebar, setResizingSidebar] = useState(false);
  // The outline starts closed on narrow windows instead of squeezing the text.
  const [rightPanelWanted, setRightPanelOpen] = useState(() => window.innerWidth >= OUTLINE_AUTO_OPEN_WIDTH);
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>("outline");
  const [rightPanelWidths, setRightPanelWidths] = useState<SavedRightPanelWidths>(() =>
    loadSavedRightPanelWidths()
  );
  const [resizingRightPanel, setResizingRightPanel] = useState(false);
  const [runningTaskIds, setRunningTaskIds] = useState<string[]>([]);
  const [agentSessions, setAgentSessions] = useState<AgentSession[]>([]);
  // Selected conversation per draft (`task:<id>`) or main version (`main`), so each draft remembers its own
  const [sessionByContext, setSessionByContext] = useState<Record<string, string>>({});
  const [runningSessionKeys, setRunningSessionKeys] = useState<string[]>([]);
  const [settings, setSettings] = useState<Settings>(() => loadSettings());
  const theme = settings.theme;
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
  const [defaultAppStatus, setDefaultAppStatus] = useState<DefaultAppStatus | null>(null);
  const [togglingDefaultApp, setTogglingDefaultApp] = useState(false);

  const [ingestJobs, setIngestJobs] = useState<InboxJob[]>([]);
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
  const rightPanelResizerRef = useRef<HTMLDivElement | null>(null);
  const rightPanelDragRef = useRef<{
    pointerId: number;
    mode: RightPanelSizeMode;
    startX: number;
    startWidth: number;
    latestWidth: number;
    moved: boolean;
  } | null>(null);

  const notify = useCallback<Notify>((msg, level = "info") => {
    noticeIdRef.current += 1;
    const notice = toNotice(msg, level, noticeIdRef.current);
    setNotices((prev) => pushNotice(prev, notice));
  }, []);
  const dismissNotice = useCallback((id: number) => {
    setNotices((prev) => prev.filter((n) => n.id !== id));
  }, []);

  // Theme application
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "auto") {
      root.removeAttribute("data-theme");
    } else {
      root.setAttribute("data-theme", theme);
    }
  }, [theme]);

  // Body text size and width from 显示设置, shared by the reader and the editor.
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--prose-size", PROSE_SIZE_VALUE[settings.proseSize]);
    root.style.setProperty("--prose-measure", PROSE_WIDTH_VALUE[settings.proseWidth]);
  }, [settings.proseSize, settings.proseWidth]);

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
  const activeCtxKindRef = useRef(activeCtx.kind);
  activeCtxKindRef.current = activeCtx.kind;

  const [bookmarkVersion, setBookmarkVersion] = useState(0);
  const [bookmarksOpen, setBookmarksOpen] = useState(true);
  const bookmarks = useMemo(() => reading.bookmarks(activeRootDir), [activeRootDir, bookmarkVersion]);
  const bookmarked = bookmarks.includes(activeFile);
  function toggleBookmark(path: string) {
    if (!bookmarks.includes(path)) setBookmarksOpen(true);
    reading.toggle(activeRootDir, path);
    setBookmarkVersion(v => v + 1);
  }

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
      title: `主分支 (${mainBranchName})`,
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
  const activeSnapshot = paneSnapshots[activePaneSide];
  const outline = activeSnapshot.outline;
  const outlineMode = activeSnapshot.outlineMode;
  const outlineEmptyHint = activeSnapshot.outlineEmptyHint;
  const outlineAvailable = activeSnapshot.outlineAvailable;
  const markdownPath = activeSnapshot.markdownPath;
  const activeOutlineId = activeSnapshot.activeOutlineId;
  const saveState = activeSnapshot.saveState;
  const annotationProps = activeSnapshot.annotationProps;
  const [aiSelection, setAISelection] = useState<{ text: string }>();
  useEffect(() => { setAISelection(undefined); }, [activeRootDir, activeFile, activePaneSide]);
  const rightPanelOpen = (rightPanelTab !== "notes" || !!markdownPath) && rightPanelWanted && (rightPanelTab !== "outline" || outlineAvailable);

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
    setNotices((prev) => prev.filter((notice) => !notice.message.startsWith("保存失败：")));
  }, []);

  const statusSeq = useRef(0);
  const refreshMainBranchStatus = useCallback(async (repoPath: string) => {
    if (!repoPath) return null;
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

  // Refresh tasks list (and main-branch status so external edits are picked up immediately)
  const refreshTasks = useCallback(async (repoPath: string) => {
    try {
      const [list] = await Promise.all([
        AppService.listTasks(repoPath),
        refreshMainBranchStatus(repoPath),
      ]);
      setTasks(list ?? []);
      return list ?? [];
    } catch {
      return [];
    }
  }, [refreshMainBranchStatus]);

  // Refresh local Agent CLI sessions (agy / claude / codex) associated with repoPath & its worktrees
  const refreshSessions = useCallback(async (repoPath: string) => {
    if (!repoPath) return [];
    try {
      const list = await AppService.listAgentSessions(repoPath);
      setAgentSessions(list ?? []);
      return list ?? [];
    } catch {
      return [];
    }
  }, []);

  // Refresh full Worktree lifecycle report (fast local pass or remote batch PR sync)
  const refreshWorktreeStatuses = useCallback(async (repoPath: string, refreshRemote: boolean) => {
    if (!repoPath) return null;
    if (refreshRemote) {
      setRefreshingWorktreesRemote(true);
    } else {
      setLoadingWorktrees(true);
    }
    try {
      const rep = await AppService.getWorktreeStatuses(repoPath, refreshRemote);
      setWorktreeReport(rep ?? null);
      return rep ?? null;
    } catch {
      return null;
    } finally {
      if (refreshRemote) {
        setRefreshingWorktreesRemote(false);
      } else {
        setLoadingWorktrees(false);
      }
    }
  }, []);

  // Load file tree when active root changes
  const refreshTree = useCallback(
    async (rootDir: string, preferredFile?: string) => {
      if (!rootDir) return;
      try {
        const tree = await AppService.listFiles(rootDir);
        const list = tree ?? [];
        setFiles(list);
        const fallback = findFirstMarkdown(list);
        setSplitState((prev) =>
          reconcileSplitWithTree(prev, (p) => treeContainsPath(list, p), fallback, preferredFile)
        );
      } catch (err) {
        notify(`读取目录失败：${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
    [notify]
  );

  const reloadOpenPanes = useCallback(async () => {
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
      if (!(await (getPaneRef(targetSide)?.flushSave() ?? Promise.resolve(true)))) return;
      schedulePaneLink(targetSide, linkTarget);
      setSplitState((prev) => selectFileInActivePane(prev, relPath));
    },
    [getPaneRef, schedulePaneLink]
  );

  const navigatePaneFile = useCallback(
    async (side: PaneSide, relPath: string, linkTarget?: { line?: number; fragment?: string }) => {
      setOverviewOpen(false);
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

  const handleOpenInSide = useCallback(
    async (relPath: string, side: PaneSide) => {
      if (!relPath) return;
      setOverviewOpen(false);
      const wasSplit = splitStateRef.current.split;
      if (!(await flushSave())) return;
      if (!wasSplit && window.innerWidth < 1200 && rightPanelOpen && rightPanelTab === "outline") {
        setRightPanelOpen(false);
      }
      setSplitState((prev) => dropFileOnSide(prev, relPath, side));
    },
    [flushSave, rightPanelOpen, rightPanelTab]
  );

  const handleToggleSplit = useCallback(async () => {
    setOverviewOpen(false);
    const wasSplit = splitStateRef.current.split;
    if (wasSplit) {
      if (!(await flushSave())) return;
    } else if (window.innerWidth < 1200 && rightPanelOpen && rightPanelTab === "outline") {
      setRightPanelOpen(false);
    }
    setSplitState((prev) => toggleSplitMode(prev));
  }, [flushSave, rightPanelOpen, rightPanelTab]);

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
      autoFoldedSidebarRef.current = false;
      setSidebarOpen(true);
      saveSidebarOpen(true);
      setInlineCreate({ kind, parentDir: cleanDir });
    },
    [repo]
  );

  // Cancel any active inline tree input if the workspace root changes manually
  useEffect(() => {
    setInlineCreate(null);
  }, [activeRootDir]);

  const toggleSidebarManual = useCallback(() => {
    autoFoldedSidebarRef.current = false;
    setSidebarOpen((prev) => {
      const next = !prev;
      saveSidebarOpen(next);
      return next;
    });
  }, []);

  // Show a right-panel tab (never toggles). AI / merge are wide, so on narrow windows the
  // sidebar auto-folds to keep the document readable, and restores when the panel closes.
  const revealRightTab = useCallback((tab: RightPanelTab) => {
    setRightPanelTab(tab);
    setRightPanelOpen(true);
    if (window.innerWidth < ((tab === "outline" || tab === "notes") ? 940 : NARROW_SHELL_WIDTH)) {
      setSidebarOpen((prev) => {
        if (prev) autoFoldedSidebarRef.current = true;
        return false;
      });
    }
  }, []);

  const handlePaneAISelection = useCallback(
    (side: PaneSide, filePath: string, text: string) => {
      setSplitState((prev) => (prev.split && prev.activePane !== side ? { ...prev, activePane: side } : prev));
      setAISelection({ text: `文件：${filePath}\n${text}` });
      revealRightTab("ai");
    },
    [revealRightTab]
  );

  // Global keyboard shortcuts (Cmd+K search, Cmd+N new file, Cmd+\ sidebar, Cmd+Shift+\ split view, Cmd+I AI Edit panel, Cmd+Shift+G worktree tracker, Cmd+W hide window on macOS)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (repo) setSearchOpen(true);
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
        toggleSidebarManual();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "i") {
        e.preventDefault();
        if (repo) {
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
  }, [activeCtx, overviewOpen, activeFile, flushSave, handleToggleSplit, repo, revealRightTab, startInlineCreate, switchContext, toggleSidebarManual]);

  const openRightTab = (tab: RightPanelTab) => {
    if (rightPanelOpen && rightPanelTab === tab) {
      setRightPanelOpen(false);
    } else {
      revealRightTab(tab);
    }
  };

  // Restore a sidebar that Iris auto-folded once the right panel closes.
  useEffect(() => {
    if (!rightPanelWanted && autoFoldedSidebarRef.current) {
      autoFoldedSidebarRef.current = false;
      setSidebarOpen(true);
    }
  }, [rightPanelWanted]);

  useEffect(() => {
    if (overviewOpen) return;
    const onResize = () => {
      const threshold = rightPanelTab === "outline" || rightPanelTab === "notes" ? 940 : NARROW_SHELL_WIDTH;
      if (rightPanelOpen && window.innerWidth < threshold) {
        setSidebarOpen((prev) => {
          if (prev) autoFoldedSidebarRef.current = true;
          return false;
        });
      } else if (autoFoldedSidebarRef.current && window.innerWidth >= threshold) {
        autoFoldedSidebarRef.current = false;
        setSidebarOpen(true);
      }
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [overviewOpen, rightPanelOpen, rightPanelTab]);

  const handleJumpHeading = useCallback(
    (heading: OutlineHeading) => {
      getActivePaneRef()?.scrollToHeading(heading);
    },
    [getActivePaneRef]
  );

  // Background remote sync (non-blocking after instant local open)
  const runBackgroundSync = useCallback(
    async (repoPath: string, silent = false) => {
      setSyncing(true);
      try {
        const synced = await AppService.syncRepo(repoPath);
        setRepo((cur) => (cur && cur.path === synced.path ? synced : cur));
        const updatedTasks = await AppService.reconcileTasks(repoPath);
        setTasks(updatedTasks ?? []);
        void refreshMainBranchStatus(repoPath);
        if (synced.lastSync.updated && currentFile.current.activeRootDir === synced.path) {
          await refreshTree(synced.path);
          if (currentFile.current.activeRootDir === synced.path) {
            await reloadOpenPanes();
          }
          notify(`已同步：${synced.lastSync.message}`);
        } else if (!silent) {
          notify(synced.lastSync.message || "已是最新版本");
        }
      } catch (err) {
        if (!silent) {
          notify(`同步失败：${err instanceof Error ? err.message : String(err)}`, "error");
        }
      } finally {
        setSyncing(false);
      }
    },
    [notify, refreshTree, refreshMainBranchStatus, reloadOpenPanes]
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
      if (!silent) {
        setOpeningTarget(options?.sourceKey ?? dir);
      }
      try {
        const info = await AppService.openRepo(dir);
        if (openSeqRef.current !== seq) return false;

        const saved = loadSavedRepoSession(info.path);
        const taskList = info.isGitRepo
          ? (await AppService.listTasks(info.path).catch(() => [])) ?? []
          : [];
        if (openSeqRef.current !== seq) return false;

        const initialFile = options?.initialFile?.trim() || "";
        const restoredTaskId =
          !initialFile && saved?.taskId && taskList.some((t) => t.id === saved.taskId)
            ? saved.taskId
            : null;

        setTasks(taskList);
        setRepo(info);
        setWorktreeReport(null);
        if (initialFile) {
          setOverviewOpen(false);
          setActiveCtx({ kind: "main" });
          setSplitState(initialSplitState(initialFile));
        } else {
          setActiveCtx(restoredTaskId ? { kind: "task", taskId: restoredTaskId } : { kind: "main" });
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
        setSessionByContext({});
        setAgentSessions([]);
        setOpeningTarget(null);

        void AppService.getRecentRepos().then((r) => setRecentRepos(r ?? [])).catch(() => {});
        void refreshSessions(info.path);
        if (info.isGitRepo) {
          void refreshWorktreeStatuses(info.path, false);
        }

        if (info.isGitRepo) {
          if (info.hasRemote) {
            void runBackgroundSync(info.path, true);
          } else if (!silent) {
            notify(`已打开知识库「${info.name}」`);
          }
        } else if (!silent) {
          notify(`已打开文件夹「${info.name}」。初始化 Git 后即可创建草稿、使用 AI 修改`);
        }
        return true;
      } catch (err) {
        if (openSeqRef.current !== seq) return false;
        setOpeningTarget(null);
        if (!silent) {
          notify(`无法打开文件夹：${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return false;
      }
    },
    [notify, refreshSessions, refreshWorktreeStatuses, runBackgroundSync]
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
            notify(`一次打开一个文件，已定位到「${splitPath(firstPath).name}」`);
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
              notify(`无法打开文件：${err instanceof Error ? err.message : String(err)}`, "error");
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
        setSidebarOpen(true);
        setInlineCreate(pendingCreate);
        notify(
          `已初始化 Git 仓库「${initialized.name}」，请在左侧目录输入${
            pendingCreate.kind === "folder" ? "文件夹名" : "文件名"
          }`
        );
      } else {
        notify(`已初始化 Git 仓库「${initialized.name}」，可以编辑主分支或新建草稿`);
      }
    } catch (err) {
      notify(`初始化 Git 失败：${err instanceof Error ? err.message : String(err)}`, "error");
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
      notify(`选择目录失败：${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleSwitchToRecentRepo = (path: string) => {
    if (openingTarget || path === repo?.path) return;
    void flushSave().then((ok) => { if (ok) void handleOpenRepoPath(path); });
  };

  const handleCloseRepo = () => {
    openSeqRef.current += 1;
    void flushSave().then((ok) => {
      if (!ok) return;
      setSessionByContext({});
      setAgentSessions([]);
      setNotices([]);
      setWorktreeReport(null);
      setRepo(null);
    });
  };

  const handleOpenDemo = async () => {
    if (openingTarget) return;
    const seq = ++openSeqRef.current;
    setOpeningTarget("__demo__");
    try {
      const info = await AppService.createDemoRepo();
      if (openSeqRef.current !== seq) return;
      const taskList = (await AppService.listTasks(info.path).catch(() => [])) ?? [];
      if (openSeqRef.current !== seq) return;
      setTasks(taskList);
      setRepo(info);
      setWorktreeReport(null);
      setActiveCtx({ kind: "main" });
      setSplitState(initialSplitState(""));
      setSessionByContext({});
      setAgentSessions([]);
      setOpeningTarget(null);
      void refreshSessions(info.path);
      void refreshWorktreeStatuses(info.path, false);
      void AppService.getRecentRepos().then((r) => setRecentRepos(r ?? [])).catch(() => {});
      notify("已打开示例知识库。双击 Markdown 正文即可编辑，修改会自动保存到本地主分支。");
    } catch (err) {
      if (openSeqRef.current !== seq) return;
      setOpeningTarget(null);
      notify(`创建示例库失败：${err instanceof Error ? err.message : String(err)}`, "error");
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
      notify("已刷新文件和对话");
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
      const suggested = activeFile ? `编辑 ${fileBaseName(activeFile)}` : "新建草稿";
      const created = await AppService.createTask(repo.path, suggested);
      await refreshTasks(repo.path);
      if (!(await flushSave())) return;
      schedulePaneScroll("left", leftRatio);
      if (splitStateRef.current.split) schedulePaneScroll("right", rightRatio);
      setActiveCtx({ kind: "task", taskId: created.id });
      notify(`已新建独立草稿「${created.title}」`);
    } catch (err) {
      notify(`创建草稿失败：${err instanceof Error ? err.message : String(err)}`, "error");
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
      const suggested = activeFile ? `AI 修改 ${fileBaseName(activeFile)}` : "AI 协作草稿";
      const created = await AppService.createTask(repo.path, suggested);
      await refreshTasks(repo.path);
      if (!(await flushSave())) return null;
      schedulePaneScroll("left", leftRatio);
      if (splitStateRef.current.split) schedulePaneScroll("right", rightRatio);
      setActiveCtx({ kind: "task", taskId: created.id });
      notify(`已自动新建独立草稿「${created.title}」，正在调起 AI 修改`);
      return created;
    } catch (err) {
      notify(`创建草稿失败：${err instanceof Error ? err.message : String(err)}`, "error");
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
      notify(`已创建独立草稿「${created.title}」`);
    } catch (err) {
      notify(`创建草稿失败：${err instanceof Error ? err.message : String(err)}`, "error");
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
      const suggested = activeFile ? `主分支转出：${fileBaseName(activeFile)}` : "从主分支转出的草稿";
      const created = await AppService.moveMainChangesToDraft(repo.path, suggested);
      await refreshTasks(repo.path);
      void refreshWorktreeStatuses(repo.path, false);
      schedulePaneScroll("left", leftRatio);
      if (splitStateRef.current.split) schedulePaneScroll("right", rightRatio);
      setActiveCtx({ kind: "task", taskId: created.id });
      notify(`已将主分支改动迁移到独立草稿「${created.title}」，主分支已恢复干净`, "success");
    } catch (err) {
      notify(`转为草稿失败：${err instanceof Error ? err.message : String(err)}`, "error");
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
      notify(`已撤销主分支（${mainBranchName}）上的全部未提交改动`, "success");
    } catch (err) {
      notify(`撤销改动失败：${err instanceof Error ? err.message : String(err)}`, "error");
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
        notify(`AI 已完成主分支（${mainBranchName}）修改，请检查改动后再提交`);
        return;
      }
      const t = latestTasks.find((item) => item.id === taskId);
      if (t && activeCtx.kind === "task" && activeCtx.taskId === taskId) {
        await refreshTree(t.worktreePath);
        await reloadOpenPanes();
      }
      // Inbox runs report their own outcome (see the inbox agent log listener).
      if (!ingestTaskIdsRef.current.has(taskId)) {
        notify("AI 修改已完成，已自动刷新文档内容");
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
      notify("AI 已回复");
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
          throw new Error(`「${targetPath}」已存在`);
        }
        if (kind === "folder" && (treeContainsDir(files, targetPath) || treeContainsPath(files, targetPath))) {
          throw new Error(`「${targetPath}」已存在`);
        }
      }

      let autoCreatedTask: TaskInfo | null = null;
      try {
        if (!(await flushSave())) throw new Error("请先保存当前文件");

        let targetTask: TaskInfo | null = isEditableTask ? activeTask : null;
        let targetDir = editRoot;
        if (!targetDir) {
          const draftTitle =
            kind === "folder"
              ? `新建目录 ${targetPath.split("/").pop() ?? targetPath}`
              : `新建 ${fileBaseName(targetPath)}`;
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
            notify(`已自动新建独立草稿「${targetTask.title}」并创建文件夹「${createdDir}」`);
          } else {
            await refreshTree(targetDir);
            notify(isEditableMain ? `已在主分支中新建文件夹「${createdDir}」` : `已新建文件夹「${createdDir}」`);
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
          notify(`已自动新建独立草稿「${targetTask.title}」并创建「${createdPath}」`);
        } else {
          await refreshTree(targetDir, createdPath);
          setSplitState((prev) => selectFileInActivePane(prev, createdPath));
          notify(isEditableMain ? `已在主分支中新建「${createdPath}」` : `已在当前草稿中新建「${createdPath}」`);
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
        notify(`未找到双链文档 [[${target}]]`);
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
        notify(`打开链接失败：${err instanceof Error ? err.message : String(err)}`, "error");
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
          notify(`已在 Finder 中显示目录「${resolved.path}」`);
          return;
        }
        const linkTarget = { line: resolved.line, fragment: resolved.fragment };
        if (side) await navigatePaneFile(side, resolved.path, linkTarget);
        else await switchFile(resolved.path, linkTarget);
      } catch (err) {
        notify(err instanceof Error ? err.message : `未找到项目内文件：${rawHref}`, "warning");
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
        notify("没有找到这份草稿，已刷新状态", "warning");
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

      if (next.status === "ready" && prev === "downloading") {
        const tag = next.latestVersion
          ? next.latestVersion.startsWith("v")
            ? next.latestVersion
            : `v${next.latestVersion}`
          : "新版本";
        notify(`Iris ${tag} 已下载。点「重启更新」立即生效，或下次退出时自动更新`);
        return;
      }

      if (next.status === "error" && prev === "downloading") {
        notify(`更新下载失败：${next.error || "请检查网络后重试"}`, "error");
        return;
      }

      if (next.manualCheck) {
        if (next.status === "idle") {
          const cur = next.currentVersion ? `（v${next.currentVersion.replace(/^v/, "")}）` : "";
          notify(`当前已是最新版本${cur}`);
        } else if (next.status === "disabled") {
          if (next.disabledReason === "readonly_location") {
            notify("请先将 Iris 拖入「应用程序」文件夹以启用自动更新");
          } else if (next.disabledReason === "dev_build") {
            notify("当前为开发模式，不支持应用内自动更新");
          } else {
            notify("当前构建未启用自动更新通道");
          }
        } else if (next.status === "error") {
          notify(`检查更新失败：${next.error || "请稍后重试"}`, "error");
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
            notify("已将 Iris 设为默认文件打开应用");
          }
        } else {
          const st = await AppService.restoreDefaultMarkdownApp();
          setDefaultAppStatus(st);
          if (!st.isDefault) {
            notify("已恢复此前的默认打开方式");
          }
        }
      } catch (err) {
        refreshDefaultAppStatus();
        notify(`切换默认应用失败：${err instanceof Error ? err.message : String(err)}`, "error");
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
        notify(`设置默认应用失败：${ev.error}`, "error");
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
        notify(`无法打开文件：${err instanceof Error ? err.message : String(err)}`, "error");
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
          notify(`「${target.name}」在正式版里，已切换到正式版查看`);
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
    try {
      await AppService.startUpdateDownload();
    } catch (err) {
      notify(`无法开始下载更新：${err instanceof Error ? err.message : String(err)}`, "error");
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
        notify("预览模式：已模拟重启并完成更新");
        setRelaunchingUpdate(false);
      }
    } catch (err) {
      setRelaunchingUpdate(false);
      notify(`重启更新失败：${err instanceof Error ? err.message : String(err)}`, "error");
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
      const skipped = res.skipped.length > 0 ? `（${res.skipped.length} 项无法读取已跳过）` : "";
      notify(`已交给 ${runner} 整理，结果会放进草稿「${res.task.title}」${skipped}`);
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
        notify("这份整理草稿已不存在（可能已合并或清理）", "warning");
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
      if (!repo || paths.length === 0) return;
      const first = paths[0]!;
      const target = resolveDroppedFile(first, activeRootDir, repo.path);
      // Dot-folders like .github show in the file tree, so only what the tree never lists opens in the preview dialog.
      const hidden = (rel: string) =>
        rel.split("/").some((seg) => seg === ".git" || seg === ".iris-inbox" || seg === "node_modules");
      if (paths.length > 1) {
        notify(`一次只能查看一个文件，已打开「${splitPath(first).name}」；想一起整理可拖到右侧或侧栏「导入资料」按钮`);
      }
      if (target.kind === "external" || hidden(target.rel)) {
        setPreviewPath(first);
        return;
      }
      const root = target.kind === "active" ? activeRootDir : repo.path;
      try {
        const st = await AppService.statFile(root, target.rel);
        if (st.isDir) {
          notify(`「${target.rel}」是当前项目里的文件夹，可以在左侧文件树中展开`);
          return;
        }
      } catch (err) {
        notify(`无法打开：${err instanceof Error ? err.message : String(err)}`, "error");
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
        notify(`「${splitPath(first).name}」在正式版里，已切换到正式版查看`);
      }
    },
    [activeCtx.kind, activeRootDir, notify, repo, switchContext, switchFile]
  );

  const dropRouterRef = useRef<(paths: string[], x: number, y: number) => void>(() => {});
  dropRouterRef.current = (paths, x, y) => {
    const picked = lastDropZoneRef.current;
    lastDropZoneRef.current = null;
    if (!repo || paths.length === 0) return;
    const inbox = inboxRef.current;
    const action = decideDropAction({
      sheetOpen: Boolean(inbox?.isOpen()),
      zone: picked?.zone ?? null,
      zoneAgeMs: picked ? Date.now() - picked.at : Infinity,
      onInboxTarget: isInInboxDropZone(document.elementFromPoint(x, y)),
    });
    if (action === "import" && inbox) {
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
      else notify("浏览器预览模式拿不到本地文件路径，无法查看；在 Iris 桌面版里可以", "warning");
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
        const name = title || t?.title || "收件整理";
        if (status === "done") {
          ctx.notify(`「${name}」整理完成，可在左侧「草稿」或「导入资料」查看结果`, "success");
        } else if (status === "error") {
          ctx.notify(`「${name}」整理出错，原始文件已放进草稿的 inbox/ 目录`, "error");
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
      notify("已合并到正式版", "success");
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
      notify("草稿已清理，正式版已同步到最新");
    } catch (err) {
      notify(`归档清理失败：${err instanceof Error ? err.message : String(err)}`, "error");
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

  const rightPanelSizeMode: RightPanelSizeMode = (rightPanelTab === "outline" || rightPanelTab === "notes") ? "compact" : "wide";
  const activeRightPanelWidth = rightPanelWidths[rightPanelSizeMode] ?? null;

  const commitRightPanelWidth = useCallback((mode: RightPanelSizeMode, next: number | null) => {
    const bodyEl = documentBodyRef.current;
    const bodyWidth = bodyEl?.getBoundingClientRect().width;
    if (next === null) {
      bodyEl?.style.removeProperty("--right-panel-width");
      setRightPanelWidths((prev) => {
        const updated: SavedRightPanelWidths = { ...prev };
        delete updated[mode];
        saveRightPanelWidths(updated);
        return updated;
      });
      return;
    }
    const clamped = clampRightPanelWidth(next, bodyWidth, splitStateRef.current.split);
    bodyEl?.style.setProperty("--right-panel-width", `${clamped}px`);
    setRightPanelWidths((prev) => {
      const updated: SavedRightPanelWidths = { ...prev, [mode]: clamped };
      saveRightPanelWidths(updated);
      return updated;
    });
  }, []);

  const handleRightPanelResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !rightPanelOpen) return;
      e.preventDefault();
      const bodyWidth = documentBodyRef.current?.getBoundingClientRect().width;
      const measured =
        rightPanelRef.current?.getBoundingClientRect().width ??
        activeRightPanelWidth ??
        getDefaultRightPanelWidth(rightPanelSizeMode);
      const startWidth = clampRightPanelWidth(measured, bodyWidth, splitStateRef.current.split);
      rightPanelDragRef.current = {
        pointerId: e.pointerId,
        mode: rightPanelSizeMode,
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
    [activeRightPanelWidth, rightPanelOpen, rightPanelSizeMode]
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
      if (cancelled) {
        const saved = rightPanelWidths[drag.mode] ?? null;
        if (saved === null) {
          documentBodyRef.current?.style.removeProperty("--right-panel-width");
        } else {
          documentBodyRef.current?.style.setProperty("--right-panel-width", `${saved}px`);
        }
        return;
      }
      if (drag.moved) {
        commitRightPanelWidth(drag.mode, drag.latestWidth);
      }
    },
    [commitRightPanelWidth, rightPanelWidths]
  );

  const handleRightPanelResizeDoubleClick = useCallback(() => {
    commitRightPanelWidth(rightPanelSizeMode, null);
  }, [commitRightPanelWidth, rightPanelSizeMode]);

  const handleRightPanelResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? 48 : 16;
      const bodyWidth = documentBodyRef.current?.getBoundingClientRect().width;
      const measured =
        rightPanelRef.current?.getBoundingClientRect().width ??
        activeRightPanelWidth ??
        getDefaultRightPanelWidth(rightPanelSizeMode);
      const current = clampRightPanelWidth(measured, bodyWidth, splitStateRef.current.split);

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        commitRightPanelWidth(rightPanelSizeMode, current + step);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        commitRightPanelWidth(rightPanelSizeMode, current - step);
      } else if (e.key === "Home") {
        e.preventDefault();
        commitRightPanelWidth(rightPanelSizeMode, RIGHT_PANEL_MIN_WIDTH);
      } else if (e.key === "End") {
        e.preventDefault();
        commitRightPanelWidth(rightPanelSizeMode, getRightPanelMaxWidth(bodyWidth, splitStateRef.current.split));
      } else if (e.key === "Enter" || e.key === "0") {
        e.preventDefault();
        commitRightPanelWidth(rightPanelSizeMode, null);
      }
    },
    [activeRightPanelWidth, commitRightPanelWidth, rightPanelSizeMode]
  );

  // Keep right splitter ARIA bounds synced when the window is resized without re-rendering App
  useEffect(() => {
    const syncRightResizerAria = () => {
      const el = rightPanelResizerRef.current;
      if (!el || rightPanelDragRef.current) return;
      const bodyWidth = documentBodyRef.current?.getBoundingClientRect().width;
      const max = getRightPanelMaxWidth(bodyWidth, splitState.split);
      const current = clampRightPanelWidth(
        activeRightPanelWidth ?? getDefaultRightPanelWidth(rightPanelSizeMode, window.innerWidth),
        bodyWidth,
        splitState.split
      );
      el.setAttribute("aria-valuemax", String(max));
      el.setAttribute("aria-valuenow", String(current));
    };
    syncRightResizerAria();
    window.addEventListener("resize", syncRightResizerAria);
    return () => window.removeEventListener("resize", syncRightResizerAria);
  }, [activeRightPanelWidth, rightPanelOpen, rightPanelSizeMode, splitState.split]);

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

  const startInternalDrag = useCallback(
    (payload: InternalDragPayload, e: React.PointerEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      internalDragCleanupRef.current?.();

      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      let active = false;
      let latestHover: PaneSide | null = null;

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
        internalDragCleanupRef.current = null;
        document.documentElement.classList.remove("is-file-dragging");

        if (active) {
          setInternalDrag(null);
          window.addEventListener("click", suppressClick, { capture: true, once: true });
          window.setTimeout(() => {
            window.removeEventListener("click", suppressClick, true);
          }, 200);
          if (!cancelled && latestHover) {
            if (payload.kind === "tree-file") {
              void handleOpenInSide(payload.path, latestHover);
            } else if (payload.kind === "pane-header" && latestHover !== payload.fromSide) {
              void handleSwapPanes();
            }
          }
        }
      };

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (!active) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
          active = true;
          setOverviewOpen(false);
          document.documentElement.classList.add("is-file-dragging");
        }
        ev.preventDefault();
        const rect = splitStageRef.current?.getBoundingClientRect() ?? null;
        latestHover = resolveDropSide(
          ev.clientX,
          ev.clientY,
          rect,
          splitStateRef.current.split,
          splitRatioRef.current
        );
        setInternalDrag({
          payload,
          x: ev.clientX,
          y: ev.clientY,
          hoverSide: latestHover,
        });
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
    [handleOpenInSide, handleSwapPanes]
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
      const name = path ? path.split("/").pop() ?? path : side === "left" ? "左栏" : "右栏";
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
      activeRightPanelWidth !== null
        ? ({ "--right-panel-width": `${activeRightPanelWidth}px` } as React.CSSProperties)
        : undefined,
    [activeRightPanelWidth]
  );


  const searchScopeLabel = activeTask
    ? activeTask.owner === "user"
      ? `草稿「${activeTask.title}」`
      : `并行 Agent「${activeTask.title}」`
    : isGitRepo
    ? "知识库正式版"
    : "当前文件夹";

  // --- Bootstrapping (prevent welcome screen flash while restoring last session repo) ---
  if (bootstrapping && !repo) {
    return (
      <div className="welcome-screen" aria-busy="true">
        <div className="welcome-drag-strip" aria-hidden="true" />
        <div className="top-loading-bar" role="progressbar" aria-label="正在恢复上次会话" />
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
          有 {relaunchConfirmCount ?? 0} 个 AI 任务正在运行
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
            {relaunchingUpdate ? "正在重启…" : "仍然保存并重启"}
          </button>
          <button
            type="button"
            className="btn"
            disabled={relaunchingUpdate}
            onClick={() => setRelaunchConfirmCount(null)}
            data-autofocus=""
            autoFocus
          >
            暂不重启
          </button>
        </>
      }
    >
      <p style={{ margin: 0, lineHeight: 1.65 }}>
        现在重启会中断正在进行的 AI 修改或合并。可以先等任务结束再点<strong>「重启更新」</strong>；
        下次退出 Iris 时也会自动完成更新。
      </p>
    </NativeDialog>
  );

  // --- Welcome Screen ---
  if (!repo) {
    const readyAgents = [
      env?.agy.available ? "agy" : null,
      env?.claude.available ? "Claude" : null,
      env?.codex.available ? "Codex" : null,
    ].filter(Boolean);

    return (
      <div className="welcome-screen">
        <div className="welcome-drag-strip" aria-hidden="true" />
        <div className="welcome-top-actions">
          <UpdateButton
            state={updateState}
            relaunching={relaunchingUpdate}
            onDownload={() => void handleStartUpdateDownload()}
            onRelaunch={() => void handleRequestRelaunchUpdate()}
          />
          <SettingsMenu
            settings={settings}
            onChange={handleSettingsChange}
            defaultAppStatus={defaultAppStatus}
            togglingDefaultApp={togglingDefaultApp}
            onRefreshDefaultApp={refreshDefaultAppStatus}
            onToggleDefaultApp={(enable) => void handleToggleDefaultApp(enable)}
          />
        </div>
        {openingTarget ? <div className="top-loading-bar" role="progressbar" aria-label="正在打开知识库" /> : null}
        <div className="welcome-panel">
          <div>
            <div className="welcome-brand">
              <IrisLogo size={42} className="welcome-logo" />
              <h1 className="welcome-title">Iris</h1>
            </div>
            <p className="welcome-sub">
              打开文件夹开始阅读。小改动可以直接编辑主分支，也可以新建独立草稿，和 AI 一起修改后再合并。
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
                  正在打开文件夹…
                </>
              ) : (
                <>
                  <FolderOpen size={15} />
                  打开本地文件夹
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
                  正在准备示例库…
                </>
              ) : (
                <>
                  <Compass size={15} aria-hidden="true" />
                  打开示例知识库体验
                </>
              )}
            </button>
          </div>

          {recentRepos.length > 0 ? (
            <div className="recent-list">
              <div className="nav-section-header" style={{ paddingLeft: 0 }}>
                最近打开的知识库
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
                      {isOpeningThis ? "正在打开…" : r.path}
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
                  本机协作环境：{env.git.available ? "已就绪" : "缺少 Git"}
                  {readyAgents.length > 0 ? ` · 可用 AI：${readyAgents.join(" / ")}` : ""}
                </span>
              </summary>
              <div className="env-row">
                <span className={`env-pill ${env.git.available ? "ok" : ""}`}>
                  <CheckCircle2 size={12} /> Git {env.git.available ? "就绪" : "未安装"}
                </span>
                <span className={`env-pill ${env.ghAuth ? "ok" : ""}`}>
                  <GitPullRequest size={12} /> GitHub CLI{" "}
                  {env.ghAuth ? `已登录 ${env.ghUser || ""}` : env.gh.available ? "未登录" : "未安装"}
                </span>
                <span className={`env-pill ${env.agy.available ? "ok" : ""}`}>
                  <Orbit size={12} strokeWidth={1.9} aria-hidden="true" /> agy {env.agy.available ? "就绪" : "未检测"}
                </span>
                <span className={`env-pill ${env.claude.available ? "ok" : ""}`}>
                  <Asterisk size={12} strokeWidth={2} aria-hidden="true" /> Claude {env.claude.available ? "可用" : "未检测"}
                </span>
                <span className={`env-pill ${env.codex.available ? "ok" : ""}`}>
                  <SquareTerminal size={12} strokeWidth={1.9} aria-hidden="true" /> Codex {env.codex.available ? "可用" : "未检测"}
                </span>
              </div>
            </details>
          ) : null}
        </div>
        {relaunchConfirmDialog}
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
        <Toaster notices={notices} onDismiss={dismissNotice} />
      </div>
    );
  }

  const bodyGridClass = !rightPanelOpen
    ? "document-body"
    : rightPanelTab === "outline" || rightPanelTab === "notes"
    ? "document-body with-right-compact"
    : "document-body with-right-wide";

  const hasAnyRunningAgent = runningTaskIds.length > 0 || runningSessionKeys.length > 0;
  const runningIngestCount = ingestJobs.filter((j) => j.status === "running").length;

  // --- Main App Shell ---
  return (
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
          aria-label={openingTarget ? "正在打开知识库" : "正在后台同步云端"}
        />
      ) : null}
      {/* Persistent Sidebar Fold Toggle (single element, never redrawn on collapse) */}
      <button
        type="button"
        className="icon-btn sidebar-fold-btn no-drag"
        onClick={toggleSidebarManual}
        aria-label={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
        aria-expanded={sidebarOpen}
        title={sidebarOpen ? "收起侧边栏 (⌘\\)" : "展开侧边栏 (⌘\\)"}
      >
        <PanelLeft size={15} />
      </button>

      {/* Left Sidebar */}
      <aside
        ref={sidebarRef}
        className="sidebar"
        aria-label="知识库导航"
        aria-hidden={!sidebarOpen}
      >
        <div className="sidebar-inner">
          {/* Integrated macOS traffic-light strip */}
          <div className="sidebar-titlebar drag-region">
            <div className="sidebar-actions">
              <SettingsMenu
                settings={settings}
                onChange={handleSettingsChange}
                defaultAppStatus={defaultAppStatus}
                togglingDefaultApp={togglingDefaultApp}
                onRefreshDefaultApp={refreshDefaultAppStatus}
                onToggleDefaultApp={(enable) => void handleToggleDefaultApp(enable)}
              />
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

            <button
              type="button"
              className="search-trigger"
              onClick={() => setSearchOpen(true)}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <Search size={13} aria-hidden="true" />
                搜索文件…
              </span>
              <span className="kbd-hint">⌘K</span>
            </button>
          </div>

          <div className="sidebar-scroll scroller">
            {/* Primary Library View */}
            <div className="nav-section">
              <div className="nav-section-header">
                <span>工作区</span>
              </div>
              <button
                type="button"
                className={`nav-item ${!overviewOpen && activeCtx.kind === "main" ? "active" : ""}`}
                onClick={() => void switchContext({ kind: "main" }, true)}
              >
                {isGitRepo ? <GitBranch size={14} /> : <FolderOpen size={14} />}
                <span className="nav-item-label">{isGitRepo ? "主分支" : "浏览文件夹"}</span>
                {mainHasChanges || mainHasUnpushed ? (
                  <span className="count-pill warn">
                    {mainHasChanges ? `${mainBranchStatus?.changedFiles.length} 未提交` : `↑${mainBranchStatus?.unpushedCount} 待推送`}
                  </span>
                ) : isGitRepo ? (
                  <span className="count-pill readonly-pill">自动保存</span>
                ) : (
                  <span className="count-pill readonly-pill"><Lock size={10} />只读</span>
                )}
              </button>
              {isGitRepo && (
                <div className="nav-action-row">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-expanded={draftsExpanded}
                    aria-controls="recent-drafts"
                    aria-label={draftsExpanded ? "收起最近草稿" : "展开最近草稿"}
                    onClick={() => setDraftsExpanded((open) => !open)}
                  >
                    {draftsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>
                  <button
                    type="button"
                    className={`nav-item ${overviewOpen ? "active" : ""}`}
                    aria-current={overviewOpen ? "page" : undefined}
                    onClick={() => void switchContext({ kind: "worktrees" })}
                    title="查看全部草稿的进度、合并与清理状态 (⌘⇧G)"
                  >
                    <span className="nav-item-label">草稿总览</span>
                    <span className="count-pill">{worktreeReport?.items.length ?? tasks.length}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => setNewTaskOpen(true)}
                    title="新建草稿"
                    aria-label="新建草稿"
                  >
                    <Plus size={14} />
                  </button>
                </div>
              )}
              {!isGitRepo ? (
                <div className="sidebar-init-card">
                  <p>初始化 Git 后，就能创建草稿、使用 AI 修改。</p>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setInitGitOpen(true)}
                    disabled={initializingGit}
                  >
                    <GitBranch size={12} />
                    {initializingGit ? "正在初始化…" : "初始化 Git"}
                  </button>
                </div>
              ) : (
                <div id="recent-drafts" role="group" aria-label="最近草稿" hidden={!draftsExpanded}>
                  {sidebarDrafts.length === 0 ? (
                    <div style={{ padding: "4px 8px", fontSize: "12px", color: "var(--text-muted)" }}>
                      暂无活跃草稿
                    </div>
                  ) : (
                    sidebarDrafts.map((t) => {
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
                          title={`${t.title}${byAgent ? `\n由 ${creator} 创建，在 Iris 中只读` : ""}${
                            t.branch ? `\n分支：${t.branch}` : ""
                          }\n路径：${t.worktreePath}`}
                        >
                          <span className={`status-dot ${dotClass} ${isRunning ? "is-pulsing" : ""}`} />
                          <span className="nav-item-label">{t.title}</span>
                          {byAgent ? (
                            <span className={`agent-mini-tag ${activity ? `agent-${activity.latestAgent}` : ""}`}>
                              {creator}
                            </span>
                          ) : null}
                          {isRunning ? (
                            <span className="count-pill accent">AI 中</span>
                          ) : t.pr ? (
                            <span className="count-pill accent">#{t.pr.number}</span>
                          ) : t.changedFiles.length > 0 ? (
                            <span className="count-pill accent" title={`${t.changedFiles.length} 个改动`}>
                              {t.changedFiles.length}
                            </span>
                          ) : null}
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {bookmarks.length > 0 && (
              <section className="nav-section" aria-label="重要书签">
                <button className="nav-item" aria-expanded={bookmarksOpen}
                  onClick={() => setBookmarksOpen(open => !open)}>
                  {bookmarksOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <span className="nav-item-label">重要书签</span>
                  <span className="count-pill">{bookmarks.length}</span>
                </button>
                {bookmarksOpen && bookmarks.map(path => (
                  <div className="nav-action-row bookmark-row" key={path}>
                    <button className={`nav-item ${!overviewOpen && path === activeFile ? "active" : ""}`}
                      title={path} onClick={() => {
                        if (treeContainsPath(files, path)) handleSelectFileClick(path);
                        else notify(`文件已移动或删除：${path}`, "error");
                      }}>
                      <Bookmark size={13} fill="currentColor" aria-hidden="true" />
                      <span className="nav-item-label">
                        {fileBaseName(path)}
                        {path.includes("/") && <small>{path.slice(0, path.lastIndexOf("/"))}</small>}
                      </span>
                    </button>
                    <button className="icon-btn" aria-label={`移除书签 ${path}`} title="移除书签"
                      onClick={() => toggleBookmark(path)}>
                      <BookmarkMinus size={15} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </section>
            )}

            {/* File Tree */}
            <div className="nav-section" style={{ flex: 1 }}>
              <div className="nav-section-header file-tree-header">
                <span className="nav-item-label" title={activeTask?.title}>
                  {activeTask ? `文件 · ${activeTask.title}` : isGitRepo ? "文件 · 主分支" : "文件"}
                </span>
                <div className="file-tree-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => startInlineCreate("file", "")}
                    title={
                      !isGitRepo
                        ? "新建文件 (⌘N) · 需先初始化 Git"
                        : isEditableCurrent
                        ? "新建文件 (⌘N)"
                        : "新建文件 (⌘N) · 将自动创建草稿"
                    }
                    aria-label="新建文件"
                  >
                    <FilePlus2 size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => startInlineCreate("folder", "")}
                    title={
                      !isGitRepo
                        ? "新建文件夹 · 需先初始化 Git"
                        : isEditableCurrent
                        ? "新建文件夹"
                        : "新建文件夹 · 将自动创建草稿"
                    }
                    aria-label="新建文件夹"
                  >
                    <FolderPlus size={13} />
                  </button>
                  <button
                    type="button"
                    className={`icon-btn nav-section-btn ${inboxDropHover ? "is-drop-hover" : ""}`}
                    onClick={() => inboxRef.current?.open()}
                    title="导入资料：把文件、文件夹、链接或文字拖到这里（或在空白处 ⌘V），让 Agent 整理进项目"
                    aria-label="导入资料"
                    {...{ [INBOX_DROP_ZONE_ATTR]: "" }}
                    {...inboxButtonDropHandlers}
                  >
                    <Inbox size={13} />
                  </button>
                </div>
              </div>
              <FileTree
                nodes={files}
                activePath={activeFile}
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
              />
            </div>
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
      <main className="workspace-main">
        {sidebarOpen ? (
          <div
            ref={sidebarResizerRef}
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="调整左侧边栏宽度"
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={getSidebarMaxWidth()}
            aria-valuenow={clampSidebarWidth(sidebarWidth ?? getDefaultSidebarWidth())}
            className={`sidebar-resizer no-drag ${resizingSidebar ? "is-dragging" : ""}`}
            title="拖动调整侧边栏宽度（双击恢复默认）"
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
            {overviewOpen ? (
              <>
                <button type="button" className="icon-btn" onClick={() => setOverviewOpen(false)}
                  aria-label="返回文档" title={`返回 ${activeFile || "工作区"} (⌘⇧G)`}>
                  <ArrowLeft size={16} />
                </button>
                <div className="breadcrumb"><strong>草稿总览</strong></div>
              </>
            ) : (
              <>
                <span className={`mode-badge ${isEditableTask ? "task" : isExternalAgent ? "external" : isGitRepo ? "main" : "plain"}`}>
                  {isEditableTask ? "草稿" : isExternalAgent ? "Agent 草稿" : isGitRepo ? "主分支" : "本地文件夹"}
                </span>
                {activeFile && (
                  <button className={`icon-btn no-drag bookmark-toggle ${bookmarked ? "is-active" : ""}`}
                    aria-label="重要书签" aria-pressed={bookmarked}
                    title={bookmarked ? "移除重要书签" : "添加重要书签"}
                    onClick={() => toggleBookmark(activeFile)}>
                    <Bookmark size={16} fill={bookmarked ? "currentColor" : "none"} />
                    {bookmarked && <BookmarkMinus size={16} aria-hidden="true" />}
                  </button>
                )}
                <div className="breadcrumb" title={activeFile}>
                  <strong>{activeFile ? fileBaseName(activeFile) : "未打开文件"}</strong>
                  {activeFile.includes("/") && (
                    <span className="breadcrumb-folder">{activeFile.slice(0, activeFile.lastIndexOf("/"))}</span>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="topbar-right">
            {overviewOpen ? (
              <>
                {!sidebarOpen ? (
                  <>
                    <SettingsMenu
                      settings={settings}
                      onChange={handleSettingsChange}
                      defaultAppStatus={defaultAppStatus}
                      togglingDefaultApp={togglingDefaultApp}
                      onRefreshDefaultApp={refreshDefaultAppStatus}
                      onToggleDefaultApp={(enable) => void handleToggleDefaultApp(enable)}
                    />
                    <UpdateButton
                      compact
                      state={updateState}
                      relaunching={relaunchingUpdate}
                      onDownload={() => void handleStartUpdateDownload()}
                      onRelaunch={() => void handleRequestRelaunchUpdate()}
                    />
                  </>
                ) : null}
                <button
                  type="button"
                  className="btn"
                  disabled={loadingWorktrees || refreshingWorktreesRemote}
                  onClick={() => void handleRefreshWorktreesFromPage(true)}
                  title="重新扫描本地 Git 并批量同步 GitHub PR 状态"
                >
                  <RefreshCw
                    size={14}
                    className={loadingWorktrees || refreshingWorktreesRemote ? "icon-spin" : ""}
                    aria-hidden="true"
                  />
                  {refreshingWorktreesRemote ? "同步 PR 中…" : "刷新状态"}
                </button>
                {isGitRepo ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setNewTaskOpen(true)}
                  >
                    <Plus size={14} aria-hidden="true" />
                    新建草稿
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setInitGitOpen(true)}
                  >
                    <GitBranch size={14} aria-hidden="true" />
                    初始化 Git
                  </button>
                )}
              </>
            ) : (
              <>
                {activeSnapshot.canEditMarkdown && (
                  <button
                    type="button"
                    className={`btn btn-sm ${activeSnapshot.markdownEditing ? "btn-soft-active" : ""}`}
                    title={activeSnapshot.markdownEditing ? "保存并返回阅读" : "编辑 Markdown，也可双击正文"}
                    onClick={() => {
                      const pane = getActivePaneRef();
                      if (activeSnapshot.markdownEditing) void pane?.finishEdit();
                      else pane?.startEdit();
                    }}
                  >
                    {activeSnapshot.markdownEditing ? <BookOpen size={14} /> : <PencilLine size={14} />}
                    {activeSnapshot.markdownEditing ? "完成" : "编辑"}
                  </button>
                )}
                {saveState === "error" ? (
                  <button className="btn btn-sm btn-danger" onClick={() => void flushSave()}>保存失败，重试</button>
                ) : saveState !== "saved" ? (
                  <span className="save-label" role="status">{saveState === "saving" ? "保存中…" : "未保存"}</span>
                ) : null}

                {!sidebarOpen ? (
                  <>
                    <SettingsMenu
                      settings={settings}
                      onChange={handleSettingsChange}
                      defaultAppStatus={defaultAppStatus}
                      togglingDefaultApp={togglingDefaultApp}
                      onRefreshDefaultApp={refreshDefaultAppStatus}
                      onToggleDefaultApp={(enable) => void handleToggleDefaultApp(enable)}
                    />
                    <UpdateButton
                      compact
                      state={updateState}
                      relaunching={relaunchingUpdate}
                      onDownload={() => void handleStartUpdateDownload()}
                      onRelaunch={() => void handleRequestRelaunchUpdate()}
                    />
                  </>
                ) : null}

                {/* Importing is occasional, so it lives in the file area; the topbar only shows it while it runs */}
                {runningIngestCount > 0 || inboxOpen ? (
                  <button
                    type="button"
                    className="btn btn-soft-active"
                    onClick={() => inboxRef.current?.open()}
                    title={runningIngestCount > 0 ? "Agent 正在整理导入的资料，点击查看" : "导入资料"}
                  >
                    {runningIngestCount > 0 ? <span className="pulse-dot" aria-hidden="true" /> : <Inbox size={14} aria-hidden="true" />}
                    {runningIngestCount > 0 ? "整理中" : "导入资料"}
                  </button>
                ) : null}

                {/* Direct AI Edit Sidebar Launcher — uses soft active style so only 1 solid btn-primary exists */}
                <button
                  type="button"
                  className={`btn ${rightPanelOpen && rightPanelTab === "ai" ? "btn-soft-active" : ""}`}
                  onClick={() => openRightTab("ai")}
                  title={hasAnyRunningAgent ? "AI 正在修改，点击查看进度 (⌘I)" : "让 agy / Claude / Codex 修改当前文档 (⌘I)"}
                >
                  {hasAnyRunningAgent ? <span className="pulse-dot" aria-hidden="true" /> : <MessageSquareCode size={14} aria-hidden="true" />}
                  AI 修改
                </button>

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
                        正在初始化…
                      </>
                    ) : (
                      <>
                        <GitBranch size={14} />
                        初始化 Git
                      </>
                    )}
                  </button>
                ) : activeCtx.kind === "main" ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={handleNewDraft}
                    disabled={creatingTask || movingMainToDraft}
                    title="从已提交的版本新建独立草稿，不包含本地未提交的改动"
                  >
                    <GitBranch size={14} />
                    {creatingTask ? "创建中…" : "新建草稿"}
                  </button>
                ) : isEditableTask && activeTask ? (
                  // While the merge tab is open its own button is the primary action, so this one goes soft.
                  <button
                    type="button"
                    className={`btn ${rightPanelOpen && rightPanelTab === "submit" ? "btn-soft-active" : "btn-primary"}`}
                    onClick={async () => {
                      if (!(await flushSave())) return;
                      revealRightTab("submit");
                    }}
                  >
                    <GitMerge size={14} aria-hidden="true" />
                    {activeTask.status === "submitted" || activeTask.pr ? "合并进度" : "合并到正式版…"}
                  </button>
                ) : null}

                <button
                  type="button"
                  className={`icon-btn ${splitState.split ? "is-active" : ""}`}
                  onClick={() => void handleToggleSplit()}
                  title={
                    splitState.split
                      ? "退出两栏并排视图 (⌘⇧\\)"
                      : "开启两栏并排视图，也可拖动文件到左/右栏 (⌘⇧\\)"
                  }
                  aria-label={splitState.split ? "退出两栏视图" : "开启两栏视图"}
                  aria-pressed={splitState.split}
                >
                  <Columns2 size={16} />
                </button>

                <button
                  type="button"
                  className={`icon-btn ${rightPanelOpen && rightPanelTab === "outline" ? "is-active" : ""}`}
                  onClick={() => openRightTab("outline")}
                  disabled={!outlineAvailable}
                  title={outlineAvailable ? "大纲" : "这个文件没有大纲"}
                  aria-label={rightPanelOpen && rightPanelTab === "outline" ? "隐藏大纲" : "显示大纲"}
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
          style={overviewOpen ? { display: "none" } : undefined}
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
                    title={`打开草稿总览\n${activeTask.branch ? `分支：${activeTask.branch}\n` : ""}路径：${activeTask.worktreePath}`}
                  >
                    <GitBranch size={14} />
                    <span>{activeTask.title}</span>
                    <Layers size={13} aria-label="草稿总览" />
                  </button>
                  <span style={{ color: "var(--text-secondary)" }}>
                    {activeTask.changedFiles.length > 0
                      ? `${activeTask.changedFiles.length} 个文件有改动`
                      : "暂无改动"}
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
                    查看改动
                  </button>
                </div>
              </div>
            ) : activeCtx.kind === "main" && showMainInProgress ? (
              <div className={`context-banner ${mainAIRunning ? "main-warn" : "main-summary"}`}>
                <div className="context-banner-info" role="status">
                  <GitBranch size={14} aria-hidden="true" />
                  <strong className="branch-name" title={mainBranchName}>{mainBranchName}</strong>
                  {mainAIRunning ? "AI 正在修改主分支" : "自动保存到本地"}
                  {mainHasChanges && <span>{mainBranchStatus?.changedFiles.length} 个文件未提交</span>}
                  {mainHasUnpushed && <span>{mainBranchStatus?.unpushedCount} 个提交待推送</span>}
                </div>
                <div className="context-banner-actions">
                  {mainHasChanges && (
                    <button type="button" className="btn btn-sm" onClick={async () => {
                      if (await flushSave()) handleOpenDiffModal();
                    }}><FileDiff size={13} />查看改动</button>
                  )}
                  {mainHasChanges || mainHasUnpushed ? (
                    <button type="button" className={`btn btn-sm ${rightPanelOpen && rightPanelTab === "submit" ? "btn-soft-active" : "btn-primary"}`}
                      disabled={mainAIRunning} onClick={async () => {
                        if (await flushSave()) revealRightTab("submit");
                      }}>
                      <GitCommitHorizontal size={13} />{mainHasChanges ? "提交…" : "推送…"}
                    </button>
                  ) : <span>不会自动提交或推送</span>}
                </div>
              </div>
            ) : null}
          </div>
        </div>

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
          style={overviewOpen ? { ...documentBodyStyle, display: "none" } : documentBodyStyle}
        >
          <div
            ref={splitStageRef}
            className={`document-panes-stage ${splitState.split ? "is-split" : ""} ${
              resizingSplit ? "is-resizing-split" : ""
            }`}
          >
            <div
              ref={splitPanesRef}
              className={`split-panes ${splitState.split ? "is-split" : "is-single"} ${
                resizingSplit ? "is-resizing" : ""
              }`}
              style={
                splitState.split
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
                onAISelection={handlePaneAISelection}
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
                    aria-label="调整左右两栏宽度比例"
                    aria-valuemin={25}
                    aria-valuemax={75}
                    aria-valuenow={Math.round(splitRatio * 100)}
                    className={`split-pane-resizer no-drag ${resizingSplit ? "is-dragging" : ""}`}
                    title="拖动调整左右两栏比例（双击恢复对半）"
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
                    onAISelection={handlePaneAISelection}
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

            {internalDrag ? (
              <SplitDropOverlay
                drag={internalDrag.payload}
                hoverSide={internalDrag.hoverSide}
                pointer={{ x: internalDrag.x, y: internalDrag.y }}
                split={splitState.split}
                splitRatio={splitRatio}
                leftFile={splitState.leftFile}
                rightFile={splitState.rightFile}
              />
            ) : null}
          </div>

          {rightPanelOpen ? (
            <div
              ref={rightPanelResizerRef}
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="调整右侧边栏宽度"
              aria-valuemin={RIGHT_PANEL_MIN_WIDTH}
              aria-valuemax={getRightPanelMaxWidth(undefined, splitState.split)}
              aria-valuenow={clampRightPanelWidth(
                activeRightPanelWidth ?? getDefaultRightPanelWidth(rightPanelSizeMode),
                undefined,
                splitState.split
              )}
              className={`right-panel-resizer no-drag ${resizingRightPanel ? "is-dragging" : ""}`}
              title="拖动调整右侧边栏宽度（双击恢复默认）"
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
            annotationProps={annotationProps}
            aiSelection={aiSelection}
            open={rightPanelOpen}
            tab={rightPanelTab}
            panelRef={rightPanelRef}
            onTabChange={revealRightTab}
            outlineAvailable={outlineAvailable}
            onClose={handleCloseRightPanel}
            repoPath={repo.path}
            isGitRepo={isGitRepo}
            onRequestInitGit={handleRequestInitGit}
            activeTask={activeTask}
            userTasks={userTasks}
            activeFile={activeFile}
            outline={outline}
            outlineMode={outlineMode}
            outlineEmptyHint={outlineEmptyHint}
            activeOutlineId={activeOutlineId}
            env={env}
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
          />
        </div>
      </main>

      {fileDragging && !inboxOpen && !previewPath ? (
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
        hasRepo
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
        enabled={Boolean(repo)}
        repoPath={repo.path}
        isGitRepo={isGitRepo}
        env={env}
        onOpenChange={setInboxOpen}
        jobs={ingestJobs}
        onRequestInitGit={handleRequestInitGit}
        onStarted={handleIngestStarted}
        onOpenJob={(taskId) => void handleOpenIngestJob(taskId)}
        onNotify={notify}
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

      <SearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        rootDir={activeRootDir}
        scopeLabel={searchScopeLabel}
        onSelectFile={(p, line) => void switchFile(p, line && line > 0 ? { line } : undefined)}
      />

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
            初始化 Git 版本管理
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
              取消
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
                  正在初始化…
                </>
              ) : (
                <>
                  <GitBranch size={14} />
                  初始化 Git
                </>
              )}
            </button>
          </>
        }
      >
        {env && !env.git.available ? (
          <div className="notice-banner warn">
            本机未检测到 <code>git</code> 命令，请先安装 Git（例如运行 <code>xcode-select --install</code>）后再初始化。
          </div>
        ) : null}
        <div className="notice-banner">
          将在当前文件夹中创建本地 Git 仓库（默认分支 <code>main</code>），并把现有文件记录为初始正式版快照。
        </div>
        <p style={{ margin: 0, lineHeight: 1.65, color: "var(--text-secondary)", fontSize: "13px" }}>
          <strong>不会修改或删除</strong>任何已有文件，也不会上传到网络。完成后就能新建文件、创建草稿、使用 AI 修改和查看改动。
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
            新建草稿
          </>
        }
        footer={
          <>
            <button type="button" className="btn" onClick={() => setNewTaskOpen(false)}>
              取消
            </button>
            <button
              type="submit"
              form="new-task-form"
              className="btn btn-primary"
              disabled={creatingTask || !newTaskTitle.trim()}
            >
              {creatingTask ? "正在创建…" : "创建草稿"}
            </button>
          </>
        }
      >
        <form id="new-task-form" onSubmit={handleCreateNamedTask}>
          <div className="notice-banner">
            草稿基于最新正式版，与正式版和其他 AI 任务互不影响；写完后再合并到正式版。
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="new-task-title">草稿名称</label>
            <input
              id="new-task-title"
              className="input"
              value={newTaskTitle}
              onChange={(e) => setNewTaskTitle(e.target.value)}
              placeholder="例如：重写产品介绍 / 整理本周会议纪要"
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
            清理这份草稿？
          </>
        }
        footer={
          <>
            <button type="button" className="btn btn-danger" onClick={handleCleanupConfirm}>
              清理草稿
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setCleanupTarget(null)}
              data-autofocus=""
              autoFocus
            >
              先保留
            </button>
          </>
        }
      >
        {cleanupTarget?.pr && cleanupTarget.pr.state !== "MERGED" ? (
          <div className="notice-banner warn">
            PR <strong>#{cleanupTarget.pr.number}</strong> 目前{" "}
            <strong>{prStateLabel(cleanupTarget.pr.state)}</strong>，还没有合并到正式版。现在清理会永久删除这份草稿，请先确认已在
            GitHub 或通过 AI 完成合并。
          </div>
        ) : null}
        <p style={{ margin: 0, lineHeight: 1.65 }}>
          将删除草稿 <strong>「{cleanupTarget?.title}」</strong>，并同步最新正式版。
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
            撤销主分支上的全部改动？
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
              {discardingMain ? "正在撤销…" : "确认撤销改动"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={discardingMain}
              onClick={() => setDiscardMainOpen(false)}
              data-autofocus=""
              autoFocus
            >
              先保留
            </button>
          </>
        }
      >
        <p style={{ margin: 0, lineHeight: 1.65 }}>
          将还原主分支 <strong>({mainBranchName})</strong> 上全部{" "}
          <strong>{mainBranchStatus?.changedFiles.length ?? 0}</strong> 个未提交改动（包括删除未跟踪的新建文件），
          <strong>无法恢复</strong>。已提交的历史记录和仓库目录不受影响。
        </p>
      </NativeDialog>

      {relaunchConfirmDialog}

      <Toaster notices={notices} onDismiss={dismissNotice} />
    </div>
  );
}
