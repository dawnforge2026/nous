use crate::protocol::{
    DesktopCuaCrop, DesktopCuaErrorCode, DesktopCuaImageFormat, DesktopCuaImageSize,
    DesktopCuaPoint, DesktopCuaPointSpace, DesktopCuaRect, HelperError, JSONRPC_INVALID_PARAMS,
};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::imageops::{crop_imm, resize, FilterType};
use image::{ColorType, DynamicImage, ImageEncoder, Rgba, RgbaImage};

pub const MAX_SCREENSHOT_WIDTH_CAP: u32 = 1920;
pub const MIN_SCREENSHOT_WIDTH_CAP: u32 = 320;
pub const DEFAULT_SCREENSHOT_MAX_WIDTH: u32 = 1280;
pub const MAX_SCREENSHOT_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
pub const INLINE_IMAGE_MAX_BYTES: usize = 512 * 1024;

/// Computes the visible X11 root-crop physical rect `(cap_x, cap_y, cap_w, cap_h)` for a window
/// `(wx, wy, ww, wh)` against root screen dimensions `(root_w, root_h)`.
/// Returns `None` if the window is completely off-screen or has zero visible area.
pub fn compute_root_crop_rect(
    win_phys: (i32, i32, u32, u32),
    root_size: (u32, u32),
) -> Option<(i32, i32, u32, u32)> {
    let (wx, wy, ww, wh) = win_phys;
    let (root_w, root_h) = root_size;
    if ww == 0 || wh == 0 || root_w == 0 || root_h == 0 {
        return None;
    }

    let cx0 = wx.clamp(0, i32::from(i16::MAX));
    let cy0 = wy.clamp(0, i32::from(i16::MAX));
    let cx1 = (i64::from(wx) + i64::from(ww)).min(i64::from(root_w));
    let cy1 = (i64::from(wy) + i64::from(wh)).min(i64::from(root_h));
    if cx1 <= i64::from(cx0) || cy1 <= i64::from(cy0) {
        return None;
    }

    let cw = ((cx1 - i64::from(cx0)) as u32).min(u32::from(u16::MAX));
    let ch = ((cy1 - i64::from(cy0)) as u32).min(u32::from(u16::MAX));
    if cw == 0 || ch == 0 {
        return None;
    }
    Some((cx0, cy0, cw, ch))
}

/// Converts a physical pixel rect `(x, y, w, h)` to logical coordinates using `dpi_scale`.
pub fn physical_rect_to_logical(phys: (i32, i32, u32, u32), dpi_scale: f64) -> DesktopCuaRect {
    let scale = if dpi_scale.is_finite() && dpi_scale > 0.0 {
        dpi_scale
    } else {
        1.0
    };
    DesktopCuaRect::new(
        f64::from(phys.0) / scale,
        f64::from(phys.1) / scale,
        f64::from(phys.2) / scale,
        f64::from(phys.3) / scale,
    )
}

/// Translates a window-local logical rectangle from uncropped `win_phys` origin into
/// `captured_phys` local logical coordinates (`dx = (cap_x - wx) / scale`, `dy = (cap_y - wy) / scale`).
pub fn translate_rect_for_crop(
    rect: &DesktopCuaRect,
    win_phys: (i32, i32, u32, u32),
    captured_phys: (i32, i32, u32, u32),
    dpi_scale: f64,
) -> DesktopCuaRect {
    let scale = if dpi_scale.is_finite() && dpi_scale > 0.0 {
        dpi_scale
    } else {
        1.0
    };
    let dx = f64::from(captured_phys.0 - win_phys.0) / scale;
    let dy = f64::from(captured_phys.1 - win_phys.1) / scale;
    DesktopCuaRect::new(rect.x - dx, rect.y - dy, rect.width, rect.height)
}

pub fn translate_rects_for_crop(
    rects: &[DesktopCuaRect],
    win_phys: (i32, i32, u32, u32),
    captured_phys: (i32, i32, u32, u32),
    dpi_scale: f64,
) -> Vec<DesktopCuaRect> {
    if captured_phys.0 == win_phys.0 && captured_phys.1 == win_phys.1 {
        return rects.to_vec();
    }
    rects
        .iter()
        .map(|r| translate_rect_for_crop(r, win_phys, captured_phys, dpi_scale))
        .collect()
}

pub fn translate_annotations_for_crop(
    annotations: &[(String, DesktopCuaRect)],
    win_phys: (i32, i32, u32, u32),
    captured_phys: (i32, i32, u32, u32),
    dpi_scale: f64,
) -> Vec<(String, DesktopCuaRect)> {
    if captured_phys.0 == win_phys.0 && captured_phys.1 == win_phys.1 {
        return annotations.to_vec();
    }
    annotations
        .iter()
        .map(|(ref_id, rect)| {
            (
                ref_id.clone(),
                translate_rect_for_crop(rect, win_phys, captured_phys, dpi_scale),
            )
        })
        .collect()
}

/// Converts an `image_px` or `window_norm` point to physical screen pixel coordinates using
/// the target window's physical bounding rect.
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
/// logical window bounds and DPI scale factor.
pub fn map_point_from_logical_bounds(
    point: &DesktopCuaPoint,
    window_bounds_logical: &DesktopCuaRect,
    dpi_scale: f64,
    image_size_px: Option<DesktopCuaImageSize>,
) -> Result<(f64, f64), HelperError> {
    map_point_with_crop_from_logical_bounds(
        point,
        window_bounds_logical,
        None,
        dpi_scale,
        image_size_px,
    )
}

pub fn map_point_with_crop_from_logical_bounds(
    point: &DesktopCuaPoint,
    window_bounds_logical: &DesktopCuaRect,
    crop_bounds_logical: Option<&DesktopCuaRect>,
    dpi_scale: f64,
    image_size_px: Option<DesktopCuaImageSize>,
) -> Result<(f64, f64), HelperError> {
    let scale = if dpi_scale.is_finite() && dpi_scale > 0.0 {
        dpi_scale
    } else {
        1.0
    };
    let active_logical = match point.space {
        DesktopCuaPointSpace::ImagePx => crop_bounds_logical.unwrap_or(window_bounds_logical),
        DesktopCuaPointSpace::WindowNorm => window_bounds_logical,
    };
    let physical = DesktopCuaRect::new(
        active_logical.x * scale,
        active_logical.y * scale,
        active_logical.width * scale,
        active_logical.height * scale,
    );
    map_point_to_physical_screen(point, &physical, image_size_px)
}

pub fn resolve_crop_rect(
    crop: &DesktopCuaCrop,
    window_bounds_logical: &DesktopCuaRect,
    ref_active_logical: Option<&DesktopCuaRect>,
    ref_image_size_px: Option<DesktopCuaImageSize>,
) -> Result<(DesktopCuaRect, DesktopCuaRect), HelperError> {
    if !crop.x.is_finite()
        || !crop.y.is_finite()
        || !crop.width.is_finite()
        || !crop.height.is_finite()
        || crop.width <= 0.0
        || crop.height <= 0.0
    {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Crop rect must have finite coordinates and positive width/height.",
        ));
    }
    if window_bounds_logical.width <= 0.0 || window_bounds_logical.height <= 0.0 {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Target window has empty logical bounds.",
        ));
    }

    let (raw_x0, raw_y0, raw_x1, raw_y1) = match crop.space {
        DesktopCuaPointSpace::WindowNorm => (
            crop.x * window_bounds_logical.width,
            crop.y * window_bounds_logical.height,
            (crop.x + crop.width) * window_bounds_logical.width,
            (crop.y + crop.height) * window_bounds_logical.height,
        ),
        DesktopCuaPointSpace::ImagePx => {
            let img = ref_image_size_px.ok_or_else(|| {
                HelperError::rpc(
                    JSONRPC_INVALID_PARAMS,
                    "image_px crop requires screenshotId or known image dimensions.",
                )
            })?;
            if img.width == 0 || img.height == 0 {
                return Err(HelperError::rpc(
                    JSONRPC_INVALID_PARAMS,
                    "Reference screenshot image dimensions must be positive.",
                ));
            }
            let active = ref_active_logical.unwrap_or(window_bounds_logical);
            let gx0 = active.x + (crop.x.clamp(0.0, f64::from(img.width)) / f64::from(img.width)) * active.width;
            let gy0 = active.y + (crop.y.clamp(0.0, f64::from(img.height)) / f64::from(img.height)) * active.height;
            let gx1 = active.x + ((crop.x + crop.width).clamp(0.0, f64::from(img.width)) / f64::from(img.width)) * active.width;
            let gy1 = active.y + ((crop.y + crop.height).clamp(0.0, f64::from(img.height)) / f64::from(img.height)) * active.height;
            (
                gx0 - window_bounds_logical.x,
                gy0 - window_bounds_logical.y,
                gx1 - window_bounds_logical.x,
                gy1 - window_bounds_logical.y,
            )
        }
    };

    let x0 = raw_x0.clamp(0.0, window_bounds_logical.width);
    let y0 = raw_y0.clamp(0.0, window_bounds_logical.height);
    let x1 = raw_x1.clamp(0.0, window_bounds_logical.width);
    let y1 = raw_y1.clamp(0.0, window_bounds_logical.height);
    let w = x1 - x0;
    let h = y1 - y0;
    if w < 1.0 || h < 1.0 {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Resolved crop region falls outside target window bounds.",
        ));
    }
    let rel = DesktopCuaRect::new(x0, y0, w, h);
    let global = DesktopCuaRect::new(
        window_bounds_logical.x + x0,
        window_bounds_logical.y + y0,
        w,
        h,
    );
    Ok((rel, global))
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

/// Processes a captured window/screen bitmap:
/// 1. Paints opaque `[REDACTED]` masks over password rects & overlapping denylisted windows
///    strictly BEFORE annotations, resize, or encoding.
/// 2. Optionally paints `@uN` annotation boxes when `annotated == true`.
/// 3. Resizes preserving aspect ratio when width exceeds `max_width` (capped at `<= 1920`).
/// 4. Encodes as JPEG (adaptive quality step-down `[q, 60, 40, 30]`) or PNG respecting the
///    4 MiB payload ceiling, and base64-encodes the payload.
#[allow(clippy::too_many_arguments)]
pub fn process_and_encode_screenshot(
    image: RgbaImage,
    window_bounds_logical: &DesktopCuaRect,
    redaction_rects: &[DesktopCuaRect],
    annotations: &[(String, DesktopCuaRect)],
    annotated: bool,
    format: DesktopCuaImageFormat,
    quality: u8,
    max_width: Option<u32>,
) -> Result<EncodedScreenshot, HelperError> {
    process_and_encode_screenshot_with_options(
        image,
        window_bounds_logical,
        redaction_rects,
        annotations,
        annotated,
        format,
        quality,
        max_width,
        None,
        true,
        MAX_SCREENSHOT_PAYLOAD_BYTES,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn process_and_encode_screenshot_with_limit(
    image: RgbaImage,
    window_bounds_logical: &DesktopCuaRect,
    redaction_rects: &[DesktopCuaRect],
    annotations: &[(String, DesktopCuaRect)],
    annotated: bool,
    format: DesktopCuaImageFormat,
    quality: u8,
    max_width: Option<u32>,
    max_payload_bytes: usize,
) -> Result<EncodedScreenshot, HelperError> {
    process_and_encode_screenshot_with_options(
        image,
        window_bounds_logical,
        redaction_rects,
        annotations,
        annotated,
        format,
        quality,
        max_width,
        None,
        false,
        max_payload_bytes,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn process_and_encode_screenshot_with_options(
    mut image: RgbaImage,
    window_bounds_logical: &DesktopCuaRect,
    redaction_rects: &[DesktopCuaRect],
    annotations: &[(String, DesktopCuaRect)],
    annotated: bool,
    format: DesktopCuaImageFormat,
    quality: u8,
    max_width: Option<u32>,
    crop_rel_logical: Option<&DesktopCuaRect>,
    inline_image: bool,
    max_payload_bytes: usize,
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

    // STEP 1 (CRITICAL SECURITY ORDER): Opaque [REDACTED] painting strictly BEFORE annotations, crop, resize, or encode.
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

    // STEP 3: Optional region crop (strictly AFTER password bitmap redaction).
    let working_img = if let Some(crop_rel) = crop_rel_logical {
        let (cx0, cy0, cx1, cy1) = project_rect_to_pixels(crop_rel, scale_x, scale_y, raw_w, raw_h, 0)
            .ok_or_else(|| {
                HelperError::rpc(
                    JSONRPC_INVALID_PARAMS,
                    "Crop region maps to zero pixels.",
                )
            })?;
        crop_imm(&image, cx0, cy0, cx1 - cx0, cy1 - cy0).to_image()
    } else {
        image
    };

    // STEP 4: Aspect-preserving resize capped at <= 1920px.
    let target_max_w = max_width
        .unwrap_or(DEFAULT_SCREENSHOT_MAX_WIDTH)
        .clamp(MIN_SCREENSHOT_WIDTH_CAP, MAX_SCREENSHOT_WIDTH_CAP);

    let final_img = if working_img.width() > target_max_w {
        let new_h = ((u64::from(working_img.height()) * u64::from(target_max_w))
            / u64::from(working_img.width()))
        .max(1) as u32;
        resize(&working_img, target_max_w, new_h, FilterType::Triangle)
    } else {
        working_img
    };

    // STEP 5: Encode JPEG or PNG enforcing <= 512 KiB inline budget when `inline_image` is true.
    let target_budget = if inline_image && format == DesktopCuaImageFormat::Jpeg {
        INLINE_IMAGE_MAX_BYTES.min(max_payload_bytes)
    } else {
        max_payload_bytes
    };
    let (bytes, image_size_px) =
        encode_image_within_limit(&final_img, format, quality, target_budget, max_payload_bytes)?;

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

fn encode_image_within_limit(
    final_img: &RgbaImage,
    format: DesktopCuaImageFormat,
    quality: u8,
    target_budget: usize,
    hard_limit: usize,
) -> Result<(Vec<u8>, DesktopCuaImageSize), HelperError> {
    let base_size = DesktopCuaImageSize {
        width: final_img.width(),
        height: final_img.height(),
    };
    match format {
        DesktopCuaImageFormat::Png => {
            let mut bytes = Vec::new();
            let encoder = PngEncoder::new(&mut bytes);
            encoder
                .write_image(
                    final_img.as_raw(),
                    final_img.width(),
                    final_img.height(),
                    ColorType::Rgba8.into(),
                )
                .map_err(|e| HelperError::rpc(-32603, format!("PNG encode failed: {e}")))?;
            if bytes.len() <= hard_limit {
                return Ok((bytes, base_size));
            }
            Err(HelperError::cua(
                DesktopCuaErrorCode::HelperUnavailable,
                format!(
                    "Encoded PNG screenshot exceeds 4 MiB limit ({} bytes; max {} bytes); request jpeg or smaller maxWidth.",
                    bytes.len(),
                    hard_limit
                ),
            ))
        }
        DesktopCuaImageFormat::Jpeg => {
            let initial_q = quality.clamp(30, 95);
            let encode_jpeg_at = |img: &RgbaImage, q: u8| -> Result<Vec<u8>, HelperError> {
                let rgb = DynamicImage::ImageRgba8(img.clone()).to_rgb8();
                let mut bytes = Vec::new();
                let mut encoder = JpegEncoder::new_with_quality(&mut bytes, q);
                encoder
                    .encode(rgb.as_raw(), rgb.width(), rgb.height(), ColorType::Rgb8.into())
                    .map_err(|e| HelperError::rpc(-32603, format!("JPEG encode failed: {e}")))?;
                Ok(bytes)
            };

            let raw_candidates = [
                initial_q,
                initial_q.min(70),
                initial_q.min(55),
                initial_q.min(40),
                30,
            ];
            let mut last_bytes = Vec::new();
            let mut last_size = base_size;
            let mut prev_q: Option<u8> = None;

            for q in raw_candidates {
                if prev_q == Some(q) {
                    continue;
                }
                prev_q = Some(q);
                let bytes = encode_jpeg_at(final_img, q)?;
                if bytes.len() <= target_budget {
                    return Ok((bytes, base_size));
                }
                last_bytes = bytes;
            }

            if target_budget < hard_limit && final_img.width() > MIN_SCREENSHOT_WIDTH_CAP {
                for factor in [0.8f64, 0.65, 0.5, 0.35] {
                    let next_w = ((f64::from(final_img.width()) * factor).round() as u32)
                        .max(MIN_SCREENSHOT_WIDTH_CAP);
                    if next_w >= last_size.width {
                        continue;
                    }
                    let next_h = ((u64::from(final_img.height()) * u64::from(next_w))
                        / u64::from(final_img.width()))
                    .max(1) as u32;
                    let scaled = resize(final_img, next_w, next_h, FilterType::Triangle);
                    let scaled_size = DesktopCuaImageSize {
                        width: scaled.width(),
                        height: scaled.height(),
                    };
                    for q in [initial_q.min(60), 42, 30] {
                        let bytes = encode_jpeg_at(&scaled, q)?;
                        last_size = scaled_size;
                        if bytes.len() <= target_budget {
                            return Ok((bytes, scaled_size));
                        }
                        last_bytes = bytes;
                    }
                    if next_w == MIN_SCREENSHOT_WIDTH_CAP {
                        break;
                    }
                }
            }

            if !last_bytes.is_empty() && last_bytes.len() <= hard_limit {
                return Ok((last_bytes, last_size));
            }

            Err(HelperError::cua(
                DesktopCuaErrorCode::HelperUnavailable,
                format!(
                    "Encoded JPEG screenshot exceeds 4 MiB limit ({} bytes; max {hard_limit} bytes); request smaller maxWidth.",
                    last_bytes.len()
                ),
            ))
        }
    }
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

    fn noisy_rgba_image(width: u32, height: u32) -> RgbaImage {
        let mut img = RgbaImage::new(width, height);
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        for y in 0..height {
            for x in 0..width {
                state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                let r = ((state >> 24) & 0xff) as u8;
                let g = ((state >> 32) & 0xff) as u8;
                let b = ((state >> 40) & 0xff) as u8;
                img.put_pixel(x, y, Rgba([r, g, b, 255]));
            }
        }
        img
    }

    #[test]
    fn offscreen_root_crop_aligns_password_redaction_annotations_and_image_px_clicks() {
        // Window partially off-screen to the left: (-100, 0, 800, 600) on 1920x1080 root.
        let win_phys = (-100, 0, 800, 600);
        let root_size = (1920, 1080);
        let captured_phys = compute_root_crop_rect(win_phys, root_size).expect("visible crop");
        assert_eq!(captured_phys, (0, 0, 700, 600));

        // Window-local password rect at (150, 100, 120, 30) -> screen x = -100 + 150 = 50..170.
        // Partially clipped password rect at (50, 200, 120, 30) -> screen x = -50..70 (visible 0..70).
        let cached_pw = vec![
            DesktopCuaRect::new(150.0, 100.0, 120.0, 30.0),
            DesktopCuaRect::new(50.0, 200.0, 120.0, 30.0),
        ];
        let cached_ann = vec![("@u1".to_string(), DesktopCuaRect::new(400.0, 50.0, 80.0, 30.0))];

        let translated_pw = translate_rects_for_crop(&cached_pw, win_phys, captured_phys, 1.0);
        assert_eq!(translated_pw[0], DesktopCuaRect::new(50.0, 100.0, 120.0, 30.0));
        assert_eq!(translated_pw[1], DesktopCuaRect::new(-50.0, 200.0, 120.0, 30.0));

        let translated_ann =
            translate_annotations_for_crop(&cached_ann, win_phys, captured_phys, 1.0);
        assert_eq!(
            translated_ann[0],
            ("@u1".to_string(), DesktopCuaRect::new(300.0, 50.0, 80.0, 30.0))
        );

        let captured_logical = physical_rect_to_logical(captured_phys, 1.0);
        assert_eq!(captured_logical, DesktopCuaRect::new(0.0, 0.0, 700.0, 600.0));

        // Fill cropped 700x600 bitmap with bright green secret pixels.
        let cropped_img = RgbaImage::from_pixel(700, 600, Rgba([0, 255, 0, 255]));
        let encoded = process_and_encode_screenshot(
            cropped_img,
            &captured_logical,
            &translated_pw,
            &translated_ann,
            true,
            DesktopCuaImageFormat::Png,
            85,
            Some(1280),
        )
        .unwrap();

        assert_eq!(encoded.redacted_regions_count, 2);
        assert_eq!(encoded.image_size_px.width, 700);
        assert_eq!(encoded.image_size_px.height, 600);

        let decoded_bytes = BASE64_STANDARD.decode(&encoded.base64).unwrap();
        let decoded = image::load_from_memory(&decoded_bytes).unwrap().to_rgba8();

        // Screen x=50..170, y=100..130 MUST be redacted (zero green leakage).
        for y in 100..130 {
            for x in 50..170 {
                assert_ne!(
                    *decoded.get_pixel(x, y),
                    Rgba([0, 255, 0, 255]),
                    "secret leaked at ({x},{y})"
                );
            }
        }
        // Uncropped bug would have shifted this box right to x=150..270; verify x=200 is untouched!
        assert_eq!(*decoded.get_pixel(200, 115), Rgba([0, 255, 0, 255]));

        // Partially off-screen password rect visible part x=0..70, y=200..230 MUST be redacted.
        for y in 200..230 {
            for x in 0..70 {
                assert_ne!(
                    *decoded.get_pixel(x, y),
                    Rgba([0, 255, 0, 255]),
                    "clipped secret leaked at ({x},{y})"
                );
            }
        }
        assert_eq!(*decoded.get_pixel(100, 215), Rgba([0, 255, 0, 255]));

        // Verify image_px click at (340, 65) (center of @u1 on cropped image) maps to exact
        // physical screen coordinate (340, 65) = window_x(-100) + 440!
        let click_pt = DesktopCuaPoint {
            x: 340.0,
            y: 65.0,
            space: DesktopCuaPointSpace::ImagePx,
            screenshot_id: Some("shot_crop".to_string()),
        };
        let (phys_x, phys_y) = map_point_from_logical_bounds(
            &click_pt,
            &captured_logical,
            1.0,
            Some(encoded.image_size_px),
        )
        .unwrap();
        assert!((phys_x - 340.0).abs() < 1e-6);
        assert!((phys_y - 65.0).abs() < 1e-6);
    }

    #[test]
    fn enforces_4mib_ceiling_with_adaptive_jpeg_quality_step_down_and_png_error() {
        let img = noisy_rgba_image(512, 512);
        let logical = DesktopCuaRect::new(0.0, 0.0, 512.0, 512.0);

        // Measure high-quality (95) vs low-quality (30) JPEG sizes on the same noisy image.
        let high_q = process_and_encode_screenshot_with_limit(
            img.clone(),
            &logical,
            &[],
            &[],
            false,
            DesktopCuaImageFormat::Jpeg,
            95,
            Some(512),
            MAX_SCREENSHOT_PAYLOAD_BYTES,
        )
        .unwrap();
        let low_q = process_and_encode_screenshot_with_limit(
            img.clone(),
            &logical,
            &[],
            &[],
            false,
            DesktopCuaImageFormat::Jpeg,
            30,
            Some(512),
            MAX_SCREENSHOT_PAYLOAD_BYTES,
        )
        .unwrap();
        assert!(
            high_q.byte_size > low_q.byte_size,
            "expected q=95 ({}) > q=30 ({})",
            high_q.byte_size,
            low_q.byte_size
        );

        // Set a budget strictly below q=95 size and above q=30 size -> adaptive step-down succeeds!
        let mid_budget = (high_q.byte_size + low_q.byte_size) / 2;
        let stepped = process_and_encode_screenshot_with_limit(
            img.clone(),
            &logical,
            &[],
            &[],
            false,
            DesktopCuaImageFormat::Jpeg,
            95,
            Some(512),
            mid_budget,
        )
        .expect("adaptive JPEG quality step-down should fit under mid_budget");
        assert!(stepped.byte_size <= mid_budget);
        assert!(stepped.byte_size < high_q.byte_size);

        // Impossibly tiny budget fails cleanly for both JPEG and PNG.
        let jpeg_err = process_and_encode_screenshot_with_limit(
            img.clone(),
            &logical,
            &[],
            &[],
            false,
            DesktopCuaImageFormat::Jpeg,
            95,
            Some(512),
            128,
        )
        .unwrap_err();
        assert!(jpeg_err.message.contains("4 MiB limit"));

        let png_err = process_and_encode_screenshot_with_limit(
            img,
            &logical,
            &[],
            &[],
            false,
            DesktopCuaImageFormat::Png,
            95,
            Some(512),
            1024,
        )
        .unwrap_err();
        assert!(png_err.message.contains("4 MiB limit"));
    }

    #[test]
    fn crop_redacts_password_before_slicing_maps_image_px_and_preemption_guard_works() {
        let win_logical = DesktopCuaRect::new(100.0, 50.0, 400.0, 200.0);
        let img = RgbaImage::from_pixel(800, 400, Rgba([0, 255, 0, 255]));
        let pw_rect = DesktopCuaRect::new(120.0, 60.0, 80.0, 40.0);
        let crop = DesktopCuaCrop {
            x: 0.25,
            y: 0.25,
            width: 0.5,
            height: 0.5,
            space: DesktopCuaPointSpace::WindowNorm,
            screenshot_id: None,
        };
        let (rel_crop, global_crop) = resolve_crop_rect(&crop, &win_logical, None, None).unwrap();
        assert_eq!(rel_crop, DesktopCuaRect::new(100.0, 50.0, 200.0, 100.0));
        assert_eq!(global_crop, DesktopCuaRect::new(200.0, 100.0, 200.0, 100.0));

        let encoded = process_and_encode_screenshot_with_options(
            img,
            &win_logical,
            &[pw_rect],
            &[],
            false,
            DesktopCuaImageFormat::Png,
            90,
            Some(1280),
            Some(&rel_crop),
            false,
            MAX_SCREENSHOT_PAYLOAD_BYTES,
        )
        .unwrap();
        assert_eq!(encoded.image_size_px, DesktopCuaImageSize { width: 400, height: 200 });

        let decoded_bytes = BASE64_STANDARD.decode(&encoded.base64).unwrap();
        let decoded = image::load_from_memory(&decoded_bytes).unwrap().to_rgba8();
        assert_eq!(*decoded.get_pixel(5, 5), Rgba([0, 255, 0, 255]));
        assert_ne!(*decoded.get_pixel(60, 40), Rgba([0, 255, 0, 255]));

        let pt = DesktopCuaPoint {
            x: 200.0,
            y: 100.0,
            space: DesktopCuaPointSpace::ImagePx,
            screenshot_id: Some("shot_crop".to_string()),
        };
        let (px, py) = map_point_with_crop_from_logical_bounds(
            &pt,
            &win_logical,
            Some(&global_crop),
            2.0,
            Some(encoded.image_size_px),
        )
        .unwrap();
        assert!((px - 600.0).abs() < 1e-6);
        assert!((py - 300.0).abs() < 1e-6);

        // Noisy image compacts <= 512 KiB when inline_image = true
        let noisy = noisy_rgba_image(1400, 1000);
        let compacted = process_and_encode_screenshot_with_options(
            noisy,
            &DesktopCuaRect::new(0.0, 0.0, 1400.0, 1000.0),
            &[],
            &[],
            false,
            DesktopCuaImageFormat::Jpeg,
            95,
            Some(1400),
            None,
            true,
            MAX_SCREENSHOT_PAYLOAD_BYTES,
        )
        .unwrap();
        assert!(compacted.byte_size <= INLINE_IMAGE_MAX_BYTES);

        // Preemption guard verifies deadband + Escape
        let mut guard = crate::router::HumanInputPreemptionGuard::new();
        guard.arm(Some((100, 100)), Some(12.0));
        guard.record_synthetic(Some((500, 500)));
        guard.observe_poll(Some((504, 504)), false, 2000);
        assert!(!guard.status(true).preempted);
        guard.observe_poll(Some((504, 504)), true, 2100);
        assert!(guard.status(true).preempted);
        assert_eq!(
            guard.assert_not_preempted(Some("win_1")).unwrap_err().error_code,
            Some(DesktopCuaErrorCode::HumanInputPreempted)
        );
    }
}
