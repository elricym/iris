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
    get detail() { return tr("项目里的文件直接打开，其他文件只读预览，不会改动任何东西"); },
  },
  {
    id: "import",
    icon: Inbox,
    get title() { return tr("交给 Agent 整理导入"); },
    get detail() { return tr("Agent 读懂内容，按项目结构放到合适的位置，结果在一份新草稿里等你审核"); },
  },
];

/**
 * Full-window target shown while files are dragged over Iris: the left half views them, the right
 * half hands them to the inbox agent. Only file drags show it, so dragging text into the editor
 * keeps working.
 */
export function FileDropOverlay({ hoverZone, itemCount, isGitRepo, onDragOverZone, onDropZone }: FileDropOverlayProps) {
  const releaseLabel: Record<DropZone, string> = {
    view: itemCount > 1 ? tr("松手查看第一个文件") : tr("松手查看"),
    import: itemCount > 1 ? tr("松手，整理导入 {0} 个文件", itemCount) : tr("松手，整理导入"),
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
            {id === "import" && !isGitRepo ? <em>{tr("需要先初始化 Git 才能放进草稿")}</em> : null}
            {/* L8: say it before the drop, not only while hovering this half */}
            {id === "view" && itemCount > 1 ? (
              <em className="is-note">{tr("一次只能查看 1 个文件：这")} {itemCount} {tr("个里只会打开第一个，想一起处理请放到右边")}</em>
            ) : null}
            <small>{hoverZone === id ? releaseLabel[id] : tr("拖到这里")}</small>
          </div>
        </div>
      ))}
    </div>
  );
}
