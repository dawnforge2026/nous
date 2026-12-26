import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { isTauriDesktop, restoreWebPrefsFromBridge } from "./lib/tauri-bridge.js";
import "./styles/index.css";

async function mountCockpit() {
  if (isTauriDesktop()) {
    await restoreWebPrefsFromBridge().catch(() => undefined);
  }
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void mountCockpit();
