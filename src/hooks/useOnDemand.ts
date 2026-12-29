import { useEffect, useState } from "react";

// Share one import across panes. The caller keeps its current view mounted
// during the first load and gets synchronous renders (including refs) later.
export function createUseOnDemand<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  let cached: T | undefined;

  return function useOnDemand(needed: boolean) {
    const [loaded, setLoaded] = useState(() => cached);
    const [error, setError] = useState<Error>();
    // A failed attempt belongs to this opening only. In particular the next
    // edit request must not see it and immediately exit back to the reader.
    if (!needed && error) setError(undefined);

    useEffect(() => {
      if (!needed || loaded) return;
      let cancelled = false;
      pending ??= load().then(
        (value) => (cached = value),
        (reason) => {
          pending = undefined;
          throw reason;
        },
      );
      pending.then(
        (value) => { if (!cancelled) setLoaded(() => value); },
        (reason) => { if (!cancelled) setError(new Error(String(reason))); },
      );
      return () => { cancelled = true; };
    }, [needed, loaded]);
    return { module: loaded ?? (needed ? cached : undefined), error: needed ? error : undefined };
  };
}
