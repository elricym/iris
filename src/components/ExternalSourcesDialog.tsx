import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { KeyRound, Plug, RefreshCw, Unplug } from "lucide-react";
import { AppService, type AuthInfo, type NotionSidebarState, type Warning } from "../mygo";
import { NativeDialog } from "./NativeDialog";
import type { Notify } from "../lib/notify";
import { syncStatusText } from "../lib/notionTree";
import { LatestRequest, runLatest } from "../lib/sourceSearch";

export const NOTION = "notion";

export function isSourceConnected(status: AuthInfo | null): boolean {
  return status?.state === "connected";
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

interface ExternalSourcesDialogProps {
  open: boolean;
  onClose: () => void;
  status: AuthInfo | null;
  onStatusChange: (status: AuthInfo) => void;
  /** The sidebar mirror: sync time, errors and the sync interval. */
  sidebar: NotionSidebarState | null;
  onSyncNow: () => void;
  /** Opens the mount picker (also right after a new connection). */
  onOpenPicker: () => void;
  onNotify: Notify;
}

/**
 * Notion connection and sync settings: browser sign-in (with an Internal
 * Token fallback), what the active connection can do, the background sync
 * status with a manual sync, and disconnecting. Browsing happens in the
 * sidebar, not here.
 */
export function ExternalSourcesDialog({ open, onClose, status, onStatusChange, sidebar, onSyncNow, onOpenPicker, onNotify }: ExternalSourcesDialogProps) {
  useLocale();
  const statusReq = useRef(new LatestRequest()).current;
  const [checking, setChecking] = useState(false);

  const refreshStatus = useCallback(async () => {
    setChecking(true);
    const outcome = await runLatest(statusReq, (signal) => AppService.getSourceAuthStatus.with({ signal })(NOTION));
    if (outcome.status === "stale") return;
    setChecking(false);
    if (outcome.status === "ok") onStatusChange(outcome.value);
    else onStatusChange({ provider: NOTION, state: "error", detail: errorText(outcome.error) });
  }, [onStatusChange, statusReq]);

  useEffect(() => {
    if (open) void refreshStatus();
    else {
      statusReq.invalidate();
      setChecking(false);
    }
  }, [open, refreshStatus, statusReq]);

  const connected = isSourceConnected(status);
  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      title={
        <>
          <Plug size={16} aria-hidden="true" />
          {tr("Notion 连接与同步设置")}
        </>
      }
      subtitle={tr("连接后，Notion 页面会直接出现在侧边栏。页面只读缓存在本机（不在任何 Git 仓库中），并定时自动同步。")}
      bodyClassName="src-dialog-body"
    >
      {status === null && checking ? (
        <div className="src-empty" role="status">
          <RefreshCw size={14} className="icon-spin" aria-hidden="true" />
          {tr("正在检查连接…")}
        </div>
      ) : connected && status ? (
        <ConnectedView open={open} status={status} sidebar={sidebar} onSyncNow={onSyncNow} onOpenPicker={onOpenPicker} onStatusChange={onStatusChange} onRefreshStatus={refreshStatus} onNotify={onNotify} />
      ) : (
        <ConnectPanel open={open} status={status} onStatusChange={onStatusChange} onConnected={onOpenPicker} onNotify={onNotify} />
      )}
    </NativeDialog>
  );
}

// ---------- Connection ----------

interface ConnectPanelProps {
  open: boolean;
  status: AuthInfo | null;
  onStatusChange: (status: AuthInfo) => void;
  /** A new connection: next, choose what to mount. */
  onConnected: () => void;
  onNotify: Notify;
}

function ConnectPanel({ open, status, onStatusChange, onConnected, onNotify }: ConnectPanelProps) {
  useLocale();
  const [phase, setPhase] = useState<"idle" | "oauth" | "token">("idle");
  const [error, setError] = useState("");
  const [token, setToken] = useState("");
  const [tokenError, setTokenError] = useState("");
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  // One ticket per connect: closing the dialog (or unmounting) voids it and
  // aborts the Go call, which then commits nothing.
  const connectReq = useRef(new LatestRequest()).current;

  const abandonConnect = useCallback(() => {
    if (phaseRef.current === "oauth") void AppService.cancelSourceAuth(NOTION).catch(() => {});
    connectReq.invalidate();
  }, [connectReq]);

  // Closing the dialog cancels a pending sign-in and forgets every input.
  useEffect(() => {
    if (open) return;
    abandonConnect();
    setToken("");
    setTokenError("");
    setError("");
    setPhase("idle");
  }, [open, abandonConnect]);
  useEffect(() => () => abandonConnect(), [abandonConnect]);

  const connected = (info: AuthInfo) => {
    onStatusChange(info);
    onNotify(info.workspaceName ? tr("已连接 Notion：{0}", info.workspaceName) : tr("已连接 Notion"), "success");
    for (const w of info.warnings ?? []) onNotify(w.message, "warning");
    onConnected();
  };

  const connect = async (mode: "mcp-oauth" | "rest-token", secret: string, onError: (text: string) => void) => {
    const outcome = await runLatest(connectReq, (signal) => AppService.connectSource.with({ signal })(NOTION, mode, secret));
    if (outcome.status === "ok") {
      connected(outcome.value);
    } else if (outcome.status === "stale") {
      // A late success was committed before the abort landed: reflect it.
      if (outcome.value) onStatusChange(outcome.value);
      return;
    } else {
      onError(errorText(outcome.error));
    }
    setPhase("idle");
  };

  const connectOAuth = async () => {
    setError("");
    setPhase("oauth");
    await connect("mcp-oauth", "", setError);
  };

  const cancelOAuth = () => {
    void AppService.cancelSourceAuth(NOTION).catch(() => {});
  };

  const connectToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = token.trim();
    if (!/^(ntn|secret)_\S+$/.test(value)) {
      setTokenError(tr("Token 应以 ntn_ 或 secret_ 开头"));
      return;
    }
    // The plaintext token leaves React state as soon as it is submitted.
    setToken("");
    setTokenError("");
    setError("");
    setPhase("token");
    await connect("rest-token", value, setTokenError);
  };

  const busy = phase !== "idle";
  return (
    <div className="src-connect">
      <div className="src-connect-card">
        <div className="src-connect-head">
          <span className="src-provider-mark" aria-hidden="true">
            N
          </span>
          <div className="src-connect-text">
            <h2 className="src-connect-title">Notion</h2>
            <p className="src-connect-copy">
              {status?.backend === "keychain"
                ? tr("在浏览器中登录 Notion 并授权 Iris，你有权限的页面就会出现在侧边栏中。凭证只保存在本机钥匙串中，Iris 不经过任何服务器。")
                : tr("在浏览器中登录 Notion 并授权 Iris，你有权限的页面就会出现在侧边栏中。凭证只保存在本机仅你可读的 ~/.iris/credentials 中，Iris 不经过任何服务器。")}
            </p>
          </div>
        </div>
        {status?.state === "reauth-required" ? (
          <div className="notice-banner warn" role="status">
            {status.detail || tr("Notion 授权已失效，请重新连接")}
          </div>
        ) : null}
        {status?.state === "error" && status.detail ? (
          <div className="notice-banner warn" role="status">
            {status.detail}
          </div>
        ) : null}
        {error ? (
          <div className="notice-banner warn" role="alert">
            {error}
          </div>
        ) : null}
        <WarningList warnings={status?.warnings} />
        {phase === "oauth" ? (
          <div className="src-waiting" role="status">
            <RefreshCw size={14} className="icon-spin" aria-hidden="true" />
            <span>{tr("已在浏览器中打开 Notion 授权页。完成授权后会自动回到这里。")}</span>
            <button type="button" className="btn btn-sm" onClick={cancelOAuth}>
              {tr("取消")}
            </button>
          </div>
        ) : (
          <button type="button" className="btn btn-primary" data-autofocus onClick={() => void connectOAuth()} disabled={busy}>
            <Plug size={14} aria-hidden="true" />
            {tr("连接 Notion")}
          </button>
        )}
      </div>

      <details className="src-token">
        <summary>
          <KeyRound size={13} aria-hidden="true" />
          {tr("使用 Internal Token（企业环境兜底）")}
        </summary>
        <form className="src-token-form" onSubmit={(e) => void connectToken(e)}>
          <p className="src-connect-copy">
            {tr("适用于禁用了 Notion MCP 的企业工作区。在 Notion 中创建 Internal Integration，并在需要的根页面上添加该连接。此方式只能搜索标题，且只能访问已共享给该集成的页面。")}
          </p>
          <label className="rp-label" htmlFor="src-token-input">
            {tr("Internal Integration Token")}
          </label>
          <div className="src-token-row">
            <input
              id="src-token-input"
              className="input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="ntn_…"
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                setTokenError("");
              }}
              disabled={busy}
              aria-invalid={tokenError ? true : undefined}
              aria-describedby={tokenError ? "src-token-error" : undefined}
            />
            <button type="submit" className="btn" disabled={busy || !token.trim()}>
              {phase === "token" ? <RefreshCw size={13} className="icon-spin" aria-hidden="true" /> : null}
              {phase === "token" ? tr("正在验证…") : tr("验证并连接")}
            </button>
          </div>
          {tokenError ? (
            <p id="src-token-error" className="src-field-error" role="alert">
              {tokenError}
            </p>
          ) : null}
        </form>
      </details>
    </div>
  );
}

/** Problems that did not stop the connection (e.g. an old grant not revoked). */
function WarningList({ warnings }: { warnings?: Warning[] }) {
  if (!warnings?.length) return null;
  return (
    <>
      {warnings.map((w) => (
        <div key={w.code} className="notice-banner warn" role="status">
          {w.message}
        </div>
      ))}
    </>
  );
}

function methodLabel(method: string | undefined): string {
  return method === "rest-token" ? tr("Internal Token") : tr("Notion 授权（MCP）");
}

/** Honest per-driver capability notes (the drivers are not equivalent). */
export function featureNotes(status: AuthInfo): string[] {
  const f = status.features ?? {};
  return [
    f.semanticSearch ? tr("语义搜索") : tr("仅按标题搜索"),
    f.workspaceWide ? tr("可访问你有权限的全部页面") : tr("仅限已共享给该集成的页面"),
    f.remoteRevocation ? tr("断开时会撤销授权") : tr("断开不会撤销 Token"),
  ];
}

interface ConnectedViewProps {
  open: boolean;
  status: AuthInfo;
  sidebar: NotionSidebarState | null;
  onSyncNow: () => void;
  onOpenPicker: () => void;
  onStatusChange: (status: AuthInfo) => void;
  onRefreshStatus: () => Promise<void>;
  onNotify: Notify;
}

function ConnectedView({ open, status, sidebar, onSyncNow, onOpenPicker, onStatusChange, onRefreshStatus, onNotify }: ConnectedViewProps) {
  useLocale();
  const [confirming, setConfirming] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  useEffect(() => {
    if (!open) setConfirming(false);
  }, [open]);

  const disconnect = async () => {
    setDisconnecting(true);
    try {
      const res = await AppService.disconnectSource(NOTION);
      onStatusChange({ provider: NOTION, state: "disconnected", warnings: res.warnings });
      onNotify(res.remoteDetail ? tr("已断开 Notion。{0}", res.remoteDetail) : tr("已断开 Notion"), res.remoteRevoked ? "info" : "warning");
      for (const w of res.warnings ?? []) onNotify(w.message, "warning");
    } catch (err) {
      onNotify(tr("断开 Notion 失败：{0}", errorText(err)), "error");
      void onRefreshStatus();
    } finally {
      setDisconnecting(false);
      setConfirming(false);
    }
  };

  const who = [status.workspaceName, status.accountLabel].filter(Boolean).join(" · ");
  const syncing = Boolean(sidebar?.syncing);
  return (
    <div className="src-connected">
      <div className="src-status-card">
        <span className="src-provider-mark" aria-hidden="true">
          N
        </span>
        <div className="src-status-main">
          <div className="src-status-line">
            <strong>Notion</strong>
            <span className="src-badge is-success">
              <span className="src-dot-inline" aria-hidden="true" />
              {tr("已连接")}
            </span>
            <span className="src-badge is-muted">{methodLabel(status.method)}</span>
          </div>
          <div className="src-status-sub" title={who || undefined}>
            {who || tr("未能获取工作区名称")}
          </div>
          <ul className="src-feature-list" aria-label={tr("当前连接方式的能力")}>
            {featureNotes(status).map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </div>
        <div className="src-status-actions">
          {confirming ? (
            <>
              <button type="button" className="btn btn-sm btn-danger" onClick={() => void disconnect()} disabled={disconnecting}>
                {disconnecting ? <RefreshCw size={12} className="icon-spin" aria-hidden="true" /> : <Unplug size={12} aria-hidden="true" />}
                {tr("确认断开")}
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirming(false)} disabled={disconnecting}>
                {tr("取消")}
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirming(true)} title={tr("断开后会删除本机缓存的 Notion 页面")}>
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
      <WarningList warnings={status.warnings} />

      <div className="src-sync-card">
        <div className="src-sync-main">
          <div className="src-status-line">
            <strong>{tr("同步")}</strong>
            <span className="src-sync-time" role="status">
              {syncStatusText(sidebar)}
            </span>
          </div>
          <p className="src-connect-copy">
            {tr("已挂载 {0} 项。每 {1} 分钟自动增量同步已挂载的内容，不会遍历整个工作区。页面缓存在 ~/.iris/sources/notion/，断开连接时一并删除。", sidebar?.mounts?.length ?? 0, sidebar?.intervalMinutes || 15)}
          </p>
          {sidebar?.lastError ? (
            <p className="src-field-error" role="alert">
              {sidebar.lastError}
            </p>
          ) : null}
        </div>
        <div className="src-sync-actions">
          <button type="button" className="btn btn-sm btn-primary" data-autofocus onClick={onOpenPicker}>
            {tr("选择挂载内容…")}
          </button>
          <button type="button" className="btn btn-sm" onClick={onSyncNow} disabled={syncing}>
            <RefreshCw size={12} className={syncing ? "icon-spin" : ""} aria-hidden="true" />
            {syncing ? tr("正在同步…") : tr("立即同步")}
          </button>
        </div>
      </div>
    </div>
  );
}
