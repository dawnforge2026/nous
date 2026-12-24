/**
 * Lightweight runtime bridge between `apps/web` (shared PWA frontend) and `apps/desktop-tauri` (Tauri v2 shell).
 * Zero external Tauri npm dependency required: detects `window.__TAURI_INTERNALS__` cleanly and degrades
 * gracefully to no-ops / Web APIs in standard browsers and mobile PWAs.
 */

export type TrayLampStatus = "online" | "degraded" | "offline";

export type WindowThemePreference = "light" | "dark" | "system";

export type NativeMenuAction =
  | "new-session"
  | "open-settings"
  | "toggle-sidebar"
  | "toggle-inspector"
  | "open-command-palette"
  | "reload-data";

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
  /** True when the native shell enabled macOS Overlay titlebar (`titleBarStyle: "Overlay"`). */
  overlayTitlebar?: boolean;
}

export interface DroppedFilePayload {
  filename: string;
  mimeType: string;
  base64: string;
  byteSize: number;
}

export interface CustomUpdateInfo {
  version: string;
  currentVersion: string;
  notes?: string | null;
  date?: string | null;
}

export interface NativeUpdateProgress {
  event: "Started" | "Progress" | "Finished";
  contentLength?: number | null;
  chunkLength?: number | null;
  downloadedBytes?: number;
  progressPct?: number | null;
}

interface TauriInternals {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

function getTauriInternals(): TauriInternals | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternals };
  return w.__TAURI_INTERNALS__ ?? null;
}

function isAllowedExternalHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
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
 * Opens an external `http://` or `https://` URL in the OS default browser on Tauri desktop,
 * or in a new tab with `noopener,noreferrer` on standard Web browsers.
 * Rejects non-HTTP(S) schemes such as `file://`, `javascript:`, or `data:`.
 */
export async function openExternalUrl(url: string): Promise<boolean> {
  const trimmed = url.trim();
  if (!isAllowedExternalHttpUrl(trimmed)) {
    return false;
  }
  const internals = getTauriInternals();
  if (internals?.invoke) {
    try {
      await internals.invoke("open_external_url", { url: trimmed });
      return true;
    } catch {
      return false;
    }
  }
  if (typeof window !== "undefined") {
    window.open(trimmed, "_blank", "noopener,noreferrer");
    return true;
  }
  return false;
}

export interface SaveHubCredentialResult {
  ok: boolean;
  error?: string;
}

/**
 * Stores a Hub API token in the OS native credential store (Keychain / Credential Manager / Secret Service).
 * Returns `{ ok: true }` on success or `{ ok: false, error }` on validation, non-Tauri, or OS keyring failure.
 */
export async function saveHubCredential(hubUrl: string, token: string): Promise<SaveHubCredentialResult> {
  const internals = getTauriInternals();
  if (!internals?.invoke) {
    return { ok: false, error: "当前环境不支持操作系统凭据存储" };
  }
  const normalizedUrl = hubUrl.trim();
  const normalizedToken = token.trim();
  if (!normalizedUrl || !normalizedToken) {
    return { ok: false, error: "Hub 地址与 API Token 不能为空" };
  }
  try {
    const saved = await internals.invoke<boolean>("save_hub_credential", {
      hubUrl: normalizedUrl,
      token: normalizedToken,
    });
    if (!saved) {
      return { ok: false, error: "写入系统钥匙串未返回确认结果，请检查系统凭据权限" };
    }
    return { ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err ?? "写入系统钥匙串失败");
    return { ok: false, error };
  }
}

/**
 * Loads a previously persisted Hub API token from the OS native credential store.
 * Returns `null` on Web, when no credential is stored, or if the OS keyring is unavailable.
 */
export async function loadHubCredential(hubUrl: string): Promise<string | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  const normalizedUrl = hubUrl.trim();
  if (!normalizedUrl) return null;
  try {
    const token = await internals.invoke<string | null>("load_hub_credential", {
      hubUrl: normalizedUrl,
    });
    return token && token.trim().length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * Removes a stored Hub API token from the OS native credential store.
 */
export async function deleteHubCredential(hubUrl: string): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  const normalizedUrl = hubUrl.trim();
  if (!normalizedUrl) return false;
  try {
    return await internals.invoke<boolean>("delete_hub_credential", {
      hubUrl: normalizedUrl,
    });
  } catch {
    return false;
  }
}

/**
 * Synchronizes the native OS window theme (fixes bright white DWM titlebar on Windows in Dark mode).
 */
export async function setWindowTheme(theme: WindowThemePreference): Promise<void> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return;
  try {
    await internals.invoke("set_window_theme", { theme });
  } catch {
    // Ignore on platforms that do not support runtime window theme updates
  }
}

/**
 * Updates the native OS window title (and falls back to `document.title` on Web).
 */
export async function setWindowTitle(title: string): Promise<void> {
  const trimmed = title.trim();
  if (!trimmed) return;
  if (typeof document !== "undefined") {
    document.title = trimmed;
  }
  const internals = getTauriInternals();
  if (!internals?.invoke) return;
  try {
    await internals.invoke("set_window_title", { title: trimmed });
  } catch {
    // Ignore if main window is unavailable
  }
}

/**
 * Sets the macOS Dock badge count or requests Windows taskbar attention when count > 0.
 * Passing `null` or `0` clears the badge.
 */
export async function setBadgeCount(count: number | null): Promise<void> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return;
  const normalized =
    count !== null && Number.isFinite(count) && count > 0 ? Math.floor(count) : null;
  try {
    await internals.invoke("set_badge_count", { count: normalized });
  } catch {
    // Ignore on platforms where badges are unsupported
  }
}

/**
 * Sends a native OS desktop notification (graceful no-op returning `false` on Web or if denied/unsupported).
 */
export async function sendNativeNotification(title: string, body: string): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    return await internals.invoke<boolean>("send_native_notification", { title, body });
  } catch {
    return false;
  }
}

/**
 * Queries whether launch-at-login autostart is enabled on Tauri desktop.
 */
export async function getAutostartEnabled(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    return await internals.invoke<boolean>("get_autostart_enabled");
  } catch {
    return false;
  }
}

export interface AutostartToggleResult {
  ok: boolean;
  enabled: boolean;
  error?: string;
}

/**
 * Enables or disables launch-at-login autostart on Tauri desktop, returning `{ ok, enabled, error }`.
 * Resolves `{ ok: true, enabled: false }` when disabling succeeds cleanly (never misinterprets `false` as failure).
 */
export async function setAutostartEnabled(enabled: boolean): Promise<AutostartToggleResult> {
  const internals = getTauriInternals();
  if (!internals?.invoke) {
    return { ok: false, enabled: !enabled, error: "当前不在桌面客户端环境中" };
  }
  try {
    const result = await internals.invoke<boolean>("set_autostart_enabled", { enabled });
    return { ok: true, enabled: Boolean(result) };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err ?? "无法更改开机自启设置");
    return { ok: false, enabled: !enabled, error };
  }
}

/**
 * Safely reads a file that was recently dropped onto the Tauri desktop window (allowlisted in Rust memory,
 * capped at 20 MiB) and returns base64-encoded bytes suitable for Hub artifact upload.
 */
export async function readDroppedFileBase64(path: string): Promise<DroppedFilePayload | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  try {
    return await internals.invoke<DroppedFilePayload>("read_dropped_file_base64", { path: trimmed });
  } catch {
    return null;
  }
}

/**
 * Checks for Tauri desktop updates using either the default configured endpoint or a custom mirror URL,
 * with a bounded timeout (default 10s). Rethrows network/signature errors so callers can surface feedback.
 * Returns `null` on Web or when already up to date.
 */
export async function checkCustomUpdater(
  endpoint?: string | null,
  timeoutMs = 10_000,
): Promise<CustomUpdateInfo | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  const args: Record<string, unknown> = {};
  if (endpoint && endpoint.trim()) {
    args.endpoint = endpoint.trim();
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    args.timeoutMs = Math.floor(timeoutMs);
  }
  return await internals.invoke<CustomUpdateInfo | null>("check_custom_updater", args);
}

/**
 * Downloads and installs the update previously found by `checkCustomUpdater`.
 * Progress is emitted via `subscribeNativeUpdateProgress`.
 */
export async function installPendingUpdate(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  return await internals.invoke<boolean>("install_pending_update");
}

/**
 * Relaunches the Tauri desktop application after an update is installed.
 */
export async function relaunchDesktopApp(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    await internals.invoke("relaunch_desktop_app");
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads plain text from the native OS clipboard on Tauri desktop, falling back to `navigator.clipboard.readText` on Web.
 */
export async function readDesktopClipboardText(): Promise<string | null> {
  const internals = getTauriInternals();
  if (internals?.invoke) {
    try {
      const text = await internals.invoke<string | null>("read_clipboard_text");
      if (typeof text === "string") return text;
    } catch {
      // Fall through to Web clipboard API
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Writes plain text to the native OS clipboard on Tauri desktop, falling back to `navigator.clipboard.writeText` on Web.
 */
export async function writeDesktopClipboardText(text: string): Promise<boolean> {
  const internals = getTauriInternals();
  if (internals?.invoke) {
    try {
      await internals.invoke("write_clipboard_text", { text });
      return true;
    } catch {
      // Fall through to Web clipboard API
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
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
 * Subscribes to native OS drag-over state transitions (`DragDropEvent::Enter`/`Over`/`Leave`/`Drop`).
 */
export function subscribeNativeDragHover(onHover: (active: boolean) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (evt: Event) => {
    const detail = (evt as CustomEvent<{ active?: boolean }>).detail;
    if (typeof detail?.active === "boolean") {
      onHover(detail.active);
    }
  };
  window.addEventListener("nous:drag-hover", handler);
  return () => window.removeEventListener("nous:drag-hover", handler);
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
 * Subscribes to manual update check requests dispatched from the native Tauri system tray or app menu.
 */
export function subscribeNativeCheckUpdates(onCheck: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = () => onCheck();
  window.addEventListener("nous:check-updates", handler);
  return () => window.removeEventListener("nous:check-updates", handler);
}

/**
 * Subscribes to native update download progress emitted during `installPendingUpdate()`.
 */
export function subscribeNativeUpdateProgress(
  onProgress: (progress: NativeUpdateProgress) => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (evt: Event) => {
    const detail = (evt as CustomEvent<NativeUpdateProgress | undefined>).detail;
    if (detail && typeof detail.event === "string") {
      onProgress(detail);
    }
  };
  window.addEventListener("nous:update-progress", handler);
  return () => window.removeEventListener("nous:update-progress", handler);
}

const VALID_NATIVE_ACTIONS = new Set<NativeMenuAction>([
  "new-session",
  "open-settings",
  "toggle-sidebar",
  "toggle-inspector",
  "open-command-palette",
  "reload-data",
]);

/**
 * Subscribes to native application menu bar actions (`nous:native-action`).
 */
export function subscribeNativeAction(onAction: (action: NativeMenuAction) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (evt: Event) => {
    const detail = (evt as CustomEvent<{ action?: string }>).detail;
    if (detail?.action && VALID_NATIVE_ACTIONS.has(detail.action as NativeMenuAction)) {
      onAction(detail.action as NativeMenuAction);
    }
  };
  window.addEventListener("nous:native-action", handler);
  return () => window.removeEventListener("nous:native-action", handler);
}
