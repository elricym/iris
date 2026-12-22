import { tr } from "../i18n";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bookmark,
  BookmarkMinus,
  Check,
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

interface BookmarkSectionProps {
  root: string;
  bookmarks: string[];
  folders: BookmarkFolder[];
  activePath: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (path: string) => void;
  onRemove: (path: string) => void;
  onChanged: () => void;
}

type MenuTarget = { kind: "bookmark"; path: string } | { kind: "folder"; name: string };
type MenuState = MenuTarget & { x: number; y: number; trigger: HTMLElement };
/** `movePath` is filed into the new folder once it has a name. */
type EditState = { kind: "create"; movePath?: string } | { kind: "rename"; name: string };

function FolderNameInput({ initial, onSubmit, onCancel }: {
  initial: string;
  onSubmit: (name: string) => boolean;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const settled = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const cancel = () => {
    if (settled.current) return;
    settled.current = true;
    onCancel();
  };
  const commit = () => {
    if (settled.current) return;
    if (!value.trim()) return cancel();
    if (onSubmit(value)) settled.current = true;
    else setError(tr("已存在同名文件夹"));
  };

  return (
    <div className="tree-inline-wrap">
      <div className={`tree-inline-row ${error ? "has-error" : ""}`} style={{ paddingLeft: 8 }}>
        <Folder size={14} style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          className="tree-inline-input"
          value={value}
          placeholder={tr("输入文件夹名称…")}
          aria-label={tr("书签文件夹名称")}
          aria-invalid={Boolean(error)}
          onChange={(e) => {
            setValue(e.target.value);
            setError("");
          }}
          onKeyDown={(e) => {
            // Enter also confirms Chinese input candidates; that must not submit.
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key !== "Enter" && e.key !== "Escape") return;
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Enter") commit();
            else cancel();
          }}
          onBlur={() => (error ? cancel() : commit())}
        />
      </div>
      {error ? <div className="tree-inline-error" role="alert" style={{ marginLeft: 8 }}>{error}</div> : null}
    </div>
  );
}

/** Sidebar bookmarks, optionally sorted into one level of named folders. */
export function BookmarkSection({
  root,
  bookmarks,
  folders,
  activePath,
  open,
  onOpenChange,
  onSelect,
  onRemove,
  onChanged,
}: BookmarkSectionProps) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [edit, setEdit] = useState<EditState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!menu || !el) return;
    el.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(menu.y, window.innerHeight - el.offsetHeight - 8))}px`;
    el.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const closeOutside = (e: Event) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target)) return;
      // The menu button closes its own menu on click.
      if (e.type === "pointerdown" && menu.trigger.ariaHasPopup && menu.trigger.contains(target)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        close();
        menu.trigger.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = Array.from(menuRef.current?.querySelectorAll("button") ?? []);
        if (items.length === 0) return;
        e.preventDefault();
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === "ArrowDown" ? index + 1 : index < 0 ? -1 : index - 1;
        items[(next + items.length) % items.length]?.focus();
      }
    };
    window.addEventListener("pointerdown", closeOutside, true);
    window.addEventListener("scroll", closeOutside, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", closeOutside, true);
      window.removeEventListener("scroll", closeOutside, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  if (bookmarks.length === 0 && folders.length === 0) return null;

  const openMenu = (e: React.MouseEvent<HTMLElement>, target: MenuTarget) => {
    e.preventDefault();
    const trigger = e.currentTarget;
    if (e.type === "click" && menu?.trigger === trigger) return setMenu(null);
    const rect = trigger.getBoundingClientRect();
    const atPointer = e.type === "contextmenu";
    setMenu({
      ...target,
      trigger,
      x: atPointer ? e.clientX : rect.left,
      y: atPointer ? e.clientY : rect.bottom + 4,
    });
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
    if (edit.kind === "create" && edit.movePath) reading.moveToFolder(root, edit.movePath, name.trim());
    setEdit(null);
    onChanged();
    return true;
  };

  const move = (path: string, folder: string | null) => {
    setMenu(null);
    reading.moveToFolder(root, path, folder);
    onChanged();
  };

  const filed = new Set(folders.flatMap((f) => f.paths));
  const unfiled = bookmarks.filter((path) => !filed.has(path));

  const renderBookmark = (path: string) => {
    const slash = path.lastIndexOf("/");
    const isMenuTarget = menu?.kind === "bookmark" && menu.path === path;
    return (
      <div className={`nav-action-row bookmark-row ${isMenuTarget ? "context-target" : ""}`} key={path}>
        <button
          type="button"
          className={`nav-item ${path === activePath ? "active" : ""}`}
          title={path}
          onClick={() => onSelect(path)}
          onContextMenu={(e) => openMenu(e, { kind: "bookmark", path })}
        >
          <Bookmark size={13} fill="currentColor" aria-hidden="true" />
          <span className="nav-item-label">
            {path.slice(slash + 1)}
            {slash >= 0 && <small>{path.slice(0, slash)}</small>}
          </span>
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-haspopup="menu"
          aria-expanded={isMenuTarget}
          aria-label={tr("移动书签 {0}", path)}
          title={tr("移动到文件夹")}
          onClick={(e) => openMenu(e, { kind: "bookmark", path })}
        >
          <FolderInput size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={tr("移除书签 {0}", path)}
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
      <div key={name}>
        {edit?.kind === "rename" && edit.name === name ? (
          <FolderNameInput initial={name} onSubmit={submitEdit} onCancel={() => setEdit(null)} />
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

  const renderMoveOption = (path: string, folder: string | null, current: string | null) => (
    <button
      key={folder ?? ""}
      type="button"
      role="menuitemradio"
      aria-checked={folder === current}
      className="tree-context-item"
      title={folder ?? undefined}
      onClick={() => (folder === current ? setMenu(null) : move(path, folder))}
    >
      {folder === null ? <Bookmark size={13.5} aria-hidden="true" /> : <Folder size={13.5} aria-hidden="true" />}
      <span className="nav-item-label">{folder ?? tr("未分类")}</span>
      {folder === current && <Check size={13.5} aria-hidden="true" />}
    </button>
  );

  const renderMenuItems = (target: MenuState) => {
    if (target.kind === "folder") {
      return (
        <>
          <button type="button" role="menuitem" className="tree-context-item"
            onClick={() => startEdit({ kind: "rename", name: target.name })}>
            <PencilLine size={13.5} aria-hidden="true" />
            <span>{tr("重命名文件夹")}</span>
          </button>
          <button type="button" role="menuitem" className="tree-context-item"
            onClick={() => {
              setMenu(null);
              reading.deleteFolder(root, target.name);
              onChanged();
            }}>
            <Trash2 size={13.5} aria-hidden="true" />
            <span>{tr("删除文件夹（保留书签）")}</span>
          </button>
        </>
      );
    }
    const current = folders.find((f) => f.paths.includes(target.path))?.name ?? null;
    return (
      <>
        {folders.length > 0 && (
          <>
            {renderMoveOption(target.path, null, current)}
            {folders.map((f) => renderMoveOption(target.path, f.name, current))}
            <div className="tree-context-sep" role="separator" />
          </>
        )}
        <button type="button" role="menuitem" className="tree-context-item"
          onClick={() => startEdit({ kind: "create", movePath: target.path })}>
          <FolderPlus size={13.5} aria-hidden="true" />
          <span>{tr("新建文件夹…")}</span>
        </button>
      </>
    );
  };

  return (
    <section className="nav-section" aria-label={tr("书签")}>
      <div className="nav-action-row">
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
            <FolderNameInput initial="" onSubmit={submitEdit} onCancel={() => setEdit(null)} />
          )}
          {unfiled.map(renderBookmark)}
        </>
      )}
      {menu && createPortal(
        <div
          ref={menuRef}
          className="tree-context-menu bookmark-menu"
          role="menu"
          aria-label={menu.kind === "folder" ? tr("书签文件夹操作") : tr("移动到文件夹")}
        >
          {renderMenuItems(menu)}
        </div>,
        document.body
      )}
    </section>
  );
}
