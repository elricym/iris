import React, { useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, Square } from "lucide-react";
import { tr } from "../i18n";
import { anchorAbove, BookmarkMenu, type MenuAnchor } from "./BookmarkFolderPicker";
import { IconButton } from "./IconButton";

interface ComposerProps {
  ref: React.Ref<HTMLTextAreaElement>;
  id: string;
  /** The input's accessible name. */
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  /** What sending does, as the send button's name. */
  sendLabel: string;
  canSend: boolean;
  onSend: () => void;
  running: boolean;
  onStop: () => void;
  /** Notices about this message, above the box. */
  children?: React.ReactNode;
  /** Bottom left of the box: menus, or a quiet hint. */
  tools?: React.ReactNode;
  /** Set while the reader has scrolled away from the end of what is above. */
  onJumpToLatest?: () => void;
}

/** The AI panel's input, fixed under the conversation: text on top, choices and send in one row below it. */
export function Composer({
  ref, id, label, value, onChange, placeholder, sendLabel, canSend, onSend, running, onStop, children, tools, onJumpToLatest,
}: ComposerProps) {
  const sendable = canSend && !running && Boolean(value.trim());
  return (
    <div className="composer">
      {onJumpToLatest ? (
        <IconButton label={tr("回到最新")} className="composer-jump" onClick={onJumpToLatest}>
          <ArrowDown size={14} aria-hidden="true" />
        </IconButton>
      ) : null}
      {children}
      <div className="composer-box">
        <textarea
          ref={ref}
          id={id}
          className="composer-input"
          aria-label={label}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && sendable) {
              e.preventDefault();
              onSend();
            }
          }}
          placeholder={placeholder}
          disabled={running}
        />
        <div className="composer-bar">
          <div className="composer-tools">{tools}</div>
          {running ? (
            <IconButton danger label={tr("停止")} onClick={onStop}>
              <Square size={12} fill="currentColor" aria-hidden="true" />
            </IconButton>
          ) : (
            <IconButton primary label={sendLabel} tip={`${sendLabel} (⌘↩)`} disabled={!sendable} onClick={onSend}>
              <ArrowUp size={15} aria-hidden="true" />
            </IconButton>
          )}
        </div>
      </div>
    </div>
  );
}

export interface ComposerOption {
  id: string;
  label: string;
  icon?: React.ReactNode;
  /** A quiet word after the label. */
  note?: string;
  title?: string;
  disabled?: boolean;
}

/** A small menu in the composer's bottom row. With `value` it is a choice, without it a list of commands. */
export function ComposerMenu({ label, trigger, value, options, disabled, onPick }: {
  label: string;
  trigger: React.ReactNode;
  value?: string;
  options: ComposerOption[];
  disabled?: boolean;
  onPick: (id: string) => void;
}) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  return (
    <>
      <button
        type="button"
        className={`composer-menu ${anchor ? "is-open" : ""}`}
        aria-label={value === undefined ? undefined : `${label}: ${options.find((o) => o.id === value)?.label ?? value}`}
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        disabled={disabled}
        onClick={(e) => setAnchor(anchor ? null : anchorAbove(e.currentTarget))}
      >
        {trigger}
        <ChevronDown size={11} aria-hidden="true" />
      </button>
      {anchor ? (
        <BookmarkMenu anchor={anchor} label={label} onClose={() => setAnchor(null)}>
          {options.map((o) => (
            <button
              key={o.id}
              type="button"
              role={value === undefined ? "menuitem" : "menuitemradio"}
              aria-checked={value === undefined ? undefined : o.id === value}
              className={`tree-context-item ${o.id === value ? "is-current" : ""}`}
              disabled={o.disabled}
              title={o.title}
              onClick={() => {
                const { trigger: button } = anchor;
                setAnchor(null);
                button.focus({ preventScroll: true });
                onPick(o.id);
              }}
            >
              {o.icon}
              <span>{o.label}</span>
              {o.note ? <span className="menu-shortcut">{o.note}</span> : null}
            </button>
          ))}
        </BookmarkMenu>
      ) : null}
    </>
  );
}
