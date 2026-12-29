import { tr } from "../i18n";
import type { Annotation } from "../mygo";
import type { ChangeDesc } from "@codemirror/state";
import { anchor, locate, type Span } from "./annotationAnchor";
export { anchor, locate, type Span } from "./annotationAnchor";

export const colors = {
  get yellow() { return tr("黄"); },
  get green() { return tr("绿"); },
  get blue() { return tr("蓝"); },
  get purple() { return tr("紫"); },
  get red() { return tr("红"); },
};

export function remap(doc: string, note: Annotation, changes: ChangeDesc): Annotation {
  if (note.from < 0) return locate(doc, note);
  const from = changes.mapPos(note.from, 1),
    to = changes.mapPos(note.to, -1);
  if (from >= to) return { ...note, from: -1, to: -1 };
  return { ...note, ...anchor(doc, { from, to }) };
}

// Render adjacent, non-nested spans so overlapping ranges use one background
// while every original annotation stays independently editable.
export function annotationSegments(notes: Annotation[]) {
  const events = new Map<number, Annotation[]>();
  for (const note of notes) {
    if (note.from < 0 || note.to <= note.from) continue;
    for (const pos of [note.from, note.to]) {
      const entries = events.get(pos) ?? [];
      entries.push(note);
      events.set(pos, entries);
    }
  }
  const active = new Set<Annotation>();
  const segments = [];
  let from = 0;
  for (const to of [...events.keys()].sort((a, b) => a - b)) {
    if (active.size) {
      const items = [...active].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      segments.push({
        from,
        to,
        ids: items.map((n) => n.id).join(" "),
        color: items[0]!.color,
        comments: items.filter((n) => n.comment),
      });
    }
    for (const note of events.get(to)!) {
      if (note.from === to) active.add(note);
      else active.delete(note);
    }
    from = to;
  }
  return segments;
}

export type AnnotationSegment = ReturnType<typeof annotationSegments>[number];

export function noteClass(segment: AnnotationSegment) {
  return "iris-note note-" + segment.color + (segment.comments.length ? " has-comment" : "");
}

export function exactNote(notes: Annotation[], span: Span) {
  return notes.find((n) => n.from === span.from && n.to === span.to);
}
