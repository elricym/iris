import React from "react";
import type { LifecycleStep } from "../mygo";

export type ProgressTone = "accent" | "success" | "warning" | "agent" | "danger";

interface WorktreeProgressBarProps {
  steps: LifecycleStep[];
  percent: number;
  stageLabel: string;
  stageDetail?: string;
  statusSummary: string;
  tone?: ProgressTone;
  isAgentRunning?: boolean;
}

export const WorktreeProgressBar = React.memo(function WorktreeProgressBar({
  steps,
  percent,
  stageLabel,
  stageDetail = "",
  statusSummary,
  tone = "accent",
  isAgentRunning = false,
}: WorktreeProgressBarProps) {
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

  return (
    <div className={`wt-progress tone-${tone}`} title={stepTooltip}>
      <div className="wt-progress-head">
        <span className="wt-progress-label">
          {isAgentRunning ? <span className="pulse-dot" aria-hidden="true" /> : null}
          <span>{stageLabel}</span>
          {stageDetail ? <span className="wt-progress-detail">· {stageDetail}</span> : null}
        </span>
        <span className="wt-progress-pct" aria-hidden="true">
          {clamped}%
        </span>
      </div>

      <div
        className={`wt-bar-track ${isAgentRunning ? "is-running" : ""}`}
        role="progressbar"
        aria-label="Worktree 生命周期进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clamped}
        aria-valuetext={`${clamped}% · ${statusSummary}`}
      >
        <div className="wt-bar-fill" style={{ width: `${clamped}%` }} />
      </div>
    </div>
  );
});
