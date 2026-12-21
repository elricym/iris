import { tr } from "../i18n";
import React from "react";
import { Eye, Inbox } from "lucide-react";
import type { DropZone } from "../lib/inbox";

interface FileDropOverlayProps {
  /** The half the pointer is over, or null before it has moved over either. */
  hoverZone: DropZone | null;
  /** How many items are being dragged, when the platform tells (0 = unknown). */
  itemCount: number;
  isGitRepo: boolean;
  onDragOverZone: (zone: DropZone, e: React.DragEvent) => void;
  onDropZone: (zone: DropZone, e: React.DragEvent) => void;
}

const ZONES: { id: DropZone; icon: typeof Eye; title: string; detail: string }[] = [
  {
    id: "view",
    icon: Eye,
    get title() { return tr("查看"); },
    get detail() { return tr("项目内文件将直接打开，外部文件仅提供只读预览。"); },
  },
  {
    id: "import",
    icon: Inbox,
    get title() { return tr("使用 Agent 导入"); },
    get detail() { return tr("Agent 将按项目结构整理资料，并将结果保存至新草稿以供审核。"); },
  },
];

/**
 * Full-window target shown while files are dragged over Iris: the left half views them, the right
 * half hands them to the inbox agent. Only file drags show it, so dragging text into the editor
 * keeps working.
 */
export function FileDropOverlay({ hoverZone, itemCount, isGitRepo, onDragOverZone, onDropZone }: FileDropOverlayProps) {
  const releaseLabel: Record<DropZone, string> = {
    view: itemCount > 1 ? tr("释放以查看首个文件") : tr("释放以查看文件"),
    import: itemCount > 1 ? tr("释放以导入 {0} 个文件", itemCount) : tr("释放以导入资料"),
  };
  return (
    <div className="file-drop-overlay" role="presentation">
      {ZONES.map(({ id, icon: Icon, title, detail }) => (
        <div
          key={id}
          className={`file-drop-zone is-${id} ${hoverZone === id ? "is-hover" : ""}`}
          data-drop-zone={id}
          onDragEnter={(e) => onDragOverZone(id, e)}
          onDragOver={(e) => onDragOverZone(id, e)}
          onDrop={(e) => onDropZone(id, e)}
        >
          <div className="file-drop-card">
            <Icon size={30} strokeWidth={1.6} aria-hidden="true" />
            <strong>{title}</strong>
            <span>{detail}</span>
            {id === "import" && !isGitRepo ? <em>{tr("导入至草稿前需初始化 Git")}</em> : null}
            {/* L8: say it before the drop, not only while hovering this half */}
            {id === "view" && itemCount > 1 ? (
              <em className="is-note">{tr("仅打开 {0} 个文件中的首个文件。如需全部导入，请拖至右侧。", itemCount)}</em>
            ) : null}
            <small>{hoverZone === id ? releaseLabel[id] : tr("拖放至此")}</small>
          </div>
        </div>
      ))}
    </div>
  );
}
