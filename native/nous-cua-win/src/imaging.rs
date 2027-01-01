pub use nous_cua_core::imaging::*;

use crate::protocol::{HelperError, JSONRPC_INVALID_PARAMS};

/// Capture and crop geometry aligning a `PrintWindow` bitmap (`GetWindowRect`) pixel-for-pixel
/// with `DWMWA_EXTENDED_FRAME_BOUNDS` (eliminating the ~7px invisible DWM shadow border offset
/// and right/bottom clipping).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrintWindowCropPlan {
    pub capture_width: u32,
    pub capture_height: u32,
    pub crop_x: u32,
    pub crop_y: u32,
    pub crop_width: u32,
    pub crop_height: u32,
}

/// Computes `PrintWindow` capture dimensions (`GetWindowRect`) and sub-rect crop aligning
/// the output with `DWMWA_EXTENDED_FRAME_BOUNDS`.
/// Both rects are `(left, top, right, bottom)` in physical screen pixels.
pub fn compute_print_window_crop_plan(
    win_rect: (i32, i32, i32, i32),
    ext_rect: (i32, i32, i32, i32),
) -> Option<PrintWindowCropPlan> {
    let win_w = (win_rect.2 - win_rect.0).max(0) as u32;
    let win_h = (win_rect.3 - win_rect.1).max(0) as u32;
    let ext_w = (ext_rect.2 - ext_rect.0).max(0) as u32;
    let ext_h = (ext_rect.3 - ext_rect.1).max(0) as u32;
    if win_w == 0 || win_h == 0 || ext_w == 0 || ext_h == 0 {
        return None;
    }

    let crop_x = (ext_rect.0 - win_rect.0).max(0) as u32;
    let crop_y = (ext_rect.1 - win_rect.1).max(0) as u32;
    if crop_x >= win_w || crop_y >= win_h {
        return Some(PrintWindowCropPlan {
            capture_width: ext_w,
            capture_height: ext_h,
            crop_x: 0,
            crop_y: 0,
            crop_width: ext_w,
            crop_height: ext_h,
        });
    }

    let crop_width = ext_w.min(win_w - crop_x);
    let crop_height = ext_h.min(win_h - crop_y);
    if crop_width == 0 || crop_height == 0 {
        return None;
    }

    Some(PrintWindowCropPlan {
        capture_width: win_w,
        capture_height: win_h,
        crop_x,
        crop_y,
        crop_width,
        crop_height,
    })
}

/// Virtual desktop bounds from `GetSystemMetrics(SM_XVIRTUALSCREEN / Y / CX / CY)`.
/// Supports multi-monitor setups with negative coordinates (e.g. secondary display left/above primary).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VirtualDesktopMetrics {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl VirtualDesktopMetrics {
    pub fn new(x: i32, y: i32, width: i32, height: i32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }
}

/// Maps physical virtual-screen coordinates (including negative multi-monitor coordinates) into
/// Win32 `SendInput` normalized virtual desktop space `[0..65535]` for
/// `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`.
pub fn physical_to_virtual_desktop_abs(
    phys_x: f64,
    phys_y: f64,
    desktop: VirtualDesktopMetrics,
) -> Result<(i32, i32), HelperError> {
    if desktop.width <= 0 || desktop.height <= 0 {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Virtual desktop dimensions must be positive.",
        ));
    }
    if !phys_x.is_finite() || !phys_y.is_finite() {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Physical screen coordinates must be finite.",
        ));
    }

    let max_x = f64::from((desktop.width - 1).max(0));
    let max_y = f64::from((desktop.height - 1).max(0));
    let rel_x = (phys_x - f64::from(desktop.x)).clamp(0.0, max_x);
    let rel_y = (phys_y - f64::from(desktop.y)).clamp(0.0, max_y);

    let abs_x = (((rel_x + 0.5) * 65536.0) / f64::from(desktop.width))
        .floor()
        .clamp(0.0, 65535.0) as i32;
    let abs_y = (((rel_y + 0.5) * 65536.0) / f64::from(desktop.height))
        .floor()
        .clamp(0.0, 65535.0) as i32;

    Ok((abs_x, abs_y))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};

    #[test]
    fn print_window_crop_plan_strips_dwm_shadow_borders() {
        let win_rect = (93, 100, 907, 707);
        let ext_rect = (100, 100, 900, 700);
        let plan = compute_print_window_crop_plan(win_rect, ext_rect).unwrap();
        assert_eq!(
            plan,
            PrintWindowCropPlan {
                capture_width: 814,
                capture_height: 607,
                crop_x: 7,
                crop_y: 0,
                crop_width: 800,
                crop_height: 600,
            }
        );

        let mut src = RgbaImage::from_pixel(814, 607, Rgba([1, 2, 3, 255]));
        src.put_pixel(107, 100, Rgba([10, 20, 200, 255]));
        let cropped = crop_rgba_image(&src, plan.crop_x, plan.crop_y, plan.crop_width, plan.crop_height).unwrap();
        assert_eq!(cropped.dimensions(), (800, 600));
        assert_eq!(*cropped.get_pixel(100, 100), Rgba([10, 20, 200, 255]));
    }

    #[test]
    fn maps_negative_multi_monitor_coords_to_virtual_desktop_abs() {
        let desktop = VirtualDesktopMetrics::new(-1920, 0, 3840, 1080);
        let (ax, ay) = physical_to_virtual_desktop_abs(-1920.0, 0.0, desktop).unwrap();
        assert!(ax <= 20 && ay <= 64);
        let (mx, my) = physical_to_virtual_desktop_abs(0.0, 540.0, desktop).unwrap();
        assert!((mx - 32768).abs() <= 32);
        assert!((my - 32768).abs() <= 64);
    }
}
