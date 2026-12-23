use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use serde::Serialize;
use serde_json::Value;
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, DragDropEvent, Manager, State, WindowEvent,
};

const TRAY_ID: &str = "nous-tray";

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
    pub profile: String,
    pub tauri_version: String,
    pub hub_url: String,
    pub updater_endpoint: Option<String>,
    pub available_profiles: Vec<LocalProfileSummary>,
}

pub struct DesktopState {
    profile: Mutex<String>,
    hub_url: Mutex<String>,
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

/// Generates a crisp 16x16 RGBA circular status lamp for the native OS tray / menu bar.
pub fn render_status_lamp_rgba(status: &str) -> Vec<u8> {
    let size: usize = 16;
    let mut rgba = vec![0u8; size * size * 4];
    let (r, g, b) = match status {
        "online" => (15u8, 118u8, 110u8),   // Emerald-teal
        "degraded" => (180u8, 83u8, 9u8),   // Warm amber
        _ => (185u8, 28u8, 28u8),           // Crimson offline
    };

    let center = 7.5f32;
    for y in 0..size {
        for x in 0..size {
            let dx = x as f32 - center;
            let dy = y as f32 - center;
            let dist = (dx * dx + dy * dy).sqrt();
            let idx = (y * size + x) * 4;
            if dist <= 5.4 {
                rgba[idx] = r;
                rgba[idx + 1] = g;
                rgba[idx + 2] = b;
                rgba[idx + 3] = 255;
            } else if dist <= 6.6 {
                // High-contrast obsidian ring readable on both light and dark OS taskbars
                rgba[idx] = 28;
                rgba[idx + 1] = 25;
                rgba[idx + 2] = 23;
                rgba[idx + 3] = 220;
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

#[tauri::command]
fn get_desktop_info(state: State<'_, DesktopState>) -> DesktopRuntimeInfo {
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

    DesktopRuntimeInfo {
        platform: std::env::consts::OS.to_string(),
        profile,
        tauri_version: env!("CARGO_PKG_VERSION").to_string(),
        hub_url,
        updater_endpoint,
        available_profiles,
    }
}

#[tauri::command]
fn list_local_profiles() -> Vec<LocalProfileSummary> {
    discover_local_profiles_in(resolve_profiles_root_dir().as_deref())
}

#[tauri::command]
fn get_local_profile_credentials(profile: String) -> Result<LocalProfileCredentials, String> {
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
fn set_tray_status(app: AppHandle, status: String, tooltip: String) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let icon = Image::new_owned(render_status_lamp_rgba(&status), 16, 16);
        tray.set_icon(Some(icon)).map_err(|e| e.to_string())?;
        tray.set_tooltip(Some(tooltip)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn toggle_main_window(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(true);
        if visible {
            win.hide().map_err(|e| e.to_string())?;
        } else {
            win.show().map_err(|e| e.to_string())?;
            win.set_focus().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn switch_profile(app: &AppHandle, profile: &str) {
    let hub_url = resolve_profile_hub_url_in(resolve_profiles_root_dir().as_deref(), profile, false);
    if let Some(state) = app.try_state::<DesktopState>() {
        if let Ok(mut p) = state.profile.lock() {
            *p = profile.to_string();
        }
        if let Ok(mut u) = state.hub_url.lock() {
            *u = hub_url.clone();
        }
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
        let js = build_profile_switch_dispatch_js(profile, &hub_url);
        let _ = win.eval(&js);
    }
}

fn trigger_update_check(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
        let js = build_check_updates_dispatch_js();
        let _ = win.eval(&js);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_profile = std::env::var("NOUS_PROFILE").unwrap_or_else(|_| "work".to_string());
    let initial_hub_url = resolve_profile_hub_url(&initial_profile);

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(DesktopState {
            profile: Mutex::new(initial_profile),
            hub_url: Mutex::new(initial_hub_url),
        })
        .invoke_handler(tauri::generate_handler![
            get_desktop_info,
            list_local_profiles,
            get_local_profile_credentials,
            set_tray_status,
            toggle_main_window
        ])
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Show / Hide Cockpit", true, None::<&str>)?;
            let work_item = MenuItem::with_id(app, "profile_work", "Profile: Work", true, None::<&str>)?;
            let home_item = MenuItem::with_id(app, "profile_home", "Profile: Home", true, None::<&str>)?;
            let updates_item = MenuItem::with_id(app, "check_updates", "Check for Updates...", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit Nous", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&show_item, &work_item, &home_item, &updates_item, &quit_item],
            )?;

            let lamp = Image::new_owned(render_status_lamp_rgba("degraded"), 16, 16);
            let _tray = TrayIconBuilder::with_id(TRAY_ID)
                .icon(lamp)
                .tooltip("Nous Agent OS Cockpit")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        let _ = toggle_main_window(app.clone());
                    }
                    "profile_work" => switch_profile(app, "work"),
                    "profile_home" => switch_profile(app, "home"),
                    "check_updates" => trigger_update_check(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let _ = toggle_main_window(tray.app_handle().clone());
                    }
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Deliver TRUE local OS absolute file paths to the WebView on drag-and-drop
            WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                let abs_paths: Vec<String> = paths
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                if !abs_paths.is_empty() {
                    if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                        let js = build_file_drop_dispatch_js(&abs_paths);
                        let _ = webview.eval(&js);
                    }
                }
            }
            // Hide to tray on close unless NOUS_QUIT_ON_CLOSE=1
            WindowEvent::CloseRequested { api, .. } => {
                if std::env::var("NOUS_QUIT_ON_CLOSE").as_deref() != Ok("1") {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("error while running Nous Tauri v2 desktop cockpit");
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
    fn renders_16x16_rgba_status_lamps_with_distinct_colors() {
        let online = render_status_lamp_rgba("online");
        let degraded = render_status_lamp_rgba("degraded");
        let offline = render_status_lamp_rgba("offline");
        assert_eq!(online.len(), 16 * 16 * 4);
        assert_eq!(degraded.len(), 16 * 16 * 4);
        assert_eq!(offline.len(), 16 * 16 * 4);
        let center = (8 * 16 + 8) * 4;
        assert_eq!(&online[center..center + 4], &[15, 118, 110, 255]);
        assert_eq!(&degraded[center..center + 4], &[180, 83, 9, 255]);
        assert_eq!(&offline[center..center + 4], &[185, 28, 28, 255]);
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
}
