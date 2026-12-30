import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useState } from "react";
import { ChevronsDownUp, ChevronsUpDown, FilePlus2, FolderPlus, Plus } from "lucide-react";
import { anchorBelow, BookmarkMenu, type MenuAnchor } from "./BookmarkFolderPicker";
import { FileTree, type FileTreeProps } from "./FileTree";
import { SidebarSection } from "./SidebarSection";
import { initialTreeExpansion, toggleAllAction, toggleAllDirs, type TreeExpansion } from "../lib/treeExpansion";

interface FileTreeSectionProps extends Omit<FileTreeProps, "expansion" | "onExpansionChange"> {
  /** The version the files belong to: a draft's title or the main branch. */
  detail?: string;
  hint?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What creating a file involves here, e.g. a new draft. Shown on the menu items. */
  createNote?: string;
}

/**
 * The sidebar's local files: a collapsible header over the tree. Folder states
 * are kept per root, so knowledge bases and drafts with folders of the same
 * name do not affect each other.
 */
export function FileTreeSection({ detail, hint, open, onOpenChange, createNote, ...tree }: FileTreeSectionProps) {
  useLocale();
  const { rootDir, nodes, stale = false, inlineCreate, selectedPaths, onRequestCreate } = tree;
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [byRoot, setByRoot] = useState<Record<string, TreeExpansion>>({});
  let expansion = byRoot[rootDir];
  if (!expansion) {
    // Decided on the first listing of a root and kept from then on.
    expansion = initialTreeExpansion(nodes);
    setByRoot({ ...byRoot, [rootDir]: expansion });
  }
  const updateExpansion = useCallback(
    (fn: (cur: TreeExpansion) => TreeExpansion) =>
      setByRoot((all) => {
        const cur = all[rootDir];
        const next = cur && fn(cur);
        return !next || next === cur ? all : { ...all, [rootDir]: next };
      }),
    [rootDir]
  );

  useEffect(() => {
    if (stale) setMenu(null);
  }, [stale]);

  const allAction = toggleAllAction(expansion, nodes);
  const allLabel = allAction === "restore" ? tr("恢复展开") : tr("折叠全部子目录");
  const selectedCount = selectedPaths?.length ?? 0;
  const create = (kind: "file" | "folder") => {
    setMenu(null);
    onRequestCreate(kind, "");
  };

  return (
    <SidebarSection
      bodyId="sidebar-files"
      label={tr("文件")}
      title={tr("文件")}
      detail={detail}
      hint={hint}
      open={open}
      onOpenChange={onOpenChange}
      meta={
        !open && selectedCount >= 2 ? (
          <span className="side-section-count" title={tr("连贯阅读中，共选中 {0} 个文件", selectedCount)}>
            {tr("已选 {0}", selectedCount)}
          </span>
        ) : null
      }
      actions={
        <>
          <button
            type="button"
            className="icon-btn"
            disabled={stale}
            aria-haspopup="menu"
            aria-expanded={Boolean(menu)}
            aria-label={tr("新建文件或文件夹")}
            data-tip={tr("新建文件或文件夹")}
            onClick={(e) => {
              const trigger = e.currentTarget;
              setMenu((cur) => (cur ? null : anchorBelow(trigger)));
            }}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={stale || !open || !allAction}
            aria-label={allLabel}
            data-tip={allLabel}
            onClick={() => updateExpansion((cur) => toggleAllDirs(cur, nodes))}
          >
            {allAction === "restore" ? <ChevronsUpDown size={13} aria-hidden="true" /> : <ChevronsDownUp size={13} aria-hidden="true" />}
          </button>
        </>
      }
    >
      {/* The name input waits for the tree it belongs to, so it can take focus. */}
      <FileTree {...tree} inlineCreate={stale ? null : inlineCreate} expansion={expansion} onExpansionChange={updateExpansion} />
      {menu && !stale ? (
        <BookmarkMenu anchor={menu} label={tr("新建文件或文件夹")} onClose={() => setMenu(null)}>
          <button type="button" role="menuitem" className="tree-context-item" title={createNote} onClick={() => create("file")}>
            <FilePlus2 size={13.5} aria-hidden="true" />
            <span className="nav-item-label">{tr("新建文件")}</span>
            <span className="kbd-hint">⌘N</span>
          </button>
          <button type="button" role="menuitem" className="tree-context-item" title={createNote} onClick={() => create("folder")}>
            <FolderPlus size={13.5} aria-hidden="true" />
            <span className="nav-item-label">{tr("新建文件夹")}</span>
          </button>
        </BookmarkMenu>
      ) : null}
    </SidebarSection>
  );
}
