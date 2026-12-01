import React, { useState } from "react";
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

export function FileTree({ nodes, activePath, changedPaths, onSelect }: FileTreeProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const toggle = (path: string) => {
    setCollapsed((prev) => ({ ...prev, [path]: !prev[path] }));
  };

  const renderNodes = (items: FileNode[], depth: number): React.ReactNode =>
    items.map((node) => {
      if (node.isDir) {
        const isOpen = !collapsed[node.path];
        return (
          <div key={node.path}>
            <button
              type="button"
              className="tree-row"
              aria-expanded={isOpen}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onClick={() => toggle(node.path)}
            >
              <ChevronRight size={13} className={`tree-chevron ${isOpen ? "open" : ""}`} />
              {isOpen ? (
                <FolderOpen size={14} style={{ flexShrink: 0 }} />
              ) : (
                <Folder size={14} style={{ flexShrink: 0 }} />
              )}
              <span className="nav-item-label">{node.name}</span>
            </button>
            <div className={`tree-branch ${isOpen ? "open" : ""}`}>
              <div className="tree-branch-inner">
                {node.children ? renderNodes(node.children, depth + 1) : null}
              </div>
            </div>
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

  return <div>{renderNodes(nodes, 0)}</div>;
}
