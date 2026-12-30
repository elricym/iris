import { getLocale, tr, useLocale } from "../i18n";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, Copy, GitBranch, GitMerge, RefreshCw } from "lucide-react";
import { AppService, type Commit, type CommitFile, type CommitPage, type LineHistory } from "../mygo";
import { parseUnifiedDiff } from "../lib/diffParser";
import { formatCommitDate, type HistoryScope, type LineTarget } from "../lib/history";
import { FileDiffSection, STATUS_META } from "./DiffModal";
import { IconButton } from "./IconButton";

const PAGE_SIZE = 50;
/** Files listed for one commit, e.g. a first import with thousands of them. */
const MAX_LISTED_FILES = 200;

export interface HistoryPanelProps {
  /** The checkout being read: the main version or a draft's worktree. */
  rootDir: string;
  /** The branch a draft will be merged into; "" for the main version. */
  baseBranch: string;
  /** The draft's title or the main branch's name. */
  versionLabel: string;
  isGitRepo: boolean;
  onRequestInitGit: () => void;
  scope: HistoryScope;
  onScopeChange: (scope: HistoryScope) => void;
  /** The document being read, "" for none. */
  filePath: string;
  lines: LineTarget | null;
  /** A new value whenever commits or files of the checkout may have changed. */
  refreshToken: unknown;
  onFlushSave: () => Promise<boolean>;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const baseName = (path: string) => path.split("/").pop() ?? path;

/**
 * Loads on mount and whenever `deps` change, keeping the previous result meanwhile.
 * A superseded request is aborted, which also stops its git process.
 */
function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, deps: React.DependencyList, delay = 0) {
  const [state, setState] = useState<{ data: T | null; error: string; loading: boolean }>({ data: null, error: "", loading: true });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setState((prev) => ({ ...prev, loading: true }));
    const timer = window.setTimeout(() => {
      load(signal).then(
        (data) => {
          if (!signal.aborted) setState({ data, error: "", loading: false });
        },
        (err) => {
          if (!signal.aborted) setState((prev) => ({ ...prev, error: errorText(err), loading: false }));
        }
      );
    }, delay);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}

function LoadError({ message }: { message: string }) {
  return <div className="hist-note is-error" role="alert">{tr("无法读取历史：{0}", message)}</div>;
}

function CommitMeta({ commit }: { commit: Commit }) {
  return (
    <>
      <span className="hist-author">{commit.author}</span>
      <time dateTime={commit.date} title={new Date(commit.date).toLocaleString(getLocale())}>{formatCommitDate(commit.date)}</time>
      <code>{commit.shortSha}</code>
    </>
  );
}

function CommitRow({ commit, unsharedLabel, note, onOpen }: { commit: Commit; unsharedLabel?: string; note?: string; onOpen: () => void }) {
  return (
    <button type="button" className="hist-row" onClick={onOpen}>
      <span className="hist-subject">
        {commit.isMerge ? <GitMerge size={12} aria-label={tr("合并提交")} /> : null}
        {commit.subject || tr("（无提交说明）")}
      </span>
      <span className="hist-meta">
        <CommitMeta commit={commit} />
        {commit.unshared && unsharedLabel ? <span className="hist-badge is-unshared">{unsharedLabel}</span> : null}
        {commit.tags.map((tag) => <span key={tag} className="hist-badge">{tag}</span>)}
      </span>
      {note ? <span className="hist-row-note">{note}</span> : null}
    </button>
  );
}

function LoadMore({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  return (
    <button type="button" className="btn btn-sm hist-more" disabled={loading} onClick={onClick}>
      {loading ? tr("正在读取…") : tr("加载更早的记录")}
    </button>
  );
}

function DiffText({ diff }: { diff: string }) {
  const parsed = useMemo(() => parseUnifiedDiff(diff), [diff]);
  return (
    <div className="hist-diff">
      {parsed.isStructured
        ? parsed.files.map((file) => <FileDiffSection key={file.id} file={file} showHeader={false} mode="unified" wrap />)
        : <div className="diff-empty-note">{tr("暂无文本差异")}</div>}
    </div>
  );
}

/** The diff of one file in a commit, or its uncommitted changes when `sha` is "". */
function FileDiff({ rootDir, sha, path, oldPath = "" }: { rootDir: string; sha: string; path: string; oldPath?: string }) {
  const { data, error } = useLoad(
    (signal) => AppService.getCommitDiff.with({ signal })(rootDir, sha, path, oldPath),
    [rootDir, sha, path, oldPath]
  );
  if (error) return <LoadError message={error} />;
  if (!data) return <div className="hist-note" role="status">{tr("正在计算差异…")}</div>;
  return (
    <>
      <DiffText diff={data.diff} />
      {data.truncated ? <div className="hist-note">{tr("差异过长，仅显示开头部分。")}</div> : null}
    </>
  );
}

function CommitFileItem({ rootDir, sha, file, defaultOpen }: { rootDir: string; sha: string; file: CommitFile; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const status = STATUS_META[file.status] ?? STATUS_META.modified!;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="hist-file">
      <button type="button" className="hist-file-toggle" aria-expanded={open} title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path} onClick={() => setOpen((v) => !v)}>
        <Chevron size={12} aria-hidden="true" />
        <span className={`diff-tab-dot diff-tab-dot--${status.tone}`} aria-label={status.label}>{status.short}</span>
        <span className="hist-file-name">{baseName(file.path)}</span>
        <span className="hist-file-dir">{file.path.slice(0, -baseName(file.path).length - 1)}</span>
        {file.additions > 0 ? <span className="diff-stat diff-stat--add">+{file.additions}</span> : null}
        {file.deletions > 0 ? <span className="diff-stat diff-stat--del">−{file.deletions}</span> : null}
      </button>
      {open ? <FileDiff rootDir={rootDir} sha={sha} path={file.path} oldPath={file.oldPath} /> : null}
    </div>
  );
}

/** What the list opened: a commit, or (commit null) the uncommitted changes of `path`. */
interface OpenEntry {
  commit: Commit | null;
  /** The file the user came from: shown first and expanded. */
  path: string;
}

function EntryDetail({ rootDir, entry, onBack }: { rootDir: string; entry: OpenEntry; onBack: () => void }) {
  const { commit, path } = entry;
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => backRef.current?.focus({ preventScroll: true }), []);
  return (
    <div className="hist-scroll scroller">
      <IconButton label={tr("返回历史列表")} className="hist-back" ref={backRef} onClick={onBack}>
        <ArrowLeft size={14} aria-hidden="true" />
      </IconButton>
      {commit ? (
        <>
          <h3 className="hist-title">{commit.subject || tr("（无提交说明）")}</h3>
          {commit.body ? <p className="hist-body">{commit.body}</p> : null}
          <div className="hist-meta">
            <CommitMeta commit={commit} />
            <button type="button" className="icon-btn hist-copy" data-tip={tr("复制提交编号")} aria-label={tr("复制提交编号")} onClick={() => void AppService.copyText(commit.sha)}>
              <Copy size={12} aria-hidden="true" />
            </button>
          </div>
          <CommitFiles rootDir={rootDir} sha={commit.sha} focusPath={path} />
        </>
      ) : (
        <>
          <h3 className="hist-title">{tr("未提交的变更")}</h3>
          <div className="hist-meta"><span title={path}>{baseName(path)}</span></div>
          <FileDiff rootDir={rootDir} sha="" path={path} />
        </>
      )}
    </div>
  );
}

function CommitFiles({ rootDir, sha, focusPath }: { rootDir: string; sha: string; focusPath: string }) {
  const { data, error } = useLoad((signal) => AppService.getCommitDetail.with({ signal })(rootDir, sha), [rootDir, sha]);
  if (error) return <LoadError message={error} />;
  if (!data) return <div className="hist-note" role="status">{tr("正在读取…")}</div>;
  const { files } = data;
  if (files.length === 0) return <div className="hist-note">{tr("此提交没有文件变更。")}</div>;
  const ordered = [...files.filter((f) => f.path === focusPath), ...files.filter((f) => f.path !== focusPath)];
  return (
    <>
      <div className="hist-files-head">{tr("{0} 个文件", files.length)}</div>
      {ordered.slice(0, MAX_LISTED_FILES).map((file) => (
        <CommitFileItem key={file.path} rootDir={rootDir} sha={sha} file={file} defaultOpen={file.path === focusPath || files.length === 1} />
      ))}
      {files.length > MAX_LISTED_FILES ? <div className="hist-note">{tr("还有 {0} 个文件未列出。", files.length - MAX_LISTED_FILES)}</div> : null}
    </>
  );
}

/** Keeps the list mounted (and scrolled) behind an opened entry, and returns the focus to it. */
function ListWithDetail({ rootDir, entry, onBack, children }: { rootDir: string; entry: OpenEntry | null; onBack: () => void; children: React.ReactNode }) {
  const listRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  return (
    <>
      <div
        ref={listRef}
        className="hist-scroll scroller"
        style={entry ? { display: "none" } : undefined}
        onClickCapture={(e) => { openerRef.current = (e.target as HTMLElement).closest("button"); }}
      >
        {children}
      </div>
      {entry ? (
        <EntryDetail
          key={`${entry.commit?.sha ?? ""}:${entry.path}`}
          rootDir={rootDir}
          entry={entry}
          onBack={() => {
            onBack();
            requestAnimationFrame(() => openerRef.current?.focus({ preventScroll: true }));
          }}
        />
      ) : null}
    </>
  );
}

function fileNote(commit: Commit): string | undefined {
  if (commit.status === "renamed" && commit.oldPath) return tr("由 {0} 重命名", commit.oldPath);
  if (commit.status === "added") return tr("创建文件");
  if (commit.status === "deleted") return tr("删除文件");
  return undefined;
}

/** The commits of the checkout, or of one file when `filePath` is set. */
function CommitList({ rootDir, baseBranch, versionLabel, filePath, refreshToken }: Pick<HistoryPanelProps, "rootDir" | "baseBranch" | "versionLabel" | "filePath" | "refreshToken">) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [reload, setReload] = useState(0);
  const [entry, setEntry] = useState<OpenEntry | null>(null);
  const { data, error, loading } = useLoad<CommitPage>(
    (signal) =>
      filePath
        ? AppService.getFileHistory.with({ signal })(rootDir, filePath, baseBranch, limit)
        : AppService.getRepoHistory.with({ signal })(rootDir, baseBranch, limit),
    [rootDir, filePath, baseBranch, limit, reload, refreshToken]
  );
  return (
    <ListWithDetail rootDir={rootDir} entry={entry} onBack={() => setEntry(null)}>
      <div className="hist-target">
        {filePath ? null : <GitBranch size={12} aria-hidden="true" />}
        <span title={filePath || versionLabel}>{filePath ? baseName(filePath) : versionLabel}</span>
        <button type="button" className="icon-btn" disabled={loading} data-tip={tr("刷新")} aria-label={tr("刷新")} onClick={() => setReload((n) => n + 1)}>
          <RefreshCw size={12} className={loading ? "icon-spin" : ""} aria-hidden="true" />
        </button>
      </div>
      {error ? <LoadError message={error} /> : null}
      {data?.uncommitted ? (
        <button type="button" className="hist-row" onClick={() => setEntry({ commit: null, path: filePath })}>
          <span className="hist-subject">{tr("未提交的变更")}</span>
          <span className="hist-meta">{tr("与最近一次提交相比")}</span>
        </button>
      ) : null}
      {data?.commits.map((commit) => (
        <CommitRow
          key={commit.sha}
          commit={commit}
          unsharedLabel={baseBranch ? tr("仅在草稿中") : tr("待推送")}
          note={fileNote(commit)}
          onOpen={() => setEntry({ commit, path: commit.path ?? "" })}
        />
      ))}
      {data && data.commits.length === 0 ? <div className="hist-note">{filePath ? tr("此文件尚未提交，暂无历史。") : tr("暂无提交记录。")}</div> : null}
      {!data && !error ? <div className="hist-note" role="status">{tr("正在读取…")}</div> : null}
      {data?.hasMore ? <LoadMore loading={loading} onClick={() => setLimit((n) => n + PAGE_SIZE)} /> : null}
    </ListWithDetail>
  );
}

/** `lines` is replaced or cleared whenever its numbers may have shifted, so reloading it is always safe. */
function LineList({ rootDir, lines, refreshToken, onFlushSave }: Pick<HistoryPanelProps, "rootDir" | "refreshToken" | "onFlushSave"> & { lines: LineTarget }) {
  // Kept with the lines it was raised for, so other lines start from one page again.
  const [more, setMore] = useState<{ lines: LineTarget; limit: number } | null>(null);
  const limit = more?.lines === lines ? more.limit : PAGE_SIZE;
  const [entry, setEntry] = useState<OpenEntry | null>(null);
  useEffect(() => setEntry(null), [lines]);
  const { data, error, loading } = useLoad<LineHistory>(
    async (signal) => {
      // Line numbers are counted in the file on disk.
      await onFlushSave();
      signal.throwIfAborted();
      return AppService.getLineHistory.with({ signal })(rootDir, lines.path, lines.from, lines.to, limit);
    },
    [rootDir, lines, limit, refreshToken],
    lines.followsCursor ? 250 : 0
  );
  const position = lines.from === lines.to ? tr("第 {0} 行", lines.from) : tr("第 {0}–{1} 行", lines.from, lines.to);
  return (
    <ListWithDetail rootDir={rootDir} entry={entry} onBack={() => setEntry(null)}>
      <div className="hist-target">
        <span title={lines.path}>{baseName(lines.path)}</span>
        <strong>{position}</strong>
        {loading ? <RefreshCw size={12} className="icon-spin" aria-label={tr("正在读取…")} /> : null}
      </div>
      {lines.text ? <blockquote className="hist-quote">{lines.text}</blockquote> : null}
      {error ? <LoadError message={error} /> : null}
      {data && !error ? (
        <div className={loading ? "hist-stale" : undefined} aria-busy={loading}>
          {!data.tracked ? (
            <div className="hist-note">{tr("此文件尚未提交，暂无历史。")}</div>
          ) : data.commits.length === 0 ? (
            <div className="hist-note">{tr("这些行尚未提交，暂无历史。")}</div>
          ) : data.uncommitted ? (
            <div className="hist-note">{tr("这些行包含未提交的变更，以下为已提交的历史。")}</div>
          ) : null}
          {data.commits.map(({ commit, diff }) => (
            <div key={commit.sha} className="hist-line-entry">
              <CommitRow commit={commit} onOpen={() => setEntry({ commit, path: parseUnifiedDiff(diff).files[0]?.displayPath ?? "" })} />
              {diff ? <DiffText diff={diff} /> : null}
            </div>
          ))}
          {data.hasMore ? <LoadMore loading={loading} onClick={() => setMore({ lines, limit: limit + PAGE_SIZE })} /> : null}
        </div>
      ) : null}
    </ListWithDetail>
  );
}

/** The right panel's history tab: commits of the checkout, of the open file, or of some of its lines. */
export function HistoryPanel(props: HistoryPanelProps) {
  useLocale();
  const { rootDir, isGitRepo, scope, filePath, lines } = props;
  if (!isGitRepo) {
    return (
      <div className="right-panel-body scroller panel-fade">
        <p className="rp-copy">{tr("查看历史需要使用 Git。初始化仅在本地创建版本记录，现有文件保持不变。")}</p>
        <button type="button" className="btn btn-primary" style={{ width: "100%" }} onClick={props.onRequestInitGit}>
          <GitBranch size={14} aria-hidden="true" />
          {tr("初始化 Git")}
        </button>
      </div>
    );
  }
  const scopes: [HistoryScope, string][] = [
    ["repo", tr("全部提交")],
    ["file", tr("当前文件")],
    ["line", tr("选中行")],
  ];
  return (
    <div className="hist-pane panel-fade">
      <div className="hist-scopes">
        <div className="segmented-control" role="group" aria-label={tr("历史范围")}>
          {scopes.map(([id, label]) => (
            <button key={id} type="button" className={`seg-btn ${scope === id ? "active" : ""}`} aria-pressed={scope === id} onClick={() => props.onScopeChange(id)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {scope === "line" ? (
        lines ? (
          <LineList key={`${rootDir}:${lines.path}`} rootDir={rootDir} lines={lines} refreshToken={props.refreshToken} onFlushSave={props.onFlushSave} />
        ) : (
          <div className="hist-note">{tr("在代码中单击或选中几行，或在文档中选中文本后点击工具栏的历史图标，即可查看这些行的变更记录。")}</div>
        )
      ) : scope === "file" && !filePath ? (
        <div className="hist-note">{tr("打开文件后即可查看其历史。")}</div>
      ) : (
        <CommitList
          key={`${rootDir}:${scope}:${scope === "file" ? filePath : ""}`}
          rootDir={rootDir}
          baseBranch={props.baseBranch}
          versionLabel={props.versionLabel}
          filePath={scope === "file" ? filePath : ""}
          refreshToken={props.refreshToken}
        />
      )}
    </div>
  );
}
