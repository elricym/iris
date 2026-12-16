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
        title = side === "left" ? "当前在左栏" : "当前在右栏";
        detail = "拖到另一侧交换左右栏位置";
        badge = "原位置";
      } else {
        title = "交换左右栏";
        detail = `把「${drag.name}」移到${side === "left" ? "左栏" : "右栏"}`;
        badge = isHovered ? "松手交换" : "拖到这里";
      }
    } else if (split) {
      title = side === "left" ? "在左栏打开" : "在右栏打开";
      detail = currentFile ? `替换「${shortName(currentFile)}」` : `在${side === "left" ? "左栏" : "右栏"}查看`;
      badge = isHovered ? `松手打开到${side === "left" ? "左栏" : "右栏"}` : "拖到这里";
    } else if (side === "left") {
      title = "放到左栏";
      detail = leftFile ? `「${drag.name}」在左，当前文件移到右栏` : "打开文件";
      badge = isHovered ? "松手并排查看" : "拖到这里";
    } else {
      title = "放到右栏";
      detail = leftFile ? "与当前文件并排查看" : "打开文件";
      badge = isHovered ? "松手并排查看" : "拖到这里";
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
              {isSwap ? "交换" : hoverSide === "left" ? "左栏" : "右栏"}
            </span>
          ) : null}
        </div>,
        document.body
      )}
    </>
  );
}
