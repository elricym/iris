import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronRight,
  File,
  FilePlus2,
  FileText,
  Film,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Image as ImageIcon,
  RefreshCw,
  Table as TableIcon,
} from "lucide-react";
import type { FileNode } from "../mygo";
import { getCodeLanguageIcon } from "../lib/codeIcons";

export interface InlineCreateState {
  kind: "file" | "folder";
  parentDir: string; // "" for repository root
}

interface FileTreeProps {
  nodes: FileNode[];
  activePath: string;
  changedPaths: Set<string>;
  inlineCreate: InlineCreateState | null;
  onSelect: (path: string) => void;
  onRequestCreate: (kind: "file" | "folder", parentDir: string) => void;
  onSubmitInlineCreate: (kind: "file" | "folder", parentDir: string, name: string) => Promise<void>;
  onCancelInlineCreate: () => void;
  onRevealInFinder?: (relPath: string) => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  targetDir: string;
  targetPath: string;
}

function countTreeNodes(items: FileNode[], cap = 100): number {
  let total = 0;
  for (const n of items) {
    total++;
    if (total >= cap) return total;
    if (n.isDir && n.children) {
      total += countTreeNodes(n.children, cap - total);
      if (total >= cap) return cap;
    }
  }
  return total;
}

function inferKindFromName(rawName: string): string {
  const base = rawName.trim().split("/").pop() ?? "";
  const lower = base.toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx < 0) return "markdown";
  const ext = lower.slice(dotIdx);
  if ([".md", ".markdown", ".mdx"].includes(ext)) return "markdown";
  if ([".html", ".htm"].includes(ext)) return "html";
  if (ext === ".pdf") return "pdf";
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg", ".ico", ".bmp"].includes(ext)) return "image";
  if ([".mp4", ".mov", ".webm", ".m4v", ".mp3", ".wav", ".m4a", ".ogg", ".flac"].includes(ext)) return "media";
  if ([".csv", ".tsv"].includes(ext)) return "table";
  return "code";
}

function renderFileIconByKind(kind: string | undefined, path: string) {
  switch (kind) {
    case "markdown":
      return <FileText size={13.5} className="ft-icon" />;
    case "code": {
      const CodeIcon = getCodeLanguageIcon(path);
      return <CodeIcon size={13.5} className="ft-icon ft-icon-code" />;
    }
    case "html":
      return <Globe size={13.5} className="ft-icon ft-icon-html" />;
    case "pdf":
      return <FileText size={13.5} className="ft-icon ft-icon-pdf" />;
    case "image":
      return <ImageIcon size={13.5} className="ft-icon ft-icon-image" />;
    case "media":
      return <Film size={13.5} className="ft-icon ft-icon-media" />;
    case "table":
      return <TableIcon size={13.5} className="ft-icon ft-icon-table" />;
    default:
      return <File size={13.5} className="ft-icon ft-icon-other" />;
  }
}

function parentDirOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(0, idx) : "";
}

function ancestorDirsOf(dirPath: string): string[] {
  if (!dirPath) return [];
  const parts = dirPath.split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    out.push(parts.slice(0, i + 1).join("/"));
  }
  return out;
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
  const inferredKind = inferKindFromName(previewPath);

  return (
    <div ref={rowRef} className="tree-inline-wrap">
      <div
        className={`tree-inline-row ${error ? "has-error" : ""}`}
        style={{ paddingLeft: `${indentPx}px` }}
      >
        {kind === "folder" ? (
          <ChevronRight size={13} className="tree-chevron is-faint" aria-hidden="true" />
        ) : null}
        {submitting ? (
          <RefreshCw size={13.5} className="icon-spin ft-icon ft-icon-folder" aria-hidden="true" />
        ) : kind === "folder" ? (
          <Folder size={14} className="ft-icon ft-icon-folder" aria-hidden="true" />
        ) : (
          renderFileIconByKind(inferredKind, previewPath)
        )}
        <input
          ref={inputRef}
          type="text"
          className="tree-inline-input"
          value={value}
          disabled={submitting}
          placeholder={kind === "folder" ? "输入文件夹名…" : "输入文件名（默认 .md）"}
          aria-label={kind === "folder" ? "新建文件夹名称" : "新建文件名称"}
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
  nodes,
  activePath,
  changedPaths,
  inlineCreate,
  onSelect,
  onRequestCreate,
  onSubmitInlineCreate,
  onCancelInlineCreate,
  onRevealInFinder,
}: FileTreeProps) {
  // Collapse directories by default on large repositories (>80 nodes) so DOM stays small and responsive.
  const isLargeTree = useMemo(() => countTreeNodes(nodes, 81) > 80, [nodes]);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const menuRef = useRef<HTMLDivElement | null>(null);
  // Roving tabindex (L6): one tree item is in the Tab order; arrow keys move between items.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);

  // Auto-expand ancestor folders when activePath changes
  useEffect(() => {
    const dir = parentDirOf(activePath);
    if (!dir) return;
    const ancestors = ancestorDirsOf(dir);
    setToggled((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const a of ancestors) {
        if (next[a] !== true) {
          next[a] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activePath]);

  // Auto-expand target directory (and its ancestors) when inline creation starts
  useEffect(() => {
    if (!inlineCreate?.parentDir) return;
    const ancestors = ancestorDirsOf(inlineCreate.parentDir);
    setToggled((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const a of ancestors) {
        if (next[a] !== true) {
          next[a] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [inlineCreate]);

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

  const toggle = (path: string, currentlyOpen: boolean) => {
    setToggled((prev) => ({ ...prev, [path]: !currentlyOpen }));
  };

  // Which visible item holds tabIndex=0: the last focused one, else the open file, else the first.
  const visiblePaths = useMemo(() => {
    const out: string[] = [];
    const walk = (items: FileNode[]) => {
      for (const n of items) {
        out.push(n.path);
        if (n.isDir && n.children) {
          const defaultOpen = isLargeTree ? Boolean(activePath && activePath.startsWith(n.path + "/")) : true;
          const open = n.path in toggled ? Boolean(toggled[n.path]) : defaultOpen;
          if (open) walk(n.children);
        }
      }
    };
    walk(nodes);
    return out;
  }, [activePath, isLargeTree, nodes, toggled]);
  const tabStopPath =
    focusedPath && visiblePaths.includes(focusedPath)
      ? focusedPath
      : activePath && visiblePaths.includes(activePath)
      ? activePath
      : visiblePaths[0] ?? null;

  const focusItem = (el: HTMLElement | undefined | null) => {
    if (!el) return;
    el.focus();
    setFocusedPath(el.dataset.path ?? null);
  };

  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.getAttribute("role") !== "treeitem") return;
    const items = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []);
    const idx = items.indexOf(target);
    if (idx < 0) return;
    const path = target.dataset.path ?? "";
    const isDir = target.dataset.dir === "1";
    const expanded = target.getAttribute("aria-expanded") === "true";
    const level = Number(target.getAttribute("aria-level") ?? "1");
    let handled = true;
    switch (e.key) {
      case "ArrowDown":
        focusItem(items[idx + 1]);
        break;
      case "ArrowUp":
        focusItem(items[idx - 1]);
        break;
      case "Home":
        focusItem(items[0]);
        break;
      case "End":
        focusItem(items[items.length - 1]);
        break;
      case "ArrowRight":
        if (isDir && !expanded) toggle(path, false);
        else if (isDir && Number(items[idx + 1]?.getAttribute("aria-level") ?? "0") > level) focusItem(items[idx + 1]);
        break;
      case "ArrowLeft":
        if (isDir && expanded) {
          toggle(path, true);
        } else {
          const parent = parentDirOf(path);
          focusItem(parent ? items.find((el) => el.dataset.path === parent) : null);
        }
        break;
      default:
        handled = false;
    }
    if (handled) e.preventDefault();
  };

  const openMenuAt = (e: React.MouseEvent, targetDir: string, targetPath: string) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, targetDir, targetPath });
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
        const defaultOpen = isLargeTree
          ? Boolean(activePath && activePath.startsWith(node.path + "/"))
          : true;
        const isOpen = hasInlineInside
          ? true
          : node.path in toggled
          ? Boolean(toggled[node.path])
          : defaultOpen;
        const isMenuTarget = Boolean(menu && menu.targetPath === node.path);
        return (
          <div key={node.path}>
            <button
              type="button"
              role="treeitem"
              aria-level={depth + 1}
              aria-expanded={isOpen}
              data-path={node.path}
              data-dir="1"
              tabIndex={tabStopPath === node.path ? 0 : -1}
              onFocus={() => setFocusedPath(node.path)}
              className={`tree-row ${isMenuTarget ? "context-target" : ""}`}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onClick={() => toggle(node.path, isOpen)}
              onContextMenu={(e) => openMenuAt(e, node.path, node.path)}
            >
              <ChevronRight size={13} className={`tree-chevron ${isOpen ? "open" : ""}`} />
              {isOpen ? (
                <FolderOpen size={14} className="ft-icon" />
              ) : (
                <Folder size={14} className="ft-icon" />
              )}
              <span className="nav-item-label">{node.name}</span>
            </button>
            {isOpen && (hasInlineInside || (node.children && node.children.length > 0)) ? (
              <div className="tree-branch-children" role="group">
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
      const isModified = changedPaths.has(node.path);
      const isMenuTarget = Boolean(menu && menu.targetPath === node.path);

      return (
        <button
          key={node.path}
          type="button"
          role="treeitem"
          aria-level={depth + 1}
          aria-selected={isActive}
          data-path={node.path}
          tabIndex={tabStopPath === node.path ? 0 : -1}
          onFocus={() => setFocusedPath(node.path)}
          className={`tree-row ${isActive ? "active" : ""} ${isMenuTarget ? "context-target" : ""}`}
          style={{ paddingLeft: `${24 + depth * 14}px` }}
          onClick={() => onSelect(node.path)}
          onContextMenu={(e) => openMenuAt(e, parentDirOf(node.path), node.path)}
          title={node.path}
        >
          {renderFileIconByKind(node.kind, node.path)}
          <span className="nav-item-label">{node.name}</span>
          {isModified ? <span className="modified-dot" title="本草稿已修改" /> : null}
        </button>
      );
    });

  const hasRootInline = Boolean(inlineCreate && inlineCreate.parentDir === "");

  return (
    <div
      ref={rootRef}
      className="file-tree-root"
      role="tree"
      aria-label="文件"
      onKeyDown={handleTreeKeyDown}
      onContextMenu={(e) => openMenuAt(e, "", "")}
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
        <div className="u-hint u-hint-pad">
          当前目录下暂无文件，右键可新建
        </div>
      ) : (
        renderNodes(nodes, 0)
      )}

      {menu
        ? createPortal(
            <div
              ref={menuRef}
              className="tree-context-menu"
              role="menu"
              aria-label="目录操作菜单"
              style={{ left: `${menuPos.left}px`, top: `${menuPos.top}px` }}
            >
              <button
                type="button"
                role="menuitem"
                className="tree-context-item"
                onClick={() => triggerCreateFromMenu("file")}
              >
                <FilePlus2 size={13.5} aria-hidden="true" />
                <span>新建文件</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="tree-context-item"
                onClick={() => triggerCreateFromMenu("folder")}
              >
                <FolderPlus size={13.5} aria-hidden="true" />
                <span>新建文件夹</span>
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
                    <span>在 Finder 中显示</span>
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
