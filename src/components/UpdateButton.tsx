import React from "react";
import { AlertCircle, ArrowUpCircle, RefreshCw, RotateCw } from "lucide-react";
import type { State as UpdateState } from "../mygo";

interface UpdateButtonProps {
  state: UpdateState | null;
  relaunching?: boolean;
  onDownload: () => void;
  onRelaunch: () => void;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function UpdateButton({
  state,
  relaunching = false,
  onDownload,
  onRelaunch,
}: UpdateButtonProps) {
  if (!state) return null;

  const { status, currentVersion, latestVersion, downloadedBytes, totalBytes, progress, error } = state;

  if (status === "available" && latestVersion) {
    const versionTag = latestVersion.startsWith("v") ? latestVersion : `v${latestVersion}`;
    const currentTag = currentVersion
      ? currentVersion.startsWith("v")
        ? currentVersion
        : `v${currentVersion}`
      : "";
    const title = currentTag
      ? `发现 Iris ${versionTag}（当前 ${currentTag}），点击后台下载更新`
      : `发现 Iris ${versionTag}，点击后台下载更新`;

    return (
      <button
        type="button"
        className="btn update-btn update-btn-available"
        onClick={onDownload}
        title={title}
        aria-label={title}
      >
        <ArrowUpCircle size={13} aria-hidden="true" />
        <span className="update-btn-label-wide">更新 {versionTag}</span>
        <span className="update-btn-label-narrow">新版</span>
      </button>
    );
  }

  if (status === "downloading") {
    const pct = Math.max(0, Math.min(100, Math.round((progress ?? 0) * 100)));
    const dlText = formatBytes(downloadedBytes);
    const totalText = formatBytes(totalBytes);
    const sizeHint = dlText && totalText ? `（${dlText} / ${totalText}）` : "";
    const versionTag = latestVersion
      ? latestVersion.startsWith("v")
        ? latestVersion
        : `v${latestVersion}`
      : "新版本";
    const title = `正在后台下载 Iris ${versionTag}${sizeHint}`;

    return (
      <button
        type="button"
        className="btn update-btn update-btn-downloading"
        disabled
        title={title}
        aria-label={title}
        aria-busy="true"
      >
        <RefreshCw size={13} className="icon-spin" aria-hidden="true" />
        <span className="update-btn-label-wide">下载中 {pct}%</span>
        <span className="update-btn-label-narrow">{pct}%</span>
        <span
          className="update-btn-progress"
          aria-hidden="true"
          style={{ transform: `scaleX(${Math.max(0.04, pct / 100)})` }}
        />
      </button>
    );
  }

  if (status === "ready") {
    const versionTag = latestVersion
      ? latestVersion.startsWith("v")
        ? latestVersion
        : `v${latestVersion}`
      : "新版本";
    const title = `Iris ${versionTag} 已下载完成，点击保存草稿并重启生效`;

    return (
      <button
        type="button"
        className="btn update-btn update-btn-ready"
        onClick={onRelaunch}
        disabled={relaunching}
        title={title}
        aria-label={title}
      >
        <RotateCw size={13} className={relaunching ? "icon-spin" : undefined} aria-hidden="true" />
        <span className="update-btn-label-wide">{relaunching ? "正在重启…" : "重启更新"}</span>
        <span className="update-btn-label-narrow">{relaunching ? "重启中" : "重启"}</span>
      </button>
    );
  }

  if (status === "error" && latestVersion) {
    const versionTag = latestVersion.startsWith("v") ? latestVersion : `v${latestVersion}`;
    const title = `下载 Iris ${versionTag} 失败：${error || "请检查网络连接"}，点击重试`;

    return (
      <button
        type="button"
        className="btn update-btn update-btn-error"
        onClick={onDownload}
        title={title}
        aria-label={title}
      >
        <AlertCircle size={13} aria-hidden="true" />
        <span className="update-btn-label-wide">重试更新</span>
        <span className="update-btn-label-narrow">重试</span>
      </button>
    );
  }

  return null;
}
