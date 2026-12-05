import React from "react";
import { PHASE_STEP_LABELS, type StepState } from "../lib/draftStatus";

export type ProgressTone = "accent" | "success" | "warning" | "agent" | "danger";

interface WorktreeProgressBarProps {
  /** Four segments: 编辑 → 合并 → 已合并 → 清理 (see phaseSteps in lib/draftStatus). */
  steps: StepState[];
  stageLabel: string;
  stageDetail?: string;
  statusSummary: string;
  tone?: ProgressTone;
  isAgentRunning?: boolean;
}

const STEP_WORD: Record<StepState, string> = {
  done: "已完成",
  active: "进行中",
  warning: "需要处理",
  todo: "未开始",
  muted: "跳过",
};

/** Status label plus a four-segment stage indicator (replaces the old percentage bar). */
export const WorktreeProgressBar = React.memo(function WorktreeProgressBar({
  steps,
  stageLabel,
  stageDetail = "",
  statusSummary,
  tone = "accent",
  isAgentRunning = false,
}: WorktreeProgressBarProps) {
  const stepText = steps.map((s, i) => `${PHASE_STEP_LABELS[i]}：${STEP_WORD[s]}`).join("，");
  return (
    <div className={`wt-progress tone-${tone}`} title={statusSummary ? `${statusSummary}\n${stepText}` : stepText}>
      <div className="wt-progress-head">
        <span className="wt-progress-label">
          {isAgentRunning ? <span className="pulse-dot" aria-hidden="true" /> : null}
          <span>{stageLabel}</span>
          {stageDetail ? <span className="wt-progress-detail">· {stageDetail}</span> : null}
        </span>
      </div>
      <ol className={`wt-stepper ${isAgentRunning ? "is-running" : ""}`} aria-label={`阶段：${stepText}`}>
        {steps.map((s, i) => (
          <li key={PHASE_STEP_LABELS[i]} className={`wt-step is-${s}`} />
        ))}
      </ol>
    </div>
  );
});
