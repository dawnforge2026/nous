import "./styles/index.css";
import "./styles/mobile-pwa-craft3.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { hydrateUiDensityPreference } from "./hooks/useThemeAndViewport.js";
import { registerPwaServiceWorker } from "./lib/pwa-sw.js";
import { isTauriDesktop, restoreWebPrefsFromBridge } from "./lib/tauri-bridge.js";

async function mountCockpit() {
  if (isTauriDesktop()) {
    await restoreWebPrefsFromBridge().catch(() => undefined);
  }
  hydrateUiDensityPreference();
  registerPwaServiceWorker();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ErrorBoundary scope="app">
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
}

void mountCockpit();
