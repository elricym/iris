import { syntaxTree } from "@codemirror/language";
import type { EditorState, Range } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";

// Keep the original editable text. Outer marks ensure inline formatting and
// highlights split inside a cell, never splitting the grid column itself.
export function tableRows(state: EditorState, from: number, to: number) {
  const ranges: Range<Decoration>[] = [];
  const hidden = Decoration.mark({ class: "cm-table-syntax" });
  const { doc } = state;
  syntaxTree(state).iterate({
    from,
    to,
    enter(node) {
      if (node.name !== "Table") return;
      const table = node.node;
      if (table.parent?.name !== "Document") return false;
      const divider = table.getChild("TableDelimiter");
      if (!divider) return false;
      const columns = doc
        .sliceString(divider.from, divider.to)
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((s) => {
          const rule = s.trim();
          return !rule.endsWith(":") ? "left" : rule.startsWith(":") ? "center" : "right";
        });
      for (let row = table.firstChild; row; row = row.nextSibling) {
        if (row.to < from) continue;
        if (row.from > to) break;
        const line = doc.lineAt(row.from);
        if (row.name === "TableDelimiter") {
          ranges.push(Decoration.line({ class: "cm-table-divider" }).range(line.from));
          ranges.push(hidden.range(line.from, line.to));
          continue;
        }
        const header = row.name === "TableHeader";
        ranges.push(
          Decoration.line({
            class: header ? "cm-table-row cm-table-header" : "cm-table-row",
            attributes: { style: "display:grid;--columns:" + columns.length },
          }).range(line.from),
        );
        let pos = line.from;
        let col = 0;
        for (let part = row.firstChild; part; part = part.nextSibling) {
          if (part.name === "TableDelimiter") {
            if (part.from !== row.from) col++;
            continue;
          }
          if (part.name !== "TableCell" || part.from === part.to) continue;
          if (part.from > pos) ranges.push(hidden.range(pos, part.from));
          ranges.push(
            Decoration.mark({
              class: "cm-table-cell",
              attributes: { style: `grid-column:${col + 1};text-align:${columns[col] ?? "left"}` },
            }).range(part.from, part.to),
          );
          pos = part.to;
        }
        if (pos < line.to) ranges.push(hidden.range(pos, line.to));
      }
      return false;
    },
  });
  return Decoration.set(ranges, true);
}

export const tablePreview = EditorView.outerDecorations.of((view) =>
  tableRows(view.state, view.viewport.from, view.viewport.to),
);
