pub mod web_bundle;

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    window::{Effect, EffectState, EffectsBuilder},
    AppHandle, DragDropEvent, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition,
    State, Theme, UserAttentionType, Webview, WebviewUrl, WebviewWindowBuilder, Window,
    WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartManagerExt};
use tauri_plugin_clipboard_manager::ClipboardExt;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;
use tauri_plugin_window_state::StateFlags;
use url::Url;
use web_bundle::{
    compute_sha256_hex, format_builtin_app_url, format_nous_app_url, is_nous_app_origin_url,
    now_iso8601, SyncWebBundleResult, WebBundleStatus, WebBundleStore, NOUS_APP_DEFAULT_CSP,
    NOUS_APP_SCHEME, WEB_BUNDLE_BOOT_TIMEOUT_MS,
};

const TRAY_ID: &str = "nous-tray";
const KEYRING_SERVICE: &str = "dev.nous.cockpit.hub";
pub const ENV_NOUS_TEST_INSTANCE: &str = "NOUS_TEST_INSTANCE";
pub const ENV_NOUS_TEST_DATA_DIR: &str = "NOUS_TEST_DATA_DIR";
pub const ENV_NOUS_START_HIDDEN: &str = "NOUS_START_HIDDEN";
pub const ENV_NOUS_QUIT_ON_CLOSE: &str = "NOUS_QUIT_ON_CLOSE";
pub const TRAY_ICON_SIZE: u32 = 32;
pub const DEFAULT_WINDOW_WIDTH: f64 = 1360.0;
pub const DEFAULT_WINDOW_HEIGHT: f64 = 860.0;
pub const MIN_WINDOW_WIDTH: f64 = 920.0;
pub const MIN_WINDOW_HEIGHT: f64 = 620.0;
pub const POPOUT_WINDOW_LABEL_PREFIX: &str = "nous-popout-";
pub const POPOUT_DEFAULT_WIDTH: f64 = 1180.0;
pub const POPOUT_DEFAULT_HEIGHT: f64 = 780.0;
pub const POPOUT_MIN_WIDTH: f64 = 760.0;
pub const POPOUT_MIN_HEIGHT: f64 = 520.0;
pub const MAX_POPOUT_HASH_ROUTE_LEN: usize = 2048;
pub const SPOTLIGHT_WINDOW_LABEL: &str = "nous-spotlight";
pub const SPOTLIGHT_WINDOW_WIDTH: f64 = 640.0;
pub const SPOTLIGHT_WINDOW_HEIGHT: f64 = 420.0;
pub const SPOTLIGHT_OPENED_EVENT: &str = "nous:spotlight-opened";
pub const GLOBAL_SHORTCUT_CONFIG_FILE: &str = "global_shortcut.json";
pub const DEFAULT_GLOBAL_SHORTCUT_SPEC: &str = "CmdOrCtrl+Shift+Space";
pub const MAX_GLOBAL_SHORTCUT_SPEC_LEN: usize = 64;
const WORK_AREA_MARGIN: f64 = 32.0;
const MAX_REASONABLE_CHROME_W: f64 = 120.0;
const MAX_REASONABLE_CHROME_H: f64 = 160.0;
const WINDOWS_DWM_BORDER_TOLERANCE_LOGICAL: f64 = 10.0;
pub const MAX_DROPPED_FILE_BYTES: u64 = 20 * 1024 * 1024; // 20 MiB
pub const MAX_REMOTE_PREVIEW_FILE_BYTES: usize = 25 * 1024 * 1024; // 25 MiB
const MAX_TRACKED_DROPPED_PATHS: usize = 256;
pub const INLINE_VISUAL_MAX_ENTRIES: usize = 128;
pub const INLINE_VISUAL_MAX_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
pub const PLUGIN_SURFACE_MAX_ENTRIES: usize = 64;
pub const PLUGIN_SURFACE_MAX_BYTES: usize = 4 * 1024 * 1024; // 4 MiB
pub const WEB_PREVIEW_ALLOWLIST_MAX_ORIGINS: usize = 64;
pub const WEB_PREVIEW_WEBVIEW_LABEL: &str = "web-preview";
pub const WEB_PREVIEW_NAV_EVENT: &str = "nous://web-preview-nav";
pub const WEB_PREVIEW_MAX_COORD: f64 = 16_384.0;
pub const NEW_WINDOW_OPEN_RATE_LIMIT_MAX_EVENTS: usize = 5;
pub const NEW_WINDOW_OPEN_RATE_LIMIT_WINDOW_MS: u64 = 10_000;
pub const INLINE_VISUAL_CSP: &str =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;";
pub const PLUGIN_SURFACE_CSP: &str =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;";
pub const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
pub const DWMWA_CAPTION_COLOR: u32 = 35;
pub const QUIT_ACK_TIMEOUT_MS: u64 = 1_500;
pub const FULLSCREEN_EXIT_POLL_INTERVAL_MS: u64 = 40;
pub const FULLSCREEN_EXIT_TIMEOUT_MS: u64 = 1_500;
pub const FULLSCREEN_SPACE_SETTLE_DELAY_MS: u64 = 120;
/// Calibrated macOS traffic-light logical position for our 48px `.nous-topbar`:
/// `x: 16.0` gives balanced left margin (buttons span ~16..70px, clearing 80px sidebar inset);
/// `y: 24.0` centers the three dots dead-center vertically inside the 48px topbar midpoint.
pub const MACOS_TRAFFIC_LIGHT_X: f64 = 16.0;
pub const MACOS_TRAFFIC_LIGHT_Y: f64 = 24.0;
pub const FULLSCREEN_CHANGED_EVENT: &str = "nous://fullscreen-changed";
pub const NAVIGATE_ROUTE_EVENT: &str = "nous:navigate-route";
pub const UPDATE_PROGRESS_EVAL_MIN_INTERVAL_MS: u64 = 100;
pub const FULLSCREEN_RESIZE_PROBE_INTERVAL_MS: u64 = 80;
pub const FULLSCREEN_PLAUSIBLE_JUMP_PX: u32 = 160;
pub const UPDATER_CHECK_TIMEOUT_DEFAULT_MS: u64 = 10_000;
pub const UPDATER_DOWNLOAD_TIMEOUT_DEFAULT_MS: u64 = 300_000;
pub const UPDATER_DOWNLOAD_TIMEOUT_MIN_MS: u64 = 30_000;
pub const UPDATER_DOWNLOAD_TIMEOUT_MAX_MS: u64 = 600_000;
pub const WEBVIEW_ZOOM_MIN: f64 = 0.75;
pub const WEBVIEW_ZOOM_MAX: f64 = 1.75;
pub const WEBVIEW_ZOOM_DEFAULT: f64 = 1.0;
pub const WEBVIEW_ZOOM_STEP: f64 = 0.1;
pub const ZOOM_CHANGED_EVENT: &str = "nous:zoom-changed";
pub const ALWAYS_ON_TOP_CHANGED_EVENT: &str = "nous:window-always-on-top-changed";

/// Resolves the HTTP download timeout applied to `Update.timeout` before calling
/// `download_and_install()`, preventing the short 10s manifest check timeout from aborting
/// real 20–60 MiB release downloads. Defaults to 300s and clamps to `30s..=600s`.
pub fn resolve_download_timeout(download_timeout_ms: Option<u64>) -> Duration {
    Duration::from_millis(
        download_timeout_ms
            .unwrap_or(UPDATER_DOWNLOAD_TIMEOUT_DEFAULT_MS)
            .clamp(
                UPDATER_DOWNLOAD_TIMEOUT_MIN_MS,
                UPDATER_DOWNLOAD_TIMEOUT_MAX_MS,
            ),
    )
}

/// Validates and clamps a webview zoom factor to `0.75..=1.75` (rounded to 2 decimal places).
pub fn clamp_webview_zoom_factor(factor: f64) -> Result<f64, String> {
    if !factor.is_finite() {
        return Err("Zoom factor must be a finite number".to_string());
    }
    let clamped = factor.clamp(WEBVIEW_ZOOM_MIN, WEBVIEW_ZOOM_MAX);
    Ok((clamped * 100.0).round() / 100.0)
}

/// Steps a webview zoom factor by `delta` and clamps cleanly to `0.75..=1.75`.
pub fn step_webview_zoom_factor(current: f64, delta: f64) -> f64 {
    let base = if current.is_finite() {
        current
    } else {
        WEBVIEW_ZOOM_DEFAULT
    };
    clamp_webview_zoom_factor(base + delta).unwrap_or(WEBVIEW_ZOOM_DEFAULT)
}

/// Selects which trusted cockpit window should receive an application menu accelerator action.
/// Prefers the currently focused trusted cockpit window (`"main"` or `"nous-popout-*"`),
/// avoiding focus stealing from pop-out windows back to `"main"`, and falls back to `"main"`
/// (or the first trusted window) when none is focused. Ignores untrusted labels like `"web-preview-*"`.
pub fn select_target_cockpit_label<'a, I>(windows: I) -> Option<String>
where
    I: IntoIterator<Item = (&'a str, bool)>,
{
    let mut has_main = false;
    let mut first_trusted: Option<&'a str> = None;
    for (label, is_focused) in windows {
        if !is_trusted_cockpit_webview_label(label) {
            continue;
        }
        if is_focused {
            return Some(label.to_string());
        }
        if label == "main" {
            has_main = true;
        }
        if first_trusted.is_none() {
            first_trusted = Some(label);
        }
    }
    if has_main {
        Some("main".to_string())
    } else {
        first_trusted.map(ToOwned::to_owned)
    }
}

/// Predicate for `tauri_plugin_window_state::Builder::with_filter` so only the persistent
/// `"main"` window is saved in `.window-state.json`, preventing unbounded growth from ephemeral
/// `nous-popout-<uuid>` windows.
pub fn should_persist_window_state_for_label(label: &str) -> bool {
    label == "main"
}

/// Stores a validated `#/...` hash route in the pending deep-link slot so cold-start
/// macOS `RunEvent::Opened` deep links are never lost before the frontend mounts.
pub fn store_pending_deep_link(
    slot: &Mutex<Option<String>>,
    raw_route: &str,
) -> Result<String, String> {
    let clean = validate_popout_hash_route(raw_route)?;
    let mut guard = slot
        .lock()
        .map_err(|_| "Pending deep-link state lock poisoned".to_string())?;
    *guard = Some(clean.clone());
    Ok(clean)
}

/// Consumes any queued cold-start deep-link hash route for a trusted caller.
/// Rejects untrusted webviews (`web-preview-*`); returns `Ok(None)` without consuming for
/// secondary pop-out windows so `"main"` always receives the pending deep link.
pub fn take_pending_deep_link_for_caller(
    slot: &Mutex<Option<String>>,
    caller_label: &str,
) -> Result<Option<String>, String> {
    ensure_trusted_cockpit_caller(caller_label, "take_pending_deep_link")?;
    if !is_primary_window_label(caller_label) {
        return Ok(None);
    }
    let mut guard = slot
        .lock()
        .map_err(|_| "Pending deep-link state lock poisoned".to_string())?;
    Ok(guard.take())
}

/// Strips username, password, path, query string, and fragment from a URL, returning only
/// `scheme://host[:port]` for secret-free diagnostics.
pub fn sanitize_url_host_only(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    match parsed.port() {
        Some(port) => Some(format!("{}://{}:{}", parsed.scheme(), host, port)),
        None => Some(format!("{}://{}", parsed.scheme(), host)),
    }
}

/// Normalizes a Tauri notification plugin `PermissionState` into a stable lowercase string.
pub fn normalize_notification_permission_state(
    state: tauri_plugin_notification::PermissionState,
) -> &'static str {
    match state {
        tauri_plugin_notification::PermissionState::Granted => "granted",
        tauri_plugin_notification::PermissionState::Denied => "denied",
        tauri_plugin_notification::PermissionState::Prompt
        | tauri_plugin_notification::PermissionState::PromptWithRationale => "prompt",
    }
}

/// Validates an optional SPA `#/...` hash route passed to `send_native_notification`.
pub fn validate_optional_notification_hash_route(
    hash_route: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(raw) = hash_route.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    validate_popout_hash_route(raw).map(Some)
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticMonitorInfo {
    pub name: Option<String>,
    pub scale_factor: f64,
    pub work_area_x: i32,
    pub work_area_y: i32,
    pub work_area_width: u32,
    pub work_area_height: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDiagnosticsSnapshot {
    pub os: String,
    pub arch: String,
    pub app_version: String,
    pub active_profile: String,
    pub web_bundle: WebBundleStatus,
    pub updater_host: Option<String>,
    pub monitors: Vec<DiagnosticMonitorInfo>,
    pub local_profile_names: Vec<String>,
    pub cua_helper_present: bool,
}

/// Constructs a strictly secret-free diagnostic snapshot (never includes tokens, passwords,
/// query strings, or credential paths).
#[allow(clippy::too_many_arguments)]
pub fn build_desktop_diagnostics_snapshot(
    os: &str,
    arch: &str,
    app_version: &str,
    active_profile: &str,
    web_bundle: WebBundleStatus,
    raw_updater_endpoint: Option<&str>,
    monitors: Vec<DiagnosticMonitorInfo>,
    profiles: &[LocalProfileSummary],
    cua_helper_present: bool,
) -> DesktopDiagnosticsSnapshot {
    let updater_host = raw_updater_endpoint.and_then(sanitize_url_host_only);
    let local_profile_names = profiles.iter().map(|p| p.profile.clone()).collect();
    DesktopDiagnosticsSnapshot {
        os: os.to_string(),
        arch: arch.to_string(),
        app_version: app_version.to_string(),
        active_profile: active_profile.to_string(),
        web_bundle,
        updater_host,
        monitors,
        local_profile_names,
        cua_helper_present,
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalProfileSummary {
    pub profile: String,
    pub hub_url: String,
    pub has_token: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalProfileCredentials {
    pub profile: String,
    pub hub_url: String,
    pub api_token: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRuntimeInfo {
    pub platform: String,
    pub hostname: Option<String>,
    pub profile: String,
    pub tauri_version: String,
    pub hub_url: String,
    pub updater_endpoint: Option<String>,
    pub available_profiles: Vec<LocalProfileSummary>,
    pub overlay_titlebar: bool,
    pub custom_titlebar: bool,
    pub mac_vibrancy: bool,
    pub is_fullscreen: bool,
    pub is_secondary_window: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DesktopChromeFlags {
    pub overlay_titlebar: bool,
    pub custom_titlebar: bool,
    pub mac_vibrancy_supported: bool,
}

/// Returns compile-target-independent desktop native chrome capability flags for a given OS string
/// (`"macos"`, `"windows"`, `"linux"`, etc.) so cross-platform behavior can be verified in unit tests.
pub const fn desktop_chrome_flags_for_os(os: &str) -> DesktopChromeFlags {
    match os.as_bytes() {
        b"macos" => DesktopChromeFlags {
            overlay_titlebar: true,
            custom_titlebar: false,
            mac_vibrancy_supported: true,
        },
        b"windows" => DesktopChromeFlags {
            overlay_titlebar: false,
            custom_titlebar: true,
            mac_vibrancy_supported: false,
        },
        _ => DesktopChromeFlags {
            overlay_titlebar: false,
            custom_titlebar: false,
            mac_vibrancy_supported: false,
        },
    }
}

/// Builds the Tauri v2 built-in macOS native sidebar vibrancy configuration (`Effect::Sidebar`).
pub fn build_macos_sidebar_effects() -> tauri::utils::config::WindowEffectsConfig {
    EffectsBuilder::new()
        .effect(Effect::Sidebar)
        .state(EffectState::FollowsWindowActiveState)
        .build()
}

/// Builds the Tauri v2 built-in macOS native HUD vibrancy configuration (`Effect::HudWindow`)
/// for the transient `"nous-spotlight"` floating launcher window.
pub fn build_macos_spotlight_hud_effects() -> tauri::utils::config::WindowEffectsConfig {
    EffectsBuilder::new()
        .effect(Effect::HudWindow)
        .state(EffectState::Active)
        .build()
}

/// Returns true only for trusted Nous cockpit webviews (`"main"`, `"nous-spotlight"`, and
/// `"nous-popout-*"`), explicitly excluding untrusted embedded webviews such as `"web-preview"`
/// and `"web-preview-*"`.
pub fn is_trusted_cockpit_webview_label(label: &str) -> bool {
    if label == "main" || label == SPOTLIGHT_WINDOW_LABEL {
        return true;
    }
    label.strip_prefix(POPOUT_WINDOW_LABEL_PREFIX).is_some_and(|suffix| {
        !suffix.is_empty()
            && suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    })
}

/// Returns true only for the primary `"main"` cockpit window that owns global desktop leadership
/// (system tray status/tooltip, dock/taskbar badge count, and OS notifications).
pub fn is_primary_window_label(label: &str) -> bool {
    label == "main"
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GlobalShortcutConfig {
    pub shortcut: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GlobalShortcutStatus {
    pub shortcut: Option<String>,
    pub active: bool,
    pub error: Option<String>,
}

/// Strictly validates and canonicalizes a global hotkey accelerator string (e.g.
/// `"CmdOrCtrl+Shift+Space"`, `"Alt+Space"`). Requires at least one modifier plus one main key,
/// rejects duplicate modifiers, whitespace, control characters, or unsupported keys.
pub fn validate_global_shortcut_spec(raw: &str) -> Result<String, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("Global shortcut cannot contain control characters".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Global shortcut cannot be empty".to_string());
    }
    if trimmed.len() > MAX_GLOBAL_SHORTCUT_SPEC_LEN {
        return Err(format!(
            "Global shortcut exceeds maximum length of {} bytes",
            MAX_GLOBAL_SHORTCUT_SPEC_LEN
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || !c.is_ascii())
    {
        return Err("Global shortcut must use ASCII accelerator syntax without whitespace".to_string());
    }

    let parts: Vec<&str> = trimmed.split('+').collect();
    if parts.len() < 2 || parts.len() > 5 {
        return Err("Global shortcut must include at least one modifier and one key (e.g. CmdOrCtrl+Shift+Space)".to_string());
    }
    if parts.iter().any(|p| p.is_empty()) {
        return Err("Global shortcut contains empty modifier or key segment".to_string());
    }

    let mut modifiers: Vec<&'static str> = Vec::new();
    for &part in &parts[..parts.len() - 1] {
        let canonical = match part.to_ascii_lowercase().as_str() {
            "cmdorctrl" | "commandorcontrol" => "CmdOrCtrl",
            "cmd" | "command" => "Cmd",
            "ctrl" | "control" => "Ctrl",
            "alt" | "option" => "Alt",
            "shift" => "Shift",
            "super" | "meta" => "Super",
            other => {
                return Err(format!(
                    "Unsupported global shortcut modifier '{}'",
                    other
                ));
            }
        };
        if modifiers.contains(&canonical) {
            return Err(format!("Duplicate modifier '{}' in global shortcut", canonical));
        }
        modifiers.push(canonical);
    }

    let raw_key = parts[parts.len() - 1];
    let key_lower = raw_key.to_ascii_lowercase();
    let canonical_key: String = if raw_key.len() == 1 && raw_key.as_bytes()[0].is_ascii_alphabetic() {
        raw_key.to_ascii_uppercase()
    } else if raw_key.len() == 1 && raw_key.as_bytes()[0].is_ascii_digit() {
        raw_key.to_string()
    } else if let Some(rest) = key_lower.strip_prefix("key") {
        if rest.len() == 1 && rest.as_bytes()[0].is_ascii_alphabetic() {
            rest.to_ascii_uppercase()
        } else {
            return Err(format!("Unsupported global shortcut key '{}'", raw_key));
        }
    } else if let Some(rest) = key_lower.strip_prefix("digit") {
        if rest.len() == 1 && rest.as_bytes()[0].is_ascii_digit() {
            rest.to_string()
        } else {
            return Err(format!("Unsupported global shortcut key '{}'", raw_key));
        }
    } else if let Some(rest) = key_lower.strip_prefix('f') {
        if let Ok(num) = rest.parse::<u8>() {
            if (1..=24).contains(&num) {
                format!("F{}", num)
            } else {
                return Err(format!("Unsupported function key '{}'", raw_key));
            }
        } else {
            return Err(format!("Unsupported global shortcut key '{}'", raw_key));
        }
    } else {
        match key_lower.as_str() {
            "space" => "Space".to_string(),
            "enter" | "return" => "Enter".to_string(),
            "tab" => "Tab".to_string(),
            "backspace" => "Backspace".to_string(),
            "escape" | "esc" => "Escape".to_string(),
            "up" | "arrowup" => "ArrowUp".to_string(),
            "down" | "arrowdown" => "ArrowDown".to_string(),
            "left" | "arrowleft" => "ArrowLeft".to_string(),
            "right" | "arrowright" => "ArrowRight".to_string(),
            "home" => "Home".to_string(),
            "end" => "End".to_string(),
            "pageup" => "PageUp".to_string(),
            "pagedown" => "PageDown".to_string(),
            "minus" => "Minus".to_string(),
            "equal" => "Equal".to_string(),
            "bracketleft" => "BracketLeft".to_string(),
            "bracketright" => "BracketRight".to_string(),
            "backslash" => "Backslash".to_string(),
            "semicolon" => "Semicolon".to_string(),
            "quote" => "Quote".to_string(),
            "backquote" => "Backquote".to_string(),
            "comma" => "Comma".to_string(),
            "period" => "Period".to_string(),
            "slash" => "Slash".to_string(),
            _ => {
                return Err(format!("Unsupported global shortcut key '{}'", raw_key));
            }
        }
    };

    let canonical = format!("{}+{}", modifiers.join("+"), canonical_key);
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        Shortcut::from_str(&canonical)
            .map_err(|e| format!("Invalid OS shortcut '{}': {}", canonical, e))?;
    }
    Ok(canonical)
}

/// Returns true only when registering an OS-level global shortcut is permitted.
/// Always returns `false` when `NOUS_TEST_INSTANCE=1` so automated tests never collide with
/// a running production desktop app.
pub fn should_register_global_shortcut(test_instance: bool, shortcut: Option<&str>) -> bool {
    if test_instance {
        return false;
    }
    shortcut.is_some_and(|s| !s.trim().is_empty())
}

/// Resolves the storage path for persisted global shortcut settings, preferring `NOUS_TEST_DATA_DIR`
/// in isolated test-instance mode.
pub fn resolve_global_shortcut_config_path(
    app_data_dir: Option<&Path>,
    test_data_dir: Option<&Path>,
) -> Option<PathBuf> {
    test_data_dir
        .or(app_data_dir)
        .map(|base| base.join(GLOBAL_SHORTCUT_CONFIG_FILE))
}

pub fn load_global_shortcut_config_from(path: &Path) -> Option<GlobalShortcutConfig> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: GlobalShortcutConfig = serde_json::from_str(&raw).ok()?;
    let shortcut = match parsed.shortcut {
        Some(spec) => validate_global_shortcut_spec(&spec).ok(),
        None => None,
    };
    Some(GlobalShortcutConfig { shortcut })
}

pub fn save_global_shortcut_config_to(
    path: &Path,
    config: &GlobalShortcutConfig,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create global shortcut config directory: {}", e))?;
    }
    let body = serde_json::to_string_pretty(config)
        .map_err(|e| format!("Failed to serialize global shortcut config: {}", e))?;
    fs::write(path, body)
        .map_err(|e| format!("Failed to persist global shortcut config: {}", e))
}

/// Centers the Spotlight HUD horizontally in the active monitor's work area and places it
/// in the upper third (~22% from top), clamped safely inside the work area.
pub fn compute_spotlight_upper_third_position(
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
    win_w: u32,
    win_h: u32,
) -> (i32, i32) {
    let x_offset = ((work_w as i32) - (win_w as i32)) / 2;
    let x = work_x + x_offset.max(0);
    let desired_y_offset = ((work_h as f64) * 0.22).round() as i32;
    let max_y_offset = ((work_h as i32) - (win_h as i32)).max(0);
    let y = work_y + desired_y_offset.clamp(0, max_y_offset);
    (x, y)
}

pub fn build_spotlight_opened_dispatch_js() -> String {
    format!(
        "window.dispatchEvent(new CustomEvent('{}'));",
        SPOTLIGHT_OPENED_EVENT
    )
}

/// Returns true when a focus-loss (`WindowEvent::Focused(false)`) event should auto-hide the
/// `"nous-spotlight"` HUD window (suppressed if pinned or busy).
pub fn should_hide_spotlight_on_blur(label: &str, pinned_or_busy: bool) -> bool {
    label == SPOTLIGHT_WINDOW_LABEL && !pinned_or_busy
}

/// Atomically updates the Spotlight HUD pinned/busy blur-guard flag and returns the stored value.
pub fn set_spotlight_pinned_or_busy_state(flag: &AtomicBool, pinned_or_busy: bool) -> bool {
    flag.store(pinned_or_busy, Ordering::SeqCst);
    flag.load(Ordering::SeqCst)
}

/// Extracts a canonical deduplication key from a validated SPA pop-out hash route so opening
/// the same session or workstream focuses the existing pop-out window instead of spawning duplicates.
/// - `#/session/<id>[?...]` -> `Some("session:<id>")`
/// - `#/workstream/<id>[?...]` or `#/workstreams/<id>[?...]` -> `Some("workstream:<id>")`
/// - All other routes -> `None`
pub fn extract_popout_dedup_key(validated_hash_route: &str) -> Option<String> {
    let stripped = validated_hash_route.trim().strip_prefix("#/")?;
    let path_only = stripped.split('?').next().unwrap_or(stripped);
    let mut parts = path_only.split('/').filter(|s| !s.is_empty());
    let kind = parts.next()?;
    let id = parts.next()?;
    if parts.next().is_some() || !is_safe_deep_link_id(id) {
        return None;
    }
    match kind {
        "session" => Some(format!("session:{}", id)),
        "workstream" | "workstreams" => Some(format!("workstream:{}", id)),
        _ => None,
    }
}

/// Thread-safe registry tracking active pop-out window labels by deduplication key so
/// repeated pop-out requests for the same session/workstream focus the existing window.
#[derive(Default)]
pub struct PopoutWindowRegistry {
    by_key: Mutex<HashMap<String, String>>,
}

impl PopoutWindowRegistry {
    pub fn new() -> Self {
        Self {
            by_key: Mutex::new(HashMap::new()),
        }
    }

    /// Looks up a live pop-out window label for `key`, pruning stale entries automatically.
    pub fn find_live_label<F>(&self, key: &str, is_alive: F) -> Option<String>
    where
        F: Fn(&str) -> bool,
    {
        let mut guard = self.by_key.lock().ok()?;
        if let Some(existing) = guard.get(key).cloned() {
            if is_alive(&existing) {
                return Some(existing);
            }
            guard.remove(key);
        }
        None
    }

    pub fn register(&self, key: String, label: String) {
        if let Ok(mut guard) = self.by_key.lock() {
            guard.insert(key, label);
        }
    }

    pub fn remove_by_label(&self, label: &str) {
        if let Ok(mut guard) = self.by_key.lock() {
            guard.retain(|_, v| v != label);
        }
    }
}

/// Enforces that a privileged cockpit IPC command is invoked only by `"main"` or a trusted
/// `"nous-popout-*"` window (strictly denying `"web-preview*"` child webviews and unknown labels).
pub fn ensure_trusted_cockpit_caller(label: &str, command_name: &str) -> Result<(), String> {
    if is_trusted_cockpit_webview_label(label) {
        Ok(())
    } else {
        Err(format!(
            "{} may only be invoked from a trusted Nous cockpit webview",
            command_name
        ))
    }
}

/// Returns the isolated child Web Preview webview label namespaced to its host cockpit window.
pub fn web_preview_child_label_for_host(host_label: &str) -> String {
    format!("{}-{}", WEB_PREVIEW_WEBVIEW_LABEL, host_label)
}

fn is_safe_deep_link_id(raw: &str) -> bool {
    let len = raw.len();
    if len == 0 || len > 128 || raw.starts_with('.') || raw.contains("..") {
        return false;
    }
    raw.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn is_safe_deep_link_kind(raw: &str) -> bool {
    let len = raw.len();
    if len == 0 || len > 64 {
        return false;
    }
    raw.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Strictly parses a `nous://` deep-link URL into a validated internal SPA hash route.
/// Supported forms:
/// - `nous://session/<id>` -> `#/session/<id>`
/// - `nous://workstream/<id>` (or `nous://workstreams/<id>`) -> `#/workstreams/<id>`
/// - `nous://inbox` -> `#/inbox`
/// - `nous://open?session=<id>[&kind=<kind>]` -> `#/session/<id>[?kind=<kind>]`
/// - `nous://open?workstream=<id>[&kind=<kind>]` -> `#/workstreams/<id>[?kind=<kind>]`
/// - `nous://open?kind=inbox` -> `#/inbox`
///
/// Rejects non-`nous` schemes, embedded credentials/ports, traversal segments, XSS/script payloads,
/// and validates the resulting route through `validate_popout_hash_route`.
pub fn parse_nous_deep_link_to_hash_route(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_POPOUT_HASH_ROUTE_LEN
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return None;
    }

    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "nous" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return None;
    }

    // Reject raw traversal tokens even before URL normalization hides them.
    let raw_lower = trimmed.to_ascii_lowercase();
    if raw_lower.contains("/../")
        || raw_lower.ends_with("/..")
        || raw_lower.contains("%2e%2e")
        || raw_lower.contains("%2f")
        || raw_lower.contains("%5c")
    {
        return None;
    }

    let host = parsed.host_str()?.to_ascii_lowercase();
    let segments: Vec<&str> = parsed
        .path_segments()
        .map(|it| it.filter(|seg| !seg.is_empty()).collect())
        .unwrap_or_default();

    let candidate = match host.as_str() {
        "session" => {
            if segments.len() != 1 || parsed.query().is_some() {
                return None;
            }
            let id = segments[0];
            if !is_safe_deep_link_id(id) {
                return None;
            }
            format!("#/session/{}", id)
        }
        "workstream" | "workstreams" => {
            if segments.len() != 1 || parsed.query().is_some() {
                return None;
            }
            let id = segments[0];
            if !is_safe_deep_link_id(id) {
                return None;
            }
            format!("#/workstreams/{}", id)
        }
        "inbox" => {
            if !segments.is_empty() || parsed.query().is_some() {
                return None;
            }
            "#/inbox".to_string()
        }
        "open" => {
            if !segments.is_empty() {
                return None;
            }
            let mut session_id: Option<String> = None;
            let mut workstream_id: Option<String> = None;
            let mut kind: Option<String> = None;

            for (k, v) in parsed.query_pairs() {
                match k.as_ref() {
                    "session" => {
                        if session_id.is_some() || !is_safe_deep_link_id(v.as_ref()) {
                            return None;
                        }
                        session_id = Some(v.into_owned());
                    }
                    "workstream" => {
                        if workstream_id.is_some() || !is_safe_deep_link_id(v.as_ref()) {
                            return None;
                        }
                        workstream_id = Some(v.into_owned());
                    }
                    "kind" => {
                        if kind.is_some() || !is_safe_deep_link_kind(v.as_ref()) {
                            return None;
                        }
                        kind = Some(v.into_owned());
                    }
                    _ => return None,
                }
            }

            if let Some(sid) = session_id {
                if let Some(k) = kind {
                    format!("#/session/{}?kind={}", sid, k)
                } else {
                    format!("#/session/{}", sid)
                }
            } else if let Some(wid) = workstream_id {
                if let Some(k) = kind {
                    format!("#/workstreams/{}?kind={}", wid, k)
                } else {
                    format!("#/workstreams/{}", wid)
                }
            } else if matches!(kind.as_deref(), Some("inbox" | "needs-you")) {
                "#/inbox".to_string()
            } else {
                return None;
            }
        }
        _ => return None,
    };

    validate_popout_hash_route(&candidate).ok()
}

/// Scans process/single-instance arguments for the first valid `nous://` deep link and returns its
/// validated SPA hash route.
pub fn extract_nous_deep_link_from_args<S: AsRef<str>>(args: &[S]) -> Option<String> {
    for arg in args {
        let trimmed = arg.as_ref().trim();
        if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("nous://") {
            if let Some(route) = parse_nous_deep_link_to_hash_route(trimmed) {
                return Some(route);
            }
        }
    }
    None
}

/// Builds the browser-side CustomEvent dispatch snippet for `"nous:navigate-route"` after
/// re-validating `hash_route` against `validate_popout_hash_route`.
pub fn build_navigate_route_dispatch_js(hash_route: &str) -> Result<String, String> {
    let clean = validate_popout_hash_route(hash_route)?;
    let payload = serde_json::json!({ "hashRoute": clean });
    let serialized = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into());
    Ok(format!(
        "window.dispatchEvent(new CustomEvent('{}', {{ detail: {} }}));",
        NAVIGATE_ROUTE_EVENT, serialized
    ))
}

/// Computes the target URL for reloading/switching a cockpit webview across bundle origins,
/// preserving any valid SPA `#/...` hash route fragment (e.g. pop-out window session routes).
pub fn resolve_reloaded_window_url(current_url: Option<&Url>, target_base: &Url) -> Url {
    let mut next = target_base.clone();
    if let Some(cur) = current_url {
        if let Some(frag) = cur.fragment() {
            let candidate = format!("#{}", frag);
            if validate_popout_hash_route(&candidate).is_ok() {
                next.set_fragment(Some(frag));
            }
        }
    }
    next
}

/// Strictly validates a client-supplied hash route for secondary pop-out windows.
/// Only internal SPA routes starting with `"#/"` without control characters, whitespace,
/// backslashes, scheme prefixes, or HTML/script metacharacters are accepted.
pub fn validate_popout_hash_route(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("Invalid pop-out route: hash route cannot be empty".to_string());
    }
    if raw.len() > MAX_POPOUT_HASH_ROUTE_LEN {
        return Err(format!(
            "Invalid pop-out route: exceeds maximum length of {} bytes",
            MAX_POPOUT_HASH_ROUTE_LEN
        ));
    }
    if raw
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '\\' | '<' | '>' | '"' | '\'' | '`'))
    {
        return Err(
            "Invalid pop-out route: contains disallowed control, whitespace, or unsafe characters"
                .to_string(),
        );
    }
    if !raw.starts_with("#/") {
        return Err("Invalid pop-out route: must start with '#/'".to_string());
    }
    let route_body = &raw[1..];
    if route_body.starts_with("//") {
        return Err("Invalid pop-out route: scheme-relative paths ('#//') are forbidden".to_string());
    }
    let lower = raw.to_ascii_lowercase();
    for forbidden in ["javascript:", "vbscript:", "data:", "file:", "blob:", "://"] {
        if lower.contains(forbidden) {
            return Err(format!(
                "Invalid pop-out route: forbidden scheme pattern '{}'",
                forbidden
            ));
        }
    }
    Ok(raw.to_string())
}

/// Resolves the exact same base URL as the main window (active hot-reloaded `nous-app` bundle
/// when enabled, otherwise built-in `WebviewUrl::App("index.html")`) with `validated_hash_route`.
pub fn resolve_popout_webview_url(
    use_hot_reloaded_bundle: bool,
    validated_hash_route: &str,
) -> Result<WebviewUrl, String> {
    let clean = validate_popout_hash_route(validated_hash_route)?;
    if use_hot_reloaded_bundle {
        let full = format!("{}{}", format_nous_app_url(), clean);
        let parsed = Url::parse(&full)
            .map_err(|e| format!("Failed to build hot-reloaded pop-out URL: {}", e))?;
        Ok(WebviewUrl::External(parsed))
    } else {
        Ok(WebviewUrl::App(PathBuf::from(format!(
            "index.html{}",
            clean
        ))))
    }
}

pub fn make_popout_window_label() -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    format!("{}{}", POPOUT_WINDOW_LABEL_PREFIX, &raw[..8])
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileOpenResult {
    pub ok: bool,
    pub opened: bool,
    pub path: String,
    pub app: String,
    pub command: Option<String>,
    pub reason: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DroppedFilePayload {
    pub filename: String,
    pub mime_type: String,
    pub base64: String,
    pub byte_size: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomUpdateInfo {
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
    pub date: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacOsCuaActionResult {
    pub ok: bool,
    pub supported: bool,
    pub helper_path: Option<String>,
    pub message: String,
}

pub const MACOS_CUA_HELPER_BUNDLE_ID: &str = "dev.nous.cua-helper";

/// Returns the fixed `/usr/bin/tccutil` invocations used to clear stale macOS TCC
/// Accessibility and ScreenCapture entries for `NousCuaHelper.app` (zero shell interpolation).
pub fn macos_cua_tcc_reset_commands() -> [(&'static str, [&'static str; 3]); 2] {
    [
        (
            "/usr/bin/tccutil",
            ["reset", "Accessibility", MACOS_CUA_HELPER_BUNDLE_ID],
        ),
        (
            "/usr/bin/tccutil",
            ["reset", "ScreenCapture", MACOS_CUA_HELPER_BUNDLE_ID],
        ),
    ]
}

/// Normalizes a macOS Desktop CUA permission identifier into `"accessibility"` or `"screen_recording"`.
pub fn normalize_macos_cua_permission_kind(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "accessibility" => Ok("accessibility"),
        "screen_recording" | "screenrecording" | "screen-recording" => Ok("screen_recording"),
        other => Err(format!(
            "Unsupported macOS CUA permission kind: '{}' (expected 'accessibility' or 'screen_recording')",
            other
        )),
    }
}

/// Returns the canonical macOS System Settings Privacy deep-link URL for the given CUA permission pane.
pub fn macos_privacy_pane_url(pane: &str) -> Result<&'static str, String> {
    match normalize_macos_cua_permission_kind(pane)? {
        "accessibility" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        }
        "screen_recording" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        }
        _ => unreachable!(),
    }
}

/// Resolves the macOS `NousCuaHelper.app` bundle path in priority order:
/// 1. `/Applications/Nous.app/Contents/Helpers/NousCuaHelper.app`
/// 2. `<home>/.nous/tools/NousCuaHelper.app`
/// Returns `(resolved_path, exists)`.
pub fn resolve_macos_cua_helper_bundle_path_in<F>(
    home_dir: Option<&Path>,
    exists: F,
) -> (PathBuf, bool)
where
    F: Fn(&Path) -> bool,
{
    let bundled = PathBuf::from("/Applications/Nous.app/Contents/Helpers/NousCuaHelper.app");
    if exists(&bundled) {
        return (bundled, true);
    }
    let user_tools = home_dir
        .map(|h| h.join(".nous").join("tools").join("NousCuaHelper.app"))
        .unwrap_or_else(|| PathBuf::from(".nous/tools/NousCuaHelper.app"));
    let user_exists = exists(&user_tools);
    (user_tools, user_exists)
}

#[cfg(target_os = "macos")]
fn resolve_macos_cua_helper_bundle_path() -> (PathBuf, bool) {
    let home = std::env::var("HOME")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    resolve_macos_cua_helper_bundle_path_in(home.as_deref(), |p| p.exists())
}

/// In-memory allowlist of file paths explicitly dropped onto the desktop window.
/// Ensures `read_dropped_file_base64` can never be abused as an arbitrary filesystem reader.
#[derive(Default)]
pub struct DroppedFileAllowlist {
    paths: Mutex<HashSet<PathBuf>>,
}

impl DroppedFileAllowlist {
    pub fn new() -> Self {
        Self {
            paths: Mutex::new(HashSet::new()),
        }
    }

    pub fn record_paths(&self, dropped: &[PathBuf]) {
        if let Ok(mut guard) = self.paths.lock() {
            if guard.len().saturating_add(dropped.len().saturating_mul(2))
                > MAX_TRACKED_DROPPED_PATHS
            {
                guard.clear();
            }
            for p in dropped {
                guard.insert(p.clone());
                if let Ok(canon) = fs::canonicalize(p) {
                    guard.insert(canon);
                }
            }
        }
    }

    pub fn is_allowed(&self, path: &Path) -> bool {
        let Ok(guard) = self.paths.lock() else {
            return false;
        };
        if guard.contains(path) {
            return true;
        }
        if let Ok(canon) = fs::canonicalize(path) {
            return guard.contains(&canon);
        }
        false
    }

    pub fn read_file_base64(&self, raw_path: &str) -> Result<DroppedFilePayload, String> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err("Empty file path".to_string());
        }
        let path = PathBuf::from(trimmed);
        if !self.is_allowed(&path) {
            return Err("Access denied: path was not dropped onto the Nous window".to_string());
        }
        let meta = fs::metadata(&path).map_err(|e| format!("Unable to stat file: {}", e))?;
        if !meta.is_file() {
            return Err("Dropped path is not a regular file".to_string());
        }
        if meta.len() > MAX_DROPPED_FILE_BYTES {
            return Err(format!(
                "File exceeds the 20 MiB upload limit ({} bytes)",
                meta.len()
            ));
        }
        let bytes = fs::read(&path).map_err(|e| format!("Unable to read file: {}", e))?;
        if bytes.len() as u64 > MAX_DROPPED_FILE_BYTES {
            return Err(format!(
                "File exceeds the 20 MiB upload limit ({} bytes)",
                bytes.len()
            ));
        }
        let filename = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "attachment".to_string());
        let mime_type = infer_mime_type(&path).to_string();
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(DroppedFilePayload {
            filename,
            mime_type,
            base64: encoded,
            byte_size: bytes.len() as u64,
        })
    }
}

#[derive(Default)]
struct InlineVisualInner {
    entries: HashMap<String, String>,
    order: VecDeque<String>,
}

/// Thread-safe bounded LRU store backing the isolated `nous-visual` custom URI scheme protocol.
/// Prevents `InlineVisualCard` iframes from inheriting the parent window's `script-src 'self'`
/// while enforcing a strict zero-network CSP on every served HTML response.
pub struct InlineVisualStore {
    max_entries: usize,
    inner: Mutex<InlineVisualInner>,
}

impl Default for InlineVisualStore {
    fn default() -> Self {
        Self::new()
    }
}

impl InlineVisualStore {
    pub fn new() -> Self {
        Self::with_capacity(INLINE_VISUAL_MAX_ENTRIES)
    }

    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            inner: Mutex::new(InlineVisualInner::default()),
        }
    }

    pub fn register(&self, html: String) -> Result<String, String> {
        if html.len() > INLINE_VISUAL_MAX_BYTES {
            return Err(format!(
                "Inline visual HTML exceeds 2 MiB limit ({} bytes)",
                html.len()
            ));
        }
        let token = uuid::Uuid::new_v4().to_string();
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "InlineVisualStore lock poisoned".to_string())?;
        while guard.order.len() >= self.max_entries {
            if let Some(evicted) = guard.order.pop_front() {
                guard.entries.remove(&evicted);
            } else {
                break;
            }
        }
        guard.entries.insert(token.clone(), html);
        guard.order.push_back(token.clone());
        Ok(token)
    }

    pub fn get(&self, token: &str) -> Option<String> {
        let mut guard = self.inner.lock().ok()?;
        let html = guard.entries.get(token)?.clone();
        if let Some(pos) = guard.order.iter().position(|t| t == token) {
            if let Some(existing) = guard.order.remove(pos) {
                guard.order.push_back(existing);
            }
        }
        Some(html)
    }

    pub fn contains_token(&self, token: &str) -> bool {
        self.inner
            .lock()
            .map(|g| g.entries.contains_key(token))
            .unwrap_or(false)
    }

    pub fn unregister(&self, token_or_url: &str) -> bool {
        let Some(token) = extract_inline_visual_token(token_or_url) else {
            return false;
        };
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        let removed = guard.entries.remove(&token).is_some();
        if removed {
            if let Some(pos) = guard.order.iter().position(|t| t == &token) {
                guard.order.remove(pos);
            }
        }
        removed
    }

    pub fn len(&self) -> usize {
        self.inner.lock().map(|g| g.entries.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

fn is_safe_inline_visual_token(token: &str) -> bool {
    let len = token.len();
    len > 0
        && len <= 128
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Extracts a validated inline-visual token from either a bare UUID token, a URI path (`/<token>`),
/// or a full `nous-visual://localhost/<token>` / `http(s)://nous-visual.localhost/<token>` URL.
pub fn extract_inline_visual_token(token_or_url: &str) -> Option<String> {
    let trimmed = token_or_url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.contains("://") {
        let parsed = Url::parse(trimmed).ok()?;
        let valid_origin = match parsed.scheme() {
            "nous-visual" => parsed.host_str() == Some("localhost"),
            "http" | "https" => parsed.host_str() == Some("nous-visual.localhost"),
            _ => false,
        };
        if !valid_origin {
            return None;
        }
        parsed.path().trim_matches('/').to_string()
    } else {
        let no_frag = trimmed.split('#').next().unwrap_or(trimmed);
        let no_query = no_frag.split('?').next().unwrap_or(no_frag);
        no_query.trim_matches('/').to_string()
    };

    if candidate.contains('/') || !is_safe_inline_visual_token(&candidate) {
        return None;
    }
    Some(candidate)
}

pub fn format_inline_visual_url_for_os(token: &str, is_windows: bool) -> String {
    if is_windows {
        format!("http://nous-visual.localhost/{}", token)
    } else {
        format!("nous-visual://localhost/{}", token)
    }
}

pub fn format_inline_visual_url(token: &str) -> String {
    format_inline_visual_url_for_os(token, cfg!(target_os = "windows"))
}

pub fn build_inline_visual_http_response(
    store: Option<&InlineVisualStore>,
    request: &tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let method = request.method();
    if method != tauri::http::Method::GET && method != tauri::http::Method::HEAD {
        return tauri::http::Response::builder()
            .status(tauri::http::StatusCode::METHOD_NOT_ALLOWED)
            .header("Content-Type", "text/plain; charset=utf-8")
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .body(b"Method Not Allowed".to_vec())
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()));
    }

    let is_head = method == tauri::http::Method::HEAD;
    let html_opt = extract_inline_visual_token(request.uri().path())
        .and_then(|token| store.and_then(|s| s.get(&token)));

    if let Some(html) = html_opt {
        let body = if is_head { Vec::new() } else { html.into_bytes() };
        tauri::http::Response::builder()
            .status(tauri::http::StatusCode::OK)
            .header("Content-Type", "text/html; charset=utf-8")
            .header("Content-Security-Policy", INLINE_VISUAL_CSP)
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .body(body)
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
    } else {
        let body = if is_head {
            Vec::new()
        } else {
            b"Not Found".to_vec()
        };
        tauri::http::Response::builder()
            .status(tauri::http::StatusCode::NOT_FOUND)
            .header("Content-Type", "text/plain; charset=utf-8")
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .body(body)
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
    }
}

#[derive(Default)]
struct PluginSurfaceInner {
    entries: HashMap<String, String>,
    order: VecDeque<String>,
}

/// Dedicated thread-safe bounded LRU store backing the isolated `nous-plugin` custom URI scheme
/// protocol. Kept strictly separate from `InlineVisualStore` so plugin canvases never evict chat
/// inline visuals while enforcing the same zero-network CSP on every served HTML response.
pub struct PluginSurfaceStore {
    max_entries: usize,
    inner: Mutex<PluginSurfaceInner>,
}

impl Default for PluginSurfaceStore {
    fn default() -> Self {
        Self::new()
    }
}

impl PluginSurfaceStore {
    pub fn new() -> Self {
        Self::with_capacity(PLUGIN_SURFACE_MAX_ENTRIES)
    }

    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            inner: Mutex::new(PluginSurfaceInner::default()),
        }
    }

    pub fn register(&self, html: String) -> Result<String, String> {
        if html.len() > PLUGIN_SURFACE_MAX_BYTES {
            return Err(format!(
                "Plugin surface HTML exceeds 4 MiB limit ({} bytes)",
                html.len()
            ));
        }
        let token = uuid::Uuid::new_v4().to_string();
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "PluginSurfaceStore lock poisoned".to_string())?;
        while guard.order.len() >= self.max_entries {
            if let Some(evicted) = guard.order.pop_front() {
                guard.entries.remove(&evicted);
            } else {
                break;
            }
        }
        guard.entries.insert(token.clone(), html);
        guard.order.push_back(token.clone());
        Ok(token)
    }

    pub fn get(&self, token: &str) -> Option<String> {
        let mut guard = self.inner.lock().ok()?;
        let html = guard.entries.get(token)?.clone();
        if let Some(pos) = guard.order.iter().position(|t| t == token) {
            if let Some(existing) = guard.order.remove(pos) {
                guard.order.push_back(existing);
            }
        }
        Some(html)
    }

    pub fn contains_token(&self, token: &str) -> bool {
        self.inner
            .lock()
            .map(|g| g.entries.contains_key(token))
            .unwrap_or(false)
    }

    pub fn unregister(&self, token_or_url: &str) -> bool {
        let Some(token) = extract_plugin_surface_token(token_or_url) else {
            return false;
        };
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        let removed = guard.entries.remove(&token).is_some();
        if removed {
            if let Some(pos) = guard.order.iter().position(|t| t == &token) {
                guard.order.remove(pos);
            }
        }
        removed
    }

    pub fn len(&self) -> usize {
        self.inner.lock().map(|g| g.entries.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Extracts a validated plugin-surface token from either a bare UUID token, a URI path (`/<token>`),
/// or a full `nous-plugin://localhost/<token>` / `http(s)://nous-plugin.localhost/<token>` URL.
pub fn extract_plugin_surface_token(token_or_url: &str) -> Option<String> {
    let trimmed = token_or_url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.contains("://") {
        let parsed = Url::parse(trimmed).ok()?;
        let valid_origin = match parsed.scheme() {
            "nous-plugin" => parsed.host_str() == Some("localhost"),
            "http" | "https" => parsed.host_str() == Some("nous-plugin.localhost"),
            _ => false,
        };
        if !valid_origin {
            return None;
        }
        parsed.path().trim_matches('/').to_string()
    } else {
        let no_frag = trimmed.split('#').next().unwrap_or(trimmed);
        let no_query = no_frag.split('?').next().unwrap_or(no_frag);
        no_query.trim_matches('/').to_string()
    };

    if candidate.contains('/') || !is_safe_inline_visual_token(&candidate) {
        return None;
    }
    Some(candidate)
}

pub fn format_plugin_surface_url_for_os(token: &str, is_windows: bool) -> String {
    if is_windows {
        format!("http://nous-plugin.localhost/{}", token)
    } else {
        format!("nous-plugin://localhost/{}", token)
    }
}

pub fn format_plugin_surface_url(token: &str) -> String {
    format_plugin_surface_url_for_os(token, cfg!(target_os = "windows"))
}

pub fn build_plugin_surface_http_response(
    store: Option<&PluginSurfaceStore>,
    request: &tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let method = request.method();
    if method != tauri::http::Method::GET && method != tauri::http::Method::HEAD {
        return tauri::http::Response::builder()
            .status(tauri::http::StatusCode::METHOD_NOT_ALLOWED)
            .header("Content-Type", "text/plain; charset=utf-8")
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .body(b"Method Not Allowed".to_vec())
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()));
    }

    let is_head = method == tauri::http::Method::HEAD;
    let html_opt = extract_plugin_surface_token(request.uri().path())
        .and_then(|token| store.and_then(|s| s.get(&token)));

    if let Some(html) = html_opt {
        let body = if is_head { Vec::new() } else { html.into_bytes() };
        tauri::http::Response::builder()
            .status(tauri::http::StatusCode::OK)
            .header("Content-Type", "text/html; charset=utf-8")
            .header("Content-Security-Policy", PLUGIN_SURFACE_CSP)
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .body(body)
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
    } else {
        let body = if is_head {
            Vec::new()
        } else {
            b"Not Found".to_vec()
        };
        tauri::http::Response::builder()
            .status(tauri::http::StatusCode::NOT_FOUND)
            .header("Content-Type", "text/plain; charset=utf-8")
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .body(body)
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
    }
}

/// Converts an RGB triple into a Win32 `COLORREF` (`0x00BBGGRR`).
pub const fn rgb_to_win32_colorref(r: u8, g: u8, b: u8) -> u32 {
    ((b as u32) << 16) | ((g as u32) << 8) | (r as u32)
}

/// Returns the Nous Win32 caption `COLORREF` for dark Obsidian (`#0e0f12`) or light Warm (`#ffffff`) chrome.
pub const fn nous_caption_colorref(dark: bool) -> u32 {
    if dark {
        rgb_to_win32_colorref(0x0e, 0x0f, 0x12) // 0x00120F0E
    } else {
        rgb_to_win32_colorref(0xff, 0xff, 0xff) // 0x00FFFFFF
    }
}

#[cfg(target_os = "windows")]
#[link(name = "dwmapi")]
extern "system" {
    fn DwmSetWindowAttribute(
        hwnd: *mut std::ffi::c_void,
        dw_attribute: u32,
        pv_attribute: *const std::ffi::c_void,
        cb_attribute: u32,
    ) -> i32;
}

#[cfg(target_os = "windows")]
fn apply_windows_dwm_theme_chrome(window: &Window, dark: bool) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    let raw_hwnd = hwnd.0 as *mut std::ffi::c_void;
    let dark_flag: i32 = if dark { 1 } else { 0 };
    let caption_color: u32 = nous_caption_colorref(dark);
    unsafe {
        // Attribute 20 (`DWMWA_USE_IMMERSIVE_DARK_MODE`): Windows 10 20H1+ & Windows 11.
        // Fall back to attribute 19 on older Windows 10 builds if attribute 20 returns failure.
        let hr_dark = DwmSetWindowAttribute(
            raw_hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&dark_flag as *const i32).cast::<std::ffi::c_void>(),
            std::mem::size_of::<i32>() as u32,
        );
        if hr_dark != 0 {
            let _ = DwmSetWindowAttribute(
                raw_hwnd,
                19,
                (&dark_flag as *const i32).cast::<std::ffi::c_void>(),
                std::mem::size_of::<i32>() as u32,
            );
        }
        // Attribute 35 (`DWMWA_CAPTION_COLOR`): Windows 11+; silently ignored on Windows 10.
        let _ = DwmSetWindowAttribute(
            raw_hwnd,
            DWMWA_CAPTION_COLOR,
            (&caption_color as *const u32).cast::<std::ffi::c_void>(),
            std::mem::size_of::<u32>() as u32,
        );
    }
    Ok(())
}

struct PendingUpdate {
    endpoint: Option<String>,
    update: tauri_plugin_updater::Update,
}

#[derive(Default)]
struct WebPreviewAllowlistInner {
    origins: HashSet<String>,
    order: VecDeque<String>,
    native_preview_hosts: HashSet<String>,
}

/// Normalizes an external `http://` or `https://` URL into a canonical `scheme://host:port`
/// origin key for the built-in Webpage Preview iframe allowlist.
pub fn normalize_web_preview_origin(raw: &str) -> Option<String> {
    if !is_allowed_external_url(raw) {
        return None;
    }
    let parsed = Url::parse(raw.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    let port = parsed.port_or_known_default()?;
    Some(format!("{}://{}:{}", parsed.scheme(), host, port))
}

/// Extracts a registrable DNS domain key (e.g. `www.example.com` -> `example.com`,
/// `docs.foo.co.uk` -> `foo.co.uk`) for multi-label public domain names so same-site redirects
/// (such as `http://example.com` -> `https://www.example.com`) stay inside the fallback preview
/// iframe. Returns `None` for IP literals, `localhost`, or single-label hosts (which require exact
/// host + port matching).
pub fn extract_registrable_preview_host(host: &str) -> Option<String> {
    let clean = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if clean.is_empty()
        || clean == "localhost"
        || clean.starts_with('[')
        || clean.parse::<std::net::IpAddr>().is_ok()
    {
        return None;
    }
    let labels: Vec<&str> = clean.split('.').filter(|s| !s.is_empty()).collect();
    if labels.len() < 2 {
        return None;
    }
    const TWO_LABEL_PUBLIC_SUFFIXES: &[&str] = &[
        "co.uk", "org.uk", "ac.uk", "gov.uk", "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn",
        "com.au", "net.au", "org.au", "co.jp", "ne.jp", "or.jp", "com.br", "co.kr", "com.tw",
        "com.hk", "com.sg", "co.in", "co.nz",
    ];
    let last_two = format!("{}.{}", labels[labels.len() - 2], labels[labels.len() - 1]);
    if TWO_LABEL_PUBLIC_SUFFIXES.contains(&last_two.as_str()) {
        if labels.len() < 3 {
            return None;
        }
        Some(format!("{}.{}", labels[labels.len() - 3], last_two))
    } else {
        Some(last_two)
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WebPreviewBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebPreviewNavEventPayload {
    pub url: String,
}

/// Validates and clamps logical coordinates/dimensions for the native embedded `"web-preview"`
/// child webview so NaN/infinite or negative/zero dimensions can never destabilize native bounds.
pub fn validate_and_clamp_web_preview_bounds(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<WebPreviewBounds, String> {
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return Err("Web preview bounds must be finite numbers".to_string());
    }
    Ok(WebPreviewBounds {
        x: x.clamp(0.0, WEB_PREVIEW_MAX_COORD),
        y: y.clamp(0.0, WEB_PREVIEW_MAX_COORD),
        width: width.clamp(1.0, WEB_PREVIEW_MAX_COORD),
        height: height.clamp(1.0, WEB_PREVIEW_MAX_COORD),
    })
}

/// Strictly validates a target URL for the native embedded `"web-preview"` child webview.
/// Permits only `http://` and `https://` URLs targeting non-internal hosts.
pub fn validate_web_preview_child_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if !is_allowed_external_url(trimmed) {
        return Err(
            "Refused to preview URL with disallowed scheme or internal origin (only http/https permitted)".to_string(),
        );
    }
    Url::parse(trimmed).map_err(|e| format!("Invalid web preview URL: {}", e))
}

/// Maps a native web preview navigation action (`back`, `forward`, `reload`) to a fixed JS snippet.
pub fn web_preview_navigate_js(action: &str) -> Result<&'static str, String> {
    match action.trim().to_ascii_lowercase().as_str() {
        "back" => Ok("window.history.back();"),
        "forward" => Ok("window.history.forward();"),
        "reload" => Ok("window.location.reload();"),
        other => Err(format!(
            "Unsupported web preview navigation action: '{}' (expected back, forward, or reload)",
            other
        )),
    }
}

pub fn build_web_preview_nav_dispatch_js(url: &str) -> String {
    let payload = serde_json::json!({ "url": url });
    let serialized = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into());
    format!(
        "window.dispatchEvent(new CustomEvent('nous://web-preview-nav', {{ detail: {} }}));",
        serialized
    )
}

fn emit_web_preview_nav(app: &AppHandle, host_label: &str, url: &str) {
    let payload = WebPreviewNavEventPayload {
        url: url.to_string(),
    };
    let _ = app.emit_to(
        tauri::EventTarget::webview(host_label),
        WEB_PREVIEW_NAV_EVENT,
        payload,
    );
    if let Some(host_webview) = app.get_webview(host_label) {
        let _ = host_webview.eval(&build_web_preview_nav_dispatch_js(url));
    }
}

fn hide_web_preview_webview_for_host(app: &AppHandle, host_label: &str) {
    let child_label = web_preview_child_label_for_host(host_label);
    if let Some(child) = app.get_webview(&child_label) {
        let _ = child.hide();
    }
}

/// Returns `true` when `label` belongs to a native embedded `"web-preview"` child webview.
pub fn is_web_preview_child_webview_label(label: &str) -> bool {
    label == WEB_PREVIEW_WEBVIEW_LABEL
        || label
            .strip_prefix(WEB_PREVIEW_WEBVIEW_LABEL)
            .is_some_and(|rest| rest.starts_with('-'))
}

fn close_web_preview_webview_for_host(app: &AppHandle, host_label: &str) {
    let child_label = web_preview_child_label_for_host(host_label);
    if let Some(child) = app.get_webview(&child_label) {
        let _ = child.hide();
        let _ = child.close();
    }
    if let Some(state) = app.try_state::<DesktopState>() {
        state
            .web_preview_allowlist
            .exit_native_preview_mode(host_label);
    }
}

/// Bounded LRU origin allowlist backing the Inspector "Webpage Preview" sandboxed `<iframe>`
/// on WKWebView (macOS) and WebKitGTK (Linux), where `on_navigation` also fires for iframe
/// subframes. Never weakens `on_new_window` popup blocking or `is_internal_app_navigation_url`.
pub struct WebPreviewAllowlist {
    max_entries: usize,
    inner: Mutex<WebPreviewAllowlistInner>,
}

impl Default for WebPreviewAllowlist {
    fn default() -> Self {
        Self::new()
    }
}

impl WebPreviewAllowlist {
    pub fn new() -> Self {
        Self::with_capacity(WEB_PREVIEW_ALLOWLIST_MAX_ORIGINS)
    }

    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            inner: Mutex::new(WebPreviewAllowlistInner::default()),
        }
    }

    pub fn allow_url(&self, raw: &str) -> Result<String, String> {
        let origin = normalize_web_preview_origin(raw).ok_or_else(|| {
            "Refused to preview URL with disallowed scheme or internal origin (only http/https permitted)".to_string()
        })?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "WebPreviewAllowlist lock poisoned".to_string())?;
        if guard.origins.contains(&origin) {
            if let Some(pos) = guard.order.iter().position(|o| o == &origin) {
                if let Some(existing) = guard.order.remove(pos) {
                    guard.order.push_back(existing);
                }
            }
            return Ok(origin);
        }
        while guard.order.len() >= self.max_entries {
            if let Some(evicted) = guard.order.pop_front() {
                guard.origins.remove(&evicted);
            } else {
                break;
            }
        }
        guard.origins.insert(origin.clone());
        guard.order.push_back(origin.clone());
        Ok(origin)
    }

    pub fn is_allowed_url(&self, url: &Url) -> bool {
        let Some(origin) = normalize_web_preview_origin(url.as_str()) else {
            return false;
        };
        let Ok(guard) = self.inner.lock() else {
            return false;
        };
        if !guard.native_preview_hosts.is_empty() {
            return false;
        }
        if guard.origins.contains(&origin) {
            return true;
        }
        let Some(candidate_host) = url.host_str().and_then(extract_registrable_preview_host) else {
            return false;
        };
        let candidate_port = url.port_or_known_default();
        let candidate_is_default_port = matches!(candidate_port, Some(80 | 443));
        guard.origins.iter().any(|allowed| {
            let Ok(parsed) = Url::parse(allowed) else {
                return false;
            };
            let Some(allowed_host) = parsed.host_str().and_then(extract_registrable_preview_host)
            else {
                return false;
            };
            if allowed_host != candidate_host {
                return false;
            }
            let allowed_port = parsed.port_or_known_default();
            let allowed_is_default_port = matches!(allowed_port, Some(80 | 443));
            (allowed_is_default_port && candidate_is_default_port)
                || allowed_port == candidate_port
        })
    }

    /// Marks native child webview mode active for `host_label` and clears all fallback
    /// iframe allowlist entries so top-level cockpit navigation cannot reuse stale origins.
    pub fn enter_native_preview_mode(&self, host_label: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.origins.clear();
            guard.order.clear();
            guard.native_preview_hosts.insert(host_label.to_string());
        }
    }

    /// Clears the native child webview active marker for `host_label`.
    pub fn exit_native_preview_mode(&self, host_label: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.native_preview_hosts.remove(host_label);
        }
    }

    /// Returns `true` if any host window currently has an active native web-preview child webview.
    pub fn has_active_native_preview(&self) -> bool {
        self.inner
            .lock()
            .map(|g| !g.native_preview_hosts.is_empty())
            .unwrap_or(false)
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.origins.clear();
            guard.order.clear();
        }
    }

    pub fn len(&self) -> usize {
        self.inner.lock().map(|g| g.origins.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Pure decision helper determining whether cockpit navigation to `url` may be allowed via the
/// fallback `WebPreviewAllowlist`. Always returns `false` when native child webview mode is
/// active (either via a live child webview instance or tracked state).
pub fn should_allow_cockpit_web_preview_navigation(
    allowlist: &WebPreviewAllowlist,
    has_live_native_child_webview: bool,
    url: &Url,
) -> bool {
    if has_live_native_child_webview {
        return false;
    }
    matches!(url.scheme(), "http" | "https") && allowlist.is_allowed_url(url)
}

/// Sliding-window burst rate limiter guarding `on_new_window` external browser launches
/// against popup storms from untrusted web content.
pub struct NewWindowRateLimiter {
    max_events: usize,
    window: Duration,
    timestamps: Mutex<VecDeque<std::time::Instant>>,
}

impl Default for NewWindowRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl NewWindowRateLimiter {
    pub fn new() -> Self {
        Self::with_limits(
            NEW_WINDOW_OPEN_RATE_LIMIT_MAX_EVENTS,
            Duration::from_millis(NEW_WINDOW_OPEN_RATE_LIMIT_WINDOW_MS),
        )
    }

    pub fn with_limits(max_events: usize, window: Duration) -> Self {
        Self {
            max_events: max_events.max(1),
            window,
            timestamps: Mutex::new(VecDeque::new()),
        }
    }

    /// Consumes one burst slot at `now` if below the sliding-window cap.
    /// Returns `true` when allowed and `false` when rate-limited.
    pub fn check_and_record_at(&self, now: std::time::Instant) -> bool {
        let Ok(mut guard) = self.timestamps.lock() else {
            return false;
        };
        while let Some(&oldest) = guard.front() {
            if now.saturating_duration_since(oldest) >= self.window {
                guard.pop_front();
            } else {
                break;
            }
        }
        if guard.len() >= self.max_events {
            return false;
        }
        guard.push_back(now);
        true
    }

    pub fn check_and_record(&self) -> bool {
        self.check_and_record_at(std::time::Instant::now())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchBinaryFingerprint {
    pub exe_path: PathBuf,
    pub app_bundle_path: Option<PathBuf>,
    pub size: u64,
    pub modified_ms: u128,
    #[cfg(unix)]
    pub ino: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalBinaryUpdateStatus {
    pub updated: bool,
    pub current_version: String,
    pub on_disk_path: Option<String>,
}

fn metadata_modified_ms(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Resolves `<X>.app` when `exe_path` resides inside `<X>.app/Contents/MacOS/<bin>`.
pub fn extract_macos_app_bundle_path(exe_path: &Path) -> Option<PathBuf> {
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let bundle_name = bundle_dir.file_name()?.to_str()?;
    if bundle_name.ends_with(".app") && bundle_name.len() > 4 {
        Some(bundle_dir.to_path_buf())
    } else {
        None
    }
}

/// Captures a binary fingerprint for `exe_path` (resolving `<X>.app` when `target_os == "macos"`).
pub fn capture_binary_fingerprint_for_path(
    exe_path: PathBuf,
    target_os: &str,
) -> Option<LaunchBinaryFingerprint> {
    let meta = fs::metadata(&exe_path).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let app_bundle_path = if target_os == "macos" {
        extract_macos_app_bundle_path(&exe_path)
    } else {
        None
    };
    Some(LaunchBinaryFingerprint {
        exe_path,
        app_bundle_path,
        size: meta.len(),
        modified_ms: metadata_modified_ms(&meta),
        #[cfg(unix)]
        ino: meta.ino(),
    })
}

fn capture_current_binary_fingerprint() -> Option<LaunchBinaryFingerprint> {
    let exe_path = std::env::current_exe().ok()?;
    capture_binary_fingerprint_for_path(exe_path, std::env::consts::OS)
}

/// Checks whether the on-disk desktop executable / `.app` bundle has been replaced since launch.
/// Safely returns `updated: false` when missing, zero-sized (mid-copy), or lacking `Contents/Info.plist`
/// on macOS `.app` bundles so partial copies never trigger a false alarm.
pub fn detect_local_binary_update(
    launch_fp: Option<&LaunchBinaryFingerprint>,
    current_version: &str,
) -> LocalBinaryUpdateStatus {
    let on_disk_path = launch_fp.map(|fp| {
        fp.app_bundle_path
            .as_ref()
            .unwrap_or(&fp.exe_path)
            .to_string_lossy()
            .into_owned()
    });
    let not_updated = LocalBinaryUpdateStatus {
        updated: false,
        current_version: current_version.to_string(),
        on_disk_path: on_disk_path.clone(),
    };

    let Some(fp) = launch_fp else {
        return not_updated;
    };

    let Ok(meta) = fs::metadata(&fp.exe_path) else {
        return not_updated;
    };
    if !meta.is_file() || meta.len() == 0 {
        return not_updated;
    }

    if let Some(bundle_path) = &fp.app_bundle_path {
        let info_plist = bundle_path.join("Contents").join("Info.plist");
        if !info_plist.is_file() {
            return not_updated;
        }
    }

    let cur_size = meta.len();
    let cur_modified_ms = metadata_modified_ms(&meta);
    #[cfg(unix)]
    let changed = cur_size != fp.size || cur_modified_ms != fp.modified_ms || meta.ino() != fp.ino;
    #[cfg(not(unix))]
    let changed = cur_size != fp.size || cur_modified_ms != fp.modified_ms;

    LocalBinaryUpdateStatus {
        updated: changed,
        current_version: current_version.to_string(),
        on_disk_path,
    }
}

fn parse_env_truthy(raw: Option<&str>) -> bool {
    raw.map(|v| v.trim().to_ascii_lowercase())
        .is_some_and(|v| matches!(v.as_str(), "1" | "true" | "yes" | "on"))
}

pub fn is_test_instance_enabled_from(raw: Option<&str>) -> bool {
    parse_env_truthy(raw)
}

pub fn is_test_instance_enabled() -> bool {
    is_test_instance_enabled_from(std::env::var(ENV_NOUS_TEST_INSTANCE).ok().as_deref())
}

pub fn resolve_test_data_dir_in(
    test_instance: bool,
    explicit_dir: Option<&str>,
    base_temp_dir: &Path,
) -> Option<PathBuf> {
    if !test_instance {
        return None;
    }
    if let Some(dir) = explicit_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    Some(base_temp_dir.join(format!(
        "nous-desktop-test-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )))
}

pub fn resolve_test_data_dir() -> Option<PathBuf> {
    resolve_test_data_dir_in(
        is_test_instance_enabled(),
        std::env::var(ENV_NOUS_TEST_DATA_DIR).ok().as_deref(),
        &std::env::temp_dir(),
    )
}

pub fn should_skip_single_instance(test_instance: bool) -> bool {
    test_instance
}

pub fn should_skip_keyring(test_instance: bool) -> bool {
    test_instance
}

pub fn should_quit_on_close(test_instance: bool, quit_on_close_env: Option<&str>) -> bool {
    test_instance || parse_env_truthy(quit_on_close_env)
}

pub fn should_start_hidden_from(start_hidden_env: Option<&str>) -> bool {
    parse_env_truthy(start_hidden_env)
}

pub fn should_start_hidden() -> bool {
    should_start_hidden_from(std::env::var(ENV_NOUS_START_HIDDEN).ok().as_deref())
}

/// Ephemeral in-memory credential store used when `NOUS_TEST_INSTANCE=1` so automated tests
/// never read from or mutate the user's native OS Keychain / Credential Manager / Secret Service.
#[derive(Default)]
pub struct InMemoryCredentialStore {
    entries: Mutex<HashMap<String, String>>,
}

impl InMemoryCredentialStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn save(&self, key: String, token: String) -> Result<bool, String> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| "In-memory credential store lock poisoned".to_string())?;
        guard.insert(key, token);
        Ok(true)
    }

    pub fn load(&self, key: &str) -> Option<String> {
        self.entries
            .lock()
            .ok()
            .and_then(|guard| guard.get(key).cloned())
            .filter(|s| !s.trim().is_empty())
    }

    pub fn delete(&self, key: &str) -> bool {
        self.entries
            .lock()
            .map(|mut guard| {
                guard.remove(key);
                true
            })
            .unwrap_or(false)
    }
}

/// Per-window native drag-hover tracker so drag events in one cockpit window never leak into or
/// suppress hover state in another open window.
#[derive(Debug, Default)]
pub struct PerWindowDragHoverState {
    active_windows: Mutex<HashSet<String>>,
}

impl PerWindowDragHoverState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Marks `label` as drag-hovered. Returns `true` ONLY on the `false -> true` transition.
    pub fn enter_or_over(&self, label: &str) -> bool {
        self.active_windows
            .lock()
            .map(|mut set| set.insert(label.to_string()))
            .unwrap_or(true)
    }

    /// Clears drag-hover state for `label`. Returns `true` ONLY on the `true -> false` transition.
    pub fn leave_or_drop(&self, label: &str) -> bool {
        self.active_windows
            .lock()
            .map(|mut set| set.remove(label))
            .unwrap_or(false)
    }

    /// Removes any tracked state when a window is destroyed.
    pub fn remove(&self, label: &str) {
        if let Ok(mut set) = self.active_windows.lock() {
            set.remove(label);
        }
    }

    pub fn is_active(&self, label: &str) -> bool {
        self.active_windows
            .lock()
            .map(|set| set.contains(label))
            .unwrap_or(false)
    }
}

/// Per-window throttle for `window.is_fullscreen()` queries inside `WindowEvent::Resized` to avoid
/// 60–120Hz synchronous AppKit overhead during interactive macOS window dragging while still
/// probing immediately on large fullscreen/snap size jumps or once >= 80ms have elapsed.
#[derive(Debug, Default)]
pub struct FullscreenResizeProbeState {
    last_probed_at: HashMap<String, std::time::Instant>,
    last_size: HashMap<String, (u32, u32)>,
}

impl FullscreenResizeProbeState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn should_probe_fullscreen(
        &mut self,
        label: &str,
        size: (u32, u32),
        now: std::time::Instant,
    ) -> bool {
        let prev_size = self.last_size.insert(label.to_string(), size);
        let plausible_jump = prev_size.is_none_or(|(pw, ph)| {
            pw.abs_diff(size.0) >= FULLSCREEN_PLAUSIBLE_JUMP_PX
                || ph.abs_diff(size.1) >= FULLSCREEN_PLAUSIBLE_JUMP_PX
        });
        let elapsed_ok = self.last_probed_at.get(label).is_none_or(|prev| {
            now.saturating_duration_since(*prev)
                >= Duration::from_millis(FULLSCREEN_RESIZE_PROBE_INTERVAL_MS)
        });
        if plausible_jump || elapsed_ok {
            self.last_probed_at.insert(label.to_string(), now);
            true
        } else {
            false
        }
    }

    pub fn remove(&mut self, label: &str) {
        self.last_probed_at.remove(label);
        self.last_size.remove(label);
    }
}

/// Throttles binary updater `nous:update-progress` JS `eval()` emissions so large downloads emit
/// only when `progress_pct` changes, at least `min_interval` (>= 100ms) has elapsed, or on final 100%.
#[derive(Debug)]
pub struct UpdateProgressThrottle {
    min_interval: Duration,
    last_pct: Option<u64>,
    last_emitted_at: Option<std::time::Instant>,
    emitted_any: bool,
}

impl UpdateProgressThrottle {
    pub fn new(min_interval: Duration) -> Self {
        Self {
            min_interval,
            last_pct: None,
            last_emitted_at: None,
            emitted_any: false,
        }
    }

    pub fn should_emit(&mut self, progress_pct: Option<u64>, now: std::time::Instant) -> bool {
        let first = !self.emitted_any;
        let pct_changed = match (self.last_pct, progress_pct) {
            (_, Some(pct)) => self.last_pct != Some(pct),
            (Some(_), None) => true,
            (None, None) => false,
        };
        let elapsed_enough = self
            .last_emitted_at
            .is_none_or(|prev| now.saturating_duration_since(prev) >= self.min_interval);
        let final_complete = progress_pct == Some(100) && self.last_pct != Some(100);

        if first || pct_changed || final_complete || elapsed_enough {
            self.emitted_any = true;
            self.last_pct = progress_pct;
            self.last_emitted_at = Some(now);
            true
        } else {
            false
        }
    }
}

/// Formats the disabled live connection status header shown at the top of the system tray menu
/// so macOS/Linux tray users see live Hub/Node connection status directly inside the menu.
pub fn format_tray_connection_status_label(status: &str, tooltip: &str) -> String {
    let status_label = match status.trim().to_ascii_lowercase().as_str() {
        "online" => "● 已连接",
        "degraded" => "◐ 连接中 / 降级",
        _ => "○ 未连接",
    };
    let clean_tooltip = tooltip.trim();
    if clean_tooltip.is_empty()
        || clean_tooltip == "Nous Agent OS Cockpit"
        || clean_tooltip.contains('\n')
        || clean_tooltip.contains('\r')
    {
        format!("状态：{}", status_label)
    } else {
        let summary: String = clean_tooltip.chars().take(48).collect();
        format!("状态：{} · {}", status_label, summary)
    }
}

/// Formats the dynamic system tray Needs You / Inbox menu item label.
pub fn format_tray_pending_menu_label(pending_count: u32) -> String {
    if pending_count > 0 {
        format!("待你处理 ({})", pending_count)
    } else {
        "待你处理（无）".to_string()
    }
}

/// Formats the system tray tooltip with optional live pending Needs You count.
/// When `pending_count` is `None` or `Some(0)`, preserves the caller's tooltip text unchanged.
pub fn format_tray_tooltip_with_pending(tooltip: &str, pending_count: Option<u32>) -> String {
    let base = tooltip.trim();
    let effective_base = if base.is_empty() {
        "Nous Agent OS Cockpit"
    } else {
        base
    };
    match pending_count.filter(|&n| n > 0) {
        Some(n) => {
            let badge = format!("待你处理 ({})", n);
            if effective_base.contains(&badge) {
                effective_base.to_string()
            } else {
                format!("{} · {}", effective_base, badge)
            }
        }
        None => effective_base.to_string(),
    }
}

pub struct DesktopState {
    profile: Mutex<String>,
    hub_url: Mutex<String>,
    dropped_files: DroppedFileAllowlist,
    inline_visuals: InlineVisualStore,
    plugin_surfaces: PluginSurfaceStore,
    web_preview_allowlist: WebPreviewAllowlist,
    new_window_rate_limiter: NewWindowRateLimiter,
    drag_hover_by_window: PerWindowDragHoverState,
    is_quitting: AtomicBool,
    hide_seq: AtomicU64,
    mac_vibrancy_active: AtomicBool,
    fullscreen_by_window: Mutex<HashMap<String, bool>>,
    fullscreen_probe_by_window: Mutex<FullscreenResizeProbeState>,
    tray_status_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    tray_pending_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    menu_always_on_top_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    popout_registry: PopoutWindowRegistry,
    pending_deep_link: Mutex<Option<String>>,
    zoom_by_window: Mutex<HashMap<String, f64>>,
    launch_binary: Option<LaunchBinaryFingerprint>,
    pending_update: Mutex<Option<PendingUpdate>>,
    global_shortcut: Mutex<GlobalShortcutStatus>,
    global_shortcut_config_path: Mutex<Option<PathBuf>>,
    spotlight_pinned_or_busy: AtomicBool,
    last_notification_route: Mutex<Option<String>>,
    test_instance: bool,
    test_data_dir: Option<PathBuf>,
    test_credentials: InMemoryCredentialStore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MainWindowHidePlan {
    HideImmediately,
    ExitFullscreenThenDeferHide,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeferredHidePollAction {
    ContinuePolling,
    ReadyToSettleAndHide,
    Abort,
}

/// Decides whether hiding the main window can happen immediately or must first exit
/// native macOS Fullscreen so AppKit/WindowServer does not leave a black unresponsive Space.
pub fn plan_main_window_hide(target_os: &str, is_fullscreen: bool) -> MainWindowHidePlan {
    if target_os == "macos" && is_fullscreen {
        MainWindowHidePlan::ExitFullscreenThenDeferHide
    } else {
        MainWindowHidePlan::HideImmediately
    }
}

/// Evaluates one polling tick while waiting for macOS native fullscreen exit to complete.
pub fn evaluate_deferred_hide_poll(
    expected_seq: u64,
    current_seq: u64,
    is_quitting: bool,
    is_fullscreen: bool,
    elapsed_ms: u64,
) -> DeferredHidePollAction {
    if current_seq != expected_seq || is_quitting {
        return DeferredHidePollAction::Abort;
    }
    if !is_fullscreen {
        return DeferredHidePollAction::ReadyToSettleAndHide;
    }
    if elapsed_ms >= FULLSCREEN_EXIT_TIMEOUT_MS {
        return DeferredHidePollAction::Abort;
    }
    DeferredHidePollAction::ContinuePolling
}

/// Final main-thread guard right before calling `window.hide()` after fullscreen exit settles.
pub fn should_commit_deferred_hide(
    expected_seq: u64,
    current_seq: u64,
    is_quitting: bool,
    is_fullscreen: bool,
) -> bool {
    current_seq == expected_seq && !is_quitting && !is_fullscreen
}

#[derive(Debug, Default)]
struct QuitGuardInner {
    pending_id: u64,
    acked: bool,
}

/// Thread-safe state tracking pending quit-request generations and WebView ACK receipts.
/// When a quit is requested via tray or macOS `Cmd+Q`, a 1.5s fallback watchdog exits cleanly
/// if the WebView is frozen/blank and never sends `confirm_quit_ack`; once ACKed, the watchdog
/// stands down so the user can interact with the unsaved-draft confirmation dialog safely.
#[derive(Default)]
pub struct QuitGuardState {
    inner: Mutex<QuitGuardInner>,
}

impl QuitGuardState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts a new quit-request generation, resetting `acked = false`.
    /// Returns the monotonically increasing non-zero `pending_id`.
    pub fn begin_request(&self) -> u64 {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = guard.pending_id.wrapping_add(1);
        guard.pending_id = if next == 0 { 1 } else { next };
        guard.acked = false;
        guard.pending_id
    }

    /// Records that the frontend WebView acknowledged the active quit request.
    pub fn ack(&self) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.acked = true;
    }

    /// Returns `true` only when `request_id` still matches the active quit generation,
    /// has not been acknowledged by the frontend, and the app is not already quitting.
    pub fn should_trigger_fallback(&self, request_id: u64, is_quitting: bool) -> bool {
        if request_id == 0 || is_quitting {
            return false;
        }
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.pending_id == request_id && !guard.acked
    }

    /// Returns `(pending_id, acked)` for diagnostics and unit tests.
    pub fn snapshot(&self) -> (u64, bool) {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (guard.pending_id, guard.acked)
    }
}

pub fn infer_mime_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("pdf") => "application/pdf",
        Some("json") => "application/json",
        Some("md" | "markdown") => "text/markdown",
        Some("txt" | "log") => "text/plain",
        Some("csv") => "text/csv",
        Some("html" | "htm") => "text/html",
        Some("css") => "text/css",
        Some("xml") => "application/xml",
        Some("yaml" | "yml") => "text/yaml",
        Some("ts" | "tsx" | "ets") => "text/typescript",
        Some("js" | "jsx" | "mjs" | "cjs") => "text/javascript",
        Some("rs" | "py" | "go" | "java" | "kt" | "kts" | "swift" | "sh") => "text/plain",
        _ => "application/octet-stream",
    }
}

pub fn is_safe_profile_name(profile: &str) -> bool {
    let len = profile.len();
    if len == 0 || len > 64 {
        return false;
    }
    profile
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_internal_pseudo_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "tauri.localhost"
        || lower == "nous-visual.localhost"
        || lower == "nous-plugin.localhost"
        || lower == "nous-app.localhost"
        || lower.ends_with(".tauri.localhost")
        || lower.ends_with(".nous-visual.localhost")
        || lower.ends_with(".nous-plugin.localhost")
        || lower.ends_with(".nous-app.localhost")
}

/// Strictly allows only `http://` and `https://` URLs with a valid external host for external
/// browser opening. Rejects `file://`, `javascript:`, `data:`, `vbscript:`, `about:`,
/// `nous-visual:`, and internal Tauri/custom-protocol pseudo-hosts (`*.localhost`).
pub fn is_allowed_external_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    matches!(parsed.scheme(), "http" | "https")
        && parsed
            .host_str()
            .is_some_and(|host| !is_internal_pseudo_host(host))
}

fn is_allowed_plain_http_updater_host(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(domain)) => {
            let clean = domain.trim_end_matches('.').to_ascii_lowercase();
            if clean == "localhost" {
                return true;
            }
            clean.ends_with(".local")
                && clean.len() > ".local".len()
                && !clean.starts_with('.')
                && !clean.contains("..")
        }
        None => false,
    }
}

/// Validates a custom updater manifest endpoint URL.
/// Requires `https://` for all public hosts; permits `http://` only for loopback
/// (`localhost`, `127.0.0.0/8`, `::1`), RFC1918 private LAN (`10.0.0.0/8`, `172.16.0.0/12`,
/// `192.168.0.0/16`), or `.local` hosts.
pub fn validate_updater_endpoint(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if !is_allowed_external_url(trimmed) {
        return Err("Custom updater endpoint must be a valid http(s) URL".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid updater endpoint: {}", e))?;
    if parsed.scheme() == "http" && !is_allowed_plain_http_updater_host(&parsed) {
        return Err(
            "Custom updater endpoint must use https:// for public hosts (http:// is only allowed for localhost, 127.0.0.0/8, ::1, RFC1918 private LAN, or .local hosts)"
                .to_string(),
        );
    }
    Ok(parsed)
}

/// Pure origin-allowlist check parameterized by `allow_dev_server` so unit tests can verify both
/// release (`allow_dev_server = false`) and debug (`allow_dev_server = true`) enforcement.
/// Explicitly rejects top-level navigation to `nous-visual:` and `nous-visual.localhost`
/// (inline visuals are strictly iframe sub-resources).
pub fn is_internal_app_navigation_url_with_dev(url: &Url, allow_dev_server: bool) -> bool {
    if url.scheme() == "about"
        && matches!(url.path(), "blank" | "srcdoc")
        && url.query().is_none()
    {
        return true;
    }
    match url.scheme() {
        "tauri" | NOUS_APP_SCHEME => url.host_str() == Some("localhost"),
        "http" => {
            if matches!(url.host_str(), Some("tauri.localhost" | "nous-app.localhost")) {
                return true;
            }
            allow_dev_server
                && matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
                && url.port() == Some(5173)
        }
        "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// Allows internal Tauri bundle origins (plus `about:blank` / `about:srcdoc` for sandboxed
/// `InlineVisualCard` iframes) inside the main WebView. Local Vite dev server origins
/// (`http://localhost:5173` / `http://127.0.0.1:5173`) are allowed ONLY in debug builds.
pub fn is_internal_app_navigation_url(url: &Url) -> bool {
    #[cfg(debug_assertions)]
    {
        is_internal_app_navigation_url_with_dev(url, true)
    }
    #[cfg(not(debug_assertions))]
    {
        is_internal_app_navigation_url_with_dev(url, false)
    }
}

/// Normalizes a Hub URL into a canonical keyring account key (`scheme://host[:port][path]`).
pub fn normalize_hub_credential_key(hub_url: &str) -> Option<String> {
    let parsed = Url::parse(hub_url.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let port_part = parsed.port().map(|p| format!(":{}", p)).unwrap_or_default();
    let path = parsed.path().trim_end_matches('/');
    Some(format!("{}://{}{}{}", parsed.scheme(), host, port_part, path))
}

/// Conservative logical non-client window chrome `(width, height)` fallback used when the OS
/// has not yet finalized outer frame geometry immediately after `WebviewWindowBuilder::build()`.
/// - Frameless windows (`decorations(false)`, e.g. Windows custom titlebar) have `0x0` chrome.
/// - macOS uses `titleBarStyle: "Overlay"`, where inner == outer (`0x0` chrome).
/// - Decorated Windows windows add a native DWM titlebar (~32px) + resize borders (~16px W, ~40px H).
/// - Decorated Linux windows typically add a top titlebar (~32px) outside the WebView rect.
pub fn default_fallback_chrome_logical_for_os_with_mode(os: &str, frameless: bool) -> (f64, f64) {
    if frameless {
        return (0.0, 0.0);
    }
    match os {
        "windows" => (16.0, 40.0),
        "linux" => (0.0, 32.0),
        _ => (0.0, 0.0),
    }
}

/// Computes logical non-client window chrome `(chrome_w, chrome_h)` from physical
/// `(outer_size, inner_size)` and `scale_factor`, falling back to `fallback_chrome` when
/// measurements are unavailable, unsettled (`outer <= inner`), or outside sane bounds.
pub fn compute_non_client_chrome_logical(
    outer_phys: Option<(u32, u32)>,
    inner_phys: Option<(u32, u32)>,
    scale: f64,
    fallback_chrome: (f64, f64),
) -> (f64, f64) {
    let safe_scale = scale.max(0.5);
    if let (Some((ow, oh)), Some((iw, ih))) = (outer_phys, inner_phys) {
        let measured_w = ow.saturating_sub(iw) as f64 / safe_scale;
        let measured_h = oh.saturating_sub(ih) as f64 / safe_scale;
        if measured_h > 0.0
            && measured_h <= MAX_REASONABLE_CHROME_H
            && measured_w <= MAX_REASONABLE_CHROME_W
        {
            return (measured_w, measured_h);
        }
    }
    (fallback_chrome.0.max(0.0), fallback_chrome.1.max(0.0))
}

/// Computes clamped logical *inner* (client-area) window dimensions `(width, height)` so that the
/// complete outer window (`inner + non-client chrome`) stays comfortably inside the monitor's
/// usable work area (excluding Windows taskbar / macOS menu bar & Dock).
pub fn clamp_window_size_to_work_area_with_chrome(
    desired_w: f64,
    desired_h: f64,
    work_w: f64,
    work_h: f64,
    min_w: f64,
    min_h: f64,
    chrome_w: f64,
    chrome_h: f64,
) -> (f64, f64) {
    let safe_chrome_w = chrome_w.max(0.0);
    let safe_chrome_h = chrome_h.max(0.0);
    let avail_inner_w = (work_w - safe_chrome_w).max(1.0);
    let avail_inner_h = (work_h - safe_chrome_h).max(1.0);
    let safe_max_w = (avail_inner_w - WORK_AREA_MARGIN).max(1.0);
    let safe_max_h = (avail_inner_h - WORK_AREA_MARGIN).max(1.0);
    let effective_min_w = min_w.min(avail_inner_w);
    let effective_min_h = min_h.min(avail_inner_h);

    let clamped_w = desired_w
        .min(safe_max_w)
        .max(effective_min_w)
        .min(avail_inner_w);
    let clamped_h = desired_h
        .min(safe_max_h)
        .max(effective_min_h)
        .min(avail_inner_h);
    (clamped_w.floor().max(1.0), clamped_h.floor().max(1.0))
}

/// Computes a centered physical outer top-left position `(x, y)` strictly inside `monitor.work_area()`,
/// preventing bottom taskbar / top menu bar overlap (unlike `Window::center()` which may center on
/// the full monitor bounds).
pub fn center_position_in_work_area(
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
    outer_w: u32,
    outer_h: u32,
) -> (i32, i32) {
    let offset_x = i32::try_from(work_w.saturating_sub(outer_w) / 2).unwrap_or(i32::MAX);
    let offset_y = i32::try_from(work_h.saturating_sub(outer_h) / 2).unwrap_or(i32::MAX);
    (
        work_x.saturating_add(offset_x),
        work_y.saturating_add(offset_y),
    )
}

/// Logical pixel tolerance for OS-drawn invisible window borders (e.g. Windows 10/11's ~7px DWM
/// invisible resize/shadow frame on left/right/bottom edges) so windows snapped or docked against
/// a screen edge are not force-centered on restart.
pub fn default_bounds_overflow_tolerance_logical_for_os(os: &str) -> f64 {
    match os {
        "windows" => WINDOWS_DWM_BORDER_TOLERANCE_LOGICAL,
        _ => 0.0,
    }
}

/// Checks whether a window's physical outer bounds overflow the monitor's usable work area.
/// Applies `edge_tolerance_phys` (scaled from logical px) to the left, right, and bottom edges
/// where Windows DWM places its invisible resize shadow, while keeping the top edge strict so
/// the titlebar cannot drift above the visible work area.
pub fn window_bounds_overflow_work_area(
    pos_x: i32,
    pos_y: i32,
    outer_w: u32,
    outer_h: u32,
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
    edge_tolerance_phys: i32,
) -> bool {
    let tol = edge_tolerance_phys.max(0);
    let work_left = work_x.saturating_sub(tol);
    let work_top = work_y;
    let work_right = work_x
        .saturating_add(i32::try_from(work_w).unwrap_or(i32::MAX))
        .saturating_add(tol);
    let work_bottom = work_y
        .saturating_add(i32::try_from(work_h).unwrap_or(i32::MAX))
        .saturating_add(tol);
    let win_right = pos_x.saturating_add(i32::try_from(outer_w).unwrap_or(i32::MAX));
    let win_bottom = pos_y.saturating_add(i32::try_from(outer_h).unwrap_or(i32::MAX));
    pos_x < work_left || pos_y < work_top || win_right > work_right || win_bottom > work_bottom
}

pub fn resolve_profiles_root_dir() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("NOUS_PROFILES_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join(".nous-profiles"));
        }
    }
    if let Ok(user_profile) = std::env::var("USERPROFILE") {
        let trimmed = user_profile.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join(".nous-profiles"));
        }
    }
    None
}

pub fn ws_url_to_http_base(ws_url: &str) -> Option<String> {
    let trimmed = ws_url.trim();
    let converted = if let Some(rest) = trimmed.strip_prefix("wss://") {
        format!("https://{}", rest)
    } else if let Some(rest) = trimmed.strip_prefix("ws://") {
        format!("http://{}", rest)
    } else if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        trimmed.to_string()
    } else {
        return None;
    };

    let without_query = converted.split('?').next().unwrap_or(&converted);
    let stripped = without_query
        .trim_end_matches('/')
        .strip_suffix("/ws/node")
        .unwrap_or(without_query.trim_end_matches('/'))
        .trim_end_matches('/');

    if stripped.len() <= "http://".len() {
        return None;
    }
    Some(stripped.to_string())
}

pub fn parse_hub_url_from_profile_json(raw_json: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(raw_json).ok()?;
    if let Some(public_base) = parsed
        .pointer("/hub/publicBaseUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
    {
        return Some(public_base.trim_end_matches('/').to_string());
    }

    if let Some(hub_ws) = parsed
        .pointer("/node/hubWsUrl")
        .and_then(|v| v.as_str())
        .and_then(ws_url_to_http_base)
    {
        return Some(hub_ws);
    }

    if let Some(port) = parsed.pointer("/hub/port").and_then(|v| v.as_u64()) {
        if (1..=65535).contains(&port) {
            return Some(format!("http://127.0.0.1:{}", port));
        }
    }

    None
}

pub fn default_profile_fallback_hub_url(profile: &str) -> String {
    match profile {
        "home" => "http://127.0.0.1:8788".to_string(),
        _ => "http://127.0.0.1:8787".to_string(),
    }
}

pub fn resolve_profile_hub_url_in(
    profiles_root: Option<&Path>,
    profile: &str,
    allow_env_override: bool,
) -> String {
    if allow_env_override {
        if let Ok(explicit) = std::env::var("NOUS_HUB_URL") {
            let trimmed = explicit.trim();
            if !trimmed.is_empty() {
                return trimmed.trim_end_matches('/').to_string();
            }
        }
    }

    if is_safe_profile_name(profile) {
        if let Some(root) = profiles_root {
            let profile_json_path = root.join(profile).join("profile.json");
            if let Ok(raw) = fs::read_to_string(&profile_json_path) {
                if let Some(url) = parse_hub_url_from_profile_json(&raw) {
                    return url;
                }
            }
        }
    }

    default_profile_fallback_hub_url(profile)
}

pub fn resolve_profile_hub_url(profile: &str) -> String {
    resolve_profile_hub_url_in(resolve_profiles_root_dir().as_deref(), profile, true)
}

pub fn parse_env_value(raw_env: &str, key: &str) -> Option<String> {
    for raw_line in raw_env.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(stripped) = line.strip_prefix("export ") {
            line = stripped.trim();
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        if k.trim() != key {
            continue;
        }
        let mut val = v.trim();
        if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
            || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
        {
            val = &val[1..val.len() - 1];
        }
        let clean = val.trim();
        if !clean.is_empty() {
            return Some(clean.to_string());
        }
    }
    None
}

pub fn read_profile_api_token_in(profiles_root: Option<&Path>, profile: &str) -> Option<String> {
    if !is_safe_profile_name(profile) {
        return None;
    }
    let root = profiles_root?;
    let creds_path = root.join(profile).join("secrets").join("credentials.env");
    let raw = fs::read_to_string(creds_path).ok()?;
    parse_env_value(&raw, "NOUS_API_TOKEN")
}

pub fn discover_local_profiles_in(profiles_root: Option<&Path>) -> Vec<LocalProfileSummary> {
    let Some(root) = profiles_root else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };

    let mut profiles = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_safe_profile_name(&name) {
            continue;
        }
        let profile_json = entry.path().join("profile.json");
        if !profile_json.is_file() {
            continue;
        }
        let hub_url = resolve_profile_hub_url_in(Some(root), &name, false);
        let has_token = read_profile_api_token_in(Some(root), &name).is_some();
        profiles.push(LocalProfileSummary {
            profile: name,
            hub_url,
            has_token,
        });
    }

    profiles.sort_by(|a, b| {
        let rank = |p: &str| match p {
            "work" => 0,
            "home" => 1,
            _ => 2,
        };
        rank(&a.profile)
            .cmp(&rank(&b.profile))
            .then_with(|| a.profile.cmp(&b.profile))
    });
    profiles
}

fn point_in_convex_quad(px: f32, py: f32, quad: [(f32, f32); 4]) -> bool {
    let mut pos = false;
    let mut neg = false;
    for i in 0..4 {
        let (x1, y1) = quad[i];
        let (x2, y2) = quad[(i + 1) % 4];
        let cross = (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1);
        if cross > 0.0 {
            pos = true;
        } else if cross < 0.0 {
            neg = true;
        }
        if pos && neg {
            return false;
        }
    }
    true
}

fn lerp_rgb(a: (f32, f32, f32), b: (f32, f32, f32), t: f32) -> (f32, f32, f32) {
    let f = t.clamp(0.0, 1.0);
    (
        a.0 + (b.0 - a.0) * f,
        a.1 + (b.1 - a.1) * f,
        a.2 + (b.2 - a.2) * f,
    )
}

fn rounded_box_sdf(px: f32, py: f32, cx: f32, cy: f32, half: f32, radius: f32) -> f32 {
    let qx = (px - cx).abs() - (half - radius);
    let qy = (py - cy).abs() - (half - radius);
    let outside = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
    let inside = qx.max(qy).min(0.0);
    outside + inside - radius
}

/// Renders a crisp 32x32 high-DPI antialiased "Prism Facet" tray icon with a bottom-right status dot.
/// Uses 4x4 supersampling so crystal facets, squircle corners, and status halo stay razor-sharp on
/// macOS Retina, Windows 150%/200% scaling, and Linux system trays.
pub fn render_branded_tray_icon_rgba(status: &str) -> Vec<u8> {
    let size = TRAY_ICON_SIZE as usize;
    let mut rgba = vec![0u8; size * size * 4];
    let dot_rgb: (f32, f32, f32) = match status {
        "online" => (16.0, 185.0, 129.0),   // Emerald #10b981
        "degraded" => (245.0, 158.0, 11.0), // Amber #f59e0b
        _ => (239.0, 68.0, 68.0),           // Crimson #ef4444
    };

    const TOP_FACET: [(f32, f32); 4] = [(60.0, 21.0), (91.0, 41.0), (60.0, 57.0), (29.0, 41.0)];
    const LEFT_FACET: [(f32, f32); 4] = [(29.0, 41.0), (60.0, 57.0), (60.0, 95.0), (29.0, 75.0)];
    const RIGHT_FACET: [(f32, f32); 4] = [(91.0, 41.0), (91.0, 75.0), (60.0, 95.0), (60.0, 57.0)];
    const INNER_FACET: [(f32, f32); 4] = [(60.0, 41.0), (74.0, 57.0), (60.0, 74.0), (46.0, 57.0)];

    const SUB: usize = 4;
    let inv_samples = 1.0 / (SUB * SUB) as f32;
    let inv_scale = 112.0 / 27.0;

    for y in 0..size {
        for x in 0..size {
            let mut acc_r = 0.0f32;
            let mut acc_g = 0.0f32;
            let mut acc_b = 0.0f32;
            let mut acc_a = 0.0f32;

            for sy in 0..SUB {
                for sx in 0..SUB {
                    let px = x as f32 + (sx as f32 + 0.5) / SUB as f32;
                    let py = y as f32 + (sy as f32 + 0.5) / SUB as f32;

                    // Bottom-right status indicator badge (drawn over squircle)
                    let dot_dist = ((px - 25.0).powi(2) + (py - 25.0).powi(2)).sqrt();
                    if dot_dist <= 4.1 {
                        acc_r += dot_rgb.0;
                        acc_g += dot_rgb.1;
                        acc_b += dot_rgb.2;
                        acc_a += 1.0;
                        continue;
                    }
                    if dot_dist <= 5.7 {
                        // Crisp white halo separating status dot from the prism squircle
                        acc_r += 255.0;
                        acc_g += 255.0;
                        acc_b += 255.0;
                        acc_a += 1.0;
                        continue;
                    }

                    // Rounded porcelain-white squircle tile (centered slightly up-left to balance status dot)
                    let sdf = rounded_box_sdf(px, py, 15.0, 15.0, 13.5, 6.2);
                    if sdf <= 0.0 {
                        // Map tile coordinates into canonical 120x120 Prism Facet SVG space
                        let ux = 60.0 + (px - 15.0) * inv_scale;
                        let uy = 60.0 + (py - 15.0) * inv_scale;

                        let rgb = if point_in_convex_quad(ux, uy, INNER_FACET) {
                            let t = (uy - 41.0) / 33.0;
                            lerp_rgb((255.0, 255.0, 255.0), (219.0, 234.0, 254.0), t)
                        } else if point_in_convex_quad(ux, uy, TOP_FACET) {
                            let t = (uy - 21.0) / 36.0;
                            lerp_rgb((103.0, 232.0, 249.0), (56.0, 189.0, 248.0), t)
                        } else if point_in_convex_quad(ux, uy, LEFT_FACET) {
                            let t = (uy - 41.0) / 54.0;
                            lerp_rgb((59.0, 130.0, 246.0), (29.0, 78.0, 216.0), t)
                        } else if point_in_convex_quad(ux, uy, RIGHT_FACET) {
                            let t = (uy - 41.0) / 54.0;
                            lerp_rgb((129.0, 140.0, 248.0), (67.0, 56.0, 202.0), t)
                        } else if sdf > -1.0 {
                            (216.0, 225.0, 240.0) // #D8E1F0 hairline border
                        } else {
                            let t = ((py - 1.5) / 27.0).clamp(0.0, 1.0);
                            lerp_rgb((255.0, 255.0, 255.0), (235.0, 240.0, 250.0), t)
                        };

                        acc_r += rgb.0;
                        acc_g += rgb.1;
                        acc_b += rgb.2;
                        acc_a += 1.0;
                    }
                }
            }

            let idx = (y * size + x) * 4;
            if acc_a > 0.0 {
                let coverage = (acc_a * inv_samples).clamp(0.0, 1.0);
                rgba[idx] = (acc_r / acc_a).round().clamp(0.0, 255.0) as u8;
                rgba[idx + 1] = (acc_g / acc_a).round().clamp(0.0, 255.0) as u8;
                rgba[idx + 2] = (acc_b / acc_a).round().clamp(0.0, 255.0) as u8;
                rgba[idx + 3] = (coverage * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    rgba
}

pub fn build_file_drop_dispatch_js(paths: &[String]) -> String {
    let payload = serde_json::json!({ "paths": paths });
    let serialized = serde_json::to_string(&payload).unwrap_or_else(|_| "{\"paths\":[]}".into());
    format!(
        "window.dispatchEvent(new CustomEvent('nous:file-drop', {{ detail: {} }}));",
        serialized
    )
}

pub fn build_drag_hover_dispatch_js(active: bool) -> String {
    let payload = serde_json::json!({ "active": active });
    let serialized =
        serde_json::to_string(&payload).unwrap_or_else(|_| "{\"active\":false}".into());
    format!(
        "window.dispatchEvent(new CustomEvent('nous:drag-hover', {{ detail: {} }}));",
        serialized
    )
}

/// Records a window's fullscreen boolean state and returns `Some(is_fullscreen)` ONLY when the
/// state changed relative to the previously observed value (defaulting to `false` for new windows),
/// avoiding noisy duplicate emissions on ordinary `WindowEvent::Resized` ticks.
pub fn record_window_fullscreen_transition(
    states: &mut HashMap<String, bool>,
    label: &str,
    is_fullscreen: bool,
) -> Option<bool> {
    let prev = states.insert(label.to_string(), is_fullscreen).unwrap_or(false);
    if prev != is_fullscreen {
        Some(is_fullscreen)
    } else {
        None
    }
}

/// Builds the browser-side CustomEvent dispatch snippet for `"nous://fullscreen-changed"`.
pub fn build_fullscreen_changed_dispatch_js(is_fullscreen: bool) -> String {
    let payload = serde_json::json!({ "isFullscreen": is_fullscreen });
    let serialized =
        serde_json::to_string(&payload).unwrap_or_else(|_| "{\"isFullscreen\":false}".into());
    format!(
        "window.dispatchEvent(new CustomEvent('{}', {{ detail: {} }}));",
        FULLSCREEN_CHANGED_EVENT, serialized
    )
}

pub fn build_profile_switch_dispatch_js(profile: &str, hub_url: &str) -> String {
    let payload = serde_json::json!({ "profile": profile, "hubUrl": hub_url });
    let serialized = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into());
    format!(
        "window.dispatchEvent(new CustomEvent('nous:switch-profile', {{ detail: {} }}));",
        serialized
    )
}

pub fn build_check_updates_dispatch_js() -> String {
    "window.dispatchEvent(new CustomEvent('nous:check-updates', { detail: { manual: true } }));"
        .to_string()
}

pub fn build_native_action_dispatch_js(action: &str) -> String {
    let payload = serde_json::json!({ "action": action });
    let serialized = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into());
    format!(
        "window.dispatchEvent(new CustomEvent('nous:native-action', {{ detail: {} }}));",
        serialized
    )
}

pub fn build_update_progress_dispatch_js(payload: &Value) -> String {
    let serialized = serde_json::to_string(payload).unwrap_or_else(|_| "{}".into());
    format!(
        "window.dispatchEvent(new CustomEvent('nous:update-progress', {{ detail: {} }}));",
        serialized
    )
}

pub fn build_zoom_changed_dispatch_js(factor: f64) -> String {
    let payload = serde_json::json!({ "factor": factor });
    let serialized = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into());
    format!(
        "window.dispatchEvent(new CustomEvent('{}', {{ detail: {} }}));",
        ZOOM_CHANGED_EVENT, serialized
    )
}

pub fn build_always_on_top_changed_dispatch_js(always_on_top: bool) -> String {
    let payload = serde_json::json!({ "alwaysOnTop": always_on_top });
    let serialized = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into());
    format!(
        "window.dispatchEvent(new CustomEvent('{}', {{ detail: {} }}));",
        ALWAYS_ON_TOP_CHANGED_EVENT, serialized
    )
}

fn cancel_pending_main_window_hide(app: &AppHandle) {
    if let Some(state) = app.try_state::<DesktopState>() {
        state.hide_seq.fetch_add(1, Ordering::SeqCst);
    }
}

fn hide_main_window_safely(app: &AppHandle, win: &Window) {
    hide_web_preview_webview_for_host(app, win.label());
    #[cfg(target_os = "macos")]
    {
        let is_fullscreen = win.is_fullscreen().unwrap_or(false);
        if plan_main_window_hide(std::env::consts::OS, is_fullscreen)
            == MainWindowHidePlan::ExitFullscreenThenDeferHide
        {
            let seq = app
                .try_state::<DesktopState>()
                .map(|s| s.hide_seq.fetch_add(1, Ordering::SeqCst) + 1)
                .unwrap_or(1);
            let _ = win.set_fullscreen(false);

            let app_handle = app.clone();
            let label = win.label().to_string();
            std::thread::spawn(move || {
                let started = std::time::Instant::now();
                loop {
                    std::thread::sleep(Duration::from_millis(FULLSCREEN_EXIT_POLL_INTERVAL_MS));
                    let (current_seq, is_quitting) = app_handle
                        .try_state::<DesktopState>()
                        .map(|s| {
                            (
                                s.hide_seq.load(Ordering::SeqCst),
                                s.is_quitting.load(Ordering::SeqCst),
                            )
                        })
                        .unwrap_or((seq, false));
                    let still_fullscreen = app_handle
                        .get_window(&label)
                        .map(|w| w.is_fullscreen().unwrap_or(true))
                        .unwrap_or(true);
                    let elapsed_ms = started.elapsed().as_millis() as u64;

                    match evaluate_deferred_hide_poll(
                        seq,
                        current_seq,
                        is_quitting,
                        still_fullscreen,
                        elapsed_ms,
                    ) {
                        DeferredHidePollAction::ContinuePolling => continue,
                        DeferredHidePollAction::Abort => return,
                        DeferredHidePollAction::ReadyToSettleAndHide => break,
                    }
                }

                std::thread::sleep(Duration::from_millis(FULLSCREEN_SPACE_SETTLE_DELAY_MS));
                let app_for_main = app_handle.clone();
                let label_for_main = label.clone();
                let _ = app_handle.run_on_main_thread(move || {
                    let (current_seq, is_quitting) = app_for_main
                        .try_state::<DesktopState>()
                        .map(|s| {
                            (
                                s.hide_seq.load(Ordering::SeqCst),
                                s.is_quitting.load(Ordering::SeqCst),
                            )
                        })
                        .unwrap_or((seq, false));
                    if let Some(target_win) = app_for_main.get_window(&label_for_main) {
                        let still_fullscreen = target_win.is_fullscreen().unwrap_or(true);
                        if should_commit_deferred_hide(
                            seq,
                            current_seq,
                            is_quitting,
                            still_fullscreen,
                        ) {
                            let _ = target_win.hide();
                        }
                    }
                });
            });
            return;
        }
    }

    let _ = win.hide();
}

fn focus_window_and_webview(app: &AppHandle, win: &Window) {
    cancel_pending_main_window_hide(app);
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
    if let Some(webview) = app.get_webview(win.label()) {
        let _ = webview.set_focus();
    }
}

fn focus_main_window(app: &AppHandle) {
    cancel_pending_main_window_hide(app);
    if let Some(win) = app.get_window("main") {
        focus_window_and_webview(app, &win);
    }
}

fn resolve_focused_or_main_cockpit_label(app: &AppHandle) -> Option<String> {
    let windows: Vec<(String, bool)> = app
        .windows()
        .into_iter()
        .map(|(label, win)| (label, win.is_focused().unwrap_or(false)))
        .collect();
    select_target_cockpit_label(windows.iter().map(|(label, focused)| (label.as_str(), *focused)))
}

fn emit_native_action_to_main(app: &AppHandle, action: &str) {
    focus_main_window(app);
    if let Some(webview) = app.get_webview("main") {
        let js = build_native_action_dispatch_js(action);
        let _ = webview.eval(&js);
    }
}

fn emit_native_action_to_focused_cockpit(app: &AppHandle, action: &str) {
    let target_label =
        resolve_focused_or_main_cockpit_label(app).unwrap_or_else(|| "main".to_string());
    if target_label == "main" {
        // Focus main only if it is hidden/unfocused; never yank focus away from a pop-out window.
        let main_already_focused = app
            .get_window("main")
            .is_some_and(|w| w.is_focused().unwrap_or(false));
        if !main_already_focused {
            focus_main_window(app);
        }
    }
    if let Some(webview) = app.get_webview(&target_label) {
        let js = build_native_action_dispatch_js(action);
        let _ = webview.eval(&js);
    }
}

fn apply_zoom_menu_action(app: &AppHandle, delta: Option<f64>) {
    let target_label =
        resolve_focused_or_main_cockpit_label(app).unwrap_or_else(|| "main".to_string());
    let next_factor = app
        .try_state::<DesktopState>()
        .and_then(|state| {
            state.zoom_by_window.lock().ok().map(|mut map| {
                let current = map
                    .get(&target_label)
                    .copied()
                    .unwrap_or(WEBVIEW_ZOOM_DEFAULT);
                let next = match delta {
                    Some(d) => step_webview_zoom_factor(current, d),
                    None => WEBVIEW_ZOOM_DEFAULT,
                };
                map.insert(target_label.clone(), next);
                next
            })
        })
        .unwrap_or_else(|| match delta {
            Some(d) => step_webview_zoom_factor(WEBVIEW_ZOOM_DEFAULT, d),
            None => WEBVIEW_ZOOM_DEFAULT,
        });
    if let Some(webview) = app.get_webview(&target_label) {
        if webview.set_zoom(next_factor).is_ok() {
            let _ = webview.eval(&build_zoom_changed_dispatch_js(next_factor));
        }
    }
}

fn sync_always_on_top_menu_checkmark(app: &AppHandle, checked: bool) {
    if let Some(state) = app.try_state::<DesktopState>() {
        if let Ok(guard) = state.menu_always_on_top_item.lock() {
            if let Some(ref item) = *guard {
                let _ = item.set_checked(checked);
            }
        }
    }
}

fn toggle_always_on_top_menu_action(app: &AppHandle) {
    let target_label =
        resolve_focused_or_main_cockpit_label(app).unwrap_or_else(|| "main".to_string());
    if let Some(win) = app.get_window(&target_label) {
        let current = win.is_always_on_top().unwrap_or(false);
        let desired = !current;
        if win.set_always_on_top(desired).is_ok() {
            let actual = win.is_always_on_top().unwrap_or(desired);
            sync_always_on_top_menu_checkmark(app, actual);
            if let Some(webview) = app.get_webview(&target_label) {
                let _ = webview.eval(&build_always_on_top_changed_dispatch_js(actual));
            }
        }
    }
}

fn dispatch_validated_hash_route(app: &AppHandle, hash_route: &str) -> bool {
    let Ok(clean_route) = validate_popout_hash_route(hash_route) else {
        return false;
    };
    let Ok(js) = build_navigate_route_dispatch_js(&clean_route) else {
        return false;
    };
    if let Some(state) = app.try_state::<DesktopState>() {
        let _ = store_pending_deep_link(&state.pending_deep_link, &clean_route);
    }
    focus_main_window(app);
    let payload = serde_json::json!({ "hashRoute": clean_route });
    let _ = app.emit_to(
        tauri::EventTarget::webview("main"),
        NAVIGATE_ROUTE_EVENT,
        payload,
    );
    if let Some(webview) = app.get_webview("main") {
        let _ = webview.eval(&js);
        return true;
    }
    false
}

fn clamp_window_to_monitor_work_area(win: &Window) {
    if win.is_maximized().unwrap_or(false) {
        return;
    }
    let monitor = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };

    let scale = monitor.scale_factor().max(0.5);
    let work = monitor.work_area();
    let work_w = work.size.width as f64 / scale;
    let work_h = work.size.height as f64 / scale;

    let inner_phys = win.inner_size().ok().map(|s| (s.width, s.height));
    let outer_phys = win.outer_size().ok().map(|s| (s.width, s.height));

    let (cur_w, cur_h) = inner_phys
        .map(|(w, h)| (w as f64 / scale, h as f64 / scale))
        .unwrap_or((DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT));

    let default_frameless = desktop_chrome_flags_for_os(std::env::consts::OS).custom_titlebar;
    let frameless = win
        .is_decorated()
        .map(|decorated| !decorated)
        .unwrap_or(default_frameless);
    let fallback_chrome =
        default_fallback_chrome_logical_for_os_with_mode(std::env::consts::OS, frameless);
    let (chrome_w, chrome_h) =
        compute_non_client_chrome_logical(outer_phys, inner_phys, scale, fallback_chrome);

    let (clamped_w, clamped_h) = clamp_window_size_to_work_area_with_chrome(
        cur_w,
        cur_h,
        work_w,
        work_h,
        MIN_WINDOW_WIDTH,
        MIN_WINDOW_HEIGHT,
        chrome_w,
        chrome_h,
    );

    let size_exceeds = cur_w > clamped_w + 1.0 || cur_h > clamped_h + 1.0;

    let cur_outer_w_phys = ((cur_w + chrome_w) * scale).ceil().max(1.0) as u32;
    let cur_outer_h_phys = ((cur_h + chrome_h) * scale).ceil().max(1.0) as u32;
    let (eff_outer_w_phys, eff_outer_h_phys) = if size_exceeds {
        (
            ((clamped_w + chrome_w) * scale).ceil().max(1.0) as u32,
            ((clamped_h + chrome_h) * scale).ceil().max(1.0) as u32,
        )
    } else if let Some((ow, oh)) = outer_phys {
        (ow.max(cur_outer_w_phys), oh.max(cur_outer_h_phys))
    } else {
        (cur_outer_w_phys, cur_outer_h_phys)
    };

    let edge_tol_logical = default_bounds_overflow_tolerance_logical_for_os(std::env::consts::OS);
    let edge_tol_phys = (edge_tol_logical * scale).ceil().max(0.0) as i32;

    let bounds_overflow = match win.outer_position() {
        Ok(pos) => window_bounds_overflow_work_area(
            pos.x,
            pos.y,
            eff_outer_w_phys,
            eff_outer_h_phys,
            work.position.x,
            work.position.y,
            work.size.width,
            work.size.height,
            edge_tol_phys,
        ),
        _ => false,
    };

    if size_exceeds {
        if clamped_w < MIN_WINDOW_WIDTH || clamped_h < MIN_WINDOW_HEIGHT {
            let _ = win.set_min_size(Some(LogicalSize::new(
                clamped_w.min(MIN_WINDOW_WIDTH),
                clamped_h.min(MIN_WINDOW_HEIGHT),
            )));
        }
        let _ = win.set_size(LogicalSize::new(clamped_w, clamped_h));
        let (target_x, target_y) = center_position_in_work_area(
            work.position.x,
            work.position.y,
            work.size.width,
            work.size.height,
            eff_outer_w_phys,
            eff_outer_h_phys,
        );
        let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
    } else if bounds_overflow {
        let (target_x, target_y) = center_position_in_work_area(
            work.position.x,
            work.position.y,
            work.size.width,
            work.size.height,
            eff_outer_w_phys,
            eff_outer_h_phys,
        );
        let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
    }
}

/// Sanitizes a host machine name (stripping control chars/whitespace and bounding length).
pub fn sanitize_hostname(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control() && !c.is_whitespace() && *c != '/' && *c != '\\')
        .take(255)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn resolve_local_hostname() -> Option<String> {
    static CACHED_HOSTNAME: OnceLock<Option<String>> = OnceLock::new();
    CACHED_HOSTNAME
        .get_or_init(|| {
            for key in ["HOSTNAME", "COMPUTERNAME"] {
                if let Ok(val) = std::env::var(key) {
                    if let Some(clean) = sanitize_hostname(&val) {
                        return Some(clean);
                    }
                }
            }
            #[cfg(target_os = "linux")]
            if let Ok(raw) = fs::read_to_string("/etc/hostname") {
                if let Some(clean) = sanitize_hostname(&raw) {
                    return Some(clean);
                }
            }
            #[cfg(unix)]
            let cmd_bin = if Path::new("/bin/hostname").is_file() {
                "/bin/hostname"
            } else {
                "hostname"
            };
            #[cfg(windows)]
            let cmd_bin = "hostname";

            std::process::Command::new(cmd_bin)
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
                .ok()
                .filter(|out| out.status.success())
                .and_then(|out| String::from_utf8(out.stdout).ok())
                .and_then(|raw| sanitize_hostname(&raw))
        })
        .clone()
}

pub fn normalize_open_file_app(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "vscode" => Ok("vscode"),
        "default" => Ok("default"),
        other => Err(format!(
            "Unsupported external app: '{}' (expected 'vscode' or 'default')",
            other
        )),
    }
}

const DANGEROUS_DEFAULT_OPEN_EXTENSIONS: &[&str] = &[
    "exe", "bat", "cmd", "ps1", "vbs", "vbe", "js", "jse", "wsf", "hta", "lnk", "scr", "msi",
    "msp", "com", "pif", "command", "dmg", "pkg", "app", "action", "workflow", "desktop",
    "appimage", "sh",
];

const DANGEROUS_BUNDLE_EXTENSIONS: &[&str] = &["app", "action", "workflow"];

fn extract_normalized_extension(name: &str) -> Option<String> {
    let trimmed = name.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let (_, ext) = trimmed.rsplit_once('.')?;
    if ext.is_empty() {
        return None;
    }
    Some(ext.to_ascii_lowercase())
}

fn component_has_dangerous_extension(component: &str, allow_list: &[&str]) -> Option<String> {
    if let Some(ext) = extract_normalized_extension(component) {
        if allow_list.contains(&ext.as_str()) {
            return Some(ext);
        }
    }
    // Also guard against Windows NTFS Alternate Data Streams (e.g. `payload.exe:Zone.Identifier`)
    if let Some((before_colon, _)) = component.split_once(':') {
        if let Some(ext) = extract_normalized_extension(before_colon) {
            if allow_list.contains(&ext.as_str()) {
                return Some(ext);
            }
        }
    }
    None
}

/// Returns `true` when `ext` matches a dangerous executable, script, or installer extension
/// (case-insensitive, tolerant of leading/trailing dots and whitespace).
pub fn is_dangerous_executable_extension(ext: &str) -> bool {
    let clean = ext
        .trim()
        .trim_start_matches('.')
        .trim_end_matches(|c: char| c == '.' || c.is_whitespace())
        .to_ascii_lowercase();
    !clean.is_empty() && DANGEROUS_DEFAULT_OPEN_EXTENSIONS.contains(&clean.as_str())
}

/// Rejects opening dangerous executable/script/installer targets (including trailing-dot/space
/// bypasses, double extensions, NTFS ADS suffixes, and paths inside `.app`/`.action`/`.workflow`
/// bundles) when `normalized_app == "default"`. Editor apps (e.g. `"vscode"`) remain permitted.
pub fn ensure_safe_default_open_target(path: &Path, normalized_app: &str) -> Result<(), String> {
    if normalized_app != "default" {
        return Ok(());
    }
    let raw = path.to_string_lossy();
    let segments: Vec<&str> = raw.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
    if let Some((last, ancestors)) = segments.split_last() {
        for ancestor in ancestors {
            if let Some(ext) =
                component_has_dangerous_extension(ancestor, DANGEROUS_BUNDLE_EXTENSIONS)
            {
                return Err(format!(
                    "Refused to open file inside executable '.{}' bundle with the OS default application (open in VS Code or an editor instead)",
                    ext
                ));
            }
        }
        if let Some(ext) =
            component_has_dangerous_extension(last, DANGEROUS_DEFAULT_OPEN_EXTENSIONS)
        {
            return Err(format!(
                "Refused to open executable or script file ('.{}') with the OS default application (open in VS Code or an editor instead)",
                ext
            ));
        }
    }
    Ok(())
}

/// Strips the Windows Win32 verbatim path prefix produced by `fs::canonicalize`:
/// - `\\?\UNC\server\share\path` -> `\\server\share\path`
/// - `\\?\C:\path` -> `C:\path`
/// Leaves regular paths and standard UNC paths unchanged.
pub fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if rest.len() >= 4 && rest[..4].eq_ignore_ascii_case(r"UNC\") {
            return format!(r"\\{}", &rest[4..]);
        }
        return rest.to_string();
    }
    raw.to_string()
}

/// Strictly sanitizes a remote node ID into a single safe directory component (no path traversal).
pub fn sanitize_remote_preview_node_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(64));
    for ch in raw.trim().chars() {
        if out.len() >= 64 {
            break;
        }
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let collapsed = out.replace("..", "_");
    let trimmed = collapsed.trim_matches(|c: char| c == '.' || c == '_');
    if trimmed.is_empty() {
        "remote-node".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Strictly sanitizes a remote filename into a safe basename with zero path separators,
/// traversal segments, control bytes, or Windows-disallowed characters.
pub fn sanitize_remote_preview_filename(raw: &str) -> String {
    let leaf = raw
        .trim()
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or("")
        .trim();
    let mut cleaned = String::with_capacity(leaf.len().min(128));
    for ch in leaf.chars() {
        if ch.is_control()
            || matches!(ch, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*')
        {
            cleaned.push('_');
        } else {
            cleaned.push(ch);
        }
    }
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "_");
    }
    let trimmed = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    if trimmed.is_empty() || trimmed.chars().all(|c| c == '_') {
        return "preview-file".to_string();
    }
    const MAX_FILENAME_CHARS: usize = 120;
    if trimmed.chars().count() <= MAX_FILENAME_CHARS {
        return trimmed.to_string();
    }
    // Preserve file extension when truncating long filenames
    if let Some((stem, ext)) = trimmed.rsplit_once('.') {
        if !stem.is_empty() && !ext.is_empty() && ext.chars().count() <= 16 {
            let max_stem = MAX_FILENAME_CHARS.saturating_sub(ext.chars().count() + 1);
            let short_stem: String = stem.chars().take(max_stem.max(1)).collect();
            return format!("{}.{}", short_stem, ext);
        }
    }
    trimmed.chars().take(MAX_FILENAME_CHARS).collect()
}

/// Computes the relative path `remote-preview/<safe_node_id>/<sha256_prefix_8>-<safe_filename>`.
pub fn build_remote_preview_relative_path(
    node_id: &str,
    remote_path: &str,
    filename: &str,
) -> PathBuf {
    let safe_node = sanitize_remote_preview_node_id(node_id);
    let safe_name = sanitize_remote_preview_filename(filename);
    let digest = compute_sha256_hex(remote_path.trim().as_bytes());
    let prefix = &digest[..8];
    PathBuf::from("remote-preview")
        .join(safe_node)
        .join(format!("{}-{}", prefix, safe_name))
}

/// Decodes a base64 remote preview payload enforcing the strict 25 MiB decoded byte cap.
pub fn decode_remote_preview_base64(content_base64: &str) -> Result<Vec<u8>, String> {
    let trimmed = content_base64.trim();
    let max_encoded_len = ((MAX_REMOTE_PREVIEW_FILE_BYTES + 2) / 3) * 4 + 16;
    if trimmed.len() > max_encoded_len {
        return Err("Remote preview file exceeds 25 MiB limit".to_string());
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| format!("Invalid base64 payload for remote preview file: {}", e))?;
    if decoded.len() > MAX_REMOTE_PREVIEW_FILE_BYTES {
        return Err(format!(
            "Remote preview file exceeds 25 MiB limit ({} bytes)",
            decoded.len()
        ));
    }
    Ok(decoded)
}

/// Writes a decoded remote preview copy strictly inside `<cache_root>/remote-preview/<safe_node_id>/`.
pub fn write_remote_preview_file_in(
    cache_root: &Path,
    node_id: &str,
    remote_path: &str,
    filename: &str,
    content_base64: &str,
) -> Result<PathBuf, String> {
    let bytes = decode_remote_preview_base64(content_base64)?;
    let rel = build_remote_preview_relative_path(node_id, remote_path, filename);
    let preview_root = cache_root.join("remote-preview");
    fs::create_dir_all(&preview_root)
        .map_err(|e| format!("Failed to create remote-preview cache directory: {}", e))?;
    let target = cache_root.join(&rel);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create remote-preview node cache directory: {}", e))?;
    }
    fs::write(&target, &bytes)
        .map_err(|e| format!("Failed to write remote preview copy: {}", e))?;

    let canon_root = fs::canonicalize(&preview_root)
        .map_err(|e| format!("Failed to canonicalize remote-preview root: {}", e))?;
    let canon_target = fs::canonicalize(&target)
        .map_err(|e| format!("Failed to canonicalize remote preview file: {}", e))?;
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        let _ = fs::remove_file(&target);
        return Err("Refused to write remote preview file outside cache root".to_string());
    }
    Ok(canon_target)
}

/// Builds argv entries for launching VS Code with optional `--goto path:line(:column)`.
pub fn build_vscode_goto_args(
    path: &str,
    line: Option<u32>,
    column: Option<u32>,
) -> Vec<String> {
    if let Some(l) = line.filter(|&n| n >= 1) {
        let target = match column.filter(|&c| c >= 1) {
            Some(c) => format!("{}:{}:{}", path, l, c),
            None => format!("{}:{}", path, l),
        };
        vec!["--goto".to_string(), target]
    } else {
        vec![path.to_string()]
    }
}

fn find_local_executable_on_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_local_vscode_command() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        if let Some(on_path) = find_local_executable_on_path("code") {
            return Some(on_path);
        }
        let mut candidates = vec![
            PathBuf::from("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
            PathBuf::from("/opt/homebrew/bin/code"),
            PathBuf::from("/usr/local/bin/code"),
        ];
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                candidates.push(
                    PathBuf::from(trimmed)
                        .join("Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
                );
            }
        }
        return candidates.into_iter().find(|p| p.is_file());
    }
    #[cfg(target_os = "windows")]
    {
        let mut candidates = Vec::new();
        for env_key in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Ok(base) = std::env::var(env_key) {
                let trimmed = base.trim();
                if !trimmed.is_empty() {
                    if env_key == "LOCALAPPDATA" {
                        candidates.push(
                            PathBuf::from(trimmed)
                                .join("Programs")
                                .join("Microsoft VS Code")
                                .join("Code.exe"),
                        );
                    } else {
                        candidates.push(
                            PathBuf::from(trimmed)
                                .join("Microsoft VS Code")
                                .join("Code.exe"),
                        );
                    }
                }
            }
        }
        if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
            return Some(found);
        }
        return find_local_executable_on_path("Code.exe")
            .or_else(|| find_local_executable_on_path("code.cmd"))
            .or_else(|| find_local_executable_on_path("code"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(on_path) = find_local_executable_on_path("code") {
            return Some(on_path);
        }
        [
            PathBuf::from("/usr/bin/code"),
            PathBuf::from("/usr/local/bin/code"),
            PathBuf::from("/snap/bin/code"),
        ]
        .into_iter()
        .find(|p| p.is_file())
    }
}

fn launch_local_file_in_app_blocking(
    raw_path: &Path,
    app: &str,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<LocalFileOpenResult, String> {
    let normalized_app = normalize_open_file_app(app)?;
    ensure_safe_default_open_target(raw_path, normalized_app)?;
    let meta = match fs::metadata(raw_path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(LocalFileOpenResult {
                ok: false,
                opened: false,
                path: raw_path.to_string_lossy().into_owned(),
                app: normalized_app.to_string(),
                command: None,
                reason: Some("FILE_NOT_FOUND".to_string()),
                message: Some(format!("本机未找到文件：{}", raw_path.display())),
            });
        }
        Err(err) => {
            return Err(format!("无法检查本地文件 {}: {}", raw_path.display(), err));
        }
    };
    if !meta.is_file() {
        return Err(format!("目标路径不是常规文件：{}", raw_path.display()));
    }

    let resolved_path = fs::canonicalize(raw_path).unwrap_or_else(|_| raw_path.to_path_buf());
    ensure_safe_default_open_target(&resolved_path, normalized_app)?;
    let raw_path_str = resolved_path.to_string_lossy();
    #[cfg(target_os = "windows")]
    let path_str = strip_windows_verbatim_prefix(&raw_path_str);
    #[cfg(not(target_os = "windows"))]
    let path_str = raw_path_str.into_owned();

    let (cmd_program, cmd_args): (PathBuf, Vec<String>) = if normalized_app == "vscode" {
        if let Some(code_exe) = resolve_local_vscode_command() {
            (code_exe, build_vscode_goto_args(&path_str, line, column))
        } else {
            #[cfg(target_os = "macos")]
            {
                let open_bin = if Path::new("/usr/bin/open").is_file() {
                    PathBuf::from("/usr/bin/open")
                } else {
                    find_local_executable_on_path("open").unwrap_or_else(|| PathBuf::from("open"))
                };
                (
                    open_bin,
                    vec![
                        "-a".to_string(),
                        "Visual Studio Code".to_string(),
                        path_str.clone(),
                    ],
                )
            }
            #[cfg(not(target_os = "macos"))]
            {
                return Ok(LocalFileOpenResult {
                    ok: false,
                    opened: false,
                    path: path_str,
                    app: normalized_app.to_string(),
                    command: None,
                    reason: Some("APP_NOT_FOUND".to_string()),
                    message: Some("未在本机找到 VS Code（code CLI），请先安装或使用系统默认应用打开".to_string()),
                });
            }
        }
    } else {
        #[cfg(target_os = "macos")]
        {
            let open_bin = if Path::new("/usr/bin/open").is_file() {
                PathBuf::from("/usr/bin/open")
            } else {
                find_local_executable_on_path("open").unwrap_or_else(|| PathBuf::from("open"))
            };
            (open_bin, vec![path_str.clone()])
        }
        #[cfg(target_os = "windows")]
        {
            (
                PathBuf::from("rundll32.exe"),
                vec!["url.dll,FileProtocolHandler".to_string(), path_str.clone()],
            )
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let Some(xdg_open) = find_local_executable_on_path("xdg-open").or_else(|| {
                let p = PathBuf::from("/usr/bin/xdg-open");
                p.is_file().then_some(p)
            }) else {
                return Ok(LocalFileOpenResult {
                    ok: false,
                    opened: false,
                    path: path_str,
                    app: normalized_app.to_string(),
                    command: None,
                    reason: Some("APP_NOT_FOUND".to_string()),
                    message: Some("未在本机找到 xdg-open，请复制路径手动打开".to_string()),
                });
            };
            (xdg_open, vec![path_str.clone()])
        }
    };

    let cmd_display = cmd_program.to_string_lossy().into_owned();
    let mut command = std::process::Command::new(&cmd_program);
    command
        .args(&cmd_args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());

    match command.spawn() {
        Ok(child) => {
            reap_spawned_child_in_background(child);
            Ok(LocalFileOpenResult {
                ok: true,
                opened: true,
                path: path_str,
                app: normalized_app.to_string(),
                command: Some(cmd_display),
                reason: None,
                message: None,
            })
        }
        Err(err) => Ok(LocalFileOpenResult {
            ok: false,
            opened: false,
            path: path_str,
            app: normalized_app.to_string(),
            command: Some(cmd_display),
            reason: Some("SPAWN_FAILED".to_string()),
            message: Some(format!("启动本地应用失败：{}", err)),
        }),
    }
}

/// Reaps a detached launcher child process on a background thread so finished
/// `open` / `xdg-open` / `code` processes never accumulate as `<defunct>` zombies.
fn reap_spawned_child_in_background(mut child: std::process::Child) {
    let _ = std::thread::Builder::new()
        .name("nous-child-reaper".to_string())
        .spawn(move || {
            let _ = child.wait();
        });
}

#[tauri::command]
fn get_desktop_info(
    caller: Webview,
    window: Window,
    state: State<'_, DesktopState>,
) -> Result<DesktopRuntimeInfo, String> {
    ensure_trusted_cockpit_caller(caller.label(), "get_desktop_info")?;
    let profile = state
        .profile
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "work".to_string());
    let hub_url = state
        .hub_url
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| resolve_profile_hub_url(&profile));

    let updater_endpoint = std::env::var("NOUS_UPDATER_ENDPOINT")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let available_profiles = discover_local_profiles_in(resolve_profiles_root_dir().as_deref());
    let chrome_flags = desktop_chrome_flags_for_os(std::env::consts::OS);
    let mac_vibrancy = chrome_flags.mac_vibrancy_supported
        && state.mac_vibrancy_active.load(Ordering::SeqCst);
    let is_fullscreen = window.is_fullscreen().unwrap_or(false);
    if let Ok(mut map) = state.fullscreen_by_window.lock() {
        map.insert(window.label().to_string(), is_fullscreen);
    }

    Ok(DesktopRuntimeInfo {
        platform: std::env::consts::OS.to_string(),
        hostname: resolve_local_hostname(),
        profile,
        tauri_version: env!("CARGO_PKG_VERSION").to_string(),
        hub_url,
        updater_endpoint,
        available_profiles,
        overlay_titlebar: chrome_flags.overlay_titlebar,
        custom_titlebar: chrome_flags.custom_titlebar,
        mac_vibrancy,
        is_fullscreen,
        is_secondary_window: !is_primary_window_label(window.label()),
    })
}

#[tauri::command]
fn get_window_fullscreen_state(caller: Webview, window: Window) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "get_window_fullscreen_state")?;
    Ok(window.is_fullscreen().unwrap_or(false))
}

#[tauri::command]
fn window_minimize(caller: Webview, window: Window) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "window_minimize")?;
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(caller: Webview, window: Window) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "window_toggle_maximize")?;
    let currently_maximized = window.is_maximized().map_err(|e| e.to_string())?;
    if currently_maximized {
        window.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn window_close(app: AppHandle, caller: Webview, window: Window) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "window_close")?;
    // Spotlight HUD hides instead of destroying so subsequent summons stay < 50ms.
    if window.label() == SPOTLIGHT_WINDOW_LABEL {
        let _ = window.hide();
        return Ok(());
    }
    // Secondary pop-out windows always close cleanly without hiding to tray or quitting the app.
    if window.label() != "main" {
        close_web_preview_webview_for_host(&app, window.label());
        return window.close().map_err(|e| e.to_string());
    }
    hide_web_preview_webview_for_host(&app, "main");
    let (quitting, test_instance_active) = app
        .try_state::<DesktopState>()
        .map(|s| (s.is_quitting.load(Ordering::SeqCst), s.test_instance))
        .unwrap_or((false, false));
    let quit_on_close = should_quit_on_close(
        test_instance_active,
        std::env::var(ENV_NOUS_QUIT_ON_CLOSE).ok().as_deref(),
    );
    if !quitting && !quit_on_close {
        hide_main_window_safely(&app, &window);
        Ok(())
    } else {
        close_web_preview_webview_for_host(&app, "main");
        window.close().map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn window_is_maximized(caller: Webview, window: Window) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "window_is_maximized")?;
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_start_dragging(caller: Webview, window: Window) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "window_start_dragging")?;
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn set_window_always_on_top(
    app: AppHandle,
    caller: Webview,
    window: Window,
    always_on_top: bool,
) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_window_always_on_top")?;
    window
        .set_always_on_top(always_on_top)
        .map_err(|e| e.to_string())?;
    let actual = window.is_always_on_top().unwrap_or(always_on_top);
    sync_always_on_top_menu_checkmark(&app, actual);
    Ok(actual)
}

#[tauri::command]
fn get_window_always_on_top(caller: Webview, window: Window) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "get_window_always_on_top")?;
    window.is_always_on_top().map_err(|e| e.to_string())
}

fn open_external_url_rate_limited(app: &AppHandle, url: &Url) {
    if !is_allowed_external_url(url.as_str()) {
        return;
    }
    let allowed = app
        .try_state::<DesktopState>()
        .is_some_and(|state| state.new_window_rate_limiter.check_and_record());
    if !allowed {
        return;
    }
    let _ = app.opener().open_url(url.as_str(), None::<&str>);
}

fn handle_cockpit_new_window(app: &AppHandle, url: &Url) -> NewWindowResponse<tauri::Wry> {
    open_external_url_rate_limited(app, url);
    NewWindowResponse::Deny
}

fn handle_cockpit_navigation(app: &AppHandle, url: &Url) -> bool {
    if is_internal_app_navigation_url(url) {
        return true;
    }
    // On WKWebView (macOS) and WebKitGTK (Linux), wry's navigation delegate fires
    // for both main-frame and iframe subframe loads, whereas Windows WebView2's
    // `NavigationStarting` fires for top-level frames only. Allow registered
    // `nous-visual://localhost/<token>` iframe sub-resources on non-Windows while
    // keeping `is_internal_app_navigation_url` strict against top-level navigation.
    #[cfg(not(target_os = "windows"))]
    if url.scheme() == "nous-visual" && url.host_str() == Some("localhost") {
        if let Some(token) = extract_inline_visual_token(url.path()) {
            let registered = app
                .try_state::<DesktopState>()
                .is_some_and(|s| s.inline_visuals.contains_token(&token));
            if registered {
                return true;
            }
        }
        return false;
    }
    #[cfg(not(target_os = "windows"))]
    if url.scheme() == "nous-plugin" && url.host_str() == Some("localhost") {
        if let Some(token) = extract_plugin_surface_token(url.path()) {
            let registered = app
                .try_state::<DesktopState>()
                .is_some_and(|s| s.plugin_surfaces.contains_token(&token));
            if registered {
                return true;
            }
        }
        return false;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let has_live_native_child = app
            .webviews()
            .keys()
            .any(|lbl| is_web_preview_child_webview_label(lbl));
        if app.try_state::<DesktopState>().is_some_and(|s| {
            should_allow_cockpit_web_preview_navigation(
                &s.web_preview_allowlist,
                has_live_native_child,
                url,
            )
        }) {
            return true;
        }
    }
    open_external_url_rate_limited(app, url);
    false
}

#[tauri::command]
fn open_route_window(
    app: AppHandle,
    caller: Webview,
    hash_route: String,
    title: Option<String>,
) -> Result<String, String> {
    ensure_trusted_cockpit_caller(caller.label(), "open_route_window")?;
    let validated_route = validate_popout_hash_route(&hash_route)?;
    let dedup_key = extract_popout_dedup_key(&validated_route);

    // Deduplicate session/workstream pop-out windows: focus existing live pop-out instead of spawning duplicates.
    if let Some(ref key) = dedup_key {
        if let Some(state) = app.try_state::<DesktopState>() {
            if let Some(existing_label) = state
                .popout_registry
                .find_live_label(key, |lbl| app.get_window(lbl).is_some())
            {
                if let Some(existing_win) = app.get_window(&existing_label) {
                    focus_window_and_webview(&app, &existing_win);
                    return Ok(existing_label);
                }
            }
        }
    }

    let use_hot_reloaded_bundle = app
        .try_state::<Arc<WebBundleStore>>()
        .and_then(|store| {
            store
                .active_bundle_dir()
                .and_then(|_| store.active_bundle_id())
        })
        .is_some();
    let webview_url = resolve_popout_webview_url(use_hot_reloaded_bundle, &validated_route)?;

    let label = make_popout_window_label();
    let window_title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Nous — Agent OS Cockpit")
        .to_string();

    let (test_instance, test_data_dir) = app
        .try_state::<DesktopState>()
        .map(|s| (s.test_instance, s.test_data_dir.clone()))
        .unwrap_or((false, None));

    let app_for_new_win = app.clone();
    let app_for_nav = app.clone();

    let mut builder = WebviewWindowBuilder::new(&app, &label, webview_url)
        .title(window_title)
        .inner_size(POPOUT_DEFAULT_WIDTH, POPOUT_DEFAULT_HEIGHT)
        .min_inner_size(POPOUT_MIN_WIDTH, POPOUT_MIN_HEIGHT)
        .resizable(true)
        .prevent_overflow()
        .zoom_hotkeys_enabled(false);

    if let Some(ref test_dir) = test_data_dir {
        let webview_data_dir = test_dir.join("webview-data");
        let _ = fs::create_dir_all(&webview_data_dir);
        builder = builder.data_directory(webview_data_dir);
    }

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::Position::Logical(LogicalPosition::new(
                MACOS_TRAFFIC_LIGHT_X,
                MACOS_TRAFFIC_LIGHT_Y,
            )));
        if !test_instance {
            builder = builder.transparent(true);
        }
    }

    #[cfg(target_os = "windows")]
    {
        builder = builder.decorations(false).shadow(true);
    }

    #[cfg(not(target_os = "macos"))]
    let _ = test_instance;

    let popout_win = builder
        .on_new_window(move |url, _features| handle_cockpit_new_window(&app_for_new_win, &url))
        .on_navigation(move |url| handle_cockpit_navigation(&app_for_nav, url))
        .build()
        .map_err(|e| format!("Failed to create pop-out window: {}", e))?;

    #[cfg(target_os = "macos")]
    if !test_instance {
        let _ = popout_win.set_effects(build_macos_sidebar_effects());
    }
    let _ = popout_win;

    if let Some(win) = app.get_window(&label) {
        clamp_window_to_monitor_work_area(&win);
    }

    if let Some(key) = dedup_key {
        if let Some(state) = app.try_state::<DesktopState>() {
            state.popout_registry.register(key, label.clone());
        }
    }

    Ok(label)
}

fn position_spotlight_window(app: &AppHandle, win: &tauri::WebviewWindow) {
    let monitor = app
        .get_window("main")
        .and_then(|m| m.current_monitor().ok().flatten())
        .or_else(|| win.current_monitor().ok().flatten())
        .or_else(|| win.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let scale = monitor.scale_factor().max(0.5);
    let work = monitor.work_area();
    let win_phys = win
        .outer_size()
        .map(|s| (s.width, s.height))
        .unwrap_or((
            (SPOTLIGHT_WINDOW_WIDTH * scale).round() as u32,
            (SPOTLIGHT_WINDOW_HEIGHT * scale).round() as u32,
        ));
    let (x, y) = compute_spotlight_upper_third_position(
        work.position.x,
        work.position.y,
        work.size.width,
        work.size.height,
        win_phys.0,
        win_phys.1,
    );
    let _ = win.set_position(PhysicalPosition::new(x, y));
}

fn ensure_spotlight_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(SPOTLIGHT_WINDOW_LABEL) {
        return Ok(existing);
    }

    let use_hot_reloaded_bundle = app
        .try_state::<Arc<WebBundleStore>>()
        .and_then(|store| {
            store
                .active_bundle_dir()
                .and_then(|_| store.active_bundle_id())
        })
        .is_some();
    let webview_url = resolve_popout_webview_url(use_hot_reloaded_bundle, "#/spotlight")?;

    let (test_instance, test_data_dir) = app
        .try_state::<DesktopState>()
        .map(|s| (s.test_instance, s.test_data_dir.clone()))
        .unwrap_or((false, None));

    let app_for_new_win = app.clone();
    let app_for_nav = app.clone();

    let mut builder = WebviewWindowBuilder::new(app, SPOTLIGHT_WINDOW_LABEL, webview_url)
        .title("Nous Spotlight")
        .inner_size(SPOTLIGHT_WINDOW_WIDTH, SPOTLIGHT_WINDOW_HEIGHT)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .zoom_hotkeys_enabled(false);

    if !test_instance {
        builder = builder.transparent(true);
    }
    #[cfg(target_os = "windows")]
    {
        builder = builder.shadow(true);
    }
    if let Some(ref test_dir) = test_data_dir {
        let webview_data_dir = test_dir.join("webview-data");
        let _ = fs::create_dir_all(&webview_data_dir);
        builder = builder.data_directory(webview_data_dir);
    }

    let win = builder
        .on_new_window(move |url, _features| handle_cockpit_new_window(&app_for_new_win, &url))
        .on_navigation(move |url| handle_cockpit_navigation(&app_for_nav, url))
        .build()
        .map_err(|e| format!("Failed to create Spotlight HUD window: {}", e))?;

    #[cfg(target_os = "macos")]
    if !test_instance {
        let _ = win.set_effects(build_macos_spotlight_hud_effects());
    }

    Ok(win)
}

fn show_spotlight_hud_impl(app: &AppHandle) -> Result<bool, String> {
    let win = ensure_spotlight_window(app)?;
    position_spotlight_window(app, &win);
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit_to(
        tauri::EventTarget::webview(SPOTLIGHT_WINDOW_LABEL),
        SPOTLIGHT_OPENED_EVENT,
        serde_json::json!({}),
    );
    if let Some(webview) = app.get_webview(SPOTLIGHT_WINDOW_LABEL) {
        let _ = webview.set_focus();
        let _ = webview.eval(&build_spotlight_opened_dispatch_js());
    }
    Ok(true)
}

fn hide_spotlight_hud_impl(app: &AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window(SPOTLIGHT_WINDOW_LABEL) {
        let _ = win.hide();
    }
    Ok(false)
}

fn toggle_spotlight_hud_impl(app: &AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window(SPOTLIGHT_WINDOW_LABEL) {
        let visible = win.is_visible().unwrap_or(false);
        let focused = win.is_focused().unwrap_or(false);
        if visible && focused {
            let _ = win.hide();
            return Ok(false);
        }
    }
    show_spotlight_hud_impl(app)
}

fn apply_global_shortcut_impl(
    app: &AppHandle,
    state: &DesktopState,
    shortcut: Option<String>,
    persist: bool,
) -> Result<GlobalShortcutStatus, String> {
    let normalized = match shortcut.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_global_shortcut_spec(raw)?),
        None => None,
    };

    let config_path = state
        .global_shortcut_config_path
        .lock()
        .ok()
        .and_then(|g| g.clone());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if !state.test_instance {
        let _ = app.global_shortcut().unregister_all();
    }

    let next_status = if let Some(ref clean_spec) = normalized {
        if !should_register_global_shortcut(state.test_instance, Some(clean_spec.as_str())) {
            if persist {
                if let Some(ref path) = config_path {
                    save_global_shortcut_config_to(
                        path,
                        &GlobalShortcutConfig {
                            shortcut: Some(clean_spec.clone()),
                        },
                    )?;
                }
            }
            GlobalShortcutStatus {
                shortcut: Some(clean_spec.clone()),
                active: false,
                error: None,
            }
        } else {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                let parsed = Shortcut::from_str(clean_spec)
                    .map_err(|e| format!("Invalid OS shortcut '{}': {}", clean_spec, e))?;
                match app
                    .global_shortcut()
                    .on_shortcut(parsed, |app_handle, _shortcut, event| {
                        if event.state == ShortcutState::Pressed {
                            let _ = toggle_spotlight_hud_impl(app_handle);
                        }
                    }) {
                    Ok(()) => {
                        if persist {
                            if let Some(ref path) = config_path {
                                save_global_shortcut_config_to(
                                    path,
                                    &GlobalShortcutConfig {
                                        shortcut: Some(clean_spec.clone()),
                                    },
                                )?;
                            }
                        }
                        GlobalShortcutStatus {
                            shortcut: Some(clean_spec.clone()),
                            active: true,
                            error: None,
                        }
                    }
                    Err(err) => {
                        if persist {
                            if let Some(ref path) = config_path {
                                let _ = save_global_shortcut_config_to(
                                    path,
                                    &GlobalShortcutConfig { shortcut: None },
                                );
                            }
                        }
                        GlobalShortcutStatus {
                            shortcut: Some(clean_spec.clone()),
                            active: false,
                            error: Some(format!(
                                "全局快捷键 {} 注册失败（可能被其他应用占用）：{}",
                                clean_spec, err
                            )),
                        }
                    }
                }
            }
            #[cfg(any(target_os = "android", target_os = "ios"))]
            {
                let _ = app;
                GlobalShortcutStatus {
                    shortcut: Some(clean_spec.clone()),
                    active: false,
                    error: Some("Global shortcuts are only supported on desktop platforms".to_string()),
                }
            }
        }
    } else {
        if persist {
            if let Some(ref path) = config_path {
                save_global_shortcut_config_to(path, &GlobalShortcutConfig { shortcut: None })?;
            }
        }
        GlobalShortcutStatus {
            shortcut: None,
            active: false,
            error: None,
        }
    };

    if let Ok(mut guard) = state.global_shortcut.lock() {
        *guard = next_status.clone();
    }
    Ok(next_status)
}

#[tauri::command]
fn get_global_shortcut(
    caller: Webview,
    state: State<'_, DesktopState>,
) -> Result<GlobalShortcutStatus, String> {
    ensure_trusted_cockpit_caller(caller.label(), "get_global_shortcut")?;
    let status = state
        .global_shortcut
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    Ok(status)
}

#[tauri::command]
fn set_global_shortcut(
    app: AppHandle,
    caller: Webview,
    state: State<'_, DesktopState>,
    shortcut: Option<String>,
) -> Result<GlobalShortcutStatus, String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_global_shortcut")?;
    apply_global_shortcut_impl(&app, &state, shortcut, true)
}

#[tauri::command]
fn toggle_spotlight_hud(app: AppHandle, caller: Webview) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "toggle_spotlight_hud")?;
    toggle_spotlight_hud_impl(&app)
}

#[tauri::command]
fn hide_spotlight_hud(app: AppHandle, caller: Webview) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "hide_spotlight_hud")?;
    hide_spotlight_hud_impl(&app)
}

#[tauri::command]
fn set_spotlight_pinned_or_busy(
    caller: Webview,
    state: State<'_, DesktopState>,
    pinned_or_busy: bool,
) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_spotlight_pinned_or_busy")?;
    Ok(set_spotlight_pinned_or_busy_state(
        &state.spotlight_pinned_or_busy,
        pinned_or_busy,
    ))
}

#[tauri::command]
fn focus_main_with_route(
    app: AppHandle,
    caller: Webview,
    hash_route: String,
) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "focus_main_with_route")?;
    let clean_route = validate_popout_hash_route(&hash_route)?;
    let _ = hide_spotlight_hud_impl(&app);
    Ok(dispatch_validated_hash_route(&app, &clean_route))
}

#[tauri::command]
async fn open_local_file_in_app(
    caller: Webview,
    path: String,
    app: String,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<LocalFileOpenResult, String> {
    ensure_trusted_cockpit_caller(caller.label(), "open_local_file_in_app")?;
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Invalid local file path".to_string());
    }
    let normalized_app = normalize_open_file_app(&app)?.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        launch_local_file_in_app_blocking(Path::new(&trimmed), &normalized_app, line, column)
    })
    .await
    .map_err(|e| format!("Failed to run local file open task: {}", e))?
}

#[tauri::command]
async fn save_and_open_remote_preview_file(
    app_handle: AppHandle,
    caller: Webview,
    node_id: String,
    remote_path: String,
    filename: String,
    content_base64: String,
    app: String,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<LocalFileOpenResult, String> {
    ensure_trusted_cockpit_caller(caller.label(), "save_and_open_remote_preview_file")?;
    let normalized_app = normalize_open_file_app(&app)?.to_string();
    ensure_safe_default_open_target(Path::new(&filename), &normalized_app)?;
    let sanitized_filename = sanitize_remote_preview_filename(&filename);
    ensure_safe_default_open_target(Path::new(&sanitized_filename), &normalized_app)?;
    let cache_root = app_handle
        .try_state::<DesktopState>()
        .and_then(|s| s.test_data_dir.as_ref().map(|d| d.join("cache")))
        .unwrap_or_else(|| {
            app_handle
                .path()
                .app_cache_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("dev.nous.cockpit"))
        });
    tauri::async_runtime::spawn_blocking(move || {
        let local_copy = write_remote_preview_file_in(
            &cache_root,
            &node_id,
            &remote_path,
            &filename,
            &content_base64,
        )?;
        launch_local_file_in_app_blocking(&local_copy, &normalized_app, line, column)
    })
    .await
    .map_err(|e| format!("Failed to save and open remote preview file: {}", e))?
}

#[tauri::command]
fn get_local_profile_credentials(
    caller: Webview,
    profile: String,
) -> Result<LocalProfileCredentials, String> {
    ensure_trusted_cockpit_caller(caller.label(), "get_local_profile_credentials")?;
    let clean = profile.trim().to_string();
    if !is_safe_profile_name(&clean) {
        return Err(format!("Invalid profile name: {}", profile));
    }
    let root = resolve_profiles_root_dir();
    let hub_url = resolve_profile_hub_url_in(root.as_deref(), &clean, false);
    let api_token = read_profile_api_token_in(root.as_deref(), &clean);
    Ok(LocalProfileCredentials {
        profile: clean,
        hub_url,
        api_token,
    })
}

#[tauri::command]
fn set_tray_status(
    app: AppHandle,
    caller: Webview,
    state: State<'_, DesktopState>,
    status: String,
    tooltip: String,
    pending_count: Option<u32>,
) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_tray_status")?;
    // Only the primary `"main"` window owns global tray status/tooltip leadership.
    if !is_primary_window_label(caller.label()) {
        return Ok(());
    }
    let formatted_tooltip = format_tray_tooltip_with_pending(&tooltip, pending_count);
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let icon = Image::new_owned(
            render_branded_tray_icon_rgba(&status),
            TRAY_ICON_SIZE,
            TRAY_ICON_SIZE,
        );
        tray.set_icon(Some(icon)).map_err(|e| e.to_string())?;
        tray.set_tooltip(Some(formatted_tooltip))
            .map_err(|e| e.to_string())?;
    }
    if let Ok(guard) = state.tray_status_item.lock() {
        if let Some(item) = guard.as_ref() {
            let _ = item.set_text(format_tray_connection_status_label(&status, &tooltip));
        }
    }
    if let Some(count) = pending_count {
        if let Ok(guard) = state.tray_pending_item.lock() {
            if let Some(item) = guard.as_ref() {
                let _ = item.set_text(format_tray_pending_menu_label(count));
            }
        }
    }
    Ok(())
}

fn toggle_main_window_internal(app: &AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_window("main") {
        let visible = win.is_visible().unwrap_or(true);
        let minimized = win.is_minimized().unwrap_or(false);
        if visible && !minimized {
            hide_main_window_safely(app, &win);
        } else {
            cancel_pending_main_window_hide(app);
            let _ = win.unminimize();
            win.show().map_err(|e| e.to_string())?;
            win.set_focus().map_err(|e| e.to_string())?;
            if let Some(webview) = app.get_webview("main") {
                let _ = webview.set_focus();
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn open_external_url(app: AppHandle, caller: Webview, url: String) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "open_external_url")?;
    let trimmed = url.trim();
    if !is_allowed_external_url(trimmed) {
        return Err(format!(
            "Refused to open URL with disallowed scheme (only http/https permitted): {}",
            trimmed
        ));
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn allow_web_preview_url(
    caller: Webview,
    state: State<'_, DesktopState>,
    url: String,
) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "allow_web_preview_url")?;
    state.web_preview_allowlist.allow_url(&url)?;
    Ok(true)
}

#[tauri::command]
fn clear_web_preview_allowlist(
    caller: Webview,
    state: State<'_, DesktopState>,
) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "clear_web_preview_allowlist")?;
    state.web_preview_allowlist.clear();
    Ok(())
}

#[tauri::command]
async fn web_preview_open(
    app: AppHandle,
    caller: Webview,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let host_label = caller.label().to_string();
    ensure_trusted_cockpit_caller(&host_label, "web_preview_open")?;
    let parsed_url = validate_web_preview_child_url(&url)?;
    let bounds = validate_and_clamp_web_preview_bounds(x, y, width, height)?;
    let child_label = web_preview_child_label_for_host(&host_label);

    if let Some(state) = app.try_state::<DesktopState>() {
        state.web_preview_allowlist.clear();
    }

    if let Some(child) = app.get_webview(&child_label) {
        if let Some(state) = app.try_state::<DesktopState>() {
            state
                .web_preview_allowlist
                .enter_native_preview_mode(&host_label);
        }
        let _ = child.set_position(LogicalPosition::new(bounds.x, bounds.y));
        let _ = child.set_size(LogicalSize::new(bounds.width, bounds.height));
        child.navigate(parsed_url).map_err(|e| e.to_string())?;
        let _ = child.show();
        return Ok(());
    }

    let host_window = app
        .get_window(&host_label)
        .ok_or_else(|| format!("Host window '{}' not found", host_label))?;

    let app_for_nav = app.clone();
    let host_for_nav = host_label.clone();
    let app_for_load = app.clone();
    let host_for_load = host_label.clone();
    let app_for_new_win = app.clone();

    let builder = WebviewBuilder::new(&child_label, WebviewUrl::External(parsed_url))
        .on_navigation(move |nav_url| {
            if is_allowed_external_url(nav_url.as_str()) {
                emit_web_preview_nav(&app_for_nav, &host_for_nav, nav_url.as_str());
                true
            } else {
                false
            }
        })
        .on_page_load(move |_wv, payload| {
            let page_url = payload.url();
            if is_allowed_external_url(page_url.as_str())
                && matches!(payload.event(), PageLoadEvent::Started | PageLoadEvent::Finished)
            {
                emit_web_preview_nav(&app_for_load, &host_for_load, page_url.as_str());
            }
        })
        .on_new_window(move |popup_url, _features| {
            open_external_url_rate_limited(&app_for_new_win, &popup_url);
            NewWindowResponse::Deny
        });

    host_window
        .add_child(
            builder,
            LogicalPosition::new(bounds.x, bounds.y),
            LogicalSize::new(bounds.width, bounds.height),
        )
        .map_err(|e| e.to_string())?;

    if let Some(state) = app.try_state::<DesktopState>() {
        state
            .web_preview_allowlist
            .enter_native_preview_mode(&host_label);
    }

    Ok(())
}

#[tauri::command]
async fn web_preview_set_bounds(
    app: AppHandle,
    caller: Webview,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "web_preview_set_bounds")?;
    let bounds = validate_and_clamp_web_preview_bounds(x, y, width, height)?;
    let child_label = web_preview_child_label_for_host(caller.label());
    if let Some(child) = app.get_webview(&child_label) {
        if visible {
            child
                .set_position(LogicalPosition::new(bounds.x, bounds.y))
                .map_err(|e| e.to_string())?;
            child
                .set_size(LogicalSize::new(bounds.width, bounds.height))
                .map_err(|e| e.to_string())?;
            child.show().map_err(|e| e.to_string())?;
        } else {
            let _ = child.hide();
        }
    }
    Ok(())
}

#[tauri::command]
async fn web_preview_navigate(
    app: AppHandle,
    caller: Webview,
    action: String,
) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "web_preview_navigate")?;
    let js = web_preview_navigate_js(&action)?;
    let child_label = web_preview_child_label_for_host(caller.label());
    if let Some(child) = app.get_webview(&child_label) {
        child.eval(js).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn web_preview_close(app: AppHandle, caller: Webview) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "web_preview_close")?;
    close_web_preview_webview_for_host(&app, caller.label());
    Ok(())
}

/// Validates and normalizes `save_hub_credential` inputs without touching the OS keyring.
pub fn validate_save_hub_credential_inputs(
    hub_url: &str,
    token: &str,
) -> Result<(String, String), String> {
    let Some(key) = normalize_hub_credential_key(hub_url) else {
        return Err("Invalid Hub URL: expected http:// or https://".to_string());
    };
    let clean_token = token.trim().to_string();
    if clean_token.is_empty() {
        return Err("API token must not be empty".to_string());
    }
    Ok((key, clean_token))
}

/// Formats an actionable OS keyring save failure message without ever including secret values.
pub fn format_keyring_save_error(stage: &str, detail: &str) -> String {
    let clean_detail = detail.trim();
    if clean_detail.is_empty() {
        format!(
            "Failed to {} OS credential store (check Keychain / Credential Manager / Secret Service permissions or unlock keyring)",
            stage
        )
    } else {
        format!(
            "Failed to {} OS credential store (check Keychain / Credential Manager / Secret Service permissions or unlock keyring): {}",
            stage, clean_detail
        )
    }
}

/// Persists a Hub API token in the native OS credential store.
/// Returns `Ok(true)` on success and `Err(actionable_message)` on validation or keyring failure
/// so the Web UI can display a clear error toast.
/// In `NOUS_TEST_INSTANCE=1` mode, stores credentials only in memory so OS Keychain is untouched.
#[tauri::command]
async fn save_hub_credential(
    caller: Webview,
    state: State<'_, DesktopState>,
    hub_url: String,
    token: String,
) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "save_hub_credential")?;
    let (key, clean_token) = validate_save_hub_credential_inputs(&hub_url, &token)?;
    if should_skip_keyring(state.test_instance) {
        return state.test_credentials.save(key, clean_token);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let entry = keyring::Entry::new(KEYRING_SERVICE, &key)
            .map_err(|e| format_keyring_save_error("access", &e.to_string()))?;
        entry
            .set_password(&clean_token)
            .map_err(|e| format_keyring_save_error("save Hub API token in", &e.to_string()))?;
        Ok(true)
    })
    .await
    .map_err(|e| format_keyring_save_error("complete background save to", &e.to_string()))?
}

#[tauri::command]
async fn load_hub_credential(
    caller: Webview,
    state: State<'_, DesktopState>,
    hub_url: String,
) -> Result<Option<String>, String> {
    ensure_trusted_cockpit_caller(caller.label(), "load_hub_credential")?;
    let Some(key) = normalize_hub_credential_key(&hub_url) else {
        return Ok(None);
    };
    if should_skip_keyring(state.test_instance) {
        return Ok(state.test_credentials.load(&key));
    }
    tauri::async_runtime::spawn_blocking(move || match keyring::Entry::new(KEYRING_SERVICE, &key) {
        Ok(entry) => match entry.get_password() {
            Ok(secret) if !secret.trim().is_empty() => Ok(Some(secret)),
            Ok(_) | Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Ok(None),
        },
        Err(_) => Ok(None),
    })
    .await
    .unwrap_or(Ok(None))
}

#[tauri::command]
fn set_window_theme(app: AppHandle, caller: Webview, theme: String) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_window_theme")?;
    let parsed = match theme.trim().to_ascii_lowercase().as_str() {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    };
    for (_label, win) in app.windows() {
        let _ = win.set_theme(parsed);
        #[cfg(target_os = "windows")]
        if let Some(resolved) = parsed {
            let _ = apply_windows_dwm_theme_chrome(&win, resolved == Theme::Dark);
        }
    }
    Ok(())
}

#[tauri::command]
fn set_window_theme_chrome(caller: Webview, window: Window, dark: bool) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_window_theme_chrome")?;
    #[cfg(target_os = "windows")]
    {
        apply_windows_dwm_theme_chrome(&window, dark)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, dark);
        Ok(())
    }
}

#[tauri::command]
fn register_inline_visual(
    caller: Webview,
    state: State<'_, DesktopState>,
    html: String,
) -> Result<String, String> {
    ensure_trusted_cockpit_caller(caller.label(), "register_inline_visual")?;
    let token = state.inline_visuals.register(html)?;
    Ok(format_inline_visual_url(&token))
}

#[tauri::command]
fn unregister_inline_visual(
    caller: Webview,
    state: State<'_, DesktopState>,
    token_or_url: String,
) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "unregister_inline_visual")?;
    let _ = state.inline_visuals.unregister(&token_or_url);
    Ok(())
}

#[tauri::command]
fn register_plugin_surface(
    caller: Webview,
    state: State<'_, DesktopState>,
    html: String,
) -> Result<String, String> {
    ensure_trusted_cockpit_caller(caller.label(), "register_plugin_surface")?;
    let token = state.plugin_surfaces.register(html)?;
    Ok(format_plugin_surface_url(&token))
}

#[tauri::command]
fn unregister_plugin_surface(
    caller: Webview,
    state: State<'_, DesktopState>,
    token_or_url: String,
) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "unregister_plugin_surface")?;
    let _ = state.plugin_surfaces.unregister(&token_or_url);
    Ok(())
}

#[tauri::command]
fn confirm_quit_ack(caller: Webview, state: State<'_, QuitGuardState>) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "confirm_quit_ack")?;
    state.ack();
    Ok(())
}

#[tauri::command]
fn confirm_app_quit(
    app: AppHandle,
    caller: Webview,
    state: State<'_, DesktopState>,
    quit_guard: State<'_, QuitGuardState>,
) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "confirm_app_quit")?;
    quit_guard.ack();
    state.hide_seq.fetch_add(1, Ordering::SeqCst);
    state.is_quitting.store(true, Ordering::SeqCst);
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn set_window_title(caller: Webview, window: Window, title: String) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_window_title")?;
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    window.set_title(trimmed).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_badge_count(app: AppHandle, caller: Webview, count: Option<i64>) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_badge_count")?;
    // Only the primary `"main"` window owns global dock/taskbar badge leadership.
    if !is_primary_window_label(caller.label()) {
        return Ok(());
    }
    let normalized = count.filter(|&n| n > 0);
    if let Some(win) = app.get_window("main") {
        let _ = win.set_badge_count(normalized);
        #[cfg(target_os = "windows")]
        {
            let focused = win.is_focused().unwrap_or(false);
            if normalized.is_some() && !focused {
                let _ = win.request_user_attention(Some(UserAttentionType::Informational));
            } else if normalized.is_none() {
                let _ = win.request_user_attention(None);
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = UserAttentionType::Informational;
        }
    }
    Ok(())
}

#[tauri::command]
fn ensure_notification_permission(app: AppHandle, caller: Webview) -> Result<String, String> {
    ensure_trusted_cockpit_caller(caller.label(), "ensure_notification_permission")?;
    let notifier = app.notification();
    let current = notifier.permission_state().map_err(|e| e.to_string())?;
    let resolved = match current {
        tauri_plugin_notification::PermissionState::Prompt
        | tauri_plugin_notification::PermissionState::PromptWithRationale => {
            notifier.request_permission().map_err(|e| e.to_string())?
        }
        other => other,
    };
    Ok(normalize_notification_permission_state(resolved).to_string())
}

#[tauri::command]
fn send_native_notification(
    app: AppHandle,
    caller: Webview,
    state: State<'_, DesktopState>,
    title: String,
    body: String,
    hash_route: Option<String>,
) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "send_native_notification")?;
    // Validate optional target route even before primary-window suppression so unsafe routes fail fast.
    let validated_route = validate_optional_notification_hash_route(hash_route.as_deref())?;
    // Only the primary `"main"` window owns OS notification leadership to prevent duplicate alerts
    // when secondary pop-out or Spotlight windows are open.
    if !is_primary_window_label(caller.label()) {
        return Ok(false);
    }
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return Ok(false);
    }
    if let Some(ref clean_route) = validated_route {
        if let Ok(mut slot) = state.last_notification_route.lock() {
            *slot = Some(clean_route.clone());
        }
    }
    let mut builder = app
        .notification()
        .builder()
        .title(clean_title)
        .body(body.trim());
    if let Some(ref clean_route) = validated_route {
        builder = builder.extra("hashRoute", clean_route);
    }
    let result = builder.show();
    Ok(result.is_ok())
}

#[tauri::command]
fn get_autostart_enabled(app: AppHandle, caller: Webview) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "get_autostart_enabled")?;
    Ok(app.autolaunch().is_enabled().unwrap_or(false))
}

/// Enables (`enabled == true`) or disables (`enabled == false`) OS launch-at-login autostart.
/// Returns `Ok(resulting_enabled_state)` (i.e. `Ok(false)` after cleanly disabling and `Ok(true)`
/// after enabling) and returns `Err(message)` only on real OS/permission failure.
#[tauri::command]
fn set_autostart_enabled(
    app: AppHandle,
    caller: Webview,
    enabled: bool,
) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_autostart_enabled")?;
    let manager = app.autolaunch();
    let res = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
    res.map_err(|e| e.to_string())?;
    Ok(manager.is_enabled().unwrap_or(enabled))
}

#[tauri::command]
fn read_dropped_file_base64(
    caller: Webview,
    state: State<'_, DesktopState>,
    path: String,
) -> Result<DroppedFilePayload, String> {
    ensure_trusted_cockpit_caller(caller.label(), "read_dropped_file_base64")?;
    state.dropped_files.read_file_base64(&path)
}

#[tauri::command]
fn take_pending_deep_link(
    caller: Webview,
    state: State<'_, DesktopState>,
) -> Result<Option<String>, String> {
    take_pending_deep_link_for_caller(&state.pending_deep_link, caller.label())
}

#[tauri::command]
fn set_webview_zoom(
    caller: Webview,
    state: State<'_, DesktopState>,
    factor: f64,
) -> Result<f64, String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_webview_zoom")?;
    let clamped = clamp_webview_zoom_factor(factor)?;
    caller.set_zoom(clamped).map_err(|e| e.to_string())?;
    if let Ok(mut map) = state.zoom_by_window.lock() {
        map.insert(caller.label().to_string(), clamped);
    }
    Ok(clamped)
}

#[tauri::command]
fn collect_desktop_diagnostics(
    app: AppHandle,
    caller: Webview,
    state: State<'_, DesktopState>,
    store: State<'_, Arc<WebBundleStore>>,
) -> Result<DesktopDiagnosticsSnapshot, String> {
    ensure_trusted_cockpit_caller(caller.label(), "collect_desktop_diagnostics")?;
    let active_profile = state
        .profile
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "work".to_string());
    let web_bundle = store.status(is_main_window_on_nous_app(&app));
    let raw_updater_endpoint = resolve_effective_updater_endpoint(None).or_else(|| {
        app.config()
            .plugins
            .0
            .get("updater")
            .and_then(|u| u.get("endpoints"))
            .and_then(|e| e.as_array())
            .and_then(|arr| arr.first())
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned)
    });
    let monitors: Vec<DiagnosticMonitorInfo> = app
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let work = m.work_area();
            DiagnosticMonitorInfo {
                name: m.name().cloned(),
                scale_factor: m.scale_factor(),
                work_area_x: work.position.x,
                work_area_y: work.position.y,
                work_area_width: work.size.width,
                work_area_height: work.size.height,
            }
        })
        .collect();
    let profiles = discover_local_profiles_in(resolve_profiles_root_dir().as_deref());
    #[cfg(target_os = "macos")]
    let cua_helper_present = resolve_macos_cua_helper_bundle_path().1;
    #[cfg(not(target_os = "macos"))]
    let cua_helper_present = false;

    Ok(build_desktop_diagnostics_snapshot(
        std::env::consts::OS,
        std::env::consts::ARCH,
        env!("CARGO_PKG_VERSION"),
        &active_profile,
        web_bundle,
        raw_updater_endpoint.as_deref(),
        monitors,
        &profiles,
        cua_helper_present,
    ))
}

fn resolve_effective_updater_endpoint(endpoint: Option<String>) -> Option<String> {
    endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            std::env::var("NOUS_UPDATER_ENDPOINT")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
}

fn build_configured_updater(
    app: &AppHandle,
    endpoint: Option<&str>,
    timeout_ms: Option<u64>,
) -> Result<tauri_plugin_updater::Updater, String> {
    let timeout = Duration::from_millis(
        timeout_ms
            .unwrap_or(UPDATER_CHECK_TIMEOUT_DEFAULT_MS)
            .clamp(1_000, 120_000),
    );
    let mut builder = app.updater_builder().timeout(timeout);
    if let Some(raw_ep) = endpoint {
        let parsed = validate_updater_endpoint(raw_ep)?;
        builder = builder
            .endpoints(vec![parsed])
            .map_err(|e| e.to_string())?;
    }
    builder.build().map_err(|e| e.to_string())
}

async fn check_for_update_impl(
    app: AppHandle,
    state: State<'_, DesktopState>,
    endpoint: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<Option<CustomUpdateInfo>, String> {
    let effective_ep = resolve_effective_updater_endpoint(endpoint);
    let updater = build_configured_updater(&app, effective_ep.as_deref(), timeout_ms)?;
    let maybe_update = updater.check().await.map_err(|e| e.to_string())?;

    if let Some(update) = maybe_update {
        let info = CustomUpdateInfo {
            version: update.version.clone(),
            current_version: update.current_version.clone(),
            notes: update.body.clone(),
            date: update.date.map(|d| d.to_string()),
        };
        if let Ok(mut pending) = state.pending_update.lock() {
            *pending = Some(PendingUpdate {
                endpoint: effective_ep,
                update,
            });
        }
        Ok(Some(info))
    } else {
        if let Ok(mut pending) = state.pending_update.lock() {
            *pending = None;
        }
        Ok(None)
    }
}

async fn install_update_impl(
    app: AppHandle,
    state: State<'_, DesktopState>,
    endpoint: Option<String>,
    timeout_ms: Option<u64>,
    download_timeout_ms: Option<u64>,
) -> Result<bool, String> {
    let explicit_ep = endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    if let Some(ref raw_ep) = explicit_ep {
        let _ = validate_updater_endpoint(raw_ep)?;
    }
    let effective_ep = resolve_effective_updater_endpoint(explicit_ep.clone());

    let cached_update = {
        let mut guard = state
            .pending_update
            .lock()
            .map_err(|_| "Updater state lock poisoned".to_string())?;
        let matches = guard
            .as_ref()
            .is_some_and(|p| explicit_ep.is_none() || p.endpoint == effective_ep);
        if matches {
            guard.take().map(|p| p.update)
        } else {
            None
        }
    };

    // Re-check for BOTH custom and default GitHub endpoints when no cached update is held
    // (e.g. direct install call or retry after a prior failure).
    let maybe_update = match cached_update {
        Some(update) => Some(update),
        None => {
            let updater = build_configured_updater(&app, effective_ep.as_deref(), timeout_ms)?;
            updater.check().await.map_err(|e| e.to_string())?
        }
    };

    let Some(mut update) = maybe_update else {
        return Ok(false);
    };

    // Override the 10s manifest check timeout inherited from `Updater` with a dedicated
    // download timeout (default 300s, clamped 30s..=600s) for real release binary downloads.
    update.timeout = Some(resolve_download_timeout(download_timeout_ms));

    let started = AtomicBool::new(false);
    let downloaded = AtomicU64::new(0);
    let progress_throttle = Mutex::new(UpdateProgressThrottle::new(Duration::from_millis(
        UPDATE_PROGRESS_EVAL_MIN_INTERVAL_MS,
    )));
    let app_for_chunk = app.clone();
    let app_for_finish = app.clone();

    let download_result = update
        .download_and_install(
            move |chunk_length, content_length| {
                if !started.swap(true, Ordering::SeqCst) {
                    if let Some(win) = app_for_chunk.get_webview("main") {
                        let js = build_update_progress_dispatch_js(&serde_json::json!({
                            "event": "Started",
                            "contentLength": content_length,
                        }));
                        let _ = win.eval(&js);
                    }
                }
                let total_dl = downloaded
                    .fetch_add(chunk_length as u64, Ordering::SeqCst)
                    .saturating_add(chunk_length as u64);
                let progress_pct = content_length
                    .filter(|&cl| cl > 0)
                    .map(|cl| ((total_dl.saturating_mul(100)) / cl).min(100));
                let should_eval = progress_throttle
                    .lock()
                    .map(|mut t| t.should_emit(progress_pct, std::time::Instant::now()))
                    .unwrap_or(true);
                if should_eval {
                    if let Some(win) = app_for_chunk.get_webview("main") {
                        let js = build_update_progress_dispatch_js(&serde_json::json!({
                            "event": "Progress",
                            "contentLength": content_length,
                            "chunkLength": chunk_length,
                            "downloadedBytes": total_dl,
                            "progressPct": progress_pct,
                        }));
                        let _ = win.eval(&js);
                    }
                }
            },
            move || {
                if let Some(win) = app_for_finish.get_webview("main") {
                    let js = build_update_progress_dispatch_js(&serde_json::json!({
                        "event": "Finished",
                        "progressPct": 100,
                    }));
                    let _ = win.eval(&js);
                }
            },
        )
        .await;

    if let Err(err) = download_result {
        // Restore pending_update so clicking retry works cleanly without dropping the update handle.
        if let Ok(mut guard) = state.pending_update.lock() {
            *guard = Some(PendingUpdate {
                endpoint: effective_ep,
                update,
            });
        }
        return Err(err.to_string());
    }

    Ok(true)
}

#[tauri::command]
async fn check_for_update(
    app: AppHandle,
    caller: Webview,
    state: State<'_, DesktopState>,
    endpoint: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<Option<CustomUpdateInfo>, String> {
    ensure_trusted_cockpit_caller(caller.label(), "check_for_update")?;
    check_for_update_impl(app, state, endpoint, timeout_ms).await
}

#[tauri::command]
async fn install_update(
    app: AppHandle,
    caller: Webview,
    state: State<'_, DesktopState>,
    endpoint: Option<String>,
    timeout_ms: Option<u64>,
    download_timeout_ms: Option<u64>,
) -> Result<bool, String> {
    ensure_trusted_cockpit_caller(caller.label(), "install_update")?;
    install_update_impl(app, state, endpoint, timeout_ms, download_timeout_ms).await
}

#[tauri::command]
fn check_local_binary_update(
    caller: Webview,
    state: State<'_, DesktopState>,
) -> Result<LocalBinaryUpdateStatus, String> {
    ensure_trusted_cockpit_caller(caller.label(), "check_local_binary_update")?;
    Ok(detect_local_binary_update(
        state.launch_binary.as_ref(),
        env!("CARGO_PKG_VERSION"),
    ))
}

#[tauri::command]
fn relaunch_desktop_app(app: AppHandle, caller: Webview) -> Result<(), String> {
    ensure_trusted_cockpit_caller(caller.label(), "relaunch_desktop_app")?;
    cancel_pending_main_window_hide(&app);
    if let Some(guard) = app.try_state::<QuitGuardState>() {
        guard.ack();
    }
    if let Some(state) = app.try_state::<DesktopState>() {
        state.is_quitting.store(true, Ordering::SeqCst);
    }

    #[cfg(target_os = "macos")]
    {
        let bundle_path = app
            .try_state::<DesktopState>()
            .and_then(|s| s.launch_binary.as_ref().and_then(|fp| fp.app_bundle_path.clone()));
        if let Some(path) = bundle_path {
            if path.is_dir() && path.join("Contents").join("Info.plist").is_file() {
                let spawned = std::process::Command::new("/bin/sh")
                    .arg("-c")
                    .arg("sleep 0.45 && /usr/bin/open -a \"$1\"")
                    .arg("_")
                    .arg(&path)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn();
                if spawned.is_ok() {
                    app.exit(0);
                    return Ok(());
                }
            }
        }
    }

    app.restart();
}

#[tauri::command]
async fn read_clipboard_text(app: AppHandle, caller: Webview) -> Result<Option<String>, String> {
    ensure_trusted_cockpit_caller(caller.label(), "read_clipboard_text")?;
    // Run on a blocking worker thread (never the main thread) to prevent Linux X11/Wayland deadlocks.
    tauri::async_runtime::spawn_blocking(move || match app.clipboard().read_text() {
        Ok(text) => Ok(Some(text)),
        Err(_) => Ok(None),
    })
    .await
    .unwrap_or(Ok(None))
}

#[tauri::command]
async fn open_macos_privacy_pane(
    caller: Webview,
    pane: String,
) -> Result<MacOsCuaActionResult, String> {
    ensure_trusted_cockpit_caller(caller.label(), "open_macos_privacy_pane")?;
    let url = macos_privacy_pane_url(&pane)?;
    #[cfg(target_os = "macos")]
    {
        let url_owned = url.to_string();
        return tauri::async_runtime::spawn_blocking(move || {
            let status = std::process::Command::new("/usr/bin/open")
                .arg(&url_owned)
                .status()
                .map_err(|e| format!("Failed to open macOS System Settings: {}", e))?;
            if status.success() {
                Ok(MacOsCuaActionResult {
                    ok: true,
                    supported: true,
                    helper_path: None,
                    message: "已打开 macOS 系统设置隐私面板".to_string(),
                })
            } else {
                Ok(MacOsCuaActionResult {
                    ok: false,
                    supported: true,
                    helper_path: None,
                    message: format!("打开系统设置失败（exit={:?}）", status.code()),
                })
            }
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
        Ok(MacOsCuaActionResult {
            ok: false,
            supported: false,
            helper_path: None,
            message: "macOS Privacy settings pane is only available on macOS.".to_string(),
        })
    }
}

#[tauri::command]
async fn trigger_macos_cua_permission_prompt(
    caller: Webview,
    kind: String,
) -> Result<MacOsCuaActionResult, String> {
    ensure_trusted_cockpit_caller(caller.label(), "trigger_macos_cua_permission_prompt")?;
    let normalized = normalize_macos_cua_permission_kind(&kind)?;
    #[cfg(target_os = "macos")]
    {
        let kind_owned = normalized.to_string();
        return tauri::async_runtime::spawn_blocking(move || {
            let (bundle_path, exists) = resolve_macos_cua_helper_bundle_path();
            let path_str = bundle_path.to_string_lossy().into_owned();
            if !exists {
                return Ok(MacOsCuaActionResult {
                    ok: false,
                    supported: true,
                    helper_path: Some(path_str.clone()),
                    message: format!(
                        "未找到 NousCuaHelper.app（预期路径：{}），请先安装或运行 `nous doctor --sync`。",
                        path_str
                    ),
                });
            }

            let status = std::process::Command::new("/usr/bin/open")
                .args([
                    "-g",
                    "-n",
                    "-a",
                    &path_str,
                    "--args",
                    "--request-permission",
                    &kind_owned,
                ])
                .status()
                .map_err(|e| format!("Failed to launch NousCuaHelper.app: {}", e))?;

            if status.success() {
                Ok(MacOsCuaActionResult {
                    ok: true,
                    supported: true,
                    helper_path: Some(path_str),
                    message: "已通过 NousCuaHelper 触发系统权限注册与授权提示".to_string(),
                })
            } else {
                Ok(MacOsCuaActionResult {
                    ok: false,
                    supported: true,
                    helper_path: Some(path_str),
                    message: format!(
                        "触发 NousCuaHelper 权限申请失败（exit={:?}）",
                        status.code()
                    ),
                })
            }
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = normalized;
        Ok(MacOsCuaActionResult {
            ok: false,
            supported: false,
            helper_path: None,
            message: "macOS Desktop CUA permission prompt is only available on macOS.".to_string(),
        })
    }
}

#[tauri::command]
async fn reveal_cua_helper_in_finder(caller: Webview) -> Result<MacOsCuaActionResult, String> {
    ensure_trusted_cockpit_caller(caller.label(), "reveal_cua_helper_in_finder")?;
    #[cfg(target_os = "macos")]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            let (bundle_path, exists) = resolve_macos_cua_helper_bundle_path();
            let path_str = bundle_path.to_string_lossy().into_owned();
            if exists {
                let status = std::process::Command::new("/usr/bin/open")
                    .args(["-R", &path_str])
                    .status()
                    .map_err(|e| format!("Failed to reveal NousCuaHelper.app in Finder: {}", e))?;
                return Ok(MacOsCuaActionResult {
                    ok: status.success(),
                    supported: true,
                    helper_path: Some(path_str),
                    message: if status.success() {
                        "已在 Finder 中定位 NousCuaHelper.app".to_string()
                    } else {
                        format!("打开 Finder 失败（exit={:?}）", status.code())
                    },
                });
            }

            if let Some(parent) = bundle_path.parent() {
                if parent.exists() {
                    let parent_str = parent.to_string_lossy().into_owned();
                    let status = std::process::Command::new("/usr/bin/open")
                        .arg(&parent_str)
                        .status()
                        .map_err(|e| format!("Failed to open tools directory in Finder: {}", e))?;
                    return Ok(MacOsCuaActionResult {
                        ok: status.success(),
                        supported: true,
                        helper_path: Some(path_str),
                        message: format!(
                            "尚未找到 NousCuaHelper.app，已在 Finder 中打开上级目录：{}",
                            parent_str
                        ),
                    });
                }
            }

            Ok(MacOsCuaActionResult {
                ok: false,
                supported: true,
                helper_path: Some(path_str.clone()),
                message: format!(
                    "未找到 NousCuaHelper.app 及上级目录（{}），请先安装或运行 `nous doctor --sync`。",
                    path_str
                ),
            })
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(MacOsCuaActionResult {
            ok: false,
            supported: false,
            helper_path: None,
            message: "Reveal in Finder is only available on macOS.".to_string(),
        })
    }
}

#[tauri::command]
async fn reset_macos_cua_permissions(caller: Webview) -> Result<MacOsCuaActionResult, String> {
    ensure_trusted_cockpit_caller(caller.label(), "reset_macos_cua_permissions")?;
    #[cfg(target_os = "macos")]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            let mut failures: Vec<String> = Vec::new();
            for (bin, args) in macos_cua_tcc_reset_commands() {
                match std::process::Command::new(bin).args(args).output() {
                    Ok(output) if output.status.success() => {}
                    Ok(output) => {
                        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                        let detail = if stderr.is_empty() {
                            format!("exit={:?}", output.status.code())
                        } else {
                            stderr
                        };
                        failures.push(format!("{}: {}", args[1], detail));
                    }
                    Err(err) => {
                        failures.push(format!("{}: {}", args[1], err));
                    }
                }
            }

            if failures.is_empty() {
                Ok(MacOsCuaActionResult {
                    ok: true,
                    supported: true,
                    helper_path: None,
                    message: "已重置 NousCuaHelper (dev.nous.cua-helper) 的旧版辅助功能与屏幕录制授权缓存，请点击「一键申请」重新勾选后再点击「重新检测权限」。".to_string(),
                })
            } else {
                Ok(MacOsCuaActionResult {
                    ok: false,
                    supported: true,
                    helper_path: None,
                    message: format!("重置旧版授权缓存失败（{}）", failures.join("；")),
                })
            }
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(MacOsCuaActionResult {
            ok: false,
            supported: false,
            helper_path: None,
            message: "macOS TCC permission reset is only available on macOS.".to_string(),
        })
    }
}

fn build_nous_app_http_response(
    app: &AppHandle,
    request: &tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let csp = app
        .config()
        .app
        .security
        .csp
        .as_ref()
        .map(ToString::to_string)
        .unwrap_or_else(|| NOUS_APP_DEFAULT_CSP.to_string());

    let method = request.method().as_str();
    let uri_path = request.uri().path();
    let resolver = app.asset_resolver();

    let response_data = if let Some(store) = app.try_state::<Arc<WebBundleStore>>() {
        store.serve_protocol_request(method, uri_path, &csp, |rel_path| {
            resolver
                .get(rel_path.to_string())
                .map(|asset| (asset.bytes, asset.mime_type))
        })
    } else {
        let fallback_rel = uri_path.trim_start_matches('/');
        let key = if fallback_rel.is_empty() {
            "index.html"
        } else {
            fallback_rel
        };
        if let Some(asset) = resolver
            .get(key.to_string())
            .or_else(|| resolver.get("index.html".to_string()))
        {
            let is_html = asset.mime_type.starts_with("text/html");
            web_bundle::NousAppResponseData {
                status: 200,
                content_type: asset.mime_type,
                csp: if is_html { Some(csp) } else { None },
                cache_control: if is_html { "no-store" } else { "no-cache" },
                body: if method == "HEAD" {
                    Vec::new()
                } else {
                    asset.bytes
                },
            }
        } else {
            web_bundle::NousAppResponseData {
                status: 404,
                content_type: "text/plain; charset=utf-8".to_string(),
                csp: None,
                cache_control: "no-store",
                body: if method == "HEAD" {
                    Vec::new()
                } else {
                    b"Not Found".to_vec()
                },
            }
        }
    };

    let status = tauri::http::StatusCode::from_u16(response_data.status)
        .unwrap_or(tauri::http::StatusCode::INTERNAL_SERVER_ERROR);
    let mut builder = tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", response_data.content_type)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", response_data.cache_control);
    if let Some(csp_header) = response_data.csp {
        builder = builder.header("Content-Security-Policy", csp_header);
    }
    builder
        .body(response_data.body)
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

fn is_main_window_on_nous_app(app: &AppHandle) -> Option<bool> {
    app.get_webview("main")
        .and_then(|win| win.url().ok())
        .map(|url| is_nous_app_origin_url(&url))
}

fn navigate_all_cockpit_webviews_to_url(
    app: &AppHandle,
    target_url: &str,
    reload_if_same_origin: bool,
) {
    let Ok(parsed) = Url::parse(target_url) else {
        return;
    };
    let target_is_nous_app = is_nous_app_origin_url(&parsed);
    for (label, webview) in app.webviews() {
        if !is_trusted_cockpit_webview_label(&label) {
            continue;
        }
        let current_url = webview.url().ok();
        if reload_if_same_origin
            && target_is_nous_app
            && current_url
                .as_ref()
                .is_some_and(is_nous_app_origin_url)
        {
            if webview.reload().is_ok() {
                continue;
            }
        }
        let next_url = resolve_reloaded_window_url(current_url.as_ref(), &parsed);
        let _ = webview.navigate(next_url);
    }
}

fn arm_web_bundle_boot_watchdog(
    app: &AppHandle,
    store: &Arc<WebBundleStore>,
    bundle_id: &str,
) {
    let generation = store.watchdog.arm(bundle_id);
    let app_handle = app.clone();
    let store_clone = Arc::clone(store);
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(WEB_BUNDLE_BOOT_TIMEOUT_MS));
        if let Some(failed_id) = store_clone.watchdog.should_rollback(generation) {
            let short_id = &failed_id[..12.min(failed_id.len())];
            let reason = format!(
                "热载前端 #{} 在 10 秒内未完成启动确认（可能发生脚本异常或白屏），已自动回退至内置前端",
                short_id
            );
            let _ = store_clone.reset_to_builtin(Some(reason), Some(now_iso8601()));
            navigate_all_cockpit_webviews_to_url(&app_handle, format_builtin_app_url(), false);
        }
    });
}

fn resolve_hub_token_for_web_bundle(
    hub_url: &str,
    explicit_token: Option<String>,
    skip_keyring: bool,
    in_memory_token: Option<String>,
) -> Option<String> {
    if let Some(tok) = explicit_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(tok.to_string());
    }
    if let Some(tok) = in_memory_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(tok.to_string());
    }
    let normalized = normalize_hub_credential_key(hub_url)?;
    if !skip_keyring {
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &normalized) {
            if let Ok(secret) = entry.get_password() {
                let trimmed = secret.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    let profiles_root = resolve_profiles_root_dir();
    let profiles = discover_local_profiles_in(profiles_root.as_deref());
    for prof in profiles {
        if normalize_hub_credential_key(&prof.hub_url).as_deref() == Some(normalized.as_str()) {
            if let Some(tok) = read_profile_api_token_in(profiles_root.as_deref(), &prof.profile) {
                return Some(tok);
            }
        }
    }
    None
}

fn trigger_safe_mode_builtin_reset(app: &AppHandle) {
    if let Some(store) = app.try_state::<Arc<WebBundleStore>>() {
        let _ = store.reset_to_builtin(None, None);
    }
    focus_main_window(app);
    navigate_all_cockpit_webviews_to_url(app, format_builtin_app_url(), false);
}

#[tauri::command]
fn get_web_bundle_status(
    app: AppHandle,
    caller: Webview,
    store: State<'_, Arc<WebBundleStore>>,
) -> Result<WebBundleStatus, String> {
    ensure_trusted_cockpit_caller(caller.label(), "get_web_bundle_status")?;
    Ok(store.status(is_main_window_on_nous_app(&app)))
}

#[tauri::command]
async fn sync_hub_web_bundle(
    app: AppHandle,
    caller: Webview,
    store: State<'_, Arc<WebBundleStore>>,
    hub_url: String,
    token: Option<String>,
    force_reload: Option<bool>,
) -> Result<SyncWebBundleResult, String> {
    ensure_trusted_cockpit_caller(caller.label(), "sync_hub_web_bundle")?;
    let trimmed_url = hub_url.trim().trim_end_matches('/').to_string();
    if !is_allowed_external_url(&trimmed_url) {
        return Err("Invalid Hub URL: expected http:// or https://".to_string());
    }

    let store_arc = Arc::clone(store.inner());
    // Single-flight async lock so concurrent windows or rapid triggers serialize cleanly.
    let _sync_guard = store_arc.sync_lock.lock().await;

    let (skip_keyring, in_memory_token) = app
        .try_state::<DesktopState>()
        .map(|s| {
            let skip = should_skip_keyring(s.test_instance);
            let mem = if skip {
                normalize_hub_credential_key(&trimmed_url)
                    .and_then(|k| s.test_credentials.load(&k))
            } else {
                None
            };
            (skip, mem)
        })
        .unwrap_or((false, None));
    let url_for_token = trimmed_url.clone();
    let resolved_token = tauri::async_runtime::spawn_blocking(move || {
        resolve_hub_token_for_web_bundle(&url_for_token, token, skip_keyring, in_memory_token)
    })
    .await
    .unwrap_or(None);

    let currently_on_hub = is_main_window_on_nous_app(&app).unwrap_or(false);
    let (status_kind, reloaded, message, bundle_status) = web_bundle::fetch_and_install_hub_bundle(
        &store_arc,
        &trimmed_url,
        resolved_token.as_deref(),
        force_reload.unwrap_or(false),
        currently_on_hub,
    )
    .await?;

    if reloaded {
        if let Some(active_id) = bundle_status.active_bundle_id.clone() {
            let app_handle = app.clone();
            let store_for_nav = Arc::clone(&store_arc);
            std::thread::spawn(move || {
                // Yield briefly so the IPC response resolves cleanly in the WebView before reload.
                std::thread::sleep(Duration::from_millis(60));
                arm_web_bundle_boot_watchdog(&app_handle, &store_for_nav, &active_id);
                navigate_all_cockpit_webviews_to_url(&app_handle, format_nous_app_url(), true);
            });
        }
    }

    Ok(SyncWebBundleResult {
        status: status_kind,
        reloaded,
        message,
        bundle_status,
    })
}

#[tauri::command]
fn set_web_bundle_follow_hub(
    app: AppHandle,
    caller: Webview,
    store: State<'_, Arc<WebBundleStore>>,
    enabled: bool,
) -> Result<WebBundleStatus, String> {
    ensure_trusted_cockpit_caller(caller.label(), "set_web_bundle_follow_hub")?;
    let _ = store.set_follow_hub(enabled)?;
    Ok(store.status(is_main_window_on_nous_app(&app)))
}

#[tauri::command]
fn reset_web_bundle_to_builtin(
    app: AppHandle,
    caller: Webview,
    store: State<'_, Arc<WebBundleStore>>,
) -> Result<WebBundleStatus, String> {
    ensure_trusted_cockpit_caller(caller.label(), "reset_web_bundle_to_builtin")?;
    let status = store.reset_to_builtin(None, None)?;
    let should_navigate = is_main_window_on_nous_app(&app).unwrap_or(true);
    if should_navigate {
        let app_handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(60));
            navigate_all_cockpit_webviews_to_url(&app_handle, format_builtin_app_url(), false);
        });
    }
    Ok(status)
}

#[tauri::command]
fn confirm_web_bundle_boot(
    app: AppHandle,
    caller: Webview,
    store: State<'_, Arc<WebBundleStore>>,
) -> Result<WebBundleStatus, String> {
    ensure_trusted_cockpit_caller(caller.label(), "confirm_web_bundle_boot")?;
    if is_primary_window_label(caller.label()) {
        let _ = store.watchdog.confirm();
        store.prefs_bridge.clear();
    }
    Ok(store.status(is_main_window_on_nous_app(&app)))
}

#[tauri::command]
fn save_web_prefs_bridge(
    caller: Webview,
    store: State<'_, Arc<WebBundleStore>>,
    entries: HashMap<String, String>,
) -> Result<usize, String> {
    ensure_trusted_cockpit_caller(caller.label(), "save_web_prefs_bridge")?;
    store.prefs_bridge.save(entries)
}

#[tauri::command]
fn take_web_prefs_bridge(
    caller: Webview,
    store: State<'_, Arc<WebBundleStore>>,
) -> Result<HashMap<String, String>, String> {
    ensure_trusted_cockpit_caller(caller.label(), "take_web_prefs_bridge")?;
    Ok(store.prefs_bridge.take())
}

fn switch_profile(app: &AppHandle, profile: &str) {
    let hub_url =
        resolve_profile_hub_url_in(resolve_profiles_root_dir().as_deref(), profile, false);
    if let Some(state) = app.try_state::<DesktopState>() {
        if let Ok(mut p) = state.profile.lock() {
            *p = profile.to_string();
        }
        if let Ok(mut u) = state.hub_url.lock() {
            *u = hub_url.clone();
        }
    }
    focus_main_window(app);
    if let Some(webview) = app.get_webview("main") {
        let js = build_profile_switch_dispatch_js(profile, &hub_url);
        let _ = webview.eval(&js);
    }
}

fn trigger_update_check(app: &AppHandle) {
    focus_main_window(app);
    if let Some(webview) = app.get_webview("main") {
        let js = build_check_updates_dispatch_js();
        let _ = webview.eval(&js);
    }
}

fn build_tray_menu(
    app: &tauri::App,
    discovered_profiles: &[LocalProfileSummary],
) -> tauri::Result<(Menu<tauri::Wry>, MenuItem<tauri::Wry>, MenuItem<tauri::Wry>)> {
    let menu = Menu::new(app)?;
    let status_item = MenuItem::with_id(
        app,
        "tray:status_header",
        format_tray_connection_status_label("degraded", ""),
        false,
        None::<&str>,
    )?;
    menu.append(&status_item)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;

    let show_item = MenuItem::with_id(app, "tray:show", "显示主窗口", true, None::<&str>)?;
    let spotlight_item = MenuItem::with_id(
        app,
        "tray:spotlight",
        "快速派单 (Quick Dispatch)",
        true,
        None::<&str>,
    )?;
    let inbox_item = MenuItem::with_id(
        app,
        "tray:inbox",
        format_tray_pending_menu_label(0),
        true,
        None::<&str>,
    )?;
    menu.append(&show_item)?;
    menu.append(&spotlight_item)?;
    menu.append(&inbox_item)?;

    if !discovered_profiles.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        for summary in discovered_profiles {
            let id = format!("tray:profile:{}", summary.profile);
            let label = format!("切换本地环境：{}", summary.profile);
            let item = MenuItem::with_id(app, id, label, true, None::<&str>)?;
            menu.append(&item)?;
        }
    }

    menu.append(&PredefinedMenuItem::separator(app)?)?;
    let new_session_item =
        MenuItem::with_id(app, "tray:new_session", "新建对话", true, None::<&str>)?;
    let settings_item =
        MenuItem::with_id(app, "tray:settings", "打开设置...", true, None::<&str>)?;
    let updates_item =
        MenuItem::with_id(app, "tray:check_updates", "检查更新...", true, None::<&str>)?;
    let reset_bundle_item = MenuItem::with_id(
        app,
        "tray:reset_web_bundle",
        "恢复内置前端（安全模式）",
        true,
        None::<&str>,
    )?;
    menu.append(&new_session_item)?;
    menu.append(&settings_item)?;
    menu.append(&updates_item)?;
    menu.append(&reset_bundle_item)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;

    let quit_item = MenuItem::with_id(app, "tray:quit", "退出 Nous", true, None::<&str>)?;
    menu.append(&quit_item)?;
    Ok((menu, status_item, inbox_item))
}

#[allow(dead_code)]
fn build_app_menu(
    app: &tauri::App,
) -> tauri::Result<(Menu<tauri::Wry>, CheckMenuItem<tauri::Wry>)> {
    let app_submenu = Submenu::with_items(
        app,
        "Nous",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("关于 Nous"), None)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "app:settings", "设置...", true, Some("CmdOrCtrl+,"))?,
            &MenuItem::with_id(app, "app:check_updates", "检查更新...", true, None::<&str>)?,
            &MenuItem::with_id(
                app,
                "app:reset_web_bundle",
                "恢复内置前端（安全模式）",
                true,
                None::<&str>,
            )?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, Some("服务"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some("隐藏 Nous"))?,
            &PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?,
            &PredefinedMenuItem::show_all(app, Some("全部显示"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "app:quit", "退出 Nous", true, Some("CmdOrCtrl+Q"))?,
        ],
    )?;

    let file_submenu = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &MenuItem::with_id(app, "app:new_session", "新建对话", true, Some("CmdOrCtrl+N"))?,
            &MenuItem::with_id(
                app,
                "app:command_palette",
                "快速搜索...",
                true,
                Some("CmdOrCtrl+K"),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, Some("关闭窗口"))?,
        ],
    )?;

    let edit_submenu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &PredefinedMenuItem::undo(app, Some("撤销"))?,
            &PredefinedMenuItem::redo(app, Some("重做"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some("剪切"))?,
            &PredefinedMenuItem::copy(app, Some("拷贝"))?,
            &PredefinedMenuItem::paste(app, Some("粘贴"))?,
            &PredefinedMenuItem::select_all(app, Some("全选"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "app:find", "查找", true, Some("CmdOrCtrl+F"))?,
        ],
    )?;

    let view_submenu = Submenu::with_items(
        app,
        "视图",
        true,
        &[
            &MenuItem::with_id(
                app,
                "app:toggle_sidebar",
                "切换侧边栏",
                true,
                Some("CmdOrCtrl+B"),
            )?,
            &MenuItem::with_id(
                app,
                "app:toggle_inspector",
                "切换右侧面板",
                true,
                Some("CmdOrCtrl+."),
            )?,
            &MenuItem::with_id(app, "app:reload_data", "刷新数据", true, Some("CmdOrCtrl+R"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "app:zoom_in", "放大", true, Some("CmdOrCtrl+="))?,
            &MenuItem::with_id(app, "app:zoom_out", "缩小", true, Some("CmdOrCtrl+-"))?,
            &MenuItem::with_id(app, "app:zoom_reset", "实际大小", true, Some("CmdOrCtrl+0"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, Some("进入 / 退出全屏"))?,
        ],
    )?;

    let always_on_top_item = CheckMenuItem::with_id(
        app,
        "app:toggle_always_on_top",
        "置顶窗口",
        true,
        false,
        Some("CmdOrCtrl+Shift+P"),
    )?;

    let window_submenu = Submenu::with_items(
        app,
        "窗口",
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some("最小化"))?,
            &PredefinedMenuItem::zoom(app, Some("缩放"))?,
            &always_on_top_item,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "app:show_main", "显示主窗口", true, None::<&str>)?,
        ],
    )?;

    let menu = Menu::with_items(
        app,
        &[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
        ],
    )?;

    Ok((menu, always_on_top_item))
}

fn request_app_quit(app: &AppHandle) {
    cancel_pending_main_window_hide(app);
    if app
        .try_state::<DesktopState>()
        .is_some_and(|s| s.is_quitting.load(Ordering::SeqCst))
    {
        app.exit(0);
        return;
    }
    if let (Some(win), Some(webview)) = (app.get_window("main"), app.get_webview("main")) {
        focus_window_and_webview(app, &win);
        let request_id = app
            .try_state::<QuitGuardState>()
            .map(|guard| guard.begin_request());
        let js = build_native_action_dispatch_js("quit-requested");
        if webview.eval(&js).is_ok() {
            if let Some(pending_id) = request_id {
                let app_handle = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(QUIT_ACK_TIMEOUT_MS));
                    let already_quitting = app_handle
                        .try_state::<DesktopState>()
                        .is_some_and(|s| s.is_quitting.load(Ordering::SeqCst));
                    let should_fallback = app_handle
                        .try_state::<QuitGuardState>()
                        .is_some_and(|g| g.should_trigger_fallback(pending_id, already_quitting));
                    if should_fallback {
                        let already_started_exit = app_handle
                            .try_state::<DesktopState>()
                            .is_some_and(|s| {
                                s.hide_seq.fetch_add(1, Ordering::SeqCst);
                                s.is_quitting.swap(true, Ordering::SeqCst)
                            });
                        if !already_started_exit {
                            if let Some(guard) = app_handle.try_state::<QuitGuardState>() {
                                guard.ack();
                            }
                            app_handle.exit(0);
                        }
                    }
                });
            }
            return;
        }
    }
    if let Some(guard) = app.try_state::<QuitGuardState>() {
        guard.ack();
    }
    if let Some(state) = app.try_state::<DesktopState>() {
        state.hide_seq.fetch_add(1, Ordering::SeqCst);
        state.is_quitting.store(true, Ordering::SeqCst);
    }
    app.exit(0);
}

/// Resolves system tray menu item IDs that navigate the main cockpit webview to a SPA hash route.
pub fn tray_menu_route_for_id(id: &str) -> Option<&'static str> {
    match id {
        "tray:inbox" => Some("#/inbox"),
        _ => None,
    }
}

fn dispatch_tray_menu_event(app: &AppHandle, id: &str) {
    if let Some(profile) = id.strip_prefix("tray:profile:") {
        if is_safe_profile_name(profile) {
            switch_profile(app, profile);
        }
        return;
    }
    if let Some(route) = tray_menu_route_for_id(id) {
        let _ = dispatch_validated_hash_route(app, route);
        return;
    }
    match id {
        "tray:show" => focus_main_window(app),
        "tray:spotlight" => {
            let _ = show_spotlight_hud_impl(app);
        }
        "tray:new_session" => emit_native_action_to_main(app, "new-session"),
        "tray:settings" => emit_native_action_to_main(app, "open-settings"),
        "tray:check_updates" => trigger_update_check(app),
        "tray:reset_web_bundle" => trigger_safe_mode_builtin_reset(app),
        "tray:quit" => request_app_quit(app),
        _ => {}
    }
}

fn dispatch_app_menu_event(app: &AppHandle, id: &str) {
    match id {
        "app:new_session" => emit_native_action_to_focused_cockpit(app, "new-session"),
        "app:settings" => emit_native_action_to_focused_cockpit(app, "open-settings"),
        "app:toggle_sidebar" => emit_native_action_to_focused_cockpit(app, "toggle-sidebar"),
        "app:toggle_inspector" => emit_native_action_to_focused_cockpit(app, "toggle-inspector"),
        "app:command_palette" => {
            emit_native_action_to_focused_cockpit(app, "open-command-palette")
        }
        "app:reload_data" => emit_native_action_to_focused_cockpit(app, "reload-data"),
        "app:find" => emit_native_action_to_focused_cockpit(app, "find"),
        "app:zoom_in" => apply_zoom_menu_action(app, Some(WEBVIEW_ZOOM_STEP)),
        "app:zoom_out" => apply_zoom_menu_action(app, Some(-WEBVIEW_ZOOM_STEP)),
        "app:zoom_reset" => apply_zoom_menu_action(app, None),
        "app:toggle_always_on_top" => toggle_always_on_top_menu_action(app),
        "app:check_updates" => trigger_update_check(app),
        "app:reset_web_bundle" => trigger_safe_mode_builtin_reset(app),
        "app:show_main" => focus_main_window(app),
        "app:quit" => request_app_quit(app),
        _ => {}
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_profile = std::env::var("NOUS_PROFILE").unwrap_or_else(|_| "work".to_string());
    let initial_hub_url = resolve_profile_hub_url(&initial_profile);
    let test_instance = is_test_instance_enabled();
    let test_data_dir = resolve_test_data_dir();
    let start_hidden = should_start_hidden();
    if let Some(ref dir) = test_data_dir {
        let _ = fs::create_dir_all(dir);
    }

    let mut builder = tauri::Builder::default();
    // Single-instance MUST be registered first so secondary launches immediately hand off & exit.
    // Skipped in `NOUS_TEST_INSTANCE=1` mode so automated tests never collide with or steal focus
    // from the user's running production desktop app.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if !should_skip_single_instance(test_instance) {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(route) = extract_nous_deep_link_from_args(&args) {
                let _ = dispatch_validated_hash_route(app, &route);
            } else {
                focus_main_window(app);
            }
        }));
    }

    builder = builder
        .register_uri_scheme_protocol(NOUS_APP_SCHEME, |ctx, request| {
            build_nous_app_http_response(ctx.app_handle(), &request)
        })
        .register_uri_scheme_protocol("nous-visual", |ctx, request| {
            let state = ctx.app_handle().try_state::<DesktopState>();
            build_inline_visual_http_response(
                state.as_deref().map(|s| &s.inline_visuals),
                &request,
            )
        })
        .register_uri_scheme_protocol("nous-plugin", |ctx, request| {
            let state = ctx.app_handle().try_state::<DesktopState>();
            build_plugin_surface_http_response(
                state.as_deref().map(|s| &s.plugin_surfaces),
                &request,
            )
        });

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_global_shortcut::Builder::new().build());
    }

    // Persist window size, position, and maximized state ONLY for `"main"` (exclude VISIBLE so
    // tray-hidden apps reopen visibly, and filter out ephemeral `nous-popout-*` UUID windows and
    // transient `"nous-spotlight"` HUD so `.window-state.json` never grows unboundedly).
    // Skipped in `NOUS_TEST_INSTANCE=1` mode so user `.window-state.json` is never modified.
    if !test_instance {
        builder = builder.plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
                .with_filter(|label| should_persist_window_state_for_label(label))
                .build(),
        );
    }

    let test_data_dir_for_setup = test_data_dir.clone();
    let app = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(DesktopState {
            profile: Mutex::new(initial_profile),
            hub_url: Mutex::new(initial_hub_url),
            dropped_files: DroppedFileAllowlist::new(),
            inline_visuals: InlineVisualStore::new(),
            plugin_surfaces: PluginSurfaceStore::new(),
            web_preview_allowlist: WebPreviewAllowlist::new(),
            new_window_rate_limiter: NewWindowRateLimiter::new(),
            drag_hover_by_window: PerWindowDragHoverState::new(),
            is_quitting: AtomicBool::new(false),
            hide_seq: AtomicU64::new(0),
            mac_vibrancy_active: AtomicBool::new(false),
            fullscreen_by_window: Mutex::new(HashMap::new()),
            fullscreen_probe_by_window: Mutex::new(FullscreenResizeProbeState::new()),
            tray_status_item: Mutex::new(None),
            tray_pending_item: Mutex::new(None),
            menu_always_on_top_item: Mutex::new(None),
            popout_registry: PopoutWindowRegistry::new(),
            pending_deep_link: Mutex::new(None),
            zoom_by_window: Mutex::new(HashMap::new()),
            launch_binary: capture_current_binary_fingerprint(),
            pending_update: Mutex::new(None),
            global_shortcut: Mutex::new(GlobalShortcutStatus::default()),
            global_shortcut_config_path: Mutex::new(None),
            spotlight_pinned_or_busy: AtomicBool::new(false),
            last_notification_route: Mutex::new(None),
            test_instance,
            test_data_dir,
            test_credentials: InMemoryCredentialStore::new(),
        })
        .manage(QuitGuardState::new())
        .invoke_handler(tauri::generate_handler![
            get_desktop_info,
            get_window_fullscreen_state,
            window_minimize,
            window_toggle_maximize,
            window_close,
            window_is_maximized,
            window_start_dragging,
            set_window_always_on_top,
            get_window_always_on_top,
            open_route_window,
            get_global_shortcut,
            set_global_shortcut,
            toggle_spotlight_hud,
            hide_spotlight_hud,
            set_spotlight_pinned_or_busy,
            focus_main_with_route,
            get_local_profile_credentials,
            set_tray_status,
            open_external_url,
            allow_web_preview_url,
            clear_web_preview_allowlist,
            web_preview_open,
            web_preview_set_bounds,
            web_preview_navigate,
            web_preview_close,
            open_local_file_in_app,
            save_and_open_remote_preview_file,
            save_hub_credential,
            load_hub_credential,
            set_window_theme,
            set_window_theme_chrome,
            register_inline_visual,
            unregister_inline_visual,
            register_plugin_surface,
            unregister_plugin_surface,
            confirm_quit_ack,
            confirm_app_quit,
            set_window_title,
            set_badge_count,
            ensure_notification_permission,
            send_native_notification,
            get_autostart_enabled,
            set_autostart_enabled,
            read_dropped_file_base64,
            take_pending_deep_link,
            set_webview_zoom,
            collect_desktop_diagnostics,
            check_for_update,
            check_local_binary_update,
            install_update,
            relaunch_desktop_app,
            read_clipboard_text,
            open_macos_privacy_pane,
            trigger_macos_cua_permission_prompt,
            reveal_cua_helper_in_finder,
            reset_macos_cua_permissions,
            get_web_bundle_status,
            sync_hub_web_bundle,
            set_web_bundle_follow_hub,
            reset_web_bundle_to_builtin,
            confirm_web_bundle_boot,
            save_web_prefs_bridge,
            take_web_prefs_bridge
        ])
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if id.starts_with("app:") {
                dispatch_app_menu_event(app, id);
            }
        })
        .setup(move |app| {
            // Initialize persistent Web Bundle cache store under `<app_data_dir>/web-bundles/`
            // (or `<NOUS_TEST_DATA_DIR>/web-bundles/` in isolated test-instance mode).
            let web_bundles_root = web_bundle::resolve_web_bundles_root_dir(
                app.path().app_data_dir().ok(),
                test_data_dir_for_setup.as_deref(),
            );
            let web_bundle_store = Arc::new(WebBundleStore::new(
                web_bundles_root,
                env!("CARGO_PKG_VERSION").to_string(),
            ));
            app.manage(Arc::clone(&web_bundle_store));

            // Create the main window programmatically from tauri.conf.json so we can attach
            // strict external-link guards (`on_new_window` + `on_navigation`) and work-area clamping.
            let mut win_config = app
                .config()
                .app
                .windows
                .first()
                .cloned()
                .ok_or("Missing main window configuration in tauri.conf.json")?;

            let cold_boot_bundle_id = web_bundle_store
                .active_bundle_dir()
                .and_then(|_| web_bundle_store.active_bundle_id());
            let startup_deep_link_route = if !test_instance {
                let cli_args: Vec<String> = std::env::args().skip(1).collect();
                extract_nous_deep_link_from_args(&cli_args)
            } else {
                None
            };
            if let Some(ref deep_link_route) = startup_deep_link_route {
                if let Ok(resolved_url) =
                    resolve_popout_webview_url(cold_boot_bundle_id.is_some(), deep_link_route)
                {
                    win_config.url = resolved_url;
                }
            } else if cold_boot_bundle_id.is_some() {
                if let Ok(nous_app_url) = Url::parse(format_nous_app_url()) {
                    win_config.url = WebviewUrl::External(nous_app_url);
                }
            }

            let app_for_new_win = app.handle().clone();
            let app_for_nav = app.handle().clone();

            let mut win_builder =
                WebviewWindowBuilder::from_config(app.handle(), &win_config)?
                    .zoom_hotkeys_enabled(false);
            #[cfg(target_os = "windows")]
            {
                win_builder = win_builder.decorations(false).resizable(true).shadow(true);
            }
            #[cfg(target_os = "macos")]
            if !test_instance {
                win_builder = win_builder.transparent(true);
            }
            if let Some(ref test_dir) = test_data_dir_for_setup {
                let webview_data_dir = test_dir.join("webview-data");
                let _ = fs::create_dir_all(&webview_data_dir);
                win_builder = win_builder.data_directory(webview_data_dir);
            }
            if start_hidden {
                win_builder = win_builder.visible(false);
            }

            let main_win = win_builder
                .on_new_window(move |url, _features| {
                    handle_cockpit_new_window(&app_for_new_win, &url)
                })
                .on_navigation(move |url| handle_cockpit_navigation(&app_for_nav, url))
                .build()?;

            #[cfg(target_os = "macos")]
            if !test_instance {
                if main_win.set_effects(build_macos_sidebar_effects()).is_ok() {
                    if let Some(state) = app.try_state::<DesktopState>() {
                        state.mac_vibrancy_active.store(true, Ordering::SeqCst);
                    }
                }
            }

            // Arm 10s auto-rollback watchdog when cold-booting into a hot-reloaded Hub bundle.
            if let Some(bundle_id) = cold_boot_bundle_id {
                arm_web_bundle_boot_watchdog(app.handle(), &web_bundle_store, &bundle_id);
            }

            // Clamp initial/restored window safely inside the active monitor's usable work area
            // (prevents Windows 1279x727 taskbar clipping and off-screen restores).
            let _ = main_win;
            if !start_hidden {
                if let Some(main_window) = app.get_window("main") {
                    clamp_window_to_monitor_work_area(&main_window);
                }
            }

            // Attach full localized macOS application menu bar (Windows/Linux keep clean frameless
            // topbar without a light-mode native Win32/GTK menu strip).
            #[cfg(target_os = "macos")]
            if !test_instance {
                let (app_menu, always_on_top_item) = build_app_menu(app)?;
                if let Some(state) = app.try_state::<DesktopState>() {
                    if let Ok(mut slot) = state.menu_always_on_top_item.lock() {
                        *slot = Some(always_on_top_item);
                    }
                }
                app.set_menu(app_menu)?;
            }

            // Initialize global shortcut config path & restore persisted global shortcut (skipped in test_instance mode).
            let shortcut_cfg_path = resolve_global_shortcut_config_path(
                app.path().app_data_dir().ok().as_deref(),
                test_data_dir_for_setup.as_deref(),
            );
            if let Some(state) = app.try_state::<DesktopState>() {
                if let Ok(mut slot) = state.global_shortcut_config_path.lock() {
                    *slot = shortcut_cfg_path.clone();
                }
                if let Some(ref path) = shortcut_cfg_path {
                    if let Some(saved) = load_global_shortcut_config_from(path) {
                        if let Some(spec) = saved.shortcut {
                            let _ = apply_global_shortcut_impl(app.handle(), &state, Some(spec), false);
                        }
                    }
                }
            }

            // Wire OS notification click-to-jump handler (bringing `"main"` to foreground and
            // dispatching `nous:navigate-route` for the notification's validated hash route).
            if !test_instance {
                let app_for_notif = app.handle().clone();
                let _ = app.notification().on_action(move |action| {
                    let from_extra = action
                        .notification()
                        .and_then(|n| n.extra().get("hashRoute"))
                        .and_then(|v| v.as_str())
                        .map(ToOwned::to_owned);
                    let route_candidate = from_extra.or_else(|| {
                        app_for_notif
                            .try_state::<DesktopState>()
                            .and_then(|s| s.last_notification_route.lock().ok().and_then(|g| g.clone()))
                    });
                    if let Some(raw_route) = route_candidate {
                        if let Ok(clean_route) = validate_popout_hash_route(&raw_route) {
                            let _ = dispatch_validated_hash_route(&app_for_notif, &clean_route);
                            return;
                        }
                    }
                    focus_main_window(&app_for_notif);
                });
            }

            // Build localized Chinese system tray menu listing ONLY actually discovered local profiles.
            // Skipped in `NOUS_TEST_INSTANCE=1` mode so test instances never leave lingering tray
            // icons or collide with headless environments lacking a StatusNotifier daemon.
            if !test_instance {
                let discovered_profiles =
                    discover_local_profiles_in(resolve_profiles_root_dir().as_deref());
                let (tray_menu, tray_status_item, tray_pending_item) =
                    build_tray_menu(app, &discovered_profiles)?;
                if let Some(state) = app.try_state::<DesktopState>() {
                    if let Ok(mut slot) = state.tray_status_item.lock() {
                        *slot = Some(tray_status_item);
                    }
                    if let Ok(mut slot) = state.tray_pending_item.lock() {
                        *slot = Some(tray_pending_item);
                    }
                }
                let tray_icon = Image::new_owned(
                    render_branded_tray_icon_rgba("degraded"),
                    TRAY_ICON_SIZE,
                    TRAY_ICON_SIZE,
                );

                let _tray = TrayIconBuilder::with_id(TRAY_ID)
                    .icon(tray_icon)
                    .tooltip("Nous Agent OS Cockpit")
                    .menu(&tray_menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| {
                        dispatch_tray_menu_event(app, event.id.as_ref());
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let _ = toggle_main_window_internal(tray.app_handle());
                        }
                    })
                    .build(app)?;
            }

            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Detect macOS/cross-OS fullscreen transitions on resize and notify the window webview
            // so macOS Overlay titlebar clearance smoothly collapses from 80px to 12px in fullscreen.
            // Throttled/debounced during rapid drag resizes to avoid 60-120Hz synchronous AppKit
            // `window.is_fullscreen()` calls.
            WindowEvent::Resized(size) => {
                let app = window.app_handle();
                let should_probe = app
                    .try_state::<DesktopState>()
                    .and_then(|s| {
                        s.fullscreen_probe_by_window.lock().ok().map(|mut probe| {
                            probe.should_probe_fullscreen(
                                window.label(),
                                (size.width, size.height),
                                std::time::Instant::now(),
                            )
                        })
                    })
                    .unwrap_or(true);
                if !should_probe {
                    return;
                }
                let is_fs = window.is_fullscreen().unwrap_or(false);
                let transitioned = app
                    .try_state::<DesktopState>()
                    .and_then(|s| s.fullscreen_by_window.lock().ok().map(|mut map| {
                        record_window_fullscreen_transition(&mut map, window.label(), is_fs)
                    }))
                    .flatten();
                if let Some(next_fs) = transitioned {
                    let _ = window.emit(FULLSCREEN_CHANGED_EVENT, next_fs);
                    if let Some(webview) = app.get_webview(window.label()) {
                        let _ = webview.eval(&build_fullscreen_changed_dispatch_js(next_fs));
                    }
                }
            }
            WindowEvent::Destroyed => {
                let app = window.app_handle();
                close_web_preview_webview_for_host(app, window.label());
                if let Some(state) = app.try_state::<DesktopState>() {
                    if let Ok(mut map) = state.fullscreen_by_window.lock() {
                        map.remove(window.label());
                    }
                    if let Ok(mut probe) = state.fullscreen_probe_by_window.lock() {
                        probe.remove(window.label());
                    }
                    if let Ok(mut zooms) = state.zoom_by_window.lock() {
                        zooms.remove(window.label());
                    }
                    state.popout_registry.remove_by_label(window.label());
                    state.drag_hover_by_window.remove(window.label());
                }
            }
            // Auto-hide transient Spotlight HUD when it loses focus (unless pinned/busy).
            WindowEvent::Focused(false) => {
                let app = window.app_handle();
                let pinned_or_busy = app
                    .try_state::<DesktopState>()
                    .is_some_and(|s| s.spotlight_pinned_or_busy.load(Ordering::SeqCst));
                if should_hide_spotlight_on_blur(window.label(), pinned_or_busy) {
                    let _ = window.hide();
                }
            }
            // Sync native menu always-on-top checkmark when focus moves between windows
            // (and sync keyboard focus into WebView2 on Windows so Ctrl+K/B/, fire immediately).
            WindowEvent::Focused(true) => {
                if is_trusted_cockpit_webview_label(window.label())
                    && window.label() != SPOTLIGHT_WINDOW_LABEL
                {
                    let is_pinned = window.is_always_on_top().unwrap_or(false);
                    sync_always_on_top_menu_checkmark(window.app_handle(), is_pinned);
                }
                #[cfg(target_os = "windows")]
                if let Some(webview) = window.app_handle().get_webview(window.label()) {
                    let _ = webview.set_focus();
                }
            }
            // Notify WebView of native OS drag hover states (isolated per window & deduplicated).
            WindowEvent::DragDrop(DragDropEvent::Enter { .. })
            | WindowEvent::DragDrop(DragDropEvent::Over { .. }) => {
                let app = window.app_handle();
                let should_emit = app
                    .try_state::<DesktopState>()
                    .map(|s| s.drag_hover_by_window.enter_or_over(window.label()))
                    .unwrap_or(true);
                if should_emit {
                    if let Some(webview) = app.get_webview(window.label()) {
                        let _ = webview.eval(&build_drag_hover_dispatch_js(true));
                    }
                }
            }
            WindowEvent::DragDrop(DragDropEvent::Leave) => {
                let app = window.app_handle();
                let should_emit = app
                    .try_state::<DesktopState>()
                    .map(|s| s.drag_hover_by_window.leave_or_drop(window.label()))
                    .unwrap_or(false);
                if should_emit {
                    if let Some(webview) = app.get_webview(window.label()) {
                        let _ = webview.eval(&build_drag_hover_dispatch_js(false));
                    }
                }
            }
            // Record dropped paths in the allowlist and deliver true local OS paths to the WebView.
            WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                let app = window.app_handle();
                if let Some(state) = app.try_state::<DesktopState>() {
                    if state.drag_hover_by_window.leave_or_drop(window.label()) {
                        if let Some(webview) = app.get_webview(window.label()) {
                            let _ = webview.eval(&build_drag_hover_dispatch_js(false));
                        }
                    }
                    state.dropped_files.record_paths(paths);
                }
                let abs_paths: Vec<String> = paths
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                if !abs_paths.is_empty() {
                    if let Some(webview) = app.get_webview(window.label()) {
                        let js = build_file_drop_dispatch_js(&abs_paths);
                        let _ = webview.eval(&js);
                    }
                }
            }
            // Hide to tray on close unless confirmed quit, NOUS_QUIT_ON_CLOSE=1, or NOUS_TEST_INSTANCE=1
            // Spotlight HUD prevents close and hides so subsequent summons stay < 50ms.
            // Secondary pop-out windows always close and destroy cleanly (along with any child preview).
            WindowEvent::CloseRequested { api, .. } => {
                let app = window.app_handle();
                if window.label() == SPOTLIGHT_WINDOW_LABEL {
                    let quitting = app
                        .try_state::<DesktopState>()
                        .is_some_and(|s| s.is_quitting.load(Ordering::SeqCst));
                    if !quitting {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    return;
                }
                if window.label() != "main" {
                    close_web_preview_webview_for_host(app, window.label());
                    return;
                }
                hide_web_preview_webview_for_host(app, "main");
                let (quitting, test_instance_active) = app
                    .try_state::<DesktopState>()
                    .map(|s| (s.is_quitting.load(Ordering::SeqCst), s.test_instance))
                    .unwrap_or((false, false));
                let quit_on_close = should_quit_on_close(
                    test_instance_active,
                    std::env::var(ENV_NOUS_QUIT_ON_CLOSE).ok().as_deref(),
                );
                if !quitting && !quit_on_close {
                    api.prevent_close();
                    hide_main_window_safely(app, window);
                } else {
                    close_web_preview_webview_for_host(app, "main");
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building Nous Tauri v2 desktop cockpit");

    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        match event {
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                focus_main_window(app_handle);
            }
            tauri::RunEvent::Opened { urls } => {
                let raw_urls: Vec<String> = urls.iter().map(|u| u.as_str().to_string()).collect();
                if let Some(route) = extract_nous_deep_link_from_args(&raw_urls) {
                    let _ = dispatch_validated_hash_route(app_handle, &route);
                } else {
                    focus_main_window(app_handle);
                }
            }
            _ => {}
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app_handle, event);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("nous-tauri-test-{}-{}", label, nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolves_distinct_work_and_home_ports_without_profile_files() {
        let empty = make_temp_dir("empty");
        assert_eq!(
            resolve_profile_hub_url_in(Some(&empty), "work", false),
            "http://127.0.0.1:8787"
        );
        assert_eq!(
            resolve_profile_hub_url_in(Some(&empty), "home", false),
            "http://127.0.0.1:8788"
        );
        let _ = fs::remove_dir_all(empty);
    }

    #[test]
    fn parses_hub_url_priority_from_profile_json() {
        let public_url = r#"{"hub":{"publicBaseUrl":"https://hub.example.test/","port":8790},"node":{"hubWsUrl":"ws://192.0.2.10:8790/ws/node"}}"#;
        assert_eq!(
            parse_hub_url_from_profile_json(public_url).as_deref(),
            Some("https://hub.example.test")
        );

        let ws_only = r#"{"node":{"hubWsUrl":"ws://192.0.2.10:8790/ws/node"}}"#;
        assert_eq!(
            parse_hub_url_from_profile_json(ws_only).as_deref(),
            Some("http://192.0.2.10:8790")
        );

        let wss_only = r#"{"node":{"hubWsUrl":"wss://mesh.example.test:8443/ws/node?foo=1"}}"#;
        assert_eq!(
            parse_hub_url_from_profile_json(wss_only).as_deref(),
            Some("https://mesh.example.test:8443")
        );

        let port_only = r#"{"hub":{"port":9100}}"#;
        assert_eq!(
            parse_hub_url_from_profile_json(port_only).as_deref(),
            Some("http://127.0.0.1:9100")
        );
    }

    #[test]
    fn discovers_local_profiles_and_reads_credentials_safely() {
        let root = make_temp_dir("profiles");
        let work_dir = root.join("work");
        fs::create_dir_all(work_dir.join("secrets")).unwrap();
        fs::write(
            work_dir.join("profile.json"),
            r#"{"node":{"hubWsUrl":"ws://192.0.2.20:8790/ws/node"}}"#,
        )
        .unwrap();
        fs::write(
            work_dir.join("secrets").join("credentials.env"),
            "# comment\nexport NOUS_API_TOKEN=\"tok_work_secret_123\"\n",
        )
        .unwrap();

        let home_dir = root.join("home");
        fs::create_dir_all(&home_dir).unwrap();
        fs::write(home_dir.join("profile.json"), r#"{"hub":{"port":8788}}"#).unwrap();

        let discovered = discover_local_profiles_in(Some(&root));
        assert_eq!(discovered.len(), 2);
        assert_eq!(discovered[0].profile, "work");
        assert_eq!(discovered[0].hub_url, "http://192.0.2.20:8790");
        assert!(discovered[0].has_token);
        assert_eq!(discovered[1].profile, "home");
        assert_eq!(discovered[1].hub_url, "http://127.0.0.1:8788");
        assert!(!discovered[1].has_token);

        assert_eq!(
            read_profile_api_token_in(Some(&root), "work").as_deref(),
            Some("tok_work_secret_123")
        );
        // Reject path traversal profile names
        assert!(!is_safe_profile_name("../etc"));
        assert!(!is_safe_profile_name("work/sub"));
        assert_eq!(read_profile_api_token_in(Some(&root), "../work"), None);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn info_plist_enables_arbitrary_loads_without_local_networking_override() {
        let plist_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("Info.plist");
        let plist = fs::read_to_string(&plist_path).expect("Info.plist must exist");
        assert!(plist.contains("NSAppTransportSecurity"));
        assert!(plist.contains("NSAllowsArbitraryLoads"));
        // Apple ATS silently ignores NSAllowsArbitraryLoads when NSAllowsLocalNetworking is also set!
        assert!(!plist.contains("NSAllowsLocalNetworking"));
    }

    #[test]
    fn escapes_windows_and_cjk_paths_safely_in_drop_js() {
        let paths = vec![
            r"C:\Users\dev\repo\中文文件's.ts".to_string(),
            "/Users/dev/project/README.md".to_string(),
        ];
        let js = build_file_drop_dispatch_js(&paths);
        assert!(js.contains("nous:file-drop"));
        assert!(js.contains(r"C:\\Users\\dev\\repo\\中文文件's.ts"));
        assert!(js.contains("/Users/dev/project/README.md"));
    }

    #[test]
    fn builds_manual_check_updates_dispatch_event() {
        let js = build_check_updates_dispatch_js();
        assert!(js.contains("nous:check-updates"));
        assert!(js.contains("manual: true"));
    }

    #[test]
    fn computes_non_client_chrome_from_outer_minus_inner_with_os_fallbacks() {
        // Default Windows mode is frameless (`decorations(false)`) -> (0, 0) fallback;
        // explicit decorated mode retains conservative (16, 40) DWM fallback.
        let win_frameless_fallback =
            default_fallback_chrome_logical_for_os_with_mode("windows", true);
        assert_eq!(win_frameless_fallback, (0.0, 0.0));
        let win_decorated_fallback =
            default_fallback_chrome_logical_for_os_with_mode("windows", false);
        assert_eq!(win_decorated_fallback, (16.0, 40.0));
        assert_eq!(
            default_fallback_chrome_logical_for_os_with_mode("macos", false),
            (0.0, 0.0)
        );
        assert_eq!(
            default_fallback_chrome_logical_for_os_with_mode("linux", false),
            (0.0, 32.0)
        );
        assert_eq!(
            default_fallback_chrome_logical_for_os_with_mode("linux", true),
            (0.0, 0.0)
        );

        // Settled decorated Windows 150% DPI window: outer (2064x1349) - inner (2040x1290) = 24x59 phys = 16x39.33 logical
        let (cw, ch) = compute_non_client_chrome_logical(
            Some((2064, 1349)),
            Some((2040, 1290)),
            1.5,
            win_decorated_fallback,
        );
        assert!((cw - 16.0).abs() < 0.01);
        assert!((ch - (59.0 / 1.5)).abs() < 0.01);

        // Unsettled decorated Windows cold-start where outer == inner falls back conservatively to (16, 40)
        assert_eq!(
            compute_non_client_chrome_logical(
                Some((2040, 1290)),
                Some((2040, 1290)),
                1.5,
                win_decorated_fallback,
            ),
            (16.0, 40.0)
        );
        assert_eq!(
            compute_non_client_chrome_logical(
                None,
                Some((2040, 1290)),
                1.5,
                win_decorated_fallback,
            ),
            (16.0, 40.0)
        );

        // Frameless Windows cold-start where outer == inner stays exact (0, 0)
        assert_eq!(
            compute_non_client_chrome_logical(
                Some((2040, 1290)),
                Some((2040, 1290)),
                1.5,
                win_frameless_fallback,
            ),
            (0.0, 0.0)
        );

        // macOS Overlay titlebar reports outer == inner and keeps zero chrome
        assert_eq!(
            compute_non_client_chrome_logical(
                Some((2720, 1720)),
                Some((2720, 1720)),
                2.0,
                default_fallback_chrome_logical_for_os_with_mode("macos", false),
            ),
            (0.0, 0.0)
        );

        // Transient absurd delta above sanity cap falls back safely instead of collapsing window
        assert_eq!(
            compute_non_client_chrome_logical(
                Some((2500, 2000)),
                Some((1000, 500)),
                1.0,
                win_decorated_fallback,
            ),
            (16.0, 40.0)
        );
    }

    #[test]
    fn clamps_windows_inner_size_with_non_client_chrome_and_centers_in_work_area() {
        // Windows 14" laptop 1279x727 work area with real DWM chrome (16x40 logical px)
        let (inner_w, inner_h) = clamp_window_size_to_work_area_with_chrome(
            DEFAULT_WINDOW_WIDTH,
            DEFAULT_WINDOW_HEIGHT,
            1279.0,
            727.0,
            MIN_WINDOW_WIDTH,
            MIN_WINDOW_HEIGHT,
            16.0,
            40.0,
        );
        assert_eq!((inner_w, inner_h), (1231.0, 655.0));
        assert!(inner_w + 16.0 <= 1279.0 - WORK_AREA_MARGIN);
        assert!(inner_h + 40.0 <= 727.0 - WORK_AREA_MARGIN);
        assert!(inner_w >= MIN_WINDOW_WIDTH);
        assert!(inner_h >= MIN_WINDOW_HEIGHT);

        // Windows 1024x768 screen with 48px taskbar (work area 1024x720) + 16x40 chrome
        let (w1024, h1024) = clamp_window_size_to_work_area_with_chrome(
            DEFAULT_WINDOW_WIDTH,
            DEFAULT_WINDOW_HEIGHT,
            1024.0,
            720.0,
            MIN_WINDOW_WIDTH,
            MIN_WINDOW_HEIGHT,
            16.0,
            40.0,
        );
        assert_eq!((w1024, h1024), (976.0, 648.0));
        assert!(w1024 + 16.0 <= 1024.0);
        assert!(h1024 + 40.0 <= 720.0);

        // Tight 1280x672 work area (1080p@150% with 48px taskbar): outer height stays <= 672
        let (wtight, htight) = clamp_window_size_to_work_area_with_chrome(
            DEFAULT_WINDOW_WIDTH,
            DEFAULT_WINDOW_HEIGHT,
            1280.0,
            672.0,
            MIN_WINDOW_WIDTH,
            MIN_WINDOW_HEIGHT,
            16.0,
            40.0,
        );
        assert!(wtight + 16.0 <= 1280.0);
        assert_eq!(htight, MIN_WINDOW_HEIGHT);
        assert!(htight + 40.0 <= 672.0);

        // Ultra-compact 800x600 work area with Windows chrome never overflows taskbar
        let (wsmall, hsmall) = clamp_window_size_to_work_area_with_chrome(
            DEFAULT_WINDOW_WIDTH,
            DEFAULT_WINDOW_HEIGHT,
            800.0,
            600.0,
            MIN_WINDOW_WIDTH,
            MIN_WINDOW_HEIGHT,
            16.0,
            40.0,
        );
        assert!(wsmall + 16.0 <= 800.0);
        assert!(hsmall + 40.0 <= 600.0);

        // Centering strictly inside work area keeps bottom above taskbar (1279x727 @ 1.5x = 1919x1091 phys)
        let outer_w_phys = ((inner_w + 16.0) * 1.5).ceil() as u32;
        let outer_h_phys = ((inner_h + 40.0) * 1.5).ceil() as u32;
        let (px, py) = center_position_in_work_area(0, 0, 1919, 1091, outer_w_phys, outer_h_phys);
        assert!(px >= 0);
        assert!(py >= 0);
        assert!(px + outer_w_phys as i32 <= 1919);
        assert!(py + outer_h_phys as i32 <= 1091);

        // Secondary monitor with negative X and top menu bar offset (Y = 50)
        let (sx, sy) = center_position_in_work_area(-1920, 50, 1920, 1030, 1360, 860);
        assert_eq!((sx, sy), (-1920 + 280, 50 + 85));
        assert!(sy >= 50);
        assert!(sy + 860 <= 50 + 1030);
    }

    #[test]
    fn tolerates_windows_dwm_edge_shadow_without_forcing_recenter() {
        let win_tol_logical = default_bounds_overflow_tolerance_logical_for_os("windows");
        assert_eq!(win_tol_logical, 10.0);
        assert_eq!(default_bounds_overflow_tolerance_logical_for_os("macos"), 0.0);
        assert_eq!(default_bounds_overflow_tolerance_logical_for_os("linux"), 0.0);

        let win_tol_1x = (win_tol_logical * 1.0).ceil() as i32;
        assert_eq!(win_tol_1x, 10);

        // Windows 10/11 ~7px invisible DWM border at left/right/bottom edges must stay in place
        assert!(!window_bounds_overflow_work_area(
            -7, 0, 1360, 860, 0, 0, 1920, 1040, win_tol_1x
        ));
        assert!(!window_bounds_overflow_work_area(
            567, 0, 1360, 860, 0, 0, 1920, 1040, win_tol_1x
        ));
        assert!(!window_bounds_overflow_work_area(
            100, 187, 1360, 860, 0, 0, 1920, 1040, win_tol_1x
        ));
        assert!(!window_bounds_overflow_work_area(
            -10, 0, 1360, 860, 0, 0, 1920, 1040, win_tol_1x
        ));

        // Truly off-screen windows (-50px or past 10px tolerance) must trigger recenter/clamp
        assert!(window_bounds_overflow_work_area(
            -50, 100, 1360, 860, 0, 0, 1920, 1040, win_tol_1x
        ));
        assert!(window_bounds_overflow_work_area(
            -11, 0, 1360, 860, 0, 0, 1920, 1040, win_tol_1x
        ));
        assert!(window_bounds_overflow_work_area(
            610, 100, 1360, 860, 0, 0, 1920, 1040, win_tol_1x
        ));
        assert!(window_bounds_overflow_work_area(
            100, 230, 1360, 860, 0, 0, 1920, 1040, win_tol_1x
        ));
        // Top edge stays strict so the titlebar cannot drift above the visible work area
        assert!(window_bounds_overflow_work_area(
            100, -7, 1360, 860, 0, 0, 1920, 1040, win_tol_1x
        ));

        // Centering an off-screen (-50px) window lands strictly inside work area
        let (cx, cy) = center_position_in_work_area(0, 0, 1920, 1040, 1360, 860);
        assert_eq!((cx, cy), (280, 90));
        assert!(!window_bounds_overflow_work_area(
            cx, cy, 1360, 860, 0, 0, 1920, 1040, win_tol_1x
        ));

        // Windows 150% DPI scales the 10px logical tolerance to 15px physical (~11px DWM shadow)
        let win_tol_150 = (win_tol_logical * 1.5).ceil() as i32;
        assert_eq!(win_tol_150, 15);
        assert!(!window_bounds_overflow_work_area(
            -11, 0, 1360, 860, 0, 0, 1920, 1008, win_tol_150
        ));
        assert!(window_bounds_overflow_work_area(
            -50, 0, 1360, 860, 0, 0, 1920, 1008, win_tol_150
        ));

        // Secondary monitor with negative X origin respects the same 10px Windows tolerance
        assert!(!window_bounds_overflow_work_area(
            -1927, 0, 1360, 860, -1920, 0, 1920, 1040, win_tol_1x
        ));
        assert!(window_bounds_overflow_work_area(
            -1970, 0, 1360, 860, -1920, 0, 1920, 1040, win_tol_1x
        ));

        // Non-Windows platforms keep strict zero edge tolerance
        assert!(window_bounds_overflow_work_area(
            -7, 0, 1360, 860, 0, 0, 1920, 1040, 0
        ));
    }

    #[test]
    fn validates_allowed_external_urls_and_rejects_dangerous_schemes() {
        assert!(is_allowed_external_url("https://github.com/dawnforge2026/nous"));
        assert!(is_allowed_external_url("http://127.0.0.1:8787/health"));
        assert!(is_allowed_external_url("  https://example.org/docs?a=1#top  "));

        assert!(!is_allowed_external_url("file:///etc/passwd"));
        assert!(!is_allowed_external_url("javascript:alert(1)"));
        assert!(!is_allowed_external_url("data:text/html,<script>alert(1)</script>"));
        assert!(!is_allowed_external_url("vbscript:msgbox(1)"));
        assert!(!is_allowed_external_url("ftp://example.org/file"));
        assert!(!is_allowed_external_url("about:blank"));
        assert!(!is_allowed_external_url(""));
        assert!(!is_allowed_external_url("/relative/path"));
    }

    #[test]
    fn validates_internal_app_navigation_urls() {
        let tauri_url = Url::parse("tauri://localhost/index.html").unwrap();
        let http_tauri = Url::parse("http://tauri.localhost/").unwrap();
        let https_tauri = Url::parse("https://tauri.localhost/settings").unwrap();
        let about_blank = Url::parse("about:blank").unwrap();
        let about_srcdoc = Url::parse("about:srcdoc").unwrap();
        let about_srcdoc_anchor = Url::parse("about:srcdoc#chart").unwrap();
        let vite_ip = Url::parse("http://127.0.0.1:5173/").unwrap();
        let vite_host = Url::parse("http://localhost:5173/workspace").unwrap();

        // Always allowed in both release (allow_dev_server = false) and debug (true)
        for url in [
            &tauri_url,
            &http_tauri,
            &https_tauri,
            &about_blank,
            &about_srcdoc,
            &about_srcdoc_anchor,
        ] {
            assert!(is_internal_app_navigation_url_with_dev(url, false));
            assert!(is_internal_app_navigation_url_with_dev(url, true));
            assert!(is_internal_app_navigation_url(url));
        }

        // Local Vite dev server MUST be blocked in release mode and allowed only in debug mode
        assert!(!is_internal_app_navigation_url_with_dev(&vite_ip, false));
        assert!(!is_internal_app_navigation_url_with_dev(&vite_host, false));
        assert!(is_internal_app_navigation_url_with_dev(&vite_ip, true));
        assert!(is_internal_app_navigation_url_with_dev(&vite_host, true));
        assert_eq!(
            is_internal_app_navigation_url(&vite_ip),
            cfg!(debug_assertions)
        );
        assert_eq!(
            is_internal_app_navigation_url(&vite_host),
            cfg!(debug_assertions)
        );

        // External / dangerous / unsupported origins are always rejected
        for blocked in [
            "https://github.com/dawnforge2026/nous",
            "http://127.0.0.1:8787/",
            "https://localhost:5173/",
            "file:///etc/passwd",
            "about:preferences",
            "about:srcdoc?x=1",
        ] {
            let parsed = Url::parse(blocked).unwrap();
            assert!(!is_internal_app_navigation_url_with_dev(&parsed, false));
            assert!(!is_internal_app_navigation_url_with_dev(&parsed, true));
            assert!(!is_internal_app_navigation_url(&parsed));
        }
    }

    #[test]
    fn normalizes_hub_credential_keys_consistently() {
        assert_eq!(
            normalize_hub_credential_key("HTTPS://Hub.Example.Test:8787/").as_deref(),
            Some("https://hub.example.test:8787")
        );
        assert_eq!(
            normalize_hub_credential_key("http://192.0.2.10:8787/api?x=1#frag").as_deref(),
            Some("http://192.0.2.10:8787/api")
        );
        assert_eq!(normalize_hub_credential_key("file:///tmp/hub"), None);
        assert_eq!(normalize_hub_credential_key("not-a-url"), None);
    }

    #[test]
    fn validates_save_hub_credential_inputs_and_formats_actionable_errors() {
        let (key, token) =
            validate_save_hub_credential_inputs("HTTPS://Hub.Example.Test:8787/", "  tok_abc  ")
                .expect("valid inputs should pass");
        assert_eq!(key, "https://hub.example.test:8787");
        assert_eq!(token, "tok_abc");

        let bad_url = validate_save_hub_credential_inputs("file:///tmp/hub", "tok_secret_xyz")
            .expect_err("non-http(s) hub URL must fail");
        assert!(bad_url.contains("Invalid Hub URL"));
        assert!(!bad_url.contains("tok_secret_xyz"));

        let empty_tok = validate_save_hub_credential_inputs("http://127.0.0.1:8787", "   ")
            .expect_err("empty token must fail");
        assert!(empty_tok.contains("must not be empty"));

        let err_msg = format_keyring_save_error("save Hub API token in", "keychain locked");
        assert!(err_msg.contains("OS credential store"));
        assert!(err_msg.contains("keychain locked"));
        assert!(err_msg.contains("unlock keyring"));
    }

    #[test]
    fn renders_32x32_branded_tray_icon_with_distinct_status_dots() {
        let online = render_branded_tray_icon_rgba("online");
        let degraded = render_branded_tray_icon_rgba("degraded");
        let offline = render_branded_tray_icon_rgba("offline");

        let expected_len = (TRAY_ICON_SIZE * TRAY_ICON_SIZE * 4) as usize;
        assert_eq!(online.len(), expected_len);
        assert_eq!(degraded.len(), expected_len);
        assert_eq!(offline.len(), expected_len);

        // Outer top-left corner (0, 0) must stay transparent (rounded squircle)
        assert_eq!(online[3], 0);

        // Center of Prism Facet inner diamond at (15, 14) must be bright opaque crystal white-blue
        let inner_idx = (14 * TRAY_ICON_SIZE as usize + 15) * 4;
        assert!(online[inner_idx] >= 220);
        assert!(online[inner_idx + 1] >= 230);
        assert!(online[inner_idx + 2] >= 245);
        assert_eq!(online[inner_idx + 3], 255);

        // Top cyan facet at (15, 8) must have crisp cyan-blue tint (B > R, G > R)
        let top_idx = (8 * TRAY_ICON_SIZE as usize + 15) * 4;
        assert_eq!(online[top_idx + 3], 255);
        assert!(online[top_idx + 2] > online[top_idx]);
        assert!(online[top_idx + 1] > online[top_idx]);

        // Status indicator dot center at (25, 25) must show distinct emerald/amber/crimson colors
        let dot_idx = (25 * TRAY_ICON_SIZE as usize + 25) * 4;
        assert_eq!(&online[dot_idx..dot_idx + 4], &[16, 185, 129, 255]);
        assert_eq!(&degraded[dot_idx..dot_idx + 4], &[245, 158, 11, 255]);
        assert_eq!(&offline[dot_idx..dot_idx + 4], &[239, 68, 68, 255]);
    }

    #[test]
    fn enforces_dropped_file_allowlist_and_size_cap() {
        let dir = make_temp_dir("drop-allowlist");
        let allowed_file = dir.join("screenshot.png");
        let forbidden_file = dir.join("secret.env");
        let png_bytes = b"\x89PNG\r\n\x1a\nhello-nous";
        fs::write(&allowed_file, png_bytes).unwrap();
        fs::write(&forbidden_file, b"SECRET=do-not-read").unwrap();

        let allowlist = DroppedFileAllowlist::new();
        // Before any drop event, both files MUST be denied
        assert!(allowlist
            .read_file_base64(&allowed_file.to_string_lossy())
            .is_err());
        assert!(allowlist
            .read_file_base64(&forbidden_file.to_string_lossy())
            .is_err());

        // Record ONLY allowed_file from a Drop event
        allowlist.record_paths(std::slice::from_ref(&allowed_file));

        // Non-dropped sibling file MUST STILL be denied
        assert!(allowlist
            .read_file_base64(&forbidden_file.to_string_lossy())
            .is_err());

        // Dropped file reads cleanly with accurate MIME type and base64 payload
        let payload = allowlist
            .read_file_base64(&allowed_file.to_string_lossy())
            .expect("dropped file should be readable");
        assert_eq!(payload.filename, "screenshot.png");
        assert_eq!(payload.mime_type, "image/png");
        assert_eq!(payload.byte_size, png_bytes.len() as u64);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(&payload.base64)
                .unwrap(),
            png_bytes
        );

        // Even if dropped, files larger than 20 MiB MUST be rejected before reading into memory
        let huge_file = dir.join("oversized.bin");
        {
            let f = fs::File::create(&huge_file).unwrap();
            f.set_len(MAX_DROPPED_FILE_BYTES + 1).unwrap();
        }
        allowlist.record_paths(std::slice::from_ref(&huge_file));
        let err = allowlist
            .read_file_base64(&huge_file.to_string_lossy())
            .expect_err("oversized dropped file must be rejected");
        assert!(err.contains("20 MiB"));

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn infers_video_and_media_mime_types_accurately() {
        assert_eq!(infer_mime_type(Path::new("recording.mov")), "video/quicktime");
        assert_eq!(infer_mime_type(Path::new("SCREEN_CAST.MOV")), "video/quicktime");
        assert_eq!(infer_mime_type(Path::new("demo.mp4")), "video/mp4");
        assert_eq!(infer_mime_type(Path::new("clip.m4v")), "video/mp4");
        assert_eq!(infer_mime_type(Path::new("capture.webm")), "video/webm");
        assert_eq!(infer_mime_type(Path::new("shot.png")), "image/png");
        assert_eq!(
            infer_mime_type(Path::new("archive.unknown")),
            "application/octet-stream"
        );
    }

    #[test]
    fn builds_drag_hover_and_native_action_dispatch_js() {
        let hover_on = build_drag_hover_dispatch_js(true);
        assert!(hover_on.contains("nous:drag-hover"));
        assert!(hover_on.contains("\"active\":true"));

        let hover_off = build_drag_hover_dispatch_js(false);
        assert!(hover_off.contains("\"active\":false"));

        let action_js = build_native_action_dispatch_js("open-settings");
        assert!(action_js.contains("nous:native-action"));
        assert!(action_js.contains("\"action\":\"open-settings\""));

        let quit_js = build_native_action_dispatch_js("quit-requested");
        assert!(quit_js.contains("nous:native-action"));
        assert!(quit_js.contains("\"action\":\"quit-requested\""));
    }

    #[test]
    fn inline_visual_store_enforces_lru_eviction_unregister_and_size_limit() {
        let store = InlineVisualStore::new();
        assert!(store.is_empty());

        // Oversized (> 2 MiB) payloads MUST be rejected cleanly
        let huge = "x".repeat(INLINE_VISUAL_MAX_BYTES + 1);
        let err = store
            .register(huge)
            .expect_err("payload > 2 MiB must be rejected");
        assert!(err.contains("2 MiB"));
        assert!(store.is_empty());

        // Fill up to default 128-entry cap
        let mut tokens = Vec::with_capacity(INLINE_VISUAL_MAX_ENTRIES);
        for i in 0..INLINE_VISUAL_MAX_ENTRIES {
            let tok = store
                .register(format!("<div>visual-{}</div>", i))
                .expect("valid HTML should register");
            tokens.push(tok);
        }
        assert_eq!(store.len(), INLINE_VISUAL_MAX_ENTRIES);

        // Touch tokens[0] via lookup so it becomes MRU; tokens[1] is now the LRU victim
        assert_eq!(
            store.get(&tokens[0]).as_deref(),
            Some("<div>visual-0</div>")
        );

        let extra = store
            .register("<div>visual-extra</div>".to_string())
            .expect("registering 129th entry should evict LRU");
        assert_eq!(store.len(), INLINE_VISUAL_MAX_ENTRIES);
        assert!(store.contains_token(&tokens[0]));
        assert!(!store.contains_token(&tokens[1]));
        assert_eq!(store.get(&tokens[1]), None);
        assert_eq!(
            store.get(&extra).as_deref(),
            Some("<div>visual-extra</div>")
        );

        // Unregister works with bare token, non-Windows scheme URL, and Windows localhost URL
        assert!(store.unregister(&extra));
        assert!(!store.contains_token(&extra));

        let non_win_url = format_inline_visual_url_for_os(&tokens[0], false);
        assert_eq!(non_win_url, format!("nous-visual://localhost/{}", tokens[0]));
        assert!(store.unregister(&non_win_url));
        assert!(!store.contains_token(&tokens[0]));

        let win_url = format_inline_visual_url_for_os(&tokens[2], true);
        assert_eq!(win_url, format!("http://nous-visual.localhost/{}", tokens[2]));
        assert!(store.unregister(&win_url));
        assert!(!store.contains_token(&tokens[2]));

        // Path traversal / invalid tokens are rejected cleanly
        assert_eq!(extract_inline_visual_token("/../etc/passwd"), None);
        assert_eq!(extract_inline_visual_token("nous-visual://evil.example/abc"), None);
        assert_eq!(extract_inline_visual_token("http://example.com/abc"), None);
        assert!(!store.unregister("../etc/passwd"));
    }

    #[test]
    fn nous_visual_protocol_response_enforces_strict_csp_nosniff_and_404() {
        let store = InlineVisualStore::new();
        let html = "<!doctype html><html><body><script>1+1</script></body></html>";
        let token = store.register(html.to_string()).unwrap();

        let get_req = tauri::http::Request::builder()
            .method(tauri::http::Method::GET)
            .uri(format!("nous-visual://localhost/{}", token))
            .body(Vec::new())
            .unwrap();
        let res = build_inline_visual_http_response(Some(&store), &get_req);
        assert_eq!(res.status(), tauri::http::StatusCode::OK);
        assert_eq!(
            res.headers()
                .get("Content-Type")
                .and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            res.headers()
                .get("Content-Security-Policy")
                .and_then(|v| v.to_str().ok()),
            Some(INLINE_VISUAL_CSP)
        );
        assert_eq!(
            res.headers()
                .get("X-Content-Type-Options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            res.headers()
                .get("Cache-Control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(res.body().as_slice(), html.as_bytes());

        // Windows-style URI path works identically
        let win_req = tauri::http::Request::builder()
            .method(tauri::http::Method::GET)
            .uri(format!("http://nous-visual.localhost/{}", token))
            .body(Vec::new())
            .unwrap();
        let win_res = build_inline_visual_http_response(Some(&store), &win_req);
        assert_eq!(win_res.status(), tauri::http::StatusCode::OK);
        assert_eq!(win_res.body().as_slice(), html.as_bytes());

        // Unknown token returns 404 text/plain with nosniff + no-store
        let missing_req = tauri::http::Request::builder()
            .method(tauri::http::Method::GET)
            .uri("nous-visual://localhost/00000000-0000-0000-0000-000000000000")
            .body(Vec::new())
            .unwrap();
        let missing_res = build_inline_visual_http_response(Some(&store), &missing_req);
        assert_eq!(missing_res.status(), tauri::http::StatusCode::NOT_FOUND);
        assert_eq!(
            missing_res
                .headers()
                .get("Content-Type")
                .and_then(|v| v.to_str().ok()),
            Some("text/plain; charset=utf-8")
        );
        assert_eq!(
            missing_res
                .headers()
                .get("X-Content-Type-Options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );

        // Non-GET/HEAD method returns 405
        let post_req = tauri::http::Request::builder()
            .method(tauri::http::Method::POST)
            .uri(format!("nous-visual://localhost/{}", token))
            .body(Vec::new())
            .unwrap();
        let post_res = build_inline_visual_http_response(Some(&store), &post_req);
        assert_eq!(
            post_res.status(),
            tauri::http::StatusCode::METHOD_NOT_ALLOWED
        );
    }

    #[test]
    fn rejects_nous_visual_top_level_navigation_and_external_browser_leak() {
        for raw in [
            "nous-visual://localhost/550e8400-e29b-41d4-a716-446655440000",
            "http://nous-visual.localhost/550e8400-e29b-41d4-a716-446655440000",
            "https://nous-visual.localhost/550e8400-e29b-41d4-a716-446655440000",
        ] {
            let parsed = Url::parse(raw).unwrap();
            assert!(!is_internal_app_navigation_url_with_dev(&parsed, false));
            assert!(!is_internal_app_navigation_url_with_dev(&parsed, true));
            assert!(!is_internal_app_navigation_url(&parsed));
            assert!(!is_allowed_external_url(raw));
        }
        assert!(!is_allowed_external_url("http://tauri.localhost/"));
        assert!(!is_allowed_external_url("http://nous-app.localhost/"));
        assert!(!is_allowed_external_url("https://nous-app.localhost/"));
        assert!(!is_allowed_external_url("nous-app://localhost/"));
    }

    #[test]
    fn plugin_surface_store_enforces_lru_eviction_unregister_and_size_limit() {
        let store = PluginSurfaceStore::new();
        assert!(store.is_empty());

        // Oversized (> 4 MiB) payloads MUST be rejected cleanly
        let huge = "x".repeat(PLUGIN_SURFACE_MAX_BYTES + 1);
        let err = store
            .register(huge)
            .expect_err("payload > 4 MiB must be rejected");
        assert!(err.contains("4 MiB"));
        assert!(store.is_empty());

        // Fill up to 64-entry cap
        let mut tokens = Vec::with_capacity(PLUGIN_SURFACE_MAX_ENTRIES);
        for i in 0..PLUGIN_SURFACE_MAX_ENTRIES {
            let tok = store
                .register(format!("<div>plugin-{}</div>", i))
                .expect("valid plugin HTML should register");
            tokens.push(tok);
        }
        assert_eq!(store.len(), PLUGIN_SURFACE_MAX_ENTRIES);

        // Touch tokens[0] via lookup so it becomes MRU; tokens[1] is now the LRU victim
        assert_eq!(
            store.get(&tokens[0]).as_deref(),
            Some("<div>plugin-0</div>")
        );

        let extra = store
            .register("<div>plugin-extra</div>".to_string())
            .expect("registering 65th entry should evict LRU");
        assert_eq!(store.len(), PLUGIN_SURFACE_MAX_ENTRIES);
        assert!(store.contains_token(&tokens[0]));
        assert!(!store.contains_token(&tokens[1]));
        assert_eq!(store.get(&tokens[1]), None);
        assert_eq!(
            store.get(&extra).as_deref(),
            Some("<div>plugin-extra</div>")
        );

        // Unregister works with bare token, non-Windows scheme URL, and Windows localhost URL
        assert!(store.unregister(&extra));
        assert!(!store.contains_token(&extra));

        let non_win_url = format_plugin_surface_url_for_os(&tokens[0], false);
        assert_eq!(non_win_url, format!("nous-plugin://localhost/{}", tokens[0]));
        assert!(store.unregister(&non_win_url));
        assert!(!store.contains_token(&tokens[0]));

        let win_url = format_plugin_surface_url_for_os(&tokens[2], true);
        assert_eq!(win_url, format!("http://nous-plugin.localhost/{}", tokens[2]));
        assert!(store.unregister(&win_url));
        assert!(!store.contains_token(&tokens[2]));

        // Path traversal / cross-scheme / invalid tokens are rejected cleanly
        assert_eq!(extract_plugin_surface_token("/../etc/passwd"), None);
        assert_eq!(extract_plugin_surface_token("nous-plugin://evil.example/abc"), None);
        assert_eq!(extract_plugin_surface_token("nous-visual://localhost/abc"), None);
        assert_eq!(extract_plugin_surface_token("http://nous-visual.localhost/abc"), None);
        assert_eq!(extract_plugin_surface_token("http://example.com/abc"), None);
        assert!(!store.unregister("../etc/passwd"));
    }

    #[test]
    fn nous_plugin_protocol_response_enforces_strict_csp_nosniff_and_404() {
        let store = PluginSurfaceStore::new();
        let html = "<!doctype html><html><body><script>window.nous && 1</script></body></html>";
        let token = store.register(html.to_string()).unwrap();

        let get_req = tauri::http::Request::builder()
            .method(tauri::http::Method::GET)
            .uri(format!("nous-plugin://localhost/{}", token))
            .body(Vec::new())
            .unwrap();
        let res = build_plugin_surface_http_response(Some(&store), &get_req);
        assert_eq!(res.status(), tauri::http::StatusCode::OK);
        assert_eq!(
            res.headers()
                .get("Content-Type")
                .and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            res.headers()
                .get("Content-Security-Policy")
                .and_then(|v| v.to_str().ok()),
            Some(PLUGIN_SURFACE_CSP)
        );
        assert_eq!(
            res.headers()
                .get("X-Content-Type-Options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            res.headers()
                .get("Cache-Control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(res.body().as_slice(), html.as_bytes());

        // HEAD returns headers with empty body
        let head_req = tauri::http::Request::builder()
            .method(tauri::http::Method::HEAD)
            .uri(format!("nous-plugin://localhost/{}", token))
            .body(Vec::new())
            .unwrap();
        let head_res = build_plugin_surface_http_response(Some(&store), &head_req);
        assert_eq!(head_res.status(), tauri::http::StatusCode::OK);
        assert!(head_res.body().is_empty());

        // Windows-style URI path works identically
        let win_req = tauri::http::Request::builder()
            .method(tauri::http::Method::GET)
            .uri(format!("http://nous-plugin.localhost/{}", token))
            .body(Vec::new())
            .unwrap();
        let win_res = build_plugin_surface_http_response(Some(&store), &win_req);
        assert_eq!(win_res.status(), tauri::http::StatusCode::OK);
        assert_eq!(win_res.body().as_slice(), html.as_bytes());

        // Unknown token returns 404 text/plain with nosniff + no-store
        let missing_req = tauri::http::Request::builder()
            .method(tauri::http::Method::GET)
            .uri("nous-plugin://localhost/00000000-0000-0000-0000-000000000000")
            .body(Vec::new())
            .unwrap();
        let missing_res = build_plugin_surface_http_response(Some(&store), &missing_req);
        assert_eq!(missing_res.status(), tauri::http::StatusCode::NOT_FOUND);
        assert_eq!(
            missing_res
                .headers()
                .get("Content-Type")
                .and_then(|v| v.to_str().ok()),
            Some("text/plain; charset=utf-8")
        );
        assert_eq!(
            missing_res
                .headers()
                .get("X-Content-Type-Options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );

        // Non-GET/HEAD method returns 405
        let post_req = tauri::http::Request::builder()
            .method(tauri::http::Method::POST)
            .uri(format!("nous-plugin://localhost/{}", token))
            .body(Vec::new())
            .unwrap();
        let post_res = build_plugin_surface_http_response(Some(&store), &post_req);
        assert_eq!(
            post_res.status(),
            tauri::http::StatusCode::METHOD_NOT_ALLOWED
        );
    }

    #[test]
    fn rejects_nous_plugin_top_level_navigation_external_leak_and_untrusted_caller() {
        for raw in [
            "nous-plugin://localhost/550e8400-e29b-41d4-a716-446655440000",
            "http://nous-plugin.localhost/550e8400-e29b-41d4-a716-446655440000",
            "https://nous-plugin.localhost/550e8400-e29b-41d4-a716-446655440000",
        ] {
            let parsed = Url::parse(raw).unwrap();
            assert!(!is_internal_app_navigation_url_with_dev(&parsed, false));
            assert!(!is_internal_app_navigation_url_with_dev(&parsed, true));
            assert!(!is_internal_app_navigation_url(&parsed));
            assert!(!is_allowed_external_url(raw));
            assert!(validate_web_preview_child_url(raw).is_err());
        }

        // Untrusted webview callers MUST be rejected for plugin surface IPC registration
        assert!(ensure_trusted_cockpit_caller("main", "register_plugin_surface").is_ok());
        assert!(ensure_trusted_cockpit_caller("nous-popout-1", "register_plugin_surface").is_ok());
        assert!(ensure_trusted_cockpit_caller("web-preview", "register_plugin_surface").is_err());
        assert!(ensure_trusted_cockpit_caller("evil-webview", "unregister_plugin_surface").is_err());
    }

    #[test]
    fn allows_nous_app_internal_origins_and_blocks_external_or_untrusted_variants() {
        for allowed in [
            "nous-app://localhost/",
            "nous-app://localhost/index.html",
            "http://nous-app.localhost/",
            "http://nous-app.localhost/settings",
        ] {
            let parsed = Url::parse(allowed).unwrap();
            assert!(
                is_internal_app_navigation_url_with_dev(&parsed, false),
                "expected allowed internal origin: {}",
                allowed
            );
            assert!(is_internal_app_navigation_url_with_dev(&parsed, true));
            assert!(is_internal_app_navigation_url(&parsed));
            assert!(
                !is_allowed_external_url(allowed),
                "internal origin must never open in external browser: {}",
                allowed
            );
        }

        for blocked in [
            "nous-app://evil.example/",
            "https://nous-app.localhost/",
            "http://evil.nous-app.localhost/",
            "http://nous-app.evil.example/",
        ] {
            let parsed = Url::parse(blocked).unwrap();
            assert!(
                !is_internal_app_navigation_url_with_dev(&parsed, false),
                "expected blocked origin: {}",
                blocked
            );
            assert!(!is_internal_app_navigation_url_with_dev(&parsed, true));
        }
    }

    #[test]
    fn converts_theme_rgb_colors_to_win32_colorref() {
        assert_eq!(nous_caption_colorref(true), 0x00120F0E);
        assert_eq!(nous_caption_colorref(false), 0x00FFFFFF);
        assert_eq!(rgb_to_win32_colorref(0x0e, 0x0f, 0x12), 0x00120F0E);
        assert_eq!(rgb_to_win32_colorref(0xff, 0xff, 0xff), 0x00FFFFFF);
    }

    #[test]
    fn validates_custom_updater_endpoints() {
        // Public HTTPS endpoints are allowed
        for good_https in [
            "https://github.com/dawnforge2026/nous/releases/latest/download/latest.json",
            "https://updates.example.com/nous/latest.json",
            "https://192.0.2.50:8443/nous/latest.json",
        ] {
            assert!(
                validate_updater_endpoint(good_https).is_ok(),
                "expected public https endpoint to succeed: {}",
                good_https
            );
        }

        // Plain HTTP is allowed ONLY for loopback, RFC1918 private LAN, and .local hosts
        for good_http in [
            "http://localhost:8080/nous/latest.json",
            "http://127.0.0.1:8080/nous/latest.json",
            "http://127.42.0.1/latest.json",
            "http://[::1]:8080/nous/latest.json",
            "http://10.0.0.5:8080/nous/latest.json",
            "http://172.16.0.1/nous/latest.json",
            "http://172.31.255.254:9000/latest.json",
            "http://192.168.1.50:8080/nous/latest.json",
            "http://mac-mini.local:8080/nous/latest.json",
            "http://updates.corp.local./latest.json",
        ] {
            assert!(
                validate_updater_endpoint(good_http).is_ok(),
                "expected local/RFC1918/.local http endpoint to succeed: {}",
                good_http
            );
        }

        // Reject invalid schemes, internal pseudo-hosts, and public / link-local / CGNAT HTTP
        for bad in [
            "",
            "file:///tmp/latest.json",
            "javascript:alert(1)",
            "nous-visual://localhost/abc",
            "http://nous-visual.localhost/latest.json",
            "http://tauri.localhost/latest.json",
            "http://nous-app.localhost/latest.json",
            "http://evil.localhost/latest.json",
            "http://example.com/nous/latest.json",
            "http://github.com/dawnforge2026/nous/releases/latest/download/latest.json",
            "http://192.0.2.50:8080/nous/latest.json",
            "http://8.8.8.8/latest.json",
            "http://169.254.169.254/latest.json",
            "http://100.64.0.1/latest.json",
            "http://172.15.0.1/latest.json",
            "http://172.32.0.1/latest.json",
            "http://0.0.0.0/latest.json",
            "http://[fe80::1]/latest.json",
            "http://[2001:db8::1]/latest.json",
            "http://[::ffff:169.254.169.254]/latest.json",
            "http://.local/latest.json",
            "http://local/latest.json",
        ] {
            assert!(
                validate_updater_endpoint(bad).is_err(),
                "expected invalid endpoint to fail: {}",
                bad
            );
        }
    }

    #[test]
    fn quit_guard_state_tracks_generations_ack_and_stale_timers() {
        let guard = QuitGuardState::new();
        assert_eq!(guard.snapshot(), (0, false));
        // Before any quit request, neither 0 nor arbitrary IDs may trigger fallback
        assert!(!guard.should_trigger_fallback(0, false));
        assert!(!guard.should_trigger_fallback(1, false));

        // Begin request #1: unacked request should trigger fallback unless already quitting
        let id1 = guard.begin_request();
        assert_eq!(id1, 1);
        assert_eq!(guard.snapshot(), (1, false));
        assert!(guard.should_trigger_fallback(id1, false));
        assert!(!guard.should_trigger_fallback(id1, true));

        // Frontend ACK suppresses fallback so user can review unsaved-draft dialog
        guard.ack();
        assert_eq!(guard.snapshot(), (1, true));
        assert!(!guard.should_trigger_fallback(id1, false));

        // Subsequent quit request resets acked = false and invalidates stale id1 watchdog
        let id2 = guard.begin_request();
        assert_eq!(id2, 2);
        assert_eq!(guard.snapshot(), (2, false));
        assert!(!guard.should_trigger_fallback(id1, false));
        assert!(guard.should_trigger_fallback(id2, false));
        assert!(!guard.should_trigger_fallback(id2, true));

        // Confirming/acking id2 suppresses fallback for id2 as well
        guard.ack();
        assert_eq!(guard.snapshot(), (2, true));
        assert!(!guard.should_trigger_fallback(id2, false));
        assert!(!guard.should_trigger_fallback(id1, false));
    }

    #[test]
    fn quit_guard_state_is_thread_safe_across_watchdog_and_ack() {
        use std::sync::{mpsc, Arc};

        let guard = Arc::new(QuitGuardState::new());

        // Case 1: unacked request triggers fallback on watchdog thread
        let id1 = guard.begin_request();
        let g1 = Arc::clone(&guard);
        let fallback_1 = std::thread::spawn(move || g1.should_trigger_fallback(id1, false))
            .join()
            .expect("watchdog thread should join cleanly");
        assert!(fallback_1);

        // Case 2: ACK sent before watchdog evaluates suppresses fallback
        let (tx_ready, rx_ready) = mpsc::channel();
        let (tx_go, rx_go) = mpsc::channel();
        let g2 = Arc::clone(&guard);
        let handle_ack = std::thread::spawn(move || {
            tx_ready.send(()).unwrap();
            rx_go.recv().unwrap();
            g2.should_trigger_fallback(id1, false)
        });
        rx_ready.recv().unwrap();
        guard.ack();
        tx_go.send(()).unwrap();
        assert!(!handle_ack.join().expect("ack watchdog thread should join"));

        // Case 3: superseded generation ignores stale earlier timer while newer request stays active
        let stale_id = guard.begin_request();
        let (tx_stale_go, rx_stale_go) = mpsc::channel();
        let g3 = Arc::clone(&guard);
        let handle_stale = std::thread::spawn(move || {
            rx_stale_go.recv().unwrap();
            g3.should_trigger_fallback(stale_id, false)
        });
        let fresh_id = guard.begin_request();
        assert!(fresh_id > stale_id);
        tx_stale_go.send(()).unwrap();
        assert!(!handle_stale
            .join()
            .expect("stale watchdog thread should join"));
        assert!(guard.should_trigger_fallback(fresh_id, false));
    }

    #[test]
    fn quit_guard_watchdog_timeout_is_1500ms() {
        assert_eq!(QUIT_ACK_TIMEOUT_MS, 1_500);
    }

    #[test]
    fn macos_privacy_pane_url_and_helper_path_resolution() {
        assert_eq!(
            macos_privacy_pane_url("accessibility").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        );
        assert_eq!(
            macos_privacy_pane_url("screen_recording").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        );
        assert!(macos_privacy_pane_url("invalid_pane").is_err());

        let home = Path::new("/Users/example");
        let (bundled, bundled_exists) = resolve_macos_cua_helper_bundle_path_in(Some(home), |p| {
            p == Path::new("/Applications/Nous.app/Contents/Helpers/NousCuaHelper.app")
        });
        assert_eq!(
            bundled,
            PathBuf::from("/Applications/Nous.app/Contents/Helpers/NousCuaHelper.app")
        );
        assert!(bundled_exists);

        let (user_path, user_exists) = resolve_macos_cua_helper_bundle_path_in(Some(home), |p| {
            p == Path::new("/Users/example/.nous/tools/NousCuaHelper.app")
        });
        assert_eq!(
            user_path,
            PathBuf::from("/Users/example/.nous/tools/NousCuaHelper.app")
        );
        assert!(user_exists);

        let (missing_path, missing_exists) =
            resolve_macos_cua_helper_bundle_path_in(Some(home), |_| false);
        assert_eq!(
            missing_path,
            PathBuf::from("/Users/example/.nous/tools/NousCuaHelper.app")
        );
        assert!(!missing_exists);
    }

    #[test]
    fn macos_cua_tcc_reset_command_specs_are_fixed_and_safe() {
        let cmds = macos_cua_tcc_reset_commands();
        assert_eq!(cmds.len(), 2);
        assert_eq!(
            cmds[0],
            (
                "/usr/bin/tccutil",
                ["reset", "Accessibility", "dev.nous.cua-helper"]
            )
        );
        assert_eq!(
            cmds[1],
            (
                "/usr/bin/tccutil",
                ["reset", "ScreenCapture", "dev.nous.cua-helper"]
            )
        );
    }

    #[test]
    fn web_preview_allowlist_validates_http_origins_and_enforces_lru_cap() {
        let list = WebPreviewAllowlist::with_capacity(2);
        assert!(list.is_empty());

        // Rejects dangerous and internal schemes/hosts
        for blocked in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<h1>hi</h1>",
            "vbscript:msgbox(1)",
            "nous-visual://localhost/abc",
            "http://tauri.localhost/",
            "http://nous-app.localhost/",
            "http://nous-visual.localhost/abc",
        ] {
            assert!(
                list.allow_url(blocked).is_err(),
                "expected web preview allowlist to reject {}",
                blocked
            );
        }

        let origin1 = list.allow_url("http://localhost:5173/docs").unwrap();
        assert_eq!(origin1, "http://localhost:5173");
        assert!(list.is_allowed_url(&Url::parse("http://localhost:5173/other/page").unwrap()));
        assert!(!list.is_allowed_url(&Url::parse("http://localhost:3000/").unwrap()));

        let origin2 = list.allow_url("https://docs.example.com/guide").unwrap();
        assert_eq!(origin2, "https://docs.example.com:443");
        assert_eq!(list.len(), 2);

        // Adding a third origin evicts the oldest one
        list.allow_url("https://another.example.com/").unwrap();
        assert_eq!(list.len(), 2);
        assert!(!list.is_allowed_url(&Url::parse("http://localhost:5173/docs").unwrap()));
        assert!(list.is_allowed_url(&Url::parse("https://docs.example.com/api").unwrap()));
        assert!(list.is_allowed_url(&Url::parse("https://another.example.com/page").unwrap()));

        list.clear();
        assert!(list.is_empty());
    }

    #[test]
    fn macos_fullscreen_hide_plan_defers_only_on_macos_fullscreen() {
        assert_eq!(
            plan_main_window_hide("macos", true),
            MainWindowHidePlan::ExitFullscreenThenDeferHide
        );
        assert_eq!(
            plan_main_window_hide("macos", false),
            MainWindowHidePlan::HideImmediately
        );
        assert_eq!(
            plan_main_window_hide("linux", true),
            MainWindowHidePlan::HideImmediately
        );
        assert_eq!(
            plan_main_window_hide("windows", true),
            MainWindowHidePlan::HideImmediately
        );
    }

    #[test]
    fn deferred_fullscreen_hide_poll_respects_exit_timeout_quit_and_hide_seq_cancellation() {
        // Still exiting fullscreen within timeout -> keep polling
        assert_eq!(
            evaluate_deferred_hide_poll(1, 1, false, true, 0),
            DeferredHidePollAction::ContinuePolling
        );
        assert_eq!(
            evaluate_deferred_hide_poll(1, 1, false, true, FULLSCREEN_EXIT_TIMEOUT_MS - 1),
            DeferredHidePollAction::ContinuePolling
        );

        // Fullscreen exited before timeout -> settle and hide
        assert_eq!(
            evaluate_deferred_hide_poll(1, 1, false, false, 240),
            DeferredHidePollAction::ReadyToSettleAndHide
        );

        // Still fullscreen when timeout expires -> abort (NEVER hide a fullscreen NSWindow!)
        assert_eq!(
            evaluate_deferred_hide_poll(1, 1, false, true, FULLSCREEN_EXIT_TIMEOUT_MS),
            DeferredHidePollAction::Abort
        );

        // Newer show/focus/reopen/hide incremented hide_seq -> abort immediately
        assert_eq!(
            evaluate_deferred_hide_poll(1, 2, false, true, 80),
            DeferredHidePollAction::Abort
        );
        assert_eq!(
            evaluate_deferred_hide_poll(1, 2, false, false, 80),
            DeferredHidePollAction::Abort
        );

        // App started quitting -> abort immediately
        assert_eq!(
            evaluate_deferred_hide_poll(1, 1, true, false, 80),
            DeferredHidePollAction::Abort
        );
    }

    #[test]
    fn deferred_fullscreen_hide_commit_guard_prevents_stale_or_fullscreen_hide() {
        let hide_seq = AtomicU64::new(0);
        let seq1 = hide_seq.fetch_add(1, Ordering::SeqCst) + 1;
        assert!(should_commit_deferred_hide(
            seq1,
            hide_seq.load(Ordering::SeqCst),
            false,
            false
        ));

        // Refuses to hide if window somehow re-entered fullscreen during the 120ms settle delay
        assert!(!should_commit_deferred_hide(
            seq1,
            hide_seq.load(Ordering::SeqCst),
            false,
            true
        ));

        // Refuses to hide if app started quitting during the 120ms settle delay
        assert!(!should_commit_deferred_hide(
            seq1,
            hide_seq.load(Ordering::SeqCst),
            true,
            false
        ));

        // Simulated focus_window_and_webview / reopen bumps hide_seq -> stale deferred hide cancelled
        hide_seq.fetch_add(1, Ordering::SeqCst);
        assert!(!should_commit_deferred_hide(
            seq1,
            hide_seq.load(Ordering::SeqCst),
            false,
            false
        ));
    }

    #[test]
    fn extracts_macos_app_bundle_path_only_from_valid_contents_macos_layout() {
        assert_eq!(
            extract_macos_app_bundle_path(Path::new("/Applications/Nous.app/Contents/MacOS/nous")),
            Some(PathBuf::from("/Applications/Nous.app"))
        );
        assert_eq!(
            extract_macos_app_bundle_path(Path::new(
                "/Users/dev/Desktop/My Nous.app/Contents/MacOS/Nous"
            )),
            Some(PathBuf::from("/Users/dev/Desktop/My Nous.app"))
        );
        assert_eq!(
            extract_macos_app_bundle_path(Path::new("/usr/local/bin/nous")),
            None
        );
        assert_eq!(
            extract_macos_app_bundle_path(Path::new(
                "/Applications/Nous.app/Contents/Resources/nous"
            )),
            None
        );
        assert_eq!(
            extract_macos_app_bundle_path(Path::new("/Applications/.app/Contents/MacOS/nous")),
            None
        );
    }

    #[test]
    fn detects_local_binary_replacement_and_ignores_missing_or_mid_copy_files() {
        let dir = make_temp_dir("local-bin-update");
        let bin_path = dir.join("nous-desktop");
        fs::write(&bin_path, b"binary-v1-payload").unwrap();

        let fp = capture_binary_fingerprint_for_path(bin_path.clone(), "linux").unwrap();
        assert_eq!(fp.app_bundle_path, None);

        // 1. Unchanged binary -> updated: false
        let unchanged = detect_local_binary_update(Some(&fp), "0.9.1");
        assert!(!unchanged.updated);
        assert_eq!(unchanged.current_version, "0.9.1");
        assert_eq!(
            unchanged.on_disk_path.as_deref(),
            Some(bin_path.to_string_lossy().as_ref())
        );

        // 2. Missing file (mid-replacement unlink) -> updated: false (no false alarm)
        fs::remove_file(&bin_path).unwrap();
        let missing = detect_local_binary_update(Some(&fp), "0.9.1");
        assert!(!missing.updated);

        // 3. Zero-byte truncated file (mid-copy) -> updated: false
        fs::write(&bin_path, b"").unwrap();
        let empty = detect_local_binary_update(Some(&fp), "0.9.1");
        assert!(!empty.updated);

        // 4. Replaced binary with different size -> updated: true
        fs::write(&bin_path, b"binary-v2-payload-longer").unwrap();
        let replaced_size = detect_local_binary_update(Some(&fp), "0.9.1");
        assert!(replaced_size.updated);
        assert_eq!(replaced_size.current_version, "0.9.1");

        // 5. Same-size atomic swap via temp file rename -> inode/mtime change -> updated: true
        let fp2 = capture_binary_fingerprint_for_path(bin_path.clone(), "linux").unwrap();
        assert!(!detect_local_binary_update(Some(&fp2), "0.9.1").updated);
        let staging = dir.join("nous-desktop.new");
        fs::write(&staging, b"BINARY-V3-PAYLOAD-LONGER").unwrap();
        fs::rename(&staging, &bin_path).unwrap();
        let replaced_atomic = detect_local_binary_update(Some(&fp2), "0.9.1");
        #[cfg(unix)]
        assert!(replaced_atomic.updated);
        #[cfg(not(unix))]
        let _ = replaced_atomic;

        // 6. None fingerprint -> updated: false
        let none_res = detect_local_binary_update(None, "0.9.1");
        assert!(!none_res.updated);
        assert_eq!(none_res.on_disk_path, None);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn macos_app_bundle_detection_requires_info_plist_before_reporting_update() {
        let dir = make_temp_dir("macos-app-bundle");
        let app_dir = dir.join("Nous.app");
        let contents_dir = app_dir.join("Contents");
        let macos_dir = contents_dir.join("MacOS");
        fs::create_dir_all(&macos_dir).unwrap();
        let exe_path = macos_dir.join("nous");
        let plist_path = contents_dir.join("Info.plist");
        fs::write(&exe_path, b"mach-o-v1").unwrap();
        fs::write(&plist_path, b"<plist/>").unwrap();

        let fp = capture_binary_fingerprint_for_path(exe_path.clone(), "macos").unwrap();
        assert_eq!(fp.app_bundle_path.as_deref(), Some(app_dir.as_path()));

        // Unchanged bundle -> updated: false
        let unchanged = detect_local_binary_update(Some(&fp), "0.9.1");
        assert!(!unchanged.updated);
        assert_eq!(
            unchanged.on_disk_path.as_deref(),
            Some(app_dir.to_string_lossy().as_ref())
        );

        // Simulate mid-copy bundle replacement where executable landed before Info.plist
        fs::remove_file(&plist_path).unwrap();
        fs::write(&exe_path, b"mach-o-v2-rebuilt").unwrap();
        let partial = detect_local_binary_update(Some(&fp), "0.9.1");
        assert!(!partial.updated);

        // Once Info.plist is in place -> updated: true
        fs::write(&plist_path, b"<plist>v2</plist>").unwrap();
        let ready = detect_local_binary_update(Some(&fp), "0.9.1");
        assert!(ready.updated);
        assert_eq!(
            ready.on_disk_path.as_deref(),
            Some(app_dir.to_string_lossy().as_ref())
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn validates_and_clamps_native_web_preview_bounds_and_child_urls() {
        // Bounds clamping & NaN/Inf rejection
        let clamped = validate_and_clamp_web_preview_bounds(-20.0, -5.0, 0.0, -100.0).unwrap();
        assert_eq!(
            clamped,
            WebPreviewBounds {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
            }
        );

        let normal = validate_and_clamp_web_preview_bounds(420.5, 48.0, 640.0, 780.0).unwrap();
        assert_eq!(
            normal,
            WebPreviewBounds {
                x: 420.5,
                y: 48.0,
                width: 640.0,
                height: 780.0,
            }
        );

        let huge = validate_and_clamp_web_preview_bounds(99_999.0, 99_999.0, 99_999.0, 99_999.0).unwrap();
        assert_eq!(huge.x, WEB_PREVIEW_MAX_COORD);
        assert_eq!(huge.width, WEB_PREVIEW_MAX_COORD);

        assert!(validate_and_clamp_web_preview_bounds(f64::NAN, 0.0, 100.0, 100.0).is_err());
        assert!(validate_and_clamp_web_preview_bounds(0.0, f64::INFINITY, 100.0, 100.0).is_err());

        // URL gating for child webview
        assert!(validate_web_preview_child_url("https://github.com/dawnforge2026/nous").is_ok());
        assert!(validate_web_preview_child_url("http://127.0.0.1:5173/preview").is_ok());
        for blocked in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "about:blank",
            "tauri://localhost/",
            "nous-app://localhost/",
            "nous-visual://localhost/abc",
            "http://tauri.localhost/",
            "http://nous-app.localhost/",
            "http://nous-visual.localhost/abc",
        ] {
            assert!(
                validate_web_preview_child_url(blocked).is_err(),
                "expected child web preview URL gating to reject {}",
                blocked
            );
        }

        // Navigation action mapping
        assert_eq!(web_preview_navigate_js("back").unwrap(), "window.history.back();");
        assert_eq!(
            web_preview_navigate_js("forward").unwrap(),
            "window.history.forward();"
        );
        assert_eq!(
            web_preview_navigate_js("reload").unwrap(),
            "window.location.reload();"
        );
        assert!(web_preview_navigate_js("eval('evil')").is_err());

        // Dispatch JS encodes event name & URL safely
        let nav_js = build_web_preview_nav_dispatch_js("https://www.example.com/docs?q=1&b='2'");
        assert!(nav_js.contains("nous://web-preview-nav"));
        assert!(nav_js.contains("https://www.example.com/docs?q=1&b='2'"));
    }

    #[test]
    fn web_preview_allowlist_permits_same_registrable_host_redirects_safely() {
        let list = WebPreviewAllowlist::new();
        list.allow_url("http://example.com/start").unwrap();

        // Same registrable domain redirect (www + http -> https) is permitted
        assert!(list.is_allowed_url(&Url::parse("https://www.example.com/start").unwrap()));
        assert!(list.is_allowed_url(&Url::parse("https://docs.example.com/guide").unwrap()));

        // Different domains and spoofed suffixes are rejected
        assert!(!list.is_allowed_url(&Url::parse("https://evil-example.com/").unwrap()));
        assert!(!list.is_allowed_url(&Url::parse("https://other.org/").unwrap()));

        // Multi-part public suffix (co.uk) prevents sibling domain confusion
        list.allow_url("https://alpha.co.uk/").unwrap();
        assert!(list.is_allowed_url(&Url::parse("https://www.alpha.co.uk/docs").unwrap()));
        assert!(!list.is_allowed_url(&Url::parse("https://beta.co.uk/").unwrap()));

        // Loopback/IP ports stay strictly isolated
        list.allow_url("http://127.0.0.1:5173/").unwrap();
        assert!(list.is_allowed_url(&Url::parse("http://127.0.0.1:5173/page").unwrap()));
        assert!(!list.is_allowed_url(&Url::parse("http://127.0.0.1:8787/").unwrap()));
    }

    #[test]
    fn sanitizes_remote_preview_paths_enforces_25mib_cap_and_builds_vscode_goto_args() {
        // Hostname sanitizer
        assert_eq!(
            sanitize_hostname("  MacBook-Pro.local \n").as_deref(),
            Some("MacBook-Pro.local")
        );
        assert_eq!(sanitize_hostname("   \n\t "), None);

        // Node ID & filename traversal / illegal-char sanitization
        assert_eq!(sanitize_remote_preview_node_id("../../etc/passwd"), "etc_passwd");
        assert_eq!(sanitize_remote_preview_node_id(".."), "remote-node");
        assert_eq!(sanitize_remote_preview_node_id("node-linux_01"), "node-linux_01");

        assert_eq!(
            sanitize_remote_preview_filename("../../secret/../../report.pdf"),
            "report.pdf"
        );
        assert_eq!(
            sanitize_remote_preview_filename(r"C:\Users\dev\a<b>c:d.md"),
            "a_b_c_d.md"
        );
        assert_eq!(sanitize_remote_preview_filename("..."), "preview-file");
        assert_eq!(sanitize_remote_preview_filename("设计文档.md"), "设计文档.md");

        // Relative path stays cleanly under remote-preview/<safe_node>/<sha8>-<safe_file>
        let rel = build_remote_preview_relative_path(
            "../node-prod",
            "/srv/app/README.md",
            "../../README.md",
        );
        let rel_str = rel.to_string_lossy();
        assert!(rel_str.starts_with("remote-preview"));
        assert!(!rel_str.contains(".."));
        assert!(rel_str.ends_with("-README.md"));

        // Actual cache write + containment verification
        let cache_dir = make_temp_dir("remote-preview-cache");
        let payload = b"# Remote Preview\nhello world\n";
        let b64 = base64::engine::general_purpose::STANDARD.encode(payload);
        let written = write_remote_preview_file_in(
            &cache_dir,
            "../linux-node",
            "/workspace/docs/guide.md",
            "../../guide.md",
            &b64,
        )
        .expect("valid remote preview write should succeed");
        assert!(written.is_file());
        assert_eq!(fs::read(&written).unwrap(), payload);
        let canon_preview_root = fs::canonicalize(cache_dir.join("remote-preview")).unwrap();
        assert!(written.starts_with(&canon_preview_root));

        // Invalid base64 rejected
        assert!(decode_remote_preview_base64("!!!not-valid-base64!!!").is_err());

        // > 25 MiB decoded payload rejected cleanly
        let oversized_b64 = "A".repeat(((MAX_REMOTE_PREVIEW_FILE_BYTES + 3) / 3) * 4 + 32);
        let size_err = decode_remote_preview_base64(&oversized_b64)
            .expect_err("payload > 25 MiB must be rejected");
        assert!(size_err.contains("25 MiB"));

        // VS Code --goto args
        assert_eq!(
            build_vscode_goto_args("/tmp/a.ts", Some(42), None),
            vec!["--goto", "/tmp/a.ts:42"]
        );
        assert_eq!(
            build_vscode_goto_args("/tmp/a.ts", Some(42), Some(7)),
            vec!["--goto", "/tmp/a.ts:42:7"]
        );
        assert_eq!(
            build_vscode_goto_args("/tmp/a.ts", None, None),
            vec!["/tmp/a.ts"]
        );

        let _ = fs::remove_dir_all(cache_dir);
    }

    #[test]
    fn test_instance_isolation_helpers_and_in_memory_credentials() {
        // is_test_instance_enabled_from
        assert!(!is_test_instance_enabled_from(None));
        assert!(!is_test_instance_enabled_from(Some("")));
        assert!(!is_test_instance_enabled_from(Some("0")));
        assert!(!is_test_instance_enabled_from(Some("false")));
        assert!(is_test_instance_enabled_from(Some("1")));
        assert!(is_test_instance_enabled_from(Some("true")));
        assert!(is_test_instance_enabled_from(Some("YES")));
        assert!(is_test_instance_enabled_from(Some("  on  ")));

        // Default environment in normal test runs does not set NOUS_TEST_INSTANCE unless explicitly provided
        let _ = is_test_instance_enabled();
        let _ = resolve_test_data_dir();
        let _ = should_start_hidden();

        // resolve_test_data_dir_in
        let base_tmp = PathBuf::from("/tmp/nous-unit-base");
        assert_eq!(resolve_test_data_dir_in(false, None, &base_tmp), None);
        assert_eq!(
            resolve_test_data_dir_in(false, Some("/tmp/explicit"), &base_tmp),
            None
        );
        assert_eq!(
            resolve_test_data_dir_in(true, Some("  /tmp/explicit-test-dir  "), &base_tmp),
            Some(PathBuf::from("/tmp/explicit-test-dir"))
        );
        let auto_dir = resolve_test_data_dir_in(true, None, &base_tmp)
            .expect("test_instance=true without explicit dir must generate temp subdir");
        assert!(auto_dir.starts_with(&base_tmp));
        let auto_name = auto_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        assert!(auto_name.starts_with("nous-desktop-test-"));

        let auto_dir_blank = resolve_test_data_dir_in(true, Some("   "), &base_tmp)
            .expect("blank explicit dir must fall back to generated temp subdir");
        assert!(auto_dir_blank.starts_with(&base_tmp));
        assert_ne!(auto_dir, auto_dir_blank);

        // should_skip_single_instance & should_skip_keyring
        assert!(!should_skip_single_instance(false));
        assert!(should_skip_single_instance(true));
        assert!(!should_skip_keyring(false));
        assert!(should_skip_keyring(true));

        // should_quit_on_close
        assert!(!should_quit_on_close(false, None));
        assert!(!should_quit_on_close(false, Some("0")));
        assert!(should_quit_on_close(false, Some("1")));
        assert!(should_quit_on_close(false, Some("true")));
        assert!(should_quit_on_close(true, None));
        assert!(should_quit_on_close(true, Some("0")));

        // should_start_hidden_from
        assert!(!should_start_hidden_from(None));
        assert!(!should_start_hidden_from(Some("0")));
        assert!(!should_start_hidden_from(Some("false")));
        assert!(should_start_hidden_from(Some("1")));
        assert!(should_start_hidden_from(Some("TRUE")));

        // InMemoryCredentialStore isolates test credentials completely from OS Keychain
        let creds = InMemoryCredentialStore::new();
        assert_eq!(creds.load("http://127.0.0.1:8787"), None);
        assert!(creds
            .save("http://127.0.0.1:8787".to_string(), "tok-test-123".to_string())
            .unwrap());
        assert_eq!(
            creds.load("http://127.0.0.1:8787").as_deref(),
            Some("tok-test-123")
        );
        assert!(creds.delete("http://127.0.0.1:8787"));
        assert_eq!(creds.load("http://127.0.0.1:8787"), None);
    }

    #[test]
    fn validates_popout_hash_routes_and_resolves_urls() {
        for valid in [
            "#/",
            "#/session/sess_123",
            "#/workstreams/ws_1",
            "#/bots/bot_42?tab=knowledge",
            "#/projects/proj-abc_99/diff?range=HEAD~1..HEAD",
        ] {
            assert_eq!(
                validate_popout_hash_route(valid).as_deref(),
                Ok(valid),
                "expected valid pop-out route: {}",
                valid
            );
        }

        for invalid in [
            "",
            "/",
            "/session/sess_123",
            "javascript:alert(1)",
            "#/javascript:alert(1)",
            "#/JaVaScRiPt:alert(1)",
            "https://evil.com",
            "http://evil.com/phish",
            "#/https://evil.com",
            "#//evil.com/path",
            "#/data:text/html,<script>alert(1)</script>",
            "#/file:///etc/passwd",
            "#/vbscript:msgbox(1)",
            "#/blob:https://evil.com/id",
            "#/session/sess_1\nInjected: true",
            "#/session/sess_1\r\n",
            "#/session/sess_1\0null",
            "#/session/with space",
            "#/session/back\\slash",
            "#/session/<script>",
        ] {
            assert!(
                validate_popout_hash_route(invalid).is_err(),
                "expected rejected pop-out route: {:?}",
                invalid
            );
        }

        let too_long = format!("#/session/{}", "a".repeat(MAX_POPOUT_HASH_ROUTE_LEN + 1));
        assert!(validate_popout_hash_route(&too_long).is_err());

        // Built-in URL resolution preserves `#/` fragment cleanly
        match resolve_popout_webview_url(false, "#/session/sess_123").unwrap() {
            WebviewUrl::App(p) => assert_eq!(p, PathBuf::from("index.html#/session/sess_123")),
            other => panic!("expected WebviewUrl::App, got {:?}", other),
        }

        // Hot-reloaded nous-app bundle URL resolution appends `#/` fragment onto nous-app origin
        match resolve_popout_webview_url(true, "#/workstreams/ws_1").unwrap() {
            WebviewUrl::External(url) => {
                assert_eq!(url.fragment(), Some("/workstreams/ws_1"));
                assert!(is_nous_app_origin_url(&url));
            }
            other => panic!("expected WebviewUrl::External, got {:?}", other),
        }

        // Invalid route is rejected by resolve_popout_webview_url
        assert!(resolve_popout_webview_url(false, "https://evil.com").is_err());
        assert!(resolve_popout_webview_url(true, "javascript:alert(1)").is_err());

        // Trusted cockpit webview labels exclude untrusted web-preview child webviews
        assert!(is_trusted_cockpit_webview_label("main"));
        let popout_label = make_popout_window_label();
        assert!(popout_label.starts_with(POPOUT_WINDOW_LABEL_PREFIX));
        assert_eq!(
            popout_label.len(),
            POPOUT_WINDOW_LABEL_PREFIX.len() + 8
        );
        assert!(is_trusted_cockpit_webview_label(&popout_label));
        assert!(!is_trusted_cockpit_webview_label(WEB_PREVIEW_WEBVIEW_LABEL));
        assert!(!is_trusted_cockpit_webview_label("external-popup"));
    }

    #[test]
    fn computes_desktop_chrome_platform_flags_and_macos_sidebar_effects() {
        let mac = desktop_chrome_flags_for_os("macos");
        assert!(mac.overlay_titlebar);
        assert!(!mac.custom_titlebar);
        assert!(mac.mac_vibrancy_supported);

        let win = desktop_chrome_flags_for_os("windows");
        assert!(!win.overlay_titlebar);
        assert!(win.custom_titlebar);
        assert!(!win.mac_vibrancy_supported);

        let linux = desktop_chrome_flags_for_os("linux");
        assert!(!linux.overlay_titlebar);
        assert!(!linux.custom_titlebar);
        assert!(!linux.mac_vibrancy_supported);

        let effects = build_macos_sidebar_effects();
        assert_eq!(effects.effects, vec![Effect::Sidebar]);
        assert_eq!(effects.state, Some(EffectState::FollowsWindowActiveState));
    }

    #[test]
    fn calibrates_macos_traffic_lights_and_tracks_fullscreen_transitions() {
        // Calibrated traffic light position for 48px topbar (x=16, y=24) must match tauri.conf.json
        assert_eq!(MACOS_TRAFFIC_LIGHT_X, 16.0);
        assert_eq!(MACOS_TRAFFIC_LIGHT_Y, 24.0);
        let conf_raw = include_str!("../tauri.conf.json");
        let conf: Value = serde_json::from_str(conf_raw).expect("valid tauri.conf.json");
        let tlp = &conf["app"]["windows"][0]["trafficLightPosition"];
        assert_eq!(tlp["x"].as_f64(), Some(MACOS_TRAFFIC_LIGHT_X));
        assert_eq!(tlp["y"].as_f64(), Some(MACOS_TRAFFIC_LIGHT_Y));

        // DesktopRuntimeInfo serializes camelCase `isFullscreen`
        let info = DesktopRuntimeInfo {
            platform: "macos".to_string(),
            hostname: Some("mac-test".to_string()),
            profile: "work".to_string(),
            tauri_version: "0.9.0".to_string(),
            hub_url: "http://127.0.0.1:8787".to_string(),
            updater_endpoint: None,
            available_profiles: vec![],
            overlay_titlebar: true,
            custom_titlebar: false,
            mac_vibrancy: true,
            is_fullscreen: true,
            is_secondary_window: false,
        };
        let serialized = serde_json::to_value(&info).expect("serialize DesktopRuntimeInfo");
        assert_eq!(serialized["isFullscreen"], serde_json::json!(true));
        assert_eq!(serialized["isSecondaryWindow"], serde_json::json!(false));

        // Fullscreen state transition deduplication on WindowEvent::Resized
        let mut states = HashMap::new();
        assert_eq!(record_window_fullscreen_transition(&mut states, "main", false), None);
        assert_eq!(
            record_window_fullscreen_transition(&mut states, "main", true),
            Some(true)
        );
        assert_eq!(record_window_fullscreen_transition(&mut states, "main", true), None);
        assert_eq!(
            record_window_fullscreen_transition(&mut states, "main", false),
            Some(false)
        );
        assert_eq!(record_window_fullscreen_transition(&mut states, "main", false), None);

        // Fullscreen CustomEvent dispatch snippet targets `nous://fullscreen-changed`
        let js_enter = build_fullscreen_changed_dispatch_js(true);
        assert!(js_enter.contains(FULLSCREEN_CHANGED_EVENT));
        assert!(js_enter.contains("\"isFullscreen\":true"));
        let js_exit = build_fullscreen_changed_dispatch_js(false);
        assert!(js_exit.contains("\"isFullscreen\":false"));
    }

    #[test]
    fn enforces_trusted_cockpit_callers_per_window_preview_labels_and_primary_leadership() {
        // Primary & pop-out cockpit windows are trusted
        assert!(is_trusted_cockpit_webview_label("main"));
        assert!(is_trusted_cockpit_webview_label("nous-popout-a1b2c3d4"));
        assert!(ensure_trusted_cockpit_caller("main", "open_local_file_in_app").is_ok());
        assert!(ensure_trusted_cockpit_caller("nous-popout-a1b2c3d4", "web_preview_open").is_ok());

        // Untrusted web-preview child webviews & arbitrary labels are strictly denied
        let main_preview_child = web_preview_child_label_for_host("main");
        let popout_preview_child = web_preview_child_label_for_host("nous-popout-a1b2c3d4");
        assert_eq!(main_preview_child, "web-preview-main");
        assert_eq!(popout_preview_child, "web-preview-nous-popout-a1b2c3d4");
        assert_ne!(main_preview_child, popout_preview_child);

        for untrusted in [
            WEB_PREVIEW_WEBVIEW_LABEL,
            main_preview_child.as_str(),
            popout_preview_child.as_str(),
            "nous-popout-",
            "nous-popout-bad/slash",
            "external-popup",
            "",
        ] {
            assert!(
                !is_trusted_cockpit_webview_label(untrusted),
                "must reject untrusted label: {:?}",
                untrusted
            );
            assert!(
                ensure_trusted_cockpit_caller(untrusted, "web_preview_open").is_err(),
                "must reject untrusted caller: {:?}",
                untrusted
            );
        }

        // Only `"main"` owns global desktop leadership (tray/badge/OS notifications)
        assert!(is_primary_window_label("main"));
        assert!(!is_primary_window_label("nous-popout-a1b2c3d4"));
        assert!(!is_primary_window_label("web-preview-main"));

        // Secondary window DesktopRuntimeInfo serializes `isSecondaryWindow: true`
        let secondary_info = DesktopRuntimeInfo {
            platform: "linux".to_string(),
            hostname: None,
            profile: "work".to_string(),
            tauri_version: "0.9.0".to_string(),
            hub_url: "http://127.0.0.1:8787".to_string(),
            updater_endpoint: None,
            available_profiles: vec![],
            overlay_titlebar: false,
            custom_titlebar: false,
            mac_vibrancy: false,
            is_fullscreen: false,
            is_secondary_window: !is_primary_window_label("nous-popout-a1b2c3d4"),
        };
        let val = serde_json::to_value(&secondary_info).expect("serialize secondary info");
        assert_eq!(val["isSecondaryWindow"], serde_json::json!(true));

        // Multi-window hot-reload URL resolution preserves valid pop-out hash routes across origins
        let hot_base = Url::parse("nous-app://localhost/").unwrap();
        let builtin_base = Url::parse("tauri://localhost/").unwrap();

        let popout_cur = Url::parse("tauri://localhost/index.html#/session/sess_42").unwrap();
        assert_eq!(
            resolve_reloaded_window_url(Some(&popout_cur), &hot_base).as_str(),
            "nous-app://localhost/#/session/sess_42"
        );

        let popout_hot = Url::parse("nous-app://localhost/#/workstreams/ws_9").unwrap();
        assert_eq!(
            resolve_reloaded_window_url(Some(&popout_hot), &builtin_base).as_str(),
            "tauri://localhost/#/workstreams/ws_9"
        );

        // Unsafe fragment is stripped rather than carried over
        let unsafe_cur = Url::parse("tauri://localhost/#javascript:alert(1)").unwrap();
        assert_eq!(
            resolve_reloaded_window_url(Some(&unsafe_cur), &hot_base).as_str(),
            "nous-app://localhost/"
        );
    }

    #[test]
    fn isolates_drag_hover_state_per_window_and_cleans_up_on_destroy() {
        let drag = PerWindowDragHoverState::new();

        // Enter on main emits once; repeated Over is deduplicated
        assert!(drag.enter_or_over("main"));
        assert!(!drag.enter_or_over("main"));
        assert!(drag.is_active("main"));
        assert!(!drag.is_active("nous-popout-11111111"));

        // Independent enter on pop-out window emits for pop-out without disturbing main
        assert!(drag.enter_or_over("nous-popout-11111111"));
        assert!(!drag.enter_or_over("nous-popout-11111111"));
        assert!(drag.is_active("main"));
        assert!(drag.is_active("nous-popout-11111111"));

        // Leave/drop on main only clears main
        assert!(drag.leave_or_drop("main"));
        assert!(!drag.leave_or_drop("main"));
        assert!(!drag.is_active("main"));
        assert!(drag.is_active("nous-popout-11111111"));

        // Destroy removes pop-out window cleanly
        drag.remove("nous-popout-11111111");
        assert!(!drag.is_active("nous-popout-11111111"));
        assert!(!drag.leave_or_drop("nous-popout-11111111"));
    }

    #[test]
    fn parses_nous_deep_links_strictly_and_rejects_xss_or_traversal_payloads() {
        // Valid deep-link formats
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://session/sess_123").as_deref(),
            Some("#/session/sess_123")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://session/sess_123/").as_deref(),
            Some("#/session/sess_123")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("NOUS://workstream/ws_alpha-1").as_deref(),
            Some("#/workstreams/ws_alpha-1")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://workstreams/ws_alpha-2").as_deref(),
            Some("#/workstreams/ws_alpha-2")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://inbox").as_deref(),
            Some("#/inbox")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://inbox/").as_deref(),
            Some("#/inbox")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://open?session=sess_42&kind=approval")
                .as_deref(),
            Some("#/session/sess_42?kind=approval")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://open?session=sess_42").as_deref(),
            Some("#/session/sess_42")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://open?workstream=ws_7&kind=brief")
                .as_deref(),
            Some("#/workstreams/ws_7?kind=brief")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://open?kind=inbox").as_deref(),
            Some("#/inbox")
        );

        // Rejected XSS, traversal, wrong-scheme, credential, and malformed deep links
        for bad in [
            "",
            "https://session/sess_123",
            "http://inbox",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "nous://javascript:alert(1)",
            "nous://session/",
            "nous://session/a/b",
            "nous://session/..",
            "nous://session/../etc",
            "nous://session/%2e%2e/etc",
            "nous://session/.hidden",
            "nous://session/a..b",
            "nous://session/<script>alert(1)</script>",
            "nous://session/sess'onclick=alert(1)",
            "nous://session/sess\"bad",
            "nous://session/sess\nbad",
            "nous://session/sess\\bad",
            "nous://workstream/",
            "nous://inbox/extra",
            "nous://inbox?foo=bar",
            "nous://open",
            "nous://open?session=javascript:alert(1)",
            "nous://open?session=sess_1&kind=\"><img src=x>",
            "nous://open?session=sess_1&extra=1",
            "nous://open?session=sess_1&session=sess_2",
            "nous://user:pass@session/sess_1",
            "nous://session:8080/sess_1",
            "nous://unknown/foo",
        ] {
            assert_eq!(
                parse_nous_deep_link_to_hash_route(bad),
                None,
                "expected rejected deep link: {:?}",
                bad
            );
        }

        // Single-instance arg extraction skips binary path, flags, and invalid links
        let args = vec![
            "/Applications/Nous.app/Contents/MacOS/Nous",
            "--flag",
            "nous://session/<script>",
            "nous://open?session=sess_99&kind=approval",
        ];
        assert_eq!(
            extract_nous_deep_link_from_args(&args).as_deref(),
            Some("#/session/sess_99?kind=approval")
        );

        let js = build_navigate_route_dispatch_js("#/session/sess_99?kind=approval").unwrap();
        assert!(js.contains(NAVIGATE_ROUTE_EVENT));
        assert!(js.contains("\"#/session/sess_99?kind=approval\""));
        assert!(build_navigate_route_dispatch_js("javascript:alert(1)").is_err());
    }

    #[test]
    fn formats_dynamic_tray_pending_labels_and_tooltips() {
        assert_eq!(format_tray_pending_menu_label(0), "待你处理（无）");
        assert_eq!(format_tray_pending_menu_label(3), "待你处理 (3)");

        assert_eq!(
            format_tray_tooltip_with_pending("Nous 已连接", None),
            "Nous 已连接"
        );
        assert_eq!(
            format_tray_tooltip_with_pending("Nous 已连接", Some(0)),
            "Nous 已连接"
        );
        assert_eq!(
            format_tray_tooltip_with_pending("Nous 已连接", Some(3)),
            "Nous 已连接 · 待你处理 (3)"
        );
        // Does not duplicate if caller already included the exact badge
        assert_eq!(
            format_tray_tooltip_with_pending("Nous 已连接 · 待你处理 (3)", Some(3)),
            "Nous 已连接 · 待你处理 (3)"
        );
        assert_eq!(
            format_tray_tooltip_with_pending("  ", Some(2)),
            "Nous Agent OS Cockpit · 待你处理 (2)"
        );
    }

    #[test]
    fn clamps_windows_frameless_vs_decorated_geometry_accurately() {
        let frameless_chrome = default_fallback_chrome_logical_for_os_with_mode("windows", true);
        let decorated_chrome = default_fallback_chrome_logical_for_os_with_mode("windows", false);
        assert_eq!(frameless_chrome, (0.0, 0.0));
        assert_eq!(decorated_chrome, (16.0, 40.0));

        // 14" Windows laptop 1279x727 work area:
        // Frameless (`decorations(false)`) preserves the full work-area height minus 32px margin
        let (fw, fh) = clamp_window_size_to_work_area_with_chrome(
            DEFAULT_WINDOW_WIDTH,
            DEFAULT_WINDOW_HEIGHT,
            1279.0,
            727.0,
            MIN_WINDOW_WIDTH,
            MIN_WINDOW_HEIGHT,
            frameless_chrome.0,
            frameless_chrome.1,
        );
        assert_eq!((fw, fh), (1247.0, 695.0));

        // Decorated window subtracts 16x40 DWM chrome so outer frame still stays inside work area
        let (dw, dh) = clamp_window_size_to_work_area_with_chrome(
            DEFAULT_WINDOW_WIDTH,
            DEFAULT_WINDOW_HEIGHT,
            1279.0,
            727.0,
            MIN_WINDOW_WIDTH,
            MIN_WINDOW_HEIGHT,
            decorated_chrome.0,
            decorated_chrome.1,
        );
        assert_eq!((dw, dh), (1231.0, 655.0));
        assert!(fw > dw && fh > dh);
    }

    #[test]
    fn throttles_updater_progress_evals_and_fullscreen_resize_probes() {
        let t0 = std::time::Instant::now();
        let mut throttle =
            UpdateProgressThrottle::new(Duration::from_millis(UPDATE_PROGRESS_EVAL_MIN_INTERVAL_MS));

        // First progress event always emits
        assert!(throttle.should_emit(Some(0), t0));
        // Rapid chunks at same percentage (<100ms) are suppressed
        assert!(!throttle.should_emit(Some(0), t0 + Duration::from_millis(10)));
        assert!(!throttle.should_emit(Some(0), t0 + Duration::from_millis(50)));
        // Percentage change emits immediately
        assert!(throttle.should_emit(Some(1), t0 + Duration::from_millis(60)));
        assert!(!throttle.should_emit(Some(1), t0 + Duration::from_millis(90)));
        // >= 100ms elapsed since last emit (60ms -> 165ms = 105ms) emits even at same pct
        assert!(throttle.should_emit(Some(1), t0 + Duration::from_millis(165)));
        // Final 100% emits immediately even <100ms after 99%
        assert!(throttle.should_emit(Some(99), t0 + Duration::from_millis(170)));
        assert!(throttle.should_emit(Some(100), t0 + Duration::from_millis(175)));
        // Duplicate 100% within <100ms is suppressed
        assert!(!throttle.should_emit(Some(100), t0 + Duration::from_millis(180)));

        // Unknown content_length (`None`) throttles strictly by 100ms interval
        let mut unknown_throttle =
            UpdateProgressThrottle::new(Duration::from_millis(UPDATE_PROGRESS_EVAL_MIN_INTERVAL_MS));
        assert!(unknown_throttle.should_emit(None, t0));
        assert!(!unknown_throttle.should_emit(None, t0 + Duration::from_millis(40)));
        assert!(unknown_throttle.should_emit(None, t0 + Duration::from_millis(105)));

        // Fullscreen resize probe throttle skips 60-120Hz incremental drag ticks
        let mut probe = FullscreenResizeProbeState::new();
        assert!(probe.should_probe_fullscreen("main", (1360, 860), t0));
        assert!(!probe.should_probe_fullscreen("main", (1364, 862), t0 + Duration::from_millis(8)));
        assert!(!probe.should_probe_fullscreen("main", (1370, 866), t0 + Duration::from_millis(16)));
        // After >= 80ms elapsed, probes again
        assert!(probe.should_probe_fullscreen("main", (1380, 870), t0 + Duration::from_millis(85)));
        // Sudden large fullscreen jump (>= 160px) probes immediately even < 80ms later
        assert!(probe.should_probe_fullscreen(
            "main",
            (2880, 1800),
            t0 + Duration::from_millis(95)
        ));
        // Secondary window tracked independently and cleaned up on remove
        assert!(probe.should_probe_fullscreen(
            "nous-popout-12345678",
            (1180, 780),
            t0 + Duration::from_millis(95)
        ));
        probe.remove("nous-popout-12345678");
        assert!(probe.should_probe_fullscreen(
            "nous-popout-12345678",
            (1180, 780),
            t0 + Duration::from_millis(96)
        ));
    }

    #[test]
    fn guards_always_on_top_commands_and_resolves_tray_inbox_route_dispatch() {
        for cmd in ["set_window_always_on_top", "get_window_always_on_top"] {
            assert!(ensure_trusted_cockpit_caller("main", cmd).is_ok());
            assert!(ensure_trusted_cockpit_caller("nous-popout-deadbeef", cmd).is_ok());

            for untrusted in [
                WEB_PREVIEW_WEBVIEW_LABEL,
                &web_preview_child_label_for_host("main"),
                &web_preview_child_label_for_host("nous-popout-deadbeef"),
                "",
                "nous-popout-",
                "untrusted-webview",
            ] {
                let err = ensure_trusted_cockpit_caller(untrusted, cmd)
                    .expect_err("untrusted caller must be rejected");
                assert!(err.contains(cmd), "error should mention command name: {}", err);
            }
        }

        // `tray:inbox` maps cleanly to `#/inbox` and produces a safe CustomEvent dispatch payload
        let route = tray_menu_route_for_id("tray:inbox").expect("tray:inbox should resolve route");
        assert_eq!(route, "#/inbox");
        let js = build_navigate_route_dispatch_js(route).expect("valid route dispatch js");
        assert!(js.contains(NAVIGATE_ROUTE_EVENT));
        assert!(js.contains("\"#/inbox\""));

        for non_route_id in ["tray:show", "tray:new_session", "tray:quit", "tray:unknown", ""] {
            assert_eq!(tray_menu_route_for_id(non_route_id), None);
        }
    }

    #[test]
    fn validates_global_shortcut_spec_and_persistence() {
        // Valid shortcuts canonicalize cleanly
        assert_eq!(
            validate_global_shortcut_spec("CmdOrCtrl+Shift+Space").unwrap(),
            "CmdOrCtrl+Shift+Space"
        );
        assert_eq!(
            validate_global_shortcut_spec("commandorcontrol+shift+space").unwrap(),
            "CmdOrCtrl+Shift+Space"
        );
        assert_eq!(
            validate_global_shortcut_spec("Alt+Space").unwrap(),
            "Alt+Space"
        );
        assert_eq!(
            validate_global_shortcut_spec("Option+k").unwrap(),
            "Alt+K"
        );
        assert_eq!(
            validate_global_shortcut_spec("Ctrl+Alt+F12").unwrap(),
            "Ctrl+Alt+F12"
        );
        assert_eq!(
            validate_global_shortcut_spec("Super+KeyP").unwrap(),
            "Super+P"
        );

        // Invalid shortcuts are strictly rejected
        for bad in [
            "",
            "   ",
            "Space",
            "A",
            "Shift",
            "CmdOrCtrl+",
            "+Space",
            "Shift+Shift+Space",
            "CmdOrCtrl + Space",
            "UnknownMod+Space",
            "CmdOrCtrl+InvalidKey",
            "CmdOrCtrl+F25",
            "CmdOrCtrl+Space\n",
            "CmdOrCtrl+<script>",
        ] {
            assert!(
                validate_global_shortcut_spec(bad).is_err(),
                "expected invalid shortcut to be rejected: {:?}",
                bad
            );
        }

        // Persistence round-trip & test_instance bypass
        assert!(!should_register_global_shortcut(true, Some("CmdOrCtrl+Shift+Space")));
        assert!(!should_register_global_shortcut(false, None));
        assert!(!should_register_global_shortcut(false, Some("   ")));
        assert!(should_register_global_shortcut(false, Some("CmdOrCtrl+Shift+Space")));

        let tmp = make_temp_dir("global-shortcut-cfg");
        let cfg_path = resolve_global_shortcut_config_path(Some(&tmp), None).unwrap();
        assert!(cfg_path.ends_with(GLOBAL_SHORTCUT_CONFIG_FILE));
        save_global_shortcut_config_to(
            &cfg_path,
            &GlobalShortcutConfig {
                shortcut: Some("Alt+Space".to_string()),
            },
        )
        .unwrap();
        let loaded = load_global_shortcut_config_from(&cfg_path).unwrap();
        assert_eq!(loaded.shortcut.as_deref(), Some("Alt+Space"));

        // Corrupt/invalid shortcut in JSON degrades safely to None
        fs::write(&cfg_path, r#"{"shortcut":"not-a-valid-shortcut"}"#).unwrap();
        let sanitized = load_global_shortcut_config_from(&cfg_path).unwrap();
        assert_eq!(sanitized.shortcut, None);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn enforces_spotlight_trust_boundary_leadership_and_geometry() {
        // Spotlight is trusted for cockpit commands, but NEVER primary for tray/badge/notifications
        assert!(is_trusted_cockpit_webview_label(SPOTLIGHT_WINDOW_LABEL));
        assert!(!is_primary_window_label(SPOTLIGHT_WINDOW_LABEL));
        assert!(is_primary_window_label("main"));
        assert!(!should_persist_window_state_for_label(SPOTLIGHT_WINDOW_LABEL));

        // Untrusted web-preview webviews are rejected on ALL new Spotlight & shortcut commands
        for cmd in [
            "get_global_shortcut",
            "set_global_shortcut",
            "toggle_spotlight_hud",
            "hide_spotlight_hud",
            "focus_main_with_route",
        ] {
            assert!(ensure_trusted_cockpit_caller("main", cmd).is_ok());
            assert!(ensure_trusted_cockpit_caller(SPOTLIGHT_WINDOW_LABEL, cmd).is_ok());
            assert!(ensure_trusted_cockpit_caller("nous-popout-abcd1234", cmd).is_ok());

            for untrusted in [
                WEB_PREVIEW_WEBVIEW_LABEL,
                &web_preview_child_label_for_host("main"),
                &web_preview_child_label_for_host(SPOTLIGHT_WINDOW_LABEL),
                "nous-spotlight-evil",
                "",
                "external",
            ] {
                assert!(
                    ensure_trusted_cockpit_caller(untrusted, cmd).is_err(),
                    "untrusted '{}' must be rejected for {}",
                    untrusted,
                    cmd
                );
            }
        }

        // Upper-third positioning & blur hide policy
        let (x, y) = compute_spotlight_upper_third_position(0, 0, 1920, 1080, 640, 420);
        assert_eq!(x, 640);
        assert!(y > 150 && y < 300);
        assert!(should_hide_spotlight_on_blur(SPOTLIGHT_WINDOW_LABEL, false));
        assert!(!should_hide_spotlight_on_blur(SPOTLIGHT_WINDOW_LABEL, true));
        assert!(!should_hide_spotlight_on_blur("main", false));
        assert!(build_spotlight_opened_dispatch_js().contains(SPOTLIGHT_OPENED_EVENT));
    }

    #[test]
    fn enforces_caller_webview_guard_on_every_registered_tauri_command_and_scopes_capabilities() {
        // 1. capabilities/default.json must scope strictly by `webviews` (never `windows`),
        //    excluding untrusted embedded `web-preview-*` child webviews.
        let cap_raw = include_str!("../capabilities/default.json");
        let cap: Value = serde_json::from_str(cap_raw).expect("valid capabilities/default.json");
        assert!(
            cap.get("windows").is_none(),
            "capabilities/default.json must not use `windows` (which includes web-preview child webviews)"
        );
        let webviews: Vec<&str> = cap["webviews"]
            .as_array()
            .expect("capabilities/default.json must declare `webviews`")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(webviews.contains(&"main"));
        assert!(webviews.contains(&"nous-popout-*"));
        assert!(webviews.contains(&SPOTLIGHT_WINDOW_LABEL));
        assert!(!webviews.iter().any(|w| w.contains("web-preview")));

        // 2. Every registered command in `tauri::generate_handler![...]` must accept
        //    `caller: Webview`, validate `caller.label()`, and never use `window.label()` for trust checks.
        let src = include_str!("lib.rs");
        let prod_src = src.split("#[cfg(test)]").next().unwrap_or(src);
        assert!(
            !prod_src.contains("ensure_trusted_cockpit_caller(window.label()"),
            "commands must validate caller.label(), never window.label()"
        );

        let handler_start = prod_src
            .find("tauri::generate_handler![")
            .expect("generate_handler! must exist");
        let after_start = &prod_src[handler_start + "tauri::generate_handler![".len()..];
        let handler_end = after_start.find(']').expect("generate_handler! closing bracket");
        let commands: Vec<&str> = after_start[..handler_end]
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        assert!(
            commands.len() >= 61,
            "expected >= 61 registered commands, found {}",
            commands.len()
        );

        for cmd in &commands {
            // Runtime guard rejects untrusted web-preview child webviews for every command name
            assert!(ensure_trusted_cockpit_caller("main", cmd).is_ok());
            assert!(ensure_trusted_cockpit_caller("nous-popout-1234abcd", cmd).is_ok());
            assert!(ensure_trusted_cockpit_caller(SPOTLIGHT_WINDOW_LABEL, cmd).is_ok());
            assert!(ensure_trusted_cockpit_caller("web-preview-main", cmd).is_err());
            assert!(
                ensure_trusted_cockpit_caller("web-preview-nous-popout-1234abcd", cmd).is_err()
            );

            // Static audit of each #[tauri::command] definition
            let fn_needle = format!("fn {}(", cmd);
            let fn_pos = prod_src
                .find(&fn_needle)
                .unwrap_or_else(|| panic!("command definition missing for {}", cmd));
            let attr_window_start = fn_pos.saturating_sub(80);
            assert!(
                prod_src[attr_window_start..fn_pos].contains("#[tauri::command]"),
                "command {} must be annotated with #[tauri::command]",
                cmd
            );
            let body_slice = &prod_src[fn_pos..(fn_pos + 700).min(prod_src.len())];
            assert!(
                body_slice.contains("caller: Webview"),
                "command {} must accept `caller: Webview`",
                cmd
            );
            assert!(
                body_slice.contains("ensure_trusted_cockpit_caller(caller.label()")
                    || body_slice.contains("ensure_trusted_cockpit_caller(&host_label")
                    || body_slice.contains("take_pending_deep_link_for_caller(&state.pending_deep_link, caller.label())"),
                "command {} must guard caller.label() via ensure_trusted_cockpit_caller",
                cmd
            );
        }
    }

    #[test]
    fn resolves_updater_download_timeout_and_preserves_retry_semantics() {
        // Default download timeout is 300s — far above the 10s manifest check timeout
        assert_eq!(
            resolve_download_timeout(None),
            Duration::from_millis(UPDATER_DOWNLOAD_TIMEOUT_DEFAULT_MS)
        );
        assert!(resolve_download_timeout(None) > Duration::from_millis(UPDATER_CHECK_TIMEOUT_DEFAULT_MS));

        // Clamped strictly to [30s, 600s]
        assert_eq!(
            resolve_download_timeout(Some(0)),
            Duration::from_millis(UPDATER_DOWNLOAD_TIMEOUT_MIN_MS)
        );
        assert_eq!(
            resolve_download_timeout(Some(10_000)),
            Duration::from_millis(UPDATER_DOWNLOAD_TIMEOUT_MIN_MS)
        );
        assert_eq!(
            resolve_download_timeout(Some(120_000)),
            Duration::from_secs(120)
        );
        assert_eq!(
            resolve_download_timeout(Some(999_999)),
            Duration::from_millis(UPDATER_DOWNLOAD_TIMEOUT_MAX_MS)
        );

        // Verify install_update_impl overrides update.timeout, re-checks on cache miss for default
        // endpoint too, and restores pending_update on download failure.
        let src = include_str!("lib.rs");
        let prod_src = src.split("#[cfg(test)]").next().unwrap_or(src);
        assert!(prod_src.contains("update.timeout = Some(resolve_download_timeout(download_timeout_ms));"));
        assert!(!prod_src.contains("None if explicit_ep.is_some() =>"));
        assert!(prod_src.contains("if let Err(err) = download_result {"));
    }

    #[test]
    fn queues_cold_start_deep_links_safely_and_registers_linux_mime_scheme() {
        let slot: Mutex<Option<String>> = Mutex::new(None);

        // Unsafe routes are rejected without mutating the slot
        assert!(store_pending_deep_link(&slot, "javascript:alert(1)").is_err());
        assert_eq!(take_pending_deep_link_for_caller(&slot, "main").unwrap(), None);

        // Store valid cold-start route
        assert_eq!(
            store_pending_deep_link(&slot, "#/session/sess_cold_1").unwrap(),
            "#/session/sess_cold_1"
        );

        // Untrusted web-preview webview is rejected and cannot read or steal the route
        assert!(take_pending_deep_link_for_caller(&slot, "web-preview-main").is_err());
        assert!(
            take_pending_deep_link_for_caller(&slot, "web-preview-nous-popout-1234abcd").is_err()
        );

        // Secondary pop-out window returns Ok(None) without stealing the route from main
        assert_eq!(
            take_pending_deep_link_for_caller(&slot, "nous-popout-1234abcd").unwrap(),
            None
        );

        // Newer deep link replaces older unconsumed one
        assert_eq!(
            store_pending_deep_link(&slot, "#/workstreams/ws_cold_2").unwrap(),
            "#/workstreams/ws_cold_2"
        );

        // Main window consumes it once
        assert_eq!(
            take_pending_deep_link_for_caller(&slot, "main").unwrap().as_deref(),
            Some("#/workstreams/ws_cold_2")
        );
        assert_eq!(take_pending_deep_link_for_caller(&slot, "main").unwrap(), None);

        // Linux desktop entry & tauri.conf.json register x-scheme-handler/nous
        let conf_raw = include_str!("../tauri.conf.json");
        let conf: Value = serde_json::from_str(conf_raw).expect("valid tauri.conf.json");
        assert_eq!(
            conf["bundle"]["linux"]["deb"]["desktopTemplate"].as_str(),
            Some("./linux/nous.desktop")
        );
        assert_eq!(
            conf["bundle"]["linux"]["rpm"]["desktopTemplate"].as_str(),
            Some("./linux/nous.desktop")
        );
        let desktop_tpl = include_str!("../linux/nous.desktop");
        assert!(desktop_tpl.contains("MimeType=x-scheme-handler/nous;"));
        assert!(desktop_tpl.contains("Exec={{exec}} %U"));
    }

    #[test]
    fn selects_focused_cockpit_window_without_stealing_focus_and_filters_window_state() {
        // Focused secondary pop-out window receives menu accelerators instead of stealing to main
        assert_eq!(
            select_target_cockpit_label([
                ("main", false),
                ("nous-popout-deadbeef", true),
            ])
            .as_deref(),
            Some("nous-popout-deadbeef")
        );

        // Focused main window wins when main is focused
        assert_eq!(
            select_target_cockpit_label([
                ("main", true),
                ("nous-popout-deadbeef", false),
            ])
            .as_deref(),
            Some("main")
        );

        // Unfocused fallback prefers main
        assert_eq!(
            select_target_cockpit_label([
                ("nous-popout-deadbeef", false),
                ("main", false),
            ])
            .as_deref(),
            Some("main")
        );

        // Untrusted child webviews are ignored even if marked focused
        assert_eq!(
            select_target_cockpit_label([
                ("web-preview-main", true),
                ("web-preview-nous-popout-deadbeef", true),
                ("main", false),
            ])
            .as_deref(),
            Some("main")
        );
        assert_eq!(
            select_target_cockpit_label([("web-preview-main", true)]),
            None
        );

        // Window-state plugin filter persists ONLY `"main"`
        assert!(should_persist_window_state_for_label("main"));
        assert!(!should_persist_window_state_for_label("nous-popout-1234abcd"));
        assert!(!should_persist_window_state_for_label(SPOTLIGHT_WINDOW_LABEL));
        assert!(!should_persist_window_state_for_label("web-preview-main"));
        assert!(!should_persist_window_state_for_label(""));
    }

    #[test]
    fn clamps_webview_zoom_formats_tray_status_header_and_builds_secret_free_diagnostics() {
        // Zoom clamping & stepping
        assert_eq!(clamp_webview_zoom_factor(0.1).unwrap(), 0.75);
        assert_eq!(clamp_webview_zoom_factor(0.75).unwrap(), 0.75);
        assert_eq!(clamp_webview_zoom_factor(1.0).unwrap(), 1.0);
        assert_eq!(clamp_webview_zoom_factor(1.75).unwrap(), 1.75);
        assert_eq!(clamp_webview_zoom_factor(3.5).unwrap(), 1.75);
        assert!(clamp_webview_zoom_factor(f64::NAN).is_err());
        assert!(clamp_webview_zoom_factor(f64::INFINITY).is_err());
        assert!(clamp_webview_zoom_factor(f64::NEG_INFINITY).is_err());

        let z1 = step_webview_zoom_factor(1.0, WEBVIEW_ZOOM_STEP);
        let z2 = step_webview_zoom_factor(z1, WEBVIEW_ZOOM_STEP);
        assert_eq!(z1, 1.1);
        assert_eq!(z2, 1.2);
        assert_eq!(step_webview_zoom_factor(0.75, -WEBVIEW_ZOOM_STEP), 0.75);
        assert_eq!(step_webview_zoom_factor(1.75, WEBVIEW_ZOOM_STEP), 1.75);

        // Tray connection status header formatting
        assert_eq!(
            format_tray_connection_status_label("online", ""),
            "状态：● 已连接"
        );
        assert_eq!(
            format_tray_connection_status_label("online", "Nous Hub (work)"),
            "状态：● 已连接 · Nous Hub (work)"
        );
        assert_eq!(
            format_tray_connection_status_label("degraded", "Nous Agent OS Cockpit"),
            "状态：◐ 连接中 / 降级"
        );
        assert_eq!(
            format_tray_connection_status_label("offline", "连接已断开"),
            "状态：○ 未连接 · 连接已断开"
        );
        assert_eq!(
            format_tray_connection_status_label("online", "line1\nline2"),
            "状态：● 已连接"
        );

        // URL host sanitizer strips userinfo, path, query, and tokens
        assert_eq!(
            sanitize_url_host_only("https://user:super_secret_pw@mirror.example.test:8443/releases/latest.json?token=tok_secret_999").as_deref(),
            Some("https://mirror.example.test:8443")
        );
        assert_eq!(
            sanitize_url_host_only("https://github.com/dawnforge2026/nous/releases/latest/download/latest.json").as_deref(),
            Some("https://github.com")
        );
        assert_eq!(sanitize_url_host_only("file:///etc/passwd"), None);

        // Secret-free diagnostics snapshot
        let bundle_status = WebBundleStatus {
            source: "builtin".to_string(),
            builtin_version: "0.9.0".to_string(),
            follow_hub: false,
            active_bundle_id: None,
            active_short_id: None,
            active_hub_url: None,
            active_hub_version: None,
            active_built_at: None,
            active_file_count: None,
            active_total_bytes: None,
            last_synced_at: None,
            last_rollback_reason: None,
            last_rollback_at: None,
            pending_boot_confirm: false,
            cached_bundle_count: 0,
        };
        let profiles = vec![
            LocalProfileSummary {
                profile: "work".to_string(),
                hub_url: "https://hub.example.test".to_string(),
                has_token: true,
            },
            LocalProfileSummary {
                profile: "home".to_string(),
                hub_url: "http://127.0.0.1:8788".to_string(),
                has_token: false,
            },
        ];
        let monitors = vec![DiagnosticMonitorInfo {
            name: Some("Built-in Retina Display".to_string()),
            scale_factor: 2.0,
            work_area_x: 0,
            work_area_y: 25,
            work_area_width: 3024,
            work_area_height: 1890,
        }];
        let snap = build_desktop_diagnostics_snapshot(
            "macos",
            "aarch64",
            "0.9.0",
            "work",
            bundle_status,
            Some("https://admin:topsecret@updates.example.test/latest.json?api_key=leak_me"),
            monitors,
            &profiles,
            true,
        );
        assert_eq!(
            snap.updater_host.as_deref(),
            Some("https://updates.example.test")
        );
        assert_eq!(snap.local_profile_names, vec!["work", "home"]);
        assert!(snap.cua_helper_present);
        let serialized = serde_json::to_string(&snap).expect("serialize diagnostics");
        assert!(!serialized.contains("topsecret"));
        assert!(!serialized.contains("leak_me"));
        assert!(!serialized.contains("admin"));
        assert!(!serialized.contains("apiToken"));
        assert!(!serialized.contains("hasToken"));

        // Notification permission normalization & optional hash_route validation
        assert_eq!(
            normalize_notification_permission_state(tauri_plugin_notification::PermissionState::Granted),
            "granted"
        );
        assert_eq!(
            normalize_notification_permission_state(tauri_plugin_notification::PermissionState::Denied),
            "denied"
        );
        assert_eq!(
            normalize_notification_permission_state(tauri_plugin_notification::PermissionState::Prompt),
            "prompt"
        );
        assert_eq!(
            normalize_notification_permission_state(
                tauri_plugin_notification::PermissionState::PromptWithRationale
            ),
            "prompt"
        );
        assert_eq!(validate_optional_notification_hash_route(None).unwrap(), None);
        assert_eq!(
            validate_optional_notification_hash_route(Some("  ")).unwrap(),
            None
        );
        assert_eq!(
            validate_optional_notification_hash_route(Some("#/session/sess_9"))
                .unwrap()
                .as_deref(),
            Some("#/session/sess_9")
        );
        assert!(validate_optional_notification_hash_route(Some("javascript:alert(1)")).is_err());
        assert!(validate_optional_notification_hash_route(Some("https://evil.test")).is_err());
    }

    #[test]
    fn wave2b2_spotlight_hud_vibrancy_and_blur_guard_state() {
        // 1. macOS Spotlight HUD uses native Effect::HudWindow vibrancy
        let hud_effects = build_macos_spotlight_hud_effects();
        assert!(
            hud_effects.effects.contains(&Effect::HudWindow),
            "Spotlight HUD must configure Effect::HudWindow vibrancy"
        );
        assert_eq!(hud_effects.state, Some(EffectState::Active));

        // 2. set_spotlight_pinned_or_busy_state toggles blur-guard flag atomically
        let flag = AtomicBool::new(false);
        assert!(should_hide_spotlight_on_blur(
            SPOTLIGHT_WINDOW_LABEL,
            flag.load(Ordering::SeqCst)
        ));
        assert!(set_spotlight_pinned_or_busy_state(&flag, true));
        assert!(flag.load(Ordering::SeqCst));
        assert!(!should_hide_spotlight_on_blur(
            SPOTLIGHT_WINDOW_LABEL,
            flag.load(Ordering::SeqCst)
        ));
        assert!(!set_spotlight_pinned_or_busy_state(&flag, false));
        assert!(should_hide_spotlight_on_blur(
            SPOTLIGHT_WINDOW_LABEL,
            flag.load(Ordering::SeqCst)
        ));

        // 3. Trusted caller guard permits spotlight/main/popout and rejects web-preview
        assert!(ensure_trusted_cockpit_caller(SPOTLIGHT_WINDOW_LABEL, "set_spotlight_pinned_or_busy").is_ok());
        assert!(ensure_trusted_cockpit_caller("main", "set_spotlight_pinned_or_busy").is_ok());
        assert!(ensure_trusted_cockpit_caller("web-preview-main", "set_spotlight_pinned_or_busy").is_err());
    }

    #[test]
    fn wave2b2_popout_window_dedup_key_and_registry() {
        // Session & workstream routes normalize cleanly to canonical dedup keys (ignoring query params)
        assert_eq!(
            extract_popout_dedup_key("#/session/sess_abc-123").as_deref(),
            Some("session:sess_abc-123")
        );
        assert_eq!(
            extract_popout_dedup_key("#/session/sess_abc-123?kind=approval").as_deref(),
            Some("session:sess_abc-123")
        );
        assert_eq!(
            extract_popout_dedup_key("#/workstream/ws_42").as_deref(),
            Some("workstream:ws_42")
        );
        assert_eq!(
            extract_popout_dedup_key("#/workstreams/ws_42?tab=brief").as_deref(),
            Some("workstream:ws_42")
        );

        // Non-entity or malformed routes return None (spawn independent windows or rejected earlier)
        assert_eq!(extract_popout_dedup_key("#/inbox"), None);
        assert_eq!(extract_popout_dedup_key("#/settings"), None);
        assert_eq!(extract_popout_dedup_key("#/session/"), None);
        assert_eq!(extract_popout_dedup_key("#/session/a/b"), None);
        assert_eq!(extract_popout_dedup_key("#/session/.."), None);

        // Registry focuses existing live pop-out, prunes dead windows, and cleans up on Destroyed
        let registry = PopoutWindowRegistry::new();
        let mut alive: HashSet<String> = HashSet::new();
        registry.register("session:sess_1".to_string(), "nous-popout-aaaa1111".to_string());
        alive.insert("nous-popout-aaaa1111".to_string());

        assert_eq!(
            registry
                .find_live_label("session:sess_1", |lbl| alive.contains(lbl))
                .as_deref(),
            Some("nous-popout-aaaa1111")
        );

        // Closing the window marks it dead -> find_live_label prunes and returns None
        alive.remove("nous-popout-aaaa1111");
        assert_eq!(
            registry.find_live_label("session:sess_1", |lbl| alive.contains(lbl)),
            None
        );

        // Re-registering and removing by label clears cleanly
        registry.register("workstream:ws_7".to_string(), "nous-popout-bbbb2222".to_string());
        alive.insert("nous-popout-bbbb2222".to_string());
        registry.remove_by_label("nous-popout-bbbb2222");
        assert_eq!(
            registry.find_live_label("workstream:ws_7", |lbl| alive.contains(lbl)),
            None
        );
    }

    #[test]
    fn wave2b2_parse_nous_deep_link_to_hash_route_strict_validation() {
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://session/sess_01").as_deref(),
            Some("#/session/sess_01")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://workstream/ws_alpha").as_deref(),
            Some("#/workstreams/ws_alpha")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://workstreams/ws_beta").as_deref(),
            Some("#/workstreams/ws_beta")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://inbox").as_deref(),
            Some("#/inbox")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://open?session=sess_02&kind=approval").as_deref(),
            Some("#/session/sess_02?kind=approval")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://open?workstream=ws_03&kind=brief").as_deref(),
            Some("#/workstreams/ws_03?kind=brief")
        );
        assert_eq!(
            parse_nous_deep_link_to_hash_route("nous://open?kind=inbox").as_deref(),
            Some("#/inbox")
        );

        // Reject unsafe schemes, credentials, traversal, XSS, and unknown targets
        for bad in [
            "https://example.com/session/sess_1",
            "javascript:alert(1)",
            "nous://user:pass@session/sess_1",
            "nous://session/../etc/passwd",
            "nous://session/%2e%2e",
            "nous://session/<script>alert(1)</script>",
            "nous://unknown/foo",
            "nous://open?unknown=1",
            "nous://session/sess_1?extra=1",
        ] {
            assert_eq!(
                parse_nous_deep_link_to_hash_route(bad),
                None,
                "expected invalid deep link rejected: {}",
                bad
            );
        }
    }

    #[test]
    fn blocks_dangerous_executable_extensions_on_default_open_while_allowing_safe_files_and_vscode() {
        for ext in [
            "exe", "EXE", ".Bat", "cmd", "ps1", "vbs", "vbe", "js", "jse", "wsf", "hta", "lnk",
            "scr", "msi", "msp", "com", "pif", "COMMAND", "dmg", "pkg", "app", "action",
            "workflow", "desktop", "AppImage", "sh", "sh. ",
        ] {
            assert!(
                is_dangerous_executable_extension(ext),
                "expected dangerous extension to be flagged: {}",
                ext
            );
        }

        for safe_ext in ["pdf", "png", "txt", "md", "json", "csv", "rs", "ts", ""] {
            assert!(
                !is_dangerous_executable_extension(safe_ext),
                "expected safe extension to be allowed: {}",
                safe_ext
            );
        }

        // Dangerous targets blocked when app == "default"
        for blocked_path in [
            "/tmp/installer.exe",
            "/tmp/installer.EXE",
            "/tmp/run.sh",
            "/tmp/launch.command",
            "/tmp/tool.AppImage",
            "/tmp/shortcut.desktop",
            "/tmp/Evil.app",
            "/tmp/Evil.app/Contents/MacOS/run",
            "/tmp/Evil.app/Contents/Info.plist",
            "/tmp/Evil.workflow/Contents/document.wflow",
            "/tmp/Evil.action/Contents/Info.plist",
            r"C:\Users\dev\payload.exe.",
            r"C:\Users\dev\payload.bat   ",
            r"C:\Users\dev\invoice.pdf.exe",
            r"C:\Users\dev\payload.exe:Zone.Identifier",
            "/tmp/script.js",
            "/tmp/setup.msi",
            "/tmp/archive.dmg",
            "/tmp/installer.pkg",
        ] {
            let p = Path::new(blocked_path);
            assert!(
                ensure_safe_default_open_target(p, "default").is_err(),
                "expected default open to reject dangerous path: {}",
                blocked_path
            );
            // Opening in VS Code / editor remains permitted
            assert!(
                ensure_safe_default_open_target(p, "vscode").is_ok(),
                "expected vscode open to remain allowed for: {}",
                blocked_path
            );
        }

        // Safe document / media files remain allowed with app == "default"
        for safe_path in [
            "/tmp/report.pdf",
            "/tmp/diagram.PNG",
            "/tmp/notes.txt",
            "/tmp/my-app/README.md",
            r"C:\Users\dev\data.json",
            "/tmp/Makefile",
        ] {
            assert!(
                ensure_safe_default_open_target(Path::new(safe_path), "default").is_ok(),
                "expected safe path to be allowed for default open: {}",
                safe_path
            );
        }

        // launch_local_file_in_app_blocking also rejects dangerous executables before launching
        let temp_dir = make_temp_dir("exec-guard");
        let evil_sh = temp_dir.join("payload.sh");
        fs::write(&evil_sh, "#!/bin/sh\necho hi\n").unwrap();
        let err = launch_local_file_in_app_blocking(&evil_sh, "default", None, None)
            .expect_err("launch_local_file_in_app_blocking must reject .sh with default app");
        assert!(err.contains(".sh"));
        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn strips_windows_verbatim_prefixes_from_canonicalized_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\C:\Users\alice\Documents\report.pdf"),
            r"C:\Users\alice\Documents\report.pdf"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\fileserver\share\docs\guide.md"),
            r"\\fileserver\share\docs\guide.md"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\unc\fileserver\share\a.txt"),
            r"\\fileserver\share\a.txt"
        );
        // Non-verbatim paths are untouched
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\fileserver\share\a.txt"),
            r"\\fileserver\share\a.txt"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"C:\Users\alice\a.txt"),
            r"C:\Users\alice\a.txt"
        );
        assert_eq!(
            strip_windows_verbatim_prefix("/Users/alice/a.txt"),
            "/Users/alice/a.txt"
        );
    }

    #[test]
    fn new_window_rate_limiter_enforces_burst_cap_and_resets_after_window() {
        let limiter = NewWindowRateLimiter::with_limits(3, Duration::from_secs(10));
        let t0 = std::time::Instant::now();

        // Allows initial burst up to limit
        assert!(limiter.check_and_record_at(t0));
        assert!(limiter.check_and_record_at(t0 + Duration::from_secs(1)));
        assert!(limiter.check_and_record_at(t0 + Duration::from_secs(2)));

        // Blocks excess attempts within the sliding window
        assert!(!limiter.check_and_record_at(t0 + Duration::from_secs(3)));
        assert!(!limiter.check_and_record_at(t0 + Duration::from_secs(9)));

        // Once the oldest timestamp ages past the window, a new slot opens
        assert!(limiter.check_and_record_at(t0 + Duration::from_secs(10)));
        assert!(!limiter.check_and_record_at(t0 + Duration::from_secs(10)));

        // Full reset after entire window elapses
        let t_later = t0 + Duration::from_secs(25);
        assert!(limiter.check_and_record_at(t_later));
        assert!(limiter.check_and_record_at(t_later + Duration::from_millis(10)));
        assert!(limiter.check_and_record_at(t_later + Duration::from_millis(20)));
        assert!(!limiter.check_and_record_at(t_later + Duration::from_millis(30)));
    }

    #[test]
    fn native_child_webview_mode_suppresses_cockpit_web_preview_allowlist_navigation() {
        let list = WebPreviewAllowlist::new();
        let target = Url::parse("https://docs.example.com/guide").unwrap();

        list.allow_url(target.as_str()).unwrap();
        assert!(should_allow_cockpit_web_preview_navigation(&list, false, &target));

        // Even before entering tracked mode, a live native child webview suppresses fallback nav
        assert!(!should_allow_cockpit_web_preview_navigation(&list, true, &target));

        // Entering native preview mode clears stale origins and blocks cockpit fallback navigation
        list.enter_native_preview_mode("main");
        assert!(list.is_empty());
        assert!(list.has_active_native_preview());
        assert!(!should_allow_cockpit_web_preview_navigation(&list, false, &target));

        // Even if allow_url is invoked while native child mode is active, navigation stays blocked
        list.allow_url(target.as_str()).unwrap();
        assert!(!list.is_allowed_url(&target));
        assert!(!should_allow_cockpit_web_preview_navigation(&list, false, &target));

        // Closing native child webview re-enables fallback allowlist only when explicitly populated
        list.exit_native_preview_mode("main");
        assert!(!list.has_active_native_preview());
        assert!(should_allow_cockpit_web_preview_navigation(&list, false, &target));

        // Child webview label detector matches both base and host-namespaced child labels
        assert!(is_web_preview_child_webview_label("web-preview"));
        assert!(is_web_preview_child_webview_label("web-preview-main"));
        assert!(is_web_preview_child_webview_label("web-preview-nous-popout-1234"));
        assert!(!is_web_preview_child_webview_label("main"));
        assert!(!is_web_preview_child_webview_label("web-previewer"));
    }
}
