import { tr } from "../i18n";
import React from "react";
import { createPortal } from "react-dom";
import { ArrowLeftRight, FileText, PanelLeft, PanelRight } from "lucide-react";
import type { PaneSide } from "../lib/splitView";

export type InternalDragPayload =
  | { kind: "tree-file"; path: string; name: string }
  | { kind: "pane-header"; fromSide: PaneSide; path: string; name: string };

interface SplitDropOverlayProps {
  drag: InternalDragPayload;
  hoverSide: PaneSide | null;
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
        title = side === "left" ? tr("当前在左栏") : tr("当前在右栏");
        detail = tr("拖到另一侧交换左右栏位置");
        badge = tr("原位置");
      } else {
        title = tr("交换左右栏");
        detail = tr("把「{0}」移到{1}", drag.name, side === "left" ? tr("左栏") : tr("右栏"));
        badge = isHovered ? tr("松手交换") : tr("拖到这里");
      }
    } else if (split) {
      title = side === "left" ? tr("在左栏打开") : tr("在右栏打开");
      detail = currentFile ? tr("替换「{0}」", shortName(currentFile)) : tr("在{0}查看", side === "left" ? tr("左栏") : tr("右栏"));
      badge = isHovered ? tr("松手打开到{0}", side === "left" ? tr("左栏") : tr("右栏")) : tr("拖到这里");
    } else if (side === "left") {
      title = tr("放到左栏");
      detail = leftFile ? tr("「{0}」在左，当前文件移到右栏", drag.name) : tr("打开文件");
      badge = isHovered ? tr("松手并排查看") : tr("拖到这里");
    } else {
      title = tr("放到右栏");
      detail = leftFile ? tr("与当前文件并排查看") : tr("打开文件");
      badge = isHovered ? tr("松手并排查看") : tr("拖到这里");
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
      <div
        className="split-drop-overlay"
        style={{ gridTemplateColumns }}
        role="presentation"
        aria-hidden="true"
      >
        {renderZone("left")}
        {renderZone("right")}
      </div>

      {createPortal(
        <div
          className="drag-file-ghost"
          style={{ transform: `translate3d(${Math.round(pointer.x + 14)}px, ${Math.round(pointer.y + 12)}px, 0)` }}
          aria-hidden="true"
        >
          <FileText size={13} />
          <span className="drag-file-ghost-name">{drag.name}</span>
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
