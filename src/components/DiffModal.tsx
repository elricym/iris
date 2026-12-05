import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Columns2,
  FileDiff,
  Folder,
  Layers,
  Rows3,
  WrapText,
} from "lucide-react";
import { AppService, type TaskInfo } from "../mygo";
import {
  filesForSelection,
  parseUnifiedDiff,
  type DiffHunk,
  type DiffSegment,
  type DiffSideLine,
  type ParsedDiffFile,
} from "../lib/diffParser";
import { NativeDialog } from "./NativeDialog";
import { CodeBlockActionButton, CodeBlockCopyButton } from "./CodeBlock";

interface DiffModalProps {
  open: boolean;
  onClose: () => void;
  task: TaskInfo | null;
  /** Human title for agent drafts (instead of the branch-like title). */
  displayTitle?: string;
}

type DiffViewMode = "split" | "unified";

const SPLIT_MIN_WIDTH = 680;

const STATUS_META: Record<string, { label: string; short: string; tone: string }> = {
  added: { label: "新增", short: "A", tone: "added" },
  deleted: { label: "删除", short: "D", tone: "deleted" },
  renamed: { label: "重命名", short: "R", tone: "renamed" },
  modified: { label: "修改", short: "M", tone: "modified" },
};

function renderLineContent(text: string, segments?: DiffSegment[], sideType?: "removed" | "added") {
  if (!text) {
    return "\u00A0";
  }
  if (!segments || segments.length === 0) {
    return text;
  }
  const markClass =
    sideType === "removed"
      ? "diff-inline-mark diff-inline-mark--del"
      : "diff-inline-mark diff-inline-mark--add";

  return segments.map((seg, i) =>
    seg.emphasized ? (
      <mark key={i} className={markClass}>
        {seg.text}
      </mark>
    ) : (
      <React.Fragment key={i}>{seg.text}</React.Fragment>
    )
  );
}

function SplitCell({
  side,
  line,
}: {
  side: "left" | "right";
  line: DiffSideLine | null;
}) {
  if (!line) {
    return (
      <div
        className={`diff-cell diff-cell--${side} diff-cell--empty`}
        data-empty="true"
        aria-hidden="true"
      >
        <span className="diff-gutter" />
        <span className="diff-sign" />
        <span className="diff-code">&nbsp;</span>
      </div>
    );
  }

  const sign = line.type === "removed" ? "−" : line.type === "added" ? "+" : "";
  const sideType = line.type === "removed" || line.type === "added" ? line.type : undefined;

  return (
    <div
      className={`diff-cell diff-cell--${side} diff-cell--${line.type}`}
      data-line-type={line.type}
    >
      <span className="diff-gutter" aria-hidden="true">
        {line.lineNo}
      </span>
      <span className="diff-sign" aria-hidden="true">
        {sign}
      </span>
      <span className="diff-code">{renderLineContent(line.text, line.segments, sideType)}</span>
    </div>
  );
}

function HunkSection({
  hunk,
  mode,
  wrap,
}: {
  hunk: DiffHunk;
  mode: DiffViewMode;
  wrap: boolean;
}) {
  const startLine = hunk.newStart > 0 ? hunk.newStart : hunk.oldStart;
  const locationLabel = startLine > 0 ? `第 ${startLine} 行起` : "文件变更";

  return (
    <section className="diff-hunk">
      <div className="diff-hunk-bar" title={hunk.header}>
        <span className="diff-hunk-loc">{locationLabel}</span>
        {hunk.contextHeading ? (
          <span className="diff-hunk-context" title={hunk.contextHeading}>
            {hunk.contextHeading}
          </span>
        ) : null}
      </div>

      {mode === "unified" ? (
        <div className="diff-unified-wrap" data-wrap={wrap ? "true" : "false"}>
          <div className="diff-unified-list">
            {hunk.unifiedLines.map((line, idx) => {
              const sign = line.type === "removed" ? "−" : line.type === "added" ? "+" : "";
              const sideType =
                line.type === "removed" || line.type === "added" ? line.type : undefined;
              return (
                <div
                  key={idx}
                  className={`diff-unified-row diff-cell--${line.type}`}
                  data-line-type={line.type}
                >
                  <span className="diff-gutter diff-gutter--old" aria-hidden="true">
                    {line.oldLineNo ?? ""}
                  </span>
                  <span className="diff-gutter diff-gutter--new" aria-hidden="true">
                    {line.newLineNo ?? ""}
                  </span>
                  <span className="diff-sign" aria-hidden="true">
                    {sign}
                  </span>
                  <span className="diff-code">
                    {renderLineContent(line.text, line.segments, sideType)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : wrap ? (
        <div className="diff-split-grid" data-wrap="true">
          {hunk.splitRows.map((row, idx) => (
            <div key={idx} className="diff-split-row" data-row-kind={row.kind}>
              <SplitCell side="left" line={row.left} />
              <SplitCell side="right" line={row.right} />
            </div>
          ))}
        </div>
      ) : (
        <div className="diff-nowrap-split" data-wrap="false">
          <div className="diff-nowrap-pane diff-nowrap-pane--left scroller">
            <div className="diff-nowrap-track">
              {hunk.splitRows.map((row, idx) => (
                <SplitCell key={idx} side="left" line={row.left} />
              ))}
            </div>
          </div>
          <div className="diff-nowrap-pane diff-nowrap-pane--right scroller">
            <div className="diff-nowrap-track">
              {hunk.splitRows.map((row, idx) => (
                <SplitCell key={idx} side="right" line={row.right} />
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function FileDiffSection({
  file,
  showHeader,
  mode,
  wrap,
}: {
  file: ParsedDiffFile;
  showHeader: boolean;
  mode: DiffViewMode;
  wrap: boolean;
}) {
  const meta = STATUS_META[file.status] ?? STATUS_META.modified!;

  return (
    <div className="diff-file-block">
      {showHeader ? (
        <div className="diff-file-banner">
          <div className="diff-file-banner-main">
            <span className={`diff-status-badge diff-status-badge--${meta.tone}`}>
              {meta.label}
            </span>
            <span className="diff-file-path" title={file.displayPath}>
              {file.status === "renamed" && file.oldPath && file.newPath
                ? `${file.oldPath} → ${file.newPath}`
                : file.displayPath}
            </span>
          </div>
          <div className="diff-stat-group">
            {file.additions > 0 ? (
              <span className="diff-stat diff-stat--add">+{file.additions}</span>
            ) : null}
            {file.deletions > 0 ? (
              <span className="diff-stat diff-stat--del">−{file.deletions}</span>
            ) : null}
          </div>
        </div>
      ) : null}

      {file.isBinary ? (
        <div className="diff-empty-note">二进制文件已变更，暂不支持逐行文本对比。</div>
      ) : file.hunks.length === 0 ? (
        <div className="diff-empty-note">文件属性已变更，无文本内容差异。</div>
      ) : (
        file.hunks.map((hunk, idx) => (
          <HunkSection key={idx} hunk={hunk} mode={mode} wrap={wrap} />
        ))
      )}
    </div>
  );
}

type FileStat = { additions: number; deletions: number };

type FileGroup = {
  dir: string;
  files: { path: string; name: string; status: string; committed: boolean }[];
};

function splitPath(path: string): { dir: string; name: string } {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? { dir: "", name: path } : { dir: path.slice(0, idx), name: path.slice(idx + 1) };
}

/** Groups changed files by directory (root first, then alphabetical) so long paths stay scannable. */
function groupChangedFiles(files: TaskInfo["changedFiles"]): FileGroup[] {
  const byDir = new Map<string, FileGroup>();
  for (const f of files) {
    const { dir, name } = splitPath(f.path);
    let group = byDir.get(dir);
    if (!group) {
      group = { dir, files: [] };
      byDir.set(dir, group);
    }
    group.files.push({ path: f.path, name, status: f.status, committed: f.committed });
  }
  const groups = [...byDir.values()];
  groups.sort((a, b) => (a.dir === "" ? -1 : b.dir === "" ? 1 : a.dir.localeCompare(b.dir)));
  for (const g of groups) g.files.sort((a, b) => a.name.localeCompare(b.name));
  return groups;
}

const SIDEBAR_MIN_WIDTH = 760;

export function DiffModal({ open, onClose, task, displayTitle }: DiffModalProps) {
  const [selectedFile, setSelectedFile] = useState("");
  const [diffText, setDiffText] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState("");
  const [wrap, setWrap] = useState(true);
  const [preferredMode, setPreferredMode] = useState<DiffViewMode>("split");
  const [isCompact, setIsCompact] = useState(false);
  const [hideSidebar, setHideSidebar] = useState(false);
  const [fileStats, setFileStats] = useState<Record<string, FileStat>>({});
  const cardRef = useRef<HTMLDivElement>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const groups = useMemo(() => groupChangedFiles(task?.changedFiles ?? []), [task]);
  const orderedPaths = useMemo(() => groups.flatMap((g) => g.files.map((f) => f.path)), [groups]);

  useEffect(() => {
    if (!open || !task) return;
    setSelectedFile(orderedPaths[0] ?? "");
    setFileStats({});
  }, [open, task, orderedPaths]);

  // Prefetch the combined diff once so every file in the list can show its +/− counts up front.
  useEffect(() => {
    if (!open || !task) return;
    let cancelled = false;
    AppService.getTaskDiff(task.worktreePath, task.baseBranch, "")
      .then((d) => {
        if (cancelled) return;
        const all = parseUnifiedDiff(d || "");
        if (!all.isStructured) return;
        setFileStats((prev) => {
          const next = { ...prev };
          for (const f of all.files) next[f.displayPath] = { additions: f.additions, deletions: f.deletions };
          return next;
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, task]);

  useEffect(() => {
    if (!open || !task) return;
    let cancelled = false;
    setLoading(true);
    setErrorText("");
    AppService.getTaskDiff(task.worktreePath, task.baseBranch, selectedFile)
      .then((d) => {
        if (cancelled) return;
        setDiffText(d || "");
      })
      .catch((err) => {
        if (cancelled) return;
        setDiffText("");
        setErrorText(`读取差异失败：${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    viewportRef.current?.scrollTo({ top: 0 });
    return () => {
      cancelled = true;
    };
  }, [open, task, selectedFile]);

  // Adaptively switch between side-by-side and single-column unified view based on container width,
  // and fold the file list into a dropdown when the dialog itself gets narrow.
  useEffect(() => {
    if (!open) return;
    const card = cardRef.current;
    const layout = layoutRef.current;
    if (!card || !layout) return;

    const measure = () => {
      const cardWidth = card.getBoundingClientRect().width;
      const layoutWidth = layout.getBoundingClientRect().width;
      if (cardWidth > 0) setIsCompact(cardWidth < SPLIT_MIN_WIDTH);
      if (layoutWidth > 0) setHideSidebar(layoutWidth < SIDEBAR_MIN_WIDTH);
    };

    measure();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    observer.observe(layout);
    return () => observer.disconnect();
  }, [open]);

  const parsed = useMemo(
    () => parseUnifiedDiff(diffText, selectedFile),
    [diffText, selectedFile]
  );
  const visibleFiles = useMemo(() => filesForSelection(parsed.files, selectedFile), [parsed.files, selectedFile]);

  // Fill in stats learned from per-file loads (e.g. untracked files missing from the combined diff).
  useEffect(() => {
    if (loading || !selectedFile || !parsed.isStructured) return;
    const match =
      parsed.files.find((f) => f.displayPath === selectedFile) ??
      (parsed.files.length === 1 ? parsed.files[0] : undefined);
    if (!match) return;
    const stat = { additions: match.additions, deletions: match.deletions };
    setFileStats((prev) => {
      const cur = prev[selectedFile];
      if (cur && cur.additions === stat.additions && cur.deletions === stat.deletions) return prev;
      return { ...prev, [selectedFile]: stat };
    });
  }, [loading, selectedFile, parsed]);

  // Keep the active row visible when navigating with prev/next.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const active = list.querySelector<HTMLElement>('[aria-current="true"]');
    active?.scrollIntoView({ block: "nearest" });
  }, [selectedFile, hideSidebar]);

  if (!task) return null;

  const effectiveMode: DiffViewMode = isCompact ? "unified" : preferredMode;
  const autoCollapsed = preferredMode === "split" && isCompact;
  // Plain words for the two sides; branch names stay available as tooltips.
  const baseLabel = "正式版";
  const draftLabel = "这份草稿";
  const baseBranchHint = task.baseBranch || "main";
  const draftBranchHint = task.branch || "";
  const fileCount = task.changedFiles.length;
  const currentIndex = selectedFile ? orderedPaths.indexOf(selectedFile) : -1;
  const selectedMeta = task.changedFiles.find((f) => f.path === selectedFile);
  const selectedStatus = STATUS_META[selectedMeta?.status ?? ""] ?? STATUS_META.modified!;
  const selectedParts = splitPath(selectedFile);

  const goTo = (offset: number) => {
    if (orderedPaths.length === 0) return;
    const nextIndex =
      currentIndex < 0
        ? offset > 0
          ? 0
          : orderedPaths.length - 1
        : Math.min(orderedPaths.length - 1, Math.max(0, currentIndex + offset));
    setSelectedFile(orderedPaths[nextIndex]!);
  };

  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>("button.diff-nav-item")
    );
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    const target = items[Math.min(items.length - 1, Math.max(0, idx + (e.key === "ArrowDown" ? 1 : -1)))];
    if (target) {
      target.focus();
      target.click();
    }
  };

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      lightDismiss
      size="wide"
      bodyClassName="diff-dialog-body"
      title={
        <>
          <FileDiff size={17} aria-hidden="true" />
          <span className="diff-dialog-title-text">{displayTitle ?? task.title} · 改了什么</span>
        </>
      }
      subtitle={`对比正式版和这份草稿${fileCount > 0 ? `，共 ${fileCount} 个文件有改动` : ""}`}
      footer={
        <div className="diff-dialog-footer">
          <div className="diff-footer-meta">
            {parsed.isStructured ? (
              <>
                <span className="diff-stat diff-stat--add">+{parsed.totalAdditions} 新增</span>
                <span className="diff-stat diff-stat--del">−{parsed.totalDeletions} 删除</span>
              </>
            ) : null}
            {autoCollapsed ? (
              <span className="diff-compact-hint">窗口较窄，已自动切换为单栏视图</span>
            ) : null}
          </div>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
      }
    >
      <div ref={layoutRef} className="diff-layout" data-sidebar={hideSidebar ? "hidden" : "shown"}>
        {!hideSidebar && fileCount > 0 ? (
          <nav className="diff-nav" aria-label="变更文件">
            <div className="diff-nav-head">
              <span className="diff-nav-title">变更文件</span>
              <span className="diff-nav-count">{fileCount}</span>
            </div>
            <div ref={listRef} className="diff-nav-list scroller" onKeyDown={handleListKeyDown}>
              <button
                type="button"
                className={`diff-nav-item diff-nav-item--all${selectedFile === "" ? " is-active" : ""}`}
                aria-current={selectedFile === "" ? "true" : undefined}
                onClick={() => setSelectedFile("")}
              >
                <Layers size={13} aria-hidden="true" className="diff-nav-all-icon" />
                <span className="diff-nav-name">全部变更</span>
              </button>
              {groups.map((group) => (
                <div key={group.dir || "/"} className="diff-nav-group">
                  {group.dir ? (
                    <div className="diff-nav-dir" title={group.dir}>
                      <Folder size={12} aria-hidden="true" />
                      <span>{group.dir}</span>
                    </div>
                  ) : null}
                  {group.files.map((f) => {
                    const meta = STATUS_META[f.status] ?? STATUS_META.modified!;
                    const active = selectedFile === f.path;
                    const stat = fileStats[f.path];
                    return (
                      <button
                        key={f.path}
                        type="button"
                        className={`diff-nav-item${active ? " is-active" : ""}${group.dir ? " is-nested" : ""}`}
                        aria-current={active ? "true" : undefined}
                        onClick={() => setSelectedFile(f.path)}
                        title={`${meta.label} · ${f.path}`}
                      >
                        <span
                          className={`diff-tab-dot diff-tab-dot--${meta.tone}`}
                          aria-label={meta.label}
                        >
                          {meta.short}
                        </span>
                        <span className="diff-nav-name">{f.name}</span>
                        {stat && (stat.additions > 0 || stat.deletions > 0) ? (
                          <span className="diff-nav-stat" aria-hidden="true">
                            {stat.additions > 0 ? (
                              <span className="diff-stat diff-stat--add">+{stat.additions}</span>
                            ) : null}
                            {stat.deletions > 0 ? (
                              <span className="diff-stat diff-stat--del">−{stat.deletions}</span>
                            ) : null}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </nav>
        ) : null}

        <div
          ref={cardRef}
          className="diff-card"
          data-mode={effectiveMode}
          data-wrap={wrap ? "true" : "false"}
        >
          <div className="diff-toolbar">
            <div className="diff-toolbar-left">
              {hideSidebar && fileCount > 0 ? (
                <select
                  className="diff-file-select"
                  aria-label="切换变更文件"
                  value={selectedFile}
                  onChange={(e) => setSelectedFile(e.target.value)}
                >
                  <option value="">全部变更（{fileCount} 个文件）</option>
                  {orderedPaths.map((path) => {
                    const meta =
                      STATUS_META[task.changedFiles.find((f) => f.path === path)?.status ?? ""] ??
                      STATUS_META.modified!;
                    return (
                      <option key={path} value={path}>
                        {meta.short} · {path}
                      </option>
                    );
                  })}
                </select>
              ) : selectedFile ? (
                <div className="diff-toolbar-file" title={`${selectedStatus.label} · ${selectedFile}`}>
                  <span className={`diff-status-badge diff-status-badge--${selectedStatus.tone}`}>
                    {selectedStatus.label}
                  </span>
                  <span className="diff-toolbar-title">{selectedParts.name}</span>
                  {selectedParts.dir ? (
                    <span className="diff-toolbar-dir">{selectedParts.dir}</span>
                  ) : null}
                </div>
              ) : (
                <div className="diff-toolbar-file">
                  <Layers size={14} aria-hidden="true" className="diff-toolbar-icon" />
                  <span className="diff-toolbar-title">全部变更</span>
                  <span className="diff-toolbar-dir">{fileCount} 个文件</span>
                </div>
              )}
              {parsed.isStructured && !loading ? (
                <div className="diff-stat-group">
                  {parsed.totalAdditions > 0 ? (
                    <span className="diff-stat diff-stat--add">+{parsed.totalAdditions}</span>
                  ) : null}
                  {parsed.totalDeletions > 0 ? (
                    <span className="diff-stat diff-stat--del">−{parsed.totalDeletions}</span>
                  ) : null}
                </div>
              ) : null}
            </div>

            {fileCount > 1 ? (
              <div className="diff-pager" role="group" aria-label="逐个文件浏览">
                <CodeBlockActionButton
                  aria-label="上一个文件"
                  title="上一个文件"
                  disabled={currentIndex === 0}
                  onClick={() => goTo(-1)}
                >
                  <ChevronUp size={14} aria-hidden="true" />
                </CodeBlockActionButton>
                <span className="diff-pager-pos" aria-live="polite">
                  {currentIndex >= 0 ? `${currentIndex + 1} / ${fileCount}` : `— / ${fileCount}`}
                </span>
                <CodeBlockActionButton
                  aria-label="下一个文件"
                  title="下一个文件"
                  disabled={currentIndex === fileCount - 1}
                  onClick={() => goTo(1)}
                >
                  <ChevronDown size={14} aria-hidden="true" />
                </CodeBlockActionButton>
              </div>
            ) : null}

            <div className="diff-toolbar-actions">
              <div className="diff-mode-switch" role="group" aria-label="对比视图布局">
                <button
                  type="button"
                  className={`diff-mode-btn ${preferredMode === "split" ? "is-active" : ""}`}
                  aria-pressed={preferredMode === "split"}
                  onClick={() => setPreferredMode("split")}
                  title={
                    autoCollapsed
                      ? "双栏对比（当前窗口较窄，拉宽后自动恢复双栏）"
                      : "左右双栏对比"
                  }
                >
                  <Columns2 size={13} aria-hidden="true" />
                  <span className="diff-mode-label">双栏</span>
                </button>
                <button
                  type="button"
                  className={`diff-mode-btn ${preferredMode === "unified" ? "is-active" : ""}`}
                  aria-pressed={preferredMode === "unified"}
                  onClick={() => setPreferredMode("unified")}
                  title="单栏合并对比"
                >
                  <Rows3 size={13} aria-hidden="true" />
                  <span className="diff-mode-label">单栏</span>
                </button>
              </div>

              <CodeBlockActionButton
                aria-label="切换自动换行"
                aria-pressed={wrap}
                title={wrap ? "关闭自动换行（横向滚动）" : "开启自动换行"}
                onClick={() => setWrap((v) => !v)}
              >
                <WrapText size={14} aria-hidden="true" />
              </CodeBlockActionButton>

              <CodeBlockCopyButton value={diffText} label="复制差异内容" />
            </div>
          </div>

          <div ref={viewportRef} className="diff-viewport scroller" tabIndex={0}>
            {loading ? (
              <div className="diff-empty-note">正在计算差异…</div>
            ) : errorText ? (
              <div className="diff-empty-note diff-empty-note--error">{errorText}</div>
            ) : !parsed.isStructured ? (
              <div className="diff-empty-note">
                {diffText.trim() || (selectedFile ? "此文件没有内容差异。" : "暂无可显示的文本差异。")}
              </div>
            ) : visibleFiles.length === 0 ? (
              <div className="diff-empty-note">此文件没有内容差异（可能只是权限或换行符变化）。</div>
            ) : (
              <>
                {effectiveMode === "split" ? (
                  <div className="diff-col-headers" aria-hidden="true">
                    <div className="diff-col-header diff-col-header--left" title={`分支 ${baseBranchHint}`}>
                      <span className="diff-col-label">{baseLabel}</span>
                    </div>
                    <div
                      className="diff-col-header diff-col-header--right"
                      title={draftBranchHint ? `分支 ${draftBranchHint}` : undefined}
                    >
                      <span className="diff-col-label">{draftLabel}</span>
                    </div>
                  </div>
                ) : null}

                {visibleFiles.map((file) => (
                  <FileDiffSection
                    key={file.id}
                    file={file}
                    showHeader={visibleFiles.length > 1 || selectedFile === ""}
                    mode={effectiveMode}
                    wrap={wrap}
                  />
                ))}
              </>
            )}
          </div>
        </div>
      </div>
    </NativeDialog>
  );
}
