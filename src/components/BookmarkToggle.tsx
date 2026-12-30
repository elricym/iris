import { Bookmark, BookmarkMinus } from "lucide-react";
import { tr } from "../i18n";

/**
 * The top bar's bookmark button for a Notion page or a Google Drive file, right
 * after the mode badge. Local files have theirs in the ⋯ menu (MoreMenu).
 * onToggle gets the button to anchor the folder menu (anchorBelow).
 */
export function BookmarkToggle({ active, onToggle }: { active: boolean; onToggle: (trigger: HTMLElement) => void }) {
  return (
    <button
      type="button"
      className={`icon-btn no-drag bookmark-toggle ${active ? "is-active" : ""}`}
      aria-label={tr("书签")}
      aria-pressed={active}
      data-tip={active ? tr("取消书签") : tr("添加书签")}
      aria-haspopup="menu"
      onClick={(e) => onToggle(e.currentTarget)}
    >
      <Bookmark size={16} fill={active ? "currentColor" : "none"} aria-hidden="true" />
      {active && <BookmarkMinus size={16} aria-hidden="true" />}
    </button>
  );
}
