/**
 * Drafts waiting out their 「撤销」 window after 「放弃草稿」 (review findings 3 and 5).
 * Entries are keyed by repo + draft so two knowledge bases never mix, and the actual delete
 * only happens if the draft is still the one the person discarded, unchanged.
 */

export interface PendingDelete {
  key: string;
  repoPath: string;
  taskId: string;
  title: string;
  worktreePath: string;
  /** Changed files when the person confirmed; any difference later means new work. */
  signature: string;
}

export interface DraftLike {
  id: string;
  worktreePath: string;
  changedFiles: ReadonlyArray<{ path: string; status: string; committed: boolean }>;
}

export function pendingKey(repoPath: string, taskId: string): string {
  return `${repoPath}::${taskId}`;
}

export function changesSignature(files: DraftLike["changedFiles"]): string {
  return files
    .map((f) => `${f.path}|${f.status}|${f.committed ? 1 : 0}`)
    .sort()
    .join("\n");
}

export function makePending(repoPath: string, task: DraftLike & { title: string }): PendingDelete {
  return {
    key: pendingKey(repoPath, task.id),
    repoPath,
    taskId: task.id,
    title: task.title,
    worktreePath: task.worktreePath,
    signature: changesSignature(task.changedFiles),
  };
}

/** Add an entry; confirming the same draft twice is a no-op (no second timer). */
export function addPending(
  map: ReadonlyMap<string, PendingDelete>,
  entry: PendingDelete
): { map: Map<string, PendingDelete>; added: boolean } {
  if (map.has(entry.key)) return { map: new Map(map), added: false };
  const next = new Map(map);
  next.set(entry.key, entry);
  return { map: next, added: true };
}

export function removePending(
  map: ReadonlyMap<string, PendingDelete>,
  key: string
): { map: Map<string, PendingDelete>; entry: PendingDelete | undefined } {
  const next = new Map(map);
  const entry = next.get(key);
  next.delete(key);
  return { map: next, entry };
}

export function isPending(map: ReadonlyMap<string, PendingDelete>, repoPath: string, taskId: string): boolean {
  return map.has(pendingKey(repoPath, taskId));
}

/** Draft IDs hidden in the given repo (other repos' pending deletes don't leak in). */
export function hiddenTaskIds(map: ReadonlyMap<string, PendingDelete>, repoPath: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!repoPath) return out;
  for (const e of map.values()) if (e.repoPath === repoPath) out.add(e.taskId);
  return out;
}

/** Entries of every repo except the one now open: they are committed when the person leaves. */
export function pendingOutside(map: ReadonlyMap<string, PendingDelete>, repoPath: string | undefined): PendingDelete[] {
  return Array.from(map.values()).filter((e) => e.repoPath !== repoPath);
}

export type DeleteCheck = { ok: true } | { ok: false; reason: "gone" | "moved" | "changed" };

/** Re-check right before deleting: same draft, same place, no new changes. */
export function checkBeforeDelete(entry: PendingDelete, latest: DraftLike | undefined): DeleteCheck {
  if (!latest) return { ok: false, reason: "gone" };
  if (latest.worktreePath !== entry.worktreePath) return { ok: false, reason: "moved" };
  if (changesSignature(latest.changedFiles) !== entry.signature) return { ok: false, reason: "changed" };
  return { ok: true };
}
