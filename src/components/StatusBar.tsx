import React from "react";
import { FileDiff, FolderOpen, GitBranch, GitCommitHorizontal } from "lucide-react";
import { tr, useLocale } from "../i18n";
import { FadeText } from "./FadeText";

export interface StatusContext {
  kind: "main" | "draft" | "external" | "folder";
  label: string;
  hint: string;
  /** Opens the draft overview; a plain folder has none. */
  onOpen?: () => void;
}

interface StatusBarProps {
  /** Settings and sync, always first. */
  leading: React.ReactNode;
  context: StatusContext;
  changeCount: number;
  onOpenChanges: () => void;
  unpushedCount: number;
  onOpenUnpushed: () => void;
  pullRequest?: { number: number; hint: string; onOpen: () => void };
  /** Only while there is something to say: a saved document says nothing. */
  saveLabel?: string;
  runningCount: number;
  onOpenRunning: () => void;
  importing: boolean;
  onOpenImport: () => void;
  /** The open document's length and file type. */
  stats?: React.ReactNode;
  /** The app update, last. */
  trailing?: React.ReactNode;
}

/**
 * The window's bottom bar: where you are and what is going on. Actions on the
 * document stay in the top bar. Items show up only when they have news, and
 * numbers always carry their unit.
 */
export function StatusBar({
  leading,
  context,
  changeCount,
  onOpenChanges,
  unpushedCount,
  onOpenUnpushed,
  pullRequest,
  saveLabel,
  runningCount,
  onOpenRunning,
  importing,
  onOpenImport,
  stats,
  trailing,
}: StatusBarProps) {
  useLocale();
  const ContextIcon = context.kind === "folder" ? FolderOpen : GitBranch;
  const contextBody = (
    <>
      <ContextIcon size={12} aria-hidden="true" />
      <span className="status-label">{context.label}</span>
    </>
  );
  return (
    <footer className="status-bar" aria-label={tr("状态栏")}>
      {leading}
      {context.onOpen ? (
        <button
          type="button"
          className={`status-item status-context is-${context.kind}`}
          data-tip={context.hint}
          onClick={context.onOpen}
        >
          {contextBody}
        </button>
      ) : (
        <span className={`status-item status-context is-${context.kind}`} data-tip={context.hint}>
          {contextBody}
        </span>
      )}
      {changeCount > 0 ? (
        <button type="button" className="status-item" data-tip={tr("查看变更")} onClick={onOpenChanges}>
          <FileDiff size={12} aria-hidden="true" />
          {tr("{0} 个变更", changeCount)}
        </button>
      ) : null}
      {unpushedCount > 0 ? (
        <button type="button" className="status-item" data-tip={tr("推送…")} onClick={onOpenUnpushed}>
          <GitCommitHorizontal size={12} aria-hidden="true" />
          {tr("{0} 个提交待推送", unpushedCount)}
        </button>
      ) : null}
      {pullRequest ? (
        <button type="button" className="status-item" data-tip={pullRequest.hint} onClick={pullRequest.onOpen}>
          PR #{pullRequest.number}
        </button>
      ) : null}
      <span className="status-spacer" />
      {/* One live region that stays mounted, so changes are announced. */}
      <span className="status-save" role="status"><FadeText text={saveLabel ?? ""} /></span>
      {importing ? (
        <button type="button" className="status-item" data-tip={tr("查看资料导入进度")} onClick={onOpenImport}>
          <span className="pulse-dot" aria-hidden="true" />
          {tr("正在整理资料")}
        </button>
      ) : null}
      {runningCount > 0 ? (
        <button type="button" className="status-item" data-tip={tr("查看 AI 编辑进度")} onClick={onOpenRunning}>
          <span className="pulse-dot" aria-hidden="true" />
          {tr("{0} 个任务运行中", runningCount)}
        </button>
      ) : null}
      {stats}
      {trailing}
    </footer>
  );
}
