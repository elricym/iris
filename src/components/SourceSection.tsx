import { tr, useLocale } from "../i18n";
import React, { useState } from "react";
import { ChevronsDownUp, Ellipsis, Plug, Plus, RefreshCw, Settings2, TriangleAlert } from "lucide-react";
import { anchorBelow, BookmarkMenu, type MenuAnchor } from "./BookmarkFolderPicker";
import { syncStatusText } from "../lib/notionTree";

export interface ExternalSource {
  name: string;
  /** null while its state is still being read. */
  connected: boolean | null;
}

/** One quiet row after the file tree, only while every enabled source is known to be disconnected. */
export function ConnectSourcesRow({ sources, onConnect }: { sources: ExternalSource[]; onConnect: () => void }) {
  useLocale();
  if (sources.length === 0 || sources.some((s) => s.connected !== false)) return null;
  return (
    <button type="button" className="side-connect-row" aria-haspopup="dialog" onClick={onConnect}>
      <Plug size={12} aria-hidden="true" />
      <span className="nav-item-label">{tr("连接 {0}…", sources.map((s) => s.name).join(" / "))}</span>
    </button>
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
      <button type="button" className="icon-btn" aria-haspopup="dialog" aria-label={addLabel} data-tip={addLabel} onClick={onAdd}>
        <Plus size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        aria-label={tr("{0} 的操作", name)}
        data-tip={tr("{0} 的操作", name)}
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
