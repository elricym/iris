import React, { useMemo, useState } from "react";
import {
  ChevronRight,
  File,
  FileText,
  Film,
  Folder,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Table as TableIcon,
} from "lucide-react";
import type { FileNode } from "../mygo";
import { getCodeLanguageIcon } from "../lib/codeIcons";

interface FileTreeProps {
  nodes: FileNode[];
  activePath: string;
  changedPaths: Set<string>;
  onSelect: (path: string) => void;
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

function renderFileIcon(node: FileNode) {
  const style: React.CSSProperties = { flexShrink: 0 };
  switch (node.kind) {
    case "markdown":
      return <FileText size={13.5} style={{ ...style, opacity: 0.9 }} />;
    case "code": {
      const CodeIcon = getCodeLanguageIcon(node.path);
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

export const FileTree = React.memo(function FileTree({
  nodes,
  activePath,
  changedPaths,
  onSelect,
}: FileTreeProps) {
  // Collapse directories by default on large repositories (>80 nodes) so DOM stays small and responsive.
  const isLargeTree = useMemo(() => countTreeNodes(nodes, 81) > 80, [nodes]);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});

  const toggle = (path: string, currentlyOpen: boolean) => {
    setToggled((prev) => ({ ...prev, [path]: !currentlyOpen }));
  };

  const renderNodes = (items: FileNode[], depth: number): React.ReactNode =>
    items.map((node) => {
      if (node.isDir) {
        const defaultOpen = isLargeTree
          ? Boolean(activePath && activePath.startsWith(node.path + "/"))
          : true;
        const isOpen = node.path in toggled ? Boolean(toggled[node.path]) : defaultOpen;
        return (
          <div key={node.path}>
            <button
              type="button"
              className="tree-row"
              aria-expanded={isOpen}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onClick={() => toggle(node.path, isOpen)}
            >
              <ChevronRight size={13} className={`tree-chevron ${isOpen ? "open" : ""}`} />
              {isOpen ? (
                <FolderOpen size={14} style={{ flexShrink: 0 }} />
              ) : (
                <Folder size={14} style={{ flexShrink: 0 }} />
              )}
              <span className="nav-item-label">{node.name}</span>
            </button>
            {isOpen && node.children ? (
              <div className="tree-branch-children">
                {renderNodes(node.children, depth + 1)}
              </div>
            ) : null}
          </div>
        );
      }

      const isActive = node.path === activePath;
      const isModified = changedPaths.has(node.path);

      return (
        <button
          key={node.path}
          type="button"
          className={`tree-row ${isActive ? "active" : ""}`}
          style={{ paddingLeft: `${24 + depth * 14}px` }}
          onClick={() => onSelect(node.path)}
          title={node.path}
        >
          {renderFileIcon(node)}
          <span className="nav-item-label">{node.name}</span>
          {isModified ? <span className="modified-dot" title="本草稿已修改" /> : null}
        </button>
      );
    });

  if (nodes.length === 0) {
    return (
      <div style={{ padding: "8px 10px", fontSize: "12px", color: "var(--text-muted)" }}>
        当前目录下暂无文件
      </div>
    );
  }

  return <div className="file-tree-root">{renderNodes(nodes, 0)}</div>;
});
