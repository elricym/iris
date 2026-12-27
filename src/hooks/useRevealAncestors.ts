import { useEffect, useRef } from "react";

/**
 * Reveals the open document in a lazily loaded tree once: when it is opened,
 * or as soon as the tree knows it. After that the folders are the user's, so a
 * parent they close stays closed through syncs and other expansions.
 */
export function useRevealAncestors(activeId: string | null, known: boolean, reveal: (id: string) => void) {
  const revealed = useRef<string | null>(null);
  useEffect(() => {
    if (!activeId) {
      revealed.current = null;
      return;
    }
    if (!known || revealed.current === activeId) return;
    revealed.current = activeId;
    reveal(activeId);
  }, [activeId, known, reveal]);
}
