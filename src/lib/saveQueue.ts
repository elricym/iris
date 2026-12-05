/**
 * Saving draft files (review finding A). Saves of the same file run one at a time, each
 * tells the backend which on-disk version it started from, and the backend (SaveFile)
 * refuses to write if the file changed meanwhile — another save, an agent, anything.
 * A save is never sent for an edit older than one that was already saved.
 */

export interface SaveRequest {
  key: string;
  worktreePath: string;
  relPath: string;
  body: string;
  /** Edit counter of `body`; higher is newer. */
  version: number;
}

export interface BackendSaveResult {
  saved: boolean;
  conflict: boolean;
  version: string;
}

export type SaveWriter = (
  worktreePath: string,
  relPath: string,
  body: string,
  baseVersion: string
) => Promise<BackendSaveResult>;

export type SaveOutcome =
  | { kind: "saved" }
  /** A newer edit of this file was saved first; this one is obsolete. */
  | { kind: "skipped-newer" }
  /** The file on disk is not the version this editor started from; nothing was written. */
  | { kind: "conflict"; diskVersion: string }
  /** We never read this file, so there is no base to save against. */
  | { kind: "no-base" }
  | { kind: "failed"; error: unknown };

export class SaveQueue {
  private chains = new Map<string, Promise<unknown>>();
  private bases = new Map<string, string>();
  private savedVersions = new Map<string, number>();

  constructor(private write: SaveWriter) {}

  /** Record the on-disk version the editor's content came from (after reading the file). */
  setBase(key: string, diskVersion: string): void {
    this.bases.set(key, diskVersion);
  }

  hasBase(key: string): boolean {
    return this.bases.has(key);
  }

  savedVersion(key: string): number {
    return this.savedVersions.get(key) ?? 0;
  }

  /** Run `job` after every earlier job for the same key has finished. */
  private enqueue<T>(key: string, job: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(job, job);
    this.chains.set(
      key,
      next.catch(() => undefined)
    );
    return next;
  }

  save(req: SaveRequest): Promise<SaveOutcome> {
    return this.enqueue(req.key, async (): Promise<SaveOutcome> => {
      // Decided when it is this save's turn, not when it was queued.
      if (this.savedVersion(req.key) >= req.version) return { kind: "skipped-newer" };
      const base = this.bases.get(req.key);
      if (base === undefined) return { kind: "no-base" };
      try {
        const res = await this.write(req.worktreePath, req.relPath, req.body, base);
        if (res.saved) {
          this.bases.set(req.key, res.version);
          if (this.savedVersion(req.key) < req.version) this.savedVersions.set(req.key, req.version);
          return { kind: "saved" };
        }
        return { kind: "conflict", diskVersion: res.version };
      } catch (error) {
        return { kind: "failed", error };
      }
    });
  }

  /** Wait until every queued save of `key` has finished. */
  idle(key: string): Promise<void> {
    return this.enqueue(key, async () => undefined);
  }
}
