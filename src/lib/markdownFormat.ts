import { tr } from "../i18n";
import { EditorSelection, type EditorState, type TransactionSpec } from "@codemirror/state";

export const blocks = () => [
  tr("正文"),
  tr("一级标题"),
  tr("二级标题"),
  tr("三级标题"),
  tr("四级标题"),
  tr("引用"),
  tr("无序列表"),
  tr("有序列表"),
  tr("任务列表"),
];
const prefixes = ["", "# ", "## ", "### ", "#### ", "> ", "- ", "1. ", "- [ ] "];
const marker = /^( {0,3})(#{1,6}\s+|>\s*|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)?/;

export function blockIndex(state: EditorState) {
  const start = state.doc.lineAt(state.selection.main.from);
  const tag = start.text.match(marker)?.[2]?.trim() ?? "";
  if (tag.startsWith("#")) return tag.length <= 4 ? tag.length : -1;
  if (tag === ">") return 5;
  if (tag.includes("[")) return 8;
  if (/^\d/.test(tag)) return 7;
  return tag ? 6 : 0;
}

export function formatBlock(state: EditorState, index: number): TransactionSpec {
  const { from, to } = state.selection.main;
  const first = state.doc.lineAt(from).number;
  const last = state.doc.lineAt(Math.max(from, to - 1)).number;
  const edits = [];
  for (let i = first; i <= last; i++) {
    const line = state.doc.line(i);
    if (!line.text.trim()) continue;
    const match = line.text.match(marker)!;
    const pos = line.from + match[1]!.length;
    edits.push({
      from: pos,
      to: line.from + match[0].length,
      insert: index === 7 ? edits.length + 1 + ". " : prefixes[index]!,
    });
  }
  const changes = state.changes(edits);
  return { changes, selection: EditorSelection.single(changes.mapPos(from, 1), changes.mapPos(to, 1)) };
}

export const markers = { bold: "**", italic: "*", strike: "~~", code: "`" };
export type Inline = keyof typeof markers | "link";

function bounds(state: EditorState) {
  const range = state.selection.main;
  const text = state.sliceDoc(range.from, range.to);
  return {
    from: range.from + text.length - text.trimStart().length,
    to: range.to - text.length + text.trimEnd().length,
  };
}

export function activeFormat(state: EditorState, kind: keyof typeof markers) {
  const { from, to } = bounds(state);
  const n = markers[kind].length;
  const before = state.sliceDoc(Math.max(0, from - 3), from);
  const after = state.sliceDoc(to, to + 3);
  if (kind === "italic") {
    const count = Math.min(before.match(/[*]*$/)![0].length, after.match(/^[*]*/)![0].length);
    return count === 1 || count === 3;
  }
  return before.endsWith(markers[kind]) && after.startsWith(markers[kind]) && from >= n;
}

export function formatInline(state: EditorState, kind: Inline, href = ""): TransactionSpec | null {
  const { from, to } = bounds(state);
  if (from >= to || state.doc.lineAt(from).number !== state.doc.lineAt(to).number) return null;
  const left = kind === "link" ? "[" : markers[kind];
  const right = kind === "link" ? "](<" + href.replace(/>/g, "%3E") + ">)" : left;
  const remove = kind !== "link" && activeFormat(state, kind);
  const delta = remove ? -left.length : left.length;
  return {
    changes: remove
      ? [
          { from: from - left.length, to: from },
          { from: to, to: to + right.length },
        ]
      : [
          { from, insert: left },
          { from: to, insert: right },
        ],
    selection: EditorSelection.single(from + delta, to + delta),
  };
}
