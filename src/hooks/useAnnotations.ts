import { tr } from "../i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ChangeDesc } from "@codemirror/state";
import { AppService, type Annotation } from "../mygo";
import { anchor, locate, remap, type Span } from "../lib/annotations";

let writes = Promise.resolve();

export function useAnnotations(
  root: string,
  path: string,
  content: string,
  error: (text: string) => void,
) {
  const doc = useMemo(() => (path ? content.replace(/\r\n?/g, "\n") : ""), [path, content]);
  const key = JSON.stringify([root, path]);
  const [snapshot, setSnapshot] = useState<{ key: string; notes: Annotation[] }>();
  const [jump, setJump] = useState<{ key: string; id: string }>();
  const [pending, setPending] = useState<Annotation>();
  const report = useRef(error);
  report.current = error;

  useEffect(() => {
    setPending(undefined);
    setJump(undefined);
    setSnapshot(undefined);
    if (!path) return;
    let cancelled = false;
    writes
      .then(() => AppService.readAnnotations(root, path))
      .then((notes) => {
        if (!cancelled) setSnapshot({ key, notes: notes ?? [] });
      })
      .catch(() => {
        if (!cancelled) report.current(tr("无法读取本地批注"));
      });
    return () => {
      cancelled = true;
    };
  }, [key, path, root]);

  const ready = snapshot?.key === key;
  const notes = useMemo(
    () =>
      ready
        ? snapshot.notes
            .map((n) => locate(doc, n))
            .sort((a, b) => (a.from < 0 ? Infinity : a.from) - (b.from < 0 ? Infinity : b.from))
        : [],
    [snapshot, ready, doc],
  );

  function commit(next: Annotation[]) {
    if (!ready) return;
    setSnapshot({ key, notes: next });
    writes = writes
      .then(() => AppService.saveAnnotations(root, path, next))
      .catch(() => report.current(tr("无法保存本地批注，请检查磁盘写入权限")));
  }

  return {
    doc,
    ready,
    notes,
    pending,
    setPending,
    error,
    jump: jump?.key === key ? jump : undefined,
    visit: (id: string) => setJump({ key, id }),
    update(span: Span, color: string, comment: string, original?: Annotation) {
      const item = {
        id: original?.id ?? crypto.getRandomValues(new Uint32Array(4)).join("-"),
        createdAt: original?.createdAt ?? new Date().toISOString(),
        color,
        comment,
        ...anchor(doc, span),
      };
      commit([...notes.filter((n) => n.id !== item.id), item]);
      setPending(undefined);
    },
    remove(id: string) {
      if (pending?.id === id) setPending(undefined);
      commit(notes.filter((n) => n.id !== id));
    },
    mapChanges(next: string, changes: ChangeDesc) {
      if (!notes.length) return;
      const mapped = notes.map((n) => remap(next, n, changes));
      if (
        mapped.some((n, i) => {
          const old = notes[i]!;
          return (
            n.from !== old.from ||
            n.to !== old.to ||
            n.quote !== old.quote ||
            n.prefix !== old.prefix ||
            n.suffix !== old.suffix
          );
        })
      )
        commit(mapped);
    },
  };
}

export type Notes = ReturnType<typeof useAnnotations>;
