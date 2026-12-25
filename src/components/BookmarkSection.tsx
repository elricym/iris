import { tr } from "../i18n";
import React, { useState } from "react";
import {
  Bookmark,
  BookmarkMinus,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  PencilLine,
  Trash2,
} from "lucide-react";
import { reading, type BookmarkFolder } from "../lib/reading";
import { parseNotionBookmark, type NotionBookmarkInfo } from "../lib/notionBookmarks";
import { parseGDriveBookmark, type GDriveBookmarkInfo } from "../lib/gdriveBookmarks";
import { anchorBelow, BookmarkFolderPicker, BookmarkMenu, FolderNameInput, type MenuAnchor } from "./BookmarkFolderPicker";

/** Marks a drop area. The value is the folder name, or "" for unfiled. */
export const BOOKMARK_DROP_ATTR = "data-bookmark-drop";

interface BookmarkSectionProps {
  root: string;
  bookmarks: string[];
  folders: BookmarkFolder[];
  activePath: string;
  /** Folder under a dragged file, "" for unfiled, null when there is none. */
  dropTarget: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (path: string) => void;
  onBookmarkPointerDown: (path: string, e: React.PointerEvent) => void;
  onRemove: (path: string) => void;
  onChanged: () => void;
  /** The Notion page open in the main pane (its bookmark is highlighted). */
  activeNotionId?: string | null;
  /** Title and availability of a Notion bookmark (`notion:<id>`). */
  describeNotion?: (id: string) => NotionBookmarkInfo;
  /** Opens a Notion bookmark. */
  onSelectNotion?: (id: string) => void;
  /** The Google Drive file open in the main pane (its bookmark is highlighted). */
  activeGDriveId?: string | null;
  /** Title and availability of a Google Drive bookmark (`gdrive:<id>`). */
  describeGDrive?: (id: string) => GDriveBookmarkInfo;
  /** Opens a Google Drive bookmark. */
  onSelectGDrive?: (id: string) => void;
}

/** Opens a bookmark: Notion (`notion:<id>`), Google Drive (`gdrive:<id>`), or local file. */
export function openBookmark(
  path: string,
  handlers: { onSelect: (path: string) => void; onSelectNotion?: (id: string) => void; onSelectGDrive?: (id: string) => void }
) {
  const notionId = parseNotionBookmark(path);
  if (notionId) {
    handlers.onSelectNotion?.(notionId);
    return;
  }
  const gdriveId = parseGDriveBookmark(path);
  if (gdriveId) {
    handlers.onSelectGDrive?.(gdriveId);
    return;
  }
  handlers.onSelect(path);
}

type MenuTarget = { kind: "bookmark"; path: string } | { kind: "folder"; name: string };
type MenuState = MenuTarget & { anchor: MenuAnchor };
type EditState = { kind: "create" } | { kind: "rename"; name: string };

/** Sidebar bookmarks, optionally sorted into one level of named folders. */
export function BookmarkSection({
  root,
  bookmarks,
  folders,
  activePath,
  dropTarget,
  open,
  onOpenChange,
  onSelect,
  onBookmarkPointerDown,
  onRemove,
  onChanged,
  activeNotionId = null,
  describeNotion,
  onSelectNotion,
  activeGDriveId = null,
  describeGDrive,
  onSelectGDrive,
}: BookmarkSectionProps) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [edit, setEdit] = useState<EditState | null>(null);

  if (bookmarks.length === 0 && folders.length === 0) return null;

  const openMenu = (e: React.MouseEvent<HTMLElement>, target: MenuTarget) => {
    e.preventDefault();
    const trigger = e.currentTarget;
    if (e.type === "click" && menu?.anchor.trigger === trigger) return setMenu(null);
    const anchor = e.type === "contextmenu" ? { x: e.clientX, y: e.clientY, trigger } : anchorBelow(trigger);
    setMenu({ ...target, anchor });
  };

  const startEdit = (next: EditState) => {
    setMenu(null);
    onOpenChange(true);
    setEdit(next);
  };

  const submitEdit = (name: string) => {
    if (!edit) return false;
    const saved = edit.kind === "create"
      ? reading.createFolder(root, name)
      : reading.renameFolder(root, edit.name, name);
    if (!saved) return false;
    setEdit(null);
    onChanged();
    return true;
  };

  const filed = new Set(folders.flatMap((f) => f.paths));
  const unfiled = bookmarks.filter((path) => !filed.has(path));

  const renderBookmark = (path: string) => {
    const isMenuTarget = menu?.kind === "bookmark" && menu.path === path;
    const notionId = parseNotionBookmark(path);
    const gdriveId = notionId ? null : parseGDriveBookmark(path);
    let label: string;
    let detail: string;
    let tooltip: string;
    let active: boolean;
    let unavailable = false;
    if (notionId) {
      const info = describeNotion?.(notionId) ?? { id: notionId, title: tr("Notion 页面"), status: "ok" as const, hint: "Notion" };
      label = info.title;
      detail = info.hint;
      tooltip = tr("Notion 页面：{0}（{1}）", info.title, info.hint);
      active = notionId === activeNotionId;
      unavailable = info.status === "disconnected" || info.status === "inaccessible";
    } else if (gdriveId) {
      const info = describeGDrive?.(gdriveId) ?? { id: gdriveId, title: tr("Google Drive 文件"), status: "ok" as const, hint: "Google Drive" };
      label = info.title;
      detail = info.hint;
      tooltip = tr("Google Drive 文件：{0}（{1}）", info.title, info.hint);
      active = gdriveId === activeGDriveId;
      unavailable = info.status === "disconnected" || info.status === "inaccessible";
    } else {
      const slash = path.lastIndexOf("/");
      label = path.slice(slash + 1);
      detail = slash >= 0 ? path.slice(0, slash) : "";
      tooltip = path;
      active = path === activePath;
    }
    const isExternal = Boolean(notionId || gdriveId);
    return (
      <div className={`nav-action-row bookmark-row ${isMenuTarget ? "context-target" : ""} ${unavailable ? "is-unavailable" : ""}`} key={path}>
        <button
          type="button"
          className={`nav-item ${active ? "active" : ""}`}
          title={tooltip}
          aria-current={active ? "page" : undefined}
          onClick={() => openBookmark(path, { onSelect, onSelectNotion, onSelectGDrive })}
          onPointerDown={(e) => onBookmarkPointerDown(path, e)}
          onContextMenu={(e) => openMenu(e, { kind: "bookmark", path })}
        >
          {notionId ? (
            <span className="notion-mark is-small" aria-hidden="true">N</span>
          ) : gdriveId ? (
            <span className="notion-mark gdrive-mark is-small" aria-hidden="true">G</span>
          ) : (
            <Bookmark size={13} fill="currentColor" aria-hidden="true" />
          )}
          <span className="nav-item-label">
            {label}
            {detail && <small>{detail}</small>}
          </span>
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-haspopup="menu"
          aria-expanded={isMenuTarget}
          aria-label={tr("移动书签 {0}", isExternal ? label : path)}
          title={tr("移动到文件夹")}
          onClick={(e) => openMenu(e, { kind: "bookmark", path })}
        >
          <FolderInput size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={tr("移除书签 {0}", isExternal ? label : path)}
          title={tr("移除书签")}
          onClick={() => onRemove(path)}
        >
          <BookmarkMinus size={15} aria-hidden="true" />
        </button>
      </div>
    );
  };

  const renderFolder = (folder: BookmarkFolder) => {
    const { name, paths, collapsed = false } = folder;
    const isMenuTarget = menu?.kind === "folder" && menu.name === name;
    return (
      <div key={name} className={`bookmark-folder ${dropTarget === name ? "is-drop-target" : ""}`} {...{ [BOOKMARK_DROP_ATTR]: name }}>
        {edit?.kind === "rename" && edit.name === name ? (
          <FolderNameInput initial={name} commitOnBlur onSubmit={submitEdit} onCancel={() => setEdit(null)} />
        ) : (
          <div className={`nav-action-row bookmark-row ${isMenuTarget ? "context-target" : ""}`}>
            <button
              type="button"
              className="nav-item"
              aria-expanded={!collapsed}
              title={name}
              onClick={() => {
                reading.collapseFolder(root, name, !collapsed);
                onChanged();
              }}
              onContextMenu={(e) => openMenu(e, { kind: "folder", name })}
            >
              {collapsed ? <Folder size={14} aria-hidden="true" /> : <FolderOpen size={14} aria-hidden="true" />}
              <span className="nav-item-label">{name}</span>
              <span className="count-pill">{paths.length}</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-haspopup="menu"
              aria-expanded={isMenuTarget}
              aria-label={tr("书签文件夹 {0} 的操作", name)}
              title={tr("书签文件夹操作")}
              onClick={(e) => openMenu(e, { kind: "folder", name })}
            >
              <Ellipsis size={15} aria-hidden="true" />
            </button>
          </div>
        )}
        {!collapsed && (
          <div className="bookmark-folder-items" role="group" aria-label={name}>
            {paths.length > 0
              ? paths.map(renderBookmark)
              : <div className="bookmark-folder-empty">{tr("暂无书签")}</div>}
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="nav-section" aria-label={tr("书签")} {...{ [BOOKMARK_DROP_ATTR]: "" }}>
      <div className={`nav-action-row ${dropTarget === "" ? "is-drop-target" : ""}`}>
        <button type="button" className="nav-item" aria-expanded={open} onClick={() => onOpenChange(!open)}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span className="nav-item-label">{tr("书签")}</span>
          <span className="count-pill">{bookmarks.length}</span>
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={tr("新建书签文件夹")}
          title={tr("新建书签文件夹")}
          onClick={() => startEdit({ kind: "create" })}
        >
          <FolderPlus size={14} aria-hidden="true" />
        </button>
      </div>
      {open && (
        <>
          {folders.map(renderFolder)}
          {edit?.kind === "create" && (
            <FolderNameInput commitOnBlur onSubmit={submitEdit} onCancel={() => setEdit(null)} />
          )}
          {unfiled.map(renderBookmark)}
        </>
      )}
      {menu?.kind === "bookmark" && (
        <BookmarkFolderPicker
          key={menu.path}
          root={root}
          path={menu.path}
          folders={folders}
          anchor={menu.anchor}
          onClose={() => setMenu(null)}
          onChanged={onChanged}
        />
      )}
      {menu?.kind === "folder" && (
        <BookmarkMenu anchor={menu.anchor} label={tr("书签文件夹操作")} onClose={() => setMenu(null)}>
          <button type="button" role="menuitem" className="tree-context-item"
            onClick={() => startEdit({ kind: "rename", name: menu.name })}>
            <PencilLine size={13.5} aria-hidden="true" />
            <span>{tr("重命名文件夹")}</span>
          </button>
          <button type="button" role="menuitem" className="tree-context-item"
            onClick={() => {
              setMenu(null);
              reading.deleteFolder(root, menu.name);
              onChanged();
            }}>
            <Trash2 size={13.5} aria-hidden="true" />
            <span>{tr("删除文件夹（保留书签）")}</span>
          </button>
        </BookmarkMenu>
      )}
    </section>
  );
}
