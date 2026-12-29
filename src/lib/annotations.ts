import { tr } from "../i18n";
import type { Annotation } from "../mygo";
import type { ChangeDesc } from "@codemirror/state";

export const colors = {
  get yellow() { return tr("黄"); },
  get green() { return tr("绿"); },
  get blue() { return tr("蓝"); },
  get purple() { return tr("紫"); },
  get red() { return tr("红"); },
};
export type Span = { from: number; to: number };

export function anchor(doc: string, { from, to }: Span) {
  return {
    from,
    to,
    quote: doc.slice(from, to),
    prefix: doc.slice(Math.max(0, from - 32), from),
    suffix: doc.slice(to, to + 32),
  };
}

// Never choose between equally plausible occurrences after an external rewrite.
export function locate(doc: string, note: Annotation): Annotation {
  const { quote, prefix, suffix } = note;
  if (!quote) return { ...note, from: -1, to: -1 };
  if (
    note.from >= 0 &&
    doc.slice(note.from, note.to) === quote &&
    doc.slice(Math.max(0, note.from - prefix.length), note.from) === prefix &&
    doc.slice(note.to, note.to + suffix.length) === suffix
  )
    return note;
  let best = -1,
    match = -1;
  for (let pos = doc.indexOf(quote); pos >= 0; pos = doc.indexOf(quote, pos + 1)) {
    let left = 0,
      right = 0;
    while (left < prefix.length && prefix[prefix.length - left - 1] === doc[pos - left - 1]) left++;
    while (right < suffix.length && suffix[right] === doc[pos + quote.length + right]) right++;
    const score = left + right;
    if (score > best) {
      best = score;
      match = pos;
    } else if (score === best) match = -1;
  }
  // After a known deletion, only a restored context (e.g. undo) can revive the note.
  if (note.from < 0 && best !== prefix.length + suffix.length) match = -1;
  return match < 0
    ? { ...note, from: -1, to: -1 }
    : { ...note, ...anchor(doc, { from: match, to: match + quote.length }) };
}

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
