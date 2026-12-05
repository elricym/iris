import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { currentWindow, isMyGo, onFileDrop } from "mygo-runtime";
import {
  ArrowRight,
  Asterisk,
  CheckCircle2,
  Compass,
  Edit3,
  FileDiff,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Inbox,
  Layers,
  ListTree,
  Lock,
  MessageSquareCode,
  Orbit,
  PanelLeft,
  PanelRight,
  Plus,
  RefreshCw,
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
  type EnvStatus,
  type FileNode,
  type FileStat,
  type IngestResult,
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
  draftDisplayTitle,
  draftTitlesFromSessions,
  sessionContextKey,
  sessionsForContext,
  summarizeDraftActivity,
  visibleDrafts,
} from "./lib/drafts";
import { WorktreeStatusPage } from "./components/WorktreeStatusPage";
import { FileTree, type InlineCreateState } from "./components/FileTree";
import { IrisLogo } from "./components/IrisLogo";
import { MarkdownEditor } from "./components/MarkdownEditor";
import { CodeViewer } from "./components/CodeViewer";
import { RichFileViewer } from "./components/RichFileViewer";
import {
  MarkdownReader,
  extractOutline,
  type DocumentScrollHandle,
  type OutlineHeading,
} from "./components/MarkdownReader";
import { findActiveOutlineId } from "./lib/codeOutline";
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
import { deriveDraftPhase, phaseDotClass, phaseMeta, phasePrimaryAction, type DraftPhase } from "./lib/draftStatus";
import {
  errorMessage,
  pushNotice,
  toNotice,
  type Notice,
  type NotifyInput,
} from "./lib/notify";
import { hiddenTaskIds as hiddenTaskIdsFor, pendingKey } from "./lib/pendingDeletes";
import { PendingDeleteController, type DeleteOutcome, type PendingDeleteEntry } from "./lib/pendingDeleteController";
import { SaveQueue, type SaveOutcome } from "./lib/saveQueue";
import { currentCleanupCheck, requestCleanupCheck, type CleanupCheckState } from "./lib/cleanupCheck";
import { decideSaveRetry, saveKey, type FailedSave } from "./lib/saveRetry";
import { syncOutcome } from "./lib/sync";
import { Toaster } from "./components/Toaster";
import { ActionMenu } from "./components/ActionMenu";
import { SettingsMenu } from "./components/SettingsMenu";
import { PROSE_MEASURE, PROSE_SIZE_PX, loadSettings, saveSettings, type Settings } from "./lib/settings";
import { initialRightPanelOpen, openRightTab as nextRightPanelState, shouldAutoCollapseSidebar } from "./lib/layout";

type ActiveContext =
  | { kind: "main" }
  | { kind: "task"; taskId: string }
  | { kind: "worktrees" };

interface SavedRepoSession {
  activeFile?: string;
  taskId?: string | null;
}

const REPO_SESSIONS_STORAGE_KEY = "iris:repo-sessions:v1";
const SIDEBAR_WIDTH_STORAGE_KEY = "iris:sidebar-width:v1";
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 520;
const SIDEBAR_DEFAULT_WIDTH = 276;
const SIDEBAR_NARROW_DEFAULT_WIDTH = 232;
// Drafts listed in the sidebar before "show all" (the open draft always stays visible)
const SIDEBAR_DRAFT_LIMIT = 8;
// 「放弃草稿」 is soft for this long: the draft disappears at once but is only deleted afterwards.
const DISCARD_UNDO_MS = 10000;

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

function getRightPanelMaxWidth(bodyWidth?: number): number {
  const containerWidth = bodyWidth && bodyWidth > 0 ? bodyWidth : window.innerWidth;
  return Math.max(
    RIGHT_PANEL_MIN_WIDTH,
    Math.min(RIGHT_PANEL_MAX_WIDTH, Math.floor(containerWidth - DOCUMENT_MIN_MAIN_WIDTH))
  );
}

function getDefaultRightPanelWidth(mode: RightPanelSizeMode, viewportWidth = window.innerWidth): number {
  if (mode === "compact") {
    return viewportWidth <= 1080 ? RIGHT_PANEL_COMPACT_NARROW_DEFAULT_WIDTH : RIGHT_PANEL_COMPACT_DEFAULT_WIDTH;
  }
  return viewportWidth <= 1080 ? RIGHT_PANEL_WIDE_NARROW_DEFAULT_WIDTH : RIGHT_PANEL_WIDE_DEFAULT_WIDTH;
}

function clampRightPanelWidth(width: number, bodyWidth?: number): number {
  const max = getRightPanelMaxWidth(bodyWidth);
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
  const [activeCtx, setActiveCtx] = useState<ActiveContext>({ kind: "main" });

  const [files, setFiles] = useState<FileNode[]>([]);
  const [activeFile, setActiveFile] = useState<string>("");
  const [fileStat, setFileStat] = useState<FileStat | null>(null);
  const [fileUrl, setFileUrl] = useState<string>("");
  const [content, setContent] = useState<string>("");
  const [codeOutline, setCodeOutline] = useState<OutlineHeading[]>([]);
  const [activeCodeLine, setActiveCodeLine] = useState<number>(0);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "dirty">("saved");

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(() => loadSavedSidebarWidth());
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [rightPanelOpen, setRightPanelOpen] = useState(() => initialRightPanelOpen(window.innerWidth));
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>("outline");
  const [rightPanelWidths, setRightPanelWidths] = useState<SavedRightPanelWidths>(() =>
    loadSavedRightPanelWidths()
  );
  const [resizingRightPanel, setResizingRightPanel] = useState(false);
  const [runningTaskIds, setRunningTaskIds] = useState<string[]>([]);
  // Latest AI merge run status per draft, reported by the right panel (feeds the status chain)
  const [mergeStatuses, setMergeStatuses] = useState<Record<string, string>>({});
  const [agentSessions, setAgentSessions] = useState<AgentSession[]>([]);
  // Selected conversation per draft (`task:<id>`) or main version (`main`), so each draft remembers its own
  const [sessionByContext, setSessionByContext] = useState<Record<string, string>>({});
  const [showAllDrafts, setShowAllDrafts] = useState(false);
  const [runningSessionKeys, setRunningSessionKeys] = useState<string[]>([]);
  const [settings, setSettings] = useState<Settings>(() => loadSettings());
  const theme = settings.theme;
  const updateSettings = useCallback((next: Settings) => {
    setSettings(next);
    saveSettings(next);
  }, []);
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
  const [discardTarget, setDiscardTarget] = useState<TaskInfo | null>(null);
  // Snapshot of the draft being discarded, taken when the dialog opens (the backend compares
  // it at delete time; see DiscardTaskIfUnchanged).
  const [discardToken, setDiscardToken] = useState<{ taskId: string; token?: string; error?: string } | null>(null);
  // Drafts waiting out their undo window after 「放弃草稿」 (lib/pendingDeleteController).
  // They are hidden and can't be reopened until undone, kept or deleted.
  const [pendingDeletes, setPendingDeletes] = useState<ReadonlyMap<string, PendingDeleteEntry>>(() => new Map());
  const onDeleteOutcomeRef = useRef<(entry: PendingDeleteEntry, outcome: DeleteOutcome) => void>(() => {});
  const pendingCtlRef = useRef<PendingDeleteController | null>(null);
  if (!pendingCtlRef.current) {
    pendingCtlRef.current = new PendingDeleteController({
      discard: (repoPath, taskId, token) => AppService.discardTaskIfUnchanged(repoPath, taskId, token),
      onChange: (entries) => setPendingDeletes(entries),
      onOutcome: (entry, outcome) => onDeleteOutcomeRef.current(entry, outcome),
    });
  }
  const pendingCtl = pendingCtlRef.current;
  const [cleanupTarget, setCleanupTarget] = useState<TaskInfo | null>(null);
  // Fresh backend check for the cleanup dialog: never trust a remembered "merged" (finding 4).
  const [cleanupCheckState, setCleanupCheck] = useState<CleanupCheckState | null>(null);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [relaunchingUpdate, setRelaunchingUpdate] = useState(false);
  const [relaunchConfirmCount, setRelaunchConfirmCount] = useState<number | null>(null);
  const prevUpdateStatusRef = useRef<string | null>(null);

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
  const noticeSeqRef = useRef(0);
  const saveTimerRef = useRef<number | null>(null);
  const latestContentRef = useRef<string>("");
  // Save bookkeeping (review finding 1): every edit gets a version; successful saves record
  // the highest version written per file, so a retry can never overwrite newer content.
  const editSeqRef = useRef(0);
  const openEditVersionRef = useRef(0);
  const saveQueueRef = useRef<SaveQueue | null>(null);
  if (!saveQueueRef.current) {
    saveQueueRef.current = new SaveQueue((worktreePath, relPath, body, baseVersion) =>
      AppService.saveFile(worktreePath, relPath, body, baseVersion)
    );
  }
  const saveQueue = saveQueueRef.current;
  // Latest-request-wins counters for the file tree and the open file (review finding G).
  const treeSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const openSaveKeyRef = useRef<string | null>(null);
  const docScrollRef = useRef<DocumentScrollHandle | null>(null);
  const pendingScrollRatioRef = useRef<number | null>(null);
  const pendingLinkTargetRef = useRef<{ line?: number; fragment?: string } | null>(null);
  const openSeqRef = useRef(0);
  const appShellRef = useRef<HTMLDivElement | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement | null>(null);
  const panelToggleRef = useRef<HTMLButtonElement | null>(null);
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

  // Leveled toasts: errors stay (with 重试 / 查看日志), confirmations fade out.
  const noticesRef = useRef<Notice[]>([]);
  const commitNotices = useCallback((next: Notice[]) => {
    noticesRef.current = next;
    setNotices(next);
  }, []);
  const notify = useCallback(
    (input: NotifyInput) => {
      noticeSeqRef.current += 1;
      commitNotices(pushNotice(noticesRef.current, toNotice(input, noticeSeqRef.current)));
    },
    [commitNotices]
  );
  // Closing or timing out a notice only removes the message; it never triggers anything.
  const dismissNotice = useCallback(
    (id: number) => commitNotices(noticesRef.current.filter((n) => n.id !== id)),
    [commitNotices]
  );
  const removeNoticeByKey = useCallback(
    (key: string) => commitNotices(noticesRef.current.filter((n) => n.key !== key)),
    [commitNotices]
  );
  // Latest versions of a few loaders, so an error toast's 「重试」 runs them again.
  const refreshTreeRef = useRef<(rootDir: string, preferredFile?: string) => Promise<void>>(async () => {});
  const flushSaveRef = useRef<(textToSave?: string) => Promise<void>>(async () => {});
  const runBackgroundSyncRef = useRef<(repoPath: string, silent?: boolean) => Promise<void>>(async () => {});
  const handleOpenRepoPathRef = useRef<
    (dir: string, options?: { sourceKey?: string; silent?: boolean }) => Promise<boolean>
  >(async () => false);
  // The undo action is defined further down; a ref lets early callbacks reach it.
  const undoPendingDeleteRef = useRef<(key: string) => void>(() => {});

  // Theme and document typography preferences (L2 settings)
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "auto") {
      root.removeAttribute("data-theme");
    } else {
      root.setAttribute("data-theme", theme);
    }
  }, [theme]);
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--prose-size", PROSE_SIZE_PX[settings.proseSize]);
    root.style.setProperty("--prose-measure", PROSE_MEASURE[settings.proseWidth]);
  }, [settings.proseSize, settings.proseWidth]);

  const hiddenTaskIds = useMemo(() => hiddenTaskIdsFor(pendingDeletes, repo?.path), [pendingDeletes, repo?.path]);
  const liveTasks = useMemo(
    () => (hiddenTaskIds.size > 0 ? tasks.filter((t) => !hiddenTaskIds.has(t.id)) : tasks),
    [hiddenTaskIds, tasks]
  );
  // A draft waiting to be deleted is never the active one (see the switchContext guard).
  const activeTask = useMemo(() => {
    if (activeCtx.kind !== "task") return null;
    return liveTasks.find((t) => t.id === activeCtx.taskId) ?? null;
  }, [activeCtx, liveTasks]);
  const liveWorktreeReport = useMemo(
    () =>
      worktreeReport && hiddenTaskIds.size > 0
        ? { ...worktreeReport, items: worktreeReport.items.filter((it) => !hiddenTaskIds.has(it.id)) }
        : worktreeReport,
    [hiddenTaskIds, worktreeReport]
  );

  const activeRootDir = useMemo(() => {
    if (activeTask) return activeTask.worktreePath;
    return repo?.path ?? "";
  }, [activeTask, repo]);

  const activeRootDirRef = useRef(activeRootDir);
  activeRootDirRef.current = activeRootDir;
  const isGitRepo = Boolean(repo?.isGitRepo);
  const isEditableTask = Boolean(activeTask && activeTask.owner === "user");
  const repoRef = useRef(repo);
  repoRef.current = repo;
  openSaveKeyRef.current = isEditableTask && activeTask && activeFile ? saveKey(activeTask.worktreePath, activeFile) : null;
  const isExternalAgent = Boolean(activeTask && activeTask.owner === "external");
  const runningSet = useMemo(() => new Set(runningTaskIds), [runningTaskIds]);
  const runningSessionSet = useMemo(() => new Set(runningSessionKeys), [runningSessionKeys]);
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
  // Agent drafts are named after what they were asked to do, not their branch.
  const sessionTitles = useMemo(() => draftTitlesFromSessions(agentSessions), [agentSessions]);
  const titleOf = useCallback(
    (t: { id: string; owner: string; title: string; worktreePath: string }) => draftDisplayTitle(t, sessionTitles),
    [sessionTitles]
  );

  const changedFileSet = useMemo(() => {
    const set = new Set<string>();
    if (activeTask) {
      for (const f of activeTask.changedFiles) set.add(f.path);
    }
    return set;
  }, [activeTask]);

  const userTasks = useMemo(() => liveTasks.filter((t) => t.owner === "user"), [liveTasks]);
  const mergedLocallyIds = useMemo(
    () => new Set((worktreeReport?.items ?? []).filter((it) => it.isMergedLocally).map((it) => it.id)),
    [worktreeReport]
  );
  const phaseOf = useCallback(
    (t: TaskInfo): DraftPhase =>
      deriveDraftPhase({
        status: t.status,
        prState: t.pr?.state,
        prMergeable: t.pr?.mergeable,
        prReviewDecision: t.pr?.reviewDecision,
        mergeRun: mergeStatuses[t.id],
        mergedLocally: mergedLocallyIds.has(t.id),
        uncommittedCount: t.changedFiles.filter((f) => !f.committed).length,
      }),
    [mergeStatuses, mergedLocallyIds]
  );
  const activePhase: DraftPhase | null = activeTask && activeTask.owner === "user" ? phaseOf(activeTask) : null;

  const isMarkdownFile = !fileStat || fileStat.kind === "markdown";

  useEffect(() => {
    setCodeOutline([]);
    setActiveCodeLine(0);
  }, [activeRootDir, activeFile]);

  const outline = useMemo(
    () => (isMarkdownFile ? extractOutline(content) : codeOutline),
    [codeOutline, content, isMarkdownFile]
  );

  const outlineMode: "markdown" | "code" = isMarkdownFile ? "markdown" : "code";

  const outlineEmptyHint = useMemo(() => {
    if (!fileStat || fileStat.kind === "markdown") return "当前文档暂无标题大纲";
    if (fileStat.kind === "code") return "当前代码暂无可提取符号";
    if (fileStat.kind === "html" || (fileStat.kind === "image" && fileStat.ext === ".svg")) {
      return "切换到「源码」视图可查看结构大纲";
    }
    return "当前文件格式暂不支持大纲";
  }, [fileStat]);

  const activeOutlineId = useMemo(
    () => (isMarkdownFile ? null : findActiveOutlineId(codeOutline, activeCodeLine)),
    [activeCodeLine, codeOutline, isMarkdownFile]
  );

  // Refresh tasks list
  const refreshTasks = useCallback(async (repoPath: string) => {
    try {
      const list = await AppService.listTasks(repoPath);
      // Background refreshes for a knowledge base that is no longer open must not land here.
      if (repoRef.current?.path === repoPath) setTasks(list ?? []);
      return list ?? [];
    } catch {
      return [];
    }
  }, []);

  // Refresh local Agent CLI sessions (agy / claude / codex) associated with repoPath & its worktrees
  const refreshSessions = useCallback(async (repoPath: string) => {
    if (!repoPath) return [];
    try {
      const list = await AppService.listAgentSessions(repoPath);
      if (repoRef.current?.path === repoPath) setAgentSessions(list ?? []);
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
      if (repoRef.current?.path === repoPath) setWorktreeReport(rep ?? null);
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
      const seq = ++treeSeqRef.current;
      try {
        const tree = await AppService.listFiles(rootDir);
        // A newer request (another folder, another draft) may have been made meanwhile.
        if (seq !== treeSeqRef.current) return;
        const list = tree ?? [];
        setFiles(list);
        setActiveFile((prev) => {
          const cand = preferredFile ?? prev;
          if (cand && treeContainsPath(list, cand)) return cand;
          return findFirstMarkdown(list);
        });
      } catch (err) {
        if (seq !== treeSeqRef.current) return;
        notify({
          level: "error",
          message: errorMessage("读取目录失败", err),
          action: {
            label: "重试",
            run: () => {
              // Only if that folder is still what's on screen.
              if (activeRootDirRef.current === rootDir) void refreshTreeRef.current(rootDir, preferredFile);
            },
          },
        });
      }
    },
    [notify]
  );
  refreshTreeRef.current = refreshTree;

  // Load active file metadata, local asset URL (for PDF/HTML/Image/Media), and text content
  const loadFileContent = useCallback(async (rootDir: string, relPath: string) => {
    const seq = ++loadSeqRef.current;
    const stale = () => seq !== loadSeqRef.current;
    if (!rootDir || !relPath) {
      setFileStat(null);
      setFileUrl("");
      setContent("");
      latestContentRef.current = "";
      return;
    }
    try {
      const stat = await AppService.statFile(rootDir, relPath);
      if (stale()) return;
      setFileStat(stat);

      const needsUrl =
        stat.kind === "pdf" ||
        stat.kind === "image" ||
        stat.kind === "media" ||
        stat.kind === "html";

      if (needsUrl) {
        const url = await AppService.getFileURL(rootDir, relPath).catch(() => "");
        if (stale()) return;
        setFileUrl(url);
      } else {
        setFileUrl("");
      }

      const readableText = !stat.isBinary || stat.ext === ".svg";
      if (readableText && stat.size <= 3 * 1024 * 1024) {
        // Let this file's queued saves land first, then read content and its exact version.
        const key = saveKey(rootDir, relPath);
        await saveQueue.idle(key);
        if (stale()) return;
        const file = await AppService.readFileVersioned(rootDir, relPath);
        if (stale()) return;
        saveQueue.setBase(key, file.version);
        const text = file.content;
        setContent(text);
        latestContentRef.current = text;
        openEditVersionRef.current = 0;
      } else {
        setContent("");
        latestContentRef.current = "";
        openEditVersionRef.current = 0;
      }
      setSaveState("saved");

      if (pendingLinkTargetRef.current) {
        const target = pendingLinkTargetRef.current;
        pendingLinkTargetRef.current = null;
        pendingScrollRatioRef.current = null;
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (target.line && target.line > 0) {
              docScrollRef.current?.scrollToLine?.(target.line);
            } else if (target.fragment) {
              docScrollRef.current?.scrollToAnchor?.(target.fragment);
            }
          });
        });
      } else if (pendingScrollRatioRef.current !== null) {
        const ratio = pendingScrollRatioRef.current;
        pendingScrollRatioRef.current = null;
        requestAnimationFrame(() => {
          docScrollRef.current?.setScrollRatio(ratio);
        });
      }
    } catch {
      if (stale()) return;
      const tree = await AppService.listFiles(rootDir);
      if (stale()) return;
      setFiles(tree ?? []);
      const fallback = findFirstMarkdown(tree ?? []);
      if (fallback && fallback !== relPath) {
        setActiveFile(fallback);
      } else {
        setFileStat(null);
        setFileUrl("");
        setContent("");
        latestContentRef.current = "";
        openEditVersionRef.current = 0;
      }
    }
  }, [saveQueue]);

  useEffect(() => {
    if (!activeRootDir) return;
    refreshTree(activeRootDir);
  }, [activeRootDir, refreshTree]);

  useEffect(() => {
    if (!activeRootDir || !activeFile) return;
    loadFileContent(activeRootDir, activeFile);
  }, [activeRootDir, activeFile, loadFileContent]);

  // Auto-save inside the active user draft, through the per-file save queue (lib/saveQueue):
  // one save per file at a time, each checked by the backend against the version it started from.
  const handleSaveOutcomeRef = useRef<(failed: FailedSave, outcome: SaveOutcome) => void>(() => {});
  handleSaveOutcomeRef.current = (failed: FailedSave, outcome: SaveOutcome) => {
    const key = saveKey(failed.worktreePath, failed.relPath);
    const isOpen = openSaveKeyRef.current === key;
    const upToDate = () => openEditVersionRef.current <= saveQueue.savedVersion(key);
    switch (outcome.kind) {
      case "saved":
      case "skipped-newer":
        if (isOpen && upToDate()) setSaveState("saved");
        if (outcome.kind === "saved" && repoRef.current?.path === failed.repoPath) void refreshTasks(failed.repoPath);
        return;
      case "conflict":
        if (isOpen) setSaveState("dirty");
        notify({
          level: "error",
          key: `save-conflict:${key}`,
          message: `「${failed.relPath}」在你编辑时被改过（可能是 AI 或别的程序），没有覆盖。你的修改还在编辑器里`,
          action: { label: "用我的版本覆盖", run: () => void overwriteWithMineRef.current(failed) },
        });
        return;
      case "no-base":
        if (isOpen) setSaveState("dirty");
        notify({ level: "warning", message: `「${failed.relPath}」还没有从磁盘读到版本信息，暂时没有保存` });
        return;
      case "failed":
        if (isOpen) setSaveState("dirty");
        notify({
          level: "error",
          key: `save-failed:${key}`,
          message: errorMessage(`保存「${failed.relPath}」失败`, outcome.error),
          action: { label: "重试", run: () => void retryFailedSaveRef.current(failed) },
        });
    }
  };

  // Retry exactly the save that failed: same repo, worktree, file and edit version, through
  // the same queue, so it can't overtake or overwrite a newer save.
  const retryFailedSaveRef = useRef<(failed: FailedSave) => Promise<void>>(async () => {});
  retryFailedSaveRef.current = async (failed: FailedSave) => {
    const key = saveKey(failed.worktreePath, failed.relPath);
    const decision = decideSaveRetry(failed, {
      currentRepoPath: repoRef.current?.path,
      savedVersion: saveQueue.savedVersion(key),
      openKey: openSaveKeyRef.current,
      openVersion: openEditVersionRef.current,
    });
    if (decision === "skip-other-repo") {
      notify({ level: "warning", message: `已切换到别的知识库，没有重试保存「${failed.relPath}」` });
      return;
    }
    if (decision === "skip-newer-saved") {
      notify(`「${failed.relPath}」之后已经保存过更新的版本`);
      return;
    }
    if (decision === "save-open-latest") {
      await flushSaveRef.current();
      return;
    }
    handleSaveOutcomeRef.current(failed, await saveQueue.save({ ...failed, key }));
  };

  // The person explicitly chose to replace what's on disk with their version.
  const overwriteWithMineRef = useRef<(failed: FailedSave) => Promise<void>>(async () => {});
  overwriteWithMineRef.current = async (failed: FailedSave) => {
    if (repoRef.current?.path !== failed.repoPath) return;
    const key = saveKey(failed.worktreePath, failed.relPath);
    // Overwrite with the newest edit if this file is still open.
    const body = openSaveKeyRef.current === key ? latestContentRef.current : failed.body;
    const version = openSaveKeyRef.current === key ? Math.max(failed.version, openEditVersionRef.current) : failed.version;
    try {
      const disk = await AppService.readFileVersioned(failed.worktreePath, failed.relPath);
      saveQueue.setBase(key, disk.version);
    } catch (err) {
      notify({ level: "error", message: errorMessage(`读取「${failed.relPath}」失败`, err) });
      return;
    }
    const req = { ...failed, body, version };
    handleSaveOutcomeRef.current(req, await saveQueue.save({ ...req, key }));
  };

  const flushSave = useCallback(
    async (textToSave?: string, version?: number) => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (!activeTask || activeTask.owner !== "user" || !activeFile || !repo) return;
      const req: FailedSave = {
        repoPath: repo.path,
        worktreePath: activeTask.worktreePath,
        relPath: activeFile,
        body: textToSave ?? latestContentRef.current,
        version: version ?? openEditVersionRef.current,
      };
      if (req.version === 0) return; // nothing edited since the file was read
      const key = saveKey(req.worktreePath, req.relPath);
      if (openSaveKeyRef.current === key) setSaveState("saving");
      handleSaveOutcomeRef.current(req, await saveQueue.save({ ...req, key }));
    },
    [activeFile, activeTask, repo, saveQueue]
  );
  flushSaveRef.current = flushSave;

  // Safe context & file switchers: always flush pending debounced edits before switching
  const switchContext = useCallback(
    async (next: ActiveContext, preserveScroll = false): Promise<boolean> => {
      // Every way into a draft (sidebar, overview, 「查看日志」, inbox, conversations) passes
      // here, so a draft waiting out its undo window can't be reopened and edited.
      const repoPath = repoRef.current?.path;
      if (next.kind === "task" && repoPath && pendingCtl.isBlocked(repoPath, next.taskId)) {
        const key = pendingKey(repoPath, next.taskId);
        const entry = pendingCtl.get(key);
        notify(
          entry?.state === "pending"
            ? {
                level: "warning",
                message: "这份草稿正在等待删除，撤销后才能打开",
                action: { label: "撤销", run: () => undoPendingDeleteRef.current(key) },
              }
            : { level: "warning", message: "这份草稿正在删除中" }
        );
        return false;
      }
      if (saveTimerRef.current || saveState === "dirty") {
        await flushSave();
      }
      if (preserveScroll) {
        pendingScrollRatioRef.current = docScrollRef.current?.getScrollRatio() ?? 0;
      } else {
        pendingScrollRatioRef.current = null;
      }
      setActiveCtx(next);
      return true;
    },
    [flushSave, notify, pendingCtl, saveState]
  );

  const switchFile = useCallback(
    async (relPath: string, linkTarget?: { line?: number; fragment?: string }) => {
      if (relPath === activeFile) {
        if (linkTarget?.line && linkTarget.line > 0) {
          docScrollRef.current?.scrollToLine?.(linkTarget.line);
        } else if (linkTarget?.fragment) {
          docScrollRef.current?.scrollToAnchor?.(linkTarget.fragment);
        }
        return;
      }
      if (saveTimerRef.current || saveState === "dirty") {
        await flushSave();
      }
      pendingScrollRatioRef.current = null;
      pendingLinkTargetRef.current = linkTarget && (linkTarget.line || linkTarget.fragment) ? linkTarget : null;
      setActiveFile(relPath);
    },
    [activeFile, flushSave, saveState]
  );

  // Flush unsaved debounced edits before window unload
  useEffect(() => {
    const onBeforeUnload = () => {
      if (saveTimerRef.current) {
        void flushSave();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [flushSave]);

  const startInlineCreate = useCallback(
    (kind: "file" | "folder", parentDir = "") => {
      if (!repo) return;
      const cleanDir = parentDir.replace(/^\/+|\/+$/g, "");
      if (!repo.isGitRepo) {
        pendingInlineCreateRef.current = { kind, parentDir: cleanDir };
        setInitGitOpen(true);
        return;
      }
      setSidebarOpen(true);
      setInlineCreate({ kind, parentDir: cleanDir });
    },
    [repo]
  );

  // Cancel any active inline tree input if the workspace root changes manually
  useEffect(() => {
    setInlineCreate(null);
  }, [activeRootDir]);

  // Global keyboard shortcuts (Cmd+K search, Cmd+N new file, Cmd+\ sidebar, Cmd+I AI Edit panel, Cmd+Shift+G worktree tracker, Cmd+W hide window on macOS)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (repo) setSearchOpen(true);
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "g") {
        e.preventDefault();
        if (repo) {
          void switchContext(
            activeCtx.kind === "worktrees" ? { kind: "main" } : { kind: "worktrees" },
            false
          );
        }
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        if (repo) {
          const curDir = activeFile.includes("/") ? activeFile.slice(0, activeFile.lastIndexOf("/")) : "";
          startInlineCreate("file", curDir);
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "i") {
        e.preventDefault();
        if (repo) {
          if (activeCtx.kind === "worktrees") {
            void switchContext({ kind: "main" }, false);
          }
          showRightTabRef.current("ai");
        }
      } else if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "w" && isMyGo()) {
        e.preventDefault();
        // ⌘W only hides the window (like the red button); pending deletes keep their undo window.
        void flushSave().finally(() => {
          void currentWindow.close();
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeCtx.kind, activeFile, flushSave, repo, startInlineCreate, switchContext]);

  // Every way of showing a right-panel tab (⌘I, topbar buttons, tracker, inbox) goes through here,
  // so narrow windows always collapse the sidebar instead of squeezing the document.
  const rightPanelStateRef = useRef({ open: rightPanelOpen, tab: rightPanelTab });
  rightPanelStateRef.current = { open: rightPanelOpen, tab: rightPanelTab };
  const showRightTab = useCallback((tab: RightPanelTab, toggle = false) => {
    const next = nextRightPanelState(rightPanelStateRef.current, tab, {
      toggle,
      viewportWidth: window.innerWidth,
    });
    setRightPanelTab(next.tab);
    setRightPanelOpen(next.open);
    if (next.collapseSidebar) setSidebarOpen(false);
  }, []);
  const showRightTabRef = useRef(showRightTab);
  showRightTabRef.current = showRightTab;
  const openRightTab = (tab: RightPanelTab) => showRightTab(tab, true);

  // Re-check the layout when the window is resized or the right panel changes.
  useEffect(() => {
    let raf = 0;
    const onResize = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setViewportWidth(window.innerWidth));
    };
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
    };
  }, []);
  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;
  useEffect(() => {
    if (
      shouldAutoCollapseSidebar({
        viewportWidth,
        sidebarOpen: sidebarOpenRef.current,
        rightPanelOpen,
        rightPanelTab,
        context: activeCtx.kind,
      })
    ) {
      setSidebarOpen(false);
    }
  }, [activeCtx.kind, rightPanelOpen, rightPanelTab, viewportWidth]);

  // Collapsed panels are inert (no ghost Tab stops). If focus was inside one when it closed,
  // hand it to the button that brings the panel back instead of dropping it on <body>.
  const focusLostTo = (panel: HTMLElement | null) => {
    const active = document.activeElement;
    return !active || active === document.body || Boolean(panel?.contains(active));
  };
  useEffect(() => {
    if (sidebarOpen) return;
    if (focusLostTo(sidebarRef.current)) requestAnimationFrame(() => sidebarToggleRef.current?.focus());
  }, [sidebarOpen]);
  useEffect(() => {
    if (rightPanelOpen) return;
    if (focusLostTo(rightPanelRef.current)) requestAnimationFrame(() => panelToggleRef.current?.focus());
  }, [rightPanelOpen]);

  const handleJumpHeading = useCallback((heading: OutlineHeading) => {
    docScrollRef.current?.scrollToHeading(heading);
  }, []);

  // Background remote sync (non-blocking after instant local open)
  const runBackgroundSync = useCallback(
    async (repoPath: string, silent = false) => {
      setSyncing(true);
      try {
        const synced = await AppService.syncRepo(repoPath);
        if (repoRef.current?.path !== repoPath) return;
        setRepo((cur) => (cur && cur.path === synced.path ? synced : cur));
        const updatedTasks = await AppService.reconcileTasks(repoPath);
        // The person may have switched knowledge bases while this ran in the background.
        if (repoRef.current?.path !== repoPath) return;
        setTasks(updatedTasks ?? []);
        const outcome = syncOutcome(synced.lastSync);
        if (outcome.kind === "failed") {
          if (!silent) {
            notify({
              level: "error",
              key: `sync-failed:${repoPath}`,
              message: outcome.message,
              action: {
                label: "重试",
                run: () => {
                  // Only if that knowledge base is still the one open.
                  if (repoRef.current?.path === repoPath) void runBackgroundSyncRef.current(repoPath, false);
                },
              },
            });
          }
        } else if (outcome.kind === "updated") {
          if (activeRootDirRef.current === synced.path) await refreshTree(synced.path);
          notify(outcome.message);
        } else if (!silent) {
          notify(outcome.message);
        }
      } catch (err) {
        if (!silent && repoRef.current?.path === repoPath) {
          notify({
            level: "error",
            message: errorMessage("同步失败", err),
            action: {
              label: "重试",
              run: () => {
                if (repoRef.current?.path === repoPath) void runBackgroundSyncRef.current(repoPath, false);
              },
            },
          });
        }
      } finally {
        setSyncing(false);
      }
    },
    [notify, refreshTree]
  );
  runBackgroundSyncRef.current = runBackgroundSync;

  // Open any local folder immediately (Git repository or plain directory; remote sync runs in background)
  const handleOpenRepoPath = useCallback(
    async (
      dir: string,
      options?: { sourceKey?: string; silent?: boolean }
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

        const restoredTaskId =
          saved?.taskId && taskList.some((t) => t.id === saved.taskId)
            ? saved.taskId
            : null;

        setTasks(taskList);
        repoRef.current = info; // before the async refreshes below resolve
        setRepo(info);
        setWorktreeReport(null);
        setActiveCtx(restoredTaskId ? { kind: "task", taskId: restoredTaskId } : { kind: "main" });
        setActiveFile(saved?.activeFile ?? "");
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
          notify({
            level: "error",
            message: errorMessage("无法打开文件夹", err),
            action: { label: "重试", run: () => void handleOpenRepoPathRef.current(dir, options) },
          });
        }
        return false;
      }
    },
    [notify, refreshSessions, refreshWorktreeStatuses, runBackgroundSync]
  );
  handleOpenRepoPathRef.current = handleOpenRepoPath;

  // When entering the Worktree Status Tracking page, load local Git state immediately then batch-sync remote PRs
  useEffect(() => {
    if (activeCtx.kind !== "worktrees" || !repo?.path || !repo.isGitRepo) return;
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
  }, [activeCtx.kind, refreshWorktreeStatuses, repo?.hasRemote, repo?.isGitRepo, repo?.path]);

  // Initial environment check + auto-restore last opened session repository
  useEffect(() => {
    let cancelled = false;
    AppService.checkEnv()
      .then((res) => {
        if (!cancelled) setEnv(res);
      })
      .catch(() => {});

    (async () => {
      try {
        const recents = (await AppService.getRecentRepos()) ?? [];
        if (cancelled) return;
        setRecentRepos(recents);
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
  }, [handleOpenRepoPath]);

  // Persist active file & draft context per repository for seamless session restore
  useEffect(() => {
    if (!repo) return;
    saveRepoSession(repo.path, {
      activeFile: activeFile || undefined,
      taskId: activeCtx.kind === "task" ? activeCtx.taskId : null,
    });
  }, [activeCtx, activeFile, repo]);

  const handleInitGitConfirm = async () => {
    if (!repo || initializingGit) return;
    setInitializingGit(true);
    try {
      const initialized = await AppService.initRepo(repo.path);
      repoRef.current = initialized;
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
        notify(`已初始化 Git 仓库「${initialized.name}」，现在可以新建文件、开始编辑或使用 AI 修改`);
      }
    } catch (err) {
      notify({ level: "error", message: errorMessage("初始化 Git 失败", err) });
    } finally {
      setInitializingGit(false);
    }
  };

  const handlePickRepo = async () => {
    if (openingTarget) return;
    if (saveTimerRef.current || saveState === "dirty") {
      await flushSave();
    }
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
      notify({ level: "error", message: errorMessage("选择目录失败", err) });
    }
  };

  const handleSwitchToRecentRepo = (path: string) => {
    if (openingTarget || path === repo?.path) return;
    void flushSave().finally(() => void handleOpenRepoPath(path));
  };

  const handleCloseRepo = () => {
    openSeqRef.current += 1;
    void flushSave().finally(() => {
      setSessionByContext({});
      setAgentSessions([]);
      setWorktreeReport(null);
      repoRef.current = null;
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
      repoRef.current = info;
      setRepo(info);
      setWorktreeReport(null);
      setActiveCtx({ kind: "main" });
      setActiveFile("");
      setSessionByContext({});
      setAgentSessions([]);
      setOpeningTarget(null);
      void refreshSessions(info.path);
      void refreshWorktreeStatuses(info.path, false);
      void AppService.getRecentRepos().then((r) => setRecentRepos(r ?? [])).catch(() => {});
      notify("已打开示例知识库，试试右上角的「开始编辑」或「AI 修改」");
    } catch (err) {
      if (openSeqRef.current !== seq) return;
      setOpeningTarget(null);
      notify({ level: "error", message: errorMessage("创建示例库失败", err) });
    }
  };

  const handleSyncRepo = async () => {
    if (!repo || syncing) return;
    void refreshSessions(repo.path);
    if (!repo.isGitRepo) {
      if (activeRootDir) {
        await refreshTree(activeRootDir);
        if (activeFile) {
          await loadFileContent(activeRootDir, activeFile);
        }
      }
      notify("已刷新文件和对话");
      return;
    }
    await runBackgroundSync(repo.path, false);
    if (activeRootDir) {
      await refreshTree(activeRootDir);
      if (activeFile && !isEditableTask) {
        await loadFileContent(activeRootDir, activeFile);
      }
    }
  };

  // Seamless 1-click "Start Editing" from Read-Only Main View -> preserves scroll position
  const handleQuickStartEdit = async () => {
    if (!repo || creatingTask) return;
    if (!repo.isGitRepo) {
      setInitGitOpen(true);
      return;
    }
    setCreatingTask(true);
    try {
      const ratio = docScrollRef.current?.getScrollRatio() ?? 0;
      const suggested = activeFile ? `编辑 ${fileBaseName(activeFile)}` : "新建草稿";
      const created = await AppService.createTask(repo.path, suggested);
      await refreshTasks(repo.path);
      pendingScrollRatioRef.current = ratio;
      setActiveCtx({ kind: "task", taskId: created.id });
      notify(`已为你新建独立草稿「${created.title}」，所有修改与正式版隔离`);
    } catch (err) {
      notify({ level: "error", message: errorMessage("创建草稿失败", err) });
    } finally {
      setCreatingTask(false);
    }
  };

  // Auto-create isolated Task when user launches AI Edit from Read-Only view
  const handleEnsureTaskForAI = useCallback(async (): Promise<TaskInfo | null> => {
    if (!repo) return null;
    if (!repo.isGitRepo) {
      setInitGitOpen(true);
      return null;
    }
    if (activeTask && activeTask.owner === "user") return activeTask;
    try {
      const ratio = docScrollRef.current?.getScrollRatio() ?? 0;
      const suggested = activeFile ? `AI 修改 ${fileBaseName(activeFile)}` : "AI 协作草稿";
      // An agent's draft is continued from a copy of it, not from a blank draft of main.
      const created =
        activeTask && activeTask.owner === "external"
          ? await AppService.adoptAgentDraft(repo.path, activeTask.id, `继续 ${titleOf(activeTask)}`)
          : await AppService.createTask(repo.path, suggested);
      await refreshTasks(repo.path);
      pendingScrollRatioRef.current = ratio;
      setActiveCtx({ kind: "task", taskId: created.id });
      notify(`已自动新建独立草稿「${created.title}」，正在调起 AI 修改`);
      return created;
    } catch (err) {
      notify({ level: "error", message: errorMessage("创建草稿失败", err) });
      return null;
    }
  }, [activeFile, activeTask, notify, refreshTasks, repo, titleOf]);

  // Agent drafts are read-only in Iris: copy one into a user draft, then merge it like any other.
  const handleAdoptAgentDraft = useCallback(
    async (task: TaskInfo) => {
      if (!repo) return;
      try {
        await flushSaveRef.current();
        const created = await AppService.adoptAgentDraft(repo.path, task.id, `继续 ${titleOf(task)}`);
        await refreshTasks(repo.path);
        void refreshWorktreeStatuses(repo.path, false);
        await switchContext({ kind: "task", taskId: created.id }, true);
        showRightTab("submit");
        notify({
          level: "success",
          message: `已复制为你的草稿「${created.title}」，原来的 Agent 草稿保持不变`,
        });
      } catch (err) {
        notify({ level: "error", message: errorMessage("复制 Agent 草稿失败", err) });
      }
    },
    [notify, refreshTasks, refreshWorktreeStatuses, repo, showRightTab, switchContext, titleOf]
  );
  const agentNameFor = useCallback(
    (task: TaskInfo) => {
      const activity = draftActivity.get(task.id);
      return activity ? agentLabel(activity.latestAgent) : "Agent";
    },
    [draftActivity]
  );

  const handleCreateNamedTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repo || !newTaskTitle.trim()) return;
    setCreatingTask(true);
    try {
      const created = await AppService.createTask(repo.path, newTaskTitle.trim());
      setNewTaskOpen(false);
      setNewTaskTitle("");
      await refreshTasks(repo.path);
      await switchContext({ kind: "task", taskId: created.id });
      notify(`已创建独立草稿「${created.title}」`);
    } catch (err) {
      notify({ level: "error", message: errorMessage("创建草稿失败", err) });
    } finally {
      setCreatingTask(false);
    }
  };

  const handleEditorChange = useCallback(
    (next: string) => {
      setContent(next);
      latestContentRef.current = next;
      editSeqRef.current += 1;
      const version = editSeqRef.current;
      openEditVersionRef.current = version;
      setSaveState("dirty");
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        void flushSave(next, version);
      }, 450);
    },
    [flushSave]
  );

  // Reload document, tree, and changed files automatically when AI finishes editing
  const handleAgentEditFinished = useCallback(
    async (taskId: string) => {
      if (!repo) return;
      const latestTasks = await refreshTasks(repo.path);
      void refreshSessions(repo.path);
      const t = latestTasks.find((item) => item.id === taskId);
      if (t && activeCtx.kind === "task" && activeCtx.taskId === taskId) {
        await refreshTree(t.worktreePath);
        if (activeFile) {
          await loadFileContent(t.worktreePath, activeFile);
        }
      }
      // Inbox runs report their own outcome (see the inbox agent log listener).
      if (!ingestTaskIdsRef.current.has(taskId)) {
        notify("AI 修改已完成，已自动刷新文档内容");
      }
    },
    [activeCtx, activeFile, loadFileContent, notify, refreshSessions, refreshTasks, refreshTree, repo]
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
      showRightTab("ai");
    },
    [activeCtx, showRightTab, switchContext, tasks]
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
        if (activeFile) {
          await loadFileContent(targetDir, activeFile);
        }
      } else if (sess?.taskId && activeCtx.kind === "task" && activeCtx.taskId === sess.taskId) {
        const t = latestTasks.find((item) => item.id === sess.taskId);
        if (t) {
          await refreshTree(t.worktreePath);
          if (activeFile) {
            await loadFileContent(t.worktreePath, activeFile);
          }
        }
      }
      notify("AI 已回复");
    },
    [activeCtx, activeFile, activeRootDir, loadFileContent, notify, refreshSessions, refreshTasks, refreshTree, repo]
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

      if (!isEditableTask) {
        if (kind === "file" && treeContainsPath(files, targetPath)) {
          throw new Error(`「${targetPath}」已存在`);
        }
        if (kind === "folder" && (treeContainsDir(files, targetPath) || treeContainsPath(files, targetPath))) {
          throw new Error(`「${targetPath}」已存在`);
        }
      }

      let autoCreatedTask: TaskInfo | null = null;
      try {
        if (saveTimerRef.current || saveState === "dirty") {
          await flushSave();
        }

        let targetTask: TaskInfo | null = isEditableTask ? activeTask : null;
        if (!targetTask) {
          const draftTitle =
            kind === "folder"
              ? `新建目录 ${targetPath.split("/").pop() ?? targetPath}`
              : `新建 ${fileBaseName(targetPath)}`;
          targetTask = await AppService.createTask(repo.path, draftTitle);
          autoCreatedTask = targetTask;
        }

        if (kind === "folder") {
          const createdDir = await AppService.createDir(targetTask.worktreePath, targetPath);
          setInlineCreate(null);
          await refreshTasks(repo.path);
          if (autoCreatedTask) {
            setActiveCtx({ kind: "task", taskId: targetTask.id });
            notify(`已自动新建独立草稿「${targetTask.title}」并创建文件夹「${createdDir}」`);
          } else {
            await refreshTree(targetTask.worktreePath);
            notify(`已新建文件夹「${createdDir}」`);
          }
          return;
        }

        const createdPath = await AppService.createFile(targetTask.worktreePath, targetPath, "");
        setInlineCreate(null);
        await refreshTasks(repo.path);
        if (autoCreatedTask) {
          pendingScrollRatioRef.current = null;
          pendingLinkTargetRef.current = null;
          setActiveFile(createdPath);
          setActiveCtx({ kind: "task", taskId: targetTask.id });
          notify(`已自动新建独立草稿「${targetTask.title}」并创建「${createdPath}」`);
        } else {
          await refreshTree(targetTask.worktreePath, createdPath);
          setActiveFile(createdPath);
          notify(`已在当前草稿中新建「${createdPath}」`);
        }
      } catch (err) {
        if (autoCreatedTask) {
          await AppService.discardTask(repo.path, autoCreatedTask.id).catch(() => {});
          await refreshTasks(repo.path);
        }
        throw err instanceof Error ? err : new Error(String(err));
      }
    },
    [activeTask, files, flushSave, isEditableTask, notify, refreshTasks, refreshTree, repo, saveState]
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
    async (target: string) => {
      if (!activeRootDir) return;
      try {
        const resolved = await AppService.resolveWikiLink(activeRootDir, target);
        await switchFile(resolved);
      } catch {
        notify({ level: "warning", message: `未找到双链文档 [[${target}]]` });
      }
    },
    [activeRootDir, notify, switchFile]
  );

  const handleOpenExternalURL = useCallback(
    (url: string) => {
      void AppService.openExternalURL(url).catch((err) => {
        notify({ level: "error", message: errorMessage("打开链接失败", err) });
      });
    },
    [notify]
  );

  const handleRelativeLink = useCallback(
    async (rawHref: string) => {
      if (!activeRootDir) return;
      try {
        const resolved = await AppService.resolveLocalLink(
          activeRootDir,
          repo?.path ?? "",
          activeFile,
          rawHref
        );
        if (resolved.isDir) {
          const fullDir =
            resolved.path === "." ? activeRootDir : `${activeRootDir}/${resolved.path}`;
          void AppService.revealInFinder(fullDir);
          notify(`已在 Finder 中显示目录「${resolved.path}」`);
          return;
        }
        await switchFile(resolved.path, {
          line: resolved.line,
          fragment: resolved.fragment,
        });
      } catch (err) {
        notify({ level: "warning", message: err instanceof Error ? err.message : `未找到项目内文件：${rawHref}` });
      }
    },
    [activeFile, activeRootDir, notify, repo?.path, switchFile]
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
      if (activeCtx.kind === "worktrees") {
        setActiveCtx({ kind: "main" });
      }
      void switchFile(relPath);
    },
    [activeCtx.kind, switchFile]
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
    async (item: WorktreeStatus, filePath?: string): Promise<boolean> => {
      if (!repo) return false;
      let list = tasks;
      if (!list.some((t) => t.id === item.id)) {
        list = await refreshTasks(repo.path);
      }
      const matched = list.find((t) => t.id === item.id || t.worktreePath === item.worktreePath);
      if (matched) {
        if (pendingCtl.isBlocked(repo.path, matched.id)) {
          return switchContext({ kind: "task", taskId: matched.id }, false); // refuses and offers 撤销
        }
        if (filePath) setActiveFile(filePath);
        return switchContext({ kind: "task", taskId: matched.id }, false);
      }
      notify("没有找到这份草稿，已刷新状态");
      void refreshWorktreeStatuses(repo.path, false);
      return false;
    },
    [notify, refreshTasks, refreshWorktreeStatuses, repo, switchContext, tasks]
  );

  const handleOpenSubmitFromTracker = useCallback(
    async (item: WorktreeStatus) => {
      if (!(await handleOpenWorktreeFromTracker(item))) return;
      showRightTab("submit");
    },
    [handleOpenWorktreeFromTracker, showRightTab]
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
      await Promise.all([
        refreshTasks(repo.path),
        refreshSessions(repo.path),
        refreshWorktreeStatuses(repo.path, false),
      ]);
      notify(summary);
    },
    [notify, refreshSessions, refreshTasks, refreshWorktreeStatuses, repo]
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
        notify({ level: "error", message: `更新下载失败：${next.error || "请检查网络后重试"}` });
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
          notify({ level: "error", message: `检查更新失败：${next.error || "请稍后重试"}` });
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

  const handleStartUpdateDownload = useCallback(async () => {
    try {
      await AppService.startUpdateDownload();
    } catch (err) {
      notify({ level: "error", message: errorMessage("无法开始下载更新", err) });
    }
  }, [notify]);

  const executeRelaunchToUpdate = useCallback(async () => {
    setRelaunchConfirmCount(null);
    setRelaunchingUpdate(true);
    try {
      await flushSave();
      await AppService.relaunchToUpdate();
      if (!isMyGo()) {
        notify("预览模式：已模拟重启并完成更新");
        setRelaunchingUpdate(false);
      }
    } catch (err) {
      setRelaunchingUpdate(false);
      notify({ level: "error", message: errorMessage("重启更新失败", err) });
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
        notify({ level: "warning", message: "这份整理草稿已不存在（可能已合并或清理）" });
        return;
      }
      if (!(await switchContext({ kind: "task", taskId }, false))) return;
      showRightTab("ai");
    },
    [notify, refreshTasks, repo, showRightTab, switchContext, tasks]
  );

  // --- Dropped files: view them, unless they land on the inbox (its sheet, the 文件「+」 button or the running-import button) ---
  const viewDroppedPaths = useCallback(
    async (paths: string[]) => {
      if (!repo || paths.length === 0) return;
      const first = paths[0]!;
      const target = resolveDroppedFile(first, activeRootDir, repo.path);
      const hidden = (rel: string) => rel.split("/").some((seg) => seg.startsWith(".") || seg === "node_modules");
      if (paths.length > 1) {
        notify(`一次只能查看一个文件，已打开「${splitPath(first).name}」；想一起整理，拖进窗口时放到右半边「交给 Agent 整理导入」`);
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
        notify({ level: "error", message: errorMessage("无法打开", err) });
        return;
      }
      if (target.kind === "active" && activeCtx.kind !== "worktrees") {
        await switchFile(target.rel);
        return;
      }
      // In the main version (from a draft or the drafts overview): switch there and open it.
      setActiveFile(target.rel);
      await switchContext({ kind: "main" }, false);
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
      else notify({ level: "warning", message: "浏览器预览模式拿不到本地文件路径，无法查看；在 Iris 桌面版里可以" });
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
          ctx.notify({
            level: "success",
            message: `「${name}」整理完成`,
            action: { label: "查看结果", run: () => inboxRef.current?.open() },
          });
        } else if (status === "error") {
          ctx.notify({ level: "error", message: `「${name}」整理出错，原始文件已放进草稿的 inbox/ 目录` });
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

  // Merge confirmed by the backend: pull the merged result into the read-only main view.
  const handleMergeFinished = useCallback(
    async (taskId: string) => {
      if (!repo) return;
      const title = tasks.find((t) => t.id === taskId)?.title;
      notify({ level: "success", message: title ? `「${title}」已合并到正式版` : "已合并到正式版" });
      await refreshTasks(repo.path);
      void refreshWorktreeStatuses(repo.path, false);
      void runBackgroundSync(repo.path, true);
    },
    [notify, refreshTasks, refreshWorktreeStatuses, repo, runBackgroundSync, tasks]
  );

  // M8: discarding is undoable. The draft disappears at once and can't be reopened. When its
  // undo window ends (or the person leaves this knowledge base) the backend deletes it only if
  // it is still exactly in the state confirmed in the dialog; otherwise it is kept.
  onDeleteOutcomeRef.current = (entry, outcome) => {
    removeNoticeByKey(`discard:${entry.key}`);
    const sameRepo = repoRef.current?.path === entry.repoPath;
    if (outcome.kind === "kept" && sameRepo) {
      notify({ level: "warning", message: `「${entry.title}」：${outcome.reason}` });
    } else if (outcome.kind === "failed" && sameRepo) {
      notify({ level: "error", message: errorMessage(`删除草稿「${entry.title}」失败，已保留`, outcome.error) });
    }
    // Only refresh the knowledge base that is still open: never write A's drafts into B.
    if (sameRepo) {
      void refreshTasks(entry.repoPath);
      void refreshWorktreeStatuses(entry.repoPath, false);
    }
  };

  undoPendingDeleteRef.current = (key: string) => {
    const entry = pendingCtl.get(key);
    const result = pendingCtl.undo(key);
    if (result === "too-late") {
      notify({ level: "warning", message: "已经开始删除，来不及撤销了；如果它在确认后有改动，会被保留" });
      return;
    }
    if (result === "unknown" || !entry) {
      notify({ level: "warning", message: "这份草稿已经处理完了，无法撤销" });
      return;
    }
    removeNoticeByKey(`discard:${key}`);
    notify({ level: "success", message: `已恢复草稿「${entry.title}」` });
    if (repoRef.current?.path === entry.repoPath) {
      void switchContext({ kind: "task", taskId: entry.taskId }, false);
    }
  };

  // Leaving a knowledge base (switch, picker, close) settles its pending deletes. Hiding the
  // window doesn't; quitting or a crash drops them, so the draft is kept.
  useEffect(() => {
    void pendingCtl.settleOutside(repo?.path);
  }, [pendingCtl, repo?.path]);

  // Pin the draft's state when the discard dialog opens: unsaved edits are saved first, so the
  // snapshot is exactly what the person sees and agrees to throw away.
  useEffect(() => {
    if (!discardTarget || !repo) {
      setDiscardToken(null);
      return;
    }
    const taskId = discardTarget.id;
    const repoPath = repo.path;
    let cancelled = false;
    setDiscardToken({ taskId });
    void (async () => {
      try {
        await flushSaveRef.current();
        const token = await AppService.draftSnapshotToken(repoPath, taskId);
        if (!cancelled) setDiscardToken({ taskId, token });
      } catch (err) {
        if (!cancelled) setDiscardToken({ taskId, error: errorMessage("", err) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [discardTarget, repo]);

  const handleDiscardConfirm = async () => {
    if (!repo || !discardTarget) return;
    const target = discardTarget;
    const token = discardToken?.taskId === target.id ? discardToken.token : undefined;
    if (!token) return;
    setDiscardTarget(null);
    if (activeCtx.kind === "task" && activeCtx.taskId === target.id) {
      await switchContext({ kind: "main" }, false);
    }
    const entry = pendingCtl.confirm({ repoPath: repo.path, taskId: target.id, title: titleOf(target), token }, DISCARD_UNDO_MS);
    if (!entry) return; // already waiting or being deleted: never a second delete
    notify({
      level: "success",
      key: `discard:${entry.key}`,
      sticky: true,
      durationMs: DISCARD_UNDO_MS,
      message: `已放弃草稿「${entry.title}」，${DISCARD_UNDO_MS / 1000} 秒内可以撤销`,
      action: { label: "撤销", run: () => undoPendingDeleteRef.current(entry.key) },
    });
  };

  // Every time the cleanup dialog opens (top bar, merge tab, …) ask the backend afresh,
  // bound to this repo + draft (lib/cleanupCheck).
  const cleanupRepoPath = repo?.path;
  const cleanupTaskId = cleanupTarget?.id;
  useEffect(() => {
    if (!cleanupTaskId || !cleanupRepoPath) {
      setCleanupCheck(null);
      return;
    }
    return requestCleanupCheck(cleanupRepoPath, cleanupTaskId, AppService.checkDraftCleanup, setCleanupCheck);
  }, [cleanupRepoPath, cleanupTaskId]);
  const cleanupCheck = currentCleanupCheck(cleanupCheckState, cleanupRepoPath, cleanupTaskId);

  const handleCleanupConfirm = async () => {
    if (!repo || !cleanupTarget || cleaningUp) return;
    setCleaningUp(true);
    try {
      // The backend re-checks merge + dirty state and never forces the removal.
      await AppService.cleanupMergedDraft(repo.path, cleanupTarget.id);
      setCleanupTarget(null);
      setActiveCtx({ kind: "main" });
      const info = await AppService.syncRepo(repo.path);
      setRepo(info);
      await refreshTasks(repo.path);
      void refreshWorktreeStatuses(repo.path, false);
      await refreshTree(info.path);
      if (activeFile) {
        await loadFileContent(info.path, activeFile);
      }
      notify({ level: "success", message: "草稿已清理，正式版已同步到最新" });
    } catch (err) {
      notify({ level: "error", message: errorMessage("没有清理", err) });
      // Show the latest state in the still-open dialog.
      if (repo && cleanupTarget) {
        requestCleanupCheck(repo.path, cleanupTarget.id, AppService.checkDraftCleanup, setCleanupCheck);
      }
    } finally {
      setCleaningUp(false);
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

  const rightPanelSizeMode: RightPanelSizeMode = rightPanelTab === "outline" ? "compact" : "wide";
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
    const clamped = clampRightPanelWidth(next, bodyWidth);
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
      const startWidth = clampRightPanelWidth(measured, bodyWidth);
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
    const nextWidth = clampRightPanelWidth(drag.startWidth + dx, bodyWidth);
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
      const current = clampRightPanelWidth(measured, bodyWidth);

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
        commitRightPanelWidth(rightPanelSizeMode, getRightPanelMaxWidth(bodyWidth));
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
      const max = getRightPanelMaxWidth(bodyWidth);
      const current = clampRightPanelWidth(
        activeRightPanelWidth ?? getDefaultRightPanelWidth(rightPanelSizeMode, window.innerWidth),
        bodyWidth
      );
      el.setAttribute("aria-valuemax", String(max));
      el.setAttribute("aria-valuenow", String(current));
    };
    syncRightResizerAria();
    window.addEventListener("resize", syncRightResizerAria);
    return () => window.removeEventListener("resize", syncRightResizerAria);
  }, [activeRightPanelWidth, rightPanelOpen, rightPanelSizeMode]);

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
      : `Agent 草稿「${titleOf(activeTask)}」`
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
          <RotateCw size={16} className="u-accent" />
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
      <p className="dialog-copy">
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
        </div>
        {openingTarget ? <div className="top-loading-bar" role="progressbar" aria-label="正在打开知识库" /> : null}
        <div className="welcome-panel">
          <div>
            <div className="welcome-brand">
              <IrisLogo size={42} className="welcome-logo" />
              <h1 className="welcome-title">Iris</h1>
            </div>
            <p className="welcome-sub">安静的团队文档空间：读正式版，在草稿里改，再合并回去。</p>
            {/* L7: the core model as three steps instead of one long sentence */}
            <ol className="welcome-steps" aria-label="Iris 怎么工作">
              <li className="welcome-step">
                <span className="welcome-step-icon is-main">
                  <Lock size={14} aria-hidden="true" />
                </span>
                <strong>正式版</strong>
                <span>永远是最新的，只读，不怕改坏</span>
              </li>
              <li className="welcome-step-arrow" aria-hidden="true">
                <ArrowRight size={14} />
              </li>
              <li className="welcome-step">
                <span className="welcome-step-icon is-draft">
                  <Edit3 size={14} aria-hidden="true" />
                </span>
                <strong>草稿</strong>
                <span>点「开始编辑」自动创建；你和 AI 都在这里改</span>
              </li>
              <li className="welcome-step-arrow" aria-hidden="true">
                <ArrowRight size={14} />
              </li>
              <li className="welcome-step">
                <span className="welcome-step-icon is-merge">
                  <GitMerge size={14} aria-hidden="true" />
                </span>
                <strong>合并</strong>
                <span>AI 把草稿合并回正式版，有冲突才问你</span>
              </li>
            </ol>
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
                      {isOpeningThis ? <RefreshCw size={13} className="icon-spin u-accent" /> : null}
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
        <Toaster notices={notices} onDismiss={dismissNotice} />
      </div>
    );
  }

  // Files without an outline (CSV, PDF, images…) don't keep an empty outline column open;
  // the panel comes back by itself on the next document that has one.
  const outlineUnavailable =
    rightPanelTab === "outline" &&
    outline.length === 0 &&
    Boolean(fileStat) &&
    fileStat?.kind !== "markdown" &&
    fileStat?.kind !== "code";
  const panelVisible = rightPanelOpen && !outlineUnavailable;

  const bodyGridClass = !panelVisible
    ? "document-body"
    : rightPanelTab === "outline"
    ? "document-body with-right-compact"
    : "document-body with-right-wide";

  const hasAnyRunningAgent = runningTaskIds.length > 0 || runningSessionKeys.length > 0;
  // When the AI or merge tab is open it holds the screen's one solid primary action,
  // so the topbar's primary button steps back to a regular (or soft-active) button.
  const panelOwnsPrimary = panelVisible && (rightPanelTab === "ai" || rightPanelTab === "submit");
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
      {/* Left Sidebar */}
      <aside
        ref={sidebarRef}
        className="sidebar"
        aria-label="知识库导航"
        aria-hidden={!sidebarOpen}
        inert={!sidebarOpen}
      >
        <div className="sidebar-inner">
          {/* Integrated macOS traffic-light strip */}
          <div className="sidebar-titlebar drag-region">
            <button
              type="button"
              className="icon-btn"
              onClick={() => setSidebarOpen(false)}
              aria-label="收起侧边栏"
              title="收起侧边栏 (⌘\)"
            >
              <PanelLeft size={15} />
            </button>
            <div className="sidebar-actions">
              <SettingsMenu settings={settings} env={env} onChange={updateSettings} />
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
                className={`nav-item ${activeCtx.kind === "main" ? "active" : ""}`}
                onClick={() => void switchContext({ kind: "main" }, true)}
              >
                <span className={`status-dot ${isGitRepo ? "main" : "plain"}`} />
                <span className="nav-item-label">{isGitRepo ? "最新正式版" : "浏览文件夹"}</span>
                {/* Read-only is a constraint, not a success state: neutral pill with a lock (L3). */}
                {isGitRepo ? (
                  <span className="count-pill readonly-pill" title="正式版只读，编辑会自动创建草稿">
                    <Lock size={10} aria-hidden="true" />
                    只读
                  </span>
                ) : null}
              </button>
              {isGitRepo ? (
                <button
                  type="button"
                  className={`nav-item ${activeCtx.kind === "worktrees" ? "active" : ""}`}
                  onClick={() => void switchContext({ kind: "worktrees" }, false)}
                  title="查看全部草稿的进度、审核与清理状态 (⌘⇧G)"
                >
                  <Layers size={14} className="nav-item-icon" aria-hidden="true" />
                  <span className="nav-item-label">草稿总览</span>
                  {(() => {
                    const cleanableCount = (worktreeReport?.items ?? []).filter(
                      (it) => it.canCleanSafely
                    ).length;
                    const totalCount = worktreeReport?.items.length ?? tasks.length;
                    if (cleanableCount > 0) {
                      return (
                        <span className="count-pill success" title={`${cleanableCount} 个可安全清理`}>
                          {cleanableCount} 可清理
                        </span>
                      );
                    }
                    if (totalCount > 0) {
                      return <span className="count-pill">{totalCount}</span>;
                    }
                    return null;
                  })()}
                </button>
              ) : null}
            </div>

            {/* Drafts: every worktree is a draft, whether you or an agent created it; its conversations live in the right panel */}
            <div className="nav-section">
              <div className="nav-section-header">
                <span title="正在进行的草稿；已失效或其他人的全部草稿在「草稿总览」">进行中</span>
                {isGitRepo ? (
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    onClick={() => setNewTaskOpen(true)}
                    title="新建草稿"
                    aria-label="新建草稿"
                  >
                    <Plus size={13} />
                  </button>
                ) : null}
              </div>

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
              ) : liveTasks.length === 0 ? (
                <div className="u-hint u-hint-pad">
                  还没有草稿，点「开始编辑」会自动创建
                </div>
              ) : (
                <>
                  {(showAllDrafts
                    ? liveTasks
                    : visibleDrafts(liveTasks, SIDEBAR_DRAFT_LIMIT, activeCtx.kind === "task" ? activeCtx.taskId : null)
                  ).map((t) => {
                    const isSelected = activeCtx.kind === "task" && activeCtx.taskId === t.id;
                    const activity = draftActivity.get(t.id);
                    const isRunning = runningSet.has(t.id) || Boolean(activity?.replying);
                    const byAgent = t.owner === "external";
                    const creator = byAgent ? (activity ? agentLabel(activity.latestAgent) : "Agent") : "";
                    const phase = byAgent ? null : phaseOf(t);
                    const phaseInfo = phase ? phaseMeta(phase, { hasPR: Boolean(t.pr) }) : null;
                    const dotClass = phase ? phaseDotClass(phase) : "external";
                    return (
                      <button
                        key={t.id}
                        type="button"
                        className={`nav-item ${isSelected ? "active" : ""}`}
                        onClick={() => void switchContext({ kind: "task", taskId: t.id }, true)}
                        title={`${titleOf(t)}${byAgent ? `\n由 ${creator} 创建，在 Iris 中只读` : ""}${
                          t.branch ? `\n分支：${t.branch}` : ""
                        }\n路径：${t.worktreePath}`}
                      >
                        <span className={`status-dot ${dotClass} ${isRunning ? "is-pulsing" : ""}`} />
                        <span className="nav-item-label">{titleOf(t)}</span>
                        {byAgent ? (
                          <span className={`agent-mini-tag ${activity ? `agent-${activity.latestAgent}` : ""}`}>
                            {creator}
                          </span>
                        ) : null}
                        {isRunning && phase !== "merging" ? (
                          <span className="count-pill accent">AI 中</span>
                        ) : phase && phase !== "editing" && phaseInfo ? (
                          <span className={`count-pill ${phaseInfo.tone}`} title={phaseInfo.label}>
                            {phaseInfo.short}
                          </span>
                        ) : t.changedFiles.length > 0 ? (
                          <span className="count-pill accent" title={`${t.changedFiles.length} 个改动`}>
                            {t.changedFiles.length}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                  {liveTasks.length > SIDEBAR_DRAFT_LIMIT ? (
                    <button
                      type="button"
                      className="nav-more-btn"
                      onClick={() => setShowAllDrafts((v) => !v)}
                    >
                      {showAllDrafts ? "收起" : `显示全部 ${liveTasks.length} 份草稿`}
                    </button>
                  ) : null}
                  {/* The overview also lists stale and finished drafts, so its count can be larger. */}
                  <button
                    type="button"
                    className="nav-more-btn"
                    onClick={() => void switchContext({ kind: "worktrees" }, false)}
                    title="在草稿总览里查看全部草稿的进度和清理状态 (⌘⇧G)"
                  >
                    全部 {Math.max(liveWorktreeReport?.items.length ?? 0, liveTasks.length)} 份草稿 →
                  </button>
                </>
              )}
            </div>

            {/* File Tree */}
            <div className="nav-section" style={{ flex: 1 }}>
              <div className="nav-section-header">
                <span>文件</span>
                <ActionMenu
                  label="新建或导入"
                  triggerTitle="新建文件、文件夹，或让 Agent 整理导入资料"
                  triggerClassName={`icon-btn nav-section-btn ${inboxDropHover ? "is-drop-hover" : ""}`}
                  trigger={<Plus size={13} aria-hidden="true" />}
                  triggerProps={{ [INBOX_DROP_ZONE_ATTR]: "", ...inboxButtonDropHandlers }}
                  items={[
                    {
                      key: "file",
                      label: "新建文件",
                      hint: "⌘N",
                      icon: <FilePlus2 size={13} />,
                      title: !isGitRepo ? "需先初始化 Git" : isEditableTask ? undefined : "将自动创建草稿",
                      onSelect: () => startInlineCreate("file", ""),
                    },
                    {
                      key: "folder",
                      label: "新建文件夹",
                      icon: <FolderPlus size={13} />,
                      title: !isGitRepo ? "需先初始化 Git" : isEditableTask ? undefined : "将自动创建草稿",
                      onSelect: () => startInlineCreate("folder", ""),
                    },
                    {
                      key: "import",
                      label: "导入资料…",
                      icon: <Inbox size={13} />,
                      title: "把文件、文件夹、链接或文字交给 Agent 整理进项目（也可以直接拖进窗口）",
                      separatorBefore: true,
                      onSelect: () => inboxRef.current?.open(),
                    },
                  ]}
                />
              </div>
              <FileTree
                nodes={files}
                activePath={activeFile}
                changedPaths={changedFileSet}
                inlineCreate={inlineCreate}
                onSelect={handleSelectFileClick}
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
            {!sidebarOpen ? (
              <button
                ref={sidebarToggleRef}
                type="button"
                className="icon-btn"
                onClick={() => setSidebarOpen(true)}
                aria-label="展开侧边栏"
                title="展开侧边栏 (⌘\)"
              >
                <PanelLeft size={16} />
              </button>
            ) : null}

            <span
              className={`mode-badge ${
                activeCtx.kind === "worktrees"
                  ? "task"
                  : isEditableTask
                  ? "task"
                  : isExternalAgent
                  ? "external"
                  : isGitRepo
                  ? "main"
                  : "plain"
              }`}
            >
              {activeCtx.kind === "worktrees"
                ? "总览"
                : isEditableTask
                ? "草稿"
                : isExternalAgent
                ? "Agent 草稿"
                : isGitRepo
                ? "正式版"
                : "本地文件夹"}
            </span>

            {activeCtx.kind === "worktrees" ? (
              <div className="breadcrumb" title={`${repo.name} · ${repo.path}`}>
                <strong>草稿总览</strong>
                <span className="breadcrumb-sub">
                  {repo.name}
                  {repo.defaultBranch ? ` · ${repo.defaultBranch}` : ""}
                </span>
              </div>
            ) : (
              <div className="breadcrumb" title={activeFile}>
                <strong>{activeFile ? fileBaseName(activeFile) : "未打开文件"}</strong>
                {activeFile.includes("/") ? (
                  <span className="breadcrumb-sub">
                    {activeFile}
                  </span>
                ) : null}
              </div>
            )}
          </div>

          <div className="topbar-right">
            {activeCtx.kind === "worktrees" ? (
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
                {isEditableTask ? (
                  <span className="save-state">
                    {saveState === "saving"
                      ? "正在保存…"
                      : saveState === "dirty"
                      ? "未保存"
                      : "已保存"}
                  </span>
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

                {/* Importing is a low-frequency action (文件区「+」→ 导入资料…); the topbar only shows running imports. */}
                {runningIngestCount > 0 ? (
                  <button
                    type="button"
                    className={`btn inbox-topbar-btn ${inboxDropHover ? "is-drop-hover" : ""} ${inboxOpen ? "btn-soft-active" : ""}`}
                    onClick={() => inboxRef.current?.open()}
                    title="Agent 正在整理导入的资料，点击查看进度"
                    {...{ [INBOX_DROP_ZONE_ATTR]: "" }}
                    {...inboxButtonDropHandlers}
                  >
                    <span className="pulse-dot" aria-hidden="true" />
                    整理中 {runningIngestCount}
                  </button>
                ) : null}

                {/* Direct AI Edit Sidebar Launcher — uses soft active style so only 1 solid btn-primary exists */}
                <button
                  type="button"
                  className={`btn ${panelVisible && rightPanelTab === "ai" ? "btn-soft-active" : ""}`}
                  onClick={() => openRightTab("ai")}
                  title={hasAnyRunningAgent ? "AI 正在修改，点击查看进度 (⌘I)" : "让 agy / Claude / Codex 修改当前文档 (⌘I)"}
                >
                  {hasAnyRunningAgent ? <span className="pulse-dot" aria-hidden="true" /> : <MessageSquareCode size={14} aria-hidden="true" />}
                  AI 修改
                </button>

                {activeCtx.kind === "main" && !isGitRepo ? (
                  <button
                    type="button"
                    className={`btn ${panelOwnsPrimary ? "" : "btn-primary"}`}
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
                    className={`btn ${panelOwnsPrimary ? "" : "btn-primary"}`}
                    onClick={handleQuickStartEdit}
                    disabled={creatingTask}
                  >
                    <Edit3 size={14} />
                    {creatingTask ? "正在创建草稿…" : "开始编辑"}
                  </button>
                ) : isEditableTask && activeTask ? (
                  <button
                    type="button"
                    className={`btn ${
                      panelVisible && rightPanelTab === "submit"
                        ? "btn-soft-active"
                        : panelOwnsPrimary
                        ? ""
                        : "btn-primary"
                    }`}
                    onClick={async () => {
                      if (saveTimerRef.current || saveState === "dirty") await flushSave();
                      if (activePhase === "merged") {
                        setCleanupTarget(activeTask);
                        return;
                      }
                      showRightTab("submit");
                    }}
                  >
                    {activePhase === "merged" ? (
                      <Trash2 size={14} aria-hidden="true" />
                    ) : (
                      <GitMerge size={14} aria-hidden="true" />
                    )}
                    {phasePrimaryAction(activePhase ?? "editing")}
                  </button>
                ) : isExternalAgent && activeTask ? (
                  <button
                    type="button"
                    className={`btn ${
                      panelVisible && rightPanelTab === "submit"
                        ? "btn-soft-active"
                        : panelOwnsPrimary
                        ? ""
                        : "btn-primary"
                    }`}
                    onClick={() => showRightTab("submit")}
                    title={`复制 ${agentNameFor(activeTask)} 的草稿为你的草稿，再合并到正式版`}
                  >
                    <GitMerge size={14} aria-hidden="true" />
                    合并这份草稿…
                  </button>
                ) : null}

                {/* One toggle for the whole right panel; its tabs (AI 修改 / 合并 / 大纲) live inside it. */}
                <button
                  type="button"
                  className={`icon-btn ${panelVisible ? "is-active" : ""}`}
                  ref={panelToggleRef}
                  onClick={() => (panelVisible ? setRightPanelOpen(false) : showRightTab(outlineUnavailable ? "ai" : rightPanelTab))}
                  title={
                    panelVisible
                      ? "隐藏侧栏"
                      : outlineUnavailable
                      ? "这个文件没有大纲；打开侧栏的 AI 修改"
                      : "显示侧栏（AI 修改 / 合并 / 大纲）"
                  }
                  aria-label={panelVisible ? "隐藏右侧栏" : "显示右侧栏"}
                  aria-pressed={panelVisible}
                >
                  <PanelRight size={16} />
                </button>
              </>
            )}
          </div>
        </header>

        {/* Smooth Grid-Animated Task / External Agent Context Banner */}
        <div className={`context-banner-wrap ${activeTask && activeCtx.kind === "task" ? "open" : ""}`}>
          <div className="context-banner-inner">
            {activeTask && activeCtx.kind === "task" ? (
              <div className={`context-banner ${isEditableTask ? "task" : "external"}`}>
                <div className="context-banner-info">
                  <GitBranch size={14} />
                  <strong
                    title={`${activeTask.branch ? `分支：${activeTask.branch}\n` : ""}路径：${activeTask.worktreePath}`}
                  >
                    {titleOf(activeTask)}
                  </strong>
                  {isExternalAgent && activeTask.branch && titleOf(activeTask) !== activeTask.branch ? (
                    <span className="context-branch-hint" title="Agent 工作的分支">
                      {activeTask.branch}
                    </span>
                  ) : null}
                  <span className="u-secondary">
                    {activeTask.changedFiles.length > 0
                      ? `${activeTask.changedFiles.length} 个文件有改动`
                      : "暂无改动"}
                  </span>
                  {activePhase && activePhase !== "editing" ? (
                    <span className={`count-pill ${phaseMeta(activePhase, { hasPR: Boolean(activeTask.pr) }).tone}`}>
                      {phaseMeta(activePhase, { hasPR: Boolean(activeTask.pr) }).label}
                    </span>
                  ) : null}
                  {activeTask.pr ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => activeTask.pr && AppService.openExternalURL(activeTask.pr.url)}
                      title={`在 GitHub 中打开合并请求 #${activeTask.pr.number}`}
                    >
                      GitHub #{activeTask.pr.number}
                    </button>
                  ) : null}
                </div>

                <div className="context-banner-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setDiffOpen(true)}
                  >
                    <FileDiff size={13} aria-hidden="true" />
                    查看改动
                  </button>
                  {isEditableTask ? (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => setDiscardTarget(activeTask)}
                      title="删除这份草稿及其全部改动"
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      放弃草稿
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => AppService.revealInFinder(activeTask.worktreePath)}
                    >
                      <FolderOpen size={13} aria-hidden="true" />
                      在 Finder 中显示
                    </button>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </div>

        {/* Main Body: Full-Page Worktree Status Tracker OR Document Body + Non-Blocking Right Panel */}
        {activeCtx.kind === "worktrees" ? (
          <WorktreeStatusPage
            repo={repo}
            report={liveWorktreeReport}
            loading={loadingWorktrees}
            refreshingRemote={refreshingWorktreesRemote}
            runningTaskIds={runningSet}
            runningSessionKeys={runningSessionSet}
            agentSessions={agentSessions}
            mergeStatuses={mergeStatuses}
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
        ) : (
        <div
          ref={documentBodyRef}
          className={`${bodyGridClass} ${resizingRightPanel ? "is-resizing-right-panel" : ""}`}
          style={documentBodyStyle}
        >
          {!activeFile ? (
            <div className="document-scroll scroller empty-center">
              <div className="empty-center-inner">
                <p>从左侧选择一个文件开始阅读</p>
                <button type="button" className="btn" onClick={() => startInlineCreate("file", "")}>
                  <FilePlus2 size={14} aria-hidden="true" />
                  新建文件
                </button>
              </div>
            </div>
          ) : !fileStat || fileStat.kind === "markdown" ? (
            isEditableTask ? (
              <MarkdownEditor
                ref={docScrollRef}
                value={content}
                fileKey={`${activeRootDir}::${activeFile}`}
                onChange={handleEditorChange}
                onSaveNow={() => void flushSave()}
                onWikiLink={handleWikiLink}
                onOpenExternalURL={handleOpenExternalURL}
                onRelativeLink={handleRelativeLink}
              />
            ) : (
              <MarkdownReader
                ref={docScrollRef}
                content={content}
                onWikiLink={handleWikiLink}
                onOpenExternalURL={handleOpenExternalURL}
                onRelativeLink={handleRelativeLink}
              />
            )
          ) : fileStat.kind === "code" ? (
            <CodeViewer
              ref={docScrollRef}
              value={content}
              filePath={activeFile}
              fileKey={`${activeRootDir}::${activeFile}`}
              readOnly={!isEditableTask}
              onChange={handleEditorChange}
              onSaveNow={() => void flushSave()}
              onCopy={(text) => {
                void AppService.copyText(text);
                notify("已复制源码到剪贴板");
              }}
              onOutlineChange={setCodeOutline}
              onActiveLineChange={setActiveCodeLine}
            />
          ) : (
            <RichFileViewer
              ref={docScrollRef}
              stat={fileStat}
              content={content}
              fileUrl={fileUrl}
              fileKey={`${activeRootDir}::${activeFile}`}
              readOnly={!isEditableTask}
              onChange={handleEditorChange}
              onSaveNow={() => void flushSave()}
              onCopy={(text) => {
                void AppService.copyText(text);
                notify("已复制到剪贴板");
              }}
              onOutlineChange={setCodeOutline}
              onActiveLineChange={setActiveCodeLine}
              onOpenExternal={() => {
                void AppService.openFileExternal(activeRootDir, activeFile).catch((err) =>
                  notify({ level: "error", message: errorMessage("打开失败", err) })
                );
              }}
              onRevealInFinder={() => {
                void AppService.revealInFinder(`${activeRootDir}/${activeFile}`);
              }}
            />
          )}

          {panelVisible ? (
            <div
              ref={rightPanelResizerRef}
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="调整右侧边栏宽度"
              aria-valuemin={RIGHT_PANEL_MIN_WIDTH}
              aria-valuemax={getRightPanelMaxWidth()}
              aria-valuenow={clampRightPanelWidth(
                activeRightPanelWidth ?? getDefaultRightPanelWidth(rightPanelSizeMode)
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
            open={panelVisible}
            tab={rightPanelTab}
            panelRef={rightPanelRef}
            onTabChange={setRightPanelTab}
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
            onAdoptAgentDraft={handleAdoptAgentDraft}
            preferredRunner={settings.runner}
            agentNameFor={agentNameFor}
            onFlushSave={handleFlushSave}
            onSubmitted={handleSubmitted}
            onRequestCleanup={setCleanupTarget}
            onAgentEditFinished={handleAgentEditFinished}
            onMergeFinished={handleMergeFinished}
            onRunningTasksChange={setRunningTaskIds}
            onMergeStatusesChange={setMergeStatuses}
            mergedLocally={activeTask ? mergedLocallyIds.has(activeTask.id) : false}
            onOpenDiff={handleOpenDiffModal}
            onRevealTab={showRightTab}
            outlineAvailable={!(outline.length === 0 && Boolean(fileStat) && fileStat?.kind !== "markdown" && fileStat?.kind !== "code")}
            onNotify={notify}
          />
        </div>
        )}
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
        onClose={() => setPreviewPath(null)}
        onSendToInbox={(p) => {
          setPreviewPath(null);
          inboxRef.current?.add({ paths: [p] });
        }}
        onOpenAsRepo={(p) => {
          setPreviewPath(null);
          void handleOpenRepoPath(p);
        }}
        onNotify={notify}
      />

      <InboxCapture
        ref={inboxRef}
        enabled={Boolean(repo)}
        repoPath={repo.path}
        isGitRepo={isGitRepo}
        env={env}
        preferredRunner={settings.runner}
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
        task={diffTarget ?? activeTask}
        displayTitle={(diffTarget ?? activeTask) ? titleOf((diffTarget ?? activeTask)!) : undefined}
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
        <p className="dialog-copy is-secondary">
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

      {/* Discard Draft Confirmation Dialog (undoable for a few seconds, see handleDiscardConfirm) */}
      <NativeDialog
        open={Boolean(discardTarget)}
        onClose={() => setDiscardTarget(null)}
        title={
          <>
            <Trash2 size={16} className="u-danger" />
            放弃这份草稿？
          </>
        }
        footer={
          <>
            <button
              type="button"
              className="btn btn-danger"
              disabled={!discardToken?.token || discardToken.taskId !== discardTarget?.id}
              onClick={() => void handleDiscardConfirm()}
            >
              {discardToken && !discardToken.token && !discardToken.error ? "正在确认草稿状态…" : "放弃草稿"}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setDiscardTarget(null)}
              data-autofocus=""
              autoFocus
            >
              保留草稿
            </button>
          </>
        }
      >
        <p className="dialog-copy">
          放弃 <strong>「{discardTarget ? titleOf(discardTarget) : ""}」</strong> 后，{DISCARD_UNDO_MS / 1000}{" "}
          秒内可以撤销；之后这份草稿和其中的改动会被删除。如果这期间它又有了改动（比如 AI 还在写），会自动保留。正式版不受影响。
        </p>
        {discardToken?.error ? (
          <div className="notice-banner warn">无法确认这份草稿的状态，所以不能放弃：{discardToken.error}</div>
        ) : null}
        {discardTarget && discardTarget.changedFiles.length > 0 ? (
          <div className="discard-files">
            <div className="u-hint">会丢掉这 {discardTarget.changedFiles.length} 个文件的改动：</div>
            <ul>
              {discardTarget.changedFiles.slice(0, 6).map((f) => (
                <li key={f.path}>{f.path}</li>
              ))}
              {discardTarget.changedFiles.length > 6 ? (
                <li className="u-hint">还有 {discardTarget.changedFiles.length - 6} 个…</li>
              ) : null}
            </ul>
          </div>
        ) : null}
      </NativeDialog>

      {/* Post-Merge Cleanup Confirmation Dialog: re-checked on the backend, never forced */}
      <NativeDialog
        open={Boolean(cleanupTarget)}
        onClose={() => !cleaningUp && setCleanupTarget(null)}
        title={
          <>
            <Trash2 size={16} className="u-danger" />
            清理这份草稿？
          </>
        }
        footer={
          <>
            {cleanupCheck?.result && !cleanupCheck.result.safe && cleanupTarget ? (
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  const target = cleanupTarget;
                  setCleanupTarget(null);
                  setDiscardTarget(target);
                }}
              >
                改为放弃草稿…
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-danger"
                disabled={!cleanupCheck?.result?.safe || cleaningUp}
                onClick={() => void handleCleanupConfirm()}
              >
                {cleaningUp ? "正在清理…" : "清理草稿"}
              </button>
            )}
            <button
              type="button"
              className="btn"
              disabled={cleaningUp}
              onClick={() => setCleanupTarget(null)}
              data-autofocus=""
              autoFocus
            >
              先保留
            </button>
          </>
        }
      >
        {!cleanupCheck?.result && !cleanupCheck?.error ? (
          <p className="dialog-copy is-secondary">正在确认这份草稿的改动是否都已进入正式版…</p>
        ) : cleanupCheck.error ? (
          <div className="notice-banner warn">无法确认能否安全清理：{cleanupCheck.error}</div>
        ) : cleanupCheck.result && !cleanupCheck.result.safe ? (
          <div className="notice-banner warn">
            {cleanupCheck.result.reason} 先把这些改动合并到正式版，或者改为放弃草稿（10 秒内可撤销）。
          </div>
        ) : (
          <p className="dialog-copy">
            已确认 <strong>「{cleanupTarget ? titleOf(cleanupTarget) : ""}」</strong> 的改动都在正式版里了。清理会删除这份草稿，并同步最新正式版。
          </p>
        )}
      </NativeDialog>

      {relaunchConfirmDialog}

      <Toaster notices={notices} onDismiss={dismissNotice} />
    </div>
  );
}
