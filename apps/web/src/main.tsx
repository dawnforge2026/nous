import "./styles/index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { hydrateUiDensityPreference } from "./hooks/useThemeAndViewport.js";
import { isTauriDesktop, restoreWebPrefsFromBridge } from "./lib/tauri-bridge.js";

async function mountCockpit() {
  if (isTauriDesktop()) {
    await restoreWebPrefsFromBridge().catch(() => undefined);
  }
  hydrateUiDensityPreference();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void mountCockpit();
