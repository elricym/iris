import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { computePointMenuPosition, type OverlayPositionResult } from "../lib/overlayPosition";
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
  PanelLeft,
  PanelRight,
  RefreshCw,
  Table as TableIcon,
} from "lucide-react";
import type { FileNode } from "../mygo";
import { getCodeLanguageIcon } from "../lib/codeIcons";
import type { PaneSide } from "../lib/splitView";

export interface InlineCreateState {
  kind: "file" | "folder";
  parentDir: string; // "" for repository root
}

interface FileTreeProps {
  nodes: FileNode[];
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
}

interface ContextMenuState {
  x: number;
  y: number;
  targetDir: string;
  targetPath: string;
  isFile: boolean;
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
  const style: React.CSSProperties = { flexShrink: 0 };
  switch (kind) {
    case "markdown":
      return <FileText size={13.5} style={{ ...style, opacity: 0.9 }} />;
    case "code": {
      const CodeIcon = getCodeLanguageIcon(path);
      return <CodeIcon size={13.5} style={{ ...style, color: "var(--agent)", opacity: 0.9 }} />;
    }
    case "html":
      return <Globe size={13.5} style={{ ...style, color: "var(--accent)", opacity: 0.9 }} />;
    case "pdf":
      return <FileText size={13.5} style={{ ...style, color: "var(--danger)", opacity: 0.9 }} />;
    case "image":
      return <ImageIcon size={13.5} style={{ ...style, color: "var(--success)", opacity: 0.9 }} />;
    case "media":
      return <Film size={13.5} style={{ ...style, color: "var(--warning)", opacity: 0.9 }} />;
    case "table":
      return <TableIcon size={13.5} style={{ ...style, color: "var(--success)", opacity: 0.9 }} />;
    default:
      return <File size={13.5} style={{ ...style, opacity: 0.55 }} />;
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
          <ChevronRight size={13} className="tree-chevron" style={{ opacity: 0.45 }} aria-hidden="true" />
        ) : null}
        {submitting ? (
          <RefreshCw size={13.5} className="icon-spin" style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />
        ) : kind === "folder" ? (
          <Folder size={14} style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true" />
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
}: FileTreeProps) {
  // Collapse directories by default on large repositories (>80 nodes) so DOM stays small and responsive.
  const isLargeTree = useMemo(() => countTreeNodes(nodes, 81) > 80, [nodes]);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [menuPos, setMenuPos] = useState<OverlayPositionResult | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Auto-expand ancestor folders when activePath or split open files change
  useEffect(() => {
    const openPaths = [activePath, splitFiles?.left ?? "", splitFiles?.right ?? ""].filter(Boolean);
    if (openPaths.length === 0) return;
    const allAncestors: string[] = [];
    for (const p of openPaths) {
      const dir = parentDirOf(p);
      if (dir) allAncestors.push(...ancestorDirsOf(dir));
    }
    if (allAncestors.length === 0) return;
    setToggled((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const a of allAncestors) {
        if (next[a] !== true) {
          next[a] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activePath, splitFiles?.left, splitFiles?.right]);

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

  // Position context menu inside viewport bounds (flips up/left around click point, caps height)
  useLayoutEffect(() => {
    if (!menu) {
      setMenuPos(null);
      return;
    }
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 180;
    const height = Math.max(el?.scrollHeight ?? 0, el?.offsetHeight ?? 110);
    setMenuPos(
      computePointMenuPosition({
        x: menu.x,
        y: menu.y,
        overlay: { width, height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        padding: 16,
      })
    );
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
              className={`tree-row ${isMenuTarget ? "context-target" : ""}`}
              aria-expanded={isOpen}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onClick={() => toggle(node.path, isOpen)}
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

      return (
        <button
          key={node.path}
          type="button"
          className={`tree-row tree-file-row ${isActive ? "active" : ""} ${isSecondarySplit ? "is-split-secondary" : ""} ${isMenuTarget ? "context-target" : ""}`}
          style={{ paddingLeft: `${24 + depth * 14}px` }}
          onClick={() => onSelect(node.path)}
          onPointerDown={(e) => onFilePointerDown?.(node.path, node.name, e)}
          onContextMenu={(e) => openMenuAt(e, parentDirOf(node.path), node.path, true)}
          title={`${node.path}（可拖到右侧阅读区左/右栏并排查看）`}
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
      className="file-tree-root"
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
              data-placement={menuPos?.placement ?? "bottom-start"}
              style={
                menuPos
                  ? ({
                      left: `${menuPos.left}px`,
                      top: `${menuPos.top}px`,
                      maxHeight: `${menuPos.maxHeight}px`,
                      "--overlay-origin": menuPos.origin,
                    } as React.CSSProperties)
                  : { left: 0, top: 0, visibility: "hidden" }
              }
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
                    <span>在左栏打开</span>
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
                    <span>在右栏打开</span>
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
