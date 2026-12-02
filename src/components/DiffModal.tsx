import React, { useEffect, useMemo, useRef, useState } from "react";
import { Columns2, FileDiff, Rows3, WrapText } from "lucide-react";
import { AppService, type TaskInfo } from "../mygo";
import {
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
      <div className="diff-hunk-bar">
        <span className="diff-hunk-loc">{locationLabel}</span>
        {hunk.contextHeading ? (
          <span className="diff-hunk-context" title={hunk.contextHeading}>
            {hunk.contextHeading}
          </span>
        ) : null}
        <span className="diff-hunk-raw">{hunk.header}</span>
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

export function DiffModal({ open, onClose, task }: DiffModalProps) {
  const [selectedFile, setSelectedFile] = useState("");
  const [diffText, setDiffText] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState("");
  const [wrap, setWrap] = useState(true);
  const [preferredMode, setPreferredMode] = useState<DiffViewMode>("split");
  const [isCompact, setIsCompact] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || !task) return;
    const first = task.changedFiles[0]?.path ?? "";
    setSelectedFile(first);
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
    return () => {
      cancelled = true;
    };
  }, [open, task, selectedFile]);

  // Adaptively switch between side-by-side and single-column unified view based on container width
  useEffect(() => {
    if (!open) return;
    const el = cardRef.current;
    if (!el) return;

    const updateCompact = (width: number) => {
      if (width <= 0) return;
      setIsCompact(width < SPLIT_MIN_WIDTH);
    };

    updateCompact(el.getBoundingClientRect().width);

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        updateCompact(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [open]);

  const parsed = useMemo(
    () => parseUnifiedDiff(diffText, selectedFile),
    [diffText, selectedFile]
  );

  if (!task) return null;

  const effectiveMode: DiffViewMode = isCompact ? "unified" : preferredMode;
  const autoCollapsed = preferredMode === "split" && isCompact;
  const blockTitle = selectedFile || `全部变更 (${task.changedFiles.length} 个文件)`;
  const baseLabel = task.baseBranch || "main";
  const draftLabel = task.branch || "当前草稿";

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
          <span className="diff-dialog-title-text">变更对比 · {task.title}</span>
        </>
      }
      subtitle={`基准 ${baseLabel} → 当前草稿 ${draftLabel}`}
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
      {task.changedFiles.length > 0 ? (
        <div className="diff-file-tabs scroller" role="tablist" aria-label="变更文件切换">
          <button
            type="button"
            role="tab"
            aria-selected={selectedFile === ""}
            className={`btn btn-sm diff-file-tab ${selectedFile === "" ? "btn-primary" : ""}`}
            onClick={() => setSelectedFile("")}
          >
            全部文件 ({task.changedFiles.length})
          </button>
          {task.changedFiles.map((f) => {
            const meta = STATUS_META[f.status] ?? STATUS_META.modified!;
            const active = selectedFile === f.path;
            return (
              <button
                key={f.path}
                type="button"
                role="tab"
                aria-selected={active}
                className={`btn btn-sm diff-file-tab ${active ? "btn-primary" : ""}`}
                onClick={() => setSelectedFile(f.path)}
                title={`${meta.label} · ${f.path}`}
              >
                <span
                  className={`diff-tab-dot diff-tab-dot--${meta.tone}${active ? " is-active" : ""}`}
                  aria-hidden="true"
                >
                  {meta.short}
                </span>
                <span className="diff-tab-path">{f.path}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <div
        ref={cardRef}
        className="diff-card"
        data-mode={effectiveMode}
        data-wrap={wrap ? "true" : "false"}
      >
        <div className="diff-toolbar">
          <div className="diff-toolbar-left">
            <FileDiff size={14} aria-hidden="true" className="diff-toolbar-icon" />
            <span className="diff-toolbar-title" title={blockTitle}>
              {blockTitle}
            </span>
            {parsed.isStructured ? (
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

        <div className="diff-viewport scroller" tabIndex={0}>
          {loading ? (
            <div className="diff-empty-note">正在计算差异…</div>
          ) : errorText ? (
            <div className="diff-empty-note diff-empty-note--error">{errorText}</div>
          ) : !parsed.isStructured ? (
            <div className="diff-empty-note">
              {diffText.trim() || "暂无可显示的文本差异。"}
            </div>
          ) : (
            <>
              {effectiveMode === "split" ? (
                <div className="diff-col-headers" aria-hidden="true">
                  <div className="diff-col-header diff-col-header--left">
                    <span className="diff-col-label">修改前</span>
                    <span className="diff-col-branch">{baseLabel}</span>
                  </div>
                  <div className="diff-col-header diff-col-header--right">
                    <span className="diff-col-label">修改后</span>
                    <span className="diff-col-branch">{draftLabel}</span>
                  </div>
                </div>
              ) : null}

              {parsed.files.map((file) => (
                <FileDiffSection
                  key={file.id}
                  file={file}
                  showHeader={parsed.files.length > 1 || selectedFile === ""}
                  mode={effectiveMode}
                  wrap={wrap}
                />
              ))}
            </>
          )}
        </div>
      </div>
    </NativeDialog>
  );
}
