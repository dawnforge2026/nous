pub use nous_cua_core::imaging::*;

use crate::protocol::DesktopCuaRect;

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{DesktopCuaImageFormat, DesktopCuaPoint, DesktopCuaPointSpace};
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use base64::Engine;
    use image::{Rgba, RgbaImage};

    #[test]
    fn offscreen_root_crop_aligns_password_redaction_annotations_and_image_px_clicks() {
        let win_phys = (-100, 0, 800, 600);
        let root_size = (1920, 1080);
        let captured_phys = compute_root_crop_rect(win_phys, root_size).expect("visible crop");
        assert_eq!(captured_phys, (0, 0, 700, 600));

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

        for y in 100..130 {
            for x in 50..170 {
                assert_ne!(
                    *decoded.get_pixel(x, y),
                    Rgba([0, 255, 0, 255]),
                    "secret leaked at ({x},{y})"
                );
            }
        }
        assert_eq!(*decoded.get_pixel(200, 115), Rgba([0, 255, 0, 255]));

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
}
