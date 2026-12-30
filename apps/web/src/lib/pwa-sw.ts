import { isTauriDesktop } from "./tauri-bridge.js";

export interface ServiceWorkerRegistrationEnv {
  isProd?: boolean;
  isTauri?: boolean;
  protocol?: string;
  hasServiceWorker?: boolean;
}

/**
 * Service Worker is ONLY registered in non-Tauri production browser sessions over http(s)
 * so Vite dev HMR and Tauri desktop WebViews are never interfered with.
 */
export function shouldRegisterServiceWorker(env?: ServiceWorkerRegistrationEnv): boolean {
  const metaEnv = (import.meta as unknown as { env?: { PROD?: boolean } }).env;
  const isProd = env?.isProd ?? Boolean(metaEnv?.PROD);
  if (!isProd) return false;

  const isTauri = env?.isTauri ?? isTauriDesktop();
  if (isTauri) return false;

  const protocol =
    env?.protocol ?? (typeof window !== "undefined" ? window.location?.protocol : "");
  if (protocol !== "https:" && protocol !== "http:") return false;

  const hasServiceWorker =
    env?.hasServiceWorker ??
    (typeof navigator !== "undefined" && "serviceWorker" in navigator);
  return hasServiceWorker;
}

export function registerPwaServiceWorker(): void {
  if (!shouldRegisterServiceWorker()) return;
  if (typeof window === "undefined" || typeof navigator === "undefined" || !navigator.serviceWorker) {
    return;
  }
  const doRegister = () => {
    void navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .catch(() => undefined);
  };
  if (document.readyState === "complete") {
    doRegister();
  } else {
    window.addEventListener("load", doRegister, { once: true });
  }
}
