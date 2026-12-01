import React, { useEffect, useMemo, useState } from "react";
import { loadHighlighter, type LoadedCodeHighlighter } from "../lib/highlighter";

type HighlightState = Parameters<LoadedCodeHighlighter["highlight"]>[1];

/**
 * Incremental syntax highlighting hook modeled after shadcn/ui's `useHighlightedCode`.
 * - Returns plain text lines until the language grammar finishes loading (or for plain text).
 * - Preserves completed line nodes & grammar state while streaming (only tokenizes new lines).
 */
export function useHighlightedCode(value: string, language: string): React.ReactNode[] {
  // Ignore a single trailing newline so it doesn't render as an extra blank line.
  const code = value.endsWith("\n") ? value.slice(0, -1) : value;

  const [loaded, setLoaded] = useState<{
    language: string;
    highlighter: LoadedCodeHighlighter | null;
  } | null>(null);

  const highlighter = loaded?.language === language ? loaded.highlighter : null;

  useEffect(() => {
    let cancelled = false;

    loadHighlighter(language)
      .then((next) => {
        if (!cancelled) {
          setLoaded({ language, highlighter: next });
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [language]);

  const [done, setDone] = useState<{
    highlighter: LoadedCodeHighlighter | null;
    text: string;
    lines: React.ReactNode[];
    state?: HighlightState;
  }>({ highlighter: null, text: "", lines: [] });

  let next = done;

  if (next.highlighter !== highlighter || !code.startsWith(next.text)) {
    next = { highlighter, text: "", lines: [] };
  }

  const end = code.lastIndexOf("\n") + 1;

  if (highlighter && end > next.text.length) {
    const result = highlighter.highlight(code.slice(next.text.length, end - 1), next.state);
    next = {
      highlighter,
      text: code.slice(0, end),
      lines: [...next.lines, ...result.lines],
      state: result.state,
    };
  }

  if (next !== done) {
    setDone(next);
  }

  const tail = code.slice(end);

  return useMemo(() => {
    if (!highlighter) {
      return code.split("\n");
    }
    const tailLine = highlighter.highlight(tail, next.state).lines[0] ?? "";
    return [...next.lines, tailLine];
  }, [code, highlighter, next, tail]);
}
