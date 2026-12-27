import { tr, useLocale } from "../i18n";
import React, { useState } from "react";
import { ChevronsDownUp, Ellipsis, Plug, Plus, RefreshCw, Settings2, TriangleAlert } from "lucide-react";
import { anchorBelow, BookmarkMenu, type MenuAnchor } from "./BookmarkFolderPicker";
import { syncStatusText } from "../lib/notionTree";

export interface DockSource {
  name: string;
  /** null while its state is still being read. */
  connected: boolean | null;
}

/**
 * External sources, docked above the sidebar footer so they stay in reach
 * however long the file tree is. `sources` are the enabled ones; `children` are
 * the trees of those that are connected.
 */
export function ExternalSourcesDock({ sources, fill, onManage, children }: {
  sources: DockSource[];
  /** The file tree is collapsed: use the space it leaves. */
  fill: boolean;
  onManage: () => void;
  children?: React.ReactNode;
}) {
  useLocale();
  const anyConnected = sources.some((s) => s.connected);
  // Nothing enabled, or not known yet: no entry that would vanish a moment later.
  if (!anyConnected && (sources.length === 0 || sources.some((s) => s.connected === null))) return null;
  return (
    <div className={`sidebar-dock ${fill && anyConnected ? "is-filling" : ""}`} role="region" aria-label={tr("外部数据源")}>
      <div className="sidebar-dock-inner">
        {anyConnected ? (
          <>
            <div className="sidebar-dock-header">
              <span className="nav-item-label">{tr("外部数据源")}</span>
              <button
                type="button"
                className="icon-btn"
                aria-haspopup="dialog"
                aria-label={tr("管理外部数据源")}
                title={tr("管理外部数据源")}
                onClick={onManage}
              >
                <Plug size={13} aria-hidden="true" />
              </button>
            </div>
            {children}
          </>
        ) : (
          <button type="button" className="sidebar-dock-connect" aria-haspopup="dialog" onClick={onManage}>
            <Plug size={13} aria-hidden="true" />
            <span className="nav-item-label">{tr("连接 {0}…", sources.map((s) => s.name).join(" / "))}</span>
          </button>
        )}
      </div>
    </div>
  );
}

interface SyncState {
  syncing: boolean;
  lastSyncedAt?: string;
  lastError?: string;
  needsReauth?: boolean;
}

/** Shown in a source's header only while it syncs or when it needs attention. */
export function SourceStatus({ state }: { state: SyncState | null }) {
  if (state?.syncing) {
    return (
      <span className="source-status" role="status" aria-label={tr("正在同步…")} title={tr("正在同步…")}>
        <RefreshCw size={12} className="icon-spin" aria-hidden="true" />
      </span>
    );
  }
  if (!state?.lastError && !state?.needsReauth) return null;
  const text = state.lastError || tr("授权已失效，请重新连接");
  return (
    <span className="source-status is-error" role="status" aria-label={text} title={text}>
      <TriangleAlert size={12} aria-hidden="true" />
    </span>
  );
}

/** A connected source's two header actions: mount something, and everything else in a menu. */
export function SourceActions({ name, state, addLabel, onAdd, onSync, syncHint, settingsLabel, onOpenSettings, canCollapse, onCollapseAll }: {
  name: string;
  state: SyncState | null;
  addLabel: string;
  onAdd: () => void;
  onSync: () => void;
  syncHint: string;
  settingsLabel: string;
  onOpenSettings: () => void;
  canCollapse: boolean;
  onCollapseAll: () => void;
}) {
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const run = (fn: () => void) => () => {
    setMenu(null);
    fn();
  };
  return (
    <>
      <button type="button" className="icon-btn" aria-haspopup="dialog" aria-label={addLabel} title={addLabel} onClick={onAdd}>
        <Plus size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        aria-label={tr("{0} 的操作", name)}
        title={tr("{0} 的操作", name)}
        onClick={(e) => {
          const trigger = e.currentTarget;
          setMenu((cur) => (cur ? null : anchorBelow(trigger)));
        }}
      >
        <Ellipsis size={14} aria-hidden="true" />
      </button>
      {menu ? (
        <BookmarkMenu anchor={menu} label={tr("{0} 的操作", name)} onClose={() => setMenu(null)}>
          <div className="repo-menu-label">{syncStatusText(state)}</div>
          <button type="button" role="menuitem" className="tree-context-item" disabled={Boolean(state?.syncing)} title={syncHint} onClick={run(onSync)}>
            <RefreshCw size={13.5} aria-hidden="true" />
            <span>{tr("立即同步")}</span>
          </button>
          <button type="button" role="menuitem" className="tree-context-item" disabled={!canCollapse} onClick={run(onCollapseAll)}>
            <ChevronsDownUp size={13.5} aria-hidden="true" />
            <span>{tr("折叠全部已展开节点")}</span>
          </button>
          <div className="tree-context-sep" role="separator" />
          <button type="button" role="menuitem" className="tree-context-item" aria-haspopup="dialog" onClick={run(onOpenSettings)}>
            <Settings2 size={13.5} aria-hidden="true" />
            <span>{settingsLabel}</span>
          </button>
        </BookmarkMenu>
      ) : null}
    </>
  );
}
