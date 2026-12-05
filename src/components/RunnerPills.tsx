import React, { useState } from "react";
import { getRunnerIcon } from "../lib/codeIcons";

export interface RunnerOption<T extends string> {
  id: T;
  label: string;
  available: boolean;
  path?: string;
}

/** How to get a missing assistant (L4). Shown on hover and when its chip is clicked. */
export const RUNNER_INSTALL_HINT: Record<string, string> = {
  agy: "先安装 agy 命令行工具，确保终端里能运行 agy",
  claude: "在终端运行 npm i -g @anthropic-ai/claude-code",
  codex: "在终端运行 npm i -g @openai/codex",
  gemini: "在终端运行 npm i -g @google/gemini-cli",
};

export function missingRunnerHint(id: string, label: string): string {
  const how = RUNNER_INSTALL_HINT[id] ?? `先安装 ${label}`;
  return `本机未检测到 ${id === "gemini" ? "gemini CLI" : label}。${how}，然后重启 Iris。`;
}

interface RunnerPillsProps<T extends string> {
  options: RunnerOption<T>[];
  selected: T | null | undefined;
  onSelect: (id: T) => void;
  ariaLabel: string;
  className?: string;
}

/**
 * Assistant picker chips. Missing assistants stay focusable and hoverable (aria-disabled
 * instead of disabled, so WebKit still shows the tooltip) and explain how to install them.
 */
export function RunnerPills<T extends string>({ options, selected, onSelect, ariaLabel, className }: RunnerPillsProps<T>) {
  const [hintFor, setHintFor] = useState<T | null>(null);
  const hinted = options.find((o) => o.id === hintFor && !o.available);
  return (
    <>
      <div className={`runner-pills ${className ?? ""}`} role="radiogroup" aria-label={ariaLabel}>
        {options.map((r) => {
          const RunnerIcon = getRunnerIcon(r.id);
          return (
            <button
              key={r.id}
              type="button"
              role="radio"
              aria-checked={selected === r.id}
              aria-disabled={!r.available || undefined}
              className={`runner-pill ${selected === r.id ? "active" : ""} ${!r.available ? "unavail" : ""}`}
              onClick={() => {
                if (!r.available) {
                  setHintFor((cur) => (cur === r.id ? null : r.id));
                  return;
                }
                setHintFor(null);
                onSelect(r.id);
              }}
              title={r.available ? `${r.label}${r.path ? ` (${r.path})` : ""}` : missingRunnerHint(r.id, r.label)}
            >
              <RunnerIcon size={12.5} strokeWidth={1.9} aria-hidden="true" />
              {r.label}
            </button>
          );
        })}
      </div>
      {hinted ? (
        <div className="runner-install-hint" role="status">
          {missingRunnerHint(hinted.id, hinted.label)}
        </div>
      ) : null}
    </>
  );
}
