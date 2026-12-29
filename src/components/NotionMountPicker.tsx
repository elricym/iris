import { tr, useLocale } from "../i18n";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronRight, Database, FileText, RefreshCw, Search, X } from "lucide-react";
import { AppService, type NotionMount, type RemoteItem } from "../mygo";
import { NativeDialog } from "./NativeDialog";
import type { Notify } from "../lib/notify";
import { LatestRequest, runLatest } from "../lib/sourceSearch";
import {
  filterCandidates,
  isDatabaseEntry,
  isMounted,
  mountFromItem,
  removeMount,
  sameMounts,
  toggleMount,
  type MountKindFilter,
} from "../lib/notionMounts";

const SEARCH_DEBOUNCE_MS = 350;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface NotionMountPickerProps {
  open: boolean;
  onClose: () => void;
  /** Prefilled search (e.g. from the sidebar filter). */
  initialQuery?: string;
  mounts: NotionMount[];
  /** Saves the new mount list; rejects on failure. */
  onSave: (mounts: NotionMount[]) => Promise<void>;
  onNotify: Notify;
}

/**
 * Choose what the Notion sidebar shows: search the workspace's pages and
 * databases (filtered by type), mount a page (with its subpages), a whole
 * database (all its entries), or open a database to mount only a few of its
 * entries. A database itself never becomes a page.
 */
export function NotionMountPicker({ open, onClose, initialQuery = "", mounts, onSave, onNotify }: NotionMountPickerProps) {
  useLocale();
  const [draft, setDraft] = useState<NotionMount[]>(mounts);
  const [query, setQuery] = useState(initialQuery);
  const [kind, setKind] = useState<MountKindFilter>("all");
  const [results, setResults] = useState<RemoteItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [drill, setDrill] = useState<RemoteItem | null>(null);
  const [saving, setSaving] = useState(false);
  const browseReq = useRef(new LatestRequest()).current;
  const timer = useRef<number | null>(null);

  const browse = useCallback(
    async (q: string) => {
      setLoading(true);
      setError("");
      const outcome = await runLatest(browseReq, (signal) => AppService.browseNotion.with({ signal })(q.trim()));
      if (outcome.status === "stale") return;
      setLoading(false);
      if (outcome.status === "ok") setResults(outcome.value ?? []);
      else {
        setResults([]);
        setError(errorText(outcome.error));
      }
    },
    [browseReq]
  );

  // Opening starts from the saved mounts and the given query (only a reopen
  // resets the picker); closing voids whatever is still loading.
  const openArgs = useRef({ mounts, initialQuery, browse });
  openArgs.current = { mounts, initialQuery, browse };
  useEffect(() => {
    if (!open) {
      browseReq.invalidate();
      if (timer.current !== null) window.clearTimeout(timer.current);
      return;
    }
    const args = openArgs.current;
    setDraft(args.mounts);
    setQuery(args.initialQuery);
    setKind("all");
    setDrill(null);
    void args.browse(args.initialQuery);
  }, [open, browseReq]);
  useEffect(() => () => browseReq.invalidate(), [browseReq]);

  const changeQuery = (value: string) => {
    setQuery(value);
    setDrill(null);
    if (timer.current !== null) window.clearTimeout(timer.current);
    browseReq.invalidate();
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void browse(value);
    }, SEARCH_DEBOUNCE_MS);
  };

  const visible = useMemo(() => filterCandidates(results, kind), [results, kind]);
  const dirty = !sameMounts(draft, mounts);

  const save = async () => {
    setSaving(true);
    try {
      await onSave(draft);
      onClose();
    } catch (err) {
      onNotify(tr("无法保存挂载：{0}", errorText(err)), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      size="wide"
      title={tr("选择要挂载的 Notion 内容")}
      subtitle={tr("挂载的页面（含子页面）和数据库会出现在侧栏中并定时同步。数据库可以整个挂载，也可以只挂载其中几条。")}
      bodyClassName="mp-body"
    >
      <div className="mp-toolbar">
        <div className="mp-search">
          <Search size={14} className="mp-search-icon" aria-hidden="true" />
          <input
            className="input mp-search-input"
            type="search"
            data-autofocus
            value={query}
            placeholder={tr("搜索工作区中的页面和数据库")}
            aria-label={tr("搜索工作区中的页面和数据库")}
            spellCheck={false}
            onChange={(e) => changeQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (timer.current !== null) window.clearTimeout(timer.current);
                void browse(query);
              }
            }}
          />
          {loading ? <RefreshCw size={13} className="icon-spin mp-search-spinner" aria-label={tr("正在搜索…")} /> : null}
        </div>
        <div className="mp-kinds" role="radiogroup" aria-label={tr("类型")}>
          {(
            [
              ["all", tr("全部")],
              ["page", tr("页面")],
              ["database", tr("数据库")],
            ] as const
          ).map(([value, label]) => (
            <button key={value} type="button" role="radio" aria-checked={kind === value} className={`mp-kind${kind === value ? " is-active" : ""}`} onClick={() => setKind(value)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="mp-panes">
        <section className="mp-results" aria-label={drill ? tr("数据库条目") : tr("搜索结果")} aria-busy={loading}>
          {drill ? (
            <DatabaseEntries
              database={drill}
              draft={draft}
              onBack={() => setDrill(null)}
              onToggle={(m) => setDraft((cur) => toggleMount(cur, m))}
            />
          ) : error ? (
            <div className="notice-banner warn" role="alert">
              {error}
            </div>
          ) : visible.length === 0 && !loading ? (
            <p className="mp-hint">{query.trim() ? tr("没有找到与「{0}」匹配的页面或数据库。", query.trim()) : tr("没有可挂载的内容。试试搜索页面或数据库的名称。")}</p>
          ) : (
            <ul className="mp-list">
              {visible.map((item) => (
                <CandidateRow
                  key={item.id}
                  item={item}
                  checked={isMounted(draft, item.id)}
                  onToggle={() => setDraft((cur) => toggleMount(cur, mountFromItem(item)))}
                  onOpenDatabase={item.kind === "database" ? () => setDrill(item) : undefined}
                />
              ))}
            </ul>
          )}
        </section>

        <section className="mp-selected" aria-label={tr("已选择")}>
          <h3 className="mp-selected-title">{tr("已选择 {0} 项", draft.length)}</h3>
          {draft.length === 0 ? (
            <p className="mp-hint">{tr("勾选左侧的页面或数据库。")}</p>
          ) : (
            <ul className="mp-selected-list">
              {draft.map((m) => (
                <li key={m.id} className="mp-chip">
                  {m.kind === "database" ? <Database size={12} aria-hidden="true" /> : <FileText size={12} aria-hidden="true" />}
                  <span className="mp-chip-title" title={m.title}>
                    {m.title || tr("无标题")}
                    {m.kind === "database" ? <span className="mp-chip-meta"> · {tr("整个数据库")}</span> : m.parentTitle ? <span className="mp-chip-meta"> · {m.parentTitle}</span> : null}
                  </span>
                  <button type="button" className="mp-chip-remove" onClick={() => setDraft((cur) => removeMount(cur, m.id))} aria-label={tr("取消挂载 {0}", m.title || tr("无标题"))}>
                    <X size={11} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="mp-foot">
        <span className="mp-foot-note">{tr("取消挂载会删除本机缓存的对应页面。")}</span>
        <span className="mp-foot-spacer" />
        <button type="button" className="btn btn-sm btn-ghost" onClick={onClose} disabled={saving}>
          {tr("取消")}
        </button>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => void save()} disabled={saving || !dirty}>
          {saving ? <RefreshCw size={12} className="icon-spin" aria-hidden="true" /> : <Check size={12} aria-hidden="true" />}
          {tr("保存挂载")}
        </button>
      </div>
    </NativeDialog>
  );
}

function CandidateRow({ item, checked, onToggle, onOpenDatabase }: { item: RemoteItem; checked: boolean; onToggle: () => void; onOpenDatabase?: () => void }) {
  const title = item.title || tr("无标题");
  const isDatabase = item.kind === "database";
  const entry = isDatabaseEntry(item);
  const where = item.path?.length ? item.path.join(" › ") : "";
  return (
    <li className={`mp-row${checked ? " is-checked" : ""}`}>
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        className="mp-row-main"
        onClick={onToggle}
        title={isDatabase ? tr("挂载整个数据库（包含全部条目）") : title}
      >
        <span className={`mp-check${checked ? " is-checked" : ""}`} aria-hidden="true">
          {checked ? <Check size={11} /> : null}
        </span>
        {isDatabase ? <Database size={14} className="mp-row-icon" aria-hidden="true" /> : <FileText size={14} className="mp-row-icon" aria-hidden="true" />}
        <span className="mp-row-text">
          <span className="mp-row-title">{title}</span>
          {where ? <span className="mp-row-path">{where}</span> : null}
        </span>
        {isDatabase ? <span className="src-badge is-database">{tr("数据库")}</span> : entry ? <span className="src-badge is-muted">{tr("数据库条目")}</span> : null}
      </button>
      {onOpenDatabase ? (
        <button type="button" className="btn btn-sm btn-ghost mp-drill" onClick={onOpenDatabase} aria-label={tr("从「{0}」中选择条目", title)}>
          {tr("选择条目")}
          <ChevronRight size={12} aria-hidden="true" />
        </button>
      ) : null}
    </li>
  );
}

function DatabaseEntries({ database, draft, onBack, onToggle }: { database: RemoteItem; draft: NotionMount[]; onBack: () => void; onToggle: (m: NotionMount) => void }) {
  useLocale();
  const req = useRef(new LatestRequest()).current;
  const [entries, setEntries] = useState<RemoteItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const dbTitle = database.title || tr("无标题");
  const wholeMounted = isMounted(draft, database.id);

  useEffect(() => {
    setLoading(true);
    setError("");
    void runLatest(req, (signal) => AppService.listNotionDatabaseEntries.with({ signal })(database.id)).then((outcome) => {
      if (outcome.status === "stale") return;
      setLoading(false);
      if (outcome.status === "ok") setEntries(outcome.value ?? []);
      else setError(errorText(outcome.error));
    });
    return () => req.invalidate();
  }, [database.id, req]);

  const shown = filterCandidates(entries, "all", filter);
  return (
    <div className="mp-db">
      <div className="mp-db-head">
        <button type="button" className="icon-btn" onClick={onBack} aria-label={tr("返回搜索结果")} data-tip={tr("返回搜索结果")}>
          <ArrowLeft size={14} />
        </button>
        <Database size={14} className="mp-row-icon" aria-hidden="true" />
        <strong className="mp-db-title" title={dbTitle}>
          {dbTitle}
        </strong>
        <button type="button" role="checkbox" aria-checked={wholeMounted} className={`btn btn-sm${wholeMounted ? " btn-soft-active" : ""}`} onClick={() => onToggle(mountFromItem(database))}>
          <span className={`mp-check${wholeMounted ? " is-checked" : ""}`} aria-hidden="true">
            {wholeMounted ? <Check size={11} /> : null}
          </span>
          {tr("挂载整个数据库")}
        </button>
      </div>
      {wholeMounted ? (
        <p className="mp-hint">{tr("已挂载整个数据库：侧栏中展开它即可看到全部条目。")}</p>
      ) : (
        <>
          <div className="mp-search mp-db-filter">
            <Search size={13} className="mp-search-icon" aria-hidden="true" />
            <input className="input mp-search-input" type="search" value={filter} placeholder={tr("筛选条目")} aria-label={tr("筛选条目")} spellCheck={false} onChange={(e) => setFilter(e.target.value)} />
          </div>
          {loading ? (
            <p className="mp-hint" role="status">
              <RefreshCw size={12} className="icon-spin" aria-hidden="true" /> {tr("正在读取数据库条目…")}
            </p>
          ) : error ? (
            <div className="notice-banner warn" role="alert">
              {error}
            </div>
          ) : shown.length === 0 ? (
            <p className="mp-hint">{entries.length === 0 ? tr("这个数据库还没有条目。") : tr("没有匹配的条目。")}</p>
          ) : (
            <ul className="mp-list">
              {shown.map((entry) => (
                <CandidateRow key={entry.id} item={{ ...entry, parentId: database.id }} checked={isMounted(draft, entry.id)} onToggle={() => onToggle(mountFromItem(entry, dbTitle))} />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
