import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isMyGo, onFileDrop } from "mygo-runtime";
import { ArrowRight, File as FileIcon, FileText, Folder, GitBranch, Inbox, Link2, RefreshCw, X } from "lucide-react";
import { AppService, type EnvStatus, type IngestBlob, type IngestResult } from "../mygo";
import { NativeDialog } from "./NativeDialog";
import { getRunnerIcon } from "../lib/codeIcons";
import {
  INBOX_RUNNERS,
  MAX_INBOX_BLOB_BYTES,
  basename,
  blobDisplayName,
  emptyPayload,
  fileToBase64,
  isEditableTarget,
  isExternalDragTypes,
  isPayloadEmpty,
  mergePayload,
  parseUriList,
  payloadCount,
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

interface InboxCaptureProps {
  /** Capture drops and pastes only while a knowledge base is open. */
  enabled: boolean;
  repoPath: string;
  isGitRepo: boolean;
  env: EnvStatus | null;
  /** Bumped by the top-bar button to open the sheet without a payload. */
  openSignal: number;
  jobs: InboxJob[];
  onRequestInitGit: () => void;
  onStarted: (res: IngestResult, runner: InboxRunner) => void;
  onOpenJob: (taskId: string) => void;
  onNotify: (msg: string) => void;
}

const RUNNER_LABEL: Record<InboxRunner, string> = { agy: "agy", claude: "Claude", codex: "Codex", gemini: "Gemini" };
const JOB_STATUS_LABEL: Record<InboxJob["status"], string> = {
  running: "整理中",
  done: "已完成",
  error: "出错",
  stopped: "已停止",
};

/** How long to wait for MyGo's native file-drop paths after the DOM drop event. */
const NATIVE_PATHS_WAIT_MS = 900;
const SETTLE_MS = 120;

/**
 * Global inbox: files, folders, links, or text dropped anywhere on the window (or pasted while no
 * input has focus) are collected into one sheet; confirming hands them to the inbox agent, which
 * files everything into a fresh isolated draft.
 */
export function InboxCapture({
  enabled,
  repoPath,
  isGitRepo,
  env,
  openSignal,
  jobs,
  onRequestInitGit,
  onStarted,
  onOpenJob,
  onNotify,
}: InboxCaptureProps) {
  const [dragging, setDragging] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [payload, setPayload] = useState<InboxPayload>(() => emptyPayload());
  const [note, setNote] = useState("");
  const [runner, setRunner] = useState<InboxRunner>(() => pickDefaultRunner(env));
  const [runnerTouched, setRunnerTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const submittingRef = useRef(false);
  submittingRef.current = submitting;
  const internalDragRef = useRef(false);
  const dragHideTimerRef = useRef<number | null>(null);
  const pendingRef = useRef<{ payload: InboxPayload; awaitingPaths: boolean; timer: number | null } | null>(null);
  const startButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!runnerTouched) setRunner(pickDefaultRunner(env));
  }, [env, runnerTouched]);

  const openWith = useCallback((incoming: InboxPayload) => {
    if (isPayloadEmpty(incoming)) return;
    setPayload((prev) => mergePayload(prev, incoming));
    setSheetOpen(true);
  }, []);

  // Drops arrive in two parts on MyGo: the DOM drop (links, text, File objects without paths)
  // and, right after, the native file drop with real paths. Gather both, then open the sheet.
  const flushPending = useCallback(() => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (!pending) return;
    if (pending.timer !== null) window.clearTimeout(pending.timer);
    const p = pending.payload;
    // With native paths, the File objects are the same files: keep only the paths.
    openWith(p.paths.length > 0 ? { ...p, files: [] } : p);
  }, [openWith]);

  const collect = useCallback(
    (partial: Partial<InboxPayload>, opts: { awaitPaths?: boolean; gotPaths?: boolean } = {}) => {
      const cur = pendingRef.current ?? { payload: emptyPayload(), awaitingPaths: false, timer: null };
      if (cur.timer !== null) window.clearTimeout(cur.timer);
      cur.payload = mergePayload(cur.payload, partial);
      if (opts.awaitPaths) cur.awaitingPaths = true;
      if (opts.gotPaths) cur.awaitingPaths = false;
      cur.timer = window.setTimeout(flushPending, cur.awaitingPaths ? NATIVE_PATHS_WAIT_MS : SETTLE_MS);
      pendingRef.current = cur;
    },
    [flushPending]
  );

  // Native file drop with absolute paths (folders included).
  useEffect(() => {
    if (!isMyGo()) return;
    const off = onFileDrop(({ paths }) => {
      if (!enabledRef.current || submittingRef.current || !paths?.length) return;
      collect({ paths }, { gotPaths: true });
    });
    return () => {
      off?.();
    };
  }, [collect]);

  // DOM drag & drop: overlay while dragging, then collect links / text / in-memory files.
  useEffect(() => {
    const hideSoon = () => {
      if (dragHideTimerRef.current) window.clearTimeout(dragHideTimerRef.current);
      dragHideTimerRef.current = window.setTimeout(() => setDragging(false), 160);
    };
    const onDragStart = () => {
      internalDragRef.current = true;
    };
    const onDragEnd = () => {
      internalDragRef.current = false;
      setDragging(false);
    };
    const accepts = (e: DragEvent) => {
      if (!enabledRef.current || submittingRef.current || internalDragRef.current) return false;
      const types = e.dataTransfer?.types;
      if (!isExternalDragTypes(types)) return false;
      // Text or links dragged onto an editor or input keep their native insert behavior.
      if (!types?.includes("Files") && isEditableTarget(e.target)) return false;
      return true;
    };

    const onDragOver = (e: DragEvent) => {
      if (!accepts(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      setDragging(true);
      hideSoon();
    };
    const onDrop = (e: DragEvent) => {
      if (internalDragRef.current) {
        internalDragRef.current = false;
        return;
      }
      if (!accepts(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setDragging(false);
      const dt = e.dataTransfer;
      if (!dt) return;
      const files = Array.from(dt.files ?? []);
      const uriList = dt.types.includes("text/uri-list") ? parseUriList(dt.getData("text/uri-list")) : [];
      const fromText = uriList.length === 0 && files.length === 0 ? splitPastedText(dt.getData("text/plain")) : { urls: [], texts: [] };
      collect(
        { files, urls: [...uriList, ...fromText.urls], texts: fromText.texts },
        { awaitPaths: files.length > 0 && isMyGo() }
      );
    };

    document.addEventListener("dragstart", onDragStart, true);
    document.addEventListener("dragend", onDragEnd, true);
    window.addEventListener("dragenter", onDragOver, true);
    window.addEventListener("dragover", onDragOver, true);
    window.addEventListener("drop", onDrop, true);
    return () => {
      document.removeEventListener("dragstart", onDragStart, true);
      document.removeEventListener("dragend", onDragEnd, true);
      window.removeEventListener("dragenter", onDragOver, true);
      window.removeEventListener("dragover", onDragOver, true);
      window.removeEventListener("drop", onDrop, true);
      if (dragHideTimerRef.current) window.clearTimeout(dragHideTimerRef.current);
    };
  }, [collect]);

  // Paste anywhere that is not a text field (or into the sheet's paste zone).
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (!enabledRef.current || submittingRef.current) return;
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      const cd = e.clipboardData;
      if (!cd) return;
      const files = Array.from(cd.files ?? []);
      const text = files.length > 0 ? "" : cd.getData("text/plain");
      const split = splitPastedText(text);
      const incoming = { ...emptyPayload(), files, urls: split.urls, texts: split.texts };
      if (isPayloadEmpty(incoming)) return;
      e.preventDefault();
      openWith(incoming);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [openWith]);

  useEffect(() => {
    if (openSignal > 0 && enabledRef.current) setSheetOpen(true);
  }, [openSignal]);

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
        onNotify(`${tooBig.join("、")} 超过 25MB，请直接从 Finder 拖入`);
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
      onNotify(`收件整理没有启动：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const count = payloadCount(payload);
  const runnerAvailable = Boolean(env?.[runner]?.available);
  const anyRunner = INBOX_RUNNERS.some((r) => env?.[r]?.available);
  const recentJobs = useMemo(() => jobs.slice(0, 5), [jobs]);

  useEffect(() => {
    if (sheetOpen && count > 0) {
      window.requestAnimationFrame(() => startButtonRef.current?.focus());
    }
  }, [sheetOpen, count]);

  return (
    <>
      {dragging && enabled ? (
        <div className="inbox-drop-overlay" aria-hidden="true">
          <div className="inbox-drop-card">
            <Inbox size={28} strokeWidth={1.6} />
            <strong>松手，交给收件 Agent 整理</strong>
            <span>文件、文件夹、网页链接或文字都可以，会放进一份新草稿，正式版不受影响</span>
          </div>
        </div>
      ) : null}

      <NativeDialog
        open={sheetOpen && enabled}
        onClose={closeSheet}
        lightDismiss={!submitting}
        title={
          <>
            <Inbox size={16} />
            收件整理
          </>
        }
        subtitle="Agent 会读懂内容，按项目现有结构把它们放到合适的位置"
        footer={
          <>
            <button type="button" className="btn" onClick={closeSheet} disabled={submitting}>
              取消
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
                    正在创建草稿…
                  </>
                ) : (
                  <>
                    <ArrowRight size={14} />
                    开始整理{count > 0 ? ` ${count} 项` : ""}
                  </>
                )}
              </button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={onRequestInitGit}>
                <GitBranch size={14} />
                初始化 Git
              </button>
            )}
          </>
        }
      >
        {!isGitRepo ? (
          <div className="notice-banner warn">整理结果会放进独立草稿，需要先初始化 Git。</div>
        ) : null}
        {!anyRunner ? (
          <div className="notice-banner warn">
            本机没有检测到 agy / Claude / Codex / Gemini CLI，安装其中一个后才能自动整理。
          </div>
        ) : null}

        {count === 0 ? (
          <div className="inbox-paste-zone" data-inbox-paste-zone="" tabIndex={0} data-autofocus="">
            <Inbox size={22} strokeWidth={1.6} aria-hidden="true" />
            <span>
              把文件、文件夹或网页链接拖到窗口任意位置，
              <br />
              或者点这里后按 <kbd>⌘V</kbd> 粘贴链接、文字或截图
            </span>
          </div>
        ) : (
          <ul className="inbox-items" aria-label="待整理内容">
            {payload.paths.map((p, i) => (
              <InboxItemRow key={`p-${p}`} icon={/\.[^/\\]+$/.test(p) ? <FileIcon size={14} /> : <Folder size={14} />} label={basename(p)} detail={p} onRemove={() => removeItem("paths", i)} />
            ))}
            {payload.files.map((f, i) => (
              <InboxItemRow key={`f-${f.name}-${f.size}-${i}`} icon={<FileIcon size={14} />} label={blobDisplayName(f, i)} detail={formatBytes(f.size)} onRemove={() => removeItem("files", i)} />
            ))}
            {payload.urls.map((u, i) => (
              <InboxItemRow key={`u-${u}`} icon={<Link2 size={14} />} label={u} detail="读取网页并整理成笔记" onRemove={() => removeItem("urls", i)} />
            ))}
            {payload.texts.map((t, i) => (
              <InboxItemRow key={`t-${i}`} icon={<FileText size={14} />} label={t.trim().split(/\r?\n/)[0]!.slice(0, 80)} detail={`粘贴的文字 · ${t.length} 字`} onRemove={() => removeItem("texts", i)} />
            ))}
          </ul>
        )}

        <label className="rp-label" htmlFor="inbox-note" style={{ display: "block", marginTop: 14 }}>
          整理要求（可选）
        </label>
        <textarea
          id="inbox-note"
          className="textarea"
          style={{ minHeight: 56, marginTop: 6 }}
          value={note}
          placeholder="例如：都放到「调研/竞品」下，并在 README 里加索引"
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void handleStart();
            }
          }}
        />

        <div className="runner-pills" style={{ marginTop: 12 }} role="radiogroup" aria-label="选择整理用的 Agent">
          {INBOX_RUNNERS.map((r) => {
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
                title={available ? `${RUNNER_LABEL[r]} (${env?.[r]?.path})` : `本机未检测到 ${RUNNER_LABEL[r]}`}
              >
                <RunnerIcon size={12.5} strokeWidth={1.9} aria-hidden="true" />
                {RUNNER_LABEL[r]}
              </button>
            );
          })}
        </div>

        {recentJobs.length > 0 ? (
          <div className="inbox-jobs">
            <span className="rp-label">最近整理</span>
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
                    title="打开这份草稿查看整理过程和结果"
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
      </NativeDialog>
    </>
  );
}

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
      <button type="button" className="inbox-item-remove" aria-label={`移除 ${label}`} onClick={onRemove}>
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
