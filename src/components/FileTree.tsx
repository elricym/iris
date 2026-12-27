import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookmarkMinus,
  BookmarkPlus,
  BookOpenText,
  ChevronRight,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  History,
  PanelLeft,
  PanelRight,
  RefreshCw,
} from "lucide-react";
import type { FileNode } from "../mygo";
import { FileIcon, inferFileKind } from "./FileIcon";
import { dirSubtree, hidingDir, isDirExpanded, parentDirsOf, setDirsExpanded, type TreeExpansion } from "../lib/treeExpansion";
import type { PaneSide } from "../lib/splitView";
import { clickModifiers, selectionJoins, visibleTreeFiles, type TreeClickModifiers } from "../lib/fileSelection";

export interface InlineCreateState {
  kind: "file" | "folder";
  parentDir: string; // "" for repository root
}

export interface FileTreeProps {
  /** The root `nodes` was listed from. */
  rootDir: string;
  nodes: FileNode[];
  /** Another root is being listed: these nodes are only a placeholder and take no input. */
  stale?: boolean;
  expansion: TreeExpansion;
  onExpansionChange: (fn: (cur: TreeExpansion) => TreeExpansion) => void;
  activePath: string;
  splitFiles?: { left: string; right: string; active: PaneSide } | null;
  changedPaths: Set<string>;
  inlineCreate: InlineCreateState | null;
  onSelect: (path: string) => void;
  onOpenInSide?: (path: string, side: PaneSide) => void;
  onFilePointerDown?: (path: string, name: string, e: React.PointerEvent<HTMLButtonElement>) => void;
  onRequestCreate: (kind: "file" | "folder", parentDir: string) => void;
  onSubmitInlineCreate: (kind: "file" | "folder", parentDir: string, name: string) => Promise<void>;
  onCancelInlineCreate: () => void;
  onRevealInFinder?: (relPath: string) => void;
  /** Files selected for continuous reading (two or more), in tree order. */
  selectedPaths?: readonly string[];
  /**
   * A ⌘ / Shift click on a file. `visible` lists the files a user can see
   * (collapsed folders skipped), top to bottom, for Shift ranges.
   */
  onMultiSelect?: (path: string, mods: TreeClickModifiers, visible: string[]) => void;
  /** "连贯阅读此目录" in a folder's context menu. */
  onReadFolder?: (folderPath: string) => void;
  bookmarkedPaths?: ReadonlySet<string>;
  onToggleBookmark?: (path: string) => void;
  /** "查看文件历史" in a file's context menu. */
  onShowHistory?: (path: string) => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  targetDir: string;
  targetPath: string;
  isFile: boolean;
}

function parentDirOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(0, idx) : "";
}

interface InlineCreateRowProps {
  kind: "file" | "folder";
  parentDir: string;
  depth: number;
  onSubmit: (kind: "file" | "folder", parentDir: string, name: string) => Promise<void>;
  onCancel: () => void;
}

function InlineCreateRow({ kind, parentDir, depth, onSubmit, onCancel }: InlineCreateRowProps) {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      rowRef.current?.scrollIntoView({ block: "nearest" });
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [kind, parentDir]);

  const commit = useCallback(async () => {
    if (submitting || settledRef.current) return;
    const trimmed = value.trim();
    if (!trimmed) {
      settledRef.current = true;
      onCancel();
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await onSubmit(kind, parentDir, trimmed);
      settledRef.current = true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [kind, onCancel, onSubmit, parentDir, submitting, value]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      settledRef.current = true;
      onCancel();
      return;
    }
    if (e.key === "Enter") {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      void commit();
    }
  };

  const handleBlur = () => {
    if (submitting || settledRef.current) return;
    if (!value.trim() || error) {
      settledRef.current = true;
      onCancel();
      return;
    }
    void commit();
  };

  const indentPx = kind === "folder" ? 8 + depth * 14 : 24 + depth * 14;
  const previewPath = value.trim() || "untitled.md";
  const inferredKind = inferFileKind(previewPath);

  return (
    <div ref={rowRef} className="tree-inline-wrap">
      <div
        className={`tree-inline-row ${error ? "has-error" : ""}`}
        style={{ paddingLeft: `${indentPx}px` }}
      >
        {kind === "folder" ? (
          <ChevronRight size={13} className="tree-chevron" style={{ opacity: 0.45 }} aria-hidden="true" />
        ) : null}
        {submitting ? (
          <RefreshCw size={13.5} className="icon-spin" style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />
        ) : kind === "folder" ? (
          <Folder size={14} style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true" />
        ) : (
          <FileIcon kind={inferredKind} path={previewPath} />
        )}
        <input
          ref={inputRef}
          type="text"
          className="tree-inline-input"
          value={value}
          disabled={submitting}
          placeholder={kind === "folder" ? tr("输入文件夹名称…") : tr("输入文件名（默认扩展名为 .md）")}
          aria-label={kind === "folder" ? tr("新建文件夹名称") : tr("新建文件名称")}
          aria-invalid={Boolean(error)}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError("");
          }}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
        />
      </div>
      {error ? (
        <div
          className="tree-inline-error"
          role="alert"
          style={{ marginLeft: `${indentPx}px` }}
        >
          {error}
        </div>
      ) : null}
    </div>
  );
}

export const FileTree = React.memo(function FileTree({
  rootDir,
  nodes,
  stale = false,
  expansion,
  onExpansionChange,
  activePath,
  splitFiles,
  changedPaths,
  inlineCreate,
  onSelect,
  onOpenInSide,
  onFilePointerDown,
  onRequestCreate,
  onSubmitInlineCreate,
  onCancelInlineCreate,
  onRevealInFinder,
  selectedPaths,
  onMultiSelect,
  onReadFolder,
  bookmarkedPaths,
  onToggleBookmark,
  onShowHistory,
}: FileTreeProps) {
  useLocale();
  const selectedSet = useMemo(() => new Set(selectedPaths ?? []), [selectedPaths]);
  const multiCount = selectedSet.size >= 2 ? selectedSet.size : 0;
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const menuRef = useRef<HTMLDivElement | null>(null);

  // A file that has just been opened (from search, a link, a bookmark…) shows up
  // in the tree. This happens once per file: folders the user closes afterwards
  // stay closed.
  const left = splitFiles?.left ?? "";
  const right = splitFiles?.right ?? "";
  const revealedRef = useRef<Record<string, { active: string; open: string[] }>>({});
  const scrollToRef = useRef("");
  const activeRowRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    // The open files already belong to the next root.
    if (stale) return;
    const seen = revealedRef.current[rootDir] ?? { active: "", open: [] };
    const open = [activePath, left, right].filter(Boolean);
    const fresh = open.filter((p) => !seen.open.includes(p));
    if (activePath && activePath !== seen.active) {
      fresh.push(activePath);
      scrollToRef.current = activePath;
    }
    // Another view on top clears activePath; coming back is not opening the file again.
    revealedRef.current[rootDir] = { active: activePath || seen.active, open: open.length ? open : seen.open };
    if (fresh.length) onExpansionChange((cur) => setDirsExpanded(cur, fresh.flatMap(parentDirsOf), true));
  }, [activePath, left, onExpansionChange, right, rootDir, stale]);

  // Runs after the folders above have opened, or once a new file has been listed.
  useEffect(() => {
    if (stale || !activePath || scrollToRef.current !== activePath || !activeRowRef.current) return;
    scrollToRef.current = "";
    activeRowRef.current.scrollIntoView({ block: "nearest" });
  }, [activePath, expansion, nodes, stale]);

  // Auto-expand target directory (and its ancestors) when inline creation starts
  useEffect(() => {
    const dir = inlineCreate?.parentDir;
    if (dir) onExpansionChange((cur) => setDirsExpanded(cur, [...parentDirsOf(dir), dir], true));
  }, [inlineCreate, onExpansionChange]);

  // A menu opened on the previous root's file must not act on the next root.
  useEffect(() => {
    if (stale) setMenu(null);
  }, [stale]);

  // Clamp context menu inside viewport bounds
  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 180;
    const height = el?.offsetHeight ?? 110;
    const left = Math.max(8, Math.min(menu.x, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(menu.y, window.innerHeight - height - 8));
    setMenuPos({ left, top });
  }, [menu]);

  // Dismiss context menu on outside click, Escape, scroll, blur, or resize
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
        if (!items || items.length === 0) return;
        e.preventDefault();
        const activeIdx = Array.from(items).indexOf(document.activeElement as HTMLButtonElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx = activeIdx < 0 ? 0 : (activeIdx + delta + items.length) % items.length;
        items[nextIdx]?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  // Whether a folder row is expanded; renderNodes and Shift ranges share it.
  const isDirOpen = (dirPath: string): boolean => {
    if (inlineCreate && inlineCreate.parentDir === dirPath) return true;
    return isDirExpanded(expansion, dirPath);
  };

  // Adjacent selected rows are drawn as one block.
  const joins = multiCount ? selectionJoins(nodes, isDirOpen, selectedSet) : null;
  // The open file is inside a closed folder: that folder's row stands in for it.
  const activeHiddenIn = activePath && !multiCount ? hidingDir(isDirOpen, activePath) : null;

  const handleFileClick = (path: string, e: React.MouseEvent<HTMLButtonElement>) => {
    const mods = clickModifiers(e);
    if (onMultiSelect && (mods.toggle || mods.range)) {
      e.preventDefault();
      onMultiSelect(path, mods, visibleTreeFiles(nodes, isDirOpen));
      return;
    }
    onSelect(path);
  };

  const toggle = (node: FileNode, currentlyOpen: boolean, recursive: boolean) => {
    const dirs = recursive ? dirSubtree(node) : [node.path];
    onExpansionChange((cur) => setDirsExpanded(cur, dirs, !currentlyOpen));
  };

  const openMenuAt = (e: React.MouseEvent, targetDir: string, targetPath: string, isFile: boolean) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, targetDir, targetPath, isFile });
  };

  const triggerCreateFromMenu = (kind: "file" | "folder") => {
    if (!menu) return;
    const dir = menu.targetDir;
    setMenu(null);
    onRequestCreate(kind, dir);
  };

  const renderNodes = (items: FileNode[], depth: number): React.ReactNode =>
    items.map((node) => {
      if (node.isDir) {
        const hasInlineInside = Boolean(inlineCreate && inlineCreate.parentDir === node.path);
        const isOpen = isDirOpen(node.path);
        const isMenuTarget = Boolean(menu && menu.targetPath === node.path);
        return (
          <div key={node.path}>
            <button
              type="button"
              className={`tree-row ${isMenuTarget ? "context-target" : ""} ${activeHiddenIn === node.path ? "contains-active" : ""}`}
              aria-expanded={isOpen}
              title={
                activeHiddenIn === node.path
                  ? tr("包含当前文件（⌥ 单击可展开或折叠全部子目录）")
                  : tr("⌥ 单击可展开或折叠全部子目录")
              }
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onClick={(e) => toggle(node, isOpen, e.altKey)}
              onContextMenu={(e) => openMenuAt(e, node.path, node.path, false)}
            >
              <ChevronRight size={13} className={`tree-chevron ${isOpen ? "open" : ""}`} />
              {isOpen ? (
                <FolderOpen size={14} style={{ flexShrink: 0 }} />
              ) : (
                <Folder size={14} style={{ flexShrink: 0 }} />
              )}
              <span className="nav-item-label">{node.name}</span>
            </button>
            {isOpen && (hasInlineInside || (node.children && node.children.length > 0)) ? (
              <div className="tree-branch-children">
                {hasInlineInside && inlineCreate ? (
                  <InlineCreateRow
                    key={`${inlineCreate.kind}::${inlineCreate.parentDir}`}
                    kind={inlineCreate.kind}
                    parentDir={inlineCreate.parentDir}
                    depth={depth + 1}
                    onSubmit={onSubmitInlineCreate}
                    onCancel={onCancelInlineCreate}
                  />
                ) : null}
                {node.children ? renderNodes(node.children, depth + 1) : null}
              </div>
            ) : null}
          </div>
        );
      }

      const isActive = node.path === activePath;
      const inLeft = Boolean(splitFiles && splitFiles.left === node.path);
      const inRight = Boolean(splitFiles && splitFiles.right === node.path);
      const isSecondarySplit = !isActive && (inLeft || inRight);
      const isModified = changedPaths.has(node.path);
      const isMenuTarget = Boolean(menu && menu.targetPath === node.path);
      const isMultiSelected = multiCount > 0 && selectedSet.has(node.path);
      const join = joins?.get(node.path);

      return (
        <button
          key={node.path}
          ref={isActive ? activeRowRef : undefined}
          type="button"
          aria-current={isActive && !multiCount ? "page" : undefined}
          className={`tree-row tree-file-row ${isActive && !multiCount ? "active" : ""} ${isMultiSelected ? "is-multi-selected" : ""} ${join?.above ? "joins-above" : ""} ${join?.below ? "joins-below" : ""} ${isSecondarySplit && !multiCount ? "is-split-secondary" : ""} ${isMenuTarget ? "context-target" : ""}`}
          style={{ paddingLeft: `${24 + depth * 14}px` }}
          data-multi-selected={isMultiSelected || undefined}
          onMouseDown={(e) => {
            // Shift-click selects files, not the row text.
            if (e.shiftKey) e.preventDefault();
          }}
          onClick={(e) => handleFileClick(node.path, e)}
          onPointerDown={(e) => onFilePointerDown?.(node.path, node.name, e)}
          onContextMenu={(e) => openMenuAt(e, parentDirOf(node.path), node.path, true)}
          title={isMultiSelected ? tr("{0}（连贯阅读中，⌘ 单击取消选中）", node.path) : tr("{0}（拖至任一分栏可并排查看；⌘ / Shift 单击多选连贯阅读）", node.path)}
        >
          <FileIcon kind={node.kind} path={node.path} />
          <span className="nav-item-label">{node.name}</span>
          {isModified ? <span className="modified-dot" title={tr("当前草稿中已修改")} /> : null}
        </button>
      );
    });

  const hasRootInline = Boolean(inlineCreate && inlineCreate.parentDir === "");

  return (
    <div
      className="file-tree-root"
      inert={stale}
      aria-busy={stale || undefined}
      onContextMenu={(e) => openMenuAt(e, "", "", false)}
    >
      {hasRootInline && inlineCreate ? (
        <InlineCreateRow
          key={`${inlineCreate.kind}::root`}
          kind={inlineCreate.kind}
          parentDir=""
          depth={0}
          onSubmit={onSubmitInlineCreate}
          onCancel={onCancelInlineCreate}
        />
      ) : null}

      {nodes.length === 0 && !hasRootInline ? (
        <div style={{ padding: "8px 10px", fontSize: "12px", color: "var(--text-muted)" }}>
          {tr("此文件夹为空。右键单击可新建文件。")}
        </div>
      ) : (
        renderNodes(nodes, 0)
      )}

      {menu && !stale
        ? createPortal(
            <div
              ref={menuRef}
              className="tree-context-menu"
              role="menu"
              aria-label={tr("文件夹操作")}
              style={{ left: `${menuPos.left}px`, top: `${menuPos.top}px` }}
            >
              {menu.isFile && onOpenInSide ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      const target = menu.targetPath;
                      setMenu(null);
                      onOpenInSide(target, "left");
                    }}
                  >
                    <PanelLeft size={13.5} aria-hidden="true" />
                    <span>{tr("在左栏打开")}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      const target = menu.targetPath;
                      setMenu(null);
                      onOpenInSide(target, "right");
                    }}
                  >
                    <PanelRight size={13.5} aria-hidden="true" />
                    <span>{tr("在右栏打开")}</span>
                  </button>
                  <div className="tree-context-sep" role="separator" />
                </>
              ) : null}
              {menu.isFile && onToggleBookmark ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      const target = menu.targetPath;
                      setMenu(null);
                      onToggleBookmark(target);
                    }}
                  >
                    {bookmarkedPaths?.has(menu.targetPath)
                      ? <BookmarkMinus size={13.5} aria-hidden="true" />
                      : <BookmarkPlus size={13.5} aria-hidden="true" />}
                    <span>{bookmarkedPaths?.has(menu.targetPath) ? tr("移除书签") : tr("加入书签")}</span>
                  </button>
                  <div className="tree-context-sep" role="separator" />
                </>
              ) : null}
              {menu.isFile && onShowHistory ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      const target = menu.targetPath;
                      setMenu(null);
                      onShowHistory(target);
                    }}
                  >
                    <History size={13.5} aria-hidden="true" />
                    <span>{tr("查看文件历史")}</span>
                  </button>
                  <div className="tree-context-sep" role="separator" />
                </>
              ) : null}
              {!menu.isFile && menu.targetPath && onReadFolder ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      const dir = menu.targetPath;
                      setMenu(null);
                      onExpansionChange((cur) => setDirsExpanded(cur, [...parentDirsOf(dir), dir], true));
                      onReadFolder(dir);
                    }}
                  >
                    <BookOpenText size={13.5} aria-hidden="true" />
                    <span>{tr("连贯阅读此目录")}</span>
                  </button>
                  <div className="tree-context-sep" role="separator" />
                </>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="tree-context-item"
                onClick={() => triggerCreateFromMenu("file")}
              >
                <FilePlus2 size={13.5} aria-hidden="true" />
                <span>{tr("新建文件")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="tree-context-item"
                onClick={() => triggerCreateFromMenu("folder")}
              >
                <FolderPlus size={13.5} aria-hidden="true" />
                <span>{tr("新建文件夹")}</span>
              </button>
              {onRevealInFinder ? (
                <>
                  <div className="tree-context-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      const reveal = menu.targetPath;
                      setMenu(null);
                      onRevealInFinder(reveal);
                    }}
                  >
                    <FolderOpen size={13.5} aria-hidden="true" />
                    <span>{tr("在 Finder 中显示")}</span>
                  </button>
                </>
              ) : null}
            </div>,
            document.body
          )
        : null}
    </div>
  );
});
