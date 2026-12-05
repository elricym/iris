import type { DraftCleanupCheck } from "../mygo";

/**
 * The cleanup dialog's safety check. Every time the dialog opens (from the top bar, the
 * merge tab or anywhere else that sets the cleanup target) a fresh backend check is
 * requested for that repo + draft; a result is only applied while the dialog still shows
 * that same draft in that same repo.
 */
export interface CleanupCheckState {
  repoPath: string;
  taskId: string;
  result?: DraftCleanupCheck;
  error?: string;
}

export type CheckFn = (repoPath: string, taskId: string) => Promise<DraftCleanupCheck>;

/** Starts the check; returns a cancel function. `apply` is called with the pending state first. */
export function requestCleanupCheck(
  repoPath: string,
  taskId: string,
  check: CheckFn,
  apply: (state: CleanupCheckState) => void
): () => void {
  let cancelled = false;
  apply({ repoPath, taskId });
  check(repoPath, taskId)
    .then((result) => {
      if (!cancelled) apply({ repoPath, taskId, result });
    })
    .catch((err) => {
      if (!cancelled) apply({ repoPath, taskId, error: err instanceof Error ? err.message : String(err) });
    });
  return () => {
    cancelled = true;
  };
}

/** The check that belongs to what the dialog shows now, or null (button stays disabled). */
export function currentCleanupCheck(
  state: CleanupCheckState | null,
  repoPath: string | undefined,
  taskId: string | undefined
): CleanupCheckState | null {
  return state && state.repoPath === repoPath && state.taskId === taskId ? state : null;
}
