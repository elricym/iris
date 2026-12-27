import React from "react";
import { ChevronRight } from "lucide-react";

export interface SidebarSectionProps {
  /** Id of the collapsible body. */
  bodyId: string;
  /** Accessible name of the section. */
  label: string;
  title: string;
  /** What the title is about, quieter: a draft's name, a workspace. */
  detail?: string;
  /** Tooltip of the title. */
  hint?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The title opens a page of its own, so only the chevron folds the section. */
  page?: {
    active: boolean;
    onOpen: () => void;
    toggleLabel: string;
    /** Stands in for the chevron while there is nothing to fold. */
    emptyIcon?: React.ReactNode;
  };
  /** Always visible after the title: a count, or a status that needs attention. */
  meta?: React.ReactNode;
  /** At most two icon buttons, shown on hover, focus, or while their menu is open. */
  actions?: React.ReactNode;
  headerClassName?: string;
  /** Extra attributes for the section element. */
  sectionProps?: Record<string, string>;
  children?: React.ReactNode;
}

/** Indents a sidebar row. style.css turns the depth into the one grid all sections share. */
export const rowDepth = (depth: number) => ({ "--depth": depth }) as React.CSSProperties;

/** The one header every collapsible sidebar section uses. The body stays mounted while closed. */
export function SidebarSection({
  bodyId,
  label,
  title,
  detail,
  hint,
  open,
  onOpenChange,
  page,
  meta,
  actions,
  headerClassName = "",
  sectionProps,
  children,
}: SidebarSectionProps) {
  const chevron = <ChevronRight size={12} className={`tree-chevron ${open ? "open" : ""}`} aria-hidden="true" />;
  const name = (
    <span className="nav-item-label">
      {title}
      {detail ? <span className="side-section-detail"> · {detail}</span> : null}
    </span>
  );
  const toggle = { "aria-expanded": open, "aria-controls": bodyId, onClick: () => onOpenChange(!open) };
  return (
    <section className="nav-section side-section" aria-label={label} {...sectionProps}>
      <div className={`side-section-header ${page?.active ? "is-active" : ""} ${headerClassName}`}>
        {page ? (
          <>
            {page.emptyIcon ? (
              <span className="side-section-twisty" aria-hidden="true">{page.emptyIcon}</span>
            ) : (
              <button type="button" className="side-section-twisty" aria-label={page.toggleLabel} title={page.toggleLabel} {...toggle}>
                {chevron}
              </button>
            )}
            <button
              type="button"
              className="side-section-title"
              aria-current={page.active ? "page" : undefined}
              title={hint}
              onClick={page.onOpen}
            >
              {name}
            </button>
          </>
        ) : (
          <button type="button" className="side-section-toggle" title={hint} {...toggle}>
            {chevron}
            {name}
          </button>
        )}
        {meta}
        {actions ? <div className="side-section-actions">{actions}</div> : null}
      </div>
      <div id={bodyId} className="side-section-body" hidden={!open}>
        {children}
      </div>
    </section>
  );
}
