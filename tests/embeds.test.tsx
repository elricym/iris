import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import type { FileStat } from "../src/mygo";
import { mediaKindOf, resolveLocalMediaPath } from "../src/lib/localMedia";
import { MarkdownArticle, renderMarkdownSegments } from "../src/components/MarkdownReader";
import { ContinuousSection, type ContinuousDoc } from "../src/components/ContinuousReader";
import { MediaPlayer, ScrollTrapFrame } from "../src/components/Embeds";

// A DOM for this file only: the sanitizer and the interactive tests need one.
const DOM_GLOBALS = [
  "window", "document", "navigator", "localStorage", "Node", "Text", "Element", "HTMLElement",
  "HTMLIFrameElement", "HTMLVideoElement", "HTMLAudioElement", "HTMLButtonElement", "DOMParser",
  "NodeFilter", "DocumentFragment", "HTMLTemplateElement", "Event", "KeyboardEvent", "MouseEvent",
  "PointerEvent", "FocusEvent", "CustomEvent", "MutationObserver", "getComputedStyle",
  "requestAnimationFrame", "cancelAnimationFrame",
] as const;
const saved: Record<string, unknown> = {};
let win: Window;
beforeAll(() => {
  win = new Window({ url: "http://localhost/" });
  const w = win as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
    const value = key === "window" ? win : typeof w[key] === "function" && /^[a-z]/.test(key) ? (w[key] as Function).bind(win) : w[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
  for (const key of DOM_GLOBALS) Object.defineProperty(globalThis, key, { value: saved[key], configurable: true, writable: true });
  delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  void win.happyDOM.close();
});

async function mount(node: React.ReactElement) {
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return {
    host,
    async unmount() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

const noop = () => {};

describe("local media references", () => {
  test("media kinds by extension", () => {
    for (const p of ["a.mp4", "b.MOV", "c.webm", "d.m4v"]) expect(mediaKindOf(p)).toBe("video");
    for (const p of ["a.mp3", "b.wav", "c.m4a", "d.ogg", "e.FLAC", "f.mp3?t=3"]) expect(mediaKindOf(p)).toBe("audio");
    for (const p of ["a.png", "b.md", "mp4", ".mp4"]) expect(mediaKindOf(p)).toBeNull();
  });

  test("paths resolve against the document, never outside the repository", () => {
    expect(resolveLocalMediaPath("docs/guide.md", "assets/demo.mp4")).toEqual({ path: "docs/assets/demo.mp4", kind: "video" });
    expect(resolveLocalMediaPath("docs/guide.md", "./clips/a%20b.m4a#t=10")).toEqual({ path: "docs/clips/a b.m4a", kind: "audio" });
    expect(resolveLocalMediaPath("docs/sub/guide.md", "../../media/x.mov")).toEqual({ path: "media/x.mov", kind: "video" });
    expect(resolveLocalMediaPath("docs/guide.md", "/assets/root.mp3")).toEqual({ path: "assets/root.mp3", kind: "audio" });
    expect(resolveLocalMediaPath("README.md", "demo.webm")).toEqual({ path: "demo.webm", kind: "video" });
    for (const href of [
      "../x.mp4", // above the root from README.md
      "https://www.youtube.com/watch.mp4",
      "//cdn.example.com/a.mp4",
      "data:video/mp4;base64,AAAA",
      "file:///Users/me/a.mp4",
      ".git/objects/a.mp4",
      "assets/photo.png",
      "",
    ]) {
      expect(resolveLocalMediaPath("README.md", href)).toBeNull();
    }
  });

  test("a media paragraph becomes a player segment; inline media a link; web media stays", () => {
    const md = "Lead.\n\n![Demo clip](assets/demo.mp4)\n\n> ![](../voice.mp3)\n>\n> quote\n\nSee ![inline](assets/b.mov) here.\n\n![yt](https://example.com/v.mp4)\n";
    const segs = renderMarkdownSegments(md, "", "docs/guide.md");
    const media = segs.filter((s) => s.kind === "media");
    expect(media).toEqual([{ kind: "media", path: "docs/assets/demo.mp4", media: "video", title: "Demo clip" }]);
    const quote = segs.find((s) => s.kind === "blockquote");
    expect(quote && quote.kind === "blockquote" && quote.children.some((c) => c.kind === "media" && c.path === "voice.mp3" && c.media === "audio")).toBe(true);
    const html = segs.map((s) => (s.kind === "html" ? s.html : "")).join("");
    expect(html).toContain('href="assets/b.mov"');
    expect(html).toContain("md-media-link");
    expect(html).not.toContain('src="assets/b.mov"');
    expect(html).toContain('src="https://example.com/v.mp4"'); // web media is not intercepted

    // Without a repository file (Notion pages) nothing changes.
    const plain = renderMarkdownSegments(md);
    expect(plain.some((s) => s.kind === "media")).toBe(false);
    expect(plain.map((s) => (s.kind === "html" ? s.html : "")).join("")).toContain('src="assets/demo.mp4"');
  });

  test("the reader renders a player in place of a broken image", () => {
    const html = renderToStaticMarkup(
      <MarkdownArticle
        content={"Lead.\n\n![Demo](assets/demo.mp4)\n"}
        localMedia={{ rootDir: "/repo", filePath: "docs/a.md" }}
        onWikiLink={noop}
        onOpenExternalURL={noop}
        onAnchor={noop}
        onImage={noop}
      />
    );
    expect(html).toContain("media-embed is-loading");
    expect(html).not.toContain("<img");
  });
});

describe("continuous reader embeds", () => {
  const stat = (path: string, kind: string, size = 4096): FileStat => ({
    path,
    name: path.split("/").pop()!,
    ext: path.slice(path.lastIndexOf(".")),
    kind,
    size,
    isBinary: kind !== "html",
    isDir: false,
  });
  const section = (path: string, doc: ContinuousDoc) =>
    renderToStaticMarkup(
      <ContinuousSection
        index={0}
        path={path}
        doc={doc}
        rootDir="/repo"
        scrollRoot={{ current: null }}
        onOpenFile={noop}
        onRemove={noop}
        onWikiLink={noop}
        onRelativeLink={noop}
        onOpenExternalURL={noop}
        onNotify={noop}
        onImage={noop}
      />
    );
  const URL = "http://127.0.0.1:5000/v/tok/root/f?v=1";

  test("video and audio play inline, never automatically", () => {
    const video = section("clips/demo.mov", { status: "ready", kind: "media", stat: stat("clips/demo.mov", "media"), url: URL });
    expect(video).toMatch(/<video[^>]*class="media-embed-video"/);
    expect(video).toContain(`src="${URL.replace(/&/g, "&amp;")}"`);
    expect(video).toContain('preload="metadata"');
    expect(video).toContain("controls");
    expect(video).toContain("playsInline");
    expect(video).not.toMatch(/autoplay/i);
    expect(video).toContain("使用默认播放器打开");

    const audio = section("talk.m4a", { status: "ready", kind: "media", stat: stat("talk.m4a", "media"), url: URL });
    expect(audio).toMatch(/<audio[^>]*class="media-embed-audio"/);
    expect(audio).not.toContain("<video");
  });

  test("HTML is sandboxed and PDF is native, both scroll-locked", () => {
    const html = section("site/index.html", { status: "ready", kind: "html", stat: stat("site/index.html", "html"), url: URL });
    expect(html).toMatch(/<iframe[^>]*sandbox="allow-scripts allow-forms allow-popups"/);
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain("scroll-trap is-html is-locked");
    expect(html).toContain("scroll-trap-shield");
    expect(html).toContain("点击进入交互");
    expect(html).toContain(">预览<");
    expect(html).toContain(">源码<");
    expect(html).toContain("单独打开");

    const pdf = section("r.pdf", { status: "ready", kind: "pdf", stat: stat("r.pdf", "pdf"), url: URL });
    expect(pdf).toContain("scroll-trap is-pdf is-locked");
    expect(pdf).toMatch(/<iframe(?![^>]*sandbox)[^>]*src=/);
    expect(pdf).toContain("单独打开");
    expect(pdf).toContain("默认应用打开");
  });

  test("the scroll trap unlocks on click and locks again on Esc, outside clicks or its button", async () => {
    const { host, unmount } = await mount(<ScrollTrapFrame variant="pdf" src="about:blank" title="r.pdf" />);
    const wrap = () => host.querySelector(".scroll-trap")!;
    const activate = async () => {
      await act(async () => (host.querySelector(".scroll-trap-shield") as HTMLButtonElement).click());
      expect(wrap().classList.contains("is-interactive")).toBe(true);
      expect(host.querySelector(".scroll-trap-shield")).toBeNull();
    };
    expect(wrap().classList.contains("is-locked")).toBe(true);
    expect(host.querySelector("iframe")!.getAttribute("tabindex")).toBe("-1");

    await activate();
    expect(host.querySelector("iframe")!.getAttribute("tabindex")).toBe("0");
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => window.dispatchEvent(esc));
    expect(esc.defaultPrevented).toBe(true); // does not also leave continuous reading
    expect(wrap().classList.contains("is-locked")).toBe(true);

    await activate();
    await act(async () => wrap().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(wrap().classList.contains("is-interactive")).toBe(true); // inside keeps it open
    await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(wrap().classList.contains("is-locked")).toBe(true);

    await activate();
    await act(async () => (host.querySelector(".scroll-trap-lock") as HTMLButtonElement).click());
    expect(wrap().classList.contains("is-locked")).toBe(true);

    // Locked, Esc is left to the page.
    const later = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => window.dispatchEvent(later));
    expect(later.defaultPrevented).toBe(false);
    await unmount();
  });

  test("a codec the system can't play falls back to the default player", async () => {
    let opened = 0;
    const { host, unmount } = await mount(<MediaPlayer src="about:blank" kind="video" title="demo.mkv" onOpenExternal={() => opened++} />);
    expect(host.querySelector("video")).not.toBeNull();
    await act(async () => host.querySelector("video")!.dispatchEvent(new Event("error")));
    expect(host.querySelector("video")).toBeNull();
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("无法播放此文件");
    await act(async () => (alert.querySelector("button") as HTMLButtonElement).click());
    expect(opened).toBe(1);
    await unmount();
  });
});
