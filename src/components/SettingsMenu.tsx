import { tr, useLocale } from "../i18n";
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Settings2 } from "lucide-react";
import type { DefaultAppStatus } from "../mygo";
import type { ProseSize, ProseWidth, Settings, ThemePref } from "../lib/settings";

interface SettingsMenuProps {
  settings: Settings;
  onChange: (next: Settings) => void;
  defaultAppStatus?: DefaultAppStatus | null;
  togglingDefaultApp?: boolean;
  onRefreshDefaultApp?: () => void;
  onToggleDefaultApp?: (enable: boolean) => void;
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
  togglingDefaultApp = false,
  onRefreshDefaultApp,
  onToggleDefaultApp,
}: SettingsMenuProps) {
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const defaultAppLabelId = useId();

  useEffect(() => {
    if (open) onRefreshDefaultApp?.();
  }, [open, onRefreshDefaultApp]);

  useLayoutEffect(() => {
    if (!open) return;
    const t = triggerRef.current?.getBoundingClientRect();
    if (!t) return;
    const width = panelRef.current?.getBoundingClientRect().width ?? 300;
    setPos({ top: t.bottom + 6, left: Math.max(8, Math.min(t.left, window.innerWidth - width - 8)) });
  }, [open, locale]);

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
        aria-label={tr("应用设置")}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={tr("应用设置（语言、主题、字号和默认应用）")}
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
          aria-label={tr("应用设置")}
          style={pos ? { top: pos.top, left: pos.left } : { top: -9999, left: -9999 }}
        >
          <Segmented<Settings["language"]>
            label={tr("语言")}
            value={settings.language}
            onChange={(v) => set("language", v)}
            options={[
              { value: "auto", label: tr("跟随系统") },
              { value: "zh-CN", label: "简体中文" },
              { value: "en", label: "English" },
            ]}
          />
          <Segmented<ThemePref>
            label={tr("主题")}
            value={settings.theme}
            onChange={(v) => set("theme", v)}
            options={[
              { value: "auto", label: tr("跟随系统") },
              { value: "light", label: tr("浅色") },
              { value: "dark", label: tr("深色") },
            ]}
          />
          <Segmented<ProseSize>
            label={tr("正文字号")}
            value={settings.proseSize}
            onChange={(v) => set("proseSize", v)}
            options={[
              { value: "small", label: tr("小") },
              { value: "standard", label: tr("标准") },
              { value: "large", label: tr("大") },
            ]}
          />
          <Segmented<ProseWidth>
            label={tr("正文宽度")}
            value={settings.proseWidth}
            onChange={(v) => set("proseWidth", v)}
            options={[
              { value: "narrow", label: tr("窄") },
              { value: "standard", label: tr("标准") },
              { value: "wide", label: tr("宽") },
            ]}
          />
          {defaultAppStatus?.supported ? (
            <>
              <div className="settings-divider" role="separator" />
              <div className="settings-row">
                <div className="settings-switch-row">
                  <div className="settings-switch-text">
                    <span className="settings-label" id={defaultAppLabelId}>
                      {tr("将 Iris 设为默认应用")}
                    </span>
                    <span className="settings-hint">
                      {defaultAppStatus.isDefault
                        ? tr("适用于 Markdown、配置文件、纯文本、表格和常见源代码文件")
                        : defaultAppStatus.currentHandlerName
                        ? tr("当前默认应用：{0}", defaultAppStatus.currentHandlerName)
                        : tr("适用于 Markdown、配置文件、纯文本、表格和常见源代码文件")}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(defaultAppStatus.isDefault)}
                    aria-labelledby={defaultAppLabelId}
                    className={`settings-switch ${defaultAppStatus.isDefault ? "is-on" : ""}`}
                    disabled={!defaultAppStatus.canSet || togglingDefaultApp}
                    title={
                      defaultAppStatus.reason ||
                      (defaultAppStatus.isDefault
                        ? tr("恢复原有的默认应用设置")
                        : tr("默认使用 Iris 打开 Markdown、配置文件、纯文本、表格和常见源代码文件"))
                    }
                    onClick={() => onToggleDefaultApp?.(!defaultAppStatus.isDefault)}
                  >
                    <span className="settings-switch-thumb" />
                  </button>
                </div>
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
