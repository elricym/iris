import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/geist-mono";
import "@fontsource-variable/geist-mono/wght-italic.css";
import "./style.css";
import { resolveLocale, setLocale } from "./i18n";
import { locale, onLocaleChange } from "mygo-runtime";
import { App } from "./App";

async function bootstrap() {
  if (import.meta.env.DEV && !("mygo" in globalThis)) {
    const { installBrowserPreviewMock } = await import("./previewBridge");
    installBrowserPreviewMock();
  }
  setLocale(resolveLocale("auto", locale()));
  onLocaleChange((tag) => setLocale(resolveLocale("auto", tag)));
  const rootEl = document.getElementById("root");
  if (rootEl) {
    createRoot(rootEl).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>
    );
  }
}

void bootstrap();
