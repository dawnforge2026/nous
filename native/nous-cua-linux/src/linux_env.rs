use crate::protocol::{HelperError, JSONRPC_INVALID_PARAMS};
use image::RgbaImage;
use std::path::{Path, PathBuf};

/// Discovered Linux desktop environment coordinates, friendly to `systemd --user` daemons
/// that may start without `DISPLAY`, `XAUTHORITY`, or `AT_SPI_BUS` in their inherited env.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DiscoveredLinuxEnv {
    pub display: Option<String>,
    pub xauthority: Option<PathBuf>,
    pub dbus_session_bus_address: Option<String>,
    pub at_spi_bus: Option<String>,
    pub xdg_runtime_dir: Option<PathBuf>,
}

/// Discovers an active X11 `DISPLAY` string (`:0`, `:1`, ...) from `env_display` or by
/// scanning `x11_socket_dir` (normally `/tmp/.X11-unix`). Prefers sockets owned by
/// `current_uid` when provided and sorts display numbers ascending.
pub fn discover_display(
    env_display: Option<&str>,
    x11_socket_dir: &Path,
    current_uid: Option<u32>,
) -> Option<String> {
    if let Some(d) = env_display.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(d.to_string());
    }

    let entries = std::fs::read_dir(x11_socket_dir).ok()?;
    let mut owned: Vec<u32> = Vec::new();
    let mut others: Vec<u32> = Vec::new();

    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        let Some(num_str) = name_str.strip_prefix('X') else {
            continue;
        };
        let Ok(num) = num_str.parse::<u32>() else {
            continue;
        };

        let is_owner = is_owned_by_uid(&entry.path(), current_uid);
        if is_owner {
            owned.push(num);
        } else {
            others.push(num);
        }
    }

    owned.sort_unstable();
    others.sort_unstable();

    owned
        .first()
        .or_else(|| others.first())
        .map(|num| format!(":{num}"))
}

#[cfg(unix)]
fn is_owned_by_uid(path: &Path, current_uid: Option<u32>) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Some(uid) = current_uid else {
        return false;
    };
    std::fs::metadata(path)
        .map(|meta| meta.uid() == uid)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_owned_by_uid(_path: &Path, _current_uid: Option<u32>) -> bool {
    false
}

/// Discovers `XAUTHORITY` in deterministic priority order:
/// 1. Explicit `XAUTHORITY` env var (if file exists)
/// 2. `<runtime_dir>/gdm/Xauthority`
/// 3. `<runtime_dir>/.mutter-Xwaylandauth.*`
/// 4. `<runtime_dir>/Xauthority`
/// 5. `<home_dir>/.Xauthority`
pub fn discover_xauthority(
    env_xauthority: Option<&str>,
    runtime_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(raw) = env_xauthority.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(raw);
        if p.is_file() {
            return Some(p);
        }
    }

    if let Some(rt) = runtime_dir {
        let gdm = rt.join("gdm").join("Xauthority");
        if gdm.is_file() {
            return Some(gdm);
        }
        if let Ok(entries) = std::fs::read_dir(rt) {
            let mut mutter: Vec<PathBuf> = entries
                .flatten()
                .filter_map(|e| {
                    let name = e.file_name();
                    let s = name.to_str()?;
                    if s.starts_with(".mutter-Xwaylandauth.") && e.path().is_file() {
                        Some(e.path())
                    } else {
                        None
                    }
                })
                .collect();
            mutter.sort();
            if let Some(first) = mutter.into_iter().next() {
                return Some(first);
            }
        }
        let direct = rt.join("Xauthority");
        if direct.is_file() {
            return Some(direct);
        }
    }

    if let Some(home) = home_dir {
        let dot_xauth = home.join(".Xauthority");
        if dot_xauth.is_file() {
            return Some(dot_xauth);
        }
    }

    None
}

/// Discovers the user D-Bus session address (`DBUS_SESSION_BUS_ADDRESS` or `<runtime_dir>/bus`).
pub fn discover_dbus_session_address(
    env_dbus: Option<&str>,
    runtime_dir: Option<&Path>,
) -> Option<String> {
    if let Some(addr) = env_dbus.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(addr.to_string());
    }
    if let Some(rt) = runtime_dir {
        let bus_path = rt.join("bus");
        if bus_path.exists() {
            return Some(format!("unix:path={}", bus_path.display()));
        }
    }
    None
}

/// Discovers fallback AT-SPI2 bus socket address without querying session D-Bus
/// (callers should check `AT_SPI_BUS`, then query session D-Bus `org.a11y.Bus.GetAddress`,
/// then fall back to this socket probe).
pub fn discover_at_spi_socket_fallback(
    env_atspi: Option<&str>,
    runtime_dir: Option<&Path>,
    display: Option<&str>,
) -> Option<String> {
    if let Some(addr) = env_atspi.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(addr.to_string());
    }
    let rt = runtime_dir?;
    let primary = rt.join("at-spi").join("bus");
    if primary.exists() {
        return Some(format!("unix:path={}", primary.display()));
    }
    if let Some(disp) = display {
        if let Some(num) = disp
            .trim()
            .strip_prefix(':')
            .and_then(|s| s.split('.').next())
            .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
        {
            let numbered = rt.join("at-spi").join(format!("bus_{num}"));
            if numbered.exists() {
                return Some(format!("unix:path={}", numbered.display()));
            }
        }
    }
    let bus0 = rt.join("at-spi").join("bus_0");
    if bus0.exists() {
        return Some(format!("unix:path={}", bus0.display()));
    }
    None
}

/// Parses `Xft.dpi` from the X11 `RESOURCE_MANAGER` property into a scale factor (`dpi / 96.0`).
pub fn parse_xft_dpi_scale(resource_manager: &str) -> Option<f64> {
    for line in resource_manager.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Xft.dpi:") {
            if let Ok(dpi) = rest.trim().parse::<f64>() {
                if dpi.is_finite() && dpi >= 48.0 && dpi <= 480.0 {
                    return Some((dpi / 96.0).clamp(0.5, 4.0));
                }
            }
        }
    }
    None
}

/// Parses X11 `WM_CLASS` property (`instance\0class\0`) into `(instance, class)`.
pub fn parse_wm_class(raw: &[u8]) -> (Option<String>, Option<String>) {
    let mut parts = raw
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).trim().to_string())
        .filter(|s| !s.is_empty());
    let instance = parts.next();
    let class = parts.next();
    (instance, class)
}

/// Formats a stable Linux X11 window ID (`win_x11_<xid>_<pid>`).
pub fn format_x11_window_id(xid: u32, pid: u32) -> String {
    format!("win_x11_{xid}_{pid}")
}

/// Parses `win_x11_<xid>_<pid>` into `(xid, pid)`.
pub fn parse_x11_window_id(window_id: &str) -> Option<(u32, u32)> {
    let rest = window_id.strip_prefix("win_x11_")?;
    let (xid_str, pid_str) = rest.split_once('_')?;
    let xid = xid_str.parse::<u32>().ok()?;
    let pid = pid_str.parse::<u32>().ok()?;
    Some((xid, pid))
}

/// Extracts process start time in clock ticks (field 22) from Linux `/proc/<pid>/stat`,
/// safely handling process names (`comm`) containing spaces and nested parentheses.
pub fn parse_proc_stat_start_ticks(stat_content: &str) -> Option<u64> {
    let rparen = stat_content.rfind(')')?;
    let after = stat_content.get(rparen + 1..)?.trim_start();
    // Fields after `(comm)` start at field 3 (`state`). Field 22 is index `22 - 3 = 19`.
    after.split_whitespace().nth(19)?.parse::<u64>().ok()
}

/// Extracts boot time (`btime` Unix seconds) from `/proc/stat`.
pub fn parse_proc_boot_time_secs(proc_stat: &str) -> Option<u64> {
    for line in proc_stat.lines() {
        if let Some(rest) = line.strip_prefix("btime ") {
            if let Ok(val) = rest.trim().parse::<u64>() {
                return Some(val);
            }
        }
    }
    None
}

/// Extracts the effective UID (`euid`) from `/proc/<pid>/status` (`Uid: real eff saved fs`).
pub fn parse_proc_status_euid(status_content: &str) -> Option<u32> {
    for line in status_content.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            return rest.split_whitespace().nth(1)?.parse::<u32>().ok();
        }
    }
    None
}

/// Converts raw X11 `GetImage(ZPixmap)` bytes into an opaque `RgbaImage` using the visual's
/// RGB bitmasks, `bits_per_pixel` (24 or 32), and server byte order (`msb_first`).
#[allow(clippy::too_many_arguments)]
pub fn x11_zpixmap_to_rgba(
    width: u32,
    height: u32,
    data: &[u8],
    bits_per_pixel: u8,
    red_mask: u32,
    green_mask: u32,
    blue_mask: u32,
    msb_first: bool,
) -> Result<RgbaImage, HelperError> {
    let bpp = usize::from(bits_per_pixel) / 8;
    if bpp != 3 && bpp != 4 {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            format!("Unsupported X11 ZPixmap bits_per_pixel: {bits_per_pixel}"),
        ));
    }

    let pixel_count = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| HelperError::rpc(JSONRPC_INVALID_PARAMS, "Screenshot dimensions overflow"))?;
    let expected_src = pixel_count
        .checked_mul(bpp)
        .ok_or_else(|| HelperError::rpc(JSONRPC_INVALID_PARAMS, "Screenshot byte size overflow"))?;
    if data.len() < expected_src {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "X11 GetImage buffer smaller than width * height * bytes_per_pixel",
        ));
    }

    let (r_shift, r_max) = mask_shift_and_max(red_mask);
    let (g_shift, g_max) = mask_shift_and_max(green_mask);
    let (b_shift, b_max) = mask_shift_and_max(blue_mask);

    let mut rgba = vec![0u8; pixel_count * 4];
    for i in 0..pixel_count {
        let off = i * bpp;
        let pixel: u32 = if bpp == 4 {
            let chunk = [data[off], data[off + 1], data[off + 2], data[off + 3]];
            if msb_first {
                u32::from_be_bytes(chunk)
            } else {
                u32::from_le_bytes(chunk)
            }
        } else if msb_first {
            (u32::from(data[off]) << 16)
                | (u32::from(data[off + 1]) << 8)
                | u32::from(data[off + 2])
        } else {
            u32::from(data[off])
                | (u32::from(data[off + 1]) << 8)
                | (u32::from(data[off + 2]) << 16)
        };

        let r = scale_channel((pixel & red_mask) >> r_shift, r_max);
        let g = scale_channel((pixel & green_mask) >> g_shift, g_max);
        let b = scale_channel((pixel & blue_mask) >> b_shift, b_max);

        let dst = i * 4;
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = b;
        rgba[dst + 3] = 255;
    }

    RgbaImage::from_raw(width, height, rgba)
        .ok_or_else(|| HelperError::rpc(JSONRPC_INVALID_PARAMS, "Failed to construct RGBA image"))
}

fn mask_shift_and_max(mask: u32) -> (u32, u32) {
    if mask == 0 {
        return (0, 255);
    }
    let shift = mask.trailing_zeros();
    let max_val = mask >> shift;
    (shift, max_val.max(1))
}

fn scale_channel(val: u32, max_val: u32) -> u8 {
    if max_val == 255 {
        val as u8
    } else {
        ((val * 255 + max_val / 2) / max_val).min(255) as u8
    }
}

/// Checks whether an AT-SPI2 `GetInterfaces()` list advertises `full_name` (e.g.
/// `"org.a11y.atspi.Action"`) or short name (`"Action"`). Returns `true` when `ifaces`
/// is `None` or empty so toolkits that omit `GetInterfaces` still fall back gracefully.
pub fn has_atspi_interface(ifaces: Option<&[String]>, full_name: &str, short_name: &str) -> bool {
    let Some(list) = ifaces else {
        return true;
    };
    if list.is_empty() {
        return true;
    }
    let suffix = format!(".{short_name}");
    list.iter()
        .any(|item| item == full_name || item == short_name || item.ends_with(&suffix))
}

/// Maps AT-SPI2 numeric role ID (`AtspiRole` from `atspi-constants.h`) and/or role name string
/// to `(canonical_nous_role, interactive, is_password)`.
pub fn map_atspi_role(role_id: u32, role_name: &str) -> (&'static str, bool, bool) {
    let lower = role_name.trim().to_ascii_lowercase();
    // Password redline: ATSPI_ROLE_PASSWORD_TEXT == 40 OR role name contains "password".
    if role_id == 40
        || lower == "password text"
        || lower == "password-text"
        || lower.contains("password")
    {
        return ("secure_text_field", true, true);
    }

    match role_id {
        23 | 16 | 69 => ("window", false, false), // FRAME, DIALOG, WINDOW
        43 | 62 => ("button", true, false),       // PUSH_BUTTON, TOGGLE_BUTTON
        44 => ("radio_button", true, false),      // RADIO_BUTTON
        7 => ("checkbox", true, false),           // CHECK_BOX
        11 => ("combo_box", true, false),         // COMBO_BOX
        79 | 61 | 60 => ("text_field", true, false), // ENTRY, TEXT, TERMINAL
        88 => ("link", true, false),              // LINK
        31 | 98 => ("list", false, false),        // LIST, LIST_BOX
        32 => ("list_item", true, false),         // LIST_ITEM
        33 | 34 | 41 => ("menu", false, false),   // MENU, MENU_BAR, POPUP_MENU
        35 | 8 | 45 => ("menu_item", true, false), // MENU_ITEM, CHECK_MENU_ITEM, RADIO_MENU_ITEM
        38 => ("tab", false, false),              // PAGE_TAB_LIST
        37 => ("tab_item", true, false),          // PAGE_TAB
        65 => ("tree", false, false),             // TREE
        91 => ("tree_item", true, false),         // TREE_ITEM
        51 => ("slider", true, false),            // SLIDER
        52 => ("spinner", true, false),           // SPIN_BUTTON
        48 => ("scroll_bar", true, false),        // SCROLL_BAR
        82 | 92 | 93 | 94 | 95 | 96 => ("document", true, false), // DOCUMENT_*
        63 => ("toolbar", false, false),          // TOOL_BAR
        54 => ("status_bar", false, false),       // STATUS_BAR
        42 => ("progress_bar", false, false),     // PROGRESS_BAR
        29 | 73 | 83 | 116 => ("text", false, false), // LABEL, PARAGRAPH, HEADING, STATIC
        27 | 26 => ("image", false, false),       // IMAGE, ICON
        55 | 66 => ("table", false, false),       // TABLE, TREE_TABLE
        56 => ("data_item", true, false),         // TABLE_CELL
        10 | 47 | 57 | 58 | 71 => ("header", false, false), // COLUMN_HEADER, ROW_HEADER, TABLE_*_HEADER, HEADER
        39 | 99 | 20 | 49 | 85 | 30 | 46 | 53 | 68 => ("group", false, false), // PANEL, GROUPING, FILLER, SCROLL_PANE, SECTION, LAYERED_PANE, ROOT_PANE, SPLIT_PANE, VIEWPORT
        _ => match lower.as_str() {
            "frame" | "dialog" | "window" => ("window", false, false),
            "push button" | "push-button" | "button" | "toggle button" | "toggle-button" => {
                ("button", true, false)
            }
            "entry" | "text" | "spin button" | "spin-button" | "search box" | "terminal" => {
                ("text_field", true, false)
            }
            "check box" | "check-box" | "checkbox" => ("checkbox", true, false),
            "radio button" | "radio-button" => ("radio_button", true, false),
            "combo box" | "combo-box" => ("combo_box", true, false),
            "link" => ("link", true, false),
            "menu item" | "menu-item" | "check menu item" | "radio menu item" => {
                ("menu_item", true, false)
            }
            "page tab" | "page-tab" | "tab" => ("tab_item", true, false),
            "list item" | "list-item" => ("list_item", true, false),
            "tree item" | "tree-item" => ("tree_item", true, false),
            "slider" => ("slider", true, false),
            "label" | "static" | "paragraph" | "heading" => ("text", false, false),
            "panel" | "grouping" | "filler" | "scroll pane" | "section" => ("group", false, false),
            _ => ("custom", false, false),
        },
    }
}

/// Maps a canonical Nous key name (`Control`, `Shift`, `Alt`, `Super`, `Return`, `Tab`, `a`, ...)
/// to a standard X11 KeySym (`u32`), zero C headers required.
pub fn map_key_name_to_x11_keysym(key: &str) -> Result<u32, HelperError> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Key name must not be empty.",
        ));
    }

    let lower = trimmed.to_ascii_lowercase();
    let sym = match lower.as_str() {
        "ctrl" | "control" | "control_l" => 0xffe3,
        "control_r" => 0xffe4,
        "shift" | "shift_l" => 0xffe1,
        "shift_r" => 0xffe2,
        "alt" | "option" | "alt_l" => 0xffe9,
        "alt_r" => 0xffea,
        "meta" | "super" | "super_l" | "win" | "cmd" | "command" => 0xffeb,
        "super_r" => 0xffec,
        "enter" | "return" => 0xff0d,
        "tab" => 0xff09,
        "escape" | "esc" => 0xff1b,
        "backspace" => 0xff08,
        "delete" | "del" => 0xffff,
        "insert" => 0xff63,
        "space" => 0x0020,
        "up" | "arrowup" => 0xff52,
        "down" | "arrowdown" => 0xff54,
        "left" | "arrowleft" => 0xff51,
        "right" | "arrowright" => 0xff53,
        "home" => 0xff50,
        "end" => 0xff57,
        "pageup" | "pgup" | "prior" => 0xff55,
        "pagedown" | "pgdn" | "next" => 0xff56,
        "f1" => 0xffbe,
        "f2" => 0xffbf,
        "f3" => 0xffc0,
        "f4" => 0xffc1,
        "f5" => 0xffc2,
        "f6" => 0xffc3,
        "f7" => 0xffc4,
        "f8" => 0xffc5,
        "f9" => 0xffc6,
        "f10" => 0xffc7,
        "f11" => 0xffc8,
        "f12" => 0xffc9,
        _ if trimmed.chars().count() == 1 => {
            let ch = trimmed.chars().next().unwrap();
            if ch.is_ascii() && (0x20..=0x7e).contains(&(ch as u32)) {
                ch as u32
            } else {
                return Err(HelperError::rpc(
                    JSONRPC_INVALID_PARAMS,
                    format!("Unsupported key name: {key}"),
                ));
            }
        }
        _ => {
            return Err(HelperError::rpc(
                JSONRPC_INVALID_PARAMS,
                format!("Unsupported key name: {key}"),
            ))
        }
    };
    Ok(sym)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("nous-cua-linux-env-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn discovers_display_xauthority_dbus_and_atspi_fallbacks() {
        let root = temp_dir("discover");
        let x11_dir = root.join("X11-unix");
        let rt_dir = root.join("run-user");
        let home_dir = root.join("home");
        fs::create_dir_all(&x11_dir).unwrap();
        fs::create_dir_all(rt_dir.join("gdm")).unwrap();
        fs::create_dir_all(rt_dir.join("at-spi")).unwrap();
        fs::create_dir_all(&home_dir).unwrap();

        fs::write(x11_dir.join("X1"), b"").unwrap();
        fs::write(x11_dir.join("X0"), b"").unwrap();
        fs::write(rt_dir.join("gdm").join("Xauthority"), b"auth").unwrap();
        fs::write(home_dir.join(".Xauthority"), b"home-auth").unwrap();
        fs::write(rt_dir.join("bus"), b"").unwrap();
        fs::write(rt_dir.join("at-spi").join("bus"), b"").unwrap();

        // Env wins when provided
        assert_eq!(
            discover_display(Some(":2"), &x11_dir, None),
            Some(":2".to_string())
        );
        // Socket scan prefers ascending :0 over :1
        assert_eq!(discover_display(None, &x11_dir, None), Some(":0".to_string()));

        // gdm/Xauthority beats ~/.Xauthority when XAUTHORITY env unset
        assert_eq!(
            discover_xauthority(None, Some(&rt_dir), Some(&home_dir)),
            Some(rt_dir.join("gdm").join("Xauthority"))
        );

        // Falls back to ~/.Xauthority if gdm/Xauthority absent
        fs::remove_file(rt_dir.join("gdm").join("Xauthority")).unwrap();
        assert_eq!(
            discover_xauthority(None, Some(&rt_dir), Some(&home_dir)),
            Some(home_dir.join(".Xauthority"))
        );

        assert_eq!(
            discover_dbus_session_address(None, Some(&rt_dir)),
            Some(format!("unix:path={}", rt_dir.join("bus").display()))
        );
        assert_eq!(
            discover_at_spi_socket_fallback(None, Some(&rt_dir), Some(":0")),
            Some(format!(
                "unix:path={}",
                rt_dir.join("at-spi").join("bus").display()
            ))
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parses_xft_dpi_wm_class_proc_stat_and_window_id() {
        assert_eq!(parse_xft_dpi_scale("Xft.dpi:\t144\nXcursor.size:\t24\n"), Some(1.5));
        assert_eq!(parse_xft_dpi_scale("Xcursor.size: 24"), None);

        assert_eq!(
            parse_wm_class(b"google-chrome\0Google-chrome\0"),
            (
                Some("google-chrome".to_string()),
                Some("Google-chrome".to_string())
            )
        );

        assert_eq!(format_x11_window_id(0x1234, 987), "win_x11_4660_987");
        assert_eq!(parse_x11_window_id("win_x11_4660_987"), Some((4660, 987)));
        assert_eq!(parse_x11_window_id("win_macos_100_200"), None);

        // /proc/<pid>/stat with space and parentheses inside comm!
        let stat = "1234 (Web Content (1)) S 100 1234 1234 0 -1 4194304 1 0 0 0 10 5 0 0 20 0 8 0 987654 1000 50";
        assert_eq!(parse_proc_stat_start_ticks(stat), Some(987654));
        assert_eq!(parse_proc_boot_time_secs("cpu 1 2 3\nbtime 1700000000\n"), Some(1_700_000_000));
        assert_eq!(parse_proc_status_euid("Name:\tfoo\nUid:\t1000\t0\t0\t0\n"), Some(0));
        assert_eq!(parse_proc_status_euid("Name:\tfoo\nUid:\t1000\t1000\t1000\t1000\n"), Some(1000));
    }

    #[test]
    fn decodes_x11_zpixmap_bgrx_and_maps_atspi_roles_and_keysyms() {
        // 2x1 32-bit LSB BGRX: pixel0 = Red (B=0,G=0,R=255), pixel1 = Blue (B=255,G=0,R=0)
        let raw = [0u8, 0, 255, 0, 255, 0, 0, 0];
        let img = x11_zpixmap_to_rgba(2, 1, &raw, 32, 0x00ff_0000, 0x0000_ff00, 0x0000_00ff, false)
            .unwrap();
        assert_eq!(img.get_pixel(0, 0).0, [255, 0, 0, 255]);
        assert_eq!(img.get_pixel(1, 0).0, [0, 0, 255, 255]);

        // Password role detection (by AtspiRole::PASSWORD_TEXT = 40 and by name)
        assert_eq!(map_atspi_role(40, "password text"), ("secure_text_field", true, true));
        assert_eq!(map_atspi_role(0, "password-text"), ("secure_text_field", true, true));
        assert_eq!(map_atspi_role(39, "panel"), ("group", false, false));
        assert_eq!(map_atspi_role(43, "push button"), ("button", true, false));
        assert_eq!(map_atspi_role(79, "entry"), ("text_field", true, false));

        // AT-SPI2 interface matching (both full D-Bus names and short names)
        let full_ifaces = vec![
            "org.a11y.atspi.Accessible".to_string(),
            "org.a11y.atspi.Action".to_string(),
            "org.a11y.atspi.Component".to_string(),
        ];
        assert!(has_atspi_interface(
            Some(&full_ifaces),
            "org.a11y.atspi.Action",
            "Action"
        ));
        assert!(!has_atspi_interface(
            Some(&full_ifaces),
            "org.a11y.atspi.EditableText",
            "EditableText"
        ));
        let short_ifaces = vec!["Accessible".to_string(), "EditableText".to_string()];
        assert!(has_atspi_interface(
            Some(&short_ifaces),
            "org.a11y.atspi.EditableText",
            "EditableText"
        ));
        assert!(has_atspi_interface(
            None,
            "org.a11y.atspi.Action",
            "Action"
        ));

        // KeySyms
        assert_eq!(map_key_name_to_x11_keysym("Control").unwrap(), 0xffe3);
        assert_eq!(map_key_name_to_x11_keysym("Super").unwrap(), 0xffeb);
        assert_eq!(map_key_name_to_x11_keysym("Return").unwrap(), 0xff0d);
        assert_eq!(map_key_name_to_x11_keysym("a").unwrap(), b'a' as u32);
        assert!(map_key_name_to_x11_keysym("InvalidKeyName999").is_err());
    }
}
