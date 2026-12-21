import { tr } from "../i18n";
import React, { useEffect, useState } from "react";
import { CloudAlert, CloudCheck, HardDrive, RefreshCw } from "lucide-react";
import type { RepoInfo } from "../mygo";

interface SyncStatusButtonProps {
  repo: RepoInfo;
  syncing: boolean;
  onSync: () => void;
}

function formatAgo(iso: string, now: number): string {
  const ts = Date.parse(iso);
  if (!iso || Number.isNaN(ts)) return "";
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 60) return tr("刚刚");
  const min = Math.floor(sec / 60);
  if (min < 60) return tr("{0} 分钟前", min);
  const hour = Math.floor(min / 60);
  if (hour < 24) return tr("{0} 小时前", hour);
  return tr("{0} 天前", Math.floor(hour / 24));
}

type Tone = "neutral" | "ok" | "warn" | "danger";

/**
 * The one and only "sync / refresh" control. It doubles as the status readout,
 * so users never have to guess which of several refresh icons does what.
 */
export function SyncStatusButton({ repo, syncing, onSync }: SyncStatusButtonProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const { lastSync } = repo;
  const ago = formatAgo(lastSync.syncedAt, now);

  let tone: Tone = "neutral";
  let Icon = RefreshCw;
  let label: string;
  let hint: string;

  if (syncing) {
    label = repo.hasRemote ? tr("正在同步…") : tr("正在刷新…");
    hint = repo.hasRemote ? tr("正在从云端拉取最新正式版") : tr("正在重新读取本地文件");
  } else if (!repo.isGitRepo) {
    Icon = HardDrive;
    label = tr("本地文件夹");
    hint = tr("未启用 Git，仅读取本地文件。点击刷新目录与对话");
  } else if (!repo.hasRemote) {
    Icon = HardDrive;
    label = tr("仅本地，未连接云端");
    hint = tr("此仓库没有配置远端。点击刷新目录与对话");
  } else if (lastSync.failed) {
    tone = "danger";
    Icon = CloudAlert;
    label = tr("同步失败，点击重试");
    hint = lastSync.message;
  } else if (lastSync.fetched) {
    tone = repo.mainDirty ? "warn" : "ok";
    Icon = repo.mainDirty ? CloudAlert : CloudCheck;
    label = ago ? tr("已同步 · {0}", ago) : tr("已同步");
    hint = tr("{0}{1}\n点击立即同步", lastSync.message, repo.mainDirty ? tr("\n主目录有未提交的改动，未被覆盖") : "");
  } else {
    Icon = RefreshCw;
    label = tr("等待同步");
    hint = tr("点击从云端拉取最新正式版");
  }

  return (
    <button
      type="button"
      className={`sync-status tone-${tone}`}
      onClick={onSync}
      disabled={syncing}
      aria-busy={syncing}
      title={hint}
      aria-label={`${label} · ${hint.replace(/\n/g, " · ")}`}
    >
      <Icon size={13} className={syncing ? "icon-spin" : undefined} aria-hidden="true" />
      <span className="sync-status-label">{label}</span>
      {!syncing ? <RefreshCw size={11} className="sync-status-action" aria-hidden="true" /> : null}
    </button>
  );
}
