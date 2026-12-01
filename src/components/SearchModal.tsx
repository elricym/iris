import React, { useEffect, useState } from "react";
import { Search } from "lucide-react";
import { AppService, type SearchHit } from "../mygo";
import { NativeDialog } from "./NativeDialog";
import { getCodeLanguageIcon } from "../lib/codeIcons";

interface SearchModalProps {
  open: boolean;
  onClose: () => void;
  rootDir: string;
  scopeLabel: string;
  onSelectFile: (relPath: string) => void;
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

  useEffect(() => {
    if (!open || !rootDir) return;
    const timer = setTimeout(() => {
      AppService.searchFiles(rootDir, query)
        .then((res) => {
          setHits(res ?? []);
          setActiveIndex(0);
        })
        .catch(() => {
          setHits([]);
          setActiveIndex(0);
        });
    }, 90);
    return () => clearTimeout(timer);
  }, [open, rootDir, query]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (hits.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % hits.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + hits.length) % hits.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = hits[activeIndex];
      if (chosen) {
        onSelectFile(chosen.path);
        onClose();
      }
    }
  };

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      lightDismiss
      title={
        <>
          <Search size={16} />
          快速搜索文档
        </>
      }
      subtitle={`搜索范围：${scopeLabel} · ↑↓ 切换，Enter 打开`}
    >
      <div className="field">
        <input
          className="input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="输入文件名或正文关键词…"
          data-autofocus=""
          autoFocus
        />
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }} role="listbox">
        {hits.length === 0 ? (
          <div style={{ fontSize: "13px", color: "var(--text-muted)", padding: "8px 2px" }}>
            没有匹配的文档
          </div>
        ) : (
          hits.map((h, idx) => {
            const HitIcon = getCodeLanguageIcon(h.path);
            return (
              <button
                key={`${h.path}:${h.line}`}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={`recent-row ${idx === activeIndex ? "selected" : ""}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => {
                  onSelectFile(h.path);
                  onClose();
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                  <HitIcon size={14} aria-hidden="true" style={{ flexShrink: 0, color: "var(--accent)" }} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: "13.5px", fontWeight: 500 }}>{h.name}</div>
                    {h.snippet ? (
                      <div className="recent-path">
                        {h.line > 0 ? `第 ${h.line} 行 · ` : ""}
                        {h.snippet}
                      </div>
                    ) : null}
                  </div>
                </div>
                <span className="recent-path">{h.path}</span>
              </button>
            );
          })
        )}
      </div>
    </NativeDialog>
  );
}
