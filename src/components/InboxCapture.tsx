import { getLocale, tr } from "../i18n";
import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { isMyGo } from "mygo-runtime";
import { ArrowRight, File as FileIcon, FileText, Folder, GitBranch, Inbox, Link2, RefreshCw, X } from "lucide-react";
import { AppService, type ProviderStatus, type IngestBlob, type IngestResult } from "../mygo";
import { NativeDialog } from "./NativeDialog";
import { providerNames } from "../lib/plugins";
import { getRunnerIcon } from "../lib/codeIcons";
import type { Notify } from "../lib/notify";
import {
  INBOX_DROP_ZONE_ATTR,
  MAX_INBOX_BLOB_BYTES,
  basename,
  blobDisplayName,
  emptyPayload,
  fileToBase64,
  isEditableTarget,
  isExternalDragTypes,
  isPayloadEmpty,
  mergePayload,
  payloadCount,
  payloadFromDrop,
  pickDefaultRunner,
  splitPastedText,
  type InboxPayload,
  type InboxRunner,
} from "../lib/inbox";

export interface InboxJob {
  taskId: string;
  title: string;
  runner: string;
  status: "running" | "done" | "error" | "stopped";
  itemCount: number;
  startedAt: string;
}

/** Imperative entry points used by the top-bar button and the window's native file-drop router. */
export interface InboxCaptureHandle {
  open: () => void;
  /** Adds material and opens the sheet. */
  add: (incoming: Partial<InboxPayload>) => void;
  isOpen: () => boolean;
}

interface InboxCaptureProps {
  /** Take pastes only while a knowledge base is open. */
  enabled: boolean;
  providers: InboxRunner[];
  repoPath: string;
  isGitRepo: boolean;
  env: ProviderStatus | null;
  jobs: InboxJob[];
  onOpenChange?: (open: boolean) => void;
  onRequestInitGit: () => void;
  onStarted: (res: IngestResult, runner: InboxRunner) => void;
  onOpenJob: (taskId: string) => void;
  onNotify: Notify;
}

const JOB_STATUS_LABEL: Record<InboxJob["status"], string> = {
  get running() { return tr("整理中"); },
  get done() { return tr("已完成"); },
  get error() { return tr("失败"); },
  get stopped() { return tr("已停止"); },
};

/**
 * The inbox sheet. Material reaches it only on purpose: dropped on the sheet or on the 收件 button
 * (files arrive as native paths through the window's onFileDrop router, see App), pasted outside
 * text fields, or pasted into the sheet. Dropping a file anywhere else views it instead.
 * Confirming hands everything to the inbox agent, which files it into a fresh isolated draft.
 */
export const InboxCapture = forwardRef<InboxCaptureHandle, InboxCaptureProps>(function InboxCapture(
  { providers, enabled, repoPath, isGitRepo, env, jobs, onOpenChange, onRequestInitGit, onStarted, onOpenJob, onNotify },
  ref
) {
  const [sheetOpen, setSheetOpen] = useState(false);
  const [zoneActive, setZoneActive] = useState(false);
  const [payload, setPayload] = useState<InboxPayload>(() => emptyPayload());
  const [note, setNote] = useState("");
  const [runner, setRunner] = useState<InboxRunner>(() => pickDefaultRunner(env, providers));
  const [runnerTouched, setRunnerTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const submittingRef = useRef(false);
  submittingRef.current = submitting;
  const sheetOpenRef = useRef(false);
  sheetOpenRef.current = sheetOpen && enabled;
  const startButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!runnerTouched || !providers.includes(runner)) setRunner(pickDefaultRunner(env, providers));
  }, [env, runnerTouched, providers, runner]);

  useEffect(() => {
    onOpenChange?.(sheetOpen && enabled);
  }, [enabled, onOpenChange, sheetOpen]);

  const add = useCallback((incoming: Partial<InboxPayload>) => {
    if (!enabledRef.current || submittingRef.current) return;
    setPayload((prev) => mergePayload(prev, incoming));
    setSheetOpen(true);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      open: () => {
        if (enabledRef.current) setSheetOpen(true);
      },
      add,
      isOpen: () => sheetOpenRef.current,
    }),
    [add]
  );

  // Paste anywhere that is not a text field (or into the sheet's paste zone).
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (!enabledRef.current || submittingRef.current) return;
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      const cd = e.clipboardData;
      if (!cd) return;
      const files = Array.from(cd.files ?? []);
      const split = splitPastedText(files.length > 0 ? "" : cd.getData("text/plain"));
      const incoming = { ...emptyPayload(), files, urls: split.urls, texts: split.texts };
      if (isPayloadEmpty(incoming)) return;
      e.preventDefault();
      add(incoming);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [add]);

  // DOM drops on the sheet: links and text (and files in the browser preview).
  const zoneHandlers = {
    onDragOver: (e: React.DragEvent) => {
      if (submitting || !isExternalDragTypes(e.dataTransfer?.types ? Array.from(e.dataTransfer.types) : null)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!zoneActive) setZoneActive(true);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setZoneActive(false);
    },
    onDrop: (e: React.DragEvent) => {
      setZoneActive(false);
      if (submitting) return;
      e.preventDefault();
      const incoming = payloadFromDrop(e.dataTransfer, !isMyGo());
      if (!isPayloadEmpty(mergePayload(emptyPayload(), incoming))) add(incoming);
    },
  };

  const closeSheet = useCallback(() => {
    if (submittingRef.current) return;
    setSheetOpen(false);
    setPayload(emptyPayload());
    setNote("");
  }, []);

  const removeItem = useCallback((kind: keyof InboxPayload, index: number) => {
    setPayload((prev) => ({ ...prev, [kind]: (prev[kind] as unknown[]).filter((_, i) => i !== index) }));
  }, []);

  const handleStart = async () => {
    if (isPayloadEmpty(payload) || submitting) return;
    if (!isGitRepo) {
      onRequestInitGit();
      return;
    }
    setSubmitting(true);
    try {
      const blobs: IngestBlob[] = [];
      const tooBig: string[] = [];
      for (const [i, f] of payload.files.entries()) {
        const name = blobDisplayName(f, i);
        if (f.size > MAX_INBOX_BLOB_BYTES) {
          tooBig.push(name);
          continue;
        }
        blobs.push({ name, base64: await fileToBase64(f) });
      }
      if (tooBig.length > 0) {
        onNotify(tr("{0} 超过 25 MB，请从 Finder 拖入文件。", tooBig.join(getLocale() === "en" ? ", " : "、")), "warning");
        if (blobs.length === 0 && payload.paths.length + payload.urls.length + payload.texts.length === 0) return;
      }
      const res = await AppService.ingestToProject(repoPath, runner, {
        paths: payload.paths,
        blobs,
        urls: payload.urls,
        texts: payload.texts,
        note: note.trim(),
      });
      onStarted(res, runner);
      setSheetOpen(false);
      setPayload(emptyPayload());
      setNote("");
    } catch (err) {
      onNotify(tr("无法启动资料导入：{0}", err instanceof Error ? err.message : String(err)), "error");
    } finally {
      setSubmitting(false);
    }
  };

  const count = payloadCount(payload);
  const runnerAvailable = providers.includes(runner) && Boolean(env?.[runner]?.available);
  const anyRunner = providers.some((r) => env?.[r]?.available);
  const recentJobs = useMemo(() => jobs.slice(0, 5), [jobs]);

  useEffect(() => {
    if (sheetOpen && count > 0) {
      window.requestAnimationFrame(() => startButtonRef.current?.focus());
    }
  }, [sheetOpen, count]);

  return (
    <>
      <NativeDialog
        open={sheetOpen && enabled}
        onClose={closeSheet}
        lightDismiss={!submitting}
        title={
          <>
            <Inbox size={16} />
            {tr("资料导入")}
          </>
        }
        subtitle={tr("Agent 将按项目结构整理资料，并保存至独立草稿。")}
        footer={
          <>
            <button type="button" className="btn" onClick={closeSheet} disabled={submitting}>
              {tr("取消")}
            </button>
            {isGitRepo ? (
              <button
                ref={startButtonRef}
                type="button"
                className="btn btn-primary"
                onClick={() => void handleStart()}
                disabled={count === 0 || submitting || !runnerAvailable}
              >
                {submitting ? (
                  <>
                    <RefreshCw size={14} className="icon-spin" />
                    {tr("正在创建草稿…")}
                  </>
                ) : (
                  <>
                    <ArrowRight size={14} />
                    {tr("开始整理")}{count > 0 ? tr(" {0} 项", count) : ""}
                  </>
                )}
              </button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={onRequestInitGit}>
                <GitBranch size={14} />
                {tr("初始化 Git")}
              </button>
            )}
          </>
        }
      >
        <div className="inbox-sheet-body" {...{ [INBOX_DROP_ZONE_ATTR]: "" }} {...zoneHandlers}>
          {!isGitRepo ? (
            <div className="notice-banner warn">{tr("资料将导入独立草稿。请先初始化 Git。")}</div>
          ) : null}
          {!anyRunner ? (
            <div className="notice-banner warn">
              {tr("未检测到可用的 Agent。请安装 agy、Claude、Codex 或 Gemini 命令行工具。")}
            </div>
          ) : null}

          {count === 0 ? (
            <div
              className={`inbox-paste-zone ${zoneActive ? "is-drop-active" : ""}`}
              data-inbox-paste-zone=""
              tabIndex={0}
              data-autofocus=""
            >
              <Inbox size={22} strokeWidth={1.6} aria-hidden="true" />
              <span>
                {zoneActive ? (
                  tr("释放以添加至本次导入")
                ) : (
                  <>
                    {tr("拖入文件、文件夹或网页链接")}
                    <br />
                    {tr("或按")} <kbd>⌘V</kbd> {tr("粘贴链接、文本或截图")}
                  </>
                )}
              </span>
            </div>
          ) : (
            <ul className="inbox-items" aria-label={tr("待导入资料")}>
              {payload.paths.map((p, i) => (
                <InboxItemRow key={`p-${p}`} icon={/\.[^/\\]+$/.test(p) ? <FileIcon size={14} /> : <Folder size={14} />} label={basename(p)} detail={p} onRemove={() => removeItem("paths", i)} />
              ))}
              {payload.files.map((f, i) => (
                <InboxItemRow key={`f-${f.name}-${f.size}-${i}`} icon={<FileIcon size={14} />} label={blobDisplayName(f, i)} detail={formatBytes(f.size)} onRemove={() => removeItem("files", i)} />
              ))}
              {payload.urls.map((u, i) => (
                <InboxItemRow key={`u-${u}`} icon={<Link2 size={14} />} label={u} detail={tr("读取网页内容并生成笔记")} onRemove={() => removeItem("urls", i)} />
              ))}
              {payload.texts.map((t, i) => (
                <InboxItemRow key={`t-${i}`} icon={<FileText size={14} />} label={t.trim().split(/\r?\n/)[0]!.slice(0, 80)} detail={tr("粘贴的文本 · {0} 字", t.length)} onRemove={() => removeItem("texts", i)} />
              ))}
            </ul>
          )}
          {count > 0 ? (
            <div
              className={`inbox-drop-strip ${zoneActive ? "is-drop-active" : ""}`}
              data-inbox-paste-zone=""
              tabIndex={0}
            >
              {zoneActive ? tr("释放以添加至本次导入") : tr("继续拖入文件，或按 ⌘V 粘贴更多资料")}
            </div>
          ) : null}

          <label className="rp-label" htmlFor="inbox-note" style={{ display: "block", marginTop: 14 }}>
            {tr("整理说明（可选）")}
          </label>
          <textarea
            id="inbox-note"
            className="textarea"
            style={{ minHeight: 56, marginTop: 6 }}
            value={note}
            placeholder={tr("例如：将资料归入「调研/竞品」，并在 README 中添加索引")}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void handleStart();
              }
            }}
          />

          <div className="runner-pills" style={{ marginTop: 12 }} role="radiogroup" aria-label={tr("选择导入资料的 Agent")}>
            {providers.map((r) => {
              const RunnerIcon = getRunnerIcon(r);
              const available = Boolean(env?.[r]?.available);
              return (
                <button
                  key={r}
                  type="button"
                  role="radio"
                  aria-checked={runner === r}
                  className={`runner-pill ${runner === r ? "active" : ""} ${!available ? "unavail" : ""}`}
                  disabled={!available}
                  onClick={() => {
                    setRunner(r);
                    setRunnerTouched(true);
                  }}
                  title={available ? `${providerNames[r]} (${env?.[r]?.path})` : tr("本机未检测到 {0}", providerNames[r])}
                >
                  <RunnerIcon size={12.5} strokeWidth={1.9} aria-hidden="true" />
                  {providerNames[r]}
                </button>
              );
            })}
          </div>

          {recentJobs.length > 0 ? (
            <div className="inbox-jobs">
              <span className="rp-label">{tr("最近导入")}</span>
              <ul>
                {recentJobs.map((job) => (
                  <li key={job.taskId}>
                    <button
                      type="button"
                      className="inbox-job"
                      onClick={() => {
                        setSheetOpen(false);
                        onOpenJob(job.taskId);
                      }}
                      title={tr("打开草稿以查看导入进度和结果")}
                    >
                      {job.status === "running" ? <span className="pulse-dot" aria-hidden="true" /> : null}
                      <span className="inbox-job-title">{job.title}</span>
                      <span className={`inbox-job-status is-${job.status}`}>{JOB_STATUS_LABEL[job.status]}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </NativeDialog>
    </>
  );
});

function InboxItemRow({
  icon,
  label,
  detail,
  onRemove,
}: {
  icon: React.ReactNode;
  label: string;
  detail: string;
  onRemove: () => void;
}) {
  return (
    <li className="inbox-item">
      <span className="inbox-item-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="inbox-item-text">
        <span className="inbox-item-label" title={label}>
          {label}
        </span>
        <span className="inbox-item-detail" title={detail}>
          {detail}
        </span>
      </span>
      <button type="button" className="inbox-item-remove" aria-label={tr("移除 {0}", label)} onClick={onRemove}>
        <X size={13} />
      </button>
    </li>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
