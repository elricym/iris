import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronRight, File, FileText, Folder, Plus, Presentation, RefreshCw, Search, Table, X } from "lucide-react";
import { AppService, type GDriveBrowseItem, type GDriveMount } from "../mygo";
import { NativeDialog } from "./NativeDialog";
import type { Notify } from "../lib/notify";
import { gdriveKindLabel, gdriveMountFromItem, removeGDriveMount, toggleGDriveMount } from "../lib/gdriveTree";
import { LatestRequest, runLatest } from "../lib/sourceSearch";

export interface GDriveMountPickerProps {
  open: boolean;
  pickerOnly: boolean;
  onClose: () => void;
  initialQuery?: string;
  mounts: GDriveMount[];
  onSave: (mounts: GDriveMount[]) => Promise<void>;
  onPickViaGoogle: () => Promise<void>;
  onNotify: Notify;
}

type BrowseScope = "my-drive" | "shared-with-me" | "shared-drives";
type MimeFilter = "all" | "folder" | "doc" | "sheet" | "slide" | "pdf";

function GDriveItemIcon({ kind, size = 14 }: { kind: string; size?: number }) {
  switch (kind) {
    case "folder":
      return <Folder size={size} className="mp-row-icon" aria-hidden="true" />;
    case "doc":
      return <FileText size={size} className="mp-row-icon" aria-hidden="true" />;
    case "sheet":
      return <Table size={size} className="mp-row-icon" aria-hidden="true" />;
    case "slide":
      return <Presentation size={size} className="mp-row-icon" aria-hidden="true" />;
    default:
      return <File size={size} className="mp-row-icon" aria-hidden="true" />;
  }
}

function sameGDriveMounts(a: readonly GDriveMount[], b: readonly GDriveMount[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.id !== b[i]?.id) return false;
  }
  return true;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Mount manager for Google Drive using the same two-pane `.mp-*` layout as
 * NotionMountPicker:
 *  - In google-picker mode (drive.file): lets the user trigger Google's browser
 *    OnePick dialog to authorize additional files, and manage/remove current mounts.
 *  - In google-oauth mode (drive.readonly): supports browsing My Drive, Shared with
 *    me, Shared Drives, drilling into folders, filtering by type, and searching.
 */
export function GDriveMountPicker({
  open,
  pickerOnly,
  onClose,
  initialQuery = "",
  mounts,
  onSave,
  onPickViaGoogle,
  onNotify,
}: GDriveMountPickerProps) {
  useLocale();
  const [selected, setSelected] = useState<GDriveMount[]>(mounts);
  const [scope, setScope] = useState<BrowseScope>("my-drive");
  const [mimeFilter, setMimeFilter] = useState<MimeFilter>("all");
  const [trail, setTrail] = useState<Array<{ id: string; title: string }>>([]);
  const [query, setQuery] = useState(initialQuery);
  const [items, setItems] = useState<GDriveBrowseItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const req = useRef(new LatestRequest()).current;

  useEffect(() => {
    if (!open) {
      req.invalidate();
      return;
    }
    setSelected(mounts);
    setQuery(initialQuery);
    setTrail([]);
    setError("");
  }, [open, mounts, initialQuery, req]);

  const currentFolder = trail.length > 0 ? trail[trail.length - 1]! : null;

  const loadItems = useCallback(
    async (nextScope: BrowseScope, parentId: string, q: string, filter: MimeFilter) => {
      setLoading(true);
      setError("");
      const outcome = await runLatest(req, (signal) =>
        AppService.browseGDrive.with({ signal })(nextScope, parentId, q.trim(), filter === "all" ? "" : filter)
      );
      if (outcome.status === "stale") return;
      setLoading(false);
      if (outcome.status === "ok") {
        setItems(outcome.value ?? []);
      } else {
        setItems([]);
        setError(errorText(outcome.error));
      }
    },
    [req]
  );

  useEffect(() => {
    if (!open) return;
    const delay = query.trim() ? 220 : 0;
    const timer = window.setTimeout(() => {
      void loadItems(scope, currentFolder?.id ?? "", query, mimeFilter);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [open, scope, currentFolder?.id, query, mimeFilter, loadItems]);

  const selectedIds = useMemo(() => new Set(selected.map((m) => m.id)), [selected]);
  const dirty = !sameGDriveMounts(selected, mounts);

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave(selected);
      onClose();
    } catch (err) {
      onNotify(tr("无法保存挂载：{0}", errorText(err)), "error");
    } finally {
      setSaving(false);
    }
  };

  const handleGooglePick = async () => {
    setPicking(true);
    setError("");
    try {
      await onPickViaGoogle();
      onClose();
    } catch (err) {
      const text = errorText(err);
      if (text !== tr("已取消连接")) setError(text);
    } finally {
      setPicking(false);
    }
  };

  return (
    <NativeDialog
      open={open}
      onClose={() => {
        if (!saving && !picking) onClose();
      }}
      lightDismiss={!saving && !picking}
      size="wide"
      title={tr("选择要挂载的 Google Drive 内容")}
      subtitle={
        pickerOnly
          ? tr("在浏览器中勾选要授权给 Iris 的文件，或在下方管理已挂载的内容；文件会缓存在本机并定时增量同步。")
          : tr("挂载的文档、表格、幻灯片、PDF 和文件夹会出现在侧栏中并定时同步。")
      }
      bodyClassName="mp-body"
    >
      {pickerOnly ? (
        <div className="notice-banner gdrive-picker-banner">
          <span>{tr("当前使用 Google 文件选择模式（drive.file）。点击右侧按钮在浏览器中勾选新文件，或在下方管理已授权的文件。")}</span>
          <button type="button" className="btn btn-sm btn-primary" disabled={picking} onClick={() => void handleGooglePick()}>
            <Plus size={12} aria-hidden="true" />
            {picking ? tr("正在等待选择…") : tr("从 Google Drive 选择文件")}
          </button>
        </div>
      ) : null}

      <div className="mp-toolbar">
        <div className="mp-search">
          <Search size={14} className="mp-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="input mp-search-input"
            data-autofocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={pickerOnly ? tr("筛选已授权的 Google Drive 文件…") : tr("搜索 Google Drive 文件和文件夹…")}
            aria-label={tr("搜索 Google Drive")}
            spellCheck={false}
          />
          {loading ? <RefreshCw size={13} className="icon-spin mp-search-spinner" aria-label={tr("正在搜索…")} /> : null}
        </div>
        <div className="mp-kinds" role="radiogroup" aria-label={tr("文件类型筛选")}>
          {(
            [
              ["all", tr("全部")],
              ...(!pickerOnly ? ([["folder", tr("文件夹")]] as [MimeFilter, string][]) : []),
              ["doc", "Docs"],
              ["sheet", "Sheets"],
              ["slide", "Slides"],
              ["pdf", "PDF"],
            ] as [MimeFilter, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={mimeFilter === id}
              className={`mp-kind${mimeFilter === id ? " is-active" : ""}`}
              onClick={() => setMimeFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {!pickerOnly ? (
        <div className="mp-kinds gdrive-scope-bar" role="tablist" aria-label={tr("云端硬盘视图")}>
          {(
            [
              ["my-drive", tr("我的云端硬盘")],
              ["shared-with-me", tr("与我共享")],
              ["shared-drives", tr("共享云端硬盘")],
            ] as [BrowseScope, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={scope === id}
              className={`mp-kind${scope === id ? " is-active" : ""}`}
              onClick={() => {
                setScope(id);
                setTrail([]);
                setQuery("");
              }}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="mp-panes">
        <section className="mp-results" aria-label={tr("搜索结果")} aria-busy={loading}>
          {currentFolder && !query.trim() ? (
            <div className="mp-db-head gdrive-mp-crumb">
              <button
                type="button"
                className="icon-btn"
                onClick={() => setTrail((cur) => cur.slice(0, -1))}
                aria-label={tr("返回上级文件夹")}
                data-tip={tr("返回上级文件夹")}
              >
                <ArrowLeft size={14} />
              </button>
              <Folder size={14} className="mp-row-icon" aria-hidden="true" />
              <strong className="mp-db-title" title={trail.map((t) => t.title).join(" › ")}>
                {trail.map((t) => t.title).join(" › ")}
              </strong>
            </div>
          ) : null}

          {error ? (
            <div className="notice-banner warn" role="alert">
              {error}
            </div>
          ) : loading && items.length === 0 ? (
            <p className="mp-hint" role="status">
              <RefreshCw size={12} className="icon-spin" aria-hidden="true" />
              {tr("正在加载 Google Drive…")}
            </p>
          ) : items.length === 0 ? (
            <p className="mp-hint">
              {pickerOnly
                ? tr("暂无已授权的文件。点击上方「从 Google Drive 选择文件」添加。")
                : tr("当前目录或搜索条件下没有找到文件。")}
            </p>
          ) : (
            <ul className="mp-list">
              {items.map((item) => {
                const checked = selectedIds.has(item.id);
                const isFolder = item.kind === "folder";
                const title = item.title || tr("无标题");
                return (
                  <li key={item.id} className={`mp-row${checked ? " is-checked" : ""}`}>
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      className="mp-row-main"
                      onClick={() => setSelected((cur) => toggleGDriveMount(cur, gdriveMountFromItem(item, currentFolder?.title)))}
                      title={title}
                    >
                      <span className={`mp-check${checked ? " is-checked" : ""}`} aria-hidden="true">
                        {checked ? <Check size={11} /> : null}
                      </span>
                      <GDriveItemIcon kind={item.kind} />
                      <span className="mp-row-text">
                        <span className="mp-row-title">{title}</span>
                      </span>
                      <span className={`src-badge${isFolder ? " is-database" : " is-muted"}`}>{gdriveKindLabel(item.kind)}</span>
                    </button>
                    {isFolder && !pickerOnly ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost mp-drill"
                        onClick={() => {
                          setQuery("");
                          setTrail((cur) => [...cur, { id: item.id, title }]);
                        }}
                        title={tr("进入文件夹查看子项")}
                      >
                        {tr("打开")}
                        <ChevronRight size={12} aria-hidden="true" />
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="mp-selected" aria-label={tr("已选择")}>
          <h3 className="mp-selected-title">{tr("已选择 {0} 项", selected.length)}</h3>
          {selected.length === 0 ? (
            <p className="mp-hint">{tr("勾选左侧的文件或文件夹。")}</p>
          ) : (
            <ul className="mp-selected-list">
              {selected.map((m) => (
                <li key={m.id} className="mp-chip">
                  <GDriveItemIcon kind={m.kind} size={12} />
                  <span className="mp-chip-title" title={m.title}>
                    {m.title || tr("无标题")}
                    {m.parentTitle ? <span className="mp-chip-meta"> · {m.parentTitle}</span> : null}
                  </span>
                  <button
                    type="button"
                    className="mp-chip-remove"
                    onClick={() => setSelected((cur) => removeGDriveMount(cur, m.id))}
                    aria-label={tr("取消挂载 {0}", m.title || tr("无标题"))}
                  >
                    <X size={11} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="mp-foot">
        <span className="mp-foot-note">{tr("取消挂载会删除本机缓存的对应文件。")}</span>
        <span className="mp-foot-spacer" />
        <button type="button" className="btn btn-sm btn-ghost" onClick={onClose} disabled={saving || picking}>
          {tr("取消")}
        </button>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => void handleSave()} disabled={saving || picking || !dirty}>
          {saving ? <RefreshCw size={12} className="icon-spin" aria-hidden="true" /> : <Check size={12} aria-hidden="true" />}
          {tr("保存挂载")}
        </button>
      </div>
    </NativeDialog>
  );
}
