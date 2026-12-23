import { tr, useLocale } from "../i18n";
import React, { useEffect, useId, useMemo, useState } from "react";
import { Database, Download, FileText } from "lucide-react";
import { NativeDialog } from "./NativeDialog";
import {
  defaultImportForm,
  importPreviewPath,
  normalizeImportDir,
  type ImportConflict,
  type NotionImportForm,
  type NotionImportTarget,
} from "../lib/notionImport";

export interface NotionImportDialogProps {
  /** What to import; null keeps the dialog closed. */
  target: NotionImportTarget | null;
  /** Folders of the repository, offered as quick picks. */
  folders: string[];
  /** Why importing is impossible right now (no knowledge base open), or "". */
  blockedReason?: string;
  /** Where the files go: the open draft, main, or a new draft. */
  destination: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: (form: NotionImportForm, dir: string) => void;
}

/**
 * "导入到仓库": a page (optionally with its subpages) or a database's entries
 * become Markdown files in the repository. A small form: the target folder,
 * subpages, source frontmatter, local images and what to do with existing
 * files.
 */
export function NotionImportDialog({ target, folders, blockedReason = "", destination, busy, onClose, onSubmit }: NotionImportDialogProps) {
  useLocale();
  const ids = useId();
  const [form, setForm] = useState<NotionImportForm>(defaultImportForm);

  // Each import starts from the defaults (the target folder is remembered).
  useEffect(() => {
    if (target) setForm((cur) => ({ ...defaultImportForm(), targetDir: cur.targetDir }));
  }, [target?.id]);

  const { dir, error } = useMemo(() => normalizeImportDir(form.targetDir), [form.targetDir]);
  const quickPicks = useMemo(() => {
    const picks = ["notion", "", ...folders.filter((f) => f !== "notion")];
    return picks.slice(0, 8);
  }, [folders]);
  const set = <K extends keyof NotionImportForm>(key: K, value: NotionImportForm[K]) => setForm((cur) => ({ ...cur, [key]: value }));

  if (!target) return null;
  const isDatabase = target.kind === "database";
  const disabled = busy || Boolean(error) || Boolean(blockedReason);

  return (
    <NativeDialog
      open={Boolean(target)}
      onClose={() => {
        if (!busy) onClose();
      }}
      lightDismiss={!busy}
      title={
        <>
          <Download size={16} aria-hidden="true" />
          {isDatabase ? tr("导入数据库条目到仓库") : tr("导入到仓库")}
        </>
      }
      subtitle={
        <span className="ni-source">
          {isDatabase ? <Database size={12} aria-hidden="true" /> : <FileText size={12} aria-hidden="true" />}
          <span>{target.title}</span>
        </span>
      }
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            {tr("取消")}
          </button>
          <button type="submit" form={`${ids}-form`} className="btn btn-primary" disabled={disabled} title={blockedReason || undefined}>
            {busy ? tr("正在导入…") : tr("导入")}
          </button>
        </>
      }
    >
      <form
        id={`${ids}-form`}
        className="ni-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!disabled) onSubmit(form, dir);
        }}
      >
        {blockedReason ? (
          <div className="notice-banner warn" role="alert">
            {blockedReason}
          </div>
        ) : (
          <div className="notice-banner">{destination}</div>
        )}

        <div className="field">
          <label htmlFor={`${ids}-dir`}>{tr("目标文件夹（相对仓库根目录，留空为根目录）")}</label>
          <input
            id={`${ids}-dir`}
            className="input"
            value={form.targetDir}
            placeholder={tr("仓库根目录")}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={Boolean(error)}
            aria-describedby={`${ids}-preview`}
            data-autofocus=""
            disabled={busy}
            onChange={(e) => set("targetDir", e.target.value)}
          />
          <div className="ni-picks" role="group" aria-label={tr("常用文件夹")}>
            {quickPicks.map((f) => (
              <button
                key={f || "/"}
                type="button"
                className={`ni-pick${dir === f ? " is-active" : ""}`}
                aria-pressed={dir === f}
                disabled={busy}
                title={f || tr("仓库根目录")}
                onClick={() => set("targetDir", f)}
              >
                {f || tr("根目录")}
              </button>
            ))}
          </div>
          {error ? (
            <div className="tree-inline-error" role="alert">
              {error}
            </div>
          ) : (
            <div id={`${ids}-preview`} className="ni-preview">
              {tr("将写入：{0}", importPreviewPath(target, dir))}
            </div>
          )}
        </div>

        <fieldset className="ni-options" disabled={busy}>
          <legend>{tr("选项")}</legend>
          {!isDatabase ? (
            <label className="wt-checkbox-row">
              <input type="checkbox" checked={form.includeChildren} onChange={(e) => set("includeChildren", e.target.checked)} />
              <span>
                {tr("同时导入子页面")}
                <small>{target.hasChildren ? tr("最多 5 层、50 篇；子页面放在与页面同名的文件夹中") : tr("此页面暂未发现子页面")}</small>
              </span>
            </label>
          ) : (
            <p className="ni-note">{tr("每个条目导入为一篇 Markdown，放在以数据库命名的文件夹中（最多 50 条）。数据库本身不会导入为页面。")}</p>
          )}
          <label className="wt-checkbox-row">
            <input type="checkbox" checked={form.frontmatter} onChange={(e) => set("frontmatter", e.target.checked)} />
            <span>
              {tr("保留来源信息（frontmatter）")}
              <small>{tr("记录 Notion 页面 ID、链接和导入时间，不含任何凭据")}</small>
            </span>
          </label>
          <label className="wt-checkbox-row">
            <input type="checkbox" checked={form.downloadImages} onChange={(e) => set("downloadImages", e.target.checked)} />
            <span>
              {tr("下载图片到本地 assets/ 文件夹")}
              <small>{tr("Notion 的图片链接约 1 小时后失效，建议保留勾选")}</small>
            </span>
          </label>
          <div className="ni-conflict" role="radiogroup" aria-label={tr("已有同名文件时")}>
            <span className="ni-conflict-label">{tr("已有同名文件时")}</span>
            {(
              [
                ["rename", tr("自动改名（不覆盖）")],
                ["overwrite", tr("覆盖")],
              ] as [ImportConflict, string][]
            ).map(([value, label]) => (
              <label key={value} className="wt-checkbox-row">
                <input type="radio" name={`${ids}-conflict`} checked={form.conflict === value} onChange={() => set("conflict", value)} />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
      </form>
    </NativeDialog>
  );
}
