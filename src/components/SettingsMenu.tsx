import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, Settings2 } from "lucide-react";
import type { DefaultAppStatus } from "../mygo";
import type { ProseSize, ProseWidth, Settings, ThemePref } from "../lib/settings";

interface SettingsMenuProps {
  settings: Settings;
  onChange: (next: Settings) => void;
  defaultAppStatus?: DefaultAppStatus | null;
  settingDefaultGroup?: string | null;
  onRefreshDefaultApp?: () => void;
  onSetDefaultGroups?: (groupIDs: string[]) => void;
}

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string; disabled?: boolean; title?: string }>;
  onChange: (v: T) => void;
}) {
  const labelId = useId();
  const enabled = options.filter((o) => !o.disabled);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (enabled.length === 0) return;
    const idx = Math.max(
      0,
      enabled.findIndex((o) => o.value === value)
    );
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (idx + 1) % enabled.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (idx - 1 + enabled.length) % enabled.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = enabled.length - 1;
    if (next < 0) return;
    e.preventDefault();
    const target = enabled[next]!;
    const group = e.currentTarget;
    onChange(target.value);
    requestAnimationFrame(() =>
      group.querySelector<HTMLButtonElement>(`[data-value="${target.value}"]`)?.focus()
    );
  };

  return (
    <div className="settings-row">
      <span className="settings-label" id={labelId}>
        {label}
      </span>
      <div
        className="segmented-control settings-seg"
        role="radiogroup"
        aria-labelledby={labelId}
        onKeyDown={handleKeyDown}
      >
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            data-value={o.value}
            tabIndex={value === o.value ? 0 : -1}
            aria-checked={value === o.value}
            className={`seg-btn ${value === o.value ? "active" : ""}`}
            disabled={o.disabled}
            title={o.title}
            onClick={() => onChange(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Small settings popover (L2): theme, body text size/width, and macOS default file-type takeover. */
export function SettingsMenu({
  settings,
  onChange,
  defaultAppStatus,
  settingDefaultGroup = null,
  onRefreshDefaultApp,
  onSetDefaultGroups,
}: SettingsMenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) onRefreshDefaultApp?.();
  }, [open, onRefreshDefaultApp]);

  useLayoutEffect(() => {
    if (!open) return;
    const t = triggerRef.current?.getBoundingClientRect();
    if (!t) return;
    const width = panelRef.current?.getBoundingClientRect().width ?? 300;
    setPos({ top: t.bottom + 6, left: Math.max(8, Math.min(t.left, window.innerWidth - width - 8)) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => panelRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus());
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => onChange({ ...settings, [key]: value });

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`icon-btn ${open ? "is-active" : ""}`}
        aria-label="应用设置"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="应用设置（主题、正文字号、默认打开方式）"
        onClick={() => {
          setPos(null);
          setOpen((v) => !v);
        }}
      >
        <Settings2 size={14} />
      </button>
      {open ? (
        <div
          ref={panelRef}
          className="settings-popover"
          role="dialog"
          aria-label="应用设置"
          style={pos ? { top: pos.top, left: pos.left } : { top: -9999, left: -9999 }}
        >
          <Segmented<ThemePref>
            label="主题"
            value={settings.theme}
            onChange={(v) => set("theme", v)}
            options={[
              { value: "auto", label: "跟随系统" },
              { value: "light", label: "浅色" },
              { value: "dark", label: "深色" },
            ]}
          />
          <Segmented<ProseSize>
            label="正文字号"
            value={settings.proseSize}
            onChange={(v) => set("proseSize", v)}
            options={[
              { value: "small", label: "小" },
              { value: "standard", label: "标准" },
              { value: "large", label: "大" },
            ]}
          />
          <Segmented<ProseWidth>
            label="正文宽度"
            value={settings.proseWidth}
            onChange={(v) => set("proseWidth", v)}
            options={[
              { value: "narrow", label: "窄" },
              { value: "standard", label: "标准" },
              { value: "wide", label: "宽" },
            ]}
          />
          {defaultAppStatus?.supported ? (
            <>
              <div className="settings-divider" role="separator" />
              <div className="settings-row">
                <div className="settings-default-app-row">
                  <span className="settings-label">默认打开方式</span>
                  {defaultAppStatus.allDefault ? (
                    <span className="settings-default-status is-default">
                      <Check size={13} aria-hidden="true" />
                      已全部接管
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!defaultAppStatus.canSet || Boolean(settingDefaultGroup)}
                      title={defaultAppStatus.reason || "一键接管 Markdown、数据配置、纯文本、表格与常见源码文件"}
                      onClick={() => onSetDefaultGroups?.([])}
                    >
                      {settingDefaultGroup === "__all__" ? "设置中…" : "全部设为默认"}
                    </button>
                  )}
                </div>
                {defaultAppStatus.groups?.length ? (
                  <div className="settings-group-list">
                    {defaultAppStatus.groups.map((g) => {
                      const busy = Boolean(settingDefaultGroup);
                      const isThisBusy = settingDefaultGroup === g.id || settingDefaultGroup === "__all__";
                      const meta = g.isDefault
                        ? g.description
                        : g.defaultCount > 0
                        ? `已接管 ${g.defaultCount}/${g.totalCount}${g.currentHandlerName ? ` · 其余：${g.currentHandlerName}` : ""}`
                        : g.currentHandlerName
                        ? `当前：${g.currentHandlerName}`
                        : g.description;
                      return (
                        <div key={g.id} className="settings-group-item">
                          <div className="settings-group-info">
                            <span className="settings-group-title" title={g.description}>
                              {g.label}
                            </span>
                            <span className="settings-group-meta" title={`${g.description}${g.currentHandlerName ? `（${g.currentHandlerName}）` : ""}`}>
                              {meta}
                            </span>
                          </div>
                          {g.isDefault ? (
                            <span className="settings-group-done" title="已全部由 Iris 默认打开">
                              <Check size={13} aria-hidden="true" />
                              Iris
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm settings-group-btn"
                              disabled={!defaultAppStatus.canSet || busy}
                              title={defaultAppStatus.reason || `将 ${g.description} 设为默认用 Iris 打开`}
                              onClick={() => onSetDefaultGroups?.([g.id])}
                            >
                              {isThisBusy ? "…" : "接管"}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                {!defaultAppStatus.canSet && defaultAppStatus.reason ? (
                  <span className="settings-hint">{defaultAppStatus.reason}</span>
                ) : null}
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
