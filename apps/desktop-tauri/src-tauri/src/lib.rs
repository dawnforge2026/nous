use std::sync::Mutex;
use serde::Serialize;
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, DragDropEvent, Manager, State, WindowEvent,
};

const TRAY_ID: &str = "nous-tray";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRuntimeInfo {
    pub platform: String,
    pub profile: String,
    pub tauri_version: String,
    pub hub_url: String,
    pub updater_endpoint: Option<String>,
}

pub struct DesktopState {
    profile: Mutex<String>,
    hub_url: Mutex<String>,
}

pub fn resolve_profile_hub_url(profile: &str) -> String {
    if let Ok(explicit) = std::env::var("NOUS_HUB_URL") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    match profile {
        "home" => "http://127.0.0.1:8788".to_string(),
        _ => "http://127.0.0.1:8787".to_string(),
    }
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

    DesktopRuntimeInfo {
        platform: std::env::consts::OS.to_string(),
        profile,
        tauri_version: env!("CARGO_PKG_VERSION").to_string(),
        hub_url,
        updater_endpoint,
    }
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
    let hub_url = match profile {
        "home" => "http://127.0.0.1:8788".to_string(),
        _ => "http://127.0.0.1:8787".to_string(),
    };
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
            set_tray_status,
            toggle_main_window
        ])
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Show / Hide Cockpit", true, None::<&str>)?;
            let work_item = MenuItem::with_id(app, "profile_work", "Profile: Work (8787)", true, None::<&str>)?;
            let home_item = MenuItem::with_id(app, "profile_home", "Profile: Home (8788)", true, None::<&str>)?;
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

    #[test]
    fn resolves_distinct_work_and_home_ports() {
        std::env::remove_var("NOUS_HUB_URL");
        assert_eq!(resolve_profile_hub_url("work"), "http://127.0.0.1:8787");
        assert_eq!(resolve_profile_hub_url("home"), "http://127.0.0.1:8788");
    }

    #[test]
    fn renders_16x16_rgba_status_lamps_with_distinct_colors() {
        let online = render_status_lamp_rgba("online");
        let degraded = render_status_lamp_rgba("degraded");
        let offline = render_status_lamp_rgba("offline");
        assert_eq!(online.len(), 16 * 16 * 4);
        assert_eq!(degraded.len(), 16 * 16 * 4);
        assert_eq!(offline.len(), 16 * 16 * 4);
        // Center pixel (8, 8)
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
