/**
 * Lookups over drafts waiting out their 「撤销」 window, keyed by repo + draft so two
 * knowledge bases never mix. The lifecycle lives in pendingDeleteController.ts; whether a
 * draft may really be deleted is decided by the backend (DiscardTaskIfUnchanged).
 */

export interface PendingRef {
  repoPath: string;
  taskId: string;
}

export function pendingKey(repoPath: string, taskId: string): string {
  return `${repoPath}::${taskId}`;
}

export function isPending(map: ReadonlyMap<string, PendingRef>, repoPath: string, taskId: string): boolean {
  return map.has(pendingKey(repoPath, taskId));
}

/** Draft IDs hidden in the given repo (other repos' pending deletes don't leak in). */
export function hiddenTaskIds(map: ReadonlyMap<string, PendingRef>, repoPath: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!repoPath) return out;
  for (const e of map.values()) if (e.repoPath === repoPath) out.add(e.taskId);
  return out;
}
