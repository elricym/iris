import React, { useState } from "react";
import { Bookmark, BookmarkMinus, Columns2, Ellipsis } from "lucide-react";
import { tr } from "../i18n";
import { anchorBelow, BookmarkMenu, type MenuAnchor } from "./BookmarkFolderPicker";

interface MoreMenuProps {
  onOpen?: () => void;
  /** Left out while no file is open. */
  bookmark?: { active: boolean; onToggle: (trigger: HTMLElement) => void };
  split: { active: boolean; onToggle: () => void };
}

/** The top bar's ⋯ menu: what people do with a document now and then. */
export function MoreMenu({ onOpen, bookmark, split }: MoreMenuProps) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const item = (icon: React.ReactNode, label: string, run: (trigger: HTMLElement) => void, shortcut?: string) => (
    <button
      type="button"
      role="menuitem"
      className="tree-context-item"
      onClick={() => {
        const { trigger } = anchor!;
        setAnchor(null);
        trigger.focus({ preventScroll: true });
        run(trigger);
      }}
    >
      {icon}
      <span>{label}</span>
      {shortcut ? <span className="menu-shortcut">{shortcut}</span> : null}
    </button>
  );
  return (
    <>
      <button
        type="button"
        className={`icon-btn ${anchor ? "is-active" : ""}`}
        aria-label={tr("更多操作")}
        data-tip={tr("更多操作")}
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        onClick={(e) => {
          if (!anchor) onOpen?.();
          setAnchor(anchor ? null : anchorBelow(e.currentTarget));
        }}
      >
        <Ellipsis size={16} aria-hidden="true" />
      </button>
      {anchor ? (
        <BookmarkMenu anchor={anchor} label={tr("更多操作")} onClose={() => setAnchor(null)}>
          {bookmark
            ? item(
                bookmark.active ? <BookmarkMinus size={14} aria-hidden="true" /> : <Bookmark size={14} aria-hidden="true" />,
                bookmark.active ? tr("取消书签") : tr("添加书签"),
                bookmark.onToggle
              )
            : null}
          {item(<Columns2 size={14} aria-hidden="true" />, split.active ? tr("退出分栏视图") : tr("分栏视图"), split.onToggle, "⌘⇧\\")}
        </BookmarkMenu>
      ) : null}
    </>
  );
}
