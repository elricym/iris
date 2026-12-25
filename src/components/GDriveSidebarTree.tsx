import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bookmark,
  BookmarkMinus,
  BookmarkPlus,
  ChevronRight,
  Download,
  Ellipsis,
  File,
  FileText,
  Folder,
  FolderPlus,
  Lock,
  Plug,
  Plus,
  Presentation,
  RefreshCw,
  Search,
  Settings2,
  Table,
  X,
} from "lucide-react";
import { anchorBelow, BookmarkMenu, type MenuAnchor } from "./BookmarkFolderPicker";
import type { GDriveNode, GDriveSidebarState } from "../mygo";
import { connectionChanged, syncStatusText } from "../lib/notionTree";
import {
  gdriveAncestorsOf,
  gdriveFilterRows,
  gdriveNodeTitle,
  gdriveRowAction,
  gdriveVisibleRows,
  isGDriveExpandable,
  loadGDriveExpanded,
  saveGDriveExpanded,
  type GDriveRow,
} from "../lib/gdriveTree";

export interface GDriveSidebarTreeProps {
  state: GDriveSidebarState | null;
  activeId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenFile: (id: string) => void;
  onExpand: (id: string) => Promise<void>;
  onSync: () => void;
  onOpenSettings: () => void;
  onPickFiles: () => void;
  onOpenPicker: (query?: string) => void;
  onUnmount: (id: string) => void;
  isBookmarked?: (id: string) => boolean;
  onToggleBookmark?: (node: GDriveNode) => void;
  onImport?: (node: GDriveNode) => void;
  importBlockedReason?: string;
  onRowPointerDown?: (node: GDriveNode, e: React.PointerEvent) => void;
}

type RowMenu = { node: GDriveNode; anchor: MenuAnchor };

function GDriveNodeIcon({ node }: { node: Pick<GDriveNode, "kind" | "inaccessible"> }) {
  if (node.inaccessible) return <Lock size={13} className="notion-row-icon" aria-hidden="true" />;
  switch (node.kind) {
    case "folder":
      return <Folder size={13} className="notion-row-icon" aria-hidden="true" />;
    case "doc":
      return <FileText size={13} className="notion-row-icon" aria-hidden="true" />;
    case "sheet":
      return <Table size={13} className="notion-row-icon" aria-hidden="true" />;
    case "slide":
      return <Presentation size={13} className="notion-row-icon" aria-hidden="true" />;
    default:
      return <File size={13} className="notion-row-icon" aria-hidden="true" />;
  }
}

export type GDriveRowAction = "bookmark" | "unbookmark" | "import" | "import-folder";

export function gdriveRowActions(
  node: Pick<GDriveNode, "kind" | "inaccessible">,
  bookmarked: boolean,
  canBookmark: boolean,
  canImport: boolean
): GDriveRowAction[] {
  const out: GDriveRowAction[] = [];
  if (node.kind === "folder") {
    if (canImport && !node.inaccessible) out.push("import-folder");
    return out;
  }
  if (canBookmark && (bookmarked || !node.inaccessible)) out.push(bookmarked ? "unbookmark" : "bookmark");
  if (canImport && !node.inaccessible) out.push("import");
  return out;
}

/**
 * The sidebar's Google Drive section: mirrors mounted Drive files and folders
 * read-only from the local cache with quick filter, incremental sync status,
 * bookmark/import actions, and one-click OnePick file authorization.
 */
export function GDriveSidebarTree({
  state,
  activeId,
  open,
  onOpenChange,
  onOpenFile,
  onExpand,
  onSync,
  onOpenSettings,
  onPickFiles,
  onOpenPicker,
  onUnmount,
  isBookmarked,
  onToggleBookmark,
  onImport,
  importBlockedReason,
  onRowPointerDown,
}: GDriveSidebarTreeProps) {
  useLocale();
  const [menu, setMenu] = useState<RowMenu | null>(null);
  const connected = Boolean(state?.connected);
  const syncing = Boolean(state?.syncing);
  const pickerOnly = Boolean(state?.pickerOnly);
  const [expanded, setExpanded] = useState<Set<string>>(() => loadGDriveExpanded());
  const [loading, setLoading] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const attempted = useRef(new Set<string>());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => setNow(Date.now()), [state?.lastSyncedAt, state?.syncing]);

  const scopeKey = connected ? state?.scopeKey ?? "" : "";
  const scopeRef = useRef<string | null>(null);
  useEffect(() => {
    const changed = connectionChanged(scopeRef.current, scopeKey);
    scopeRef.current = scopeKey;
    if (!changed && connected) return;
    setFilter("");
    setLoading(new Set());
    setMenu(null);
    attempted.current.clear();
  }, [connected, scopeKey]);

  const openMenu = useCallback((node: GDriveNode, e: React.MouseEvent<HTMLElement>) => {
    e.preventDefault();
    const trigger = e.currentTarget;
    setMenu((cur) => {
      if (e.type === "click" && cur?.anchor.trigger === trigger) return null;
      return { node, anchor: e.type === "contextmenu" ? { x: e.clientX, y: e.clientY, trigger } : anchorBelow(trigger) };
    });
  }, []);

  const hasRowActions = useCallback(
    (node: GDriveNode) => gdriveRowActions(node, Boolean(isBookmarked?.(node.id)), Boolean(onToggleBookmark), Boolean(onImport)).length > 0,
    [isBookmarked, onImport, onToggleBookmark]
  );

  const updateExpanded = useCallback((fn: (cur: Set<string>) => Set<string>) => {
    setExpanded((cur) => {
      const next = fn(cur);
      saveGDriveExpanded(next);
      return next;
    });
  }, []);

  const load = useCallback(
    async (id: string) => {
      setLoading((cur) => new Set(cur).add(id));
      try {
        await onExpand(id);
      } catch {
        updateExpanded((cur) => {
          const next = new Set(cur);
          next.delete(id);
          return next;
        });
      } finally {
        setLoading((cur) => {
          const next = new Set(cur);
          next.delete(id);
          return next;
        });
      }
    },
    [onExpand, updateExpanded]
  );

  const toggle = useCallback(
    (node: GDriveNode) => {
      if (expanded.has(node.id)) {
        updateExpanded((cur) => {
          const next = new Set(cur);
          next.delete(node.id);
          return next;
        });
        return;
      }
      updateExpanded((cur) => new Set(cur).add(node.id));
      if (!node.childrenLoaded && !loading.has(node.id)) void load(node.id);
    },
    [expanded, load, loading, updateExpanded]
  );

  // Auto-expand ancestors of the active file.
  useEffect(() => {
    if (!activeId || !state) return;
    const anc = gdriveAncestorsOf(state, activeId);
    if (anc.length === 0) return;
    updateExpanded((cur) => {
      if (anc.every((id) => cur.has(id))) return cur;
      const next = new Set(cur);
      for (const id of anc) next.add(id);
      return next;
    });
  }, [activeId, state, updateExpanded]);

  const rows = useMemo(
    () => (filter.trim() ? gdriveFilterRows(state, filter) : gdriveVisibleRows(state, expanded)),
    [state, filter, expanded]
  );
  const mountedIds = useMemo(() => new Set((state?.mounts ?? []).map((m) => m.id)), [state?.mounts]);
  const hasMounts = (state?.rootIds?.length ?? 0) > 0;
  const syncLabel = connected ? syncStatusText(state, now) : "";

  return (
    <section className="sidebar-section notion-section" aria-label="Google Drive">
      <div className="sidebar-section-header notion-header">
        <button
          type="button"
          className="notion-header-toggle"
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
        >
          <ChevronRight size={13} className={`tree-chevron ${open ? "open" : ""}`} aria-hidden="true" />
          <span>Google Drive</span>
          {connected && state?.accountLabel ? (
            <span className="notion-workspace" title={state.accountLabel}>
              {state.workspaceName || state.accountLabel}
            </span>
          ) : null}
        </button>
        {connected ? (
          <div className="notion-header-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={onSync}
              disabled={syncing}
              title={syncLabel ? `${tr("立即同步 Google Drive")}（${syncLabel}）` : tr("立即同步 Google Drive")}
              aria-label={tr("立即同步 Google Drive")}
            >
              <RefreshCw size={12} className={syncing ? "icon-spin" : ""} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={pickerOnly ? onPickFiles : () => onOpenPicker()}
              title={pickerOnly ? tr("从 Google Drive 选择文件") : tr("管理挂载的 Google Drive 内容")}
              aria-label={pickerOnly ? tr("从 Google Drive 选择文件") : tr("管理挂载的 Google Drive 内容")}
            >
              <Plus size={12} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onOpenSettings}
              title={tr("Google Drive 设置")}
              aria-label={tr("Google Drive 设置")}
            >
              <Settings2 size={12} />
            </button>
          </div>
        ) : null}
      </div>

      <div className="notion-section-body" hidden={!open}>
        {!connected ? (
          <div className="notion-connect-card">
            <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
              <Plug size={12} aria-hidden="true" />
              {tr("连接 Google Drive…")}
            </button>
          </div>
        ) : (
          <>
            {state?.needsReauth ? (
              <div className="notion-alert" role="alert">
                <span>{tr("Google Drive 授权已失效，请重新登录")}</span>
                <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
                  {tr("重新连接")}
                </button>
              </div>
            ) : state?.lastError ? (
              <div className="notion-sync-time is-error" title={state.lastError}>
                {state.lastError}
              </div>
            ) : syncLabel ? (
              <div className="notion-sync-time">{syncLabel}</div>
            ) : null}

            {!hasMounts ? (
              <div className="notion-connect-card">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={pickerOnly ? onPickFiles : () => onOpenPicker()}
                >
                  <FolderPlus size={12} aria-hidden="true" />
                  {pickerOnly ? tr("选择 Google Drive 文件…") : tr("选择要挂载的 Google Drive 内容…")}
                </button>
              </div>
            ) : (
              <>
                <div className="notion-filter">
                  <Search size={12} className="notion-filter-icon" aria-hidden="true" />
                  <input
                    type="search"
                    className="notion-filter-input"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    placeholder={tr("筛选 Google Drive 文件…")}
                    aria-label={tr("筛选 Google Drive 文件")}
                  />
                  {filter ? (
                    <button
                      type="button"
                      className="notion-filter-clear"
                      onClick={() => setFilter("")}
                      aria-label={tr("清空筛选")}
                    >
                      <X size={11} />
                    </button>
                  ) : null}
                </div>
                <div className="notion-tree" role="tree" aria-label="Google Drive">
                  {rows.length === 0 ? (
                    <div className="notion-empty">{tr("没有匹配的文件")}</div>
                  ) : (
                    rows.map((row) => (
                      <GDriveTreeRow
                        key={row.node.id}
                        row={row}
                        active={row.node.id === activeId}
                        loading={loading.has(row.node.id)}
                        mounted={mountedIds.has(row.node.id)}
                        bookmarked={Boolean(isBookmarked?.(row.node.id))}
                        menuOpen={menu?.node.id === row.node.id}
                        onToggle={toggle}
                        onOpen={onOpenFile}
                        onUnmount={onUnmount}
                        onMenu={hasRowActions(row.node) ? openMenu : undefined}
                        onPointerDown={onRowPointerDown}
                      />
                    ))
                  )}
                </div>
                {menu ? (
                  <BookmarkMenu anchor={menu.anchor} label={tr("{0} 的操作", gdriveNodeTitle(menu.node))} onClose={() => setMenu(null)}>
                    {gdriveRowActions(
                      menu.node,
                      Boolean(isBookmarked?.(menu.node.id)),
                      Boolean(onToggleBookmark),
                      Boolean(onImport)
                    ).map((action) => {
                      const target = menu.node;
                      if (action === "bookmark" || action === "unbookmark") {
                        return (
                          <button
                            key={action}
                            type="button"
                            role="menuitem"
                            className="tree-context-item"
                            onClick={() => {
                              setMenu(null);
                              onToggleBookmark?.(target);
                            }}
                          >
                            {action === "bookmark" ? <BookmarkPlus size={13.5} aria-hidden="true" /> : <BookmarkMinus size={13.5} aria-hidden="true" />}
                            <span>{action === "bookmark" ? tr("加入书签") : tr("移除书签")}</span>
                          </button>
                        );
                      }
                      return (
                        <button
                          key={action}
                          type="button"
                          role="menuitem"
                          className="tree-context-item"
                          aria-disabled={importBlockedReason ? true : undefined}
                          title={importBlockedReason || undefined}
                          onClick={() => {
                            setMenu(null);
                            onImport?.(target);
                          }}
                        >
                          <Download size={13.5} aria-hidden="true" />
                          <span>{action === "import-folder" ? tr("导入文件夹到仓库…") : tr("导入到仓库…")}</span>
                        </button>
                      );
                    })}
                  </BookmarkMenu>
                ) : null}
                <button
                  type="button"
                  className="notion-more"
                  onClick={pickerOnly ? onPickFiles : () => onOpenPicker(filter.trim() || undefined)}
                >
                  <Plus size={12} aria-hidden="true" />
                  <span className="nav-item-label">
                    {pickerOnly
                      ? tr("选择更多 Google Drive 文件…")
                      : filter.trim()
                        ? tr("在 Google Drive 中查找「{0}」并挂载…", filter.trim())
                        : tr("挂载更多 Google Drive 内容…")}
                  </span>
                </button>
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function GDriveTreeRow({
  row,
  active,
  loading,
  mounted,
  bookmarked,
  menuOpen,
  onToggle,
  onOpen,
  onUnmount,
  onMenu,
  onPointerDown,
}: {
  row: GDriveRow;
  active: boolean;
  loading: boolean;
  mounted: boolean;
  bookmarked: boolean;
  menuOpen: boolean;
  onToggle: (node: GDriveNode) => void;
  onOpen: (id: string) => void;
  onUnmount: (id: string) => void;
  onMenu?: (node: GDriveNode, e: React.MouseEvent<HTMLElement>) => void;
  onPointerDown?: (node: GDriveNode, e: React.PointerEvent) => void;
}) {
  const { node, depth, expanded } = row;
  const title = gdriveNodeTitle(node);
  const expandable = isGDriveExpandable(node);
  const isFolder = node.kind === "folder";

  return (
    <div
      className={`notion-row${active ? " active" : ""}${node.inaccessible ? " is-inaccessible" : ""}${menuOpen ? " context-target" : ""}`}
      onContextMenu={onMenu ? (e) => onMenu(node, e) : undefined}
      role="treeitem"
      aria-level={depth + 1}
      aria-selected={active}
      aria-expanded={expandable ? expanded : undefined}
      aria-busy={loading || undefined}
      style={{ paddingLeft: `${4 + depth * 14}px` }}
    >
      {expandable ? (
        <button
          type="button"
          className="notion-twisty"
          onClick={() => onToggle(node)}
          aria-label={expanded ? tr("折叠 {0}", title) : tr("展开 {0}", title)}
          tabIndex={-1}
        >
          {loading ? (
            <RefreshCw size={11} className="icon-spin" aria-hidden="true" />
          ) : (
            <ChevronRight size={13} className={`tree-chevron ${expanded ? "open" : ""}`} aria-hidden="true" />
          )}
        </button>
      ) : (
        <span className="notion-twisty-spacer" aria-hidden="true" />
      )}
      <button
        type="button"
        className="notion-row-main"
        onClick={() => (gdriveRowAction(node) === "toggle" ? onToggle(node) : onOpen(node.id))}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight" && expandable && !expanded) {
            e.preventDefault();
            onToggle(node);
          } else if (e.key === "ArrowLeft" && expanded) {
            e.preventDefault();
            onToggle(node);
          }
        }}
        onPointerDown={!isFolder && !node.inaccessible && onPointerDown ? (e) => onPointerDown(node, e) : undefined}
        aria-current={active ? "page" : undefined}
        aria-expanded={isFolder && expandable ? expanded : undefined}
        title={node.inaccessible ? tr("{0}（无法访问）", title) : isFolder ? tr("{0}（文件夹，展开查看文件）", title) : title}
      >
        <GDriveNodeIcon node={node} />
        <span className="nav-item-label">{title}</span>
        {bookmarked ? <Bookmark size={11} fill="currentColor" className="notion-row-bookmark" aria-label={tr("已加书签")} /> : null}
      </button>
      {onMenu ? (
        <button
          type="button"
          className="notion-row-action"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={tr("{0} 的操作", title)}
          title={tr("书签与导入")}
          onClick={(e) => onMenu(node, e)}
        >
          <Ellipsis size={13} aria-hidden="true" />
        </button>
      ) : null}
      {mounted ? (
        <button
          type="button"
          className="notion-unmount"
          onClick={() => onUnmount(node.id)}
          title={tr("从侧栏移除（取消挂载）")}
          aria-label={tr("取消挂载 {0}", title)}
        >
          <X size={11} />
        </button>
      ) : null}
    </div>
  );
}
