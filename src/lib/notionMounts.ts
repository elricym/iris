import type { NotionMount, RemoteItem } from "../mygo";

/** The picker's type filter. Database entries count as pages. */
export type MountKindFilter = "all" | "page" | "database";

export function filterCandidates(items: RemoteItem[], kind: MountKindFilter, query = ""): RemoteItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((it) => {
    if (kind === "page" && it.kind === "database") return false;
    if (kind === "database" && it.kind !== "database") return false;
    return !q || (it.title || "").toLowerCase().includes(q);
  });
}

/** A database entry: a page that lives in a database (not a standalone page). */
export function isDatabaseEntry(item: Pick<RemoteItem, "kind" | "parentId">): boolean {
  return item.kind !== "database" && Boolean(item.parentId);
}

export function mountFromItem(item: RemoteItem, parentTitle?: string): NotionMount {
  return {
    id: item.id,
    kind: item.kind === "database" ? "database" : "page",
    title: item.title || undefined,
    url: item.url || undefined,
    parentTitle: parentTitle || undefined,
  };
}

export function isMounted(mounts: readonly NotionMount[], id: string): boolean {
  return mounts.some((m) => m.id === id);
}

/** Adds the mount, or removes it when already mounted. Never mutates. */
export function toggleMount(mounts: readonly NotionMount[], mount: NotionMount): NotionMount[] {
  return isMounted(mounts, mount.id) ? mounts.filter((m) => m.id !== mount.id) : [...mounts, mount];
}

export function removeMount(mounts: readonly NotionMount[], id: string): NotionMount[] {
  return mounts.filter((m) => m.id !== id);
}

/** Entries of a database chosen on their own (the whole database not mounted). */
export function countMountedEntries(mounts: readonly NotionMount[], entries: readonly RemoteItem[]): number {
  const ids = new Set(entries.map((e) => e.id));
  return mounts.filter((m) => ids.has(m.id)).length;
}

/** Same mounts, in any order. */
export function sameMounts(a: readonly NotionMount[], b: readonly NotionMount[]): boolean {
  if (a.length !== b.length) return false;
  const ids = new Set(a.map((m) => m.id));
  return b.every((m) => ids.has(m.id));
}
