import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Settings2 } from "lucide-react";
import type { DefaultAppStatus } from "../mygo";
import type { ProseSize, ProseWidth, Settings, ThemePref } from "../lib/settings";
import { SegmentedControl } from "./SegmentedControl";
import { useAnchoredOverlay } from "../hooks/useAnchoredOverlay";

interface SettingsMenuProps {
  settings: Settings;
  onChange: (next: Settings) => void;
  defaultAppStatus?: DefaultAppStatus | null;
  togglingDefaultApp?: boolean;
  onRefreshDefaultApp?: () => void;
  onToggleDefaultApp?: (enable: boolean) => void;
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
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const defaultAppLabelId = useId();
  const close = useCallback(() => setOpen(false), []);

  const { pos } = useAnchoredOverlay({
    open,
    triggerRef,
    panelRef,
    preferredSide: "bottom",
    align: "start",
    offset: 8,
    padding: 16,
    onScrollOutside: close,
  });

  useEffect(() => {
    if (open) onRefreshDefaultApp?.();
  }, [open, onRefreshDefaultApp]);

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
          setOpen((v) => !v);
        }}
      >
        <Settings2 size={14} />
      </button>
      {open
        ? createPortal(
            <div
              ref={panelRef}
              className="settings-popover"
              role="dialog"
              aria-label="应用设置"
              data-placement={pos?.placement ?? "bottom-start"}
              style={
                pos
                  ? ({
                      top: pos.top,
                      left: pos.left,
                      maxHeight: pos.maxHeight,
                      "--overlay-origin": pos.origin,
                    } as React.CSSProperties)
                  : { top: 0, left: 0, visibility: "hidden" }
              }
            >
              <SegmentedControl<ThemePref>
                label="主题"
                className="settings-seg"
                value={settings.theme}
                onChange={(v) => set("theme", v)}
                options={[
                  { value: "auto", label: "跟随系统" },
                  { value: "light", label: "浅色" },
                  { value: "dark", label: "深色" },
                ]}
              />
              <SegmentedControl<ProseSize>
                label="正文字号"
                className="settings-seg"
                value={settings.proseSize}
                onChange={(v) => set("proseSize", v)}
                options={[
                  { value: "small", label: "小" },
                  { value: "standard", label: "标准" },
                  { value: "large", label: "大" },
                ]}
              />
              <SegmentedControl<ProseWidth>
                label="正文宽度"
                className="settings-seg"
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
                    <div className="settings-switch-row">
                      <div className="settings-switch-text">
                        <span className="settings-label" id={defaultAppLabelId}>
                          设为默认文件打开应用
                        </span>
                        <span className="settings-hint">
                          {defaultAppStatus.isDefault
                            ? "Markdown、配置、文本、表格与常见代码"
                            : defaultAppStatus.currentHandlerName
                            ? `当前默认：${defaultAppStatus.currentHandlerName}`
                            : "Markdown、配置、文本、表格与常见代码"}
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
                            ? "关闭并恢复此前的默认打开方式"
                            : "将 Markdown、配置、纯文本、表格与常见代码设为默认用 Iris 打开")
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
            </div>,
            document.body
          )
        : null}
    </>
  );
}
