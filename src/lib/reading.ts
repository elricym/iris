export interface BookmarkFolder {
  name: string; // Unique within a worktree, so it doubles as the ID.
  paths: string[];
  collapsed?: boolean;
}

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
  // Folders only group entries of the bookmark list; that list stays the source of truth.
  function folders(root: string): BookmarkFolder[] {
    try {
      const saved: unknown = JSON.parse(read(`iris.bookmarkFolders.v1:${root}`) ?? "[]");
      if (!Array.isArray(saved)) return [];
      const unfiled = new Set(bookmarks(root));
      const names = new Set<string>();
      const result: BookmarkFolder[] = [];
      for (const item of saved) {
        if (typeof item?.name !== "string" || !item.name || names.has(item.name)) continue;
        names.add(item.name);
        const paths = Array.isArray(item.paths) ? item.paths.filter((p: string) => unfiled.delete(p)) : [];
        result.push({ name: item.name, paths, ...(item.collapsed === true && { collapsed: true }) });
      }
      return result;
    } catch { return []; }
  }
  function saveFolders(root: string, next: BookmarkFolder[]) {
    write(`iris.bookmarkFolders.v1:${root}`, next.length ? JSON.stringify(next) : null);
  }
  return {
    bookmarks,
    folders,
    /** Whether dropping the file there would add a bookmark or change its folder. */
    canFile(root: string, path: string, folder: string | null) {
      if (!bookmarks(root).includes(path)) return true;
      return (folders(root).find(f => f.paths.includes(path))?.name ?? null) !== folder;
    },
    toggle(root: string, path: string) {
      const paths = bookmarks(root);
      const removing = paths.includes(path);
      const next = removing ? paths.filter(p => p !== path) : [path, ...paths];
      write(`iris.bookmarks.v1:${root}`, next.length ? JSON.stringify(next) : null);
      // Drop the filing too, so bookmarking the file again starts unfiled.
      if (removing) saveFolders(root, folders(root));
    },
    /** Returns false when the name is empty or already taken. */
    createFolder(root: string, name: string) {
      const list = folders(root);
      const trimmed = name.trim();
      if (!trimmed || list.some(f => f.name === trimmed)) return false;
      saveFolders(root, [...list, { name: trimmed, paths: [] }]);
      return true;
    },
    /** Returns false when the new name is empty or already taken. */
    renameFolder(root: string, name: string, nextName: string) {
      const list = folders(root);
      const trimmed = nextName.trim();
      if (!trimmed || list.some(f => f.name === trimmed && f.name !== name)) return false;
      saveFolders(root, list.map(f => f.name === name ? { ...f, name: trimmed } : f));
      return true;
    },
    /** Bookmarks inside the folder are kept and become unfiled. */
    deleteFolder(root: string, name: string) {
      saveFolders(root, folders(root).filter(f => f.name !== name));
    },
    collapseFolder(root: string, name: string, collapsed: boolean) {
      saveFolders(root, folders(root).map(f => f.name === name ? { ...f, collapsed } : f));
    },
    /** Files a bookmark in exactly one folder, or in none when folder is null. */
    moveToFolder(root: string, path: string, folder: string | null) {
      saveFolders(root, folders(root).map(f => {
        const paths = f.paths.filter(p => p !== path);
        return f.name === folder ? { name: f.name, paths: [path, ...paths] } : { ...f, paths };
      }));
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
