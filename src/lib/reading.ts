// Personal state stays outside the repo. A worktree is its own reading context.
export function readingStore(storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  const fallback = new Map<string, string | null>();
  function read(key: string) {
    if (fallback.has(key)) return fallback.get(key);
    try { return storage().getItem(key); } catch { return null; }
  }
  function write(key: string, value: string | null) {
    try {
      if (value === null) storage().removeItem(key);
      else storage().setItem(key, value);
      fallback.delete(key);
    } catch {
      fallback.set(key, value);
    }
  }
  function bookmarks(root: string): string[] {
    try {
      const paths: unknown = JSON.parse(read(`iris.bookmarks.v1:${root}`) ?? "[]");
      if (!Array.isArray(paths)) return [];
      return [...new Set(paths.filter(p => typeof p === "string" && p.length > 0))];
    } catch { return []; }
  }
  return {
    bookmarks,
    toggle(root: string, path: string) {
      const paths = bookmarks(root);
      const next = paths.includes(path) ? paths.filter(p => p !== path) : [path, ...paths];
      write(`iris.bookmarks.v1:${root}`, next.length ? JSON.stringify(next) : null);
    },
    position(key: string) {
      const ratio = Number(read(`iris.position.v1:${key}`));
      return ratio > 0 && ratio <= 1 ? ratio : 0;
    },
    remember(key: string, ratio: number) {
      if (!Number.isFinite(ratio)) return;
      write(`iris.position.v1:${key}`, ratio > 0 ? String(Math.min(1, ratio)) : null);
    },
  };
}

export const reading = readingStore(() => window.localStorage);

// Flush the last event on pane teardown, even during a rapid A → B → A switch.
export function trackPosition(save: (ratio: number) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest: number | undefined;
  function flush() {
    clearTimeout(timer);
    if (latest !== undefined) save(latest);
    latest = undefined;
  }
  return {
    flush,
    update(ratio: number) {
      latest = ratio;
      clearTimeout(timer);
      timer = setTimeout(flush, 200);
    },
  };
}
