import { tr } from "../i18n";
import React, { useEffect, useRef, useState } from "react";
import { ChevronsUpDown, Folder, FolderOpen, LogOut, RefreshCw } from "lucide-react";
import type { RecentRepo, RepoInfo } from "../mygo";

interface RepoMenuProps {
  repo: RepoInfo;
  recentRepos: RecentRepo[];
  busy: boolean;
  onOpenRecent: (path: string) => void;
  onPickFolder: () => void;
  onRevealInFinder: () => void;
  onClose: () => void;
}

const MAX_RECENT = 5;

/**
 * Single entry point for everything library-related: shows the current library
 * (the branch is in the status bar) and folds "switch / open folder / reveal / close" into one menu,
 * replacing the old split between a title switcher and a footer "切换库" button.
 */
export function RepoMenu({
  repo,
  recentRepos,
  busy,
  onOpenRecent,
  onPickFolder,
  onRevealInFinder,
  onClose,
}: RepoMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const others = recentRepos.filter((r) => r.path !== repo.path).slice(0, MAX_RECENT);

  useEffect(() => {
    if (!open) return;
    const items = () =>
      Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    items()[0]?.focus();

    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const list = items();
        if (list.length === 0) return;
        e.preventDefault();
        const idx = list.indexOf(document.activeElement as HTMLButtonElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        list[(idx + delta + list.length) % list.length]?.focus();
      }
    };
    const onBlur = () => setOpen(false);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  return (
    <div className="repo-menu-root" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`repo-switcher ${open ? "is-open" : ""}`}
        onClick={() => setOpen((v) => !v)}
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        title={repo.path}
      >
        <span className="repo-name">{repo.name}</span>
        {busy ? (
          <RefreshCw size={13} className="icon-spin" role="status" aria-label={tr("正在打开知识库")} />
        ) : (
          <ChevronsUpDown size={13} className="repo-switcher-chevron" aria-hidden="true" />
        )}
      </button>

      {open ? (
        <div ref={menuRef} className="tree-context-menu repo-menu" role="menu" aria-label={tr("知识库")}>
          {others.length > 0 ? (
            <>
              <div className="repo-menu-label">{tr("最近打开")}</div>
              {others.map((r) => (
                <button
                  key={r.path}
                  type="button"
                  role="menuitem"
                  className="tree-context-item repo-menu-item"
                  onClick={run(() => onOpenRecent(r.path))}
                  title={r.path}
                >
                  <Folder size={13.5} aria-hidden="true" />
                  <span className="repo-menu-item-text">
                    <span className="repo-menu-item-name">{r.name}</span>
                    <span className="repo-menu-item-path">{r.path}</span>
                  </span>
                </button>
              ))}
              <div className="tree-context-sep" role="separator" />
            </>
          ) : null}
          <button type="button" role="menuitem" className="tree-context-item" onClick={run(onPickFolder)}>
            <FolderOpen size={13.5} aria-hidden="true" />
            <span>{tr("打开其他文件夹…")}</span>
          </button>
          <button type="button" role="menuitem" className="tree-context-item" onClick={run(onRevealInFinder)}>
            <Folder size={13.5} aria-hidden="true" />
            <span>{tr("在 Finder 中显示")}</span>
          </button>
          <div className="tree-context-sep" role="separator" />
          <button type="button" role="menuitem" className="tree-context-item" onClick={run(onClose)}>
            <LogOut size={13.5} aria-hidden="true" />
            <span>{tr("关闭知识库")}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
