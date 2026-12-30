import { tr } from "../i18n";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bookmark, BookmarkMinus, Check, Folder, FolderPlus } from "lucide-react";
import { reading, type BookmarkFolder } from "../lib/reading";

export interface MenuAnchor {
  x: number;
  y: number;
  trigger: HTMLElement;
  /** Opens upward from `y`, for buttons at the bottom of the window. */
  up?: boolean;
}

export function anchorBelow(trigger: HTMLElement): MenuAnchor {
  const rect = trigger.getBoundingClientRect();
  return { x: rect.left, y: rect.bottom + 4, trigger };
}

export function anchorAbove(trigger: HTMLElement): MenuAnchor {
  const rect = trigger.getBoundingClientRect();
  return { x: rect.left, y: rect.top - 4, trigger, up: true };
}

export function FolderNameInput({ initial = "", commitOnBlur = false, onSubmit, onCancel }: {
  initial?: string;
  commitOnBlur?: boolean;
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
      <div className={`tree-inline-row ${error ? "has-error" : ""}`}>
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
          onBlur={() => {
            if (commitOnBlur) (error ? cancel : commit)();
          }}
        />
      </div>
      {error ? <div className="tree-inline-error" role="alert" style={{ marginLeft: 8 }}>{error}</div> : null}
    </div>
  );
}

/** Floating menu kept inside the window, with arrow keys, Escape and outside-click dismissal. */
export function BookmarkMenu({ anchor, label, onClose, children }: {
  anchor: MenuAnchor;
  label: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Runs on every render because the content can grow while the menu is open.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    el.style.left = `${Math.max(8, Math.min(anchor.x, window.innerWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(anchor.up ? anchor.y - el.offsetHeight : anchor.y, window.innerHeight - el.offsetHeight - 8))}px`;
  });

  useEffect(() => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    (items.find((el) => el.ariaChecked === "true") ?? items[0])?.focus({ preventScroll: true });
    const close = () => closeRef.current();
    const closeOutside = (e: Event) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target)) return;
      // The menu button closes its own menu on click.
      if (e.type === "pointerdown" && anchor.trigger.ariaHasPopup && anchor.trigger.contains(target)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        close();
        anchor.trigger.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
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
  }, [anchor]);

  return createPortal(
    <div ref={menuRef} className="tree-context-menu bookmark-menu" role="menu" aria-label={label}>
      {children}
    </div>,
    document.body
  );
}

export function FolderOptions({ folders, current, onPick }: {
  folders: BookmarkFolder[];
  current: string | null;
  onPick: (folder: string | null) => void;
}) {
  return [null, ...folders.map((f) => f.name)].map((folder) => (
    <button
      key={folder ?? ""}
      type="button"
      role="menuitemradio"
      aria-checked={folder === current}
      className="tree-context-item"
      title={folder ?? undefined}
      onClick={() => onPick(folder)}
    >
      {folder === null ? <Bookmark size={13.5} aria-hidden="true" /> : <Folder size={13.5} aria-hidden="true" />}
      <span className="nav-item-label">{folder ?? tr("未分类")}</span>
      {folder === current && <Check size={13.5} aria-hidden="true" />}
    </button>
  ));
}

/** Files one bookmark, from either the sidebar or the document's bookmark button. */
export function BookmarkFolderPicker({ root, path, folders, anchor, heading, onRemove, onClose, onChanged }: {
  root: string;
  path: string;
  folders: BookmarkFolder[];
  anchor: MenuAnchor;
  heading?: string;
  /** Adds "remove bookmark" below the folders. */
  onRemove?: () => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const current = folders.find((f) => f.paths.includes(path))?.name ?? null;

  const pick = (folder: string | null) => {
    if (folder !== current) {
      reading.moveToFolder(root, path, folder);
      onChanged();
    }
    onClose();
  };

  return (
    <BookmarkMenu anchor={anchor} label={tr("移动到文件夹")} onClose={onClose}>
      {heading && <div className="repo-menu-label">{heading}</div>}
      <FolderOptions folders={folders} current={current} onPick={pick} />
      <div className="tree-context-sep" role="separator" />
      {creating ? (
        <FolderNameInput
          onSubmit={(name) => {
            if (!reading.createFolder(root, name)) return false;
            pick(name.trim());
            return true;
          }}
          onCancel={() => setCreating(false)}
        />
      ) : (
        <button type="button" role="menuitem" className="tree-context-item" onClick={() => setCreating(true)}>
          <FolderPlus size={13.5} aria-hidden="true" />
          <span>{tr("新建文件夹…")}</span>
        </button>
      )}
      {onRemove ? (
        <>
          <div className="tree-context-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="tree-context-item"
            onClick={() => {
              onClose();
              onRemove();
            }}
          >
            <BookmarkMinus size={13.5} aria-hidden="true" />
            <span>{tr("移除书签")}</span>
          </button>
        </>
      ) : null}
    </BookmarkMenu>
  );
}
