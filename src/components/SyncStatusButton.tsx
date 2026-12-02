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
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return `${Math.floor(hour / 24)} 天前`;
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
    label = repo.hasRemote ? "正在同步…" : "正在刷新…";
    hint = repo.hasRemote ? "正在从云端拉取最新正式版" : "正在重新读取本地文件";
  } else if (!repo.isGitRepo) {
    Icon = HardDrive;
    label = "本地文件夹";
    hint = "未启用 Git，仅读取本地文件。点击刷新目录与 Agent 会话";
  } else if (!repo.hasRemote) {
    Icon = HardDrive;
    label = "仅本地，未连接云端";
    hint = "此仓库没有配置远端。点击刷新目录与 Agent 会话";
  } else if (!lastSync.fetched && lastSync.syncedAt && lastSync.message.startsWith("同步远端失败")) {
    tone = "danger";
    Icon = CloudAlert;
    label = "同步失败，点击重试";
    hint = lastSync.message;
  } else if (lastSync.fetched) {
    tone = repo.mainDirty ? "warn" : "ok";
    Icon = repo.mainDirty ? CloudAlert : CloudCheck;
    label = ago ? `已同步 · ${ago}` : "已同步";
    hint = `${lastSync.message}${repo.mainDirty ? "\n主目录有未提交的改动，未被覆盖" : ""}\n点击立即同步`;
  } else {
    Icon = RefreshCw;
    label = "等待同步";
    hint = "点击从云端拉取最新正式版";
  }

  return (
    <button
      type="button"
      className={`sync-status tone-${tone}`}
      onClick={onSync}
      disabled={syncing}
      aria-busy={syncing}
      title={hint}
      aria-label={`${label}。${hint.replace(/\n/g, "，")}`}
    >
      <Icon size={13} className={syncing ? "icon-spin" : undefined} aria-hidden="true" />
      <span className="sync-status-label">{label}</span>
      {!syncing ? <RefreshCw size={11} className="sync-status-action" aria-hidden="true" /> : null}
    </button>
  );
}
