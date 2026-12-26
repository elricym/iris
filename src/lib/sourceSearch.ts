import type { RemoteItem } from "../mygo";

/**
 * Hands out tickets for async requests so that only the latest one may apply
 * its result. invalidate() voids every outstanding ticket (dialog closed,
 * repository switched). Each ticket also carries an AbortSignal that is
 * aborted once the ticket is superseded, so the Go side stops working too.
 */
export class LatestRequest {
  private seq = 0;
  private controller: AbortController | null = null;

  next(): { id: number; signal: AbortSignal } {
    this.controller?.abort();
    this.controller = new AbortController();
    return { id: ++this.seq, signal: this.controller.signal };
  }

  isCurrent(id: number): boolean {
    return id === this.seq;
  }

  invalidate(): void {
    this.seq++;
    this.controller?.abort();
    this.controller = null;
  }
}

/** Notion hosts Iris opens links on (https only). */
const NOTION_HOSTS = /^(?:notion\.so|www\.notion\.so|notion\.com|www\.notion\.com|app\.notion\.com|[a-z0-9-]+\.notion\.site)$/i;

/**
 * True for an https link on a Notion host, without embedded credentials.
 * Links outside this allow-list are never opened as Notion links.
 */
export function isSafeNotionURL(raw: string | undefined | null): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" && !u.username && !u.password && NOTION_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

/** Google Drive / Docs / Sheets / Slides hosts Iris opens links on (https only). */
const GDRIVE_HOSTS = /^(?:drive|docs|sheets|slides)\.google\.com$/i;

/**
 * True for an https link on a Google Drive/Docs/Sheets/Slides host without
 * embedded credentials. Links outside this allow-list are never opened as Drive links.
 */
export function isSafeGDriveURL(raw: string | undefined | null): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" && !u.username && !u.password && GDRIVE_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

/** True when the error is our own abort (not worth showing). */
export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException ? err.name === "AbortError" : (err as { name?: string } | null)?.name === "AbortError";
}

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
