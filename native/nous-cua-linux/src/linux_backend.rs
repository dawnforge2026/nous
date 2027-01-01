#![cfg(target_os = "linux")]

use crate::cache::{AtspiNodeRef, CachedNode, MAX_NODES_PER_WINDOW};
use crate::imaging::{
    compute_root_crop_rect, physical_rect_to_logical, translate_annotations_for_crop,
    translate_rects_for_crop,
};
use crate::linux_env::{
    discover_at_spi_socket_fallback, discover_dbus_session_address, discover_display,
    discover_xauthority, format_x11_window_id, has_atspi_interface, map_atspi_role,
    map_key_name_to_x11_keysym, parse_proc_boot_time_secs, parse_proc_stat_start_ticks,
    parse_proc_status_euid, parse_wm_class, parse_x11_window_id, parse_xft_dpi_scale,
    x11_zpixmap_to_rgba, DiscoveredLinuxEnv,
};
use crate::policy::{
    canonical_executable_basename, classify_sensitive_category, extract_desktop_entry_exec,
    normalize_app_id, parse_desktop_exec, resolve_linux_launch_target, ResolvedLaunchCommand,
};
use crate::protocol::{
    DesktopCuaA11yNode, DesktopCuaActionName, DesktopCuaActionParams, DesktopCuaActionResult,
    DesktopCuaActionTier, DesktopCuaAppInfo, DesktopCuaAppsParams, DesktopCuaAppsResult,
    DesktopCuaCapabilities, DesktopCuaCapabilitiesParams, DesktopCuaErrorCode,
    DesktopCuaFocusPolicy, DesktopCuaInputMonitorAction, DesktopCuaInputMonitorParams,
    DesktopCuaInputMonitorResult, DesktopCuaPermissionState, DesktopCuaPermissions,
    DesktopCuaProvider, DesktopCuaRect, DesktopCuaScreenshotParams, DesktopCuaScrollDirection,
    DesktopCuaSensitiveCategory, DesktopCuaSessionState, DesktopCuaSnapshotParams,
    DesktopCuaVerifiedAppIdentity, DesktopCuaWindowInfo, DesktopCuaWindowsParams,
    DesktopCuaWindowsResult, HelperError, HELPER_NAME, HELPER_VERSION, JSONRPC_INVALID_PARAMS,
    PASSWORD_REDACTED,
};
use crate::router::{
    is_sensitive_redaction_window, DesktopCuaDriver, HumanInputPreemptionGuard, LiveElementProbe,
    RawScreenshotCapture, ResolvedPoint, ScreenshotCapture, SnapshotCapture,
};

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use x11rb::connection::Connection;
use x11rb::protocol::randr::ConnectionExt as RandrExt;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ClientMessageEvent, ConfigureWindowAux, ConnectionExt as XprotoExt,
    CreateWindowAux, EventMask, ImageFormat, ImageOrder, InputFocus, MapState, PropMode,
    SelectionNotifyEvent, StackMode, WindowClass, BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT,
    KEY_PRESS_EVENT, KEY_RELEASE_EVENT, MOTION_NOTIFY_EVENT,
};
use x11rb::protocol::xtest::ConnectionExt as XtestExt;
use x11rb::protocol::Event as X11Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as WrapperExt;

use zbus::blocking::connection::Builder as DbusBuilder;
use zbus::blocking::Connection as DbusConnection;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};

const DBUS_METHOD_TIMEOUT: Duration = Duration::from_millis(1_500);
const ATSPI_SNAPSHOT_BUDGET: Duration = Duration::from_millis(3_500);
const MAX_ATSPI_RAW_DEPTH: u32 = 24;
const MAX_ATSPI_ACTIONS: i32 = 16;

// Standard AT-SPI2 state bit indices (`AtspiStateType` from atspi-constants.h).
const ATSPI_STATE_EDITABLE: u32 = 7;
const ATSPI_STATE_ENABLED: u32 = 8;
const ATSPI_STATE_FOCUSED: u32 = 12;
const ATSPI_STATE_SENSITIVE: u32 = 24;
const ATSPI_STATE_SHOWING: u32 = 25;

// EWMH `_NET_WM_STATE` action constants.
const NET_WM_STATE_REMOVE: u32 = 0;

/// Reads current process effective UID purely from `/proc/self/status` (zero `libc` FFI).
fn current_euid() -> Option<u32> {
    let status = fs::read_to_string("/proc/self/status").ok()?;
    parse_proc_status_euid(&status)
}

/// Discovers `DISPLAY`, `XAUTHORITY`, `DBUS_SESSION_BUS_ADDRESS`, and `AT_SPI_BUS`,
/// supporting `systemd --user` services that may not inherit desktop env vars.
pub fn discover_live_linux_env() -> DiscoveredLinuxEnv {
    let uid = current_euid();
    let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            uid.map(|u| PathBuf::from(format!("/run/user/{u}")))
                .filter(|p| p.is_dir())
        });
    let home_dir = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);

    let env_display = std::env::var("DISPLAY").ok();
    let display = discover_display(env_display.as_deref(), Path::new("/tmp/.X11-unix"), uid);

    let env_xauth = std::env::var("XAUTHORITY").ok();
    let xauthority = discover_xauthority(
        env_xauth.as_deref(),
        runtime_dir.as_deref(),
        home_dir.as_deref(),
    );

    let env_dbus = std::env::var("DBUS_SESSION_BUS_ADDRESS").ok();
    let dbus_session_bus_address =
        discover_dbus_session_address(env_dbus.as_deref(), runtime_dir.as_deref());

    let env_atspi = std::env::var("AT_SPI_BUS")
        .ok()
        .or_else(|| std::env::var("AT_SPI_BUS_ADDRESS").ok());

    let at_spi_bus = if let Some(explicit) = env_atspi.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(explicit.to_string())
    } else {
        query_atspi_address_via_session_bus(dbus_session_bus_address.as_deref()).or_else(|| {
            discover_at_spi_socket_fallback(None, runtime_dir.as_deref(), display.as_deref())
        })
    };

    DiscoveredLinuxEnv {
        display,
        xauthority,
        dbus_session_bus_address,
        at_spi_bus,
        xdg_runtime_dir: runtime_dir,
    }
}

fn apply_discovered_env_if_missing(env: &DiscoveredLinuxEnv) {
    if std::env::var_os("DISPLAY").map(|v| v.is_empty()).unwrap_or(true) {
        if let Some(ref d) = env.display {
            std::env::set_var("DISPLAY", d);
        }
    }
    if std::env::var_os("XAUTHORITY")
        .map(|v| v.is_empty())
        .unwrap_or(true)
    {
        if let Some(ref xauth) = env.xauthority {
            std::env::set_var("XAUTHORITY", xauth);
        }
    }
    if std::env::var_os("DBUS_SESSION_BUS_ADDRESS")
        .map(|v| v.is_empty())
        .unwrap_or(true)
    {
        if let Some(ref addr) = env.dbus_session_bus_address {
            std::env::set_var("DBUS_SESSION_BUS_ADDRESS", addr);
        }
    }
}

fn connect_session_dbus(addr: Option<&str>) -> Option<DbusConnection> {
    if let Some(a) = addr.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(builder) = DbusBuilder::address(a) {
            if let Ok(conn) = builder.method_timeout(DBUS_METHOD_TIMEOUT).build() {
                return Some(conn);
            }
        }
    }
    DbusBuilder::session()
        .ok()?
        .method_timeout(DBUS_METHOD_TIMEOUT)
        .build()
        .ok()
}

fn query_atspi_address_via_session_bus(dbus_addr: Option<&str>) -> Option<String> {
    let conn = connect_session_dbus(dbus_addr)?;
    let reply = conn
        .call_method(
            Some("org.a11y.Bus"),
            "/org/a11y/bus",
            Some("org.a11y.Bus"),
            "GetAddress",
            &(),
        )
        .ok()?;
    let addr: String = reply.body().deserialize().ok()?;
    let trimmed = addr.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn connect_atspi_bus(env: &DiscoveredLinuxEnv) -> Option<DbusConnection> {
    let addr = env.at_spi_bus.as_deref()?;
    DbusBuilder::address(addr)
        .ok()?
        .method_timeout(DBUS_METHOD_TIMEOUT)
        .build()
        .ok()
}

fn is_dbus_connection_alive(conn: &DbusConnection) -> bool {
    conn.call_method(
        Some("org.freedesktop.DBus"),
        "/org/freedesktop/DBus",
        Some("org.freedesktop.DBus.Peer"),
        "Ping",
        &(),
    )
    .is_ok()
}

fn is_x11_transport_error(err: &HelperError) -> bool {
    if err.error_code == Some(DesktopCuaErrorCode::NoActiveDisplay) {
        return true;
    }
    let msg = err.message.as_str();
    msg.starts_with("X11 ")
        || msg.starts_with("XTest ")
        || msg.contains("Broken pipe")
        || msg.contains("Connection reset")
        || msg.contains("connection closed")
}

/// Reaps a spawned detached GUI process on a lightweight helper thread so exited child processes
/// never accumulate as `<defunct>` zombies in the helper's process table.
fn reap_child_in_background(mut child: std::process::Child) {
    let pid = child.id();
    let _ = thread::Builder::new()
        .name(format!("nous-cua-reap-{pid}"))
        .spawn(move || {
            let _ = child.wait();
        });
}

/// Checks GNOME / freedesktop / Cinnamon / MATE / Unity screensaver lock state over session D-Bus.
fn is_screen_locked(session_dbus: Option<&DbusConnection>) -> bool {
    let Some(conn) = session_dbus else {
        return false;
    };

    let probes: &[(&str, &str, &str, &str)] = &[
        (
            "org.gnome.ScreenSaver",
            "/org/gnome/ScreenSaver",
            "org.gnome.ScreenSaver",
            "GetActive",
        ),
        (
            "org.freedesktop.ScreenSaver",
            "/org/freedesktop/ScreenSaver",
            "org.freedesktop.ScreenSaver",
            "GetActive",
        ),
        (
            "org.cinnamon.ScreenSaver",
            "/org/cinnamon/ScreenSaver",
            "org.cinnamon.ScreenSaver",
            "GetActive",
        ),
        (
            "org.mate.ScreenSaver",
            "/org/mate/ScreenSaver",
            "org.mate.ScreenSaver",
            "GetActive",
        ),
        (
            "com.canonical.Unity",
            "/com/canonical/Unity/Session",
            "com.canonical.Unity.Session",
            "IsLocked",
        ),
    ];

    for &(dest, path, iface, method) in probes {
        if let Ok(reply) = conn.call_method(Some(dest), path, Some(iface), method, &()) {
            if let Ok(locked) = reply.body().deserialize::<bool>() {
                if locked {
                    return true;
                }
            }
        }
    }

    false
}

/// Stateless capability probe for `--probe` (leaves zero lingering threads).
pub fn probe_capabilities() -> DesktopCuaCapabilities {
    let env = discover_live_linux_env();
    apply_discovered_env_if_missing(&env);

    let session_dbus = connect_session_dbus(env.dbus_session_bus_address.as_deref());
    if is_screen_locked(session_dbus.as_ref()) {
        return DesktopCuaCapabilities {
            available: false,
            provider: DesktopCuaProvider::LinuxAtspi,
            background_input: false,
            helper_version: Some(HELPER_VERSION.to_string()),
            responsible_process: Some(HELPER_NAME.to_string()),
            session_state: Some(DesktopCuaSessionState::Locked),
            permissions: Some(DesktopCuaPermissions {
                accessibility: Some(DesktopCuaPermissionState::Unknown),
                screen_recording: Some(DesktopCuaPermissionState::Unknown),
            }),
            unavailable_reason: Some(DesktopCuaErrorCode::DesktopSessionLocked),
        };
    }

    let x11_ok = env
        .display
        .as_deref()
        .and_then(|d| RustConnection::connect(Some(d)).ok())
        .is_some();

    if !x11_ok {
        return DesktopCuaCapabilities {
            available: false,
            provider: DesktopCuaProvider::LinuxAtspi,
            background_input: false,
            helper_version: Some(HELPER_VERSION.to_string()),
            responsible_process: Some(HELPER_NAME.to_string()),
            session_state: Some(DesktopCuaSessionState::Disconnected),
            permissions: Some(DesktopCuaPermissions {
                accessibility: Some(DesktopCuaPermissionState::Unknown),
                screen_recording: Some(DesktopCuaPermissionState::Denied),
            }),
            unavailable_reason: Some(DesktopCuaErrorCode::NoActiveDisplay),
        };
    }

    let atspi_ok = connect_atspi_bus(&env).is_some();

    DesktopCuaCapabilities {
        available: true,
        provider: DesktopCuaProvider::LinuxAtspi,
        background_input: atspi_ok,
        helper_version: Some(HELPER_VERSION.to_string()),
        responsible_process: Some(HELPER_NAME.to_string()),
        session_state: Some(DesktopCuaSessionState::Active),
        permissions: Some(DesktopCuaPermissions {
            accessibility: Some(if atspi_ok {
                DesktopCuaPermissionState::Granted
            } else {
                DesktopCuaPermissionState::Unknown
            }),
            screen_recording: Some(DesktopCuaPermissionState::Granted),
        }),
        unavailable_reason: None,
    }
}

// ============================================================================
// X11 Atom Cache & Connection Wrapper
// ============================================================================

#[derive(Debug, Clone, Copy)]
struct X11Atoms {
    net_client_list_stacking: Atom,
    net_client_list: Atom,
    net_active_window: Atom,
    net_wm_name: Atom,
    utf8_string: Atom,
    net_wm_pid: Atom,
    gtk_application_id: Atom,
    net_wm_state: Atom,
    net_wm_state_hidden: Atom,
    net_wm_state_maximized_vert: Atom,
    net_wm_state_maximized_horz: Atom,
    net_wm_window_type: Atom,
    net_wm_window_type_desktop: Atom,
    net_wm_window_type_dock: Atom,
    net_wm_window_type_splash: Atom,
    net_wm_window_type_notification: Atom,
    net_moveresize_window: Atom,
    wm_state: Atom,
    clipboard: Atom,
    targets: Atom,
    timestamp: Atom,
    text: Atom,
    text_plain: Atom,
    text_plain_utf8: Atom,
    nous_clip_prop: Atom,
}

impl X11Atoms {
    fn intern_all(conn: &RustConnection) -> Result<Self, HelperError> {
        let intern = |name: &[u8]| -> Result<Atom, HelperError> {
            let cookie = conn.intern_atom(false, name).map_err(|e| {
                HelperError::cua(
                    DesktopCuaErrorCode::NoActiveDisplay,
                    format!("X11 intern_atom send failed: {e}"),
                )
            })?;
            cookie
                .reply()
                .map(|r| r.atom)
                .map_err(|e| {
                    HelperError::cua(
                        DesktopCuaErrorCode::NoActiveDisplay,
                        format!("X11 intern_atom reply failed: {e}"),
                    )
                })
        };

        Ok(Self {
            net_client_list_stacking: intern(b"_NET_CLIENT_LIST_STACKING")?,
            net_client_list: intern(b"_NET_CLIENT_LIST")?,
            net_active_window: intern(b"_NET_ACTIVE_WINDOW")?,
            net_wm_name: intern(b"_NET_WM_NAME")?,
            utf8_string: intern(b"UTF8_STRING")?,
            net_wm_pid: intern(b"_NET_WM_PID")?,
            gtk_application_id: intern(b"_GTK_APPLICATION_ID")?,
            net_wm_state: intern(b"_NET_WM_STATE")?,
            net_wm_state_hidden: intern(b"_NET_WM_STATE_HIDDEN")?,
            net_wm_state_maximized_vert: intern(b"_NET_WM_STATE_MAXIMIZED_VERT")?,
            net_wm_state_maximized_horz: intern(b"_NET_WM_STATE_MAXIMIZED_HORZ")?,
            net_wm_window_type: intern(b"_NET_WM_WINDOW_TYPE")?,
            net_wm_window_type_desktop: intern(b"_NET_WM_WINDOW_TYPE_DESKTOP")?,
            net_wm_window_type_dock: intern(b"_NET_WM_WINDOW_TYPE_DOCK")?,
            net_wm_window_type_splash: intern(b"_NET_WM_WINDOW_TYPE_SPLASH")?,
            net_wm_window_type_notification: intern(b"_NET_WM_WINDOW_TYPE_NOTIFICATION")?,
            net_moveresize_window: intern(b"_NET_MOVERESIZE_WINDOW")?,
            wm_state: intern(b"WM_STATE")?,
            clipboard: intern(b"CLIPBOARD")?,
            targets: intern(b"TARGETS")?,
            timestamp: intern(b"TIMESTAMP")?,
            text: intern(b"TEXT")?,
            text_plain: intern(b"text/plain")?,
            text_plain_utf8: intern(b"text/plain;charset=utf-8")?,
            nous_clip_prop: intern(b"NOUS_CUA_CLIPBOARD_DATA")?,
        })
    }
}

struct X11State {
    conn: RustConnection,
    screen_num: usize,
    root: u32,
    atoms: X11Atoms,
}

impl X11State {
    fn connect(display: Option<&str>) -> Result<Self, HelperError> {
        let (conn, screen_num) = RustConnection::connect(display).map_err(|e| {
            HelperError::cua(
                DesktopCuaErrorCode::NoActiveDisplay,
                format!("Failed to connect to X11 display: {e}"),
            )
        })?;
        let root = conn.setup().roots[screen_num].root;
        let atoms = X11Atoms::intern_all(&conn)?;
        // Verify XTest extension is available (best-effort query).
        if let Ok(cookie) = conn.xtest_get_version(2, 2) {
            let _ = cookie.reply();
        }
        Ok(Self {
            conn,
            screen_num,
            root,
            atoms,
        })
    }

    fn root_size(&self) -> (u32, u32) {
        let screen = &self.conn.setup().roots[self.screen_num];
        (
            u32::from(screen.width_in_pixels),
            u32::from(screen.height_in_pixels),
        )
    }

    fn is_alive(&self) -> bool {
        self.conn
            .get_input_focus()
            .ok()
            .and_then(|cookie| cookie.reply().ok())
            .is_some()
    }

    fn query_root_pointer(&self) -> Option<(i32, i32)> {
        let reply = self.conn.query_pointer(self.root).ok()?.reply().ok()?;
        Some((i32::from(reply.root_x), i32::from(reply.root_y)))
    }

    fn is_escape_key_down(&self) -> bool {
        let Some((esc_kc, _)) = self.lookup_keysym(0xff1b) else {
            return false;
        };
        let Ok(cookie) = self.conn.query_keymap() else {
            return false;
        };
        let Ok(reply) = cookie.reply() else {
            return false;
        };
        let byte_idx = usize::from(esc_kc / 8);
        let bit_mask = 1u8 << (esc_kc % 8);
        reply
            .keys
            .get(byte_idx)
            .map(|b| (b & bit_mask) != 0)
            .unwrap_or(false)
    }

    fn dpi_scale(&self) -> f64 {
        // 1. Prefer Xft.dpi from RESOURCE_MANAGER
        if let Ok(cookie) = self.conn.get_property(
            false,
            self.root,
            AtomEnum::RESOURCE_MANAGER,
            AtomEnum::STRING,
            0,
            65_536,
        ) {
            if let Ok(reply) = cookie.reply() {
                if !reply.value.is_empty() {
                    let text = String::from_utf8_lossy(&reply.value);
                    if let Some(scale) = parse_xft_dpi_scale(&text) {
                        return scale;
                    }
                }
            }
        }

        // 2. Fallback to XRandR primary/connected monitor physical size
        if let Ok(res_cookie) = self.conn.randr_get_screen_resources_current(self.root) {
            if let Ok(res) = res_cookie.reply() {
                for &output in &res.outputs {
                    if let Ok(info_cookie) =
                        self.conn.randr_get_output_info(output, res.config_timestamp)
                    {
                        if let Ok(info) = info_cookie.reply() {
                            if info.mm_width > 0 && info.mm_height > 0 && info.crtc != 0 {
                                let (px_w, _) = self.root_size();
                                let dpi = (f64::from(px_w) * 25.4) / f64::from(info.mm_width);
                                if dpi.is_finite() && dpi >= 72.0 && dpi <= 384.0 {
                                    // Snap common Linux DPI steps (<= 115 -> 1.0)
                                    return if dpi < 115.0 {
                                        1.0
                                    } else {
                                        ((dpi / 96.0) * 4.0).round() / 4.0
                                    };
                                }
                            }
                        }
                    }
                }
            }
        }

        1.0
    }

    fn active_window(&self) -> Option<u32> {
        let reply = self
            .conn
            .get_property(
                false,
                self.root,
                self.atoms.net_active_window,
                AtomEnum::WINDOW,
                0,
                1,
            )
            .ok()?
            .reply()
            .ok()?;
        let val = reply.value32()?.next().filter(|&w| w != 0);
        val
    }

    /// Returns managed client windows in bottom-to-top Z-order (`_NET_CLIENT_LIST_STACKING`).
    fn client_windows_stacking(&self) -> Vec<u32> {
        for atom in [
            self.atoms.net_client_list_stacking,
            self.atoms.net_client_list,
        ] {
            if let Ok(cookie) =
                self.conn
                    .get_property(false, self.root, atom, AtomEnum::WINDOW, 0, 4096)
            {
                if let Ok(reply) = cookie.reply() {
                    if let Some(iter) = reply.value32() {
                        let list: Vec<u32> = iter.filter(|&w| w != 0).collect();
                        if !list.is_empty() {
                            return list;
                        }
                    }
                }
            }
        }
        Vec::new()
    }

    fn window_pid(&self, win: u32) -> Option<u32> {
        let reply = self
            .conn
            .get_property(
                false,
                win,
                self.atoms.net_wm_pid,
                AtomEnum::CARDINAL,
                0,
                1,
            )
            .ok()?
            .reply()
            .ok()?;
        let val = reply.value32()?.next().filter(|&p| p != 0);
        val
    }

    fn window_title(&self, win: u32) -> String {
        if let Ok(cookie) = self.conn.get_property(
            false,
            win,
            self.atoms.net_wm_name,
            self.atoms.utf8_string,
            0,
            4096,
        ) {
            if let Ok(reply) = cookie.reply() {
                if !reply.value.is_empty() {
                    return String::from_utf8_lossy(&reply.value).trim().to_string();
                }
            }
        }
        if let Ok(cookie) =
            self.conn
                .get_property(false, win, AtomEnum::WM_NAME, AtomEnum::ANY, 0, 4096)
        {
            if let Ok(reply) = cookie.reply() {
                if !reply.value.is_empty() {
                    return String::from_utf8_lossy(&reply.value).trim().to_string();
                }
            }
        }
        String::new()
    }

    fn window_wm_class(&self, win: u32) -> (Option<String>, Option<String>) {
        if let Ok(cookie) =
            self.conn
                .get_property(false, win, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 1024)
        {
            if let Ok(reply) = cookie.reply() {
                return parse_wm_class(&reply.value);
            }
        }
        (None, None)
    }

    fn window_gtk_app_id(&self, win: u32) -> Option<String> {
        let reply = self
            .conn
            .get_property(
                false,
                win,
                self.atoms.gtk_application_id,
                self.atoms.utf8_string,
                0,
                1024,
            )
            .ok()?
            .reply()
            .ok()?;
        if reply.value.is_empty() {
            return None;
        }
        let s = String::from_utf8_lossy(&reply.value)
            .trim_end_matches('\0')
            .trim()
            .to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }

    fn window_states(&self, win: u32) -> Vec<Atom> {
        let Ok(cookie) = self.conn.get_property(
            false,
            win,
            self.atoms.net_wm_state,
            AtomEnum::ATOM,
            0,
            64,
        ) else {
            return Vec::new();
        };
        let Ok(reply) = cookie.reply() else {
            return Vec::new();
        };
        reply
            .value32()
            .map(|iter| iter.collect())
            .unwrap_or_default()
    }

    fn is_window_excluded_type(&self, win: u32) -> bool {
        let Ok(cookie) = self.conn.get_property(
            false,
            win,
            self.atoms.net_wm_window_type,
            AtomEnum::ATOM,
            0,
            16,
        ) else {
            return false;
        };
        let Ok(reply) = cookie.reply() else {
            return false;
        };
        let Some(mut iter) = reply.value32() else {
            return false;
        };
        iter.any(|t| {
            t == self.atoms.net_wm_window_type_desktop
                || t == self.atoms.net_wm_window_type_dock
                || t == self.atoms.net_wm_window_type_splash
                || t == self.atoms.net_wm_window_type_notification
        })
    }

    fn is_window_minimized(&self, win: u32, states: &[Atom]) -> bool {
        if states.contains(&self.atoms.net_wm_state_hidden) {
            return true;
        }
        if let Ok(cookie) =
            self.conn
                .get_property(false, win, self.atoms.wm_state, self.atoms.wm_state, 0, 2)
        {
            if let Ok(reply) = cookie.reply() {
                if let Some(first) = reply.value32().and_then(|mut it| it.next()) {
                    // ICCCM IconicState == 3
                    if first == 3 {
                        return true;
                    }
                }
            }
        }
        false
    }

    fn window_physical_rect(&self, win: u32) -> Option<(i32, i32, u32, u32)> {
        let geom = self.conn.get_geometry(win).ok()?.reply().ok()?;
        let trans = self
            .conn
            .translate_coordinates(win, self.root, 0, 0)
            .ok()?
            .reply()
            .ok()?;
        Some((
            i32::from(trans.dst_x),
            i32::from(trans.dst_y),
            u32::from(geom.width),
            u32::from(geom.height),
        ))
    }

    fn window_is_viewable(&self, win: u32) -> bool {
        self.conn
            .get_window_attributes(win)
            .ok()
            .and_then(|c| c.reply().ok())
            .map(|a| a.map_state == MapState::VIEWABLE)
            .unwrap_or(false)
    }

    fn build_window_info(
        &self,
        win: u32,
        active_win: Option<u32>,
        dpi_scale: f64,
    ) -> Option<DesktopCuaWindowInfo> {
        if self.is_window_excluded_type(win) {
            return None;
        }
        let states = self.window_states(win);
        let minimized = self.is_window_minimized(win, &states);
        if !minimized && !self.window_is_viewable(win) {
            return None;
        }

        let (px, py, pw, ph) = self.window_physical_rect(win)?;
        if !minimized && (pw == 0 || ph == 0) {
            return None;
        }

        let pid = self.window_pid(win).unwrap_or(0);
        let title = self.window_title(win);
        if title.is_empty() && pw < 10 && ph < 10 {
            return None;
        }

        let (wm_instance, wm_class) = self.window_wm_class(win);
        let gtk_app_id = self.window_gtk_app_id(win);
        let app = inspect_linux_process_identity(
            pid,
            gtk_app_id.as_deref(),
            wm_class.as_deref(),
            wm_instance.as_deref(),
        );
        let elevated = app.elevated.unwrap_or(false);
        let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };

        Some(DesktopCuaWindowInfo {
            window_id: format_x11_window_id(win, pid),
            pid,
            process_start_time_ms: app.process_start_time_ms,
            title,
            app,
            bounds: DesktopCuaRect::new(
                f64::from(px) / scale,
                f64::from(py) / scale,
                f64::from(pw) / scale,
                f64::from(ph) / scale,
            ),
            dpi_scale: scale,
            minimized,
            focused: active_win == Some(win),
            elevated,
        })
    }

    fn capture_drawable_rgba(
        &self,
        drawable: u32,
        x: i16,
        y: i16,
        width: u16,
        height: u16,
    ) -> Result<image::RgbaImage, HelperError> {
        let reply = self
            .conn
            .get_image(ImageFormat::Z_PIXMAP, drawable, x, y, width, height, u32::MAX)
            .map_err(|e| HelperError::rpc(-32603, format!("X11 GetImage send failed: {e}")))?
            .reply()
            .map_err(|e| HelperError::rpc(-32603, format!("X11 GetImage reply failed: {e}")))?;

        let setup = self.conn.setup();
        let screen = &setup.roots[self.screen_num];
        let bpp = setup
            .pixmap_formats
            .iter()
            .find(|fmt| fmt.depth == reply.depth)
            .map(|fmt| fmt.bits_per_pixel)
            .unwrap_or(32);

        let (mut red_mask, mut green_mask, mut blue_mask) = (0x00ff_0000u32, 0x0000_ff00u32, 0x0000_00ffu32);
        'outer: for allowed in &screen.allowed_depths {
            for vis in &allowed.visuals {
                if vis.visual_id == reply.visual {
                    red_mask = vis.red_mask;
                    green_mask = vis.green_mask;
                    blue_mask = vis.blue_mask;
                    break 'outer;
                }
            }
        }

        let msb_first = setup.image_byte_order == ImageOrder::MSB_FIRST;
        x11_zpixmap_to_rgba(
            u32::from(width),
            u32::from(height),
            &reply.data,
            bpp,
            red_mask,
            green_mask,
            blue_mask,
            msb_first,
        )
    }

    fn focus_window(&self, win: u32, window_id: &str) -> Result<(), HelperError> {
        if self.active_window() == Some(win) {
            return Ok(());
        }

        let _ = self.conn.map_window(win);
        let _ = self.conn.configure_window(
            win,
            &ConfigureWindowAux::new().stack_mode(StackMode::ABOVE),
        );

        let event = ClientMessageEvent::new(
            32,
            win,
            self.atoms.net_active_window,
            [2, x11rb::CURRENT_TIME, 0, 0, 0],
        );
        let _ = self.conn.send_event(
            false,
            self.root,
            EventMask::SUBSTRUCTURE_NOTIFY | EventMask::SUBSTRUCTURE_REDIRECT,
            event,
        );
        let _ = self
            .conn
            .set_input_focus(InputFocus::PARENT, win, x11rb::CURRENT_TIME);
        let _ = self.conn.flush();

        let deadline = Instant::now() + Duration::from_millis(250);
        while Instant::now() < deadline {
            if self.active_window() == Some(win) {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(20));
        }

        if self.active_window() == Some(win) {
            Ok(())
        } else {
            // Some minimal X11 WMs without full EWMH focus tracking still accept SetInputFocus;
            // verify input focus matches win or one of its children before reporting FocusDenied.
            if let Ok(cookie) = self.conn.get_input_focus() {
                if let Ok(reply) = cookie.reply() {
                    if reply.focus == win {
                        return Ok(());
                    }
                }
            }
            Err(HelperError::cua(
                DesktopCuaErrorCode::FocusDenied,
                "X11 window manager did not transfer active focus to target window.",
            )
            .with_window_id(window_id))
        }
    }

    fn move_resize_window(
        &self,
        win: u32,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
    ) -> Result<(), HelperError> {
        // Unmaximize first so EWMH window managers honor move/resize requests.
        let unmax = ClientMessageEvent::new(
            32,
            win,
            self.atoms.net_wm_state,
            [
                NET_WM_STATE_REMOVE,
                self.atoms.net_wm_state_maximized_vert,
                self.atoms.net_wm_state_maximized_horz,
                2,
                0,
            ],
        );
        let _ = self.conn.send_event(
            false,
            self.root,
            EventMask::SUBSTRUCTURE_NOTIFY | EventMask::SUBSTRUCTURE_REDIRECT,
            unmax,
        );

        // EWMH `_NET_MOVERESIZE_WINDOW`:
        // flags = StaticGravity (10) | X(1<<8) | Y(1<<9) | W(1<<10) | H(1<<11) | SourcePager(2<<12)
        let flags: u32 = 10 | (1 << 8) | (1 << 9) | (1 << 10) | (1 << 11) | (2 << 12);
        let mr = ClientMessageEvent::new(
            32,
            win,
            self.atoms.net_moveresize_window,
            [flags, x as u32, y as u32, w, h],
        );
        let _ = self.conn.send_event(
            false,
            self.root,
            EventMask::SUBSTRUCTURE_NOTIFY | EventMask::SUBSTRUCTURE_REDIRECT,
            mr,
        );

        let _ = self.conn.configure_window(
            win,
            &ConfigureWindowAux::new()
                .x(x)
                .y(y)
                .width(w)
                .height(h),
        );
        self.conn
            .flush()
            .map_err(|e| HelperError::rpc(-32603, format!("X11 flush failed: {e}")))?;
        Ok(())
    }

    fn warp_and_click(&self, x: f64, y: f64, action: DesktopCuaActionName) -> Result<(), HelperError> {
        let rx = x.round().clamp(-32768.0, 32767.0) as i16;
        let ry = y.round().clamp(-32768.0, 32767.0) as i16;

        self.conn
            .xtest_fake_input(MOTION_NOTIFY_EVENT, 0, x11rb::CURRENT_TIME, self.root, rx, ry, 0)
            .map_err(|e| HelperError::rpc(-32603, format!("XTest motion failed: {e}")))?;

        let click_once = |button: u8| -> Result<(), HelperError> {
            self.conn
                .xtest_fake_input(BUTTON_PRESS_EVENT, button, x11rb::CURRENT_TIME, x11rb::NONE, 0, 0, 0)
                .map_err(|e| HelperError::rpc(-32603, format!("XTest button press failed: {e}")))?;
            self.conn
                .xtest_fake_input(BUTTON_RELEASE_EVENT, button, x11rb::CURRENT_TIME, x11rb::NONE, 0, 0, 0)
                .map_err(|e| HelperError::rpc(-32603, format!("XTest button release failed: {e}")))?;
            Ok(())
        };

        match action {
            DesktopCuaActionName::Move => {}
            DesktopCuaActionName::Click => click_once(1)?,
            DesktopCuaActionName::DoubleClick => {
                click_once(1)?;
                let _ = self.conn.flush();
                thread::sleep(Duration::from_millis(40));
                click_once(1)?;
            }
            DesktopCuaActionName::RightClick => click_once(3)?,
            _ => {}
        }

        self.conn
            .flush()
            .map_err(|e| HelperError::rpc(-32603, format!("X11 flush failed: {e}")))?;
        Ok(())
    }

    fn drag_pointer(&self, x1: f64, y1: f64, x2: f64, y2: f64) -> Result<(), HelperError> {
        let sx = x1.round().clamp(-32768.0, 32767.0) as i16;
        let sy = y1.round().clamp(-32768.0, 32767.0) as i16;
        self.conn
            .xtest_fake_input(MOTION_NOTIFY_EVENT, 0, x11rb::CURRENT_TIME, self.root, sx, sy, 0)
            .map_err(|e| HelperError::rpc(-32603, format!("XTest drag start move failed: {e}")))?;
        self.conn
            .xtest_fake_input(BUTTON_PRESS_EVENT, 1, x11rb::CURRENT_TIME, x11rb::NONE, 0, 0, 0)
            .map_err(|e| HelperError::rpc(-32603, format!("XTest drag press failed: {e}")))?;
        let _ = self.conn.flush();

        let steps = 10;
        for i in 1..=steps {
            let t = f64::from(i) / f64::from(steps);
            let mx = (x1 + (x2 - x1) * t).round().clamp(-32768.0, 32767.0) as i16;
            let my = (y1 + (y2 - y1) * t).round().clamp(-32768.0, 32767.0) as i16;
            self.conn
                .xtest_fake_input(MOTION_NOTIFY_EVENT, 0, x11rb::CURRENT_TIME, self.root, mx, my, 0)
                .map_err(|e| HelperError::rpc(-32603, format!("XTest drag move failed: {e}")))?;
            let _ = self.conn.flush();
            thread::sleep(Duration::from_millis(10));
        }

        self.conn
            .xtest_fake_input(BUTTON_RELEASE_EVENT, 1, x11rb::CURRENT_TIME, x11rb::NONE, 0, 0, 0)
            .map_err(|e| HelperError::rpc(-32603, format!("XTest drag release failed: {e}")))?;
        self.conn
            .flush()
            .map_err(|e| HelperError::rpc(-32603, format!("X11 flush failed: {e}")))?;
        Ok(())
    }

    fn scroll_at(
        &self,
        x: f64,
        y: f64,
        direction: DesktopCuaScrollDirection,
        amount: u32,
    ) -> Result<(), HelperError> {
        let rx = x.round().clamp(-32768.0, 32767.0) as i16;
        let ry = y.round().clamp(-32768.0, 32767.0) as i16;
        self.conn
            .xtest_fake_input(MOTION_NOTIFY_EVENT, 0, x11rb::CURRENT_TIME, self.root, rx, ry, 0)
            .map_err(|e| HelperError::rpc(-32603, format!("XTest scroll motion failed: {e}")))?;

        let button: u8 = match direction {
            DesktopCuaScrollDirection::Up => 4,
            DesktopCuaScrollDirection::Down => 5,
            DesktopCuaScrollDirection::Left => 6,
            DesktopCuaScrollDirection::Right => 7,
        };

        // Interpret small values (e.g. 3) as wheel notches and pixel amounts (e.g. 400) as notches/100.
        let notches = if amount >= 60 {
            (amount / 100).clamp(1, 30)
        } else {
            amount.clamp(1, 30)
        };

        for _ in 0..notches {
            self.conn
                .xtest_fake_input(BUTTON_PRESS_EVENT, button, x11rb::CURRENT_TIME, x11rb::NONE, 0, 0, 0)
                .map_err(|e| HelperError::rpc(-32603, format!("XTest scroll press failed: {e}")))?;
            self.conn
                .xtest_fake_input(BUTTON_RELEASE_EVENT, button, x11rb::CURRENT_TIME, x11rb::NONE, 0, 0, 0)
                .map_err(|e| HelperError::rpc(-32603, format!("XTest scroll release failed: {e}")))?;
        }
        self.conn
            .flush()
            .map_err(|e| HelperError::rpc(-32603, format!("X11 flush failed: {e}")))?;
        Ok(())
    }

    /// Queries the active X11 keymap and resolves a KeySym to `(keycode, needs_shift)`.
    fn lookup_keysym(&self, target_sym: u32) -> Option<(u8, bool)> {
        let setup = self.conn.setup();
        let min_kc = setup.min_keycode;
        let max_kc = setup.max_keycode;
        let count = max_kc.saturating_sub(min_kc).saturating_add(1);
        let reply = self
            .conn
            .get_keyboard_mapping(min_kc, count)
            .ok()?
            .reply()
            .ok()?;
        let kpk = usize::from(reply.keysyms_per_keycode);
        if kpk == 0 {
            return None;
        }

        // First pass: check unshifted column (index 0)
        for offset in 0..usize::from(count) {
            let base = offset * kpk;
            if base < reply.keysyms.len() && reply.keysyms[base] == target_sym {
                return Some((min_kc.saturating_add(offset as u8), false));
            }
        }
        // Second pass: check Shift column (index 1)
        if kpk >= 2 {
            for offset in 0..usize::from(count) {
                let base = offset * kpk;
                if base + 1 < reply.keysyms.len() && reply.keysyms[base + 1] == target_sym {
                    return Some((min_kc.saturating_add(offset as u8), true));
                }
            }
        }
        // Third pass: any remaining group columns
        for offset in 0..usize::from(count) {
            let base = offset * kpk;
            for col in 2..kpk {
                if base + col < reply.keysyms.len() && reply.keysyms[base + col] == target_sym {
                    return Some((min_kc.saturating_add(offset as u8), col % 2 == 1));
                }
            }
        }
        None
    }

    fn send_key_combo(&self, keys: &[String]) -> Result<(), HelperError> {
        let mut resolved: Vec<(u8, bool)> = Vec::with_capacity(keys.len());
        for k in keys {
            let sym = map_key_name_to_x11_keysym(k)?;
            let kc = self.lookup_keysym(sym).ok_or_else(|| {
                HelperError::rpc(
                    JSONRPC_INVALID_PARAMS,
                    format!("Key '{k}' (keysym 0x{sym:x}) has no keycode on current X11 keymap."),
                )
            })?;
            resolved.push(kc);
        }

        let shift_kc = self.lookup_keysym(0xffe1).map(|(kc, _)| kc);
        let total = resolved.len();
        let mut pressed: Vec<u8> = Vec::with_capacity(total + 1);
        for (idx, (kc, needs_shift)) in resolved.into_iter().enumerate() {
            if needs_shift {
                if let Some(skc) = shift_kc {
                    if !pressed.contains(&skc) {
                        self.conn
                            .xtest_fake_input(KEY_PRESS_EVENT, skc, x11rb::CURRENT_TIME, x11rb::NONE, 0, 0, 0)
                            .map_err(|e| HelperError::rpc(-32603, format!("XTest shift press failed: {e}")))?;
                        pressed.push(skc);
                    }
                }
            }
            self.conn
                .xtest_fake_input(KEY_PRESS_EVENT, kc, x11rb::CURRENT_TIME, x11rb::NONE, 0, 0, 0)
                .map_err(|e| HelperError::rpc(-32603, format!("XTest key press failed: {e}")))?;
            pressed.push(kc);
            if idx + 1 < total {
                let _ = self.conn.flush();
                thread::sleep(Duration::from_millis(5));
            }
        }

        if total > 1 {
            let _ = self.conn.flush();
            thread::sleep(Duration::from_millis(5));
        }

        for kc in pressed.into_iter().rev() {
            self.conn
                .xtest_fake_input(KEY_RELEASE_EVENT, kc, x11rb::CURRENT_TIME, x11rb::NONE, 0, 0, 0)
                .map_err(|e| HelperError::rpc(-32603, format!("XTest key release failed: {e}")))?;
        }
        self.conn
            .flush()
            .map_err(|e| HelperError::rpc(-32603, format!("X11 flush failed: {e}")))?;
        Ok(())
    }

    fn try_type_ascii_direct(&self, text: &str) -> Option<Result<(), HelperError>> {
        if !text
            .chars()
            .all(|c| c.is_ascii() && (0x20..=0x7e).contains(&(c as u32)))
        {
            return None;
        }
        let mut seq: Vec<(u8, bool)> = Vec::with_capacity(text.len());
        for ch in text.chars() {
            let (kc, shift) = self.lookup_keysym(ch as u32)?;
            seq.push((kc, shift));
        }
        let shift_kc = self.lookup_keysym(0xffe1).map(|(kc, _)| kc);

        for (kc, shift) in seq {
            if shift {
                let skc = shift_kc?;
                if let Err(e) = self.conn.xtest_fake_input(
                    KEY_PRESS_EVENT,
                    skc,
                    x11rb::CURRENT_TIME,
                    x11rb::NONE,
                    0,
                    0,
                    0,
                ) {
                    return Some(Err(HelperError::rpc(-32603, format!("XTest key failed: {e}"))));
                }
            }
            if let Err(e) = self.conn.xtest_fake_input(
                KEY_PRESS_EVENT,
                kc,
                x11rb::CURRENT_TIME,
                x11rb::NONE,
                0,
                0,
                0,
            ) {
                return Some(Err(HelperError::rpc(-32603, format!("XTest key failed: {e}"))));
            }
            if let Err(e) = self.conn.xtest_fake_input(
                KEY_RELEASE_EVENT,
                kc,
                x11rb::CURRENT_TIME,
                x11rb::NONE,
                0,
                0,
                0,
            ) {
                return Some(Err(HelperError::rpc(-32603, format!("XTest key failed: {e}"))));
            }
            if shift {
                if let Some(skc) = shift_kc {
                    let _ = self.conn.xtest_fake_input(
                        KEY_RELEASE_EVENT,
                        skc,
                        x11rb::CURRENT_TIME,
                        x11rb::NONE,
                        0,
                        0,
                        0,
                    );
                }
            }
        }
        if let Err(e) = self.conn.flush() {
            return Some(Err(HelperError::rpc(-32603, format!("X11 flush failed: {e}"))));
        }
        Some(Ok(()))
    }

    /// Reads the current X11 `CLIPBOARD` UTF-8 text (best-effort, <= 150ms timeout) so we can
    /// restore the user's clipboard after pasting UTF-8/Chinese text.
    fn read_clipboard_utf8(&self) -> Option<Vec<u8>> {
        let owner = self
            .conn
            .get_selection_owner(self.atoms.clipboard)
            .ok()?
            .reply()
            .ok()?
            .owner;
        if owner == x11rb::NONE {
            return None;
        }

        let win = self.conn.generate_id().ok()?;
        self.conn
            .create_window(
                x11rb::COPY_DEPTH_FROM_PARENT,
                win,
                self.root,
                0,
                0,
                1,
                1,
                0,
                WindowClass::INPUT_OUTPUT,
                0,
                &CreateWindowAux::new(),
            )
            .ok()?;
        let _ = self.conn.convert_selection(
            win,
            self.atoms.clipboard,
            self.atoms.utf8_string,
            self.atoms.nous_clip_prop,
            x11rb::CURRENT_TIME,
        );
        let _ = self.conn.flush();

        let deadline = Instant::now() + Duration::from_millis(150);
        let mut result = None;
        while Instant::now() < deadline {
            if let Ok(Some(ev)) = self.conn.poll_for_event() {
                if let X11Event::SelectionNotify(sn) = ev {
                    if sn.requestor == win && sn.property != x11rb::NONE {
                        if let Ok(cookie) = self.conn.get_property(
                            true,
                            win,
                            sn.property,
                            AtomEnum::ANY,
                            0,
                            262_144,
                        ) {
                            if let Ok(reply) = cookie.reply() {
                                if !reply.value.is_empty() {
                                    result = Some(reply.value);
                                }
                            }
                        }
                    }
                    break;
                }
            } else {
                thread::sleep(Duration::from_millis(5));
            }
        }
        let _ = self.conn.destroy_window(win);
        let _ = self.conn.flush();
        result
    }
}

/// Pure-Rust background X11 `CLIPBOARD` selection owner so UTF-8 / Chinese paste works with
/// ZERO external `xclip`/`xsel` dependencies and automatically saves/restores clipboard contents.
struct ClipboardOwnerHandle {
    state: Arc<(Mutex<ClipboardShared>, Condvar)>,
    thread: Option<thread::JoinHandle<()>>,
}

struct ClipboardShared {
    payload: Vec<u8>,
    ready: bool,
    owner_acquired: bool,
    serve_count: u64,
    stop: bool,
}

impl ClipboardOwnerHandle {
    fn start(display: Option<String>, payload: Vec<u8>) -> Result<Self, HelperError> {
        let state = Arc::new((
            Mutex::new(ClipboardShared {
                payload,
                ready: false,
                owner_acquired: false,
                serve_count: 0,
                stop: false,
            }),
            Condvar::new(),
        ));
        let state_bg = Arc::clone(&state);

        let handle = thread::spawn(move || {
            let signal_failed = || {
                let (lock, cv) = &*state_bg;
                if let Ok(mut g) = lock.lock() {
                    g.ready = true;
                    g.owner_acquired = false;
                    g.stop = true;
                    cv.notify_all();
                }
            };

            let Ok(x11) = X11State::connect(display.as_deref()) else {
                signal_failed();
                return;
            };
            let Ok(win) = x11.conn.generate_id() else {
                signal_failed();
                return;
            };
            if x11
                .conn
                .create_window(
                    x11rb::COPY_DEPTH_FROM_PARENT,
                    win,
                    x11.root,
                    0,
                    0,
                    1,
                    1,
                    0,
                    WindowClass::INPUT_OUTPUT,
                    0,
                    &CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE),
                )
                .is_err()
            {
                signal_failed();
                return;
            }

            // Acquire a genuine X11 server timestamp per ICCCM 2.1 via a zero-length PropertyNotify.
            let mut owner_ts = x11rb::CURRENT_TIME;
            if x11
                .conn
                .change_property8(
                    PropMode::APPEND,
                    win,
                    x11.atoms.nous_clip_prop,
                    AtomEnum::STRING,
                    &[],
                )
                .is_ok()
                && x11.conn.flush().is_ok()
            {
                let ts_deadline = Instant::now() + Duration::from_millis(80);
                while Instant::now() < ts_deadline {
                    match x11.conn.poll_for_event() {
                        Ok(Some(X11Event::PropertyNotify(ev))) if ev.window == win => {
                            owner_ts = ev.time;
                            break;
                        }
                        Ok(Some(_)) => {}
                        Ok(None) => thread::sleep(Duration::from_millis(2)),
                        Err(_) => break,
                    }
                }
            }

            let _ = x11
                .conn
                .set_selection_owner(win, x11.atoms.clipboard, owner_ts);
            let _ = x11.conn.flush();

            // Synchronize via GetSelectionOwner round-trip so ownership is guaranteed on the X server
            // before the caller injects Ctrl+V.
            let acquired = x11
                .conn
                .get_selection_owner(x11.atoms.clipboard)
                .ok()
                .and_then(|c| c.reply().ok())
                .map(|r| r.owner == win)
                .unwrap_or(false);

            {
                let (lock, cv) = &*state_bg;
                if let Ok(mut g) = lock.lock() {
                    g.ready = true;
                    g.owner_acquired = acquired;
                    if !acquired {
                        g.stop = true;
                    }
                    cv.notify_all();
                }
            }

            if !acquired {
                let _ = x11.conn.destroy_window(win);
                let _ = x11.conn.flush();
                return;
            }

            let max_lifetime = Instant::now() + Duration::from_secs(60);
            while Instant::now() < max_lifetime {
                {
                    let (lock, _) = &*state_bg;
                    if lock.lock().map(|g| g.stop).unwrap_or(true) {
                        break;
                    }
                }
                match x11.conn.poll_for_event() {
                    Ok(Some(X11Event::SelectionClear(_))) => break,
                    Ok(Some(X11Event::SelectionRequest(req))) => {
                        let prop = if req.property == x11rb::NONE {
                            req.target
                        } else {
                            req.property
                        };
                        let mut delivered_prop = x11rb::NONE;

                        if req.target == x11.atoms.targets {
                            let supported = [
                                x11.atoms.targets,
                                x11.atoms.timestamp,
                                x11.atoms.utf8_string,
                                x11.atoms.text_plain_utf8,
                                x11.atoms.text_plain,
                                x11.atoms.text,
                                Atom::from(AtomEnum::STRING),
                            ];
                            if x11
                                .conn
                                .change_property32(
                                    PropMode::REPLACE,
                                    req.requestor,
                                    prop,
                                    AtomEnum::ATOM,
                                    &supported,
                                )
                                .is_ok()
                            {
                                delivered_prop = prop;
                            }
                        } else if req.target == x11.atoms.timestamp {
                            if x11
                                .conn
                                .change_property32(
                                    PropMode::REPLACE,
                                    req.requestor,
                                    prop,
                                    AtomEnum::INTEGER,
                                    &[owner_ts],
                                )
                                .is_ok()
                            {
                                delivered_prop = prop;
                            }
                        } else if req.target == x11.atoms.utf8_string
                            || req.target == x11.atoms.text_plain_utf8
                            || req.target == x11.atoms.text_plain
                            || req.target == x11.atoms.text
                            || req.target == Atom::from(AtomEnum::STRING)
                        {
                            let bytes = state_bg
                                .0
                                .lock()
                                .map(|g| g.payload.clone())
                                .unwrap_or_default();
                            if x11
                                .conn
                                .change_property8(
                                    PropMode::REPLACE,
                                    req.requestor,
                                    prop,
                                    req.target,
                                    &bytes,
                                )
                                .is_ok()
                            {
                                delivered_prop = prop;
                                let (lock, cv) = &*state_bg;
                                if let Ok(mut g) = lock.lock() {
                                    g.serve_count = g.serve_count.saturating_add(1);
                                    cv.notify_all();
                                }
                            }
                        }

                        let notify = SelectionNotifyEvent {
                            response_type: x11rb::protocol::xproto::SELECTION_NOTIFY_EVENT,
                            sequence: 0,
                            time: req.time,
                            requestor: req.requestor,
                            selection: req.selection,
                            target: req.target,
                            property: delivered_prop,
                        };
                        let _ = x11
                            .conn
                            .send_event(false, req.requestor, EventMask::NO_EVENT, notify);
                        let _ = x11.conn.flush();
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => thread::sleep(Duration::from_millis(5)),
                    Err(_) => break,
                }
            }

            let _ = x11.conn.destroy_window(win);
            let _ = x11.conn.flush();
        });

        // Wait up to 400ms for clipboard owner to claim CLIPBOARD selection on the X server.
        let acquired = {
            let (lock, cv) = &*state;
            let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
            let (guard, _) = cv
                .wait_timeout_while(guard, Duration::from_millis(400), |g| !g.ready)
                .unwrap_or_else(|p| p.into_inner());
            guard.owner_acquired
        };

        let owner = Self {
            state,
            thread: Some(handle),
        };
        if !acquired {
            owner.stop();
            return Err(HelperError::rpc(
                -32603,
                "Failed to acquire X11 CLIPBOARD selection ownership.",
            ));
        }

        Ok(owner)
    }

    fn serve_count(&self) -> u64 {
        self.state
            .0
            .lock()
            .map(|g| g.serve_count)
            .unwrap_or(0)
    }

    fn wait_for_serve_after(&self, before: u64, timeout: Duration) -> bool {
        let (lock, cv) = &*self.state;
        let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let (guard, _) = cv
            .wait_timeout_while(guard, timeout, |g| g.serve_count <= before && !g.stop)
            .unwrap_or_else(|p| p.into_inner());
        guard.serve_count > before
    }

    fn swap_payload(&self, new_payload: Vec<u8>) {
        let (lock, _) = &*self.state;
        if let Ok(mut g) = lock.lock() {
            g.payload = new_payload;
        }
    }

    fn stop(mut self) {
        {
            let (lock, cv) = &*self.state;
            if let Ok(mut g) = lock.lock() {
                g.stop = true;
                cv.notify_all();
            }
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for ClipboardOwnerHandle {
    fn drop(&mut self) {
        let (lock, cv) = &*self.state;
        if let Ok(mut g) = lock.lock() {
            g.stop = true;
            cv.notify_all();
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

// ============================================================================
// Process Identity & Boot Time (/proc)
// ============================================================================

fn boot_time_secs() -> Option<u64> {
    static BOOT_TIME: OnceLock<Option<u64>> = OnceLock::new();
    *BOOT_TIME.get_or_init(|| {
        let content = fs::read_to_string("/proc/stat").ok()?;
        parse_proc_boot_time_secs(&content)
    })
}

fn proc_start_time_ms(pid: u32) -> Option<u64> {
    if pid == 0 {
        return None;
    }
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let ticks = parse_proc_stat_start_ticks(&stat)?;
    let btime = boot_time_secs()?;
    // Standard Linux USER_HZ is 100 ticks/sec (10ms per tick).
    Some(btime.saturating_mul(1000).saturating_add(ticks.saturating_mul(10)))
}

fn inspect_linux_process_identity(
    pid: u32,
    gtk_app_id: Option<&str>,
    wm_class: Option<&str>,
    wm_instance: Option<&str>,
) -> DesktopCuaVerifiedAppIdentity {
    let executable_path = if pid > 0 {
        fs::read_link(format!("/proc/{pid}/exe"))
            .ok()
            .map(|p| {
                let s = p.to_string_lossy().to_string();
                s.strip_suffix(" (deleted)").unwrap_or(&s).to_string()
            })
            .filter(|s| !s.is_empty())
            .or_else(|| {
                fs::read(format!("/proc/{pid}/cmdline"))
                    .ok()
                    .and_then(|bytes| {
                        bytes
                            .split(|&b| b == 0)
                            .next()
                            .map(|s| String::from_utf8_lossy(s).trim().to_string())
                    })
                    .filter(|s| s.starts_with('/'))
            })
    } else {
        None
    };

    let comm = if pid > 0 {
        fs::read_to_string(format!("/proc/{pid}/comm"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    } else {
        None
    };

    let elevated = if pid > 0 {
        fs::read_to_string(format!("/proc/{pid}/status"))
            .ok()
            .and_then(|s| parse_proc_status_euid(&s))
            .map(|euid| euid == 0)
            .unwrap_or(false)
    } else {
        false
    };

    let exe_basename = executable_path
        .as_deref()
        .and_then(canonical_executable_basename);

    let app_id = gtk_app_id
        .map(normalize_app_id)
        .filter(|s| !s.is_empty())
        .or_else(|| wm_class.map(normalize_app_id).filter(|s| !s.is_empty()))
        .or_else(|| wm_instance.map(normalize_app_id).filter(|s| !s.is_empty()))
        .or_else(|| exe_basename.clone())
        .or_else(|| comm.as_deref().map(normalize_app_id))
        .unwrap_or_else(|| format!("pid:{pid}"));

    let bundle_id = gtk_app_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| wm_class.map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned))
        .or_else(|| wm_instance.map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned))
        .or_else(|| exe_basename.clone())
        .or_else(|| comm.clone())
        .or_else(|| Some(app_id.clone()));

    let mut identity = DesktopCuaVerifiedAppIdentity {
        app_id,
        pid,
        process_start_time_ms: proc_start_time_ms(pid),
        bundle_id,
        executable_path,
        package_family_name: None,
        signing_team_id: None,
        code_sign_valid: None,
        elevated: Some(elevated),
        sensitive_category: None,
    };
    identity.sensitive_category = Some(classify_sensitive_category(&identity));
    identity
}

// ============================================================================
// AT-SPI2 Pure-Rust D-Bus Helpers (zbus blocking)
// ============================================================================

fn dbus_get_string_prop(
    conn: &DbusConnection,
    dest: &str,
    path: &str,
    iface: &str,
    primary_prop: &str,
    fallback_prop: &str,
) -> Option<String> {
    for prop in [primary_prop, fallback_prop] {
        if let Ok(reply) = conn.call_method(
            Some(dest),
            path,
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &(iface, prop),
        ) {
            if let Ok(val) = reply.body().deserialize::<OwnedValue>() {
                if let Ok(s) = String::try_from(val) {
                    return Some(s);
                }
            }
        }
    }
    None
}

fn atspi_get_children(conn: &DbusConnection, dest: &str, path: &str) -> Vec<(String, String)> {
    let Ok(reply) = conn.call_method(
        Some(dest),
        path,
        Some("org.a11y.atspi.Accessible"),
        "GetChildren",
        &(),
    ) else {
        return Vec::new();
    };
    let Ok(raw) = reply.body().deserialize::<Vec<(String, OwnedObjectPath)>>() else {
        return Vec::new();
    };
    raw.into_iter()
        .filter(|(b, p)| !b.is_empty() && !p.as_str().is_empty())
        .map(|(b, p)| (b, p.as_str().to_string()))
        .collect()
}

fn atspi_get_role(conn: &DbusConnection, dest: &str, path: &str) -> (u32, String) {
    let role_id = conn
        .call_method(
            Some(dest),
            path,
            Some("org.a11y.atspi.Accessible"),
            "GetRole",
            &(),
        )
        .ok()
        .and_then(|r| r.body().deserialize::<u32>().ok())
        .unwrap_or(0);

    let role_name = conn
        .call_method(
            Some(dest),
            path,
            Some("org.a11y.atspi.Accessible"),
            "GetRoleName",
            &(),
        )
        .ok()
        .and_then(|r| r.body().deserialize::<String>().ok())
        .unwrap_or_default();

    (role_id, role_name)
}

fn atspi_get_states(conn: &DbusConnection, dest: &str, path: &str) -> Vec<u32> {
    conn.call_method(
        Some(dest),
        path,
        Some("org.a11y.atspi.Accessible"),
        "GetState",
        &(),
    )
    .ok()
    .and_then(|r| r.body().deserialize::<Vec<u32>>().ok())
    .unwrap_or_default()
}

fn has_atspi_state(states: &[u32], bit: u32) -> bool {
    let word_idx = (bit / 32) as usize;
    let bit_mask = 1u32 << (bit % 32);
    states
        .get(word_idx)
        .map(|w| (w & bit_mask) != 0)
        .unwrap_or(false)
}

fn atspi_get_screen_extents(
    conn: &DbusConnection,
    dest: &str,
    path: &str,
) -> Option<(i32, i32, i32, i32)> {
    let reply = conn
        .call_method(
            Some(dest),
            path,
            Some("org.a11y.atspi.Component"),
            "GetExtents",
            &(0u32,), // ATSPI_COORD_TYPE_SCREEN = 0
        )
        .ok()?;
    let (x, y, w, h) = reply.body().deserialize::<(i32, i32, i32, i32)>().ok()?;
    // Filter out GTK/AT-SPI2 sentinel coordinates (e.g. i32::MAX / i32::MIN for unallocated widgets).
    if x.abs() > 100_000 || y.abs() > 100_000 || w <= 0 || h <= 0 || w > 100_000 || h > 100_000 {
        return None;
    }
    Some((x, y, w, h))
}

fn dbus_get_i32_prop(
    conn: &DbusConnection,
    dest: &str,
    path: &str,
    iface: &str,
    primary_prop: &str,
    fallback_prop: &str,
) -> Option<i32> {
    for prop in [primary_prop, fallback_prop] {
        if let Ok(reply) = conn.call_method(
            Some(dest),
            path,
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &(iface, prop),
        ) {
            if let Ok(val) = reply.body().deserialize::<OwnedValue>() {
                if let Ok(n) = i32::try_from(val) {
                    return Some(n);
                }
            }
        }
    }
    None
}

fn atspi_get_interfaces(conn: &DbusConnection, dest: &str, path: &str) -> Option<Vec<String>> {
    let reply = conn
        .call_method(
            Some(dest),
            path,
            Some("org.a11y.atspi.Accessible"),
            "GetInterfaces",
            &(),
        )
        .ok()?;
    let ifaces: Vec<String> = reply.body().deserialize().ok()?;
    if ifaces.is_empty() {
        None
    } else {
        Some(ifaces)
    }
}

fn atspi_get_actions(
    conn: &DbusConnection,
    dest: &str,
    path: &str,
    ifaces: Option<&[String]>,
) -> Vec<String> {
    if !has_atspi_interface(ifaces, "org.a11y.atspi.Action", "Action") {
        return Vec::new();
    }

    // IMPORTANT: Never call `org.a11y.atspi.Action.GetActions` (`a(sss)`).
    // Ubuntu 22.04 `at-spi2-atk` (libatk-bridge-2.0) has a known D-Bus struct serialization
    // bug in `GetActions` that triggers `SIGABRT` inside the target GTK3 application.
    // Query scalar `NActions` + `GetName(i32) -> String` instead.
    let n_actions = dbus_get_i32_prop(
        conn,
        dest,
        path,
        "org.a11y.atspi.Action",
        "NActions",
        "nActions",
    )
    .unwrap_or(0)
    .clamp(0, MAX_ATSPI_ACTIONS);

    if n_actions <= 0 {
        return Vec::new();
    }

    let mut names = Vec::with_capacity(n_actions as usize);
    for idx in 0..n_actions {
        if let Ok(reply) = conn.call_method(
            Some(dest),
            path,
            Some("org.a11y.atspi.Action"),
            "GetName",
            &(idx,),
        ) {
            if let Ok(name) = reply.body().deserialize::<String>() {
                let trimmed = name.trim();
                if !trimmed.is_empty() {
                    names.push(trimmed.to_string());
                }
            }
        }
    }

    if names.is_empty() {
        names.push("activate".to_string());
    }
    names
}

fn atspi_do_action(conn: &DbusConnection, dest: &str, path: &str, index: i32) -> bool {
    conn.call_method(
        Some(dest),
        path,
        Some("org.a11y.atspi.Action"),
        "DoAction",
        &(index,),
    )
    .ok()
    .and_then(|r| r.body().deserialize::<bool>().ok())
    .unwrap_or(false)
}

fn atspi_get_text_value(
    conn: &DbusConnection,
    dest: &str,
    path: &str,
    ifaces: Option<&[String]>,
) -> Option<String> {
    if !has_atspi_interface(ifaces, "org.a11y.atspi.Text", "Text") {
        return None;
    }
    let char_count = dbus_get_i32_prop(
        conn,
        dest,
        path,
        "org.a11y.atspi.Text",
        "CharacterCount",
        "characterCount",
    );
    if let Some(count) = char_count {
        if count <= 0 {
            return Some(String::new());
        }
    }
    let end_offset = char_count.map(|c| c.min(512)).unwrap_or(512);
    let reply = conn
        .call_method(
            Some(dest),
            path,
            Some("org.a11y.atspi.Text"),
            "GetText",
            &(0i32, end_offset),
        )
        .ok()?;
    let text: String = reply.body().deserialize().ok()?;
    Some(text)
}

fn atspi_set_text_contents(conn: &DbusConnection, dest: &str, path: &str, text: &str) -> bool {
    conn.call_method(
        Some(dest),
        path,
        Some("org.a11y.atspi.EditableText"),
        "SetTextContents",
        &(text,),
    )
    .ok()
    .and_then(|r| r.body().deserialize::<bool>().ok())
    .unwrap_or(false)
}

fn atspi_set_numeric_value(conn: &DbusConnection, dest: &str, path: &str, value: f64) -> bool {
    conn.call_method(
        Some(dest),
        path,
        Some("org.freedesktop.DBus.Properties"),
        "Set",
        &("org.a11y.atspi.Value", "CurrentValue", zbus::zvariant::Value::F64(value)),
    )
    .is_ok()
}

fn atspi_step_numeric_value(
    conn: &DbusConnection,
    dest: &str,
    path: &str,
    ifaces: Option<&[String]>,
    increase: bool,
    amount: u32,
) -> bool {
    if !has_atspi_interface(ifaces, "org.a11y.atspi.Value", "Value") {
        return false;
    }
    let get_f64 = |prop: &str| -> Option<f64> {
        let reply = conn
            .call_method(
                Some(dest),
                path,
                Some("org.freedesktop.DBus.Properties"),
                "Get",
                &("org.a11y.atspi.Value", prop),
            )
            .ok()?;
        let val: OwnedValue = reply.body().deserialize().ok()?;
        f64::try_from(val).ok()
    };
    let Some(cur) = get_f64("CurrentValue") else {
        return false;
    };
    let min_v = get_f64("MinimumValue").unwrap_or(0.0);
    let max_v = get_f64("MaximumValue").unwrap_or(100.0);
    let min_inc = get_f64("MinimumIncrement")
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or_else(|| ((max_v - min_v) * 0.1).max(1.0));
    let steps = if amount >= 60 {
        f64::from((amount / 100).clamp(1, 10))
    } else {
        f64::from(amount.clamp(1, 10))
    };
    let delta = min_inc * steps;
    let next = if increase {
        (cur + delta).min(max_v)
    } else {
        (cur - delta).max(min_v)
    };
    atspi_set_numeric_value(conn, dest, path, next)
}

fn atspi_scroll_to(
    conn: &DbusConnection,
    dest: &str,
    path: &str,
    ifaces: Option<&[String]>,
) -> bool {
    if !has_atspi_interface(ifaces, "org.a11y.atspi.Component", "Component") {
        return false;
    }
    // ATSPI_SCROLL_ANYWHERE = 6
    conn.call_method(
        Some(dest),
        path,
        Some("org.a11y.atspi.Component"),
        "ScrollTo",
        &(6u32,),
    )
    .ok()
    .and_then(|r| r.body().deserialize::<bool>().ok())
    .unwrap_or(false)
}

fn atspi_try_select_via_parent(conn: &DbusConnection, dest: &str, path: &str) -> bool {
    let Ok(parent_reply) = conn.call_method(
        Some(dest),
        path,
        Some("org.freedesktop.DBus.Properties"),
        "Get",
        &("org.a11y.atspi.Accessible", "Parent"),
    ) else {
        return false;
    };
    let Ok(parent_val) = parent_reply.body().deserialize::<OwnedValue>() else {
        return false;
    };
    let Ok((parent_bus, parent_path)) = <(String, OwnedObjectPath)>::try_from(parent_val) else {
        return false;
    };
    let parent_path_str = parent_path.as_str();
    let parent_ifaces = atspi_get_interfaces(conn, &parent_bus, parent_path_str);
    if !has_atspi_interface(parent_ifaces.as_deref(), "org.a11y.atspi.Selection", "Selection") {
        return false;
    }
    let Ok(idx_reply) = conn.call_method(
        Some(dest),
        path,
        Some("org.a11y.atspi.Accessible"),
        "GetIndexInParent",
        &(),
    ) else {
        return false;
    };
    let Ok(child_idx) = idx_reply.body().deserialize::<i32>() else {
        return false;
    };
    if child_idx < 0 {
        return false;
    }
    conn.call_method(
        Some(parent_bus.as_str()),
        parent_path_str,
        Some("org.a11y.atspi.Selection"),
        "SelectChild",
        &(child_idx,),
    )
    .ok()
    .and_then(|r| r.body().deserialize::<bool>().ok())
    .unwrap_or(false)
}

fn atspi_get_numeric_value(
    conn: &DbusConnection,
    dest: &str,
    path: &str,
    ifaces: Option<&[String]>,
) -> Option<String> {
    if !has_atspi_interface(ifaces, "org.a11y.atspi.Value", "Value") {
        return None;
    }
    let reply = conn
        .call_method(
            Some(dest),
            path,
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &("org.a11y.atspi.Value", "CurrentValue"),
        )
        .ok()?;
    let val: OwnedValue = reply.body().deserialize().ok()?;
    f64::try_from(val).ok().map(|n| n.to_string())
}

fn atspi_bus_name_pid(conn: &DbusConnection, bus_name: &str) -> Option<u32> {
    let reply = conn
        .call_method(
            Some("org.freedesktop.DBus"),
            "/org/freedesktop/DBus",
            Some("org.freedesktop.DBus"),
            "GetConnectionUnixProcessID",
            &(bus_name,),
        )
        .ok()?;
    reply.body().deserialize::<u32>().ok()
}

struct RawAtspiNode {
    node: DesktopCuaA11yNode,
    atspi_ref: AtspiNodeRef,
    children: Vec<RawAtspiNode>,
}

fn materialize_atspi_node(
    mut raw: RawAtspiNode,
    ord_counter: &mut usize,
    atspi_refs: &mut HashMap<String, AtspiNodeRef>,
) -> DesktopCuaA11yNode {
    let ordinal_key = format!("__ord_{}", *ord_counter);
    *ord_counter += 1;
    atspi_refs.insert(ordinal_key, raw.atspi_ref);
    if !raw.children.is_empty() {
        let mut children = Vec::with_capacity(raw.children.len());
        for child in raw.children {
            children.push(materialize_atspi_node(child, ord_counter, atspi_refs));
        }
        raw.node.children = Some(children);
    }
    raw.node
}

fn find_matching_atspi_window(
    conn: &DbusConnection,
    window: &DesktopCuaWindowInfo,
    win_phys: (i32, i32, u32, u32),
) -> Option<(String, String)> {
    let apps = atspi_get_children(
        conn,
        "org.a11y.atspi.Registry",
        "/org/a11y/atspi/accessible/root",
    );

    let mut pid_matches: Vec<(String, String)> = Vec::new();
    let mut name_matches: Vec<(String, String)> = Vec::new();

    let wanted_app_lower = window.app.app_id.to_lowercase();
    let wanted_exe_base = window
        .app
        .executable_path
        .as_deref()
        .and_then(canonical_executable_basename);

    for (bus_name, obj_path) in apps {
        if window.pid > 0 && atspi_bus_name_pid(conn, &bus_name) == Some(window.pid) {
            pid_matches.push((bus_name, obj_path));
            continue;
        }
        if let Some(app_name) = dbus_get_string_prop(
            conn,
            &bus_name,
            &obj_path,
            "org.a11y.atspi.Accessible",
            "Name",
            "name",
        ) {
            let lower = app_name.trim().to_lowercase();
            if !lower.is_empty()
                && (lower == wanted_app_lower
                    || wanted_exe_base.as_deref() == Some(lower.as_str())
                    || wanted_app_lower.contains(&lower))
            {
                name_matches.push((bus_name, obj_path));
            }
        }
    }

    let candidate_apps = if !pid_matches.is_empty() {
        pid_matches
    } else {
        name_matches
    };

    let (wx, wy, ww, wh) = win_phys;
    let win_rect = DesktopCuaRect::new(f64::from(wx), f64::from(wy), f64::from(ww), f64::from(wh));

    let mut best: Option<(i32, (String, String))> = None;

    for (app_bus, app_path) in candidate_apps {
        let frames = atspi_get_children(conn, &app_bus, &app_path);
        if frames.len() == 1 && best.is_none() {
            best = Some((1, frames[0].clone()));
        }
        for (fb, fp) in frames {
            let mut score = 0i32;
            if let Some(fname) = dbus_get_string_prop(
                conn,
                &fb,
                &fp,
                "org.a11y.atspi.Accessible",
                "Name",
                "name",
            ) {
                if !window.title.is_empty() && fname == window.title {
                    score += 100;
                } else if !window.title.is_empty()
                    && (fname.contains(&window.title) || window.title.contains(&fname))
                {
                    score += 50;
                }
            }
            if let Some((fx, fy, fw, fh)) = atspi_get_screen_extents(conn, &fb, &fp) {
                if fw > 0 && fh > 0 {
                    let frect = DesktopCuaRect::new(
                        f64::from(fx),
                        f64::from(fy),
                        f64::from(fw),
                        f64::from(fh),
                    );
                    if win_rect.intersect(&frect).is_some() {
                        score += 30;
                    }
                }
            }
            if score > best.as_ref().map(|(s, _)| *s).unwrap_or(-1) {
                best = Some((score, (fb, fp)));
            }
        }
    }

    best.map(|(_, pair)| pair)
}

#[allow(clippy::too_many_arguments)]
fn walk_atspi_subtree(
    conn: &DbusConnection,
    bus_name: &str,
    obj_path: &str,
    win_phys: (i32, i32, u32, u32),
    dpi_scale: f64,
    logical_depth: u32,
    raw_depth: u32,
    max_depth: u32,
    interactive_only: bool,
    budget: &mut usize,
    deadline: Instant,
) -> Option<RawAtspiNode> {
    if *budget == 0 || raw_depth > MAX_ATSPI_RAW_DEPTH || Instant::now() >= deadline {
        return None;
    }
    *budget -= 1;

    let states = atspi_get_states(conn, bus_name, obj_path);
    // Filter out offscreen / closed popovers & hidden tabs: GTK sets VISIBLE even on hidden
    // popovers, whereas SHOWING is true only for widgets currently presented on screen.
    if raw_depth > 0 && !states.is_empty() && !has_atspi_state(&states, ATSPI_STATE_SHOWING) {
        return None;
    }

    let (role_id, role_name) = atspi_get_role(conn, bus_name, obj_path);
    let (canonical_role, mut interactive, is_password) = map_atspi_role(role_id, &role_name);
    let ifaces = atspi_get_interfaces(conn, bus_name, obj_path);
    let ifaces_ref = ifaces.as_deref();

    let enabled = states.is_empty()
        || has_atspi_state(&states, ATSPI_STATE_ENABLED)
        || has_atspi_state(&states, ATSPI_STATE_SENSITIVE);
    let focused = if states.is_empty() {
        None
    } else {
        Some(has_atspi_state(&states, ATSPI_STATE_FOCUSED))
    };
    let editable = has_atspi_state(&states, ATSPI_STATE_EDITABLE)
        || has_atspi_interface(ifaces_ref, "org.a11y.atspi.EditableText", "EditableText");
    if editable {
        interactive = true;
    }

    let name = dbus_get_string_prop(
        conn,
        bus_name,
        obj_path,
        "org.a11y.atspi.Accessible",
        "Name",
        "name",
    )
    .filter(|s| !s.is_empty());
    let description = dbus_get_string_prop(
        conn,
        bus_name,
        obj_path,
        "org.a11y.atspi.Accessible",
        "Description",
        "description",
    )
    .filter(|s| !s.is_empty());

    let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };
    let bounds = if has_atspi_interface(ifaces_ref, "org.a11y.atspi.Component", "Component") {
        atspi_get_screen_extents(conn, bus_name, obj_path).and_then(|(x, y, w, h)| {
            if w <= 0 || h <= 0 {
                None
            } else {
                Some(DesktopCuaRect::new(
                    f64::from(x - win_phys.0) / scale,
                    f64::from(y - win_phys.1) / scale,
                    f64::from(w) / scale,
                    f64::from(h) / scale,
                ))
            }
        })
    } else {
        None
    };

    // SECURITY REDLINE: NEVER read text/value of a password-text node from AT-SPI2!
    let value = if is_password {
        Some(PASSWORD_REDACTED.to_string())
    } else if editable || matches!(canonical_role, "text_field" | "spinner" | "slider") {
        atspi_get_text_value(conn, bus_name, obj_path, ifaces_ref)
            .or_else(|| atspi_get_numeric_value(conn, bus_name, obj_path, ifaces_ref))
    } else {
        None
    };

    let actions = if !is_password
        && (interactive
            || (ifaces_ref.is_some()
                && has_atspi_interface(ifaces_ref, "org.a11y.atspi.Action", "Action")))
    {
        let list = atspi_get_actions(conn, bus_name, obj_path, ifaces_ref);
        if list.is_empty() {
            None
        } else {
            Some(list)
        }
    } else {
        None
    };
    if actions.is_some() {
        interactive = true;
    }

    // GTK3/Qt wrap interactive controls (like gedit's main `text` editor at raw depth 15)
    // inside many anonymous `panel`/`filler`/`scroll pane`/`page tab` containers.
    // Do not charge `max_depth` for transparent layout wrappers, and flatten them when
    // `interactive_only == true` so deeply nested controls remain reachable at default `maxDepth=6`.
    let is_transparent_wrapper = raw_depth > 0
        && !interactive
        && !is_password
        && name.is_none()
        && matches!(canonical_role, "group" | "tab" | "tab_item");

    let next_logical_depth = if is_transparent_wrapper {
        logical_depth
    } else {
        logical_depth + 1
    };

    let mut children_vec = Vec::new();
    if logical_depth < max_depth && raw_depth < MAX_ATSPI_RAW_DEPTH && *budget > 0 && Instant::now() < deadline {
        for (cb, cp) in atspi_get_children(conn, bus_name, obj_path) {
            if *budget == 0 || Instant::now() >= deadline {
                break;
            }
            if let Some(child_raw) = walk_atspi_subtree(
                conn,
                &cb,
                &cp,
                win_phys,
                dpi_scale,
                next_logical_depth,
                raw_depth + 1,
                max_depth,
                interactive_only,
                budget,
                deadline,
            ) {
                let child_is_transparent = interactive_only
                    && child_raw.node.interactive != Some(true)
                    && child_raw.node.is_password != Some(true)
                    && child_raw.node.name.is_none()
                    && matches!(child_raw.node.role.as_str(), "group" | "tab" | "tab_item");

                if child_is_transparent {
                    // Hoist kept interactive descendants directly so the snapshot stays compact.
                    children_vec.extend(child_raw.children);
                } else {
                    let keep = !interactive_only
                        || child_raw.node.interactive == Some(true)
                        || child_raw.node.is_password == Some(true)
                        || !child_raw.children.is_empty();
                    if keep {
                        children_vec.push(child_raw);
                    }
                }
            }
        }
    }

    Some(RawAtspiNode {
        node: DesktopCuaA11yNode {
            ref_id: String::new(),
            role: canonical_role.to_string(),
            name,
            value,
            description,
            bounds,
            enabled: Some(enabled),
            focused,
            is_password: if is_password { Some(true) } else { None },
            interactive: Some(interactive),
            actions,
            children: None,
        },
        atspi_ref: AtspiNodeRef {
            bus_name: bus_name.to_string(),
            object_path: obj_path.to_string(),
        },
        children: children_vec,
    })
}

fn collect_atspi_password_rects_recursive(
    conn: &DbusConnection,
    bus_name: &str,
    obj_path: &str,
    win_phys: (i32, i32, u32, u32),
    dpi_scale: f64,
    depth: u32,
    budget: &mut usize,
    deadline: Instant,
    out: &mut Vec<DesktopCuaRect>,
) {
    if *budget == 0 || depth > MAX_ATSPI_RAW_DEPTH || Instant::now() >= deadline {
        return;
    }
    *budget -= 1;

    let states = atspi_get_states(conn, bus_name, obj_path);
    if depth > 0 && !states.is_empty() && !has_atspi_state(&states, ATSPI_STATE_SHOWING) {
        return;
    }

    let (role_id, role_name) = atspi_get_role(conn, bus_name, obj_path);
    let (_, _, is_password) = map_atspi_role(role_id, &role_name);
    if is_password {
        if let Some((x, y, w, h)) = atspi_get_screen_extents(conn, bus_name, obj_path) {
            if w > 0 && h > 0 {
                let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };
                out.push(DesktopCuaRect::new(
                    f64::from(x - win_phys.0) / scale,
                    f64::from(y - win_phys.1) / scale,
                    f64::from(w) / scale,
                    f64::from(h) / scale,
                ));
            }
        }
        return;
    }

    for (cb, cp) in atspi_get_children(conn, bus_name, obj_path) {
        if *budget == 0 || Instant::now() >= deadline {
            break;
        }
        collect_atspi_password_rects_recursive(
            conn,
            &cb,
            &cp,
            win_phys,
            dpi_scale,
            depth + 1,
            budget,
            deadline,
            out,
        );
    }
}

fn find_focused_password_in_window(
    conn: &DbusConnection,
    bus_name: &str,
    obj_path: &str,
    depth: u32,
    budget: &mut usize,
    deadline: Instant,
) -> bool {
    if *budget == 0 || depth > MAX_ATSPI_RAW_DEPTH || Instant::now() >= deadline {
        return false;
    }
    *budget -= 1;

    let states = atspi_get_states(conn, bus_name, obj_path);
    if depth > 0 && !states.is_empty() && !has_atspi_state(&states, ATSPI_STATE_SHOWING) {
        return false;
    }
    if has_atspi_state(&states, ATSPI_STATE_FOCUSED) {
        let (role_id, role_name) = atspi_get_role(conn, bus_name, obj_path);
        let (_, _, is_password) = map_atspi_role(role_id, &role_name);
        if is_password {
            return true;
        }
    }

    for (cb, cp) in atspi_get_children(conn, bus_name, obj_path) {
        if *budget == 0 || Instant::now() >= deadline {
            break;
        }
        if find_focused_password_in_window(conn, &cb, &cp, depth + 1, budget, deadline) {
            return true;
        }
    }
    false
}

// ============================================================================
// Launch App (.desktop + PATH, zero shell)
// ============================================================================

fn is_executable_file(path: &str) -> bool {
    let p = Path::new(path);
    fs::metadata(p)
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111 != 0))
        .unwrap_or(false)
}

fn search_path_executable(name: &str) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if let Some(s) = candidate.to_str() {
            if is_executable_file(s) {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn lookup_desktop_file_exec(app_id: &str) -> Option<ResolvedLaunchCommand> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(home).join(".local/share/applications"));
    }
    dirs.push(PathBuf::from("/usr/local/share/applications"));
    dirs.push(PathBuf::from("/usr/share/applications"));
    dirs.push(PathBuf::from("/var/lib/snapd/desktop/applications"));
    dirs.push(PathBuf::from("/var/lib/flatpak/exports/share/applications"));

    let wanted_with_ext = if app_id.ends_with(".desktop") {
        app_id.to_string()
    } else {
        format!("{app_id}.desktop")
    };
    let wanted_lower = wanted_with_ext.to_lowercase();

    for dir in dirs {
        let exact = dir.join(&wanted_with_ext);
        if exact.is_file() {
            if let Ok(content) = fs::read_to_string(&exact) {
                if let Some(exec) = extract_desktop_entry_exec(&content) {
                    if let Some(cmd) = parse_desktop_exec(&exec) {
                        return Some(cmd);
                    }
                }
            }
        }
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(s) = name.to_str() else {
                    continue;
                };
                if s.to_lowercase() == wanted_lower && entry.path().is_file() {
                    if let Ok(content) = fs::read_to_string(entry.path()) {
                        if let Some(exec) = extract_desktop_entry_exec(&content) {
                            if let Some(cmd) = parse_desktop_exec(&exec) {
                                return Some(cmd);
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

// ============================================================================
// Live LinuxDesktopCuaDriver
// ============================================================================

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub struct LinuxDesktopCuaDriver {
    env: DiscoveredLinuxEnv,
    x11: Option<X11State>,
    session_dbus: Option<DbusConnection>,
    atspi_dbus: Option<DbusConnection>,
    /// Optional background clipboard handle keeping restored user clipboard alive.
    restored_clipboard: Option<ClipboardOwnerHandle>,
    preemption: HumanInputPreemptionGuard,
}

impl Default for LinuxDesktopCuaDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl LinuxDesktopCuaDriver {
    pub fn new() -> Self {
        let env = discover_live_linux_env();
        apply_discovered_env_if_missing(&env);
        Self {
            env,
            x11: None,
            session_dbus: None,
            atspi_dbus: None,
            restored_clipboard: None,
            preemption: HumanInputPreemptionGuard::new(),
        }
    }

    fn poll_preemption(&mut self) {
        if !self.preemption.is_armed() {
            return;
        }
        if let Ok(x11) = self.ensure_x11() {
            let cursor = x11.query_root_pointer();
            let esc = x11.is_escape_key_down();
            self.preemption.observe_poll(cursor, None, esc, now_epoch_ms());
        }
    }

    fn refresh_env(&mut self) {
        self.env = discover_live_linux_env();
        apply_discovered_env_if_missing(&self.env);
    }

    fn ensure_session_dbus(&mut self) -> Option<&DbusConnection> {
        if let Some(ref conn) = self.session_dbus {
            if !is_dbus_connection_alive(conn) {
                self.session_dbus = None;
            }
        }
        if self.session_dbus.is_none() {
            self.refresh_env();
            self.session_dbus = connect_session_dbus(self.env.dbus_session_bus_address.as_deref());
        }
        self.session_dbus.as_ref()
    }

    fn invalidate_x11(&mut self) {
        self.x11 = None;
    }

    fn invalidate_atspi(&mut self) {
        self.atspi_dbus = None;
        self.env.at_spi_bus = None;
    }

    fn check_x11_err<T>(&mut self, res: Result<T, HelperError>) -> Result<T, HelperError> {
        if let Err(ref err) = res {
            let dead = is_x11_transport_error(err)
                || self.x11.as_ref().map(|x| !x.is_alive()).unwrap_or(false);
            if dead {
                self.invalidate_x11();
            }
        }
        res
    }

    fn ensure_x11(&mut self) -> Result<&X11State, HelperError> {
        if let Some(ref x11) = self.x11 {
            if !x11.is_alive() {
                self.x11 = None;
            }
        }
        if self.x11.is_none() {
            self.refresh_env();
            let state = X11State::connect(self.env.display.as_deref())?;
            self.x11 = Some(state);
        }
        Ok(self.x11.as_ref().expect("x11 initialized"))
    }

    fn ensure_atspi(&mut self) -> Option<&DbusConnection> {
        if let Some(ref conn) = self.atspi_dbus {
            if !is_dbus_connection_alive(conn) {
                self.invalidate_atspi();
            }
        }
        if self.atspi_dbus.is_none() {
            if self.env.at_spi_bus.is_none() {
                self.refresh_env();
            }
            self.atspi_dbus = connect_atspi_bus(&self.env);
        }
        self.atspi_dbus.as_ref()
    }

    fn parse_and_verify_window(&mut self, window_id: &str) -> Result<(u32, u32), HelperError> {
        let (xid, pid) = parse_x11_window_id(window_id).ok_or_else(|| {
            HelperError::cua(
                DesktopCuaErrorCode::WindowNotFound,
                format!("Unrecognized Linux X11 windowId format: {window_id}"),
            )
            .with_window_id(window_id)
        })?;

        let x11 = self.ensure_x11()?;
        if x11.window_physical_rect(xid).is_none() {
            return Err(HelperError::cua(
                DesktopCuaErrorCode::WindowNotFound,
                format!("Window {window_id} no longer exists."),
            )
            .with_window_id(window_id));
        }

        if pid > 0 {
            if let Some(live_pid) = x11.window_pid(xid) {
                if live_pid != pid {
                    return Err(HelperError::cua(
                        DesktopCuaErrorCode::WindowNotFound,
                        format!("Window {window_id} XID was recycled by a different process."),
                    )
                    .with_window_id(window_id));
                }
            }
        }

        Ok((xid, pid))
    }

    /// Collects window-local logical rects of any denylisted/password-manager windows stacked
    /// ABOVE `target_xid` in `_NET_CLIENT_LIST_STACKING` (or overlapping full screen when `target_xid` is None).
    fn collect_overlapping_denylisted_rects(
        x11: &X11State,
        target_xid: Option<u32>,
        target_phys: (i32, i32, u32, u32),
        dpi_scale: f64,
    ) -> Vec<DesktopCuaRect> {
        let target_rect = DesktopCuaRect::new(
            f64::from(target_phys.0),
            f64::from(target_phys.1),
            f64::from(target_phys.2),
            f64::from(target_phys.3),
        );
        let active = x11.active_window();
        let stacking = x11.client_windows_stacking();

        let above_slice: &[u32] = match target_xid {
            Some(txid) => match stacking.iter().position(|&w| w == txid) {
                Some(idx) => &stacking[idx + 1..],
                None => &[],
            },
            None => &stacking,
        };

        let mut rects = Vec::new();
        let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };

        for &win in above_slice {
            if let Some(info) = x11.build_window_info(win, active, dpi_scale) {
                if !info.minimized && is_sensitive_redaction_window(&info) {
                    if let Some((ax, ay, aw, ah)) = x11.window_physical_rect(win) {
                        let above_rect = DesktopCuaRect::new(
                            f64::from(ax),
                            f64::from(ay),
                            f64::from(aw),
                            f64::from(ah),
                        );
                        if let Some(overlap) = target_rect.intersect(&above_rect) {
                            rects.push(DesktopCuaRect::new(
                                (overlap.x - target_rect.x) / scale,
                                (overlap.y - target_rect.y) / scale,
                                overlap.width / scale,
                                overlap.height / scale,
                            ));
                        }
                    }
                }
            }
        }

        rects
    }

    fn paste_utf8_via_clipboard(
        &mut self,
        text: &str,
        is_terminal: bool,
    ) -> Result<(), HelperError> {
        let display = self.env.display.clone();
        // Drop any previous restored-clipboard holder so we read real current owner or our saved one.
        let prev_saved = self
            .restored_clipboard
            .take()
            .map(|h| {
                let bytes = h
                    .state
                    .0
                    .lock()
                    .map(|g| g.payload.clone())
                    .unwrap_or_default();
                h.stop();
                bytes
            })
            .or_else(|| self.x11.as_ref().and_then(|x| x.read_clipboard_utf8()));

        let holder = ClipboardOwnerHandle::start(display.clone(), text.as_bytes().to_vec())?;
        // Allow any passive desktop clipboard manager (e.g. GNOME Shell / Mutter) to finish its
        // initial XFixes probe BEFORE we inject the paste shortcut, then snapshot `serve_count`
        // so we wait specifically for the target application's post-Ctrl+V SelectionRequest.
        thread::sleep(Duration::from_millis(30));
        let before_paste = holder.serve_count();

        let paste_keys: Vec<String> = if is_terminal {
            vec![
                "Control".to_string(),
                "Shift".to_string(),
                "v".to_string(),
            ]
        } else {
            vec!["Control".to_string(), "v".to_string()]
        };

        let send_res = self.ensure_x11()?.send_key_combo(&paste_keys);
        self.check_x11_err(send_res)?;

        // Wait for target application to fetch our CLIPBOARD selection after Ctrl+V + settle.
        holder.wait_for_serve_after(before_paste, Duration::from_millis(450));
        thread::sleep(Duration::from_millis(80));

        if let Some(prev_bytes) = prev_saved.filter(|b| !b.is_empty()) {
            // Keep serving the restored clipboard in the existing background owner!
            holder.swap_payload(prev_bytes);
            self.restored_clipboard = Some(holder);
        } else {
            holder.stop();
        }

        Ok(())
    }

    fn launch_linux_app(&mut self, app_id: &str) -> Result<DesktopCuaActionResult, HelperError> {
        let resolved = resolve_linux_launch_target(
            app_id,
            search_path_executable,
            lookup_desktop_file_exec,
            is_executable_file,
        )?;

        let mut cmd = Command::new(&resolved.program);
        cmd.args(&resolved.args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        if let Some(ref disp) = self.env.display {
            cmd.env("DISPLAY", disp);
        }
        if let Some(ref xauth) = self.env.xauthority {
            cmd.env("XAUTHORITY", xauth);
        }
        if let Some(ref dbus) = self.env.dbus_session_bus_address {
            cmd.env("DBUS_SESSION_BUS_ADDRESS", dbus);
        }
        if let Some(ref rt) = self.env.xdg_runtime_dir {
            cmd.env("XDG_RUNTIME_DIR", rt);
        }

        let child = cmd.spawn().map_err(|e| {
            HelperError::rpc(-32603, format!("Failed to spawn '{}': {e}", resolved.program))
        })?;
        let spawned_pid = child.id();
        reap_child_in_background(child);

        // Briefly poll up to 1.5s for a new window owned by spawned_pid or matching app.
        let mut discovered_window_id: Option<String> = None;
        let deadline = Instant::now() + Duration::from_millis(1_500);
        while Instant::now() < deadline {
            if let Ok(x11) = self.ensure_x11() {
                let dpi = x11.dpi_scale();
                let active = x11.active_window();
                for win in x11.client_windows_stacking().into_iter().rev() {
                    if let Some(info) = x11.build_window_info(win, active, dpi) {
                        if info.pid == spawned_pid {
                            discovered_window_id = Some(info.window_id);
                            break;
                        }
                    }
                }
                if discovered_window_id.is_some() {
                    break;
                }
            }
            thread::sleep(Duration::from_millis(100));
        }

        Ok(DesktopCuaActionResult {
            ok: true,
            action: DesktopCuaActionName::LaunchApp,
            window_id: discovered_window_id,
            tier_used: Some(DesktopCuaActionTier::WindowApi),
            focus_changed: Some(true),
            detail: Some(format!("Launched '{}' (pid={spawned_pid})", resolved.program)),
        })
    }
}

impl DesktopCuaDriver for LinuxDesktopCuaDriver {
    type NodeHandle = AtspiNodeRef;
    fn capabilities(
        &mut self,
        params: &DesktopCuaCapabilitiesParams,
    ) -> Result<DesktopCuaCapabilities, HelperError> {
        if params.refresh == Some(true) {
            self.x11 = None;
            self.session_dbus = None;
            self.atspi_dbus = None;
            self.refresh_env();
        }
        Ok(probe_capabilities())
    }

    fn check_session_ready(&mut self, window_id: Option<&str>) -> Result<(), HelperError> {
        let locked = is_screen_locked(self.ensure_session_dbus());
        if locked {
            let mut err = HelperError::cua(
                DesktopCuaErrorCode::DesktopSessionLocked,
                "Desktop session is locked; GUI observation and input are unavailable.",
            );
            if let Some(wid) = window_id {
                err = err.with_window_id(wid);
            }
            return Err(err);
        }
        let _ = self.ensure_x11()?;
        Ok(())
    }

    fn is_elevation_blocked(&mut self, window: &DesktopCuaWindowInfo) -> bool {
        let self_is_root = current_euid() == Some(0);
        let target_is_root = window.elevated || window.app.elevated == Some(true);
        target_is_root && !self_is_root
    }

    fn list_apps(
        &mut self,
        _params: &DesktopCuaAppsParams,
    ) -> Result<DesktopCuaAppsResult, HelperError> {
        self.check_session_ready(None)?;
        let x11 = self.ensure_x11()?;
        let dpi = x11.dpi_scale();
        let active = x11.active_window();
        let clients = x11.client_windows_stacking();

        let mut grouped: BTreeMap<String, DesktopCuaAppInfo> = BTreeMap::new();

        for win in clients {
            let Some(info) = x11.build_window_info(win, active, dpi) else {
                continue;
            };
            let key = format!("{}::{}", normalize_app_id(&info.app.app_id), info.pid);
            let display_name = info
                .app
                .bundle_id
                .clone()
                .or_else(|| {
                    info.app
                        .executable_path
                        .as_deref()
                        .and_then(canonical_executable_basename)
                })
                .unwrap_or_else(|| info.app.app_id.clone());

            grouped
                .entry(key)
                .and_modify(|entry| {
                    entry.window_count += 1;
                    if info.focused {
                        entry.active = true;
                    }
                })
                .or_insert(DesktopCuaAppInfo {
                    app: info.app,
                    name: display_name,
                    active: info.focused,
                    window_count: 1,
                });
        }

        Ok(DesktopCuaAppsResult {
            apps: grouped.into_values().collect(),
        })
    }

    fn list_windows(
        &mut self,
        _params: &DesktopCuaWindowsParams,
    ) -> Result<DesktopCuaWindowsResult, HelperError> {
        self.check_session_ready(None)?;
        let x11 = self.ensure_x11()?;
        let dpi = x11.dpi_scale();
        let active = x11.active_window();
        let mut windows = Vec::new();

        // Return top-most windows first (reverse of bottom-to-top stacking order).
        for win in x11.client_windows_stacking().into_iter().rev() {
            if let Some(info) = x11.build_window_info(win, active, dpi) {
                windows.push(info);
            }
        }

        Ok(DesktopCuaWindowsResult { windows })
    }

    fn get_window(&mut self, window_id: &str) -> Result<DesktopCuaWindowInfo, HelperError> {
        let (xid, _) = self.parse_and_verify_window(window_id)?;
        let x11 = self.ensure_x11()?;
        let dpi = x11.dpi_scale();
        let active = x11.active_window();
        x11.build_window_info(xid, active, dpi).ok_or_else(|| {
            HelperError::cua(
                DesktopCuaErrorCode::WindowNotFound,
                format!("Window {window_id} is no longer available."),
            )
            .with_window_id(window_id)
        })
    }

    fn capture_snapshot(
        &mut self,
        window: &DesktopCuaWindowInfo,
        params: &DesktopCuaSnapshotParams,
    ) -> Result<SnapshotCapture, HelperError> {
        let (xid, _) = self.parse_and_verify_window(&window.window_id)?;
        let win_phys = {
            let x11 = self.ensure_x11()?;
            x11.window_physical_rect(xid).ok_or_else(|| {
                HelperError::cua(
                    DesktopCuaErrorCode::WindowNotFound,
                    "Unable to query window geometry.",
                )
                .with_window_id(&window.window_id)
            })?
        };

        let fallback_root = || DesktopCuaA11yNode {
            ref_id: String::new(),
            role: "window".to_string(),
            name: if window.title.is_empty() {
                None
            } else {
                Some(window.title.clone())
            },
            value: None,
            description: None,
            bounds: Some(DesktopCuaRect::new(
                0.0,
                0.0,
                window.bounds.width,
                window.bounds.height,
            )),
            enabled: Some(!window.minimized),
            focused: Some(window.focused),
            is_password: None,
            interactive: Some(false),
            actions: None,
            children: None,
        };

        // Try AT-SPI2 traversal; gracefully degrade to window root node if AT-SPI2 unavailable
        // or if the application does not expose an accessibility tree!
        if let Some(atspi_conn) = self.ensure_atspi().cloned() {
            if let Some((frame_bus, frame_path)) =
                find_matching_atspi_window(&atspi_conn, window, win_phys)
            {
                let mut budget = MAX_NODES_PER_WINDOW;
                let deadline = Instant::now() + ATSPI_SNAPSHOT_BUDGET;
                if let Some(raw_root) = walk_atspi_subtree(
                    &atspi_conn,
                    &frame_bus,
                    &frame_path,
                    win_phys,
                    window.dpi_scale,
                    0,
                    0,
                    params.max_depth.clamp(1, 16),
                    params.interactive_only,
                    &mut budget,
                    deadline,
                ) {
                    let mut atspi_refs = HashMap::new();
                    let mut ord_counter = 0usize;
                    let mut root_node =
                        materialize_atspi_node(raw_root, &mut ord_counter, &mut atspi_refs);
                    if root_node.bounds.is_none() {
                        root_node.bounds = Some(DesktopCuaRect::new(
                            0.0,
                            0.0,
                            window.bounds.width,
                            window.bounds.height,
                        ));
                    }
                    if root_node.name.is_none() && !window.title.is_empty() {
                        root_node.name = Some(window.title.clone());
                    }
                    return Ok(SnapshotCapture {
                        snapshot_id: None,
                        tree: vec![root_node],
                        native_handles: atspi_refs,
                        precomputed_diff: None,
                    });
                }
            } else if !is_dbus_connection_alive(&atspi_conn) {
                self.invalidate_atspi();
            }
        }

        Ok(SnapshotCapture {
            snapshot_id: None,
            tree: vec![fallback_root()],
            native_handles: HashMap::new(),
            precomputed_diff: None,
        })
    }

    fn probe_element(
        &mut self,
        window: &DesktopCuaWindowInfo,
        cached: &CachedNode,
    ) -> Result<Option<LiveElementProbe>, HelperError> {
        let Some(ref atspi_ref) = cached.native_handle else {
            return Ok(None);
        };
        let Some(conn) = self.ensure_atspi().cloned() else {
            return Ok(None);
        };
        let (xid, _) = self.parse_and_verify_window(&window.window_id)?;
        let win_phys = self
            .ensure_x11()?
            .window_physical_rect(xid)
            .unwrap_or((0, 0, 1, 1));

        let (role_id, role_name) = atspi_get_role(&conn, &atspi_ref.bus_name, &atspi_ref.object_path);
        if role_id == 0 && role_name.is_empty() {
            if !is_dbus_connection_alive(&conn) {
                self.invalidate_atspi();
            }
            return Err(HelperError::cua(
                DesktopCuaErrorCode::StaleElementRef,
                format!("Element reference {} is no longer reachable via AT-SPI2.", cached.ref_id),
            )
            .with_window_id(&window.window_id)
            .with_target(&cached.ref_id));
        }

        let (canonical_role, _, is_password) = map_atspi_role(role_id, &role_name);
        let scale = if window.dpi_scale > 0.0 {
            window.dpi_scale
        } else {
            1.0
        };
        let bounds =
            atspi_get_screen_extents(&conn, &atspi_ref.bus_name, &atspi_ref.object_path).and_then(
                |(x, y, w, h)| {
                    if w <= 0 || h <= 0 {
                        None
                    } else {
                        Some(DesktopCuaRect::new(
                            f64::from(x - win_phys.0) / scale,
                            f64::from(y - win_phys.1) / scale,
                            f64::from(w) / scale,
                            f64::from(h) / scale,
                        ))
                    }
                },
            );

        Ok(Some(LiveElementProbe {
            role: canonical_role.to_string(),
            bounds,
            is_password,
        }))
    }

    fn capture_screenshot(
        &mut self,
        window: Option<&DesktopCuaWindowInfo>,
        params: &DesktopCuaScreenshotParams,
        cached_password_rects: &[DesktopCuaRect],
        cached_annotations: &[(String, DesktopCuaRect)],
    ) -> Result<ScreenshotCapture, HelperError> {
        let _ = self.ensure_x11()?;

        if params.full_screen {
            let (root_w, root_h, dpi_scale, image, redaction_rects) = {
                let res = (|| -> Result<_, HelperError> {
                    let x11 = self.ensure_x11()?;
                    let (rw, rh) = x11.root_size();
                    if rw == 0 || rh == 0 {
                        return Err(HelperError::cua(
                            DesktopCuaErrorCode::NoActiveDisplay,
                            "X11 root screen has empty dimensions.",
                        ));
                    }
                    let dpi = x11.dpi_scale();
                    let img = x11.capture_drawable_rgba(
                        x11.root,
                        0,
                        0,
                        rw.min(u32::from(u16::MAX)) as u16,
                        rh.min(u32::from(u16::MAX)) as u16,
                    )?;
                    let redactions =
                        Self::collect_overlapping_denylisted_rects(x11, None, (0, 0, rw, rh), dpi);
                    Ok((rw, rh, dpi, img, redactions))
                })();
                self.check_x11_err(res)?
            };

            let logical = DesktopCuaRect::new(
                0.0,
                0.0,
                f64::from(root_w) / dpi_scale,
                f64::from(root_h) / dpi_scale,
            );
            return Ok(ScreenshotCapture::Raw(RawScreenshotCapture {
                screenshot_id: None,
                window_id: Some("win_x11_root_0".to_string()),
                app: None,
                image,
                window_bounds_logical: logical,
                dpi_scale,
                redaction_rects,
                annotations: Vec::new(),
                border_shown: Some(false),
                capture_backend: Some("X11.GetImage.Root".to_string()),
            }));
        }

        let win_info = window.ok_or_else(|| {
            HelperError::rpc(JSONRPC_INVALID_PARAMS, "screenshot requires windowId")
        })?;
        let (xid, _) = self.parse_and_verify_window(&win_info.window_id)?;

        let (win_phys, captured_phys, image, backend_name, mut redaction_rects) = {
            let capture_res = (|| -> Result<_, HelperError> {
                let x11 = self.ensure_x11()?;
                let (wx, wy, ww, wh) = x11.window_physical_rect(xid).ok_or_else(|| {
                    HelperError::cua(
                        DesktopCuaErrorCode::WindowNotFound,
                        "Failed to query window geometry for screenshot.",
                    )
                    .with_window_id(&win_info.window_id)
                })?;
                if ww == 0 || wh == 0 {
                    return Err(HelperError::cua(
                        DesktopCuaErrorCode::WindowMinimized,
                        "Target window has zero capture dimensions.",
                    )
                    .with_window_id(&win_info.window_id));
                }
                let (root_w, root_h) = x11.root_size();
                let fully_on_screen = wx >= 0
                    && wy >= 0
                    && i64::from(wx) + i64::from(ww) <= i64::from(root_w)
                    && i64::from(wy) + i64::from(wh) <= i64::from(root_h);

                let (img, cap_phys, backend) = if fully_on_screen {
                    let cap_w = ww.min(u32::from(u16::MAX)) as u16;
                    let cap_h = wh.min(u32::from(u16::MAX)) as u16;
                    match x11.capture_drawable_rgba(xid, 0, 0, cap_w, cap_h) {
                        Ok(direct) => (
                            direct,
                            (wx, wy, u32::from(cap_w), u32::from(cap_h)),
                            "X11.GetImage.Window",
                        ),
                        Err(_) => {
                            let (cx0, cy0, cw, ch) =
                                compute_root_crop_rect((wx, wy, ww, wh), (root_w, root_h))
                                    .ok_or_else(|| {
                                        HelperError::cua(
                                            DesktopCuaErrorCode::WindowMinimized,
                                            "Target window is completely off-screen.",
                                        )
                                        .with_window_id(&win_info.window_id)
                                    })?;
                            let clamped = x11.capture_drawable_rgba(
                                x11.root,
                                cx0 as i16,
                                cy0 as i16,
                                cw as u16,
                                ch as u16,
                            )?;
                            (clamped, (cx0, cy0, cw, ch), "X11.GetImage.RootCrop")
                        }
                    }
                } else {
                    let (cx0, cy0, cw, ch) =
                        compute_root_crop_rect((wx, wy, ww, wh), (root_w, root_h)).ok_or_else(
                            || {
                                HelperError::cua(
                                    DesktopCuaErrorCode::WindowMinimized,
                                    "Target window is completely off-screen.",
                                )
                                .with_window_id(&win_info.window_id)
                            },
                        )?;
                    let cropped = x11.capture_drawable_rgba(
                        x11.root,
                        cx0 as i16,
                        cy0 as i16,
                        cw as u16,
                        ch as u16,
                    )?;
                    (cropped, (cx0, cy0, cw, ch), "X11.GetImage.RootCrop")
                };

                let overlaps = Self::collect_overlapping_denylisted_rects(
                    x11,
                    Some(xid),
                    cap_phys,
                    win_info.dpi_scale,
                );
                Ok(((wx, wy, ww, wh), cap_phys, img, backend, overlaps))
            })();
            self.check_x11_err(capture_res)?
        };

        let scale = if win_info.dpi_scale > 0.0 {
            win_info.dpi_scale
        } else {
            1.0
        };
        let translated_cached_pw =
            translate_rects_for_crop(cached_password_rects, win_phys, captured_phys, scale);
        let translated_annotations =
            translate_annotations_for_crop(cached_annotations, win_phys, captured_phys, scale);

        // Gather live AT-SPI2 password rects (even on cold screenshots without prior snapshot).
        if let Some(atspi_conn) = self.ensure_atspi().cloned() {
            if let Some((fb, fp)) = find_matching_atspi_window(&atspi_conn, win_info, win_phys) {
                let mut pw_rects = Vec::new();
                let mut budget = 600usize;
                let deadline = Instant::now() + Duration::from_millis(800);
                collect_atspi_password_rects_recursive(
                    &atspi_conn,
                    &fb,
                    &fp,
                    captured_phys,
                    scale,
                    0,
                    &mut budget,
                    deadline,
                    &mut pw_rects,
                );
                if pw_rects.is_empty() {
                    redaction_rects.extend(translated_cached_pw);
                } else {
                    redaction_rects.extend(pw_rects);
                }
            } else {
                if !is_dbus_connection_alive(&atspi_conn) {
                    self.invalidate_atspi();
                }
                redaction_rects.extend(translated_cached_pw);
            }
        } else {
            redaction_rects.extend(translated_cached_pw);
        }

        let logical = physical_rect_to_logical(captured_phys, scale);

        Ok(ScreenshotCapture::Raw(RawScreenshotCapture {
            screenshot_id: None,
            window_id: Some(win_info.window_id.clone()),
            app: Some(win_info.app.clone()),
            image,
            window_bounds_logical: logical,
            dpi_scale: scale,
            redaction_rects,
            annotations: translated_annotations,
            border_shown: Some(false),
            capture_backend: Some(backend_name.to_string()),
        }))
    }

    fn execute_action(
        &mut self,
        window: Option<&DesktopCuaWindowInfo>,
        params: &DesktopCuaActionParams,
        target: Option<&CachedNode>,
        resolved_point: Option<ResolvedPoint>,
        resolved_to_point: Option<ResolvedPoint>,
    ) -> Result<DesktopCuaActionResult, HelperError> {
        if self.preemption.is_armed() {
            self.poll_preemption();
            self.preemption
                .assert_not_preempted(window.map(|w| w.window_id.as_str()))?;
        }

        // 1. launch_app (zero shell)
        if params.action == DesktopCuaActionName::LaunchApp {
            let app_id = params.app_id.as_deref().ok_or_else(|| {
                HelperError::rpc(JSONRPC_INVALID_PARAMS, "launch_app requires appId")
            })?;
            return self.launch_linux_app(app_id);
        }

        let win_info = window.ok_or_else(|| {
            HelperError::rpc(JSONRPC_INVALID_PARAMS, "Action requires valid windowId")
        })?;
        let (xid, _) = self.parse_and_verify_window(&win_info.window_id)?;
        let focus_policy = params
            .focus_policy
            .unwrap_or(DesktopCuaFocusPolicy::BackgroundOnly);

        // 2. Window API operations (`focus`, `move_resize`).
        if params.action == DesktopCuaActionName::Focus {
            let focus_res = self.ensure_x11()?.focus_window(xid, &win_info.window_id);
            self.check_x11_err(focus_res)?;
            return Ok(DesktopCuaActionResult {
                ok: true,
                action: DesktopCuaActionName::Focus,
                window_id: Some(win_info.window_id.clone()),
                tier_used: Some(DesktopCuaActionTier::WindowApi),
                focus_changed: Some(true),
                detail: Some("Window focused via EWMH _NET_ACTIVE_WINDOW".to_string()),
            });
        }

        if params.action == DesktopCuaActionName::MoveResize {
            let bounds = params.bounds.ok_or_else(|| {
                HelperError::rpc(JSONRPC_INVALID_PARAMS, "move_resize requires bounds")
            })?;
            let scale = if win_info.dpi_scale > 0.0 {
                win_info.dpi_scale
            } else {
                1.0
            };
            let px = (bounds.x * scale).round() as i32;
            let py = (bounds.y * scale).round() as i32;
            let pw = (bounds.width * scale).round().max(1.0) as u32;
            let ph = (bounds.height * scale).round().max(1.0) as u32;
            let mr_res = self.ensure_x11()?.move_resize_window(xid, px, py, pw, ph);
            self.check_x11_err(mr_res)?;
            return Ok(DesktopCuaActionResult {
                ok: true,
                action: DesktopCuaActionName::MoveResize,
                window_id: Some(win_info.window_id.clone()),
                tier_used: Some(DesktopCuaActionTier::WindowApi),
                focus_changed: Some(false),
                detail: Some("Window moved/resized via EWMH _NET_MOVERESIZE_WINDOW".to_string()),
            });
        }

        // 3. Tier 1: Background AT-SPI2 semantic execution (`Action.DoAction`, `EditableText.SetTextContents`).
        if let Some(cached) = target {
            if let Some(ref atspi_ref) = cached.native_handle {
                if let Some(atspi_conn) = self.ensure_atspi().cloned() {
                    let ifaces = atspi_get_interfaces(
                        &atspi_conn,
                        &atspi_ref.bus_name,
                        &atspi_ref.object_path,
                    );
                    if params.action == DesktopCuaActionName::Click {
                        let actions = atspi_get_actions(
                            &atspi_conn,
                            &atspi_ref.bus_name,
                            &atspi_ref.object_path,
                            ifaces.as_deref(),
                        );
                        if !actions.is_empty() {
                            let preferred_idx = actions
                                .iter()
                                .position(|a| {
                                    let l = a.to_ascii_lowercase();
                                    matches!(
                                        l.as_str(),
                                        "click"
                                            | "press"
                                            | "activate"
                                            | "toggle"
                                            | "jump"
                                            | "open"
                                            | "select"
                                            | "expand or contract"
                                    )
                                })
                                .unwrap_or(0) as i32;
                            if atspi_do_action(
                                &atspi_conn,
                                &atspi_ref.bus_name,
                                &atspi_ref.object_path,
                                preferred_idx,
                            ) {
                                return Ok(DesktopCuaActionResult {
                                    ok: true,
                                    action: DesktopCuaActionName::Click,
                                    window_id: Some(win_info.window_id.clone()),
                                    tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                    focus_changed: Some(false),
                                    detail: Some(format!(
                                        "AT-SPI2 Action.DoAction({preferred_idx}) executed on {}",
                                        cached.ref_id
                                    )),
                                });
                            }
                        }
                        if atspi_try_select_via_parent(
                            &atspi_conn,
                            &atspi_ref.bus_name,
                            &atspi_ref.object_path,
                        ) {
                            return Ok(DesktopCuaActionResult {
                                ok: true,
                                action: DesktopCuaActionName::Click,
                                window_id: Some(win_info.window_id.clone()),
                                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                focus_changed: Some(false),
                                detail: Some(format!(
                                    "AT-SPI2 Selection.SelectChild executed on {}",
                                    cached.ref_id
                                )),
                            });
                        }
                    } else if params.action == DesktopCuaActionName::Scroll {
                        let direction = params
                            .direction
                            .unwrap_or(DesktopCuaScrollDirection::Down);
                        let increase = matches!(
                            direction,
                            DesktopCuaScrollDirection::Down | DesktopCuaScrollDirection::Right
                        );
                        let amount = params.amount.unwrap_or(120);
                        if atspi_step_numeric_value(
                            &atspi_conn,
                            &atspi_ref.bus_name,
                            &atspi_ref.object_path,
                            ifaces.as_deref(),
                            increase,
                            amount,
                        ) {
                            return Ok(DesktopCuaActionResult {
                                ok: true,
                                action: DesktopCuaActionName::Scroll,
                                window_id: Some(win_info.window_id.clone()),
                                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                focus_changed: Some(false),
                                detail: Some(format!(
                                    "AT-SPI2 Value.CurrentValue scroll executed on {}",
                                    cached.ref_id
                                )),
                            });
                        }
                        if atspi_scroll_to(
                            &atspi_conn,
                            &atspi_ref.bus_name,
                            &atspi_ref.object_path,
                            ifaces.as_deref(),
                        ) {
                            return Ok(DesktopCuaActionResult {
                                ok: true,
                                action: DesktopCuaActionName::Scroll,
                                window_id: Some(win_info.window_id.clone()),
                                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                focus_changed: Some(false),
                                detail: Some(format!(
                                    "AT-SPI2 Component.ScrollTo executed on {}",
                                    cached.ref_id
                                )),
                            });
                        }
                    } else if params.action == DesktopCuaActionName::SetValue {
                        // Defense-in-depth live password check before writing!
                        let (role_id, role_name) =
                            atspi_get_role(&atspi_conn, &atspi_ref.bus_name, &atspi_ref.object_path);
                        if map_atspi_role(role_id, &role_name).2 {
                            return Err(HelperError::cua(
                                DesktopCuaErrorCode::PasswordFieldBlocked,
                                "Typing into secure/password fields via desktop CUA is blocked.",
                            )
                            .with_window_id(&win_info.window_id)
                            .with_target(&cached.ref_id));
                        }
                        let text = params.text.as_deref().unwrap_or("");
                        if has_atspi_interface(
                            ifaces.as_deref(),
                            "org.a11y.atspi.EditableText",
                            "EditableText",
                        ) && atspi_set_text_contents(
                            &atspi_conn,
                            &atspi_ref.bus_name,
                            &atspi_ref.object_path,
                            text,
                        ) {
                            return Ok(DesktopCuaActionResult {
                                ok: true,
                                action: DesktopCuaActionName::SetValue,
                                window_id: Some(win_info.window_id.clone()),
                                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                focus_changed: Some(false),
                                detail: Some(format!(
                                    "AT-SPI2 EditableText.SetTextContents executed on {}",
                                    cached.ref_id
                                )),
                            });
                        }
                        if has_atspi_interface(
                            ifaces.as_deref(),
                            "org.a11y.atspi.Value",
                            "Value",
                        ) {
                            if let Ok(num) = text.trim().parse::<f64>() {
                                if num.is_finite()
                                    && atspi_set_numeric_value(
                                        &atspi_conn,
                                        &atspi_ref.bus_name,
                                        &atspi_ref.object_path,
                                        num,
                                    )
                                {
                                    return Ok(DesktopCuaActionResult {
                                        ok: true,
                                        action: DesktopCuaActionName::SetValue,
                                        window_id: Some(win_info.window_id.clone()),
                                        tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                        focus_changed: Some(false),
                                        detail: Some(format!(
                                            "AT-SPI2 Value.CurrentValue set executed on {}",
                                            cached.ref_id
                                        )),
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        // 4. Tier 2: Foreground XTest injection (strictly respects focusPolicy).
        let already_focused = self.ensure_x11()?.active_window() == Some(xid);
        let mut focus_changed = false;
        if !already_focused {
            if focus_policy == DesktopCuaFocusPolicy::BackgroundOnly {
                return Err(HelperError::cua(
                    DesktopCuaErrorCode::ForegroundFocusRequired,
                    "Action requires foreground focus on Linux X11; pass focusPolicy='allow_focus' or use an interactive AT-SPI2 semantic target.",
                )
                .with_window_id(&win_info.window_id));
            }
            let focus_res = self.ensure_x11()?.focus_window(xid, &win_info.window_id);
            self.check_x11_err(focus_res)?;
            focus_changed = true;
            thread::sleep(Duration::from_millis(30));
        }

        let win_phys = self
            .ensure_x11()?
            .window_physical_rect(xid)
            .ok_or_else(|| {
                HelperError::cua(
                    DesktopCuaErrorCode::WindowNotFound,
                    "Cannot query window geometry for XTest input.",
                )
                .with_window_id(&win_info.window_id)
            })?;

        let resolve_phys = |pt_opt: Option<ResolvedPoint>| -> (f64, f64) {
            if let Some(pt) = pt_opt {
                return (pt.physical_x, pt.physical_y);
            }
            if let Some(cached) = target {
                if let Some(rect) = cached.bounds {
                    let (cx, cy) = rect.center();
                    let scale = if win_info.dpi_scale > 0.0 {
                        win_info.dpi_scale
                    } else {
                        1.0
                    };
                    return (
                        f64::from(win_phys.0) + cx * scale,
                        f64::from(win_phys.1) + cy * scale,
                    );
                }
            }
            (
                f64::from(win_phys.0) + f64::from(win_phys.2) * 0.5,
                f64::from(win_phys.1) + f64::from(win_phys.3) * 0.5,
            )
        };

        match params.action {
            DesktopCuaActionName::Click
            | DesktopCuaActionName::DoubleClick
            | DesktopCuaActionName::RightClick
            | DesktopCuaActionName::Move => {
                let (px, py) = resolve_phys(resolved_point);
                let res = self.ensure_x11()?.warp_and_click(px, py, params.action);
                self.check_x11_err(res)?;
            }
            DesktopCuaActionName::Drag => {
                let (x1, y1) = resolve_phys(resolved_point);
                let (x2, y2) = if let Some(tp) = resolved_to_point {
                    (tp.physical_x, tp.physical_y)
                } else if let Some(b) = params.bounds {
                    let scale = if win_info.dpi_scale > 0.0 {
                        win_info.dpi_scale
                    } else {
                        1.0
                    };
                    (
                        f64::from(win_phys.0) + b.x * scale,
                        f64::from(win_phys.1) + b.y * scale,
                    )
                } else {
                    return Err(HelperError::rpc(
                        JSONRPC_INVALID_PARAMS,
                        "drag requires toPoint (or bounds destination)",
                    ));
                };
                let res = self.ensure_x11()?.drag_pointer(x1, y1, x2, y2);
                self.check_x11_err(res)?;
            }
            DesktopCuaActionName::Scroll => {
                let (px, py) = resolve_phys(resolved_point);
                let direction = params
                    .direction
                    .unwrap_or(DesktopCuaScrollDirection::Down);
                let amount = params.amount.unwrap_or(3).min(20_000);
                let res = self.ensure_x11()?.scroll_at(px, py, direction, amount);
                self.check_x11_err(res)?;
            }
            DesktopCuaActionName::TypeText | DesktopCuaActionName::SetValue => {
                if target.is_some() || resolved_point.is_some() {
                    let (px, py) = resolve_phys(resolved_point);
                    let click_res = self
                        .ensure_x11()?
                        .warp_and_click(px, py, DesktopCuaActionName::Click);
                    self.check_x11_err(click_res)?;
                    thread::sleep(Duration::from_millis(30));
                }

                // Defense-in-depth: check whether the currently focused AT-SPI2 node is a password field!
                if let Some(atspi_conn) = self.ensure_atspi().cloned() {
                    if let Some((fb, fp)) =
                        find_matching_atspi_window(&atspi_conn, win_info, win_phys)
                    {
                        let mut budget = 300usize;
                        let deadline = Instant::now() + Duration::from_millis(350);
                        if find_focused_password_in_window(
                            &atspi_conn,
                            &fb,
                            &fp,
                            0,
                            &mut budget,
                            deadline,
                        ) {
                            return Err(HelperError::cua(
                                DesktopCuaErrorCode::PasswordFieldBlocked,
                                "Typing into secure/password fields via desktop CUA is blocked.",
                            )
                            .with_window_id(&win_info.window_id));
                        }
                    } else if !is_dbus_connection_alive(&atspi_conn) {
                        self.invalidate_atspi();
                    }
                }

                if params.action == DesktopCuaActionName::SetValue {
                    // Fallback for set_value when EditableText is unavailable: select all before typing/pasting.
                    let sel_res = self
                        .ensure_x11()?
                        .send_key_combo(&["Control".to_string(), "a".to_string()]);
                    self.check_x11_err(sel_res)?;
                    thread::sleep(Duration::from_millis(20));
                }

                let text = params.text.as_deref().unwrap_or("");
                if !text.is_empty() {
                    let is_terminal = matches!(
                        classify_sensitive_category(&win_info.app),
                        DesktopCuaSensitiveCategory::Terminal
                    );
                    // Always prefer pure-Rust X11 UTF-8 CLIPBOARD paste (Ctrl+Shift+V on terminals,
                    // Ctrl+V on GUI apps) so active CJK Input Methods (IBus/Fcitx) never hijack
                    // ASCII keystrokes into Pinyin/Kana candidates and UTF-8/multiline work identically.
                    // Fall back to direct XTest ASCII typing only if CLIPBOARD ownership fails.
                    if let Err(clip_err) = self.paste_utf8_via_clipboard(text, is_terminal) {
                        let direct = self.ensure_x11()?.try_type_ascii_direct(text);
                        match direct {
                            Some(Ok(())) => {}
                            Some(Err(e)) => return self.check_x11_err(Err(e)),
                            None => return Err(clip_err),
                        }
                    }
                }
            }
            DesktopCuaActionName::PressKey => {
                let keys = params.keys.as_deref().ok_or_else(|| {
                    HelperError::rpc(JSONRPC_INVALID_PARAMS, "press_key requires keys array")
                })?;
                if keys.is_empty() {
                    return Err(HelperError::rpc(
                        JSONRPC_INVALID_PARAMS,
                        "press_key keys array must not be empty",
                    ));
                }
                let res = self.ensure_x11()?.send_key_combo(keys);
                self.check_x11_err(res)?;
            }
            DesktopCuaActionName::Focus
            | DesktopCuaActionName::MoveResize
            | DesktopCuaActionName::LaunchApp => unreachable!(),
        }

        if self.preemption.is_armed() {
            if let Ok(x11) = self.ensure_x11() {
                let cursor = x11.query_root_pointer();
                self.preemption.record_synthetic(cursor, None);
            }
        }

        Ok(DesktopCuaActionResult {
            ok: true,
            action: params.action,
            window_id: Some(win_info.window_id.clone()),
            tier_used: Some(DesktopCuaActionTier::ForegroundInput),
            focus_changed: Some(focus_changed),
            detail: None,
        })
    }

    fn input_monitor(
        &mut self,
        params: &DesktopCuaInputMonitorParams,
    ) -> Result<DesktopCuaInputMonitorResult, HelperError> {
        match params.action {
            DesktopCuaInputMonitorAction::Arm => {
                let cursor = self.ensure_x11().ok().and_then(|x| x.query_root_pointer());
                self.preemption.arm(cursor, None, params.deadband_px);
                Ok(self.preemption.status(true))
            }
            DesktopCuaInputMonitorAction::Check => {
                self.poll_preemption();
                Ok(self.preemption.status(true))
            }
            DesktopCuaInputMonitorAction::Disarm => {
                self.preemption.disarm();
                Ok(self.preemption.status(true))
            }
        }
    }

    fn shutdown(&mut self) {
        self.preemption.disarm();
        if let Some(holder) = self.restored_clipboard.take() {
            holder.stop();
        }
        self.x11 = None;
        self.atspi_dbus = None;
        self.session_dbus = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn x11_and_dbus_reconnect_reset_clears_cached_handles_on_transport_errors() {
        assert!(is_x11_transport_error(&HelperError::rpc(
            -32603,
            "X11 GetImage send failed: Broken pipe"
        )));
        assert!(is_x11_transport_error(&HelperError::rpc(
            -32603,
            "XTest button press failed: connection closed"
        )));
        assert!(is_x11_transport_error(&HelperError::cua(
            DesktopCuaErrorCode::NoActiveDisplay,
            "No display"
        )));
        assert!(!is_x11_transport_error(&HelperError::cua(
            DesktopCuaErrorCode::WindowNotFound,
            "Window missing"
        )));

        let mut driver = LinuxDesktopCuaDriver {
            env: DiscoveredLinuxEnv {
                display: Some(":99".to_string()),
                xauthority: None,
                dbus_session_bus_address: None,
                at_spi_bus: Some("unix:path=/tmp/stale-atspi.sock".to_string()),
                xdg_runtime_dir: None,
            },
            x11: None,
            session_dbus: None,
            atspi_dbus: None,
            restored_clipboard: None,
            preemption: HumanInputPreemptionGuard::new(),
        };

        // Transport error resets X11 state without panicking.
        let err: Result<(), HelperError> = Err(HelperError::rpc(
            -32603,
            "X11 flush failed: Broken pipe",
        ));
        assert!(driver.check_x11_err(err).is_err());
        assert!(driver.x11.is_none());

        // Invalidating AT-SPI clears both cached connection and stale bus address so next
        // ensure_atspi() refreshes discovery cleanly.
        driver.invalidate_atspi();
        assert!(driver.atspi_dbus.is_none());
        assert!(driver.env.at_spi_bus.is_none());
    }

    #[test]
    fn reap_child_in_background_leaves_zero_zombies() {
        let child = Command::new("/bin/true")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn /bin/true");
        let pid = child.id();

        reap_child_in_background(child);

        let proc_stat_path = PathBuf::from(format!("/proc/{pid}/stat"));
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut reaped = false;
        while Instant::now() < deadline {
            match fs::read_to_string(&proc_stat_path) {
                Err(_) => {
                    reaped = true;
                    break;
                }
                Ok(content) => {
                    // If the PID were ever recycled immediately, verify it is not a zombie ('Z').
                    if let Some(after_comm) = content.rfind(") ") {
                        let state = content[after_comm + 2..].chars().next().unwrap_or('?');
                        if state != 'Z' {
                            thread::sleep(Duration::from_millis(10));
                        } else {
                            thread::sleep(Duration::from_millis(10));
                        }
                    }
                }
            }
        }
        assert!(
            reaped,
            "spawned child pid {pid} remained unreaped (<defunct> zombie) in /proc/{pid}/stat"
        );
    }
}
