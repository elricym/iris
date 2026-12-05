import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface ActionMenuItem {
  key: string;
  label: string;
  icon?: React.ReactNode;
  /** Right-aligned hint such as a shortcut. */
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Tooltip, e.g. why the item is disabled. */
  title?: string;
  /** Draw a separator above this item. */
  separatorBefore?: boolean;
  onSelect: () => void;
}

interface ActionMenuProps {
  items: ActionMenuItem[];
  /** Accessible name of the trigger button. */
  label: string;
  /** Content of the trigger button (icon and/or text). */
  trigger: React.ReactNode;
  triggerClassName?: string;
  triggerTitle?: string;
  align?: "start" | "end";
  /** Extra props for the trigger (e.g. drop-zone data attributes). */
  triggerProps?: React.ButtonHTMLAttributes<HTMLButtonElement> & Record<string, unknown>;
}

/**
 * A small menu button: the menu is fixed-positioned (so scrolling containers do not clip it),
 * closes on outside click / Escape, and supports ↑ ↓ Home End like the repo and tree menus.
 */
export function ActionMenu({
  items,
  label,
  trigger,
  triggerClassName = "icon-btn",
  triggerTitle,
  align = "end",
  triggerProps,
}: ActionMenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const t = triggerRef.current?.getBoundingClientRect();
    const m = menuRef.current?.getBoundingClientRect();
    if (!t) return;
    const width = m?.width ?? 180;
    const height = m?.height ?? 0;
    let left = align === "end" ? t.right - width : t.left;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    let top = t.bottom + 4;
    if (top + height > window.innerHeight - 8) top = Math.max(8, t.top - height - 4);
    setPos({ top, left });
  }, [align, open]);

  useEffect(() => {
    if (!open) return;
    const list = () =>
      Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    requestAnimationFrame(() => list()[0]?.focus());
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(true);
        return;
      }
      if (e.key === "Tab") {
        close(false);
        return;
      }
      const all = list();
      if (all.length === 0) return;
      const idx = all.indexOf(document.activeElement as HTMLButtonElement);
      let next = -1;
      if (e.key === "ArrowDown") next = idx < 0 ? 0 : (idx + 1) % all.length;
      else if (e.key === "ArrowUp") next = idx <= 0 ? all.length - 1 : idx - 1;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = all.length - 1;
      if (next >= 0) {
        e.preventDefault();
        all[next]?.focus();
      }
    };
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      close(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [close, open]);

  return (
    <>
      <button
        {...triggerProps}
        ref={triggerRef}
        type="button"
        className={`${triggerClassName} ${open ? "is-active" : ""}`}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title={triggerTitle ?? label}
        onClick={(e) => {
          e.stopPropagation();
          setPos(null);
          setOpen((v) => !v);
        }}
      >
        {trigger}
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="tree-context-menu action-menu"
          role="menu"
          aria-label={label}
          style={pos ? { top: pos.top, left: pos.left } : { top: -9999, left: -9999 }}
        >
          {items.map((item) => (
            <React.Fragment key={item.key}>
              {item.separatorBefore ? <div className="tree-context-sep" role="separator" /> : null}
              <button
                type="button"
                role="menuitem"
                className={`tree-context-item ${item.danger ? "danger" : ""}`}
                disabled={item.disabled}
                title={item.title}
                onClick={() => {
                  close(true);
                  item.onSelect();
                }}
              >
                {item.icon ? <span className="action-menu-icon">{item.icon}</span> : null}
                <span className="action-menu-label">{item.label}</span>
                {item.hint ? <span className="action-menu-hint">{item.hint}</span> : null}
              </button>
            </React.Fragment>
          ))}
        </div>
      ) : null}
    </>
  );
}
