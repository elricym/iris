import React, { useEffect, useRef } from "react";
import { ChevronRight } from "lucide-react";

export interface SidebarSectionProps {
  /** Id of the collapsible body. */
  bodyId: string;
  /** Accessible name of the section. */
  label: string;
  title: React.ReactNode;
  /** Tooltip of the title. */
  hint?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Always visible after the title: a count, or a status that needs attention. */
  meta?: React.ReactNode;
  /** At most two icon buttons, shown on hover, focus, or while their menu is open. */
  actions?: React.ReactNode;
  className?: string;
  headerClassName?: string;
  /** Extra attributes for the section element. */
  sectionProps?: Record<string, string>;
  children?: React.ReactNode;
}

/** The one header every collapsible sidebar section uses. The body stays mounted while closed. */
export function SidebarSection({
  bodyId,
  label,
  title,
  hint,
  open,
  onOpenChange,
  meta,
  actions,
  className = "",
  headerClassName = "",
  sectionProps,
  children,
}: SidebarSectionProps) {
  // Toggling can resize the area around the header; keep the one just clicked in view.
  const headerRef = useRef<HTMLDivElement | null>(null);
  const toggledRef = useRef(false);
  useEffect(() => {
    if (!toggledRef.current) return;
    toggledRef.current = false;
    headerRef.current?.scrollIntoView({ block: "nearest" });
  }, [open]);

  return (
    <section className={`nav-section side-section ${open ? "is-open" : ""} ${className}`} aria-label={label} {...sectionProps}>
      <div ref={headerRef} className={`side-section-header ${headerClassName}`}>
        <button
          type="button"
          className="side-section-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          title={hint}
          onClick={() => {
            toggledRef.current = true;
            onOpenChange(!open);
          }}
        >
          <ChevronRight size={12} className={`tree-chevron ${open ? "open" : ""}`} aria-hidden="true" />
          <span className="nav-item-label">{title}</span>
        </button>
        {meta}
        {actions ? <div className="side-section-actions">{actions}</div> : null}
      </div>
      <div id={bodyId} className="side-section-body" hidden={!open}>
        {children}
      </div>
    </section>
  );
}
