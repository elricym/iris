import { tr, useLocale } from "../i18n";
import React, { useEffect, useRef, useState } from "react";
import { ExternalLink, Film, Lock, Music, MousePointerClick, RefreshCw } from "lucide-react";
import { AppService } from "../mygo";
import type { MediaKind } from "../lib/localMedia";

/**
 * Embeds shared by the continuous reader and the Markdown reader: an audio /
 * video player that explains itself when WebKit cannot play the file, and an
 * iframe (HTML, PDF) that does not swallow the wheel while the page scrolls
 * past it. All files come from the local asset server (`GetFileURL`), which
 * serves Range requests, so seeking works without loading the whole file.
 */

export interface MediaPlayerProps {
  src: string;
  kind: MediaKind;
  /** Shown above the player and used as its accessible name. */
  title: string;
  /** Opens the file with the system's default player. */
  onOpenExternal: () => void;
}

/** A video or audio player that never autoplays; codecs WebKit can't play fall back to the default player. */
export function MediaPlayer({ src, kind, title, onOpenExternal }: MediaPlayerProps) {
  useLocale();
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  const Icon = kind === "video" ? Film : Music;
  return (
    <div className={`media-embed is-${kind} ${failed ? "is-failed" : ""}`}>
      <div className="media-embed-bar">
        <span className="media-embed-name" title={title}>
          <Icon size={13} aria-hidden="true" />
          <span>{title}</span>
        </span>
        <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenExternal}>
          <ExternalLink size={13} aria-hidden="true" />
          {tr("使用默认播放器打开")}
        </button>
      </div>
      {failed ? (
        <div className="media-embed-fallback" role="alert">
          <p>{tr("Iris 无法播放此文件，可能是系统不支持的编码。")}</p>
          <button type="button" className="btn btn-sm" onClick={onOpenExternal}>
            <ExternalLink size={13} aria-hidden="true" />
            {tr("使用默认播放器打开")}
          </button>
        </div>
      ) : kind === "video" ? (
        <video
          className="media-embed-video"
          src={src}
          controls
          preload="metadata"
          playsInline
          aria-label={title}
          onError={() => setFailed(true)}
        />
      ) : (
        <audio
          className="media-embed-audio"
          src={src}
          controls
          preload="metadata"
          aria-label={title}
          onError={() => setFailed(true)}
        />
      )}
    </div>
  );
}

export interface LocalMediaProps {
  rootDir: string;
  /** Repository-relative path of the media file. */
  path: string;
  kind: MediaKind;
  title: string;
}

/** A media file of the repository, fetched through the local asset server. */
export function LocalMedia({ rootDir, path, kind, title }: LocalMediaProps) {
  useLocale();
  const [state, setState] = useState<{ key: string; url: string; error: string }>({ key: "", url: "", error: "" });
  const key = `${rootDir}\n${path}`;
  useEffect(() => {
    const controller = new AbortController();
    AppService.getFileURL
      .with({ signal: controller.signal })(rootDir, path)
      .then((url) => {
        if (!controller.signal.aborted) setState({ key, url, error: url ? "" : tr("无法读取媒体文件") });
      })
      .catch((err) => {
        if (!controller.signal.aborted) setState({ key, url: "", error: err instanceof Error ? err.message : String(err) });
      });
    return () => controller.abort();
  }, [key, path, rootDir]);
  const openExternal = () => void AppService.openFileExternal(rootDir, path).catch(() => {});
  if (state.key !== key) {
    return (
      <div className="media-embed is-loading" role="status">
        <RefreshCw size={13} className="icon-spin" aria-hidden="true" />
        {tr("正在加载媒体…")}
      </div>
    );
  }
  if (state.error) {
    return (
      <div className={`media-embed is-${kind} is-failed`}>
        <div className="media-embed-fallback" role="alert">
          <p>{tr("无法加载「{0}」：{1}", path, state.error)}</p>
          <button type="button" className="btn btn-sm" onClick={openExternal}>
            <ExternalLink size={13} aria-hidden="true" />
            {tr("使用默认播放器打开")}
          </button>
        </div>
      </div>
    );
  }
  return <MediaPlayer src={state.url} kind={kind} title={title} onOpenExternal={openExternal} />;
}

export interface ScrollTrapFrameProps {
  src: string;
  title: string;
  /** `pdf` and `html` get their own default heights. */
  variant: "pdf" | "html";
  sandbox?: string;
}

/**
 * An iframe inside a long scrolling page. It starts locked: the frame ignores
 * the pointer, so the wheel keeps scrolling the page past it. Clicking it (or
 * the shield's button) unlocks it for scrolling, paging and clicking inside;
 * clicking outside it, Esc, or "锁定滚动" locks it again.
 */
export function ScrollTrapFrame({ src, title, variant, sandbox }: ScrollTrapFrameProps) {
  useLocale();
  const [interactive, setInteractive] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const lockRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!interactive) return;
    // Keyboard focus stays in the page, so Esc keeps working.
    lockRef.current?.focus({ preventScroll: true });
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && wrapRef.current.contains(e.target as Node)) return;
      setInteractive(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Handled here, so Esc does not also leave continuous reading.
      e.preventDefault();
      setInteractive(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [interactive]);

  return (
    <div ref={wrapRef} className={`scroll-trap is-${variant} ${interactive ? "is-interactive" : "is-locked"}`}>
      <iframe
        className="scroll-trap-frame"
        src={src}
        title={title}
        sandbox={sandbox}
        tabIndex={interactive ? 0 : -1}
        loading="lazy"
      />
      {interactive ? (
        <button ref={lockRef} type="button" className="scroll-trap-lock" onClick={() => setInteractive(false)} title={tr("锁定后滚轮继续滚动长文 (Esc)")}>
          <Lock size={12} aria-hidden="true" />
          {tr("锁定滚动")}
        </button>
      ) : (
        <button
          type="button"
          className="scroll-trap-shield"
          onClick={() => setInteractive(true)}
          aria-label={tr("点击进入交互：{0}", title)}
        >
          <span className="scroll-trap-hint">
            <MousePointerClick size={12} aria-hidden="true" />
            {tr("点击进入交互")}
          </span>
        </button>
      )}
    </div>
  );
}
