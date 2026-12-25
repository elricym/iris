import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, File, FileText, Folder, FolderPlus, HardDrive, Presentation, RefreshCw, Search, Table, X } from "lucide-react";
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

function GDriveItemIcon({ kind }: { kind: string }) {
  switch (kind) {
    case "folder":
      return <Folder size={14} aria-hidden="true" />;
    case "doc":
      return <FileText size={14} aria-hidden="true" />;
    case "sheet":
      return <Table size={14} aria-hidden="true" />;
    case "slide":
      return <Presentation size={14} aria-hidden="true" />;
    default:
      return <File size={14} aria-hidden="true" />;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Mount manager for Google Drive:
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

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave(selected);
      onClose();
    } catch (err) {
      onNotify(errorText(err), "error");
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
      title={
        <>
          <HardDrive size={16} aria-hidden="true" />
          {tr("管理挂载的 Google Drive 内容")}
        </>
      }
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={saving || picking}>
            {tr("取消")}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void handleSave()} disabled={saving || picking}>
            {saving ? tr("正在保存…") : tr("保存挂载（{0}）", selected.length)}
          </button>
        </>
      }
    >
      <div className="mount-picker">
        {pickerOnly ? (
          <div className="notice-banner gdrive-picker-banner">
            <span>{tr("当前使用 Google 文件选择模式（drive.file）。点击右侧按钮在浏览器中勾选新文件，或在下方管理已授权的文件。")}</span>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={picking}
              onClick={() => void handleGooglePick()}
            >
              <FolderPlus size={13} aria-hidden="true" />
              {picking ? tr("正在等待选择…") : tr("从 Google Drive 选择文件")}
            </button>
          </div>
        ) : (
          <div className="gdrive-picker-tabs" role="tablist" aria-label={tr("云端硬盘视图")}>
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
                className={`seg-btn ${scope === id ? "active" : ""}`}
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
        )}

        <div className="mount-picker-bar">
          <div className="mount-search-wrap">
            <Search size={13} className="mount-search-icon" aria-hidden="true" />
            <input
              type="search"
              className="input mount-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={pickerOnly ? tr("筛选已授权的 Google Drive 文件…") : tr("搜索 Google Drive 文件和文件夹…")}
              aria-label={tr("搜索 Google Drive")}
            />
          </div>
          <div className="mount-type-pills" role="group" aria-label={tr("文件类型筛选")}>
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
                className={`ni-pick${mimeFilter === id ? " is-active" : ""}`}
                aria-pressed={mimeFilter === id}
                onClick={() => setMimeFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {trail.length > 0 && !query.trim() ? (
          <div className="gdrive-breadcrumb" aria-label={tr("文件夹路径")}>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setTrail([])}>
              {scope === "shared-drives" ? tr("共享云端硬盘") : scope === "shared-with-me" ? tr("与我共享") : tr("我的云端硬盘")}
            </button>
            {trail.map((crumb, idx) => (
              <React.Fragment key={crumb.id}>
                <ChevronRight size={12} aria-hidden="true" />
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setTrail(trail.slice(0, idx + 1))}>
                  {crumb.title}
                </button>
              </React.Fragment>
            ))}
          </div>
        ) : null}

        {error ? (
          <div className="notice-banner warn" role="alert">
            {error}
          </div>
        ) : null}

        <div className="mount-picker-list scroller" role="list">
          {loading ? (
            <div className="src-empty" role="status">
              <RefreshCw size={14} className="icon-spin" aria-hidden="true" />
              {tr("正在加载 Google Drive…")}
            </div>
          ) : items.length === 0 ? (
            <div className="src-empty">
              {pickerOnly
                ? tr("暂无已授权的文件。点击上方「从 Google Drive 选择文件」添加。")
                : tr("当前目录或搜索条件下没有找到文件。")}
            </div>
          ) : (
            items.map((item) => {
              const checked = selectedIds.has(item.id);
              const isFolder = item.kind === "folder";
              return (
                <div key={item.id} className={`mount-row${checked ? " is-selected" : ""}`} role="listitem">
                  <button
                    type="button"
                    className="mount-row-check"
                    role="checkbox"
                    aria-checked={checked}
                    onClick={() => setSelected((cur) => toggleGDriveMount(cur, gdriveMountFromItem(item, currentFolder?.title)))}
                  >
                    <span className={`mount-checkbox${checked ? " is-checked" : ""}`}>
                      {checked ? <Check size={11} aria-hidden="true" /> : null}
                    </span>
                    <span className="mount-row-icon">
                      <GDriveItemIcon kind={item.kind} />
                    </span>
                    <span className="mount-row-title">{item.title || tr("无标题")}</span>
                    <span className="src-badge is-muted">{gdriveKindLabel(item.kind)}</span>
                  </button>
                  {isFolder && !pickerOnly ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => {
                        setQuery("");
                        setTrail((cur) => [...cur, { id: item.id, title: item.title || tr("无标题") }]);
                      }}
                      title={tr("进入文件夹查看子项")}
                    >
                      {tr("打开")}
                      <ChevronRight size={12} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        {selected.length > 0 ? (
          <div className="mount-selected-strip">
            <span className="mount-selected-label">{tr("已选挂载（{0}）", selected.length)}</span>
            <div className="mount-selected-chips">
              {selected.map((m) => (
                <span key={m.id} className="mount-chip">
                  <span>{m.title || tr("无标题")}</span>
                  <button
                    type="button"
                    className="mount-chip-remove"
                    aria-label={tr("移除 {0}", m.title || tr("无标题"))}
                    onClick={() => setSelected((cur) => removeGDriveMount(cur, m.id))}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </NativeDialog>
  );
}
