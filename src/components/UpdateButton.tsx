import { tr } from "../i18n";
import React from "react";
import { AlertCircle, ArrowUpCircle, RefreshCw, RotateCw } from "lucide-react";
import type { State as UpdateState } from "../mygo";

interface UpdateButtonProps {
  state: UpdateState | null;
  relaunching?: boolean;
  /** Short labels only — for the sidebar status bar or a crowded top bar. */
  compact?: boolean;
  onDownload: () => void;
  onRelaunch: () => void;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function toTag(version?: string): string {
  if (!version) return "";
  return version.startsWith("v") ? version : `v${version}`;
}

export function UpdateButton({
  state,
  relaunching = false,
  compact = false,
  onDownload,
  onRelaunch,
}: UpdateButtonProps) {
  if (!state) return null;

  const { status, currentVersion, latestVersion, downloadedBytes, totalBytes, progress, error } = state;
  const versionTag = toTag(latestVersion) || tr("新版本");
  const currentTag = toTag(currentVersion);
  const base = `btn update-btn ${compact ? "update-btn-compact" : ""}`;

  const labels = (wide: string, narrow: string) => (
    <>
      <span className="update-btn-label-wide">{wide}</span>
      <span className="update-btn-label-narrow">{narrow}</span>
    </>
  );

  if (status === "available" && latestVersion) {
    const title = tr("Iris {0} 已发布{1}。选择此项将下载更新，完成后自动保存草稿并重启。", versionTag, currentTag ? tr("（当前版本：{0}）", currentTag) : "");
    return (
      <button type="button" className={`${base} update-btn-available`} onClick={onDownload} title={title} aria-label={title}>
        <ArrowUpCircle size={13} aria-hidden="true" />
        {labels(tr("更新到 {0}", versionTag), tr("更新"))}
      </button>
    );
  }

  if (status === "downloading") {
    const pct = Math.max(0, Math.min(100, Math.round((progress ?? 0) * 100)));
    const dlText = formatBytes(downloadedBytes);
    const totalText = formatBytes(totalBytes);
    const sizeHint = dlText && totalText ? ` (${dlText} / ${totalText})` : "";
    const title = tr("正在下载 Iris {0}{1}", versionTag, sizeHint);
    return (
      <button
        type="button"
        className={`${base} update-btn-downloading`}
        disabled
        title={title}
        aria-label={title}
        aria-busy="true"
      >
        <RefreshCw size={13} className="icon-spin" aria-hidden="true" />
        {labels(tr("下载中 {0}%", pct), `${pct}%`)}
        <span
          className="update-btn-progress"
          aria-hidden="true"
          style={{ transform: `scaleX(${Math.max(0.04, pct / 100)})` }}
        />
      </button>
    );
  }

  if (status === "ready") {
    const title = tr("Iris {0} 已下载。可保存草稿并重启以安装更新，或在下次退出时自动安装。", versionTag);
    return (
      <button
        type="button"
        className={`${base} update-btn-ready`}
        onClick={onRelaunch}
        disabled={relaunching}
        title={title}
        aria-label={title}
      >
        <RotateCw size={13} className={relaunching ? "icon-spin" : undefined} aria-hidden="true" />
        {relaunching ? labels(tr("正在重启…"), tr("正在重启…")) : labels(tr("重启以完成更新"), tr("重启并更新"))}
      </button>
    );
  }

  if (status === "error" && latestVersion) {
    const title = tr("下载 Iris {0} 失败：{1}。请重试。", versionTag, error || tr("请检查网络连接"));
    return (
      <button type="button" className={`${base} update-btn-error`} onClick={onDownload} title={title} aria-label={title}>
        <AlertCircle size={13} aria-hidden="true" />
        {labels(tr("更新失败，重试"), tr("重试"))}
      </button>
    );
  }

  return null;
}
