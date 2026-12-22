import type { RemoteItem } from "../mygo";
import { LatestRequest, isAbortError } from "./sourceTree";

export { isSafeNotionURL } from "./sourceTree";

export type LatestOutcome<T> =
  | { status: "ok"; value: T }
  | { status: "error"; error: unknown }
  /** Superseded or invalidated: the UI must not apply it. A late success is still reported. */
  | { status: "stale"; value?: T };

/**
 * Runs call under a fresh ticket of req: the result is "stale" when a newer
 * request (or invalidate()) came first, and aborts are never errors.
 */
export async function runLatest<T>(req: LatestRequest, call: (signal: AbortSignal) => Promise<T>): Promise<LatestOutcome<T>> {
  const ticket = req.next();
  try {
    const value = await call(ticket.signal);
    return req.isCurrent(ticket.id) ? { status: "ok", value } : { status: "stale", value };
  } catch (error) {
    if (isAbortError(error) || !req.isCurrent(ticket.id)) return { status: "stale" };
    return { status: "error", error };
  }
}

export interface SearchState {
  /** The query the results belong to ("" before any search). */
  query: string;
  results: RemoteItem[];
  loading: boolean;
  error: string;
}

export const EMPTY_SEARCH: SearchState = { query: "", results: [], loading: false, error: "" };

interface DebouncedSearchOptions {
  delayMs: number;
  run: (query: string, signal: AbortSignal) => Promise<RemoteItem[]>;
  onChange: (patch: Partial<SearchState>) => void;
  onError?: (err: unknown) => void;
  errorText?: (err: unknown) => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Search-as-you-type without stale results:
 *  - every keystroke voids (and aborts) the in-flight request at once and
 *    clears its loading / error state, then waits delayMs before searching;
 *  - submit() (Enter) cancels the pending timer and searches immediately, so
 *    one query never fires twice;
 *  - cancel() voids everything (dialog closed, repository switched).
 */
export class DebouncedSearch {
  private readonly req = new LatestRequest();
  private timer: unknown = null;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly opts: DebouncedSearchOptions) {
    this.setTimer = opts.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  input(raw: string): void {
    this.stopTimer();
    this.req.invalidate();
    const query = raw.trim();
    if (!query) {
      this.opts.onChange({ ...EMPTY_SEARCH });
      return;
    }
    this.opts.onChange({ loading: false, error: "" });
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.fire(query);
    }, this.opts.delayMs);
  }

  submit(raw: string): Promise<void> {
    this.stopTimer();
    const query = raw.trim();
    if (!query) {
      this.input(raw);
      return Promise.resolve();
    }
    return this.fire(query);
  }

  cancel(): void {
    this.stopTimer();
    this.req.invalidate();
    this.opts.onChange({ loading: false });
  }

  get pending(): boolean {
    return this.timer !== null;
  }

  private stopTimer() {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  private async fire(query: string): Promise<void> {
    this.opts.onChange({ loading: true, error: "" });
    const outcome = await runLatest(this.req, (signal) => this.opts.run(query, signal));
    if (outcome.status === "stale") return;
    if (outcome.status === "ok") {
      this.opts.onChange({ query, results: outcome.value ?? [], loading: false, error: "" });
      return;
    }
    const text = this.opts.errorText?.(outcome.error) ?? String(outcome.error);
    this.opts.onChange({ query, results: [], loading: false, error: text });
    this.opts.onError?.(outcome.error);
  }
}
