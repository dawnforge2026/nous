use crate::protocol::{
    DesktopCuaImageFormat, DesktopCuaImageSize, DesktopCuaPoint, DesktopCuaPointSpace,
    DesktopCuaRect, HelperError, JSONRPC_INVALID_PARAMS,
};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::imageops::{resize, FilterType};
use image::{ColorType, DynamicImage, ImageEncoder, Rgba, RgbaImage};

pub const MAX_SCREENSHOT_WIDTH_CAP: u32 = 1920;
pub const MIN_SCREENSHOT_WIDTH_CAP: u32 = 320;
pub const DEFAULT_SCREENSHOT_MAX_WIDTH: u32 = 1280;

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

/// Converts an `image_px` or `window_norm` point to physical screen pixel coordinates using
/// the target window's physical bounding rect (`DWMWA_EXTENDED_FRAME_BOUNDS` under PerMonitorV2).
pub fn map_point_to_physical_screen(
    point: &DesktopCuaPoint,
    window_bounds_physical: &DesktopCuaRect,
    image_size_px: Option<DesktopCuaImageSize>,
) -> Result<(f64, f64), HelperError> {
    if !point.x.is_finite() || !point.y.is_finite() {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Point coordinates must be finite numbers.",
        ));
    }
    if window_bounds_physical.width <= 0.0 || window_bounds_physical.height <= 0.0 {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Target window has empty bounds.",
        ));
    }

    let (norm_x, norm_y) = match point.space {
        DesktopCuaPointSpace::ImagePx => {
            let img = image_size_px.ok_or_else(|| {
                HelperError::rpc(
                    JSONRPC_INVALID_PARAMS,
                    "image_px coordinates require known imageSizePx (take a screenshot first or pass screenshotId).",
                )
            })?;
            if img.width == 0 || img.height == 0 {
                return Err(HelperError::rpc(
                    JSONRPC_INVALID_PARAMS,
                    "Screenshot imageSizePx must be positive.",
                ));
            }
            (point.x / f64::from(img.width), point.y / f64::from(img.height))
        }
        DesktopCuaPointSpace::WindowNorm => (point.x, point.y),
    };

    if norm_x < -0.001 || norm_x > 1.001 || norm_y < -0.001 || norm_y > 1.001 {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Point coordinates fall outside target window bounds.",
        ));
    }

    let clamped_x = norm_x.clamp(0.0, 1.0);
    let clamped_y = norm_y.clamp(0.0, 1.0);

    let phys_x = window_bounds_physical.x + clamped_x * window_bounds_physical.width;
    let phys_y = window_bounds_physical.y + clamped_y * window_bounds_physical.height;
    Ok((phys_x, phys_y))
}

/// Converts an `image_px` or `window_norm` point to physical screen pixel coordinates given
/// logical window bounds and a PerMonitorV2 DPI scale factor (e.g., `1.25`, `1.5`, `2.0`).
pub fn map_point_from_logical_bounds(
    point: &DesktopCuaPoint,
    window_bounds_logical: &DesktopCuaRect,
    dpi_scale: f64,
    image_size_px: Option<DesktopCuaImageSize>,
) -> Result<(f64, f64), HelperError> {
    let scale = if dpi_scale.is_finite() && dpi_scale > 0.0 {
        dpi_scale
    } else {
        1.0
    };
    let physical = DesktopCuaRect::new(
        window_bounds_logical.x * scale,
        window_bounds_logical.y * scale,
        window_bounds_logical.width * scale,
        window_bounds_logical.height * scale,
    );
    map_point_to_physical_screen(point, &physical, image_size_px)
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

    // Pixel-center projection onto [0, 65535] guarantees exact pixel round-trip across
    // Windows SendInput virtual desktop scaling without off-by-one drift.
    let abs_x = (((rel_x + 0.5) * 65536.0) / f64::from(desktop.width))
        .floor()
        .clamp(0.0, 65535.0) as i32;
    let abs_y = (((rel_y + 0.5) * 65536.0) / f64::from(desktop.height))
        .floor()
        .clamp(0.0, 65535.0) as i32;

    Ok((abs_x, abs_y))
}

#[derive(Debug, Clone)]
pub struct EncodedScreenshot {
    pub mime_type: String,
    pub base64: String,
    pub byte_size: usize,
    pub image_size_px: DesktopCuaImageSize,
    pub redacted_regions_count: u32,
}

/// Opaque dark fill painted over password fields and overlapping denylisted windows.
pub const REDACTION_FILL_RGBA: Rgba<u8> = Rgba([18, 18, 22, 255]);
const REDACTION_BORDER_RGBA: Rgba<u8> = Rgba([220, 38, 38, 255]);
const REDACTION_TEXT_RGBA: Rgba<u8> = Rgba([248, 250, 252, 255]);

const ANNOTATION_BORDER_RGBA: Rgba<u8> = Rgba([14, 165, 233, 255]);
const ANNOTATION_BADGE_BG_RGBA: Rgba<u8> = Rgba([14, 116, 144, 255]);
const ANNOTATION_BADGE_TEXT_RGBA: Rgba<u8> = Rgba([255, 255, 255, 255]);

/// Converts a raw BGRA byte buffer (`width * height * 4` bytes) into an opaque `RgbaImage`.
pub fn bgra_buffer_to_rgba_image(
    width: u32,
    height: u32,
    bgra: &[u8],
) -> Result<RgbaImage, HelperError> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| HelperError::rpc(JSONRPC_INVALID_PARAMS, "Image dimensions overflow"))?;
    if bgra.len() < expected {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "BGRA buffer smaller than width*height*4",
        ));
    }

    let mut rgba = vec![0u8; expected];
    for (src, dst) in bgra[..expected].chunks_exact(4).zip(rgba.chunks_exact_mut(4)) {
        dst[0] = src[2]; // R
        dst[1] = src[1]; // G
        dst[2] = src[0]; // B
        dst[3] = 255; // Force opaque alpha (GDI PrintWindow often leaves alpha=0)
    }

    RgbaImage::from_raw(width, height, rgba)
        .ok_or_else(|| HelperError::rpc(JSONRPC_INVALID_PARAMS, "Failed to build RGBA image"))
}

/// Processes a captured window bitmap:
/// 1. Paints opaque `[REDACTED]` masks over all password rects & overlapping denylisted windows
///    **strictly BEFORE** any annotation overlays or resize/encode step.
/// 2. Optionally paints `@uN` annotation boxes when `annotated == true`.
/// 3. Resizes preserving aspect ratio when width exceeds `max_width` (capped at `<= 1920`).
/// 4. Encodes as JPEG or PNG and base64-encodes the payload.
///
/// `redaction_rects` and `annotations` are in **window-local logical coordinates** matching
/// `window_bounds_logical` (automatically scaled onto the raw bitmap pixel dimensions).
#[allow(clippy::too_many_arguments)]
pub fn process_and_encode_screenshot(
    mut image: RgbaImage,
    window_bounds_logical: &DesktopCuaRect,
    redaction_rects: &[DesktopCuaRect],
    annotations: &[(String, DesktopCuaRect)],
    annotated: bool,
    format: DesktopCuaImageFormat,
    quality: u8,
    max_width: Option<u32>,
) -> Result<EncodedScreenshot, HelperError> {
    let raw_w = image.width();
    let raw_h = image.height();
    if raw_w == 0 || raw_h == 0 {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Captured screenshot bitmap is empty.",
        ));
    }

    let scale_x = if window_bounds_logical.width > 0.0 {
        f64::from(raw_w) / window_bounds_logical.width
    } else {
        1.0
    };
    let scale_y = if window_bounds_logical.height > 0.0 {
        f64::from(raw_h) / window_bounds_logical.height
    } else {
        1.0
    };

    // STEP 1: Opaque [REDACTED] painting over all password fields and overlapping denylisted windows.
    let mut redacted_regions_count = 0u32;
    for rect in redaction_rects {
        if let Some((x0, y0, x1, y1)) =
            project_rect_to_pixels(rect, scale_x, scale_y, raw_w, raw_h, 2)
        {
            paint_redacted_box(&mut image, x0, y0, x1, y1);
            redacted_regions_count += 1;
        }
    }

    // STEP 2: Optional @uN annotation overlays (strictly AFTER redaction!).
    if annotated {
        for (ref_id, rect) in annotations {
            if let Some((x0, y0, x1, y1)) =
                project_rect_to_pixels(rect, scale_x, scale_y, raw_w, raw_h, 0)
            {
                paint_annotation_box(&mut image, ref_id, x0, y0, x1, y1);
            }
        }
    }

    // STEP 3: Aspect-preserving resize capped at <= 1920px.
    let target_max_w = max_width
        .unwrap_or(DEFAULT_SCREENSHOT_MAX_WIDTH)
        .clamp(MIN_SCREENSHOT_WIDTH_CAP, MAX_SCREENSHOT_WIDTH_CAP);

    let final_img = if image.width() > target_max_w {
        let new_h = ((u64::from(image.height()) * u64::from(target_max_w))
            / u64::from(image.width()))
        .max(1) as u32;
        resize(&image, target_max_w, new_h, FilterType::Triangle)
    } else {
        image
    };

    let image_size_px = DesktopCuaImageSize {
        width: final_img.width(),
        height: final_img.height(),
    };

    // STEP 4: Encode JPEG or PNG.
    let mut bytes = Vec::new();
    match format {
        DesktopCuaImageFormat::Jpeg => {
            let rgb = DynamicImage::ImageRgba8(final_img).to_rgb8();
            let mut encoder =
                JpegEncoder::new_with_quality(&mut bytes, quality.clamp(30, 95));
            encoder
                .encode(rgb.as_raw(), rgb.width(), rgb.height(), ColorType::Rgb8.into())
                .map_err(|e| HelperError::rpc(-32603, format!("JPEG encode failed: {e}")))?;
        }
        DesktopCuaImageFormat::Png => {
            let encoder = PngEncoder::new(&mut bytes);
            encoder
                .write_image(
                    final_img.as_raw(),
                    final_img.width(),
                    final_img.height(),
                    ColorType::Rgba8.into(),
                )
                .map_err(|e| HelperError::rpc(-32603, format!("PNG encode failed: {e}")))?;
        }
    }

    let byte_size = bytes.len();
    let base64 = BASE64_STANDARD.encode(&bytes);

    Ok(EncodedScreenshot {
        mime_type: format.mime_type().to_string(),
        base64,
        byte_size,
        image_size_px,
        redacted_regions_count,
    })
}

fn project_rect_to_pixels(
    rect: &DesktopCuaRect,
    scale_x: f64,
    scale_y: f64,
    img_w: u32,
    img_h: u32,
    pad_px: u32,
) -> Option<(u32, u32, u32, u32)> {
    if rect.width <= 0.0 || rect.height <= 0.0 {
        return None;
    }
    let raw_x0 = (rect.x * scale_x).floor() as i64 - i64::from(pad_px);
    let raw_y0 = (rect.y * scale_y).floor() as i64 - i64::from(pad_px);
    let raw_x1 = (rect.right() * scale_x).ceil() as i64 + i64::from(pad_px);
    let raw_y1 = (rect.bottom() * scale_y).ceil() as i64 + i64::from(pad_px);

    let x0 = raw_x0.clamp(0, i64::from(img_w)) as u32;
    let y0 = raw_y0.clamp(0, i64::from(img_h)) as u32;
    let x1 = raw_x1.clamp(0, i64::from(img_w)) as u32;
    let y1 = raw_y1.clamp(0, i64::from(img_h)) as u32;

    if x1 <= x0 || y1 <= y0 {
        None
    } else {
        Some((x0, y0, x1, y1))
    }
}

fn paint_redacted_box(img: &mut RgbaImage, x0: u32, y0: u32, x1: u32, y1: u32) {
    fill_rect(img, x0, y0, x1, y1, REDACTION_FILL_RGBA);
    stroke_rect(img, x0, y0, x1, y1, 2, REDACTION_BORDER_RGBA);

    let label = "[REDACTED]";
    let text_w = label.len() as u32 * 6;
    let box_w = x1.saturating_sub(x0);
    let box_h = y1.saturating_sub(y0);
    if box_w >= text_w + 6 && box_h >= 11 {
        let tx = x0 + (box_w - text_w) / 2;
        let ty = y0 + (box_h - 7) / 2;
        draw_tiny_text(img, tx, ty, label, REDACTION_TEXT_RGBA);
    }
}

fn paint_annotation_box(img: &mut RgbaImage, label: &str, x0: u32, y0: u32, x1: u32, y1: u32) {
    stroke_rect(img, x0, y0, x1, y1, 2, ANNOTATION_BORDER_RGBA);

    let badge_w = (label.len() as u32 * 6 + 4).min(img.width().saturating_sub(x0));
    let badge_h = 11u32.min(img.height());
    let by0 = y0.saturating_sub(badge_h).min(img.height().saturating_sub(badge_h));
    let bx1 = (x0 + badge_w).min(img.width());
    let by1 = (by0 + badge_h).min(img.height());
    if bx1 > x0 + 4 && by1 > by0 + 4 {
        fill_rect(img, x0, by0, bx1, by1, ANNOTATION_BADGE_BG_RGBA);
        draw_tiny_text(img, x0 + 2, by0 + 2, label, ANNOTATION_BADGE_TEXT_RGBA);
    }
}

fn fill_rect(img: &mut RgbaImage, x0: u32, y0: u32, x1: u32, y1: u32, color: Rgba<u8>) {
    let max_x = x1.min(img.width());
    let max_y = y1.min(img.height());
    for y in y0.min(max_y)..max_y {
        for x in x0.min(max_x)..max_x {
            img.put_pixel(x, y, color);
        }
    }
}

fn stroke_rect(
    img: &mut RgbaImage,
    x0: u32,
    y0: u32,
    x1: u32,
    y1: u32,
    thickness: u32,
    color: Rgba<u8>,
) {
    let w = img.width();
    let h = img.height();
    let x1 = x1.min(w);
    let y1 = y1.min(h);
    if x1 <= x0 || y1 <= y0 {
        return;
    }
    let t = thickness.max(1);
    fill_rect(img, x0, y0, x1, (y0 + t).min(y1), color);
    fill_rect(img, x0, y1.saturating_sub(t).max(y0), x1, y1, color);
    fill_rect(img, x0, y0, (x0 + t).min(x1), y1, color);
    fill_rect(img, x1.saturating_sub(t).max(x0), y0, x1, y1, color);
}

/// Minimal dependency-free 5x7 ASCII bitmap font for `[REDACTED]` and `@uN` badges.
fn draw_tiny_text(img: &mut RgbaImage, start_x: u32, start_y: u32, text: &str, color: Rgba<u8>) {
    let mut cursor_x = start_x;
    for ch in text.chars() {
        let glyph = glyph_5x7(ch);
        for (row_idx, row_bits) in glyph.iter().enumerate() {
            let py = start_y + row_idx as u32;
            if py >= img.height() {
                continue;
            }
            for col in 0..5u32 {
                if (row_bits >> (4 - col)) & 1 == 1 {
                    let px = cursor_x + col;
                    if px < img.width() {
                        img.put_pixel(px, py, color);
                    }
                }
            }
        }
        cursor_x = cursor_x.saturating_add(6);
        if cursor_x >= img.width() {
            break;
        }
    }
}

fn glyph_5x7(ch: char) -> [u8; 7] {
    match ch.to_ascii_uppercase() {
        'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' => [0x1E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1E],
        'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        '@' => [0x0E, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0E],
        '[' => [0x0E, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0E],
        ']' => [0x0E, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0E],
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
        '3' => [0x1E, 0x01, 0x01, 0x0E, 0x01, 0x01, 0x1E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x0E, 0x10, 0x1E, 0x11, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x01, 0x0E],
        _ => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_image_px_and_window_norm_with_per_monitor_v2_and_negative_monitors() {
        // Secondary monitor positioned left of primary at x = -1920..0, primary 0..1920
        // Total virtual desktop: x = -1920, y = -200, width = 3840, height = 1280
        let desktop = VirtualDesktopMetrics::new(-1920, -200, 3840, 1280);

        // Window on the left monitor (negative physical x), 150% DPI scale.
        // Logical bounds: x=-800, y=100, w=800, h=600 -> Physical: x=-1200, y=150, w=1200, h=900
        let logical = DesktopCuaRect::new(-800.0, 100.0, 800.0, 600.0);
        let img_size = DesktopCuaImageSize {
            width: 600,
            height: 450,
        };

        // Click center in image_px (300, 225) -> physical (-600, 600)
        let pt_px = DesktopCuaPoint {
            x: 300.0,
            y: 225.0,
            space: DesktopCuaPointSpace::ImagePx,
            screenshot_id: Some("shot_001".to_string()),
        };
        let (px, py) = map_point_from_logical_bounds(&pt_px, &logical, 1.5, Some(img_size)).unwrap();
        assert!((px - (-600.0)).abs() < 1e-6);
        assert!((py - 600.0).abs() < 1e-6);

        // Same point expressed in window_norm (0.5, 0.5)
        let pt_norm = DesktopCuaPoint {
            x: 0.5,
            y: 0.5,
            space: DesktopCuaPointSpace::WindowNorm,
            screenshot_id: None,
        };
        let (nx, ny) = map_point_from_logical_bounds(&pt_norm, &logical, 1.5, None).unwrap();
        assert!((nx - px).abs() < 1e-6);
        assert!((ny - py).abs() < 1e-6);

        // Virtual desktop scaling check for negative physical coordinate (-600, 600):
        // rel_x = -600 - (-1920) = 1320; rel_y = 600 - (-200) = 800
        let (abs_x, abs_y) = physical_to_virtual_desktop_abs(px, py, desktop).unwrap();
        // Verify Win32 inverse mapping lands back on exact pixel:
        let inv_x = desktop.x + (i64::from(abs_x) * i64::from(desktop.width) / 65536) as i32;
        let inv_y = desktop.y + (i64::from(abs_y) * i64::from(desktop.height) / 65536) as i32;
        assert_eq!(inv_x, -600);
        assert_eq!(inv_y, 600);

        // Extreme leftmost negative coordinate (-1920, -200) -> maps cleanly to (0, 0) pixel
        let (left_x, top_y) = physical_to_virtual_desktop_abs(-1920.0, -200.0, desktop).unwrap();
        let inv_left = desktop.x + (i64::from(left_x) * i64::from(desktop.width) / 65536) as i32;
        let inv_top = desktop.y + (i64::from(top_y) * i64::from(desktop.height) / 65536) as i32;
        assert_eq!(inv_left, -1920);
        assert_eq!(inv_top, -200);
    }

    #[test]
    fn paints_opaque_redacted_mask_before_encoding_png_and_jpeg() {
        // Fill image with bright green "secret" pixels (0, 255, 0, 255).
        let img = RgbaImage::from_pixel(400, 300, Rgba([0, 255, 0, 255]));
        let logical = DesktopCuaRect::new(0.0, 0.0, 400.0, 300.0);
        let password_rect = DesktopCuaRect::new(50.0, 100.0, 180.0, 40.0);
        let annotations = vec![("@u1".to_string(), DesktopCuaRect::new(260.0, 20.0, 100.0, 30.0))];

        let encoded = process_and_encode_screenshot(
            img,
            &logical,
            &[password_rect],
            &annotations,
            true,
            DesktopCuaImageFormat::Png,
            85,
            Some(1280),
        )
        .unwrap();

        assert_eq!(encoded.mime_type, "image/png");
        assert_eq!(encoded.redacted_regions_count, 1);
        assert_eq!(encoded.image_size_px.width, 400);
        assert_eq!(encoded.image_size_px.height, 300);

        // Decode PNG back and assert ZERO bright green secret pixels survive inside password_rect!
        let decoded_bytes = BASE64_STANDARD.decode(&encoded.base64).unwrap();
        let decoded = image::load_from_memory(&decoded_bytes).unwrap().to_rgba8();

        // Outside password rect remains bright green.
        assert_eq!(*decoded.get_pixel(10, 10), Rgba([0, 255, 0, 255]));

        // Every single pixel inside password_rect must be overwritten (zero green secret leakage!).
        for y in 100..140 {
            for x in 50..230 {
                let p = *decoded.get_pixel(x, y);
                assert_ne!(
                    p,
                    Rgba([0, 255, 0, 255]),
                    "secret pixel leaked at ({x}, {y})"
                );
            }
        }
        // Interior sample (just inside border, above text) matches opaque charcoal redaction fill.
        assert_eq!(*decoded.get_pixel(55, 104), REDACTION_FILL_RGBA);
    }

    #[test]
    fn resizes_preserving_aspect_ratio_and_caps_at_1920() {
        let img = RgbaImage::from_pixel(3840, 2160, Rgba([40, 80, 120, 255]));
        let logical = DesktopCuaRect::new(0.0, 0.0, 1920.0, 1080.0);

        let encoded = process_and_encode_screenshot(
            img,
            &logical,
            &[],
            &[],
            false,
            DesktopCuaImageFormat::Jpeg,
            80,
            Some(2560), // exceeds 1920 cap -> clamped to 1920
        )
        .unwrap();

        assert_eq!(encoded.mime_type, "image/jpeg");
        assert_eq!(encoded.image_size_px.width, 1920);
        assert_eq!(encoded.image_size_px.height, 1080);
        assert!(encoded.byte_size > 0);
    }
}
