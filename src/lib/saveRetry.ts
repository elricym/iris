/**
 * Retrying a failed save (review finding 1). A retry is bound to the exact repo, worktree,
 * file and edit version that failed, so it can never write old text over a newer version
 * or onto whatever file happens to be open now.
 */

export interface FailedSave {
  repoPath: string;
  worktreePath: string;
  relPath: string;
  body: string;
  /** Monotonic edit counter value of the content that failed to save. */
  version: number;
}

export function saveKey(worktreePath: string, relPath: string): string {
  return `${worktreePath}::${relPath}`;
}

export type SaveRetryDecision =
  /** The knowledge base was switched meanwhile: don't touch it. */
  | "skip-other-repo"
  /** A newer version of this file was saved since: nothing to do. */
  | "skip-newer-saved"
  /** The file is open with even newer, unsaved edits: save those instead. */
  | "save-open-latest"
  /** Write the content that failed, to the file it belongs to. */
  | "write-failed-body";

export interface SaveRetryContext {
  currentRepoPath: string | null | undefined;
  /** Highest version successfully saved for this file (0 if none). */
  savedVersion: number;
  /** Key of the file open in the editor right now, if any. */
  openKey: string | null;
  /** Version of the newest edit to the open file. */
  openVersion: number;
}

export function decideSaveRetry(failed: FailedSave, ctx: SaveRetryContext): SaveRetryDecision {
  if (!ctx.currentRepoPath || ctx.currentRepoPath !== failed.repoPath) return "skip-other-repo";
  if (ctx.savedVersion >= failed.version) return "skip-newer-saved";
  if (ctx.openKey === saveKey(failed.worktreePath, failed.relPath) && ctx.openVersion > failed.version) {
    return "save-open-latest";
  }
  return "write-failed-body";
}
