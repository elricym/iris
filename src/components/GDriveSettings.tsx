import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { KeyRound, Plug, RefreshCw, Unplug } from "lucide-react";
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
          <span className="src-provider-mark" aria-hidden="true">
            G
          </span>
          <div className="src-connect-text">
            <h2 className="src-connect-title">Google Drive</h2>
            <p className="src-connect-copy">
              {status?.backend === "keychain"
                ? tr("在浏览器中登录 Google 并挑选要挂载的文档、表格、幻灯片或 PDF，文件会出现在侧边栏中并定时同步。凭证只保存在本机钥匙串中，Iris 不经过任何服务器。")
                : tr("在浏览器中登录 Google 并挑选要挂载的文档、表格、幻灯片或 PDF，文件会出现在侧边栏中并定时同步。凭证只保存在本机仅你可读的 ~/.iris/credentials 中，Iris 不经过任何服务器。")}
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
          <button
            type="button"
            className="btn btn-primary"
            disabled={!clientReady}
            title={!clientReady ? tr("请先在下方配置 Google OAuth 客户端") : undefined}
            onClick={() => void startConnect("google-picker")}
          >
            <Plug size={14} aria-hidden="true" />
            {status?.state === "reauth-required" ? tr("重新登录并选择文件") : tr("连接 Google Drive")}
          </button>
        )}
      </div>

      <OAuthClientSection
        clientStatus={clientStatus}
        onClientStatusChange={onClientStatusChange}
        onNotify={onNotify}
        defaultOpen={clientStatus !== null && !clientStatus.configured}
        readonlyAction={
          !waiting
            ? {
                disabled: !clientReady,
                onConnect: () => void startConnect("google-oauth"),
              }
            : undefined
        }
      />
    </div>
  );
}

function OAuthClientSection({
  clientStatus,
  onClientStatusChange,
  onNotify,
  defaultOpen = false,
  readonlyAction,
}: {
  clientStatus: GDriveOAuthClientStatus | null;
  onClientStatusChange: (next: GDriveOAuthClientStatus) => void;
  onNotify: Notify;
  defaultOpen?: boolean;
  readonlyAction?: { disabled: boolean; onConnect: () => void };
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
          {tr("高级设置与 OAuth 客户端")} · {sourceLabel}
          {clientStatus?.clientIdHint ? ` (${clientStatus.clientIdHint})` : ""}
        </span>
      </summary>
      <div className="src-token-form">
        {readonlyAction ? (
          <div className="gdrive-readonly-block">
            <p className="src-connect-copy">
              {tr("需要已获批 drive.readonly 权限或自建 Google Cloud 客户端，支持全盘搜索与整文件夹挂载")}
            </p>
            <div>
              <button
                type="button"
                className="btn btn-sm"
                disabled={readonlyAction.disabled}
                onClick={readonlyAction.onConnect}
              >
                <Plug size={12} aria-hidden="true" />
                {tr("使用全盘只读模式连接（drive.readonly）")}
              </button>
            </div>
          </div>
        ) : null}
        <form className="gdrive-client-form" onSubmit={(e) => void handleSave(e)}>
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
      </div>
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
  return [
    f.pickerAuth ? tr("按文件授权（drive.file）") : tr("全盘只读（drive.readonly）"),
    tr("Changes API 增量同步"),
    f.remoteRevocation ? tr("断开时会撤销授权") : tr("断开不会撤销 Token"),
  ];
}

function GDriveConnectedView({
  open,
  status,
  sidebar,
  clientStatus,
  onClientStatusChange,
  onSyncNow,
  onOpenPicker,
  onStatusChange,
  onRefreshStatus,
  onNotify,
}: GDriveConnectedViewProps) {
  useLocale();
  const [confirming, setConfirming] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [warnings, setWarnings] = useState<Warning[]>(status.warnings ?? []);
  const [now, setNow] = useState(() => Date.now());
  const disconnectReq = useRef(new LatestRequest()).current;

  useEffect(() => setWarnings(status.warnings ?? []), [status.warnings]);
  useEffect(() => {
    if (!open) {
      setConfirming(false);
      disconnectReq.invalidate();
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open, sidebar?.lastSyncedAt, sidebar?.syncing, disconnectReq]);
  useEffect(() => () => disconnectReq.invalidate(), [disconnectReq]);

  const handleDisconnect = async () => {
    setDisconnecting(true);
    const outcome = await runLatest(disconnectReq, (signal) => AppService.disconnectSource.with({ signal })(GDRIVE));
    if (outcome.status === "stale") return;
    setDisconnecting(false);
    setConfirming(false);
    if (outcome.status === "error") {
      onNotify(errorText(outcome.error), "error");
      void onRefreshStatus();
      return;
    }
    const res = outcome.value;
    onStatusChange({ provider: GDRIVE, state: "disconnected" });
    onNotify(
      res.remoteRevoked ? tr("已断开 Google Drive 并撤销远程授权") : tr("已断开 Google Drive"),
      res.remoteRevoked ? "info" : "warning"
    );
    if (!res.remoteRevoked && res.remoteDetail) onNotify(res.remoteDetail, "info");
    for (const w of res.warnings ?? []) onNotify(w.message, "warning");
  };

  const pickerOnly = status.method !== "google-oauth";
  const features = gdriveFeatureNotes(status);
  const syncing = Boolean(sidebar?.syncing);
  const interval = sidebar?.intervalMinutes || 15;
  const mountCount = sidebar?.mounts?.length ?? 0;
  const who = [status.workspaceName, status.accountLabel]
    .filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i)
    .join(" · ");

  return (
    <div className="src-connected">
      <div className="src-status-card">
        <span className="src-provider-mark" aria-hidden="true">
          G
        </span>
        <div className="src-status-main">
          <div className="src-status-line">
            <strong>Google Drive</strong>
            <span className="src-badge is-success">
              <span className="src-dot-inline" aria-hidden="true" />
              {tr("已连接")}
            </span>
            <span className="src-badge is-muted">
              {pickerOnly ? tr("文件选择模式") : tr("全盘只读模式")}
            </span>
          </div>
          <div className="src-status-sub" title={who || undefined}>
            {who || "Google Drive"}
          </div>
          <ul className="src-feature-list" aria-label={tr("当前连接方式的能力")}>
            {features.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </div>
        <div className="src-status-actions">
          {confirming ? (
            <>
              <button type="button" className="btn btn-sm btn-danger" onClick={() => void handleDisconnect()} disabled={disconnecting}>
                {disconnecting ? <RefreshCw size={12} className="icon-spin" aria-hidden="true" /> : <Unplug size={12} aria-hidden="true" />}
                {tr("确认断开")}
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirming(false)} disabled={disconnecting}>
                {tr("取消")}
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirming(true)} title={tr("断开后会删除本机缓存的 Google Drive 文件")}>
              <Unplug size={12} aria-hidden="true" />
              {tr("断开连接")}
            </button>
          )}
        </div>
      </div>

      {status.detail ? (
        <div className="notice-banner warn" role="status">
          {status.detail}
        </div>
      ) : null}
      {warnings.map((w, i) => (
        <div key={`${w.code}-${i}`} className="notice-banner warn" role="status">
          {w.message}
        </div>
      ))}

      <div className="src-sync-card">
        <div className="src-sync-main">
          <div className="src-status-line">
            <strong>{tr("同步")}</strong>
            <span className="src-sync-time" role="status">
              {syncStatusText(sidebar, now)}
            </span>
          </div>
          <p className="src-connect-copy">
            {tr("已挂载 {0} 项。每 {1} 分钟自动增量同步已挂载的内容，不会遍历整个云端硬盘。文件缓存在 ~/.iris/sources/gdrive/，断开连接时一并删除。", mountCount, interval)}
          </p>
          {sidebar?.lastError ? (
            <p className="src-field-error" role="alert">
              {sidebar.lastError}
            </p>
          ) : null}
        </div>
        <div className="src-sync-actions">
          <button type="button" className="btn btn-sm btn-primary" onClick={onOpenPicker}>
            {tr("选择挂载内容…")}
          </button>
          <button type="button" className="btn btn-sm" onClick={onSyncNow} disabled={syncing}>
            <RefreshCw size={12} className={syncing ? "icon-spin" : ""} aria-hidden="true" />
            {syncing ? tr("正在同步…") : tr("立即同步")}
          </button>
        </div>
      </div>

      {clientStatus?.source === "custom" ? (
        <OAuthClientSection
          clientStatus={clientStatus}
          onClientStatusChange={onClientStatusChange}
          onNotify={onNotify}
        />
      ) : null}
    </div>
  );
}
