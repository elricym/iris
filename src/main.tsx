import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/geist-mono";
import "@fontsource-variable/geist-mono/wght-italic.css";
import "./style.css";
import { App } from "./App";

async function bootstrap() {
  if (import.meta.env.DEV && !("mygo" in globalThis)) {
    const { installBrowserPreviewMock } = await import("./previewBridge");
    installBrowserPreviewMock();
  }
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
