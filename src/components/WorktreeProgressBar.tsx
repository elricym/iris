import { getLocale, tr, useLocale } from "../i18n";
import React from "react";
import type { LifecycleStep } from "../mygo";

export type ProgressTone = "accent" | "success" | "warning" | "agent" | "danger";

interface WorktreeProgressBarProps {
  steps: LifecycleStep[];
  percent: number;
  stageLabel: string;
  statusSummary: string;
  tone?: ProgressTone;
  isAgentRunning?: boolean;
}

export const WorktreeProgressBar = React.memo(function WorktreeProgressBar({
  steps,
  percent,
  stageLabel,
  statusSummary,
  tone = "accent",
  isAgentRunning = false,
}: WorktreeProgressBarProps) {
  useLocale();
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const stepTooltip =
    steps.length > 0
      ? `${statusSummary}\n${steps
          .map((s) => {
            const mark =
              s.state === "done"
                ? "✓"
                : s.state === "active"
                ? "●"
                : s.state === "warning"
                ? "!"
                : s.state === "closed"
                ? "×"
                : "○";
            return `${mark} ${s.label}${s.detail ? ` (${s.detail})` : ""}`;
          })
          .join(" → ")}`
      : statusSummary;

  // Stages read better as a few steps than as a percentage (M3); the bar is only a fallback.
  return (
    <span className={`wt-progress tone-${tone}`} title={stepTooltip}>
      <span className="wt-progress-head">
        <span className="wt-progress-label">
          {isAgentRunning ? <span className="pulse-dot" aria-hidden="true" /> : null}
          <span>{stageLabel}</span>
        </span>
      </span>

      {steps.length > 0 ? (
        <span
          className={`wt-steps ${isAgentRunning ? "is-running" : ""}`}
          role="img"
          aria-label={tr("草稿进度：{0} · {1}", steps.map((s) => s.label).join(getLocale() === "en" ? ", " : "、"), statusSummary)}
        >
          {steps.map((s, i) => (
            <span key={`${s.label}-${i}`} className={`wt-step is-${s.state}`} />
          ))}
        </span>
      ) : (
        <span
          className={`wt-bar-track ${isAgentRunning ? "is-running" : ""}`}
          role="progressbar"
          aria-label={tr("草稿进度")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={clamped}
          aria-valuetext={statusSummary}
        >
          <span className="wt-bar-fill" style={{ width: `${clamped}%` }} />
        </span>
      )}
    </span>
  );
});
