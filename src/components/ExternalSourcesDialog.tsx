import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Database, ExternalLink, FileText, KeyRound, Link2, Plug, RefreshCw, Search, Unplug } from "lucide-react";
import { AppService, type AuthInfo, type RemoteItem, type RemoteTree, type TreeNode, type Warning } from "../mygo";
import { NativeDialog } from "./NativeDialog";
import { SourceSubtree } from "./SourceSubtree";
import { formatRelativeTime } from "../lib/drafts";
import type { Notify } from "../lib/notify";
import { DebouncedSearch, EMPTY_SEARCH, isSafeNotionURL, runLatest, type SearchState } from "../lib/sourceSearch";
import {
  LatestRequest,
  countSelected,
  initialExpanded,
  initialSelection,
  isNotionLink,
  setAll,
  summarizeTree,
  toggleSubtree,
} from "../lib/sourceTree";

export const NOTION = "notion";
const SEARCH_DEBOUNCE_MS = 350;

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
  /** The open knowledge base. Switching it voids every pending request. */
  repoPath: string;
  status: AuthInfo | null;
  onStatusChange: (status: AuthInfo) => void;
  onNotify: Notify;
}

/**
 * Connect Notion, search it, and preview a page's subtree with tri-state
 * selection. Pinning the selection into a draft arrives in the next milestone.
 */
export function ExternalSourcesDialog({ open, onClose, repoPath, status, onStatusChange, onNotify }: ExternalSourcesDialogProps) {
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
      size="wide"
      title={
        <>
          <Plug size={16} aria-hidden="true" />
          {tr("外部数据源")}
        </>
      }
      subtitle={tr("检索 Notion 页面并预览子树。内容只在你确认后才会写入草稿。")}
      bodyClassName="src-dialog-body"
    >
      {status === null && checking ? (
        <div className="src-empty" role="status">
          <RefreshCw size={14} className="icon-spin" aria-hidden="true" />
          {tr("正在检查连接…")}
        </div>
      ) : connected && status ? (
        <ConnectedView open={open} repoPath={repoPath} status={status} onStatusChange={onStatusChange} onRefreshStatus={refreshStatus} onNotify={onNotify} />
      ) : (
        <ConnectPanel open={open} status={status} onStatusChange={onStatusChange} onNotify={onNotify} />
      )}
    </NativeDialog>
  );
}

// ---------- Connection ----------

interface ConnectPanelProps {
  open: boolean;
  status: AuthInfo | null;
  onStatusChange: (status: AuthInfo) => void;
  onNotify: Notify;
}

function ConnectPanel({ open, status, onStatusChange, onNotify }: ConnectPanelProps) {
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
              {tr("在浏览器中登录 Notion 并授权 Iris，即可检索你有权限的页面。凭证只保存在本机钥匙串中，Iris 不经过任何服务器。")}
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
  repoPath: string;
  status: AuthInfo;
  onStatusChange: (status: AuthInfo) => void;
  onRefreshStatus: () => Promise<void>;
  onNotify: Notify;
}

function ConnectedView({ open, repoPath, status, onStatusChange, onRefreshStatus, onNotify }: ConnectedViewProps) {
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
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirming(true)}>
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
      <SourceBrowser open={open} repoPath={repoPath} onRefreshStatus={onRefreshStatus} />
    </div>
  );
}

// ---------- Search + subtree preview ----------

interface SourceBrowserProps {
  open: boolean;
  repoPath: string;
  onRefreshStatus: () => Promise<void>;
}

function SourceBrowser({ open, repoPath, onRefreshStatus }: SourceBrowserProps) {
  useLocale();
  const inspectReq = useRef(new LatestRequest()).current;
  const refreshRef = useRef(onRefreshStatus);
  refreshRef.current = onRefreshStatus;

  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<SearchState>(EMPTY_SEARCH);
  const searcherRef = useRef<DebouncedSearch | null>(null);
  if (!searcherRef.current) {
    searcherRef.current = new DebouncedSearch({
      delayMs: SEARCH_DEBOUNCE_MS,
      run: (q, signal) => AppService.searchRemoteSource.with({ signal })(NOTION, q),
      onChange: (patch) => setSearch((cur) => ({ ...cur, ...patch })),
      onError: () => void refreshRef.current(),
      errorText,
    });
  }
  const searcher = searcherRef.current;

  const [active, setActive] = useState<{ id: string; title: string; url?: string } | null>(null);
  const [tree, setTree] = useState<RemoteTree | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const inspectingRef = useRef(false);
  inspectingRef.current = inspecting;

  const resetPreview = useCallback(() => {
    inspectReq.invalidate();
    setActive(null);
    setTree(null);
    setInspecting(false);
    setInspectError("");
    setSelected(new Set());
    setExpanded(new Set());
  }, [inspectReq]);

  // Closing the dialog voids in-flight requests; results stay for reopening.
  useEffect(() => {
    if (open) return;
    searcher.cancel();
    if (inspectingRef.current) resetPreview();
  }, [open, searcher, resetPreview]);

  // Another knowledge base: nothing from the previous one may land here.
  const firstRepo = useRef(repoPath);
  useEffect(() => {
    if (firstRepo.current === repoPath) return;
    firstRepo.current = repoPath;
    searcher.cancel();
    setQuery("");
    setSearch(EMPTY_SEARCH);
    resetPreview();
  }, [repoPath, searcher, resetPreview]);

  useEffect(() => () => {
    searcher.cancel();
    inspectReq.invalidate();
  }, [searcher, inspectReq]);

  // A new query voids at once whatever is still loading — the search and a
  // preview in flight — before the debounced search starts.
  const changeQuery = (value: string) => {
    setQuery(value);
    if (inspectingRef.current) resetPreview();
    if (isNotionLink(value)) searcher.cancel();
    else searcher.input(value);
  };

  const inspect = useCallback(
    async (target: { id: string; title: string; url?: string }) => {
      setActive(target);
      setTree(null);
      setInspectError("");
      setInspecting(true);
      const outcome = await runLatest(inspectReq, (signal) => AppService.inspectRemoteTree.with({ signal })(NOTION, target.id, 0));
      if (outcome.status === "stale") return;
      setInspecting(false);
      if (outcome.status === "ok") {
        setTree(outcome.value);
        setSelected(initialSelection(outcome.value));
        setExpanded(initialExpanded(outcome.value));
      } else {
        setInspectError(errorText(outcome.error));
        void refreshRef.current();
      }
    },
    [inspectReq]
  );

  // Only https links on Notion's own hosts are ever opened from here.
  const openInNotion = (url: string | undefined) => {
    if (isSafeNotionURL(url)) void AppService.openExternalURL(url!.trim()).catch(() => {});
  };

  const searching = search.loading;
  const searchError = search.error;
  const searchedQuery = search.query;
  const results = search.results;
  const link = isNotionLink(query) ? query.trim() : "";
  const summary = summarizeTree(tree);
  const selectedCount = countSelected(tree, selected);
  const root = tree?.root ?? null;

  return (
    <div className="src-browser">
      <div className="src-search">
        <Search size={14} className="src-search-icon" aria-hidden="true" />
        <input
          className="input src-search-input"
          type="search"
          data-autofocus
          value={query}
          placeholder={tr("搜索 Notion 页面，或粘贴页面链接")}
          aria-label={tr("搜索 Notion")}
          onChange={(e) => changeQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            // Enter searches now; the pending debounced search is cancelled.
            if (link) void inspect({ id: link, title: link, url: link });
            else void searcher.submit(query);
          }}
        />
        {searching ? <RefreshCw size={13} className="icon-spin src-search-spinner" aria-label={tr("正在搜索…")} /> : null}
      </div>

      <div className="src-panes">
        <section className="src-results" aria-label={tr("搜索结果")}>
          {link ? (
            <button type="button" className="src-result is-link" onClick={() => void inspect({ id: link, title: link, url: link })}>
              <Link2 size={14} className="src-result-icon" aria-hidden="true" />
              <span className="src-result-main">
                <span className="src-result-title">{tr("预览此链接的子树")}</span>
                <span className="src-result-path">{link}</span>
              </span>
            </button>
          ) : searchError ? (
            <div className="notice-banner warn" role="alert">
              {searchError}
            </div>
          ) : !searchedQuery ? (
            <p className="src-hint">{tr("输入关键词开始搜索。")}</p>
          ) : results.length === 0 && !searching ? (
            <p className="src-hint">{tr("没有找到与「{0}」匹配的页面。", searchedQuery)}</p>
          ) : (
            <ul className="src-result-list" aria-busy={searching}>
              {results.map((item) => (
                <ResultRow
                  key={item.id}
                  item={item}
                  active={active?.id === item.id}
                  onSelect={() => void inspect({ id: item.id, title: item.title, url: item.url })}
                  onOpen={() => openInNotion(item.url)}
                />
              ))}
            </ul>
          )}
        </section>

        <section className="src-preview" aria-label={tr("子树预览")} aria-busy={inspecting}>
          {!active ? (
            <div className="src-empty">{tr("选择一个页面以预览它的子页面结构。")}</div>
          ) : inspecting ? (
            <div className="src-empty" role="status">
              <RefreshCw size={14} className="icon-spin" aria-hidden="true" />
              {tr("正在读取「{0}」的子树…", active.title || tr("无标题"))}
            </div>
          ) : inspectError ? (
            <div className="src-preview-error">
              <div className="notice-banner warn" role="alert">
                {inspectError}
              </div>
              <button type="button" className="btn btn-sm" onClick={() => void inspect(active)}>
                <RefreshCw size={12} aria-hidden="true" />
                {tr("重试")}
              </button>
            </div>
          ) : root ? (
            <>
              <div className="src-preview-head">
                <div className="src-preview-title-wrap">
                  <h3 className="src-preview-title" title={root.item.title}>
                    {root.item.title || tr("无标题")}
                  </h3>
                  <span className="src-preview-meta">
                    {tr("{0} 个页面 · {1} 个数据库", summary.pages, summary.databases)}
                  </span>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  title={tr("在 Notion 中打开")}
                  aria-label={tr("在 Notion 中打开 {0}", root.item.title || tr("无标题"))}
                  onClick={() => openInNotion(root.item.url || active.url)}
                >
                  <ExternalLink size={14} />
                </button>
              </div>
              {tree?.truncated ? (
                <div className="notice-banner warn" role="status">
                  {summary.truncated["max-nodes"]
                    ? tr("子树较大，只预览了前 {0} 个节点。可以改为从更下层的页面开始锁定。", tree.nodeCount)
                    : tr("部分分支未完全展开（深度上限为 {0} 层或内容被截断），已在对应节点标注。", tree.maxDepth)}
                </div>
              ) : null}
              {summary.inaccessible > 0 ? (
                <div className="notice-banner" role="status">
                  {tr("有 {0} 个页面无法访问（已删除或未授权给当前连接），将被跳过。", summary.inaccessible)}
                </div>
              ) : null}
              <div className="src-tree-scroll scroller">
                <SourceSubtree
                  root={root}
                  selected={selected}
                  expanded={expanded}
                  onToggleSelect={(node: TreeNode) => setSelected((cur) => toggleSubtree(node, cur))}
                  onToggleExpand={(id) =>
                    setExpanded((cur) => {
                      const next = new Set(cur);
                      if (next.has(id)) next.delete(id);
                      else next.add(id);
                      return next;
                    })
                  }
                />
              </div>
              <div className="src-preview-foot">
                <span className="src-count" aria-live="polite">
                  {tr("已选择 {0} / {1} 个节点", selectedCount, summary.selectable)}
                </span>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setSelected(setAll(tree, true))} disabled={selectedCount === summary.selectable}>
                  {tr("全选")}
                </button>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setSelected(setAll(tree, false))} disabled={selectedCount === 0}>
                  {tr("清空")}
                </button>
                <span className="src-foot-spacer" />
                <span className="src-next-note" id="src-pin-note">
                  {tr("锁定到草稿将在下一版本提供")}
                </span>
                <button type="button" className="btn btn-sm btn-primary" disabled aria-describedby="src-pin-note">
                  {tr("锁定到草稿")}
                </button>
              </div>
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}

interface ResultRowProps {
  item: RemoteItem;
  active: boolean;
  onSelect: () => void;
  onOpen: () => void;
}

function ResultRow({ item, active, onSelect, onOpen }: ResultRowProps) {
  const title = item.title || tr("无标题");
  const when = item.editedAt ? formatRelativeTime(item.editedAt) : item.editedLabel ?? "";
  const isDatabase = item.kind === "database";
  return (
    <li className={`src-result-item${active ? " is-active" : ""}`}>
      <button type="button" className="src-result" aria-pressed={active} onClick={onSelect}>
        {isDatabase ? <Database size={14} className="src-result-icon" aria-hidden="true" /> : <FileText size={14} className="src-result-icon" aria-hidden="true" />}
        <span className="src-result-main">
          <span className="src-result-title">{title}</span>
          {item.path?.length ? <span className="src-result-path">{item.path.join(" › ")}</span> : null}
          {item.snippet ? <span className="src-result-snippet">{item.snippet}</span> : null}
          <span className="src-result-meta">
            <span className={`src-badge${isDatabase ? " is-database" : ""}`}>{isDatabase ? tr("数据库") : tr("页面")}</span>
            {when ? <span>{tr("更新于 {0}", when)}</span> : null}
          </span>
        </span>
      </button>
      {isSafeNotionURL(item.url) ? (
        <button type="button" className="icon-btn src-result-open" title={tr("在 Notion 中打开")} aria-label={tr("在 Notion 中打开 {0}", title)} onClick={onOpen}>
          <ExternalLink size={13} />
        </button>
      ) : null}
    </li>
  );
}
