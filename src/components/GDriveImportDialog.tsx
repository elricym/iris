import { tr, useLocale } from "../i18n";
import React, { useEffect, useId, useMemo, useState } from "react";
import { Download, File, FileText, Folder, Presentation, Table } from "lucide-react";
import { NativeDialog } from "./NativeDialog";
import { normalizeImportDir, type ImportConflict } from "../lib/notionImport";
import {
  defaultGDriveImportForm,
  gdriveImportPreviewPath,
  type GDriveImportForm,
  type GDriveImportTarget,
} from "../lib/gdriveImport";

export interface GDriveImportDialogProps {
  target: GDriveImportTarget | null;
  folders: string[];
  blockedReason?: string;
  destination: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: (form: GDriveImportForm, dir: string) => void;
}

function TargetIcon({ kind }: { kind: GDriveImportTarget["kind"] }) {
  switch (kind) {
    case "folder":
      return <Folder size={12} aria-hidden="true" />;
    case "doc":
      return <FileText size={12} aria-hidden="true" />;
    case "sheet":
      return <Table size={12} aria-hidden="true" />;
    case "slide":
      return <Presentation size={12} aria-hidden="true" />;
    default:
      return <File size={12} aria-hidden="true" />;
  }
}

export function GDriveImportDialog({
  target,
  folders,
  blockedReason = "",
  destination,
  busy,
  onClose,
  onSubmit,
}: GDriveImportDialogProps) {
  useLocale();
  const ids = useId();
  const [form, setForm] = useState<GDriveImportForm>(defaultGDriveImportForm);

  useEffect(() => {
    if (target) setForm((cur) => ({ ...defaultGDriveImportForm(), targetDir: cur.targetDir }));
  }, [target?.id]);

  const { dir, error } = useMemo(() => normalizeImportDir(form.targetDir), [form.targetDir]);
  const quickPicks = useMemo(() => {
    const picks = ["gdrive", "", ...folders.filter((f) => f !== "gdrive")];
    return picks.slice(0, 8);
  }, [folders]);
  const set = <K extends keyof GDriveImportForm>(key: K, value: GDriveImportForm[K]) => setForm((cur) => ({ ...cur, [key]: value }));

  if (!target) return null;
  const isFolder = target.kind === "folder";
  const isMarkdownLike = target.kind === "doc" || target.kind === "folder" || target.extension === ".md";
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
          {isFolder ? tr("导入文件夹到仓库") : tr("导入到仓库")}
        </>
      }
      subtitle={
        <span className="ni-source">
          <TargetIcon kind={target.kind} />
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
              {tr("将写入：{0}", gdriveImportPreviewPath(target, dir))}
            </div>
          )}
        </div>

        <fieldset className="ni-options" disabled={busy}>
          <legend>{tr("选项")}</legend>
          {isFolder ? (
            <label className="wt-checkbox-row">
              <input type="checkbox" checked={form.includeChildren} onChange={(e) => set("includeChildren", e.target.checked)} />
              <span>
                {tr("递归导入子文件夹")}
                <small>{tr("最多 5 层、50 个文件、总计 100 MB；Docs 转 .md，Sheets 转 .csv，Slides 转 .pdf")}</small>
              </span>
            </label>
          ) : null}
          {isMarkdownLike ? (
            <>
              <label className="wt-checkbox-row">
                <input type="checkbox" checked={form.frontmatter} onChange={(e) => set("frontmatter", e.target.checked)} />
                <span>
                  {tr("保留来源信息（frontmatter）")}
                  <small>{tr("记录 Google Drive 文件 ID、链接和导入时间，不含任何凭据")}</small>
                </span>
              </label>
              <label className="wt-checkbox-row">
                <input type="checkbox" checked={form.downloadImages} onChange={(e) => set("downloadImages", e.target.checked)} />
                <span>
                  {tr("提取并本地化图片到 assets/ 文件夹")}
                  <small>{tr("自动解包 Google Docs 内嵌图片并下载外链图片到本地")}</small>
                </span>
              </label>
            </>
          ) : null}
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
