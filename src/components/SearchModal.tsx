import { tr } from "../i18n";
import React, { useEffect, useId, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { AppService, type MatchRange, type SearchHit } from "../mygo";
import { NativeDialog } from "./NativeDialog";
import { getCodeLanguageIcon } from "../lib/codeIcons";
import { cleanSearchSnippet, isMarkdownPath } from "../lib/searchSnippet";

interface SearchModalProps {
  open: boolean;
  onClose: () => void;
  rootDir: string;
  scopeLabel: string;
  onSelectFile: (relPath: string, line?: number) => void;
}

function clipRanges(ranges: MatchRange[] | undefined, maxLen: number): MatchRange[] {
  if (!ranges || ranges.length === 0 || maxLen <= 0) return [];
  const out: MatchRange[] = [];
  for (const r of ranges) {
    if (r.start >= maxLen) break;
    const start = Math.max(0, r.start);
    const end = Math.min(maxLen, r.end);
    if (start < end) {
      out.push({ start, end });
    }
  }
  return out;
}

function HighlightedText({
  text,
  ranges,
}: {
  text: string;
  ranges?: MatchRange[];
}) {
  if (!text) return null;
  if (!ranges || ranges.length === 0) return <>{text}</>;

  // Convert via Array.from so Unicode rune offsets from Go align 1:1 with JS code points
  const chars = Array.from(text);
  const parts: React.ReactNode[] = [];
  let cursor = 0;

  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (!r) continue;
    const start = Math.max(cursor, Math.min(chars.length, r.start));
    const end = Math.max(start, Math.min(chars.length, r.end));
    if (start > cursor) {
      parts.push(chars.slice(cursor, start).join(""));
    }
    if (end > start) {
      parts.push(
        <mark key={`${start}-${end}-${i}`} className="search-hl">
          {chars.slice(start, end).join("")}
        </mark>
      );
    }
    cursor = end;
  }
  if (cursor < chars.length) {
    parts.push(chars.slice(cursor).join(""));
  }
  return <>{parts}</>;
}

function splitDirFromPath(relPath: string): { dir: string; dirRuneLen: number } {
  const slashIdx = relPath.lastIndexOf("/");
  if (slashIdx <= 0) return { dir: "", dirRuneLen: 0 };
  const dir = relPath.slice(0, slashIdx);
  return { dir, dirRuneLen: Array.from(dir).length };
}

export function SearchModal({
  open,
  onClose,
  rootDir,
  scopeLabel,
  onSelectFile,
}: SearchModalProps) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const navViaKeyboardRef = useRef(false);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const listboxId = useId();

  useEffect(() => {
    if (!open || !rootDir) return;
    let cancelled = false;
    const delay = query.trim() === "" ? 0 : 55;
    const timer = setTimeout(() => {
      AppService.searchFiles(rootDir, query)
        .then((res) => {
          if (cancelled) return;
          setHits(res ?? []);
          setActiveIndex(0);
        })
        .catch(() => {
          if (cancelled) return;
          setHits([]);
          setActiveIndex(0);
        });
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, rootDir, query]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  useEffect(() => {
    if (!navViaKeyboardRef.current) return;
    navViaKeyboardRef.current = false;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, hits]);

  const selectHit = (hit: SearchHit) => {
    onSelectFile(hit.path, hit.line > 0 ? hit.line : undefined);
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // Do not intercept Enter/navigation while an IME (e.g., Chinese Pinyin) is composing
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (hits.length === 0) return;

    if (e.key === "ArrowDown" || (e.ctrlKey && e.key.toLowerCase() === "n")) {
      e.preventDefault();
      navViaKeyboardRef.current = true;
      setActiveIndex((prev) => (prev + 1) % hits.length);
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key.toLowerCase() === "p")) {
      e.preventDefault();
      navViaKeyboardRef.current = true;
      setActiveIndex((prev) => (prev - 1 + hits.length) % hits.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = hits[activeIndex];
      if (chosen) {
        selectHit(chosen);
      }
    }
  };

  const hasFileHits = hits.some((h) => h.matchKind === "file");
  const firstContentIdx = hits.findIndex((h) => h.matchKind === "content");
  const activeOptionId = hits[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined;

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      lightDismiss
      bodyClassName="search-dialog-body"
      title={
        <>
          <Search size={16} />
          {tr("快速搜索文档")}
        </>
      }
      subtitle={tr("搜索范围：{0}", scopeLabel)}
    >
      <div className="search-input-wrap">
        <input
          ref={inputRef}
          className="input search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={tr("搜索文件名、路径或正文，支持空格分词和「文件:行号」定位")}
          role="combobox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-autocomplete="list"
          data-autofocus=""
          autoFocus
        />
        {query ? (
          <button
            type="button"
            className="search-clear-btn"
            aria-label={tr("清空搜索词")}
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
          >
            <X size={14} />
          </button>
        ) : null}
      </div>

      <div id={listboxId} className="search-results-list scroller" role="listbox">
        {hits.length === 0 ? (
          <div className="search-empty">
            {tr("未找到匹配的文档。可用空格分隔文件夹名和文件名。")}
          </div>
        ) : (
          hits.map((h, idx) => {
            const HitIcon = getCodeLanguageIcon(h.path);
            const { dir, dirRuneLen } = splitDirFromPath(h.path);
            const dirRanges = clipRanges(h.pathMatches, dirRuneLen);
            const showFileHeader = hasFileHits && idx === 0 && h.matchKind === "file";
            const showContentDivider = idx === firstContentIdx;
            const cleaned = !h.snippet
              ? null
              : isMarkdownPath(h.path)
              ? cleanSearchSnippet(h.snippet, h.snippetMatches)
              : { text: h.snippet, ranges: h.snippetMatches ?? [] };
            const isContentHit = h.matchKind === "content" || (h.line > 0 && Boolean(h.snippet));

            return (
              <React.Fragment key={`${h.path}:${h.line}:${h.matchKind ?? ""}`}>
                {showFileHeader ? (
                  <div className="search-section-label" role="presentation">
                    {tr("文件名称")}
                  </div>
                ) : null}
                {showContentDivider ? (
                  <div className="search-section-label" role="presentation">
                    {tr("正文")}
                  </div>
                ) : null}
                <button
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  id={`${listboxId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIndex}
                  className={`search-hit-row ${idx === activeIndex ? "selected" : ""}`}
                  onMouseMove={(e) => {
                    const last = lastPointerPosRef.current;
                    if (last && last.x === e.clientX && last.y === e.clientY) return;
                    lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
                    if (activeIndex !== idx) setActiveIndex(idx);
                  }}
                  onClick={() => selectHit(h)}
                >
                  <HitIcon size={15} aria-hidden="true" className="search-hit-icon" />
                  <div className="search-hit-body">
                    <div className="search-hit-primary">
                      <span className="search-hit-name">
                        <HighlightedText text={h.name} ranges={h.nameMatches} />
                      </span>
                      {h.matchKind === "file" && h.line > 0 ? (
                        <span className="search-hit-line-badge">:{h.line}</span>
                      ) : null}
                      {dir ? (
                        <span className="search-hit-dir" title={h.path}>
                          <HighlightedText text={dir} ranges={dirRanges} />
                        </span>
                      ) : null}
                    </div>
                    {isContentHit && cleaned && cleaned.text ? (
                      <div className="search-hit-snippet">
                        {h.line > 0 ? (
                          <span className="search-hit-line-num">{tr("第 {0} 行 ·", h.line)} </span>
                        ) : null}
                        <HighlightedText text={cleaned.text} ranges={cleaned.ranges} />
                      </div>
                    ) : null}
                  </div>
                </button>
              </React.Fragment>
            );
          })
        )}
      </div>
      <div className="search-key-hints" aria-hidden="true">
        <span>
          <kbd>↑</kbd>
          <kbd>↓</kbd> {tr("选择")}
        </span>
        <span>
          <kbd>↵</kbd> {tr("打开")}
        </span>
        <span>
          <kbd>esc</kbd> {tr("关闭")}
        </span>
      </div>
    </NativeDialog>
  );
}
