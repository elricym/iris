import { timings } from "./lib/performance";
import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/geist-mono";
import "@fontsource-variable/geist-mono/wght-italic.css";
import "./style.css";
import { resolveLocale, setLocale } from "./i18n";
import { locale, onLocaleChange } from "mygo-runtime";
import { AppService } from "./mygo";
import { activeProviders, loadPlugins, parsePlugins } from "./lib/plugins";
import { App } from "./App";
import { installSingleMediaPlayback } from "./lib/singlePlayback";
import { installScrollbars } from "./lib/scrollbars";

async function bootstrap() {
  if (import.meta.env.DEV && !("mygo" in globalThis)) {
    const { installBrowserPreviewMock } = await import("./previewBridge");
    installBrowserPreviewMock();
  }
  setLocale(resolveLocale("auto", locale()));
  onLocaleChange((tag) => setLocale(resolveLocale("auto", tag)));
  let plugins = loadPlugins();
  try {
    await AppService.configurePlugins(plugins.notion, plugins.gdrive, activeProviders(plugins));
  } catch (error) {
    console.error(error);
    plugins = parsePlugins(null);
  }
  // Only one video or audio plays at a time, across the whole window.
  installSingleMediaPlayback(document);
  installScrollbars(document);
  const recorder = timings;
  if (recorder) {
    Object.assign(window, { irisBench: { clear: () => recorder.clear(), jsonl: () => recorder.jsonl() } });
    window.addEventListener("keydown", (e) => {
      if (!e.isTrusted || e.repeat || !e.ctrlKey || !e.altKey || !e.shiftKey || e.code !== "KeyB") return;
      e.preventDefault();
      e.stopPropagation();
      const data = recorder.jsonl();
      if (data) void AppService.copyText(data).catch(console.error);
    }, true);
  }
  const rootEl = document.getElementById("root");
  if (rootEl) {
    createRoot(rootEl).render(
      <React.StrictMode>
        <App initialPlugins={plugins} />
      </React.StrictMode>
    );
  }
}

void bootstrap();
