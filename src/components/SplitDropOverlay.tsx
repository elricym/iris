import { tr } from "../i18n";
import React from "react";
import { createPortal } from "react-dom";
import { ArrowLeftRight, FileText, PanelLeft, PanelRight } from "lucide-react";
import type { PaneSide } from "../lib/splitView";

export type InternalDragPayload =
  | { kind: "tree-file"; path: string; name: string }
  | { kind: "pane-header"; fromSide: PaneSide; path: string; name: string }
  // A Notion page (bookmark key `notion:<id>`) or Google Drive file (`gdrive:<id>`) dragged onto a bookmark folder.
  | { kind: "notion-page"; path: string; name: string }
  | { kind: "gdrive-file"; path: string; name: string };

interface SplitDropOverlayProps {
  drag: InternalDragPayload;
  hoverSide: PaneSide | null;
  /** Bookmark folder under the pointer, shown next to the dragged file name. */
  bookmarkLabel?: string;
  pointer: { x: number; y: number };
  split: boolean;
  splitRatio: number;
  leftFile: string;
  rightFile: string;
}

function shortName(path: string): string {
  return path.split("/").pop() ?? path;
}

export function SplitDropOverlay({
  drag,
  hoverSide,
  bookmarkLabel,
  pointer,
  split,
  splitRatio,
  leftFile,
  rightFile,
}: SplitDropOverlayProps) {
  const isSwap = drag.kind === "pane-header";
  const gridTemplateColumns = split
    ? `${(splitRatio * 100).toFixed(3)}% 1fr`
    : "1fr 1fr";

  const renderZone = (side: PaneSide) => {
    const isHovered = hoverSide === side;
    const isSameOrigin = isSwap && drag.fromSide === side;
    const currentFile = side === "left" ? leftFile : rightFile;

    let title: string;
    let detail: string;
    let badge: string;

    if (isSwap) {
      if (isSameOrigin) {
        title = side === "left" ? tr("当前位于左栏") : tr("当前位于右栏");
        detail = tr("拖至另一栏以交换位置");
        badge = tr("原位置");
      } else {
        title = tr("交换左右分栏");
        detail = tr("将「{0}」移至{1}", drag.name, side === "left" ? tr("左栏") : tr("右栏"));
        badge = isHovered ? tr("释放以交换分栏") : tr("拖放至此");
      }
    } else if (split) {
      title = side === "left" ? tr("在左栏打开") : tr("在右栏打开");
      detail = currentFile ? tr("替换「{0}」", shortName(currentFile)) : tr("在{0}中查看", side === "left" ? tr("左栏") : tr("右栏"));
      badge = isHovered ? tr("释放以在{0}打开", side === "left" ? tr("左栏") : tr("右栏")) : tr("拖放至此");
    } else if (side === "left") {
      title = tr("在左栏打开");
      detail = leftFile ? tr("在左栏打开「{0}」，当前文件移至右栏", drag.name) : tr("打开文件");
      badge = isHovered ? tr("释放以并排查看") : tr("拖放至此");
    } else {
      title = tr("在右栏打开");
      detail = leftFile ? tr("与当前文件并排查看") : tr("打开文件");
      badge = isHovered ? tr("释放以并排查看") : tr("拖放至此");
    }

    const Icon = isSwap && !isSameOrigin ? ArrowLeftRight : side === "left" ? PanelLeft : PanelRight;

    return (
      <div
        key={side}
        className={`split-drop-zone is-${side} ${isHovered && !isSameOrigin ? "is-hover" : ""} ${
          isSameOrigin ? "is-origin" : ""
        }`}
      >
        <div className="split-drop-card">
          <Icon size={24} strokeWidth={1.7} aria-hidden="true" />
          <strong>{title}</strong>
          <span>{detail}</span>
          <small>{badge}</small>
        </div>
      </div>
    );
  };

  return (
    <>
      {drag.kind !== "notion-page" && drag.kind !== "gdrive-file" ? (
        <div
          className="split-drop-overlay"
          style={{ gridTemplateColumns }}
          role="presentation"
          aria-hidden="true"
        >
          {renderZone("left")}
          {renderZone("right")}
        </div>
      ) : null}

      {createPortal(
        <div
          className="drag-file-ghost"
          style={{ transform: `translate3d(${Math.round(pointer.x + 14)}px, ${Math.round(pointer.y + 12)}px, 0)` }}
          aria-hidden="true"
        >
          {drag.kind === "notion-page" ? (
            <span className="notion-mark is-small">N</span>
          ) : drag.kind === "gdrive-file" ? (
            <span className="notion-mark gdrive-mark is-small">G</span>
          ) : (
            <FileText size={13} />
          )}
          <span className="drag-file-ghost-name">{drag.name}</span>
          {bookmarkLabel ? <span className="drag-file-ghost-side">{bookmarkLabel}</span> : null}
          {hoverSide && !(isSwap && drag.fromSide === hoverSide) ? (
            <span className="drag-file-ghost-side">
              {isSwap ? tr("交换") : hoverSide === "left" ? tr("左栏") : tr("右栏")}
            </span>
          ) : null}
        </div>,
        document.body
      )}
    </>
  );
}
