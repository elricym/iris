import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { FolderPlus, KeyRound, Plug, RefreshCw, Unplug } from "lucide-react";
import { AppService, type AuthInfo, type GDriveOAuthClientStatus, type GDriveSidebarState, type Warning } from "../mygo";
import type { Notify } from "../lib/notify";
import { syncStatusText } from "../lib/notionTree";
import { LatestRequest, runLatest } from "../lib/sourceSearch";
import { isSourceConnected } from "./NotionSettings";

export const GDRIVE = "gdrive";

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

interface GDriveSettingsProps {
  open: boolean;
  status: AuthInfo | null;
  onStatusChange: (status: AuthInfo) => void;
  sidebar: GDriveSidebarState | null;
  onSyncNow: () => void;
  onPickFiles: () => void;
  onOpenPicker: () => void;
  onNotify: Notify;
}

/**
 * Google Drive connection and sync settings:
 *  - Default zero-config Desktop OnePick flow (drive.file, no CASA audit needed)
 *  - Optional workspace-wide read-only OAuth flow (drive.readonly)
 *  - Optional custom Desktop credentials.json / Client ID override
 *  - Background Changes API sync status, manual sync, and remote token revocation
 */
export function GDriveSettings({
  open,
  status,
  onStatusChange,
  sidebar,
  onSyncNow,
  onPickFiles,
  onOpenPicker,
  onNotify,
}: GDriveSettingsProps) {
  useLocale();
  const statusReq = useRef(new LatestRequest()).current;
  const [checking, setChecking] = useState(false);
  const [clientStatus, setClientStatus] = useState<GDriveOAuthClientStatus | null>(null);

  const refreshStatus = useCallback(async () => {
    setChecking(true);
    const outcome = await runLatest(statusReq, async (signal) => {
      const [auth, client] = await Promise.all([
        AppService.getSourceAuthStatus.with({ signal })(GDRIVE),
        AppService.getGDriveOAuthClientStatus.with({ signal })().catch(() => null),
      ]);
      return { auth, client };
    });
    if (outcome.status === "stale") return;
    setChecking(false);
    if (outcome.status === "ok") {
      onStatusChange(outcome.value.auth);
      if (outcome.value.client) setClientStatus(outcome.value.client);
    } else {
      onStatusChange({ provider: GDRIVE, state: "error", detail: errorText(outcome.error) });
    }
  }, [onStatusChange, statusReq]);

  useEffect(() => {
    if (open) void refreshStatus();
    else {
      statusReq.invalidate();
      setChecking(false);
    }
    return () => statusReq.invalidate();
  }, [open, refreshStatus, statusReq]);

  const connected = isSourceConnected(status);
  return (
    <div className="src-dialog-body">
      {status === null && checking ? (
        <div className="src-empty" role="status">
          <RefreshCw size={14} className="icon-spin" aria-hidden="true" />
          {tr("正在检查连接…")}
        </div>
      ) : connected && status ? (
        <GDriveConnectedView
          open={open}
          status={status}
          sidebar={sidebar}
          clientStatus={clientStatus}
          onClientStatusChange={setClientStatus}
          onSyncNow={onSyncNow}
          onPickFiles={onPickFiles}
          onOpenPicker={onOpenPicker}
          onStatusChange={onStatusChange}
          onRefreshStatus={refreshStatus}
          onNotify={onNotify}
        />
      ) : (
        <GDriveConnectPanel
          open={open}
          status={status}
          clientStatus={clientStatus}
          onClientStatusChange={setClientStatus}
          onStatusChange={onStatusChange}
          onConnectedReadonly={onOpenPicker}
          onNotify={onNotify}
        />
      )}
    </div>
  );
}

interface GDriveConnectPanelProps {
  open: boolean;
  status: AuthInfo | null;
  clientStatus: GDriveOAuthClientStatus | null;
  onClientStatusChange: (next: GDriveOAuthClientStatus) => void;
  onStatusChange: (status: AuthInfo) => void;
  onConnectedReadonly: () => void;
  onNotify: Notify;
}

function GDriveConnectPanel({
  open,
  status,
  clientStatus,
  onClientStatusChange,
  onStatusChange,
  onConnectedReadonly,
  onNotify,
}: GDriveConnectPanelProps) {
  useLocale();
  const [phase, setPhase] = useState<"idle" | "picker" | "readonly">("idle");
  const [error, setError] = useState("");
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const connectReq = useRef(new LatestRequest()).current;

  const abandonConnect = useCallback(() => {
    if (phaseRef.current !== "idle") void AppService.cancelSourceAuth(GDRIVE).catch(() => {});
    connectReq.invalidate();
  }, [connectReq]);

  useEffect(() => {
    if (open) return;
    abandonConnect();
    setError("");
    setPhase("idle");
  }, [open, abandonConnect]);
  useEffect(() => () => abandonConnect(), [abandonConnect]);

  const startConnect = async (mode: "google-picker" | "google-oauth") => {
    setError("");
    setPhase(mode === "google-picker" ? "picker" : "readonly");
    const outcome = await runLatest(connectReq, (signal) => AppService.connectSource.with({ signal })(GDRIVE, mode, ""));
    if (outcome.status === "stale") return;
    setPhase("idle");
    if (outcome.status === "ok") {
      const info = outcome.value;
      onStatusChange(info);
      onNotify(
        info.accountLabel ? tr("已连接 Google Drive：{0}", info.accountLabel) : tr("已连接 Google Drive"),
        "success"
      );
      for (const w of info.warnings ?? []) onNotify(w.message, "warning");
      if (mode === "google-oauth") onConnectedReadonly();
      return;
    }
    const text = errorText(outcome.error);
    if (text === tr("已取消连接")) {
      onNotify(text, "info");
      return;
    }
    setError(text);
    onNotify(text, "error");
  };

  const cancelConnect = () => {
    setPhase("idle");
    connectReq.invalidate();
    void AppService.cancelSourceAuth(GDRIVE).catch(() => {});
  };

  const waiting = phase !== "idle";
  const banner = error || (status?.state === "reauth-required" || status?.state === "error" ? status.detail ?? "" : "");
  const clientReady = clientStatus === null || clientStatus.configured;

  return (
    <div className="src-connect">
      <div className="src-connect-card">
        <div className="src-connect-head">
          <div className="src-provider-mark gdrive-mark" aria-hidden="true">
            G
          </div>
          <div className="src-connect-text">
            <h3 className="src-connect-title">{tr("连接 Google Drive")}</h3>
            <p className="src-connect-copy">
              {tr("在浏览器中登录 Google 并直接挑选要挂载的文档、表格、幻灯片或 PDF；文件缓存为只读副本并每 15 分钟自动增量同步，绝不修改原文件或污染 Git 仓库。")}
            </p>
          </div>
        </div>
        {banner ? (
          <div className="notice-banner warn" role="alert">
            {banner}
          </div>
        ) : null}
        {waiting ? (
          <div className="src-waiting" role="status">
            <RefreshCw size={14} className="icon-spin" aria-hidden="true" />
            <span>
              {phase === "picker"
                ? tr("请在浏览器中登录 Google 并勾选要挂载的文件…")
                : tr("正在等待浏览器完成 Google 授权…")}
            </span>
            <button type="button" className="btn btn-sm" onClick={cancelConnect}>
              {tr("取消")}
            </button>
          </div>
        ) : (
          <div className="gdrive-connect-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!clientReady}
              title={!clientReady ? tr("请先在下方配置 Google OAuth 客户端") : undefined}
              onClick={() => void startConnect("google-picker")}
            >
              <Plug size={14} aria-hidden="true" />
              {status?.state === "reauth-required" ? tr("重新登录并选择文件") : tr("连接并选择 Google Drive 文件")}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!clientReady}
              onClick={() => void startConnect("google-oauth")}
              title={tr("需要已获批 drive.readonly 权限或自建 Google Cloud 客户端，支持全盘搜索与整文件夹挂载")}
            >
              {tr("全盘只读模式（drive.readonly）")}
            </button>
          </div>
        )}
      </div>

      <OAuthClientSection
        clientStatus={clientStatus}
        onClientStatusChange={onClientStatusChange}
        onNotify={onNotify}
        defaultOpen={clientStatus !== null && !clientStatus.configured}
      />
    </div>
  );
}

function OAuthClientSection({
  clientStatus,
  onClientStatusChange,
  onNotify,
  defaultOpen = false,
}: {
  clientStatus: GDriveOAuthClientStatus | null;
  onClientStatusChange: (next: GDriveOAuthClientStatus) => void;
  onNotify: Notify;
  defaultOpen?: boolean;
}) {
  useLocale();
  const [rawJSON, setRawJSON] = useState("");
  const [saving, setSaving] = useState(false);
  const [fieldError, setFieldError] = useState("");

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = rawJSON.trim();
    if (!trimmed) {
      setFieldError(tr("请粘贴 Google Cloud Desktop credentials.json 内容"));
      return;
    }
    setFieldError("");
    setSaving(true);
    try {
      const next = await AppService.configureGDriveOAuthClient(trimmed, "", "");
      onClientStatusChange(next);
      setRawJSON("");
      onNotify(tr("已保存 Google OAuth 客户端配置"), "success");
    } catch (err) {
      setFieldError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    setSaving(true);
    try {
      const next = await AppService.clearGDriveOAuthClient();
      onClientStatusChange(next);
      onNotify(tr("已清除自定义 Google OAuth 客户端配置"), "info");
    } catch (err) {
      onNotify(errorText(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const sourceLabel =
    clientStatus?.source === "builtin"
      ? tr("内置客户端")
      : clientStatus?.source === "env"
        ? tr("环境变量")
        : clientStatus?.source === "custom"
          ? tr("自定义客户端")
          : tr("未配置");

  return (
    <details className="src-token" open={defaultOpen || undefined}>
      <summary>
        <KeyRound size={13} aria-hidden="true" />
        <span>
          {tr("Google OAuth 客户端配置")} · {sourceLabel}
          {clientStatus?.clientIdHint ? ` (${clientStatus.clientIdHint})` : ""}
        </span>
      </summary>
      <form className="src-token-form" onSubmit={(e) => void handleSave(e)}>
        <p className="src-connect-copy">
          {clientStatus?.configured
            ? tr("当前已就绪，可直接点击上方按钮登录。如需切换为你自己的 Google Cloud Desktop OAuth 客户端，可在下方粘贴 credentials.json 覆盖。")
            : tr("当前构建未内置官方客户端 ID。请粘贴 Google Cloud Console 中创建的 Desktop app credentials.json（仅保存在本机私密凭据目录，不会明文回显）。")}
        </p>
        <textarea
          className="input gdrive-json-input"
          rows={3}
          placeholder='{"installed":{"client_id":"…","client_secret":"…"}}'
          value={rawJSON}
          onChange={(e) => {
            setRawJSON(e.target.value);
            if (fieldError) setFieldError("");
          }}
          disabled={saving}
          spellCheck={false}
          aria-label={tr("Google OAuth credentials.json")}
        />
        {fieldError ? (
          <p className="src-field-error" role="alert">
            {fieldError}
          </p>
        ) : null}
        <div className="gdrive-client-actions">
          <button type="submit" className="btn btn-sm" disabled={saving || !rawJSON.trim()}>
            {saving ? tr("正在保存…") : tr("保存配置")}
          </button>
          {clientStatus?.source === "custom" ? (
            <button type="button" className="btn btn-sm btn-ghost" disabled={saving} onClick={() => void handleClear()}>
              {tr("清除自定义配置")}
            </button>
          ) : null}
        </div>
      </form>
    </details>
  );
}

interface GDriveConnectedViewProps {
  open: boolean;
  status: AuthInfo;
  sidebar: GDriveSidebarState | null;
  clientStatus: GDriveOAuthClientStatus | null;
  onClientStatusChange: (next: GDriveOAuthClientStatus) => void;
  onSyncNow: () => void;
  onPickFiles: () => void;
  onOpenPicker: () => void;
  onStatusChange: (status: AuthInfo) => void;
  onRefreshStatus: () => Promise<void>;
  onNotify: Notify;
}

export function gdriveFeatureNotes(status: AuthInfo): string[] {
  const f = status.features ?? {};
  const notes: string[] = [];
  if (f.pickerAuth) notes.push(tr("文件级按需授权（drive.file）"));
  else if (f.workspaceWide) notes.push(tr("全盘只读访问（drive.readonly）"));
  if (f.incrementalSync) notes.push(tr("Changes API 增量同步"));
  if (f.fetchMarkdown) notes.push(tr("Docs 转 Markdown · 表格/幻灯片/PDF 预览"));
  if (f.remoteRevocation) notes.push(tr("断开时自动远程撤销授权"));
  return notes;
}

function GDriveConnectedView({
  open,
  status,
  sidebar,
  clientStatus,
  onClientStatusChange,
  onSyncNow,
  onPickFiles,
  onOpenPicker,
  onStatusChange,
  onRefreshStatus,
  onNotify,
}: GDriveConnectedViewProps) {
  useLocale();
  const [disconnecting, setDisconnecting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [warnings, setWarnings] = useState<Warning[]>(status.warnings ?? []);
  const [now, setNow] = useState(() => Date.now());
  const disconnectReq = useRef(new LatestRequest()).current;

  useEffect(() => setWarnings(status.warnings ?? []), [status.warnings]);
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open, sidebar?.lastSyncedAt, sidebar?.syncing]);
  useEffect(() => {
    if (!open) disconnectReq.invalidate();
    return () => disconnectReq.invalidate();
  }, [open, disconnectReq]);

  const handleDisconnect = async () => {
    setDisconnecting(true);
    const outcome = await runLatest(disconnectReq, (signal) => AppService.disconnectSource.with({ signal })(GDRIVE));
    if (outcome.status === "stale") return;
    setDisconnecting(false);
    if (outcome.status === "error") {
      onNotify(errorText(outcome.error), "error");
      void onRefreshStatus();
      return;
    }
    const res = outcome.value;
    onStatusChange({ provider: GDRIVE, state: "disconnected" });
    onNotify(
      res.remoteRevoked ? tr("已断开 Google Drive 并撤销远程授权") : tr("已断开 Google Drive"),
      res.remoteRevoked ? "success" : "info"
    );
    if (!res.remoteRevoked && res.remoteDetail) onNotify(res.remoteDetail, "info");
    for (const w of res.warnings ?? []) onNotify(w.message, "warning");
  };

  const handlePickMore = async () => {
    setPicking(true);
    try {
      await Promise.resolve(onPickFiles());
    } finally {
      setPicking(false);
    }
  };

  const pickerOnly = status.method !== "google-oauth";
  const features = gdriveFeatureNotes(status);
  const syncing = Boolean(sidebar?.syncing);
  const interval = sidebar?.intervalMinutes || 15;
  const mountCount = sidebar?.mounts?.length ?? 0;

  return (
    <div className="src-connected">
      <div className="src-status-card">
        <div className="src-status-main">
          <div className="src-status-line">
            <span className="src-badge is-success">
              <span className="src-dot-inline" aria-hidden="true" />
              {tr("已连接")}
            </span>
            <strong>{status.workspaceName || status.accountLabel || "Google Drive"}</strong>
            <span className="src-badge is-muted">
              {pickerOnly ? tr("文件选择模式") : tr("全盘只读模式")}
            </span>
          </div>
          {status.accountLabel && status.accountLabel !== status.workspaceName ? (
            <div className="src-status-sub">{status.accountLabel}</div>
          ) : null}
          {features.length > 0 ? (
            <ul className="src-feature-list">
              {features.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          ) : null}
        </div>
        <div className="src-status-actions">
          <button type="button" className="btn btn-sm" onClick={() => void handleDisconnect()} disabled={disconnecting}>
            <Unplug size={13} aria-hidden="true" />
            {disconnecting ? tr("正在断开…") : tr("断开连接")}
          </button>
        </div>
      </div>

      <div className="src-sync-card">
        <div className="src-sync-main">
          <div className="src-status-line">
            <strong>{tr("本地缓存与同步")}</strong>
            <span className="src-sync-time">{syncStatusText(sidebar, now)}</span>
          </div>
          <p className="src-connect-copy">
            {tr("已挂载 {0} 项。每 {1} 分钟通过 Changes API 增量同步一次，只刷新已挂载和已打开的文档（二进制预览缓存上限 200 MB），绝不写入 Git 仓库。", mountCount, interval)}
          </p>
        </div>
        <div className="src-sync-actions">
          {pickerOnly ? (
            <button type="button" className="btn btn-sm btn-primary" onClick={() => void handlePickMore()} disabled={picking}>
              <FolderPlus size={13} aria-hidden="true" />
              {picking ? tr("正在等待选择…") : tr("选择更多文件")}
            </button>
          ) : null}
          <button type="button" className="btn btn-sm" onClick={onOpenPicker}>
            {tr("管理挂载内容")}
          </button>
          <button type="button" className="btn btn-sm" onClick={onSyncNow} disabled={syncing}>
            <RefreshCw size={13} className={syncing ? "icon-spin" : ""} aria-hidden="true" />
            {syncing ? tr("正在同步…") : tr("立即同步")}
          </button>
        </div>
      </div>

      {sidebar?.lastError ? (
        <div className="notice-banner warn" role="alert">
          {sidebar.lastError}
        </div>
      ) : null}
      {warnings.map((w, i) => (
        <div key={`${w.code}-${i}`} className="notice-banner warn" role="alert">
          {w.message}
        </div>
      ))}

      <OAuthClientSection
        clientStatus={clientStatus}
        onClientStatusChange={onClientStatusChange}
        onNotify={onNotify}
      />
    </div>
  );
}
