import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppService, type FileStat } from "../mygo";
import { timings } from "../lib/performance";
import type { SaveQueue } from "../lib/saveQueue";
import type { PaneSide } from "../lib/splitView";

export const MAX_TEXT_BYTES = 3 * 1024 * 1024;

interface Request {
  rootDir: string;
  filePath: string;
}

interface Result {
  request: Request;
  stat?: FileStat;
  url?: string;
  content?: string;
  error?: Error;
}

// A → B → A must not make the first A editable again while the second A
// is still loading. Each visit has its own identity, even for identical paths.
export function usePaneFile(
  side: PaneSide,
  rootDir: string,
  filePath: string,
  saves: SaveQueue,
  onFileMissing: (side: PaneSide, root: string, path: string) => void,
) {
  const request = useMemo(() => ({ rootDir, filePath }), [rootDir, filePath]);
  const [result, setResult] = useState<Result>();
  const mounted = useRef<Request | null>(null);
  const active = useRef<AbortController | null>(null);
  const switchStart = useRef<number | undefined>(undefined);

  const reload = useCallback(async () => {
    if (mounted.current !== request || saves.dirty) return;
    active.current?.abort();
    if (!rootDir || !filePath) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const started = timings?.takeSwitch(side, rootDir, filePath);
    try {
      const statStart = timings && performance.now();
      const stat = await AppService.statFile.with({ signal })(rootDir, filePath);
      if (signal.aborted) return;
      timings?.end("file.stat", statStart);
      const needsUrl = ["pdf", "image", "media", "html"].includes(stat.kind);
      const url = needsUrl ? await AppService.getFileURL.with({ signal })(rootDir, filePath).catch(() => "") : "";
      if (signal.aborted) return;
      let content = "";
      if ((!stat.isBinary || stat.ext === ".svg") && stat.size <= MAX_TEXT_BYTES) {
        const readStart = timings && performance.now();
        content = await AppService.readFile.with({ signal })(rootDir, filePath);
        if (signal.aborted) return;
        timings?.end("file.read", readStart);
      }
      if (saves.dirty) return;
      switchStart.current = started;
      setResult({ request, stat, url, content });
    } catch (err) {
      if (signal.aborted || saves.dirty) return;
      setResult({ request, error: err instanceof Error ? err : new Error(String(err)) });
      onFileMissing(side, rootDir, filePath);
    }
  }, [filePath, onFileMissing, request, rootDir, saves, side]);

  useLayoutEffect(() => {
    mounted.current = request;
    void reload();
    return () => {
      mounted.current = null;
      active.current?.abort();
      switchStart.current = undefined;
    };
  }, [reload, request]);

  const setContent = useCallback((content: string) => {
    if (mounted.current !== request) return false;
    active.current?.abort();
    setResult(prev => prev?.request === request && prev.stat ? { ...prev, content } : prev);
    return true;
  }, [request]);

  const current = result?.request === request ? result : undefined;
  return {
    reload, switchStart, setContent,
    fileStat: current?.stat ?? null,
    fileUrl: current?.url ?? "",
    content: current?.content ?? "",
    error: current?.error,
  };
}
