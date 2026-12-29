import React from "react";
import type { LifecycleStep } from "../mygo";
import { AgentLoader } from "./AgentLoader";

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
          {isAgentRunning ? <AgentLoader state="working" size={14} surfaceVar="--bg-elevated" /> : null}
          <span>{stageLabel}</span>
        </span>
      </span>

      {steps.length > 0 ? (
        <span
          className={`wt-steps ${isAgentRunning ? "is-running" : ""}`}
          role="img"
          aria-label={`草稿进度：${steps.map((s) => s.label).join("、")} · ${statusSummary}`}
        >
          {steps.map((s, i) => (
            <span key={`${s.label}-${i}`} className={`wt-step is-${s.state}`} />
          ))}
        </span>
      ) : (
        <span
          className={`wt-bar-track ${isAgentRunning ? "is-running" : ""}`}
          role="progressbar"
          aria-label="草稿进度"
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
