import { tr, getLocale } from "../i18n";
import { useState } from "react";
import { Sparkles, Trash2 } from "lucide-react";
import type { NoteProps } from "./SelectionToolbar";

export function AnnotationPanel({ notes, onAI }: NoteProps) {
  const [filter, setFilter] = useState(0);
  const comments = notes.notes.filter((n) => n.comment);
  const linked = comments.filter((n) => n.from >= 0);
  const groups = [notes.notes, notes.notes.filter((n) => !n.comment), comments];
  return (
    <section className="annotation-panel scroller">
      <div className="note-filters">
        {[tr("全部"), tr("高亮"), tr("批注")].map((label, i) => (
          <button key={label} aria-pressed={filter === i} onClick={() => setFilter(i)}>
            {label} {groups[i]!.length}
          </button>
        ))}
      </div>
      <p>{tr("高亮和批注仅保存在本机，仅对当前版本可见。")}</p>
      {notes.pending && (
        <p>
          {tr("请选择目标文本，然后在工具栏中选择「关联原文」。")}
          <button onClick={() => notes.setPending(undefined)}>{tr("取消")}</button>
        </p>
      )}
      {!groups[filter]!.length && <p>{tr("选中文本后可添加高亮或批注。")}</p>}
      {groups[filter]!.map((n) => (
        <div className="note-row" key={n.id}>
          <button
            className="note-jump"
            onClick={() => (n.from < 0 ? notes.setPending(n) : notes.visit(n.id))}
          >
            <span className={"note-quote note-" + n.color}>{n.quote}</span>
            {n.comment && <span>{n.comment}</span>}
            <small>
              {n.from < 0 ? tr("原文已失效 · 重新关联") : new Date(n.createdAt).toLocaleDateString(getLocale())}
            </small>
          </button>
          <button
            className="icon-btn"
            data-tip={tr("删除标注")}
            aria-label={tr("删除标注")}
            onClick={() => notes.remove(n.id)}
          >
            <Trash2 size={13} />
          </button>
        </div>
      ))}
      {onAI && linked.length > 0 && (
        <button
          className="btn"
          onClick={() =>
            onAI(
              tr("请根据以下批注修订对应的原文：\n") +
                linked.map((n, i) => tr("{0}. 原文：{1}\n批注：{2}", i + 1, n.quote, n.comment)).join("\n"),
            )
          }
        >
          <Sparkles size={14} />
          {tr("根据 {0} 条批注生成编辑指令", linked.length)}
        </button>
      )}
    </section>
  );
}
