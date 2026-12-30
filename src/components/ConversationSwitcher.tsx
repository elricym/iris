import { tr } from "../i18n";
import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, MessageSquare, Plus } from "lucide-react";
import type { AgentSession } from "../mygo";
import { agentLabel, formatRelativeTime } from "../lib/drafts";

interface ConversationSwitcherProps {
  /** Conversations of the open draft (or the main version), newest first. */
  sessions: AgentSession[];
  active: AgentSession | null;
  isReplying: (session: AgentSession) => boolean;
  onSelect: (session: AgentSession) => void;
  onNew: () => void;
  /** Extra action shown on the right of the bar (e.g. "查看改动"). */
  trailing?: React.ReactNode;
}

/**
 * The single place to pick a conversation: it always lists the open draft's own
 * conversations, so the sidebar only has to list drafts.
 */
export function ConversationSwitcher({
  sessions,
  active,
  isReplying,
  onSelect,
  onNew,
  trailing,
}: ConversationSwitcherProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const hasHistory = sessions.length > 0;

  useEffect(() => {
    if (!open) return;
    const items = () =>
      Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const list = items();
    (list.find((el) => el.getAttribute("aria-checked") === "true") ?? list[0])?.focus();

    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const all = items();
        if (all.length === 0) return;
        e.preventDefault();
        const idx = all.indexOf(document.activeElement as HTMLButtonElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        all[(idx + delta + all.length) % all.length]?.focus();
      }
    };
    const onBlur = () => setOpen(false);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  // Close the menu whenever the draft (and therefore the list) changes underneath it
  useEffect(() => {
    setOpen(false);
  }, [sessions]);

  const pick = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  return (
    <div className="conv-bar" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`conv-current ${open ? "is-open" : ""}`}
        onClick={() => hasHistory && setOpen((v) => !v)}
        aria-haspopup={hasHistory ? "menu" : undefined}
        aria-expanded={hasHistory ? open : undefined}
        disabled={!hasHistory}
        title={active ? active.title : hasHistory ? tr("切换当前草稿的对话") : undefined}
      >
        <MessageSquare size={13} className="conv-current-icon" aria-hidden="true" />
        <span className="conv-current-title">{active ? active.title : tr("新建对话")}</span>
        {active ? (
          <span className={`agent-mini-tag agent-${active.agent}`}>{agentLabel(active.agent)}</span>
        ) : hasHistory ? (
          <span className="conv-current-count">{tr("{0} 条对话", sessions.length)}</span>
        ) : null}
        {hasHistory ? <ChevronDown size={13} className="conv-current-chevron" aria-hidden="true" /> : null}
      </button>

      {trailing}

      {active ? (
        <button
          type="button"
          className="icon-btn conv-new-btn"
          onClick={onNew}
          data-tip={tr("新建对话")}
          aria-label={tr("新建对话")}
        >
          <Plus size={14} />
        </button>
      ) : null}

      {open ? (
        <div ref={menuRef} className="tree-context-menu conv-menu" role="menu" aria-label={tr("当前草稿的对话")}>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!active}
            className={`tree-context-item conv-menu-item ${!active ? "is-current" : ""}`}
            onClick={pick(onNew)}
          >
            <Plus size={13} className="conv-menu-lead" aria-hidden="true" />
            <span className="conv-menu-title">{tr("新建对话")}</span>
          </button>
          <div className="tree-context-sep" role="separator" />
          <div className="conv-menu-list scroller">
            {sessions.map((s) => {
              const replying = isReplying(s);
              const current = active?.key === s.key;
              return (
                <button
                  key={s.key}
                  type="button"
                  role="menuitemradio"
                  aria-checked={current}
                  className={`tree-context-item conv-menu-item ${current ? "is-current" : ""}`}
                  onClick={pick(() => onSelect(s))}
                  title={s.preview ? `${s.title}\n${s.preview}` : s.title}
                >
                  <span className={`status-dot conv-menu-lead ${replying ? "tone-accent is-pulsing" : "plain"}`} />
                  <span className="conv-menu-title">{s.title}</span>
                  <span className={`agent-mini-tag agent-${s.agent}`}>{agentLabel(s.agent)}</span>
                  <span className="conv-menu-time">{replying ? tr("正在回复") : formatRelativeTime(s.updatedAt)}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
