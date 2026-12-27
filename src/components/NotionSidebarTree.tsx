import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bookmark, BookmarkMinus, BookmarkPlus, ChevronRight, Database, Download, Ellipsis, FileText, Lock, Plus, RefreshCw, Search, X } from "lucide-react";
import { anchorBelow, BookmarkMenu, type MenuAnchor } from "./BookmarkFolderPicker";
import { SourceActions, SourceStatus } from "./SourceSection";
import { rowDepth, SidebarSection } from "./SidebarSection";
import { useRevealAncestors } from "../hooks/useRevealAncestors";
import type { NotionNode, NotionSidebarState } from "../mygo";
import {
  ancestorsOf,
  connectionChanged,
  filterRows,
  isExpandable,
  loadExpanded,
  nodeTitle,
  rowAction,
  SOURCE_FILTER_MIN_NODES,
  saveExpanded,
  visibleRows,
  type NotionRow,
} from "../lib/notionTree";

export interface NotionSidebarTreeProps {
  state: NotionSidebarState | null;
  /** The page open in the reader, if any. */
  activeId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenPage: (id: string) => void;
  /** Loads a node's children; rejects on failure (the caller reports it). */
  onExpand: (id: string) => Promise<void>;
  onSync: () => void;
  onOpenSettings: () => void;
  /** Opens the mount picker (optionally searching for query). */
  onOpenPicker: (query?: string) => void;
  /** Removes a mounted root from the sidebar. */
  onUnmount: (id: string) => void;
  /**
   * Whether a page is bookmarked. Absent without a knowledge base (bookmarks
   * belong to a worktree): the bookmark actions are hidden then.
   */
  isBookmarked?: (id: string) => boolean;
  onToggleBookmark?: (node: NotionNode) => void;
  /** Imports a page (or a database's entries) into the repository. */
  onImport?: (node: NotionNode) => void;
  /** Why importing is impossible right now (no knowledge base), shown on the action. */
  importBlockedReason?: string;
  /** Starts dragging a page row (onto a bookmark folder). */
  onRowPointerDown?: (node: NotionNode, e: React.PointerEvent) => void;
}

type RowMenu = { node: NotionNode; anchor: MenuAnchor };

/**
 * The sidebar's Notion section: what the user mounted (pages, whole
 * databases, single entries) as a lazily expanded, read-only tree served from
 * the local cache, with a quick filter once it is long. Mounting is one click
 * in the header; syncing, settings and collapsing sit in its menu.
 */
export function NotionSidebarTree({
  state,
  activeId,
  open,
  onOpenChange,
  onOpenPage,
  onExpand,
  onSync,
  onOpenSettings,
  onOpenPicker,
  onUnmount,
  isBookmarked,
  onToggleBookmark,
  onImport,
  importBlockedReason,
  onRowPointerDown,
}: NotionSidebarTreeProps) {
  useLocale();
  const [menu, setMenu] = useState<RowMenu | null>(null);
  const connected = Boolean(state?.connected);
  const syncing = Boolean(state?.syncing);
  const [expanded, setExpanded] = useState<Set<string>>(() => loadExpanded());
  const [loading, setLoading] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("");
  // Expanded nodes whose children were requested automatically (once each).
  const attempted = useRef(new Set<string>());

  // Disconnecting or switching accounts (even while `connected` stays true)
  // forgets the query and pending loads.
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

  const openMenu = useCallback((node: NotionNode, e: React.MouseEvent<HTMLElement>) => {
    e.preventDefault();
    const trigger = e.currentTarget;
    setMenu((cur) => {
      if (e.type === "click" && cur?.anchor.trigger === trigger) return null;
      return { node, anchor: e.type === "contextmenu" ? { x: e.clientX, y: e.clientY, trigger } : anchorBelow(trigger) };
    });
  }, []);
  const hasRowActions = useCallback(
    (node: NotionNode) => rowActions(node, Boolean(isBookmarked?.(node.id)), Boolean(onToggleBookmark), Boolean(onImport)).length > 0,
    [isBookmarked, onImport, onToggleBookmark]
  );

  const updateExpanded = useCallback((fn: (cur: Set<string>) => Set<string>) => {
    setExpanded((cur) => {
      const next = fn(cur);
      saveExpanded(next);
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
    (node: NotionNode) => {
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

  // The open page's ancestors are expanded so it is visible in the tree.
  useRevealAncestors(activeId, Boolean(activeId && state?.nodes[activeId]), (id) => {
    const ancestors = ancestorsOf(state, id);
    if (ancestors.length > 0) updateExpanded((cur) => new Set([...cur, ...ancestors]));
  });

  const rows = useMemo(() => (filter.trim() ? filterRows(state, filter) : visibleRows(state, expanded)), [state, expanded, filter]);

  // Nodes remembered as expanded whose children are not cached (e.g. after a
  // reconnect) are loaded once.
  useEffect(() => {
    if (!connected || filter.trim()) return;
    for (const row of rows) {
      const id = row.node.id;
      if (row.expanded && !row.node.childrenLoaded && !loading.has(id) && !attempted.current.has(id)) {
        attempted.current.add(id);
        void load(id);
      }
    }
  }, [connected, filter, rows, loading, load]);

  const mountedIds = useMemo(() => new Set((state?.mounts ?? []).map((m) => m.id)), [state?.mounts]);
  const hasMounts = mountedIds.size > 0;
  const workspace = state?.workspaceName || state?.accountLabel || "";
  // A short tree is scanned faster than filtered.
  const nodeCount = useMemo(() => visibleRows(state, new Set(Object.keys(state?.nodes ?? {}))).length, [state]);
  const showFilter = nodeCount >= SOURCE_FILTER_MIN_NODES || filter !== "";
  const query = filter.trim();

  if (!connected) return null;

  return (
    <SidebarSection
      bodyId="notion-section-body"
      label="Notion"
      title="Notion"
      detail={workspace}
      hint={workspace ? `Notion · ${workspace}` : "Notion"}
      open={open}
      onOpenChange={onOpenChange}
      meta={<SourceStatus state={state} />}
      actions={
        <SourceActions
          name="Notion"
          state={state}
          addLabel={tr("选择要挂载的页面或数据库")}
          onAdd={() => onOpenPicker()}
          onSync={onSync}
          syncHint={tr("立即同步 Notion（每 {0} 分钟自动同步）", state?.intervalMinutes || 15)}
          settingsLabel={tr("Notion 连接与同步设置")}
          onOpenSettings={onOpenSettings}
          canCollapse={!query && rows.some((row) => row.expanded)}
          onCollapseAll={() => updateExpanded(() => new Set())}
        />
      }
    >
      {state?.needsReauth ? (
        <div className="notion-alert" role="alert">
          <span>{state.lastError || tr("Notion 授权已失效，请重新连接")}</span>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenSettings}>
            {tr("重新连接")}
          </button>
        </div>
      ) : null}

      {!hasMounts ? (
        <div className="sidebar-init-card notion-connect-card">
          <p>{tr("还没有挂载 Notion 内容。挂载页面、整个数据库，或数据库里的几条页面后，它们会出现在这里并定时同步。")}</p>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => onOpenPicker()}>
            <Plus size={12} aria-hidden="true" />
            {tr("选择要挂载的页面或数据库")}
          </button>
        </div>
      ) : (
        <>
          {showFilter ? (
            <div className="notion-filter">
              <Search size={12} className="notion-filter-icon" aria-hidden="true" />
              <input
                className="notion-filter-input"
                type="search"
                value={filter}
                placeholder={tr("筛选已挂载的页面")}
                aria-label={tr("筛选已挂载的页面")}
                spellCheck={false}
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && filter) {
                    e.preventDefault();
                    e.stopPropagation();
                    setFilter("");
                  }
                }}
              />
              {filter ? (
                <button type="button" className="notion-filter-clear" onClick={() => setFilter("")} aria-label={tr("清空筛选词")}>
                  <X size={11} />
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="notion-tree" role="tree" aria-label={tr("Notion 页面")} aria-busy={syncing}>
            {rows.map((row) => (
              <NotionTreeRow
                key={row.node.id}
                row={row}
                active={row.node.id === activeId}
                loading={loading.has(row.node.id)}
                mounted={row.depth === 0 && mountedIds.has(row.node.id)}
                bookmarked={Boolean(isBookmarked?.(row.node.id))}
                menuOpen={menu?.node.id === row.node.id}
                onToggle={toggle}
                onOpen={onOpenPage}
                onUnmount={onUnmount}
                onMenu={hasRowActions(row.node) ? openMenu : undefined}
                onPointerDown={onRowPointerDown}
              />
            ))}
            {rows.length === 0 ? <p className="notion-tree-hint">{filter.trim() ? tr("已挂载的页面中没有匹配项") : tr("没有可访问的页面")}</p> : null}
          </div>

          {menu ? (
            <NotionRowMenu
              menu={menu}
              bookmarked={Boolean(isBookmarked?.(menu.node.id))}
              canBookmark={Boolean(onToggleBookmark)}
              canImport={Boolean(onImport)}
              importBlockedReason={importBlockedReason}
              onClose={() => setMenu(null)}
              onToggleBookmark={(node) => onToggleBookmark?.(node)}
              onImport={(node) => onImport?.(node)}
            />
          ) : null}

          {query ? (
            <button type="button" className="notion-more" onClick={() => onOpenPicker(query)}>
              <Search size={12} aria-hidden="true" />
              <span className="nav-item-label">{tr("在 Notion 中查找「{0}」并挂载…", query)}</span>
            </button>
          ) : null}
        </>
      )}
    </SidebarSection>
  );
}

export type NotionRowAction = "bookmark" | "unbookmark" | "import" | "import-database";

/**
 * The actions a row offers: pages can be bookmarked and imported, a database
 * only imports its entries (it is never a page), and an inaccessible page can
 * only lose its bookmark.
 */
export function rowActions(node: Pick<NotionNode, "kind" | "inaccessible">, bookmarked: boolean, canBookmark: boolean, canImport: boolean): NotionRowAction[] {
  const out: NotionRowAction[] = [];
  if (node.kind === "database") {
    if (canImport && !node.inaccessible) out.push("import-database");
    return out;
  }
  if (canBookmark && (bookmarked || !node.inaccessible)) out.push(bookmarked ? "unbookmark" : "bookmark");
  if (canImport && !node.inaccessible) out.push("import");
  return out;
}

function NotionRowMenu({ menu, bookmarked, canBookmark, canImport, importBlockedReason, onClose, onToggleBookmark, onImport }: {
  menu: RowMenu;
  bookmarked: boolean;
  canBookmark: boolean;
  canImport: boolean;
  importBlockedReason?: string;
  onClose: () => void;
  onToggleBookmark: (node: NotionNode) => void;
  onImport: (node: NotionNode) => void;
}) {
  const { node } = menu;
  const run = (fn: (node: NotionNode) => void) => {
    onClose();
    fn(node);
  };
  return (
    <BookmarkMenu anchor={menu.anchor} label={tr("{0} 的操作", nodeTitle(node))} onClose={onClose}>
      {rowActions(node, bookmarked, canBookmark, canImport).map((action) => {
        switch (action) {
          case "bookmark":
          case "unbookmark":
            return (
              <button key={action} type="button" role="menuitem" className="tree-context-item" onClick={() => run(onToggleBookmark)}>
                {action === "bookmark" ? <BookmarkPlus size={13.5} aria-hidden="true" /> : <BookmarkMinus size={13.5} aria-hidden="true" />}
                <span>{action === "bookmark" ? tr("加入书签") : tr("移除书签")}</span>
              </button>
            );
          default:
            return (
              <button
                key={action}
                type="button"
                role="menuitem"
                className="tree-context-item"
                aria-disabled={importBlockedReason ? true : undefined}
                title={importBlockedReason || undefined}
                onClick={() => run(onImport)}
              >
                <Download size={13.5} aria-hidden="true" />
                <span>{action === "import-database" ? tr("导入数据库条目到仓库…") : tr("导入到仓库…")}</span>
              </button>
            );
        }
      })}
    </BookmarkMenu>
  );
}

interface NotionTreeRowProps {
  row: NotionRow;
  active: boolean;
  loading: boolean;
  /** A mounted root: offers "remove from sidebar". */
  mounted: boolean;
  bookmarked: boolean;
  menuOpen: boolean;
  onToggle: (node: NotionNode) => void;
  onOpen: (id: string) => void;
  onUnmount: (id: string) => void;
  /** Opens the row's action menu; absent when the row has no actions. */
  onMenu?: (node: NotionNode, e: React.MouseEvent<HTMLElement>) => void;
  onPointerDown?: (node: NotionNode, e: React.PointerEvent) => void;
}

function NotionTreeRow({ row, active, loading, mounted, bookmarked, menuOpen, onToggle, onOpen, onUnmount, onMenu, onPointerDown }: NotionTreeRowProps) {
  const { node, depth, expanded } = row;
  const title = nodeTitle(node);
  const expandable = isExpandable(node);
  const isDatabase = node.kind === "database";
  return (
    <div
      className={`notion-row${active ? " active" : ""}${node.inaccessible ? " is-inaccessible" : ""}${menuOpen ? " context-target" : ""}`}
      onContextMenu={onMenu ? (e) => onMenu(node, e) : undefined}
      role="treeitem"
      aria-level={depth + 1}
      aria-selected={active}
      aria-expanded={expandable ? expanded : undefined}
      aria-busy={loading || undefined}
      style={rowDepth(depth)}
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
            <ChevronRight size={12} className={`tree-chevron ${expanded ? "open" : ""}`} aria-hidden="true" />
          )}
        </button>
      ) : (
        <span className="notion-twisty-spacer" aria-hidden="true" />
      )}
      <button
        type="button"
        className="notion-row-main"
        // A database is a container: clicking it expands it, it never opens as a page.
        onClick={() => (rowAction(node) === "toggle" ? onToggle(node) : onOpen(node.id))}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight" && expandable && !expanded) {
            e.preventDefault();
            onToggle(node);
          } else if (e.key === "ArrowLeft" && expanded) {
            e.preventDefault();
            onToggle(node);
          }
        }}
        onPointerDown={!isDatabase && !node.inaccessible && onPointerDown ? (e) => onPointerDown(node, e) : undefined}
        aria-current={active ? "page" : undefined}
        aria-expanded={isDatabase && expandable ? expanded : undefined}
        title={node.inaccessible ? tr("{0}（无法访问）", title) : isDatabase ? tr("{0}（数据库，展开查看条目）", title) : title}
      >
        {node.inaccessible ? (
          <Lock size={14} className="notion-row-icon" aria-hidden="true" />
        ) : isDatabase ? (
          <Database size={14} className="notion-row-icon" aria-hidden="true" />
        ) : (
          <FileText size={14} className="notion-row-icon" aria-hidden="true" />
        )}
        <span className="nav-item-label">{title}</span>
        {bookmarked ? <Bookmark size={11} fill="currentColor" className="notion-row-bookmark" aria-label={tr("已加书签")} /> : null}
      </button>
      {onMenu || mounted ? (
        <div className="notion-row-tools">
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
            <button type="button" className="notion-unmount" onClick={() => onUnmount(node.id)} title={tr("从侧栏移除（取消挂载）")} aria-label={tr("取消挂载 {0}", title)}>
              <X size={11} />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
