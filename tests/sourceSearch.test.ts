import { describe, expect, test } from "bun:test";
import type { RemoteItem } from "../src/mygo";
import { DebouncedSearch, EMPTY_SEARCH, LatestRequest, isAbortError, isSafeNotionURL, runLatest, type SearchState } from "../src/lib/sourceSearch";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const item = (title: string): RemoteItem => ({ id: title, kind: "page", title });

/** A DebouncedSearch on manual timers and hand-resolved requests. */
function harness() {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const calls: { query: string; signal: AbortSignal; d: ReturnType<typeof deferred<RemoteItem[]>> }[] = [];
  let state: SearchState = { ...EMPTY_SEARCH };
  const errors: unknown[] = [];
  const search = new DebouncedSearch({
    delayMs: 350,
    run: (query, signal) => {
      const d = deferred<RemoteItem[]>();
      calls.push({ query, signal, d });
      return d.promise;
    },
    onChange: (patch) => {
      state = { ...state, ...patch };
    },
    onError: (e) => errors.push(e),
    errorText: (e) => (e instanceof Error ? e.message : String(e)),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  });
  const fireTimers = () => timers.filter((t) => !t.cleared).splice(0).forEach((t) => {
    t.cleared = true;
    t.fn();
  });
  return { search, timers, calls, errors, fireTimers, get state() { return state; } };
}

describe("debounced search", () => {
  test("waits for the debounce, then shows the results of that query", async () => {
    const h = harness();
    h.search.input("road");
    expect(h.calls.length).toBe(0);
    expect(h.timers[0]!.ms).toBe(350);
    h.fireTimers();
    expect(h.state.loading).toBe(true);
    h.calls[0]!.d.resolve([item("Roadmap")]);
    await flush();
    expect(h.state).toEqual({ query: "road", results: [item("Roadmap")], loading: false, error: "" });
  });

  test("typing voids the in-flight search immediately, not after the debounce", async () => {
    const h = harness();
    h.search.input("old");
    h.fireTimers();
    const first = h.calls[0]!;
    expect(h.state.loading).toBe(true);

    h.search.input("new"); // still inside the debounce window
    expect(first.signal.aborted).toBe(true); // the Go call is cancelled at once
    expect(h.state.loading).toBe(false); // no spinner for a search that no longer matters
    first.d.resolve([item("Stale result")]);
    await flush();
    expect(h.state.results).toEqual([]); // the stale answer never paints
    expect(h.state.query).toBe("");

    h.fireTimers();
    h.calls[1]!.d.resolve([item("Fresh")]);
    await flush();
    expect(h.state.query).toBe("new");
    expect(h.state.results).toEqual([item("Fresh")]);
  });

  test("a stale failure is not shown and an earlier error clears on the next keystroke", async () => {
    const h = harness();
    h.search.input("boom");
    h.fireTimers();
    h.calls[0]!.d.reject(new Error("Cannot reach Notion"));
    await flush();
    expect(h.state.error).toBe("Cannot reach Notion");
    expect(h.errors.length).toBe(1);

    h.search.input("boom2");
    expect(h.state.error).toBe(""); // cleared before the debounce elapses
    h.fireTimers();
    const pending = h.calls[1]!;
    h.search.input("boom3");
    pending.d.reject(new Error("late failure"));
    await flush();
    expect(h.state.error).toBe("");
    expect(h.errors.length).toBe(1);
  });

  test("Enter cancels the pending debounce so the query runs once", async () => {
    const h = harness();
    h.search.input("plan");
    expect(h.search.pending).toBe(true);
    const done = h.search.submit("plan");
    expect(h.search.pending).toBe(false);
    expect(h.timers[0]!.cleared).toBe(true);
    h.fireTimers(); // nothing left to fire
    expect(h.calls.map((c) => c.query)).toEqual(["plan"]);
    h.calls[0]!.d.resolve([item("Plan")]);
    await done;
    expect(h.state.results).toEqual([item("Plan")]);
  });

  test("clearing the query resets; cancel() aborts in-flight work", async () => {
    const h = harness();
    h.search.input("x");
    h.fireTimers();
    h.search.input("   ");
    expect(h.calls[0]!.signal.aborted).toBe(true);
    expect(h.state).toEqual(EMPTY_SEARCH);

    h.search.input("y");
    h.fireTimers();
    h.search.cancel(); // dialog closed / repository switched
    expect(h.calls[1]!.signal.aborted).toBe(true);
    expect(h.state.loading).toBe(false);
    h.calls[1]!.d.resolve([item("too late")]);
    await flush();
    expect(h.state.results).toEqual([]);
  });
});

describe("runLatest", () => {
  test("ok, superseded and invalidated outcomes", async () => {
    const req = new LatestRequest();
    const a = deferred<string>();
    const b = deferred<string>();
    let signalA!: AbortSignal;
    const pa = runLatest(req, (s) => ((signalA = s), a.promise));
    const pb = runLatest(req, () => b.promise);
    expect(signalA.aborted).toBe(true);
    a.resolve("late");
    b.resolve("fresh");
    expect(await pa).toEqual({ status: "stale", value: "late" });
    expect(await pb).toEqual({ status: "ok", value: "fresh" });
  });

  test("closing the dialog during a connect: aborted, never an error", async () => {
    const req = new LatestRequest();
    const d = deferred<string>();
    let signal!: AbortSignal;
    const p = runLatest(req, (s) => ((signal = s), d.promise));
    req.invalidate();
    expect(signal.aborted).toBe(true);
    d.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    expect(await p).toEqual({ status: "stale" });
    // A connect that committed before the abort still reports its value.
    const q = deferred<string>();
    const pq = runLatest(req, () => q.promise);
    req.invalidate();
    q.resolve("connected");
    expect(await pq).toEqual({ status: "stale", value: "connected" });
  });

  test("errors of the current request are reported", async () => {
    const req = new LatestRequest();
    expect(await runLatest(req, () => Promise.reject(new Error("rate limited")))).toMatchObject({ status: "error" });
  });
});

describe("Notion link allow-list", () => {
  test("opens only https links on Notion hosts", () => {
    for (const ok of [
      "https://www.notion.so/Roadmap-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
      "https://notion.so/1a2b",
      "https://app.notion.com/p/1a2b?pvs=204",
      "https://acme.notion.site/Public-1a2b",
    ]) {
      expect(isSafeNotionURL(ok)).toBe(true);
    }
    for (const bad of [
      "http://www.notion.so/x",
      "javascript:alert(1)",
      "https://notion.so.evil.example/x",
      "https://evilnotion.so/x",
      "https://user:pw@www.notion.so/x",
      "https://www.notion.com.evil/x",
      "file:///etc/passwd",
      "",
      undefined,
    ]) {
      expect(isSafeNotionURL(bad)).toBe(false);
    }
  });
});

describe("request guard", () => {
  test("only the latest ticket is current and older ones are aborted", () => {
    const req = new LatestRequest();
    const first = req.next();
    const second = req.next();
    expect(first.signal.aborted).toBe(true);
    expect(req.isCurrent(first.id)).toBe(false);
    expect(req.isCurrent(second.id)).toBe(true);
    expect(second.signal.aborted).toBe(false);
  });

  test("invalidate voids every outstanding ticket (page left, repo switched)", () => {
    const req = new LatestRequest();
    const t = req.next();
    req.invalidate();
    expect(req.isCurrent(t.id)).toBe(false);
    expect(t.signal.aborted).toBe(true);
    expect(req.isCurrent(req.next().id)).toBe(true);
  });

  test("abort errors are recognized", () => {
    expect(isAbortError(new DOMException("x", "AbortError"))).toBe(true);
    expect(isAbortError(Object.assign(new Error("x"), { name: "AbortError" }))).toBe(true);
    expect(isAbortError(new Error("Notion request failed"))).toBe(false);
    expect(isAbortError(null)).toBe(false);
  });
});
