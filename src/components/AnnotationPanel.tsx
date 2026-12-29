import { useState } from "react";
import { Sparkles, Trash2 } from "lucide-react";
import type { NoteProps } from "./SelectionToolbar";
import { SegmentedControl } from "./SegmentedControl";

type NoteFilter = "all" | "highlights" | "comments";

export function AnnotationPanel({ notes, onAI }: NoteProps) {
  const [filter, setFilter] = useState<NoteFilter>("all");
  const comments = notes.notes.filter((n) => n.comment);
  const highlights = notes.notes.filter((n) => !n.comment);
  const linked = comments.filter((n) => n.from >= 0);
  const items = filter === "all" ? notes.notes : filter === "highlights" ? highlights : comments;
  return (
    <section className="annotation-panel scroller">
      <div className="note-filters">
        <SegmentedControl<NoteFilter>
          ariaLabel="筛选批注类型"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: `全部 ${notes.notes.length}` },
            { value: "highlights", label: `高亮 ${highlights.length}` },
            { value: "comments", label: `批注 ${comments.length}` },
          ]}
        />
      </div>
      <p>仅保存在本机，当前版本可见</p>
      {notes.pending && (
        <p>
          请选择新的原文，点击浮窗中的「关联原文」。
          <button onClick={() => notes.setPending(undefined)}>取消</button>
        </p>
      )}
      {!items.length && <p>选中正文即可高亮或添加批注。</p>}
      {items.map((n) => (
        <div className="note-row" key={n.id}>
          <button
            className="note-jump"
            onClick={() => (n.from < 0 ? notes.setPending(n) : notes.visit(n.id))}
          >
            <span className={"note-quote note-" + n.color}>{n.quote}</span>
            {n.comment && <span>{n.comment}</span>}
            <small>
              {n.from < 0 ? "失去关联 · 重新关联" : new Date(n.createdAt).toLocaleDateString()}
            </small>
          </button>
          <button
            className="icon-btn"
            title="删除标注"
            aria-label="删除标注"
            onClick={() => notes.remove(n.id)}
          >
            <Trash2 size={13} />
          </button>
        </div>
      ))}
      {linked.length > 0 && (
        <button
          className="btn"
          onClick={() =>
            onAI(
              "请按以下批注修改对应原文：\n" +
                linked.map((n, i) => `${i + 1}. 原文：${n.quote}\n批注：${n.comment}`).join("\n"),
            )
          }
        >
          <Sparkles size={14} />
          根据 {linked.length} 条批注起草 AI 指令
        </button>
      )}
    </section>
  );
}
