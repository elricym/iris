/**
 * 「放弃草稿」 with an undo window (review findings B and C).
 *
 * Each entry moves pending → committing → (gone). Undo only works while pending; the commit
 * point is the synchronous switch to committing, so a late undo can't report "restored"
 * while a delete is already running, and the timer, a repo switch or any other trigger can
 * start the delete at most once. The window runs on its own timer: closing the toast does
 * not shorten it. The delete itself is the backend's DiscardTaskIfUnchanged, which compares
 * a snapshot taken when the person confirmed and keeps the draft on any change.
 */

import { pendingKey } from "./pendingDeletes";

export interface PendingDeleteEntry {
  key: string;
  repoPath: string;
  taskId: string;
  title: string;
  /** Backend snapshot of the draft at the moment the person confirmed. */
  token: string;
  state: "pending" | "committing";
}

export type DeleteOutcome =
  | { kind: "deleted" }
  | { kind: "kept"; reason: string }
  | { kind: "failed"; error: unknown };

export interface PendingDeleteDeps {
  discard: (repoPath: string, taskId: string, token: string) => Promise<{ deleted: boolean; reason?: string }>;
  onChange: (entries: ReadonlyMap<string, PendingDeleteEntry>) => void;
  onOutcome: (entry: PendingDeleteEntry, outcome: DeleteOutcome) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export type UndoResult = "undone" | "too-late" | "unknown";

export class PendingDeleteController {
  private entries = new Map<string, PendingDeleteEntry>();
  private timers = new Map<string, unknown>();
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (handle: unknown) => void;

  constructor(private deps: PendingDeleteDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  snapshot(): ReadonlyMap<string, PendingDeleteEntry> {
    return new Map(this.entries);
  }

  get(key: string): PendingDeleteEntry | undefined {
    return this.entries.get(key);
  }

  /** Any state blocks reopening the draft: pending (undo first) or committing (being deleted). */
  isBlocked(repoPath: string, taskId: string): boolean {
    return this.entries.has(pendingKey(repoPath, taskId));
  }

  /** Start the undo window. Returns null if this draft is already waiting or being deleted. */
  confirm(input: { repoPath: string; taskId: string; title: string; token: string }, windowMs: number): PendingDeleteEntry | null {
    const key = pendingKey(input.repoPath, input.taskId);
    if (this.entries.has(key) || !input.token) return null;
    const entry: PendingDeleteEntry = { ...input, key, state: "pending" };
    this.entries.set(key, entry);
    this.timers.set(
      key,
      this.setTimer(() => void this.commit(key), windowMs)
    );
    this.emit();
    return entry;
  }

  undo(key: string): UndoResult {
    const entry = this.entries.get(key);
    if (!entry) return "unknown";
    if (entry.state !== "pending") return "too-late";
    this.stopTimer(key);
    this.entries.delete(key);
    this.emit();
    return "undone";
  }

  /** Commit point: only a pending entry moves on, and only once. */
  async commit(key: string): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry || entry.state !== "pending") return;
    this.stopTimer(key);
    const committing: PendingDeleteEntry = { ...entry, state: "committing" };
    this.entries.set(key, committing);
    this.emit();
    let outcome: DeleteOutcome;
    try {
      const res = await this.deps.discard(entry.repoPath, entry.taskId, entry.token);
      outcome = res.deleted ? { kind: "deleted" } : { kind: "kept", reason: res.reason || "草稿已保留" };
    } catch (error) {
      outcome = { kind: "failed", error };
    }
    this.entries.delete(key);
    this.emit();
    this.deps.onOutcome(committing, outcome);
  }

  /** Settle every pending entry of knowledge bases other than the one now open. */
  settleOutside(repoPath: string | undefined): Promise<void[]> {
    const keys = Array.from(this.entries.values())
      .filter((e) => e.repoPath !== repoPath && e.state === "pending")
      .map((e) => e.key);
    return Promise.all(keys.map((k) => this.commit(k)));
  }

  private stopTimer(key: string) {
    const h = this.timers.get(key);
    if (h !== undefined) this.clearTimer(h);
    this.timers.delete(key);
  }

  private emit() {
    this.deps.onChange(this.snapshot());
  }
}
