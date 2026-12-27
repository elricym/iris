import React from "react";
import { File, FileText, Film, Globe, Image as ImageIcon, Table as TableIcon } from "lucide-react";
import { getCodeLanguageIcon } from "../lib/codeIcons";

/** The file kind a name suggests, as the backend classifies it. */
export function inferFileKind(rawName: string): string {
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

export function FileIcon({ kind, path }: { kind: string | undefined; path: string }) {
  const style: React.CSSProperties = { flexShrink: 0 };
  switch (kind) {
    case "markdown":
      return <FileText size={13.5} style={{ ...style, opacity: 0.9 }} aria-hidden="true" />;
    case "code": {
      const CodeIcon = getCodeLanguageIcon(path);
      return <CodeIcon size={13.5} style={{ ...style, color: "var(--agent)", opacity: 0.9 }} />;
    }
    case "html":
      return <Globe size={13.5} style={{ ...style, color: "var(--accent)", opacity: 0.9 }} aria-hidden="true" />;
    case "pdf":
      return <FileText size={13.5} style={{ ...style, color: "var(--danger)", opacity: 0.9 }} aria-hidden="true" />;
    case "image":
      return <ImageIcon size={13.5} style={{ ...style, color: "var(--success)", opacity: 0.9 }} aria-hidden="true" />;
    case "media":
      return <Film size={13.5} style={{ ...style, color: "var(--warning)", opacity: 0.9 }} aria-hidden="true" />;
    case "table":
      return <TableIcon size={13.5} style={{ ...style, color: "var(--success)", opacity: 0.9 }} aria-hidden="true" />;
    default:
      return <File size={13.5} style={{ ...style, opacity: 0.55 }} aria-hidden="true" />;
  }
}
