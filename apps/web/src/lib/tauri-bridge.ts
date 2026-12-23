/**
 * Lightweight runtime bridge between `apps/web` (shared PWA frontend) and `apps/desktop-tauri` (Tauri v2 shell).
 * Zero external Tauri npm dependency required: detects `window.__TAURI_INTERNALS__` cleanly and degrades
 * gracefully to no-ops in standard Web browsers / mobile PWAs.
 */

export type TrayLampStatus = "online" | "degraded" | "offline";

export interface LocalProfileSummary {
  profile: string;
  hubUrl: string;
  hasToken: boolean;
}

export interface LocalProfileCredentials {
  profile: string;
  hubUrl: string;
  apiToken: string | null;
}

export interface DesktopRuntimeInfo {
  platform: string;
  profile: string;
  tauriVersion: string;
  hubUrl: string;
  updaterEndpoint?: string | null;
  availableProfiles?: LocalProfileSummary[];
}

interface TauriInternals {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

function getTauriInternals(): TauriInternals | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternals };
  return w.__TAURI_INTERNALS__ ?? null;
}

export function isTauriDesktop(): boolean {
  return Boolean(getTauriInternals()?.invoke);
}

export async function getDesktopRuntimeInfo(): Promise<DesktopRuntimeInfo | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    return await internals.invoke<DesktopRuntimeInfo>("get_desktop_info");
  } catch {
    return null;
  }
}

export async function listLocalProfiles(): Promise<LocalProfileSummary[]> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return [];
  try {
    return await internals.invoke<LocalProfileSummary[]>("list_local_profiles");
  } catch {
    return [];
  }
}

export async function getLocalProfileCredentials(profile: string): Promise<LocalProfileCredentials | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    return await internals.invoke<LocalProfileCredentials>("get_local_profile_credentials", { profile });
  } catch {
    return null;
  }
}

export async function syncTrayStatus(status: TrayLampStatus, tooltip: string): Promise<void> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return;
  try {
    await internals.invoke("set_tray_status", { status, tooltip });
  } catch {
    // Ignore when tray icon is unavailable (e.g. headless Linux)
  }
}

/**
 * Subscribes to real OS absolute file paths dropped onto the Tauri v2 desktop window.
 * The Rust shell emits `window.dispatchEvent(new CustomEvent("nous:file-drop", { detail: { paths } }))`.
 */
export function subscribeNativeFileDrop(onPaths: (paths: string[]) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (evt: Event) => {
    const detail = (evt as CustomEvent<{ paths?: string[] }>).detail;
    if (Array.isArray(detail?.paths) && detail.paths.length > 0) {
      onPaths(detail.paths);
    }
  };
  window.addEventListener("nous:file-drop", handler);
  return () => window.removeEventListener("nous:file-drop", handler);
}

/**
 * Subscribes to profile switch requests dispatched from the native Tauri system tray menu.
 */
export function subscribeNativeProfileSwitch(
  onSwitch: (detail: { profile: string; hubUrl: string }) => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (evt: Event) => {
    const detail = (evt as CustomEvent<{ profile?: string; hubUrl?: string }>).detail;
    if (detail?.profile && detail?.hubUrl) {
      onSwitch({ profile: detail.profile, hubUrl: detail.hubUrl });
    }
  };
  window.addEventListener("nous:switch-profile", handler);
  return () => window.removeEventListener("nous:switch-profile", handler);
}

/**
 * Subscribes to manual update check requests dispatched from the native Tauri system tray menu.
 */
export function subscribeNativeCheckUpdates(onCheck: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = () => onCheck();
  window.addEventListener("nous:check-updates", handler);
  return () => window.removeEventListener("nous:check-updates", handler);
}
