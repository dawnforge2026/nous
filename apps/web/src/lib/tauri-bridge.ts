/**
 * Lightweight runtime bridge between `apps/web` (shared PWA frontend) and `apps/desktop-tauri` (Tauri v2 shell).
 * Zero external Tauri npm dependency required: detects `window.__TAURI_INTERNALS__` cleanly and degrades
 * gracefully to no-ops / Web APIs in standard browsers and mobile PWAs.
 */

import { credentialStoreName } from "./platform.js";

export type TrayLampStatus = "online" | "degraded" | "offline";

export type WindowThemePreference = "light" | "dark" | "system";

export type NativeMenuAction =
  | "new-session"
  | "open-settings"
  | "toggle-sidebar"
  | "toggle-inspector"
  | "open-command-palette"
  | "reload-data"
  | "find"
  | "quit-requested";

export const UPDATER_ENDPOINT_STORAGE_KEY = "nous.updaterEndpoint";

export function getConfiguredUpdaterEndpoint(explicit?: string | null): string | null {
  if (explicit && explicit.trim()) return explicit.trim();
  if (typeof window !== "undefined") {
    try {
      const saved = window.localStorage.getItem(UPDATER_ENDPOINT_STORAGE_KEY)?.trim();
      if (saved) return saved;
    } catch {
      // Ignore storage restrictions
    }
  }
  return null;
}

export function setConfiguredUpdaterEndpoint(endpoint: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const clean = endpoint?.trim();
    if (clean) {
      window.localStorage.setItem(UPDATER_ENDPOINT_STORAGE_KEY, clean);
    } else {
      window.localStorage.removeItem(UPDATER_ENDPOINT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restrictions
  }
}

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
  hostname?: string | null;
  profile: string;
  tauriVersion: string;
  hubUrl: string;
  updaterEndpoint?: string | null;
  availableProfiles?: LocalProfileSummary[];
  /** True when the native shell enabled macOS Overlay titlebar (`titleBarStyle: "Overlay"`). */
  overlayTitlebar?: boolean;
  /** True when the native shell enabled Windows frameless custom titlebar (`decorations: false`). */
  customTitlebar?: boolean;
  /** True when macOS native `Effect::Sidebar` vibrancy was applied successfully. */
  macVibrancy?: boolean;
  /** True when the current desktop window is in native OS fullscreen mode. */
  isFullscreen?: boolean;
  /** True when running inside a secondary pop-out desktop window (`nous-popout-*`). */
  isSecondaryWindow?: boolean;
}

export interface LocalFileOpenResult {
  ok: boolean;
  opened: boolean;
  path: string;
  app: "vscode" | "default";
  command?: string | null;
  reason?: string | null;
  message?: string | null;
  unsupported?: boolean;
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

/**
 * Returns `true` when primary-window-only desktop effects (tray status/pending count,
 * dock/taskbar badge count, and OS native notifications) must be suppressed:
 * - While on Tauri desktop before `getDesktopRuntimeInfo()` resolves (`desktopInfo === null`),
 *   preventing secondary pop-out windows from emitting mount-time IPC writes before
 *   `isSecondaryWindow` is known.
 * - Whenever `desktopInfo?.isSecondaryWindow === true`.
 */
export function shouldSuppressPrimaryDesktopEffects(
  desktopInfo: Pick<DesktopRuntimeInfo, "isSecondaryWindow"> | null | undefined,
  isDesktop: boolean = isTauriDesktop(),
): boolean {
  if (desktopInfo?.isSecondaryWindow) return true;
  if (isDesktop && !desktopInfo) return true;
  return false;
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

/**
 * Minimizes the current Tauri desktop window. Clean no-op returning `false` on Web.
 */
export async function minimizeDesktopWindow(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    await internals.invoke("window_minimize");
    return true;
  } catch {
    return false;
  }
}

/**
 * Toggles maximize/restore state on the current Tauri desktop window and returns the new
 * maximized boolean state (or `null` on Web / IPC error).
 */
export async function toggleMaximizeDesktopWindow(): Promise<boolean | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    return await internals.invoke<boolean>("window_toggle_maximize");
  } catch {
    return null;
  }
}

/**
 * Closes the current Tauri desktop window (respects main window hide-to-tray policy on `"main"`,
 * and destroys secondary pop-out windows cleanly). Clean no-op returning `false` on Web.
 */
export async function closeDesktopWindow(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    await internals.invoke("window_close");
    return true;
  } catch {
    return false;
  }
}

/**
 * Queries whether the current Tauri desktop window is currently maximized.
 */
export async function isDesktopWindowMaximized(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    return Boolean(await internals.invoke<boolean>("window_is_maximized"));
  } catch {
    return false;
  }
}

/**
 * Queries whether the current desktop window (or browser document) is currently fullscreen.
 */
export async function getWindowFullscreenState(): Promise<boolean> {
  const internals = getTauriInternals();
  if (internals?.invoke) {
    try {
      return Boolean(await internals.invoke<boolean>("get_window_fullscreen_state"));
    } catch {
      // Fall back to browser Fullscreen API below
    }
  }
  if (typeof document !== "undefined") {
    return Boolean(document.fullscreenElement);
  }
  return false;
}

export const FULLSCREEN_CHANGED_EVENT = "nous://fullscreen-changed";

/**
 * Toggles `data-mac-fullscreen="true"` on the document root so macOS Overlay titlebar
 * clearance smoothly transitions from 80px to 12px in native fullscreen (eliminating the empty gap).
 */
export function syncMacFullscreenAttribute(
  isFullscreen: boolean,
  target?: { setAttribute: (k: string, v: string) => void; removeAttribute: (k: string) => void } | null,
): void {
  const el = target ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (!el) return;
  if (isFullscreen) {
    el.setAttribute("data-mac-fullscreen", "true");
  } else {
    el.removeAttribute("data-mac-fullscreen");
  }
}

/**
 * Subscribes to native Tauri `"nous://fullscreen-changed"` transitions AND standard Web
 * `fullscreenchange` events, invoking `onChange(isFullscreen)` whenever fullscreen state toggles.
 */
export function subscribeWindowFullscreenChanged(
  onChange: (isFullscreen: boolean) => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onNativeFullscreen = (evt: Event) => {
    const detail = (evt as CustomEvent<boolean | { isFullscreen?: boolean } | undefined>).detail;
    if (typeof detail === "boolean") {
      onChange(detail);
    } else if (detail && typeof detail.isFullscreen === "boolean") {
      onChange(detail.isFullscreen);
    }
  };
  const onDomFullscreen = () => {
    if (typeof document !== "undefined") {
      onChange(Boolean(document.fullscreenElement));
    }
  };
  window.addEventListener(FULLSCREEN_CHANGED_EVENT, onNativeFullscreen);
  if (typeof document !== "undefined") {
    document.addEventListener("fullscreenchange", onDomFullscreen);
  }
  return () => {
    window.removeEventListener(FULLSCREEN_CHANGED_EVENT, onNativeFullscreen);
    if (typeof document !== "undefined") {
      document.removeEventListener("fullscreenchange", onDomFullscreen);
    }
  };
}

export const WINDOW_ALWAYS_ON_TOP_CHANGED_EVENT = "nous:window-always-on-top-changed";

/**
 * Queries whether the current Tauri desktop window is pinned Always-on-Top.
 * Graceful no-op returning `false` on Web or unsupported platforms.
 */
export async function getWindowAlwaysOnTop(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    return Boolean(await internals.invoke<boolean>("get_window_always_on_top"));
  } catch {
    return false;
  }
}

/**
 * Enables or disables Always-on-Top pinning for the current Tauri desktop window.
 * Returns the resulting boolean state, or `null` outside Tauri desktop / on IPC error.
 */
export async function setWindowAlwaysOnTop(alwaysOnTop: boolean): Promise<boolean | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    const next = Boolean(
      await internals.invoke<boolean>("set_window_always_on_top", {
        alwaysOnTop: Boolean(alwaysOnTop),
      }),
    );
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(WINDOW_ALWAYS_ON_TOP_CHANGED_EVENT, {
          detail: { alwaysOnTop: next },
        }),
      );
    }
    return next;
  } catch {
    return null;
  }
}

/**
 * Toggles Always-on-Top pinning for the current Tauri desktop window.
 * Returns the new boolean state, or `null` outside Tauri desktop / on IPC error.
 */
export async function toggleWindowAlwaysOnTop(): Promise<boolean | null> {
  const current = await getWindowAlwaysOnTop();
  return setWindowAlwaysOnTop(!current);
}

/**
 * Starts native OS window dragging for the current frameless Tauri desktop window.
 */
export async function startDesktopWindowDragging(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    await internals.invoke("window_start_dragging");
    return true;
  } catch {
    return false;
  }
}

const POPOUT_FORBIDDEN_SCHEMES = ["javascript:", "vbscript:", "data:", "file:", "blob:", "://"];

/**
 * Client-side guard mirroring Rust `validate_popout_hash_route`: accepts only internal SPA hash
 * routes starting with `#/` and rejects control chars, whitespace, backslashes, or URI schemes.
 */
export function isValidPopoutHashRoute(hashRoute: string): boolean {
  if (typeof hashRoute !== "string" || hashRoute.length < 2 || hashRoute.length > 2048) {
    return false;
  }
  if (!hashRoute.startsWith("#/") || hashRoute.startsWith("#//")) {
    return false;
  }
  // Reject ASCII control chars, whitespace, backslashes, and HTML/script metacharacters
  if (/[\u0000-\u0020\u007f\\<>'"`]/.test(hashRoute)) {
    return false;
  }
  const lower = hashRoute.toLowerCase();
  return !POPOUT_FORBIDDEN_SCHEMES.some((pattern) => lower.includes(pattern));
}

/**
 * Low-level guarded Tauri IPC wrapper for `open_route_window`, shared by both `openRouteWindow`
 * and `triggerPopoutRouteWindow` so hash-route validation and argument shape stay unified.
 */
export async function invokeOpenRouteWindow(
  hashRoute: string,
  title?: string,
): Promise<{ ok: true; label: string | null } | { ok: false }> {
  if (!isValidPopoutHashRoute(hashRoute)) {
    return { ok: false };
  }
  const internals = getTauriInternals();
  if (!internals?.invoke) return { ok: false };
  try {
    const args: Record<string, unknown> = { hashRoute };
    const cleanTitle = title?.trim();
    if (cleanTitle) {
      args.title = cleanTitle;
    }
    const label = await internals.invoke<string | undefined>("open_route_window", args);
    return {
      ok: true,
      label: typeof label === "string" && label.trim().length > 0 ? label : null,
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Opens a secondary Tauri desktop cockpit window at the given internal SPA `hashRoute`
 * (e.g. `#/session/sess_123` or `#/workstreams/ws_1`), returning the new window label
 * (`nous-popout-<id>`) or `null` outside Tauri desktop / when rejected.
 */
export async function openRouteWindow(
  hashRoute: string,
  title?: string,
): Promise<string | null> {
  const res = await invokeOpenRouteWindow(hashRoute, title);
  return res.ok ? res.label : null;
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

export async function syncTrayStatus(
  status: TrayLampStatus,
  tooltip: string,
  pendingCount?: number,
): Promise<void> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return;
  const normalizedPending =
    typeof pendingCount === "number" && Number.isFinite(pendingCount) && pendingCount >= 0
      ? Math.floor(pendingCount)
      : undefined;
  try {
    await internals.invoke("set_tray_status", {
      status,
      tooltip,
      ...(normalizedPending !== undefined ? { pendingCount: normalizedPending } : {}),
    });
  } catch {
    // Ignore when tray icon is unavailable (e.g. headless Linux)
  }
}

/** Alias for `syncTrayStatus` matching the Rust `set_tray_status` command name. */
export const setTrayStatus = syncTrayStatus;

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

/**
 * Registers an `http(s)://` origin in Tauri's bounded in-memory Webpage Preview allowlist so
 * macOS WKWebView and Linux WebKitGTK allow the sandboxed preview `<iframe>` subframe without
 * weakening `on_new_window` popup security. Clean no-op returning `true` on standard Web browsers.
 */
export async function allowWebPreviewUrl(url: string): Promise<boolean> {
  const trimmed = url.trim();
  if (!isAllowedExternalHttpUrl(trimmed)) {
    return false;
  }
  const internals = getTauriInternals();
  if (!internals?.invoke) return true;
  try {
    return await internals.invoke<boolean>("allow_web_preview_url", { url: trimmed });
  } catch {
    return false;
  }
}

/**
 * Clears Tauri's in-memory Webpage Preview origin allowlist (clean no-op outside Tauri desktop).
 */
export async function clearWebPreviewAllowlist(): Promise<void> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return;
  try {
    await internals.invoke("clear_web_preview_allowlist");
  } catch {
    // Ignore when unavailable
  }
}

export interface WebPreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type WebPreviewNavAction = "back" | "forward" | "reload";

export interface WebPreviewOpenResult {
  ok: boolean;
  unsupported?: boolean;
  error?: string;
}

function isCommandNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /command\s+[a-z0-9_]+\s+not\s+found|unknown command|not implemented/i.test(msg);
}

/**
 * Opens or navigates Tauri v2's native embedded `"web-preview"` child webview at the specified
 * logical bounds inside the `"main"` window. Returns `{ ok: false, unsupported: true }` outside
 * Tauri desktop or on older Tauri binaries so callers can fall back to sandboxed `<iframe>`.
 */
export async function webPreviewOpen(
  url: string,
  bounds: WebPreviewBounds,
): Promise<WebPreviewOpenResult> {
  const trimmed = url.trim();
  if (!isAllowedExternalHttpUrl(trimmed)) {
    return { ok: false, error: "仅允许预览 http:// 或 https:// 网址" };
  }
  const internals = getTauriInternals();
  if (!internals?.invoke) {
    return { ok: false, unsupported: true };
  }
  try {
    await internals.invoke("web_preview_open", {
      url: trimmed,
      x: bounds.x,
      y: bounds.y,
      width: Math.max(1, bounds.width),
      height: Math.max(1, bounds.height),
    });
    return { ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err ?? "无法打开原生网页预览");
    return {
      ok: false,
      unsupported: isCommandNotFoundError(err),
      error,
    };
  }
}

/**
 * Updates logical bounds and visibility of the native embedded `"web-preview"` child webview.
 */
export async function webPreviewSetBounds(
  bounds: WebPreviewBounds,
  visible: boolean,
): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    await internals.invoke("web_preview_set_bounds", {
      x: bounds.x,
      y: bounds.y,
      width: Math.max(1, bounds.width),
      height: Math.max(1, bounds.height),
      visible: Boolean(visible),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sends a navigation command (`"back"`, `"forward"`, or `"reload"`) to the native `"web-preview"`
 * child webview.
 */
export async function webPreviewNavigate(action: WebPreviewNavAction): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    await internals.invoke("web_preview_navigate", { action });
    return true;
  } catch {
    return false;
  }
}

/**
 * Hides and closes the native embedded `"web-preview"` child webview cleanly.
 */
export async function webPreviewClose(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    await internals.invoke("web_preview_close");
    return true;
  } catch {
    return false;
  }
}

/**
 * Subscribes to `"nous://web-preview-nav"` navigation updates emitted by the native child webview
 * whenever redirects or in-page link clicks change the loaded URL.
 */
export function subscribeWebPreviewNav(onNavigate: (url: string) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (evt: Event) => {
    const detail = (evt as CustomEvent<{ url?: string } | undefined>).detail;
    if (typeof detail?.url === "string" && detail.url.trim().length > 0) {
      onNavigate(detail.url.trim());
    }
  };
  window.addEventListener("nous://web-preview-nav", handler);
  return () => window.removeEventListener("nous://web-preview-nav", handler);
}

/**
 * Opens an existing local file directly in local VS Code or the OS default app via the Tauri shell.
 * Returns `{ ok: false, opened: false, unsupported: true }` on Web or older Tauri binaries.
 */
export async function openLocalFileInApp(opts: {
  path: string;
  app: "vscode" | "default";
  line?: number;
  column?: number;
}): Promise<LocalFileOpenResult> {
  const internals = getTauriInternals();
  if (!internals?.invoke) {
    return {
      ok: false,
      opened: false,
      path: opts.path,
      app: opts.app,
      unsupported: true,
    };
  }
  try {
    return await internals.invoke<LocalFileOpenResult>("open_local_file_in_app", {
      path: opts.path,
      app: opts.app,
      ...(opts.line !== undefined ? { line: opts.line } : {}),
      ...(opts.column !== undefined ? { column: opts.column } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err ?? "打开本地文件失败");
    return {
      ok: false,
      opened: false,
      path: opts.path,
      app: opts.app,
      unsupported: isCommandNotFoundError(err),
      message,
    };
  }
}

/**
 * Saves a remote node's preview file bytes (<= 25 MiB) into Tauri's local preview cache and opens
 * that local copy in local VS Code or the OS default app.
 */
export async function saveAndOpenRemotePreviewFile(opts: {
  nodeId: string;
  remotePath: string;
  filename: string;
  contentBase64: string;
  app: "vscode" | "default";
  line?: number;
  column?: number;
}): Promise<LocalFileOpenResult> {
  const internals = getTauriInternals();
  if (!internals?.invoke) {
    return {
      ok: false,
      opened: false,
      path: opts.remotePath,
      app: opts.app,
      unsupported: true,
    };
  }
  try {
    return await internals.invoke<LocalFileOpenResult>("save_and_open_remote_preview_file", {
      nodeId: opts.nodeId,
      remotePath: opts.remotePath,
      filename: opts.filename,
      contentBase64: opts.contentBase64,
      app: opts.app,
      ...(opts.line !== undefined ? { line: opts.line } : {}),
      ...(opts.column !== undefined ? { column: opts.column } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err ?? "保存并打开远端副本失败");
    return {
      ok: false,
      opened: false,
      path: opts.remotePath,
      app: opts.app,
      unsupported: isCommandNotFoundError(err),
      message,
    };
  }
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
      return { ok: false, error: `写入${credentialStoreName()}未返回确认结果，请检查系统凭据权限` };
    }
    return { ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err ?? `写入${credentialStoreName()}失败`);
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
 * Synchronizes Windows 11 DWM titlebar caption color & dark chrome (`DWMWA_CAPTION_COLOR` /
 * `DWMWA_USE_IMMERSIVE_DARK_MODE`). Clean no-op on macOS, Linux, and standard Web browsers.
 */
export async function setWindowThemeChrome(dark: boolean): Promise<void> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return;
  try {
    await internals.invoke("set_window_theme_chrome", { dark: Boolean(dark) });
  } catch {
    // Ignore on older OS versions or non-Windows platforms
  }
}

/**
 * Registers an Inline Visual HTML payload in the Tauri desktop in-memory protocol store
 * (`nous-visual://localhost/<token>` on macOS/Linux, `http://nous-visual.localhost/<token>` on Windows)
 * so sandboxed `<iframe sandbox="allow-scripts">` renders with its own isolated zero-network CSP
 * instead of inheriting Tauri's parent `script-src 'self'` CSP (PR-A-P0-7).
 * Returns `null` on Web browsers or if registration fails (caller falls back to `srcDoc`).
 */
export async function registerInlineVisual(html: string): Promise<string | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    const url = await internals.invoke<string>("register_inline_visual", { html });
    return typeof url === "string" && url.trim().length > 0 ? url : null;
  } catch {
    return null;
  }
}

/**
 * Removes a previously registered Inline Visual entry from the Tauri desktop protocol store.
 * Accepts either the bare UUID token or the full `nous-visual://` / `http://nous-visual.localhost/` URL.
 */
export async function unregisterInlineVisual(tokenOrUrl: string): Promise<void> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return;
  const trimmed = tokenOrUrl.trim();
  if (!trimmed) return;
  try {
    await internals.invoke("unregister_inline_visual", { tokenOrUrl: trimmed });
  } catch {
    // Ignore cleanup errors if entry was already evicted
  }
}

/**
 * Confirms application quit after frontend unsaved-draft guards have cleared (PR-A-P0-7).
 */
export async function confirmAppQuit(): Promise<void> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return;
  try {
    await internals.invoke("confirm_app_quit");
  } catch {
    // Ignore if unavailable
  }
}

/**
 * Acknowledges receipt of a native `quit-requested` event so the Rust quit-guard
 * watchdog does not force-exit while the unsaved-draft dialog is shown (DESKTOP-P1-1).
 * No-op outside Tauri desktop.
 */
export async function confirmQuitAck(): Promise<void> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return;
  try {
    await internals.invoke("confirm_quit_ack");
  } catch {
    // Ignore if unavailable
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

export type DesktopNotificationPermissionState =
  | "granted"
  | "denied"
  | "prompt"
  | "unsupported";

/**
 * Checks/requests desktop OS (or browser) notification permission cleanly.
 * Gracefully degrades to `"unsupported"` on older Tauri binaries without `ensure_notification_permission`.
 */
export async function ensureDesktopNotificationPermission(): Promise<DesktopNotificationPermissionState> {
  const internals = getTauriInternals();
  if (internals?.invoke) {
    try {
      const raw = await internals.invoke<string>("ensure_notification_permission");
      const norm = String(raw ?? "").toLowerCase();
      if (norm === "granted") return "granted";
      if (norm === "denied") return "denied";
      if (norm.startsWith("prompt")) return "prompt";
      return "unsupported";
    } catch {
      return "unsupported";
    }
  }
  if (typeof window !== "undefined" && typeof Notification !== "undefined") {
    try {
      if (Notification.permission === "granted") return "granted";
      if (Notification.permission === "denied") return "denied";
      if (typeof Notification.requestPermission === "function") {
        const res = await Notification.requestPermission();
        if (res === "granted") return "granted";
        if (res === "denied") return "denied";
        return "prompt";
      }
      return "prompt";
    } catch {
      return "unsupported";
    }
  }
  return "unsupported";
}

/**
 * Sends a native OS desktop notification with an optional validated internal `#/...` `hashRoute`.
 * On Tauri desktop, forwards `hashRoute` to `send_native_notification` (falling back seamlessly
 * to the 2-arg call on older binaries). On standard Web browsers with granted Notification permission,
 * creates a Web `Notification` whose `onclick` focuses the tab and jumps to `hashRoute`.
 */
export async function sendNativeNotification(
  title: string,
  body: string,
  hashRoute?: string,
): Promise<boolean> {
  const cleanTitle = title.trim();
  if (!cleanTitle) return false;
  const validRoute =
    hashRoute && isValidPopoutHashRoute(hashRoute.trim()) ? hashRoute.trim() : undefined;

  const internals = getTauriInternals();
  if (internals?.invoke) {
    try {
      return await internals.invoke<boolean>("send_native_notification", {
        title: cleanTitle,
        body,
        ...(validRoute ? { hashRoute: validRoute } : {}),
      });
    } catch {
      if (validRoute) {
        try {
          return await internals.invoke<boolean>("send_native_notification", {
            title: cleanTitle,
            body,
          });
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  if (
    typeof window !== "undefined" &&
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  ) {
    try {
      const notif = new Notification(cleanTitle, { body });
      notif.onclick = () => {
        try {
          window.focus?.();
        } catch {
          // Ignore focus errors
        }
        if (validRoute) {
          window.location.hash = validRoute;
          try {
            window.dispatchEvent?.(
              new CustomEvent(DESKTOP_NAVIGATE_ROUTE_EVENT, {
                detail: { hashRoute: validRoute },
              }),
            );
          } catch {
            // Ignore CustomEvent / dispatchEvent absence in minimal test mocks
          }
        }
        try {
          notif.close?.();
        } catch {
          // Ignore close errors
        }
      };
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Desktop UI Zoom, Redacted Diagnostics & Cold-Start Deep Link Consumption
// ---------------------------------------------------------------------------

export const UI_ZOOM_STORAGE_KEY = "nous.ui.zoomFactor";
export const UI_ZOOM_MIN = 0.75;
export const UI_ZOOM_MAX = 1.75;
export const UI_ZOOM_DEFAULT = 1.0;
export const UI_ZOOM_STEP = 0.1;
export const ZOOM_CHANGED_EVENT = "nous:zoom-changed";

export function clampUiZoomFactor(factor: number): number {
  if (!Number.isFinite(factor)) return UI_ZOOM_DEFAULT;
  const clamped = Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, factor));
  return Math.round(clamped * 100) / 100;
}

export function stepUiZoomFactor(current: number, delta: number): number {
  const base = Number.isFinite(current) ? current : UI_ZOOM_DEFAULT;
  return clampUiZoomFactor(base + delta);
}

export function loadUiZoomFactor(storage?: Pick<Storage, "getItem"> | null): number {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    if (!store) return UI_ZOOM_DEFAULT;
    const raw = store.getItem(UI_ZOOM_STORAGE_KEY);
    if (!raw) return UI_ZOOM_DEFAULT;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampUiZoomFactor(parsed) : UI_ZOOM_DEFAULT;
  } catch {
    return UI_ZOOM_DEFAULT;
  }
}

export function saveUiZoomFactor(
  factor: number,
  storage?: Pick<Storage, "setItem"> | null,
): number {
  const clamped = clampUiZoomFactor(factor);
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    store?.setItem(UI_ZOOM_STORAGE_KEY, String(clamped));
  } catch {
    // Ignore storage restrictions
  }
  return clamped;
}

function applyFallbackCssZoom(factor: number): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  const root = document.documentElement;
  if (Math.abs(factor - 1) < 0.001) {
    root.style.removeProperty("zoom");
  } else {
    root.style.setProperty("zoom", String(factor));
  }
}

/**
 * Sets desktop webview zoom factor (`0.75..=1.75`), persists `nous.ui.zoomFactor` in `localStorage`,
 * and dispatches `nous:zoom-changed`. Falls back to CSS root `zoom` on standard Web browsers or
 * older Tauri binaries that do not expose `set_webview_zoom`.
 */
export async function setDesktopWebviewZoom(
  factor: number,
  opts?: { dispatch?: boolean },
): Promise<number> {
  const clamped = saveUiZoomFactor(factor);
  const internals = getTauriInternals();
  let appliedNative = false;
  if (internals?.invoke) {
    try {
      await internals.invoke("set_webview_zoom", { factor: clamped });
      appliedNative = true;
      // Clear any leftover CSS zoom if native zoom succeeded
      applyFallbackCssZoom(1);
    } catch {
      // Gracefully degrade on older Tauri binaries without `set_webview_zoom`
    }
  }
  if (!appliedNative) {
    applyFallbackCssZoom(clamped);
  }
  if (opts?.dispatch !== false && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(ZOOM_CHANGED_EVENT, { detail: { factor: clamped } }));
  }
  return clamped;
}

/**
 * Subscribes to `"nous:zoom-changed"` events emitted by the native desktop View menu or Settings UI,
 * persisting the updated zoom factor to `localStorage` and invoking `onZoom(factor)`.
 */
export function subscribeDesktopZoomChanged(onZoom: (factor: number) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (evt: Event) => {
    const detail = (evt as CustomEvent<{ factor?: unknown } | number | undefined>).detail;
    const raw =
      typeof detail === "number"
        ? detail
        : detail && typeof detail === "object"
          ? Number(detail.factor)
          : NaN;
    if (!Number.isFinite(raw)) return;
    const clamped = saveUiZoomFactor(raw);
    onZoom(clamped);
  };
  window.addEventListener(ZOOM_CHANGED_EVENT, handler);
  return () => window.removeEventListener(ZOOM_CHANGED_EVENT, handler);
}

export interface DiagnosticMonitorInfo {
  name?: string | null;
  scaleFactor: number;
  workAreaX: number;
  workAreaY: number;
  workAreaWidth: number;
  workAreaHeight: number;
}

export interface DesktopDiagnosticsSnapshot {
  os: string;
  arch: string;
  appVersion: string;
  activeProfile: string;
  webBundle: WebBundleStatus;
  updaterHost?: string | null;
  monitors: DiagnosticMonitorInfo[];
  localProfileNames: string[];
  cuaHelperPresent: boolean;
}

/**
 * Collects a strictly secret-free desktop diagnostics snapshot via Tauri `collect_desktop_diagnostics`.
 * Returns `null` gracefully on Web browsers or older Tauri binaries that do not expose the command.
 */
export async function collectDesktopDiagnostics(): Promise<DesktopDiagnosticsSnapshot | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    const snap = await internals.invoke<DesktopDiagnosticsSnapshot>("collect_desktop_diagnostics");
    return snap && typeof snap === "object" ? snap : null;
  } catch {
    return null;
  }
}

/**
 * Consumes any cold-start `nous://` deep-link route queued by Tauri before the frontend mounted.
 * Returns a validated `#/...` hash route string, or `null` on Web / older Tauri binaries / empty queue.
 */
export async function takePendingDesktopDeepLink(): Promise<string | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    const raw = await internals.invoke<string | null>("take_pending_deep_link");
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return isValidPopoutHashRoute(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

export interface GlobalShortcutStatus {
  shortcut: string | null;
  active: boolean;
  error: string | null;
}

export const SPOTLIGHT_OPENED_EVENT = "nous:spotlight-opened";

/**
 * Queries the currently configured OS global shortcut status for the Spotlight Quick-Dispatch HUD.
 * Returns `null` outside Tauri Desktop.
 */
export async function getDesktopGlobalShortcut(): Promise<GlobalShortcutStatus | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    return await internals.invoke<GlobalShortcutStatus>("get_global_shortcut");
  } catch {
    return null;
  }
}

/**
 * Registers (or disables when `null`) the OS global shortcut for summoning the Spotlight HUD.
 * Returns `{ shortcut, active, error }` so OS shortcut conflicts surface cleanly inline.
 */
export async function setDesktopGlobalShortcut(
  shortcut: string | null,
): Promise<GlobalShortcutStatus | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  const normalized = shortcut && shortcut.trim().length > 0 ? shortcut.trim() : null;
  try {
    return await internals.invoke<GlobalShortcutStatus>("set_global_shortcut", {
      shortcut: normalized,
    });
  } catch (err) {
    return {
      shortcut: normalized,
      active: false,
      error: err instanceof Error ? err.message : String(err ?? "设置全局快捷键失败"),
    };
  }
}

/**
 * Toggles the reusable always-on-top `"nous-spotlight"` HUD window on Tauri Desktop.
 * Clean no-op returning `false` outside Tauri Desktop.
 */
export async function toggleDesktopSpotlightHud(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    return Boolean(await internals.invoke<boolean>("toggle_spotlight_hud"));
  } catch {
    return false;
  }
}

/**
 * Hides the `"nous-spotlight"` HUD window cleanly (no-op returning `false` outside Tauri Desktop).
 */
export async function hideDesktopSpotlightHud(): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    await internals.invoke<boolean>("hide_spotlight_hud");
    return true;
  } catch {
    return false;
  }
}

/**
 * Updates the Tauri Spotlight HUD blur-guard state (`set_spotlight_pinned_or_busy`) so OS
 * focus-loss (`WindowEvent::Focused(false)`) never dismisses a pinned or actively submitting
 * Spotlight query. Clean no-op returning `false` outside Tauri Desktop.
 */
export async function setSpotlightPinnedOrBusy(pinnedOrBusy: boolean): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  try {
    return Boolean(
      await internals.invoke<boolean>("set_spotlight_pinned_or_busy", {
        pinnedOrBusy: Boolean(pinnedOrBusy),
      }),
    );
  } catch {
    return false;
  }
}

/**
 * Brings the primary `"main"` cockpit window to foreground and navigates it to the validated
 * internal SPA `hashRoute` (hiding Spotlight HUD if open). On standard Web browsers, focuses
 * the current window and updates `window.location.hash`.
 */
export async function focusDesktopMainWithRoute(hashRoute: string): Promise<boolean> {
  const clean = hashRoute.trim();
  if (!isValidPopoutHashRoute(clean)) return false;
  const internals = getTauriInternals();
  if (internals?.invoke) {
    try {
      return Boolean(await internals.invoke<boolean>("focus_main_with_route", { hashRoute: clean }));
    } catch {
      return false;
    }
  }
  if (typeof window !== "undefined") {
    window.focus?.();
    window.location.hash = clean;
    return true;
  }
  return false;
}

/**
 * Fallback helper to focus `"main"` and jump to the last stored OS notification route.
 */
export async function openLastDesktopNotificationRoute(): Promise<string | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    const route = await internals.invoke<string | null>("open_last_notification_route");
    return typeof route === "string" && isValidPopoutHashRoute(route) ? route : null;
  } catch {
    return null;
  }
}

/**
 * Subscribes to `"nous:spotlight-opened"` events emitted when Spotlight HUD is summoned.
 */
export function subscribeSpotlightOpened(onOpened: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = () => onOpened();
  window.addEventListener(SPOTLIGHT_OPENED_EVENT, handler);
  return () => window.removeEventListener(SPOTLIGHT_OPENED_EVENT, handler);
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
 * Checks for Tauri desktop updates using either the explicit endpoint, the locally configured
 * `localStorage.getItem("nous.updaterEndpoint")` mirror URL, or the default configured endpoint,
 * with a bounded timeout (default 10s). Rethrows network/signature errors so callers can surface feedback.
 * Returns `null` on Web or when already up to date.
 */
export async function checkCustomUpdater(
  endpoint?: string | null,
  timeoutMs = 10_000,
): Promise<CustomUpdateInfo | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  const resolvedEndpoint = getConfiguredUpdaterEndpoint(endpoint);
  const args: Record<string, unknown> = {};
  if (resolvedEndpoint) {
    args.endpoint = resolvedEndpoint;
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    args.timeoutMs = Math.floor(timeoutMs);
  }
  return await internals.invoke<CustomUpdateInfo | null>("check_custom_updater", args);
}

/**
 * Checks for Tauri desktop updates via `check_for_update`, supporting an optional custom
 * `endpoint` override (falling back to `localStorage.getItem("nous.updaterEndpoint")`).
 */
export async function checkDesktopUpdate(
  endpoint?: string | null,
  timeoutMs = 10_000,
): Promise<CustomUpdateInfo | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  const resolvedEndpoint = getConfiguredUpdaterEndpoint(endpoint);
  const args: Record<string, unknown> = {};
  if (resolvedEndpoint) {
    args.endpoint = resolvedEndpoint;
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    args.timeoutMs = Math.floor(timeoutMs);
  }
  return await internals.invoke<CustomUpdateInfo | null>("check_for_update", args);
}

/**
 * Downloads and installs the update previously found by `checkCustomUpdater`.
 * Progress is emitted via `subscribeNativeUpdateProgress`.
 */
export async function installPendingUpdate(
  endpoint?: string | null,
  timeoutMs?: number,
): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  const resolvedEndpoint = getConfiguredUpdaterEndpoint(endpoint);
  const args: Record<string, unknown> = {};
  if (resolvedEndpoint) {
    args.endpoint = resolvedEndpoint;
  }
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    args.timeoutMs = Math.floor(timeoutMs);
  }
  return await internals.invoke<boolean>(
    "install_pending_update",
    Object.keys(args).length > 0 ? args : undefined,
  );
}

/**
 * Downloads and installs a desktop update via `install_update`, supporting an optional custom
 * `endpoint` override (falling back to `localStorage.getItem("nous.updaterEndpoint")`).
 */
export async function installDesktopUpdate(
  endpoint?: string | null,
  timeoutMs?: number,
): Promise<boolean> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return false;
  const resolvedEndpoint = getConfiguredUpdaterEndpoint(endpoint);
  const args: Record<string, unknown> = {};
  if (resolvedEndpoint) {
    args.endpoint = resolvedEndpoint;
  }
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    args.timeoutMs = Math.floor(timeoutMs);
  }
  return await internals.invoke<boolean>(
    "install_update",
    Object.keys(args).length > 0 ? args : undefined,
  );
}

export interface LocalBinaryUpdateStatus {
  updated: boolean;
  currentVersion: string;
  onDiskPath: string | null;
}

/**
 * Checks whether the on-disk desktop executable / `.app` bundle has been replaced since launch.
 * Returns `null` outside Tauri desktop or if the command is unavailable.
 */
export async function checkLocalBinaryUpdate(): Promise<LocalBinaryUpdateStatus | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    return await internals.invoke<LocalBinaryUpdateStatus>("check_local_binary_update");
  } catch {
    return null;
  }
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

export interface MacOsCuaActionResult {
  ok: boolean;
  supported: boolean;
  helperPath?: string | null;
  message: string;
}

export type MacOsCuaPermissionKind = "accessibility" | "screen_recording";

/**
 * Opens macOS System Settings -> Privacy & Security -> Accessibility or Screen Recording pane.
 * Graceful no-op returning `{ ok: false, supported: false }` on Web and non-macOS platforms.
 */
export async function openMacOsPrivacyPane(
  pane: MacOsCuaPermissionKind,
): Promise<MacOsCuaActionResult> {
  const internals = getTauriInternals();
  if (!internals?.invoke) {
    return {
      ok: false,
      supported: false,
      message: "仅 macOS 桌面客户端支持直接打开系统设置面板",
    };
  }
  try {
    return await internals.invoke<MacOsCuaActionResult>("open_macos_privacy_pane", { pane });
  } catch (err) {
    return {
      ok: false,
      supported: true,
      message: err instanceof Error ? err.message : String(err ?? "打开系统设置失败"),
    };
  }
}

/**
 * Triggers macOS native TCC registration / permission prompt via `NousCuaHelper.app`
 * so `NousCuaHelper` (`dev.nous.cua-helper`) immediately appears in System Settings Privacy lists.
 */
export async function triggerMacOsCuaPermissionPrompt(
  kind: MacOsCuaPermissionKind,
): Promise<MacOsCuaActionResult> {
  const internals = getTauriInternals();
  if (!internals?.invoke) {
    return {
      ok: false,
      supported: false,
      message: "仅 macOS 桌面客户端支持一键触发系统权限提示",
    };
  }
  try {
    return await internals.invoke<MacOsCuaActionResult>("trigger_macos_cua_permission_prompt", {
      kind,
    });
  } catch (err) {
    return {
      ok: false,
      supported: true,
      message: err instanceof Error ? err.message : String(err ?? "触发系统权限申请失败"),
    };
  }
}

/**
 * Reveals `~/.nous/tools/NousCuaHelper.app` (or bundled helper / parent directory) in macOS Finder.
 */
export async function revealCuaHelperInFinder(): Promise<MacOsCuaActionResult> {
  const internals = getTauriInternals();
  if (!internals?.invoke) {
    return {
      ok: false,
      supported: false,
      message: "仅 macOS 桌面客户端支持在 Finder 中显示 Helper",
    };
  }
  try {
    return await internals.invoke<MacOsCuaActionResult>("reveal_cua_helper_in_finder");
  } catch (err) {
    return {
      ok: false,
      supported: true,
      message: err instanceof Error ? err.message : String(err ?? "打开 Finder 失败"),
    };
  }
}

/**
 * Resets stale macOS TCC Accessibility & ScreenCapture cache entries for `NousCuaHelper`
 * (`dev.nous.cua-helper`) via `/usr/bin/tccutil reset` so re-granting after an upgrade
 * registers the new ad-hoc binary signature cleanly.
 * Graceful no-op returning `{ ok: false, supported: false }` on Web and non-macOS platforms.
 */
export async function resetMacOsCuaPermissions(): Promise<MacOsCuaActionResult> {
  const internals = getTauriInternals();
  if (!internals?.invoke) {
    return {
      ok: false,
      supported: false,
      message: "仅 macOS 桌面客户端支持重置旧版授权缓存",
    };
  }
  try {
    return await internals.invoke<MacOsCuaActionResult>("reset_macos_cua_permissions");
  } catch (err) {
    return {
      ok: false,
      supported: true,
      message: err instanceof Error ? err.message : String(err ?? "重置旧版授权缓存失败"),
    };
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
  "find",
  "quit-requested",
]);

function normalizeNativeMenuAction(raw: string): NativeMenuAction | null {
  const trimmed = raw.trim();
  if (trimmed === "find-in-page" || trimmed === "find_in_page" || trimmed === "app:find_in_page") {
    return "find";
  }
  return VALID_NATIVE_ACTIONS.has(trimmed as NativeMenuAction)
    ? (trimmed as NativeMenuAction)
    : null;
}

export const DESKTOP_NAVIGATE_ROUTE_EVENT = "nous:navigate-route";

/**
 * Extracts and validates an internal SPA `#/...` hash route from a `"nous:navigate-route"`
 * CustomEvent detail (accepting `{ hashRoute: string }` or plain string shorthand).
 * Returns `null` for malformed, non-hash, or XSS/scheme payloads.
 */
export function extractValidDesktopNavigateRoute(detail: unknown): string | null {
  const raw =
    typeof detail === "string"
      ? detail
      : detail &&
          typeof detail === "object" &&
          typeof (detail as { hashRoute?: unknown }).hashRoute === "string"
        ? (detail as { hashRoute: string }).hashRoute
        : null;
  if (!raw) return null;
  const trimmed = raw.trim();
  return isValidPopoutHashRoute(trimmed) ? trimmed : null;
}

/**
 * Subscribes to `"nous:navigate-route"` CustomEvents dispatched by Tauri Rust on
 * single-instance / cold-start / macOS `RunEvent::Opened` `nous://` deep links and
 * system tray `"待你处理 (N)"` clicks. Invalid or unsafe payloads are silently ignored.
 */
export function subscribeDesktopNavigateRoute(
  cb: (hashRoute: string) => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (evt: Event) => {
    const validRoute = extractValidDesktopNavigateRoute(
      (evt as CustomEvent<unknown>).detail,
    );
    if (validRoute) {
      cb(validRoute);
    }
  };
  window.addEventListener(DESKTOP_NAVIGATE_ROUTE_EVENT, handler);
  return () => window.removeEventListener(DESKTOP_NAVIGATE_ROUTE_EVENT, handler);
}

/**
 * Subscribes to native application menu bar actions (`nous:native-action`).
 */
export function subscribeNativeAction(
  onAction: (action: NativeMenuAction, meta?: { source?: string }) => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = (evt: Event) => {
    const detail = (evt as CustomEvent<{ action?: string; source?: string }>).detail;
    if (typeof detail?.action === "string") {
      const normalized = normalizeNativeMenuAction(detail.action);
      if (normalized) {
        onAction(normalized, { source: detail.source });
      }
    }
  };
  window.addEventListener("nous:native-action", handler);
  return () => window.removeEventListener("nous:native-action", handler);
}

// ---------------------------------------------------------------------------
// Desktop Web-Bundle Hot-Reload (`nous-app` protocol) & Cross-Origin Prefs Bridge
// ---------------------------------------------------------------------------

export type WebBundleSource = "builtin" | "hub";

export interface WebBundleStatus {
  source: WebBundleSource;
  builtinVersion: string;
  followHub: boolean;
  activeBundleId: string | null;
  activeShortId: string | null;
  activeHubUrl: string | null;
  activeHubVersion: string | null;
  activeBuiltAt: string | null;
  activeFileCount: number | null;
  activeTotalBytes: number | null;
  lastSyncedAt: string | null;
  lastRollbackReason: string | null;
  lastRollbackAt: string | null;
  pendingBootConfirm: boolean;
  cachedBundleCount: number;
}

export interface SyncWebBundleResult {
  status: "updated" | "up_to_date" | "unavailable";
  reloaded: boolean;
  message: string;
  bundleStatus: WebBundleStatus | null;
}

/**
 * Non-secret `localStorage` preference keys bridged across `tauri://localhost` <-> `nous-app://localhost`.
 * Hub API credentials are stored in OS Keychain / Credential Manager and are NEVER placed here.
 */
export const WEB_PREFS_BRIDGE_KEYS: readonly string[] = [
  "nous_hub_base_url",
  "nous_saved_hubs_v1",
  "nous_panel_sizes_v1",
  "nous_cockpit_theme",
  "nous.updaterEndpoint",
  "nous.hubUrl",
  "nous.savedHubs",
  "nous.panelSize",
  "nous.theme",
  "nous.sidebar.activeTab",
  "nous.sidebar.hidden",
  "nous.sidebar.workstreamsExpanded",
  "nous.sidebar.expandedWorkstreams",
  "nous.sidebar.expandedBots",
  "nous.sidebar.expandedProjects",
  "nous.inspector.open",
  "nous.inspector.tab",
  "nous.workstream.lastSubTab",
  "nous.ui.density",
  "nous.ui.zoomFactor",
  "nous.composer.drafts.v1",
  "nous.composer.sendShortcut",
  "nous.turn.bookmarks.v1",
  "nous.session.readState.v1",
  "nous.split.sessionId.v1",
  "nous.split.panelRatio.v1",
  "nous.ui.linkOpenPolicy",
  "nous.ui.nodeSshHostAliases",
  "nous.globalSearch.recentQueries",
  "nous.spotlight.lastBotId",
  "nous.observatory.pricingRates.v1",
  "nous.quotaPopover.selectedNodeId",
  "nous.voice.dictationLang",
  "nous:composer-busy-mode",
];

const WEB_PREFS_ALIAS_TO_PRIMARY: Readonly<Record<string, string>> = {
  "nous.hubUrl": "nous_hub_base_url",
  "nous.savedHubs": "nous_saved_hubs_v1",
  "nous.panelSize": "nous_panel_sizes_v1",
  "nous.theme": "nous_cockpit_theme",
};

/**
 * Snapshots allowlisted non-secret preference entries currently stored in `window.localStorage`.
 */
export function collectLocalWebPrefs(): Record<string, string> {
  if (typeof window === "undefined") return {};
  const entries: Record<string, string> = {};
  try {
    for (const key of WEB_PREFS_BRIDGE_KEYS) {
      const val = window.localStorage.getItem(key);
      if (typeof val === "string" && val.length > 0) {
        entries[key] = val;
      }
    }
  } catch {
    // Ignore storage restrictions
  }
  return entries;
}

/**
 * Stashes allowlisted `localStorage` preference entries in the Rust shell before switching
 * between `tauri://localhost` and `nous-app://localhost`.
 */
export async function saveWebPrefsBridge(
  entries?: Record<string, string>,
): Promise<number> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return 0;
  const payload = entries ?? collectLocalWebPrefs();
  if (Object.keys(payload).length === 0) return 0;
  try {
    return await internals.invoke<number>("save_web_prefs_bridge", { entries: payload });
  } catch {
    return 0;
  }
}

/**
 * Consumes stashed preference entries from the Rust shell (one-shot take).
 */
export async function takeWebPrefsBridge(): Promise<Record<string, string>> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return {};
  try {
    const entries = await internals.invoke<Record<string, string>>("take_web_prefs_bridge");
    return entries && typeof entries === "object" ? entries : {};
  } catch {
    return {};
  }
}

/**
 * Consumes any bridged preference entries on startup and restores them into `window.localStorage`
 * before React initializes state.
 */
export async function restoreWebPrefsFromBridge(): Promise<Record<string, string>> {
  const entries = await takeWebPrefsBridge();
  const keys = Object.keys(entries);
  if (keys.length === 0 || typeof window === "undefined") return entries;
  try {
    for (const [key, val] of Object.entries(entries)) {
      if (!WEB_PREFS_BRIDGE_KEYS.includes(key) || typeof val !== "string" || val.length === 0) {
        continue;
      }
      window.localStorage.setItem(key, val);
      const primaryKey = WEB_PREFS_ALIAS_TO_PRIMARY[key];
      if (primaryKey && !entries[primaryKey]) {
        window.localStorage.setItem(primaryKey, val);
      }
    }
  } catch {
    // Ignore storage restrictions
  }
  return entries;
}

/**
 * Queries current Desktop Web-Bundle status (builtin vs hot-reloaded Hub bundle, auto-follow toggle,
 * cached version count, and last auto-rollback reason). Returns `null` outside Tauri desktop.
 */
export async function getWebBundleStatus(): Promise<WebBundleStatus | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    return await internals.invoke<WebBundleStatus>("get_web_bundle_status");
  } catch {
    return null;
  }
}

/**
 * Confirms to the Rust shell that the React cockpit mounted cleanly, disarming the 10-second
 * auto-rollback boot watchdog. No-op returning `null` outside Tauri desktop.
 */
export async function confirmWebBundleBoot(): Promise<WebBundleStatus | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  try {
    return await internals.invoke<WebBundleStatus>("confirm_web_bundle_boot");
  } catch {
    return null;
  }
}

/**
 * Enables or disables automatic frontend hot-reload following the connected Hub.
 */
export async function setWebBundleFollowHub(enabled: boolean): Promise<WebBundleStatus | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  return await internals.invoke<WebBundleStatus>("set_web_bundle_follow_hub", {
    enabled: Boolean(enabled),
  });
}

/**
 * Downloads, SHA-256 verifies, and switches the Desktop WebView to the latest Web bundle served by
 * `hubUrl`. Automatically snapshots non-secret `localStorage` preferences into the cross-origin
 * bridge beforehand so user settings survive the `tauri://` -> `nous-app://` transition seamlessly.
 */
export async function syncHubWebBundle(
  hubUrl: string,
  token?: string | null,
  forceReload = false,
): Promise<SyncWebBundleResult> {
  const internals = getTauriInternals();
  if (!internals?.invoke) {
    return {
      status: "unavailable",
      reloaded: false,
      message: "仅桌面客户端支持从 Hub 热载前端界面",
      bundleStatus: null,
    };
  }
  const cleanUrl = hubUrl.trim().replace(/\/$/, "");
  if (!cleanUrl) {
    throw new Error("Hub 地址不能为空");
  }
  await saveWebPrefsBridge();
  const args: Record<string, unknown> = {
    hubUrl: cleanUrl,
    forceReload: Boolean(forceReload),
  };
  if (token && token.trim().length > 0) {
    args.token = token.trim();
  }
  return await internals.invoke<SyncWebBundleResult>("sync_hub_web_bundle", args);
}

/**
 * Reverts the Desktop WebView back to the embedded built-in frontend (`tauri://localhost`),
 * preserving allowlisted `localStorage` preferences across the origin switch.
 */
export async function resetWebBundleToBuiltin(): Promise<WebBundleStatus | null> {
  const internals = getTauriInternals();
  if (!internals?.invoke) return null;
  await saveWebPrefsBridge();
  return await internals.invoke<WebBundleStatus>("reset_web_bundle_to_builtin");
}
