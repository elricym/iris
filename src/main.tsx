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

async function bootstrap() {
  if (import.meta.env.DEV && !("mygo" in globalThis)) {
    const { installBrowserPreviewMock } = await import("./previewBridge");
    installBrowserPreviewMock();
  }
  setLocale(resolveLocale("auto", locale()));
  onLocaleChange((tag) => setLocale(resolveLocale("auto", tag)));
  let plugins = loadPlugins();
  try {
    await AppService.configurePlugins(plugins.notion, activeProviders(plugins));
  } catch (error) {
    console.error(error);
    plugins = parsePlugins(null);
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
