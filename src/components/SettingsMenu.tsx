import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Settings2 } from "lucide-react";
import type { EnvStatus } from "../mygo";
import type { ProseSize, ProseWidth, RunnerPref, Settings, ThemePref } from "../lib/settings";

interface SettingsMenuProps {
  settings: Settings;
  env: EnvStatus | null;
  onChange: (next: Settings) => void;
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
  return (
    <div className="settings-row">
      <span className="settings-label" id={`settings-${label}`}>
        {label}
      </span>
      <div className="segmented-control settings-seg" role="radiogroup" aria-labelledby={`settings-${label}`}>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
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

/** Small settings popover (L2): theme, default AI assistant, body text size and width. */
export function SettingsMenu({ settings, env, onChange }: SettingsMenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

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
  const runnerOpt = (value: Exclude<RunnerPref, "auto">, label: string) => {
    const available = Boolean(env?.[value]?.available);
    return { value, label, disabled: env !== null && !available, title: available ? undefined : `本机未检测到 ${label}` };
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`icon-btn ${open ? "is-active" : ""}`}
        aria-label="设置"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="设置（主题、默认 AI、正文字号与宽度）"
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
          aria-label="设置"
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
          <Segmented<RunnerPref>
            label="默认 AI"
            value={settings.runner}
            onChange={(v) => set("runner", v)}
            options={[
              { value: "auto", label: "自动", title: "用第一个已安装的助手" },
              runnerOpt("agy", "agy"),
              runnerOpt("claude", "Claude"),
              runnerOpt("codex", "Codex"),
              runnerOpt("gemini", "Gemini"),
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
        </div>
      ) : null}
    </>
  );
}
