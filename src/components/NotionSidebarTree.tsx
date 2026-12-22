import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Database, FileText, Lock, Plug, RefreshCw, Search, Settings2, X } from "lucide-react";
import { AppService, type NotionNode, type NotionSidebarState } from "../mygo";
import { DebouncedSearch, EMPTY_SEARCH, type SearchState } from "../lib/sourceSearch";
import {
  ancestorsOf,
  connectionChanged,
  filterRows,
  isExpandable,
  loadExpanded,
  nodeTitle,
  saveExpanded,
  syncStatusText,
  visibleRows,
  type NotionRow,
} from "../lib/notionTree";

const REMOTE_SEARCH_DEBOUNCE_MS = 400;
const REMOTE_SEARCH_MIN_CHARS = 2;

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
}

/**
 * The sidebar's Notion section: the connected workspace as a lazily expanded,
 * read-only tree served from the local cache, with a quick filter (cached
 * titles first, then a Notion search) and a manual sync button.
 */
export function NotionSidebarTree({ state, activeId, open, onOpenChange, onOpenPage, onExpand, onSync, onOpenSettings }: NotionSidebarTreeProps) {
  useLocale();
  const connected = Boolean(state?.connected);
  const syncing = Boolean(state?.syncing);
  const [expanded, setExpanded] = useState<Set<string>>(() => loadExpanded());
  const [loading, setLoading] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("");
  const [remote, setRemote] = useState<SearchState>(EMPTY_SEARCH);
  const [now, setNow] = useState(() => Date.now());
  // Expanded nodes whose children were requested automatically (once each).
  const attempted = useRef(new Set<string>());

  // Relative sync time ("5 分钟前同步") stays current.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => setNow(Date.now()), [state?.lastSyncedAt, state?.syncing]);

  const searcherRef = useRef<DebouncedSearch | null>(null);
  if (!searcherRef.current) {
    searcherRef.current = new DebouncedSearch({
      delayMs: REMOTE_SEARCH_DEBOUNCE_MS,
      run: (q, signal) => AppService.searchRemoteSource.with({ signal })("notion", q),
      onChange: (patch) => setRemote((cur) => ({ ...cur, ...patch })),
      errorText: (err) => (err instanceof Error ? err.message : String(err)),
    });
  }
  const searcher = searcherRef.current;
  useEffect(() => () => searcher.cancel(), [searcher]);

  // Disconnecting or switching accounts (even while `connected` stays true)
  // aborts the search in flight and forgets the query and its results.
  const scopeKey = connected ? state?.scopeKey ?? "" : "";
  const scopeRef = useRef<string | null>(null);
  useEffect(() => {
    const changed = connectionChanged(scopeRef.current, scopeKey);
    scopeRef.current = scopeKey;
    if (!changed && connected) return;
    searcher.cancel();
    setFilter("");
    setRemote(EMPTY_SEARCH);
    setLoading(new Set());
    attempted.current.clear();
  }, [connected, scopeKey, searcher]);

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
  useEffect(() => {
    if (!activeId || !state) return;
    const missing = ancestorsOf(state, activeId).filter((id) => !expanded.has(id));
    if (missing.length > 0) updateExpanded((cur) => new Set([...cur, ...missing]));
  }, [activeId, state, expanded, updateExpanded]);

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

  const changeFilter = (value: string) => {
    setFilter(value);
    if (value.trim().length >= REMOTE_SEARCH_MIN_CHARS) searcher.input(value);
    else {
      searcher.cancel();
      setRemote(EMPTY_SEARCH);
    }
  };

  const localIds = useMemo(() => new Set(rows.map((r) => r.node.id)), [rows]);
  const remoteHits = filter.trim() ? remote.results.filter((r) => !localIds.has(r.id)) : [];
  const workspace = state?.workspaceName || state?.accountLabel || "";
  const statusText = connected ? syncStatusText(state, now) : "";

  return (
    <section className="nav-section notion-section" aria-label="Notion">
      <div className="nav-section-header file-tree-header notion-header">
        <button
          type="button"
          className="notion-header-toggle"
          aria-expanded={open}
          aria-controls="notion-section-body"
          onClick={() => onOpenChange(!open)}
          title={workspace ? `Notion · ${workspace}` : "Notion"}
        >
          <ChevronRight size={12} className={`tree-chevron ${open ? "open" : ""}`} aria-hidden="true" />
          <span className="nav-item-label">
            Notion
            {workspace ? <span className="notion-workspace"> · {workspace}</span> : null}
          </span>
        </button>
        {connected ? (
          <span className={`notion-sync-time${state?.lastError ? " is-error" : ""}`} role="status" title={state?.lastError || statusText}>
            {statusText}
          </span>
        ) : null}
        <div className="file-tree-actions">
          {connected ? (
            <button
              type="button"
              className="icon-btn"
              onClick={onSync}
              disabled={syncing}
              title={syncing ? tr("正在同步…") : tr("立即同步 Notion（每 {0} 分钟自动同步）", state?.intervalMinutes || 15)}
              aria-label={tr("立即同步 Notion")}
            >
              <RefreshCw size={13} className={syncing ? "icon-spin" : ""} />
            </button>
          ) : null}
          <button
            type="button"
            className="icon-btn"
            onClick={onOpenSettings}
            title={tr("Notion 连接与同步设置")}
            aria-label={tr("Notion 连接与同步设置")}
            aria-haspopup="dialog"
          >
            <Settings2 size={13} />
          </button>
        </div>
      </div>

      <div id="notion-section-body" hidden={!open} className="notion-section-body">
        {!connected ? (
          <div className="sidebar-init-card notion-connect-card">
            <p>{tr("连接后，Notion 页面会出现在这里，并在本地缓存、定时同步。")}</p>
            <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
              <Plug size={12} aria-hidden="true" />
              {tr("连接 Notion")}
            </button>
          </div>
        ) : (
          <>
            {state?.needsReauth ? (
              <div className="notion-alert" role="alert">
                <span>{state.lastError || tr("Notion 授权已失效，请重新连接")}</span>
                <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenSettings}>
                  {tr("重新连接")}
                </button>
              </div>
            ) : null}

            <div className="notion-filter">
              <Search size={12} className="notion-filter-icon" aria-hidden="true" />
              <input
                className="notion-filter-input"
                type="search"
                value={filter}
                placeholder={tr("筛选 Notion 页面")}
                aria-label={tr("筛选 Notion 页面")}
                spellCheck={false}
                onChange={(e) => changeFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && filter) {
                    e.preventDefault();
                    e.stopPropagation();
                    changeFilter("");
                  } else if (e.key === "Enter" && filter.trim().length >= REMOTE_SEARCH_MIN_CHARS) {
                    e.preventDefault();
                    void searcher.submit(filter);
                  }
                }}
              />
              {filter ? (
                <button type="button" className="notion-filter-clear" onClick={() => changeFilter("")} aria-label={tr("清空筛选词")}>
                  <X size={11} />
                </button>
              ) : null}
            </div>

            <div className="notion-tree" role="tree" aria-label={tr("Notion 页面")} aria-busy={syncing}>
              {rows.map((row) => (
                <NotionTreeRow
                  key={row.node.id}
                  row={row}
                  active={row.node.id === activeId}
                  loading={loading.has(row.node.id)}
                  onToggle={toggle}
                  onOpen={onOpenPage}
                />
              ))}
              {rows.length === 0 ? <TreeEmpty state={state} filter={filter} /> : null}
            </div>

            {filter.trim().length >= REMOTE_SEARCH_MIN_CHARS ? (
              <div className="notion-remote" aria-label={tr("在 Notion 中搜索")} aria-busy={remote.loading}>
                <div className="notion-remote-head">
                  <span>{tr("在 Notion 中搜索")}</span>
                  {remote.loading ? <RefreshCw size={11} className="icon-spin" aria-label={tr("正在搜索…")} /> : null}
                </div>
                {remote.error ? (
                  <p className="notion-tree-hint is-error">{remote.error}</p>
                ) : remoteHits.length > 0 ? (
                  remoteHits.map((hit) => (
                    <button
                      key={hit.id}
                      type="button"
                      className="notion-remote-hit"
                      onClick={() => onOpenPage(hit.id)}
                      title={hit.path?.length ? `${hit.path.join(" › ")} › ${hit.title}` : hit.title}
                    >
                      {hit.kind === "database" ? <Database size={13} aria-hidden="true" /> : <FileText size={13} aria-hidden="true" />}
                      <span className="nav-item-label">{hit.title || tr("无标题")}</span>
                      {hit.path?.length ? <span className="notion-remote-path">{hit.path[hit.path.length - 1]}</span> : null}
                    </button>
                  ))
                ) : !remote.loading && remote.query ? (
                  <p className="notion-tree-hint">{tr("没有更多匹配的页面")}</p>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

function TreeEmpty({ state, filter }: { state: NotionSidebarState | null; filter: string }) {
  if (filter.trim()) return <p className="notion-tree-hint">{tr("已缓存的页面中没有匹配项")}</p>;
  if (!state?.rootsLoaded) {
    return (
      <p className="notion-tree-hint" role="status">
        {state?.syncing ? (
          <>
            <RefreshCw size={11} className="icon-spin" aria-hidden="true" /> {tr("正在加载 Notion 页面…")}
          </>
        ) : (
          tr("尚未同步。点击同步按钮加载页面。")
        )}
      </p>
    );
  }
  return <p className="notion-tree-hint">{tr("没有可访问的页面")}</p>;
}

interface NotionTreeRowProps {
  row: NotionRow;
  active: boolean;
  loading: boolean;
  onToggle: (node: NotionNode) => void;
  onOpen: (id: string) => void;
}

function NotionTreeRow({ row, active, loading, onToggle, onOpen }: NotionTreeRowProps) {
  const { node, depth, expanded } = row;
  const title = nodeTitle(node);
  const expandable = isExpandable(node);
  const isDatabase = node.kind === "database";
  return (
    <div
      className={`notion-row${active ? " active" : ""}${node.inaccessible ? " is-inaccessible" : ""}`}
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
        onClick={() => onOpen(node.id)}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight" && expandable && !expanded) {
            e.preventDefault();
            onToggle(node);
          } else if (e.key === "ArrowLeft" && expanded) {
            e.preventDefault();
            onToggle(node);
          }
        }}
        aria-current={active ? "page" : undefined}
        title={node.inaccessible ? tr("{0}（无法访问）", title) : title}
      >
        {node.inaccessible ? (
          <Lock size={13} className="notion-row-icon" aria-hidden="true" />
        ) : isDatabase ? (
          <Database size={13} className="notion-row-icon" aria-hidden="true" />
        ) : (
          <FileText size={13} className="notion-row-icon" aria-hidden="true" />
        )}
        <span className="nav-item-label">{title}</span>
      </button>
    </div>
  );
}
