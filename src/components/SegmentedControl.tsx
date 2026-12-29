import React, { useId } from "react";

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
  title?: string;
}

interface SegmentedControlProps<T extends string> {
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  /** Visible heading rendered above the control (used in settings lists). */
  label?: string;
  /** Accessible name when no visible label is shown (e.g. inline filter bars). */
  ariaLabel?: string;
  className?: string;
  rowClassName?: string;
}

/**
 * Shared accessible segmented control (role="radiogroup", roving tabIndex, arrow/Home/End keys).
 * Used for 2–5 short instant-effect options across SettingsMenu, WorktreeStatusPage, and AnnotationPanel.
 */
export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  label,
  ariaLabel,
  className,
  rowClassName,
}: SegmentedControlProps<T>) {
  const labelId = useId();
  const enabled = options.filter((o) => !o.disabled);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (enabled.length === 0) return;
    const idx = Math.max(
      0,
      enabled.findIndex((o) => o.value === value)
    );
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (idx + 1) % enabled.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (idx - 1 + enabled.length) % enabled.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = enabled.length - 1;
    if (next < 0) return;
    e.preventDefault();
    const target = enabled[next]!;
    const group = e.currentTarget;
    onChange(target.value);
    requestAnimationFrame(() =>
      group.querySelector<HTMLButtonElement>(`[data-value="${CSS.escape(target.value)}"]`)?.focus()
    );
  };

  const control = (
    <div
      className={`segmented-control${className ? ` ${className}` : ""}`}
      role="radiogroup"
      aria-labelledby={label ? labelId : undefined}
      aria-label={label ? undefined : ariaLabel}
      onKeyDown={handleKeyDown}
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          data-value={o.value}
          tabIndex={value === o.value ? 0 : -1}
          aria-checked={value === o.value}
          className={`seg-btn ${value === o.value ? "active" : ""}`}
          disabled={o.disabled}
          title={o.title}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );

  if (!label) return control;

  return (
    <div className={rowClassName ?? "settings-row"}>
      <span className="settings-label" id={labelId}>
        {label}
      </span>
      {control}
    </div>
  );
}
