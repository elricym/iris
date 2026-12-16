import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";

interface ListRow {
  label: string;
  depth: number;
  inset: number;
  width: number;
  content: number;
  checkbox?: number;
}

// Count siblings, not source numerals. Markdown permits repeating "1." for
// every item, and each nested list has its own start and numbering sequence.
export function listRows(state: EditorState, from: number, to: number) {
  const { doc } = state;
  const rows = new Map<number, ListRow>();
  const ordered = new Map<number, { numbers: Map<number, number>; width: number }>();
  syntaxTree(state).iterate({
    from,
    to,
    enter(ref) {
      if (ref.name !== "ListItem") return;
      const item = ref.node;
      const list = item.parent;
      const marker = item.firstChild;
      if (!list || marker?.name !== "ListMark") return;
      const line = doc.lineAt(marker.from);
      // Leave quote prefixes and other compound blocks to their own renderers.
      if (line.text.slice(0, marker.from - line.from).trim()) return;
      let depth = 0;
      let inset = 0;
      for (let parent = list.parent; parent; parent = parent.parent) {
        if (parent.name !== "ListItem") continue;
        depth++;
        inset += rows.get(doc.lineAt(parent.from).from)?.width ?? 1.6;
      }
      let label = ["•", "◦", "▪"][depth % 3]!;
      let width = 1.6;
      if (list.name === "OrderedList") {
        let sequence = ordered.get(list.from);
        if (!sequence) {
          const children = list.getChildren("ListItem");
          const first = children[0]!.firstChild!;
          const start = parseInt(doc.sliceString(first.from, first.to), 10);
          const numbers = new Map(children.map((child, i) => [child.from, start + i]));
          const digits = String(start + children.length - 1).length;
          sequence = { numbers, width: Math.max(1.6, digits * 0.65 + 0.95) };
          ordered.set(list.from, sequence);
        }
        label = sequence.numbers.get(item.from) + ".";
        width = sequence.width;
      }
      const checkbox = item.getChild("Task")?.getChild("TaskMarker");
      const end = checkbox?.to ?? marker.to;
      const spaces = /^[ \t]*/.exec(line.text.slice(end - line.from))![0];
      const content = end + spaces.length;
      rows.set(line.from, { label, depth, inset, width, content, checkbox: checkbox?.from });

      // Explicit continuation lines should align with soft-wrapped lines too.
      const paragraph = marker.nextSibling;
      if (paragraph && (paragraph.name === "Paragraph" || paragraph.name === "Task")) {
        const last = doc.lineAt(Math.min(paragraph.to, to)).number;
        for (let i = Math.max(line.number + 1, doc.lineAt(from).number); i <= last; i++) {
          const next = doc.line(i);
          const indent = /^[ \t]*/.exec(next.text)![0].length;
          rows.set(next.from, { label: "", depth, inset, width, content: next.from + indent });
        }
      }
    },
  });
  return rows;
}
