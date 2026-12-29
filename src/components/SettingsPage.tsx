import { tr, useLocale } from "../i18n";
import React, { useEffect, useId } from "react";
import { providerNames, providerIds, toggleProvider, type Plugins } from "../lib/plugins";
import { getRunnerIcon } from "../lib/codeIcons";
import { Palette, Database, Minus, Plus, RotateCcw, Sparkles, Settings2 } from "lucide-react";
import type { DefaultAppStatus, ProviderStatus } from "../mygo";
import {
  CODE_SIZE_RANGE,
  DEFAULT_SETTINGS,
  PROSE_SIZE_RANGE,
  stepSize,
  type ProseWidth,
  type Settings,
  type SizeRange,
  type ThemePref,
  type ThemeStyle,
} from "../lib/settings";
import { NativeDialog } from "./NativeDialog";

interface SettingsPageProps {
  open: boolean;
  section: Section;
  onNavigate: (section: Section) => void;
  onClose: () => void;
  plugins: Plugins;
  onPlugins: (plugins: Plugins) => void;
  busy: boolean;
  running: boolean;
  env: ProviderStatus | null;
  children: React.ReactNode;
  gdriveChildren?: React.ReactNode;
  focusSource?: "notion" | "gdrive" | null;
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
      enabled.findIndex((o) => o.value === value),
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
    requestAnimationFrame(() => group.querySelector<HTMLButtonElement>(`[data-value="${target.value}"]`)?.focus());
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

/** A titled card of rows. */
function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3>{title}</h3>
      <div className="settings-group">{children}</div>
    </section>
  );
}

function SizeStepper({
  label,
  value,
  defaultValue,
  range,
  onChange,
}: {
  label: string;
  value: number;
  defaultValue: number;
  range: SizeRange;
  onChange: (v: number) => void;
}) {
  const labelId = useId();
  return (
    <div className="settings-row">
      <span className="settings-label" id={labelId}>
        {label}
      </span>
      <div className="segmented-control settings-seg settings-stepper" role="group" aria-labelledby={labelId}>
        <button
          type="button"
          className="seg-btn"
          aria-label={tr("恢复默认字号")}
          data-tip={tr("恢复默认字号")}
          disabled={value === defaultValue}
          onClick={() => onChange(defaultValue)}
        >
          <RotateCcw size={13} />
        </button>
        <button
          type="button"
          className="seg-btn"
          aria-label={tr("减小字号")}
          data-tip={tr("减小字号")}
          disabled={value <= range.min}
          onClick={() => onChange(stepSize(value, -1, range))}
        >
          <Minus size={13} />
        </button>
        <output className="settings-stepper-value">{value} px</output>
        <button
          type="button"
          className="seg-btn"
          aria-label={tr("增大字号")}
          data-tip={tr("增大字号")}
          disabled={value >= range.max}
          onClick={() => onChange(stepSize(value, 1, range))}
        >
          <Plus size={13} />
        </button>
      </div>
    </div>
  );
}

export type Section = "appearance" | "sources" | "ai";

export function SettingsButton({ onOpen, className = "icon-btn" }: { onOpen: () => void; className?: string }) {
  return (
    <button
      type="button"
      className={className}
      aria-haspopup="dialog"
      aria-label={tr("应用设置")}
      data-tip={`${tr("应用设置")} (⌘,)`}
      onClick={onOpen}
    >
      <Settings2 size={15} />
    </button>
  );
}

function Toggle({
  label,
  hint,
  checked,
  disabled,
  onToggle,
  icon,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
  icon?: React.ReactNode;
}) {
  return (
    <div className="settings-switch-row">
      {icon}
      <div className="settings-switch-text">
        <strong>{label}</strong>
        <span className="settings-hint">{hint}</span>
      </div>
      <button
        type="button"
        className={`settings-switch ${checked ? "is-on" : ""}`}
        role="switch"
        aria-label={label}
        aria-checked={checked}
        disabled={disabled}
        onClick={onToggle}
      >
        <span className="settings-switch-thumb" />
      </button>
    </div>
  );
}

export function SettingsPage({
  settings,
  onChange,
  defaultAppStatus,
  togglingDefaultApp,
  onRefreshDefaultApp,
  onToggleDefaultApp,
  open,
  section,
  onNavigate,
  onClose,
  plugins,
  onPlugins,
  busy,
  running,
  env,
  children,
  gdriveChildren,
  focusSource,
}: SettingsPageProps) {
  useLocale();
  const defaultAppLabelId = useId();
  const sourcesRef = React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) onRefreshDefaultApp?.();
  }, [open, onRefreshDefaultApp]);
  useEffect(() => {
    if (!open || section !== "sources" || !focusSource) return;
    const el = sourcesRef.current?.querySelector<HTMLElement>(`[data-source="${focusSource}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [open, section, focusSource]);
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => onChange({ ...settings, [key]: value });
  const sections = [
    { id: "appearance", label: tr("外观"), icon: Palette },
    { id: "sources", label: tr("数据源"), icon: Database },
    { id: "ai", label: tr("AI 提供方"), icon: Sparkles },
  ] as const;
  const current = sections.find((item) => item.id === section)!;
  return (
    <NativeDialog open={open} onClose={onClose} title={tr("应用设置")} lightDismiss bodyClassName="preferences">
      <nav aria-label={tr("应用设置")}>
        {sections.map(({ id, label, icon: Icon }) => (
          <button key={id} aria-current={section === id ? "page" : undefined} onClick={() => onNavigate(id)}>
            <Icon size={14} aria-hidden="true" />
            {label}
          </button>
        ))}
      </nav>
      <main key={section} className="scroller" aria-label={current.label}>
        <div className="preferences-content">
          {section === "appearance" && (
            <>
            <Group title={tr("界面")}>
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
              <Segmented<ThemeStyle>
                label={tr("界面风格")}
                value={settings.themeStyle}
                onChange={(v) => set("themeStyle", v)}
                options={[
                  { value: "default", label: tr("默认") },
                  { value: "minimal", label: tr("极简") },
                ]}
              />
            </Group>
            <Group title={tr("文字")}>
              <SizeStepper
                label={tr("正文字号")}
                value={settings.proseSize}
                defaultValue={DEFAULT_SETTINGS.proseSize}
                range={PROSE_SIZE_RANGE}
                onChange={(v) => set("proseSize", v)}
              />
              <SizeStepper
                label={tr("代码字号")}
                value={settings.codeSize}
                defaultValue={DEFAULT_SETTINGS.codeSize}
                range={CODE_SIZE_RANGE}
                onChange={(v) => set("codeSize", v)}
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
            </Group>
              {defaultAppStatus?.supported ? (
                <Group title={tr("系统")}>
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
                </Group>
              ) : null}
            </>
          )}
          {section === "sources" && (
            <div ref={sourcesRef} className="settings-sources-stack">
              <div className={`settings-source-card${plugins.notion ? " is-enabled" : ""}`} data-source="notion">
                <div className="settings-source-head">
                  <Toggle
                    icon={
                      <span className="src-provider-mark is-sm" aria-hidden="true">
                        N
                      </span>
                    }
                    label="Notion"
                    checked={plugins.notion}
                    disabled={busy}
                    hint={tr("关闭会暂停同步并隐藏页面，保留登录信息和本地缓存。")}
                    onToggle={() => onPlugins({ ...plugins, notion: !plugins.notion })}
                  />
                </div>
                {plugins.notion && <div className="settings-source-body">{children}</div>}
              </div>

              <div className={`settings-source-card${plugins.gdrive ? " is-enabled" : ""}`} data-source="gdrive">
                <div className="settings-source-head">
                  <Toggle
                    icon={
                      <span className="src-provider-mark is-sm" aria-hidden="true">
                        G
                      </span>
                    }
                    label="Google Drive"
                    checked={plugins.gdrive}
                    disabled={busy}
                    hint={tr("关闭会暂停同步并隐藏文件，保留登录信息和本地缓存。")}
                    onToggle={() => onPlugins({ ...plugins, gdrive: !plugins.gdrive })}
                  />
                </div>
                {plugins.gdrive && <div className="settings-source-body">{gdriveChildren}</div>}
              </div>
            </div>
          )}
          {section === "ai" && (
            <>
              <Group title={tr("总开关")}>
                <Toggle
                  label={
                    plugins.ai
                      ? tr("启用 AI")
                      : tr("启用 AI · {0}", plugins.providers.map((id) => providerNames[id]).join(" / "))
                  }
                  checked={plugins.ai}
                  disabled={busy || running}
                  hint={
                    running
                      ? tr("请等待当前 AI 任务结束后再修改。")
                      : tr("允许编辑文档、整理资料、辅助合并，并读取所选工具的本地会话。")
                  }
                  onToggle={() => onPlugins({ ...plugins, ai: !plugins.ai })}
                />
              </Group>
              <Group title={tr("命令行工具")}>
                {providerIds.map((id) => {
                  const Icon = getRunnerIcon(id);
                  const selected = plugins.providers.includes(id);
                  const tool = env?.[id];
                  return (
                    <Toggle
                      key={id}
                      icon={<Icon size={16} />}
                      label={providerNames[id]}
                      checked={plugins.ai && selected}
                      hint={
                        !plugins.ai || !selected
                          ? tr("未启用")
                          : !tool
                            ? tr("正在检查…")
                            : tool.available
                              ? tool.path
                              : tr("未检测到")
                      }
                      disabled={busy || running}
                      onToggle={() => onPlugins(toggleProvider(plugins, id))}
                    />
                  );
                })}
              </Group>
            </>
          )}
        </div>
      </main>
    </NativeDialog>
  );
}
