use crate::cache::{
    collect_annotation_targets, collect_password_rects, compute_tree_diff, count_nodes,
    redact_password_nodes, CachedNode, CachedScreenshotGeometry, NodeHandle, SnapshotCache,
};
use crate::imaging::{
    map_point_with_crop_from_logical_bounds, process_and_encode_screenshot_with_options,
    resolve_crop_rect, MAX_SCREENSHOT_PAYLOAD_BYTES,
};
use crate::policy::{
    canonical_executable_basename, classify_sensitive_category, is_hard_denylisted,
    is_hard_denylisted_app_id, normalize_app_id,
};
use crate::protocol::{
    DesktopCuaA11yNode, DesktopCuaActionName, DesktopCuaActionParams, DesktopCuaActionResult,
    DesktopCuaAppsParams, DesktopCuaAppsResult, DesktopCuaCapabilities,
    DesktopCuaCapabilitiesParams, DesktopCuaErrorCode, DesktopCuaInputMonitorParams,
    DesktopCuaInputMonitorReason, DesktopCuaInputMonitorResult, DesktopCuaPingResult,
    DesktopCuaRect, DesktopCuaScreenshotParams, DesktopCuaScreenshotResult,
    DesktopCuaSensitiveCategory, DesktopCuaShutdownResult, DesktopCuaSnapshotParams,
    DesktopCuaSnapshotResult, DesktopCuaTreeDiff, DesktopCuaVerifiedAppIdentity,
    DesktopCuaWindowInfo, DesktopCuaWindowsParams, DesktopCuaWindowsResult, HelperError,
    JsonRpcRequest, JsonRpcResponse, HELPER_VERSION, JSONRPC_INVALID_PARAMS,
    JSONRPC_INVALID_REQUEST, JSONRPC_METHOD_NOT_FOUND, JSONRPC_PARSE_ERROR,
};
use image::RgbaImage;
use serde_json::Value;
use std::collections::HashMap;
use std::time::Instant;

/// Raw snapshot payload returned by a platform driver before `Router` applies redaction,
/// deterministic `@uN` ref assignment, LRU caching, and `treeDiff` computation.
#[derive(Debug, Clone)]
pub struct SnapshotCapture<H: NodeHandle = Vec<i32>> {
    pub snapshot_id: Option<String>,
    pub tree: Vec<DesktopCuaA11yNode>,
    pub native_handles: HashMap<String, H>,
    pub precomputed_diff: Option<DesktopCuaTreeDiff>,
}

/// Raw bitmap capture payload returned by a platform driver before `Router` paints opaque
/// `[REDACTED]` masks, optional `@uN` boxes, resizes, and encodes JPEG/PNG.
#[derive(Debug)]
pub struct RawScreenshotCapture {
    pub screenshot_id: Option<String>,
    pub window_id: Option<String>,
    pub app: Option<DesktopCuaVerifiedAppIdentity>,
    pub image: RgbaImage,
    pub window_bounds_logical: DesktopCuaRect,
    pub dpi_scale: f64,
    /// Window-local logical rects for password fields and overlapping denylisted windows.
    pub redaction_rects: Vec<DesktopCuaRect>,
    /// Window-local logical `(ref_id, bounds)` targets for optional annotation.
    pub annotations: Vec<(String, DesktopCuaRect)>,
    pub border_shown: Option<bool>,
    pub capture_backend: Option<String>,
}

#[derive(Debug)]
pub enum ScreenshotCapture {
    Raw(RawScreenshotCapture),
    Encoded(DesktopCuaScreenshotResult),
}

/// Live element properties returned when re-verifying a cached `@uN` reference before action.
#[derive(Debug, Clone)]
pub struct LiveElementProbe {
    pub role: String,
    pub bounds: Option<DesktopCuaRect>,
    pub is_password: bool,
}

/// Resolved physical target coordinates computed from `image_px` / `window_norm`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ResolvedPoint {
    pub physical_x: f64,
    pub physical_y: f64,
}

/// Platform backend abstraction invoked by `Router` after all cross-platform security guards
/// (hard-denylist, elevation/UIPI check, password field blocking, stale ref validation) pass.
pub trait DesktopCuaDriver {
    type NodeHandle: NodeHandle;

    fn capabilities(
        &mut self,
        params: &DesktopCuaCapabilitiesParams,
    ) -> Result<DesktopCuaCapabilities, HelperError>;

    /// Verifies that the interactive desktop session is active (not locked, disconnected,
    /// Session 0, or on a secure desktop).
    fn check_session_ready(&mut self, window_id: Option<&str>) -> Result<(), HelperError> {
        let _ = window_id;
        Ok(())
    }

    /// Returns `true` when privilege / integrity isolation blocks input to `window`
    /// (e.g., Windows UIPI `target_il > self_il` or Linux elevated target).
    fn is_elevation_blocked(&mut self, window: &DesktopCuaWindowInfo) -> bool {
        window.elevated || window.app.elevated == Some(true)
    }

    fn elevation_blocked_message(&self) -> &'static str {
        "Target window runs at a higher privilege level."
    }

    fn list_apps(
        &mut self,
        params: &DesktopCuaAppsParams,
    ) -> Result<DesktopCuaAppsResult, HelperError>;

    fn list_windows(
        &mut self,
        params: &DesktopCuaWindowsParams,
    ) -> Result<DesktopCuaWindowsResult, HelperError>;

    fn get_window(&mut self, window_id: &str) -> Result<DesktopCuaWindowInfo, HelperError>;

    fn capture_snapshot(
        &mut self,
        window: &DesktopCuaWindowInfo,
        params: &DesktopCuaSnapshotParams,
    ) -> Result<SnapshotCapture<Self::NodeHandle>, HelperError>;

    fn capture_screenshot(
        &mut self,
        window: Option<&DesktopCuaWindowInfo>,
        params: &DesktopCuaScreenshotParams,
        cached_password_rects: &[DesktopCuaRect],
        cached_annotations: &[(String, DesktopCuaRect)],
    ) -> Result<ScreenshotCapture, HelperError>;

    /// Optional live accessibility probe for an existing cached `@uN` node to validate role & bounds drift.
    fn probe_element(
        &mut self,
        _window: &DesktopCuaWindowInfo,
        _cached: &CachedNode<Self::NodeHandle>,
    ) -> Result<Option<LiveElementProbe>, HelperError> {
        Ok(None)
    }

    fn execute_action(
        &mut self,
        window: Option<&DesktopCuaWindowInfo>,
        params: &DesktopCuaActionParams,
        target: Option<&CachedNode<Self::NodeHandle>>,
        resolved_point: Option<ResolvedPoint>,
        resolved_to_point: Option<ResolvedPoint>,
    ) -> Result<DesktopCuaActionResult, HelperError>;

    fn input_monitor(
        &mut self,
        _params: &DesktopCuaInputMonitorParams,
    ) -> Result<DesktopCuaInputMonitorResult, HelperError> {
        Ok(DesktopCuaInputMonitorResult {
            supported: false,
            armed: false,
            preempted: false,
            reason: None,
            timestamp_ms: None,
        })
    }

    fn shutdown(&mut self) {}
}

/// Pure cross-platform human-input preemption tracker for mouse deadband + Escape detection
/// (with optional OS tick filtering for Windows `GetLastInputInfo`).
#[derive(Debug, Clone)]
pub struct HumanInputPreemptionGuard {
    armed: bool,
    deadband_px: f64,
    anchor_cursor: Option<(i32, i32)>,
    last_injected_tick: u32,
    preempted: bool,
    reason: Option<DesktopCuaInputMonitorReason>,
    timestamp_ms: Option<u64>,
}

impl Default for HumanInputPreemptionGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl HumanInputPreemptionGuard {
    pub const DEFAULT_DEADBAND_PX: f64 = 12.0;

    pub fn new() -> Self {
        Self {
            armed: false,
            deadband_px: Self::DEFAULT_DEADBAND_PX,
            anchor_cursor: None,
            last_injected_tick: 0,
            preempted: false,
            reason: None,
            timestamp_ms: None,
        }
    }

    pub fn is_armed(&self) -> bool {
        self.armed
    }

    pub fn arm(
        &mut self,
        cursor: Option<(i32, i32)>,
        tick_ms: Option<u32>,
        deadband_px: Option<f64>,
    ) {
        self.armed = true;
        self.deadband_px = deadband_px.unwrap_or(Self::DEFAULT_DEADBAND_PX).max(0.0);
        self.anchor_cursor = cursor;
        self.last_injected_tick = tick_ms.unwrap_or(0);
        self.preempted = false;
        self.reason = None;
        self.timestamp_ms = None;
    }

    pub fn disarm(&mut self) {
        self.armed = false;
        self.preempted = false;
        self.reason = None;
        self.timestamp_ms = None;
        self.anchor_cursor = None;
    }

    pub fn record_synthetic(&mut self, cursor: Option<(i32, i32)>, tick_ms: Option<u32>) {
        if let Some(t) = tick_ms {
            self.last_injected_tick = t;
        }
        if let Some(pt) = cursor {
            self.anchor_cursor = Some(pt);
        }
    }

    pub fn observe_poll(
        &mut self,
        cursor: Option<(i32, i32)>,
        last_input_tick: Option<u32>,
        escape_pressed: bool,
        now_epoch_ms: u64,
    ) {
        if !self.armed || self.preempted {
            return;
        }
        if escape_pressed {
            self.preempted = true;
            self.reason = Some(DesktopCuaInputMonitorReason::EscapeKey);
            self.timestamp_ms = Some(now_epoch_ms);
            return;
        }
        if let Some(cur) = cursor {
            if let Some(anchor) = self.anchor_cursor {
                let dist = (f64::from(cur.0 - anchor.0)).hypot(f64::from(cur.1 - anchor.1));
                let input_newer = last_input_tick
                    .map(|t| {
                        let delta = t.wrapping_sub(self.last_injected_tick);
                        delta > 40 && delta < 0x8000_0000
                    })
                    .unwrap_or(true);
                if dist > self.deadband_px && input_newer {
                    self.preempted = true;
                    self.reason = Some(DesktopCuaInputMonitorReason::MouseMove);
                    self.timestamp_ms = Some(now_epoch_ms);
                }
            } else {
                self.anchor_cursor = Some(cur);
            }
        }
    }

    pub fn status(&self, supported: bool) -> DesktopCuaInputMonitorResult {
        DesktopCuaInputMonitorResult {
            supported,
            armed: self.armed,
            preempted: self.preempted,
            reason: self.reason,
            timestamp_ms: self.timestamp_ms,
        }
    }

    pub fn assert_not_preempted(&self, window_id: Option<&str>) -> Result<(), HelperError> {
        if self.armed && self.preempted {
            let reason_str = match self.reason {
                Some(DesktopCuaInputMonitorReason::EscapeKey) => "escape_key",
                Some(DesktopCuaInputMonitorReason::MouseClick) => "mouse_click",
                Some(DesktopCuaInputMonitorReason::MouseMove) => "mouse_move",
                _ => "physical_input",
            };
            let mut err = HelperError::cua(
                DesktopCuaErrorCode::HumanInputPreempted,
                format!(
                    "Desktop CUA preempted by physical human input ({reason_str}); pausing automation."
                ),
            )
            .with_detail(reason_str);
            if let Some(wid) = window_id {
                err = err.with_window_id(wid);
            }
            return Err(err);
        }
        Ok(())
    }
}

pub struct Router<D: DesktopCuaDriver> {
    driver: D,
    cache: SnapshotCache<D::NodeHandle>,
    should_exit: bool,
}

impl<D: DesktopCuaDriver> Router<D> {
    pub fn new(driver: D) -> Self {
        Self {
            driver,
            cache: SnapshotCache::default(),
            should_exit: false,
        }
    }

    pub fn with_cache(driver: D, cache: SnapshotCache<D::NodeHandle>) -> Self {
        Self {
            driver,
            cache,
            should_exit: false,
        }
    }

    pub fn should_exit(&self) -> bool {
        self.should_exit
    }

    pub fn driver_mut(&mut self) -> &mut D {
        &mut self.driver
    }

    pub fn cache(&self) -> &SnapshotCache<D::NodeHandle> {
        &self.cache
    }

    /// Processes a single NDJSON line and returns a serialized JSON-RPC 2.0 response line.
    pub fn handle_line(&mut self, line: &str) -> String {
        let response = match serde_json::from_str::<JsonRpcRequest>(line) {
            Ok(req) => self.handle_request(req),
            Err(err) => {
                let parsed_val = serde_json::from_str::<Value>(line).ok();
                let code = if parsed_val.is_some() {
                    JSONRPC_INVALID_REQUEST
                } else {
                    JSONRPC_PARSE_ERROR
                };
                let id = parsed_val
                    .as_ref()
                    .and_then(|v| v.get("id"))
                    .and_then(|id_val| serde_json::from_value(id_val.clone()).ok());
                JsonRpcResponse::err(
                    id,
                    HelperError::rpc(code, format!("Invalid JSON-RPC request: {err}"))
                        .to_jsonrpc_error(),
                )
            }
        };

        serde_json::to_string(&response).unwrap_or_else(|_| {
            r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Failed to serialize response"}}"#
                .to_string()
        })
    }

    pub fn handle_request(&mut self, req: JsonRpcRequest) -> JsonRpcResponse {
        if req.jsonrpc != "2.0" {
            return JsonRpcResponse::err(
                Some(req.id),
                HelperError::rpc(JSONRPC_INVALID_REQUEST, "jsonrpc field must be \"2.0\"")
                    .to_jsonrpc_error(),
            );
        }

        let id = req.id.clone();
        match self.dispatch(&req.method, req.params) {
            Ok(result) => JsonRpcResponse::ok(id, result),
            Err(err) => JsonRpcResponse::err(Some(id), err.to_jsonrpc_error()),
        }
    }

    fn dispatch(&mut self, method: &str, raw_params: Value) -> Result<Value, HelperError> {
        let params_obj = if raw_params.is_null() {
            Value::Object(serde_json::Map::new())
        } else {
            raw_params
        };

        match method {
            "capabilities" => {
                let params: DesktopCuaCapabilitiesParams = parse_params(params_obj)?;
                let caps = self.driver.capabilities(&params)?;
                to_json_value(caps)
            }
            "apps" | "list_apps" => {
                let params: DesktopCuaAppsParams = parse_params(params_obj)?;
                let mut res = self.driver.list_apps(&params)?;
                for app_info in &mut res.apps {
                    if app_info.app.sensitive_category.is_none() {
                        app_info.app.sensitive_category =
                            Some(classify_sensitive_category(&app_info.app));
                    }
                }
                to_json_value(res)
            }
            "windows" | "list_windows" => {
                let params: DesktopCuaWindowsParams = parse_params(params_obj)?;
                let mut res = self.driver.list_windows(&params)?;
                let filter_app = params.app_id.as_deref().map(normalize_app_id);
                res.windows.retain(|win| {
                    if !params.include_minimized && win.minimized {
                        return false;
                    }
                    if let Some(ref wanted) = filter_app {
                        return matches_window_app_filter(win, wanted);
                    }
                    true
                });
                for win in &mut res.windows {
                    if win.app.sensitive_category.is_none() {
                        win.app.sensitive_category = Some(classify_sensitive_category(&win.app));
                    }
                }
                to_json_value(res)
            }
            "snapshot" => {
                let params: DesktopCuaSnapshotParams = parse_params(params_obj)?;
                let res = self.handle_snapshot(params)?;
                to_json_value(res)
            }
            "screenshot" => {
                let params: DesktopCuaScreenshotParams = parse_params(params_obj)?;
                let res = self.handle_screenshot(params)?;
                to_json_value(res)
            }
            "action" => {
                let params: DesktopCuaActionParams = parse_params(params_obj)?;
                let res = self.handle_action(params)?;
                to_json_value(res)
            }
            "input_monitor" => {
                let params: DesktopCuaInputMonitorParams = parse_params(params_obj)?;
                let res = self.driver.input_monitor(&params)?;
                to_json_value(res)
            }
            "shutdown" => {
                self.driver.shutdown();
                self.should_exit = true;
                to_json_value(DesktopCuaShutdownResult { ok: true })
            }
            "ping" => to_json_value(DesktopCuaPingResult {
                ok: true,
                version: Some(HELPER_VERSION.to_string()),
                pid: Some(std::process::id()),
            }),
            "auth" => to_json_value(DesktopCuaShutdownResult { ok: true }),
            _ => Err(HelperError::rpc(
                JSONRPC_METHOD_NOT_FOUND,
                format!("Unknown method: {method}"),
            )),
        }
    }

    fn handle_snapshot(
        &mut self,
        params: DesktopCuaSnapshotParams,
    ) -> Result<DesktopCuaSnapshotResult, HelperError> {
        self.driver.check_session_ready(Some(&params.window_id))?;
        let window = self.driver.get_window(&params.window_id)?;

        if is_hard_denylisted(&window.app) {
            return Err(HelperError::cua(
                DesktopCuaErrorCode::AppDenylisted,
                "Target application is blocked by the immutable desktop CUA security denylist.",
            )
            .with_window_id(&window.window_id)
            .with_app_id(&window.app.app_id));
        }

        let now = Instant::now();
        let prev_snapshot = if params.delta {
            self.cache
                .get_snapshot(&window.window_id, params.base_snapshot_id.as_deref(), now)
                .map(|snap| (snap.snapshot_id.clone(), snap.tree.clone()))
        } else {
            None
        };

        let capture = self.driver.capture_snapshot(&window, &params)?;
        let mut tree = capture.tree;

        let resolved_handles =
            self.cache
                .assign_refs(&window.window_id, &mut tree, &capture.native_handles, now);

        let redacted_password_count = redact_password_nodes(&mut tree);
        let node_count = count_nodes(&tree);

        let diff = if let Some(precomputed) = capture.precomputed_diff {
            Some(precomputed)
        } else if params.delta {
            prev_snapshot.map(|(base_id, prev_tree)| compute_tree_diff(&base_id, &prev_tree, &tree))
        } else {
            None
        };

        let snapshot_id = capture
            .snapshot_id
            .unwrap_or_else(|| self.cache.next_snapshot_id());

        let mut app = window.app.clone();
        if app.sensitive_category.is_none() {
            app.sensitive_category = Some(classify_sensitive_category(&app));
        }

        self.cache.store_snapshot(
            snapshot_id.clone(),
            window.window_id.clone(),
            window.pid,
            window.process_start_time_ms.or(window.app.process_start_time_ms),
            window.bounds,
            window.dpi_scale,
            tree.clone(),
            resolved_handles,
            now,
        );

        Ok(DesktopCuaSnapshotResult {
            snapshot_id,
            window_id: window.window_id,
            app,
            bounds: window.bounds,
            dpi_scale: window.dpi_scale,
            tree,
            diff,
            redacted_password_count,
            node_count,
        })
    }

    fn handle_screenshot(
        &mut self,
        params: DesktopCuaScreenshotParams,
    ) -> Result<DesktopCuaScreenshotResult, HelperError> {
        self.driver.check_session_ready(params.window_id.as_deref())?;

        let window = if let Some(ref wid) = params.window_id {
            let win = self.driver.get_window(wid)?;
            if is_hard_denylisted(&win.app) {
                return Err(HelperError::cua(
                    DesktopCuaErrorCode::AppDenylisted,
                    "Target application is blocked by the immutable desktop CUA security denylist.",
                )
                .with_window_id(&win.window_id)
                .with_app_id(&win.app.app_id));
            }
            if !params.full_screen && win.minimized {
                return Err(HelperError::cua(
                    DesktopCuaErrorCode::WindowMinimized,
                    "Target window is minimized and cannot be captured.",
                )
                .with_window_id(&win.window_id));
            }
            Some(win)
        } else if params.full_screen {
            None
        } else {
            return Err(HelperError::rpc(
                JSONRPC_INVALID_PARAMS,
                "screenshot requires windowId (or fullScreen=true)",
            ));
        };

        let now = Instant::now();
        let (cached_pw_rects, cached_annotations) = window
            .as_ref()
            .and_then(|win| self.cache.get_snapshot(&win.window_id, None, now))
            .map(|snap| {
                (
                    collect_password_rects(&snap.tree),
                    collect_annotation_targets(&snap.tree),
                )
            })
            .unwrap_or_default();

        let capture = self.driver.capture_screenshot(
            window.as_ref(),
            &params,
            &cached_pw_rects,
            &cached_annotations,
        )?;

        let result = match capture {
            ScreenshotCapture::Encoded(res) => res,
            ScreenshotCapture::Raw(raw) => {
                let is_cropped = window
                    .as_ref()
                    .map(|w| {
                        (w.bounds.x - raw.window_bounds_logical.x).abs() > 0.5
                            || (w.bounds.y - raw.window_bounds_logical.y).abs() > 0.5
                            || (w.bounds.width - raw.window_bounds_logical.width).abs() > 0.5
                            || (w.bounds.height - raw.window_bounds_logical.height).abs() > 0.5
                    })
                    .unwrap_or(false);

                let mut combined_redactions = raw.redaction_rects;
                if combined_redactions.is_empty()
                    && !cached_pw_rects.is_empty()
                    && !params.full_screen
                    && !is_cropped
                {
                    combined_redactions.extend(cached_pw_rects);
                }

                let annotations =
                    if raw.annotations.is_empty() && !params.full_screen && !is_cropped {
                        cached_annotations
                    } else {
                        raw.annotations
                    };

                let resolved_crop = if let Some(ref crop) = params.crop {
                    let ref_geom = crop
                        .screenshot_id
                        .as_deref()
                        .and_then(|sid| self.cache.get_screenshot_geometry(sid, now))
                        .or_else(|| {
                            window.as_ref().and_then(|w| {
                                self.cache.latest_screenshot_for_window(&w.window_id, now)
                            })
                        });
                    let ref_active = ref_geom
                        .as_ref()
                        .map(|g| g.crop_bounds_logical.unwrap_or(g.window_bounds_logical));
                    let ref_img_size = ref_geom.as_ref().map(|g| g.image_size_px).or(Some(
                        crate::protocol::DesktopCuaImageSize {
                            width: raw.image.width(),
                            height: raw.image.height(),
                        },
                    ));
                    Some(resolve_crop_rect(
                        crop,
                        &raw.window_bounds_logical,
                        ref_active.as_ref(),
                        ref_img_size,
                    )?)
                } else {
                    None
                };

                let encoded = process_and_encode_screenshot_with_options(
                    raw.image,
                    &raw.window_bounds_logical,
                    &combined_redactions,
                    &annotations,
                    params.annotated,
                    params.format,
                    params.quality,
                    params.max_width,
                    resolved_crop.as_ref().map(|(rel, _)| rel),
                    params.inline_image.unwrap_or(true),
                    MAX_SCREENSHOT_PAYLOAD_BYTES,
                )?;

                let screenshot_id = raw
                    .screenshot_id
                    .unwrap_or_else(|| self.cache.next_screenshot_id());

                let resolved_window_id = raw
                    .window_id
                    .or_else(|| window.as_ref().map(|w| w.window_id.clone()))
                    .unwrap_or_else(|| "display_root_0".to_string());

                let mut app = raw
                    .app
                    .or_else(|| window.as_ref().map(|w| w.app.clone()))
                    .unwrap_or(DesktopCuaVerifiedAppIdentity {
                        app_id: "desktop.display".to_string(),
                        pid: 0,
                        process_start_time_ms: None,
                        bundle_id: None,
                        executable_path: None,
                        package_family_name: None,
                        signing_team_id: None,
                        code_sign_valid: None,
                        elevated: Some(false),
                        sensitive_category: Some(DesktopCuaSensitiveCategory::None),
                    });
                if app.sensitive_category.is_none() {
                    app.sensitive_category = Some(classify_sensitive_category(&app));
                }

                DesktopCuaScreenshotResult {
                    screenshot_id,
                    window_id: resolved_window_id,
                    app,
                    mime_type: encoded.mime_type,
                    base64: encoded.base64,
                    byte_size: encoded.byte_size,
                    image_size_px: encoded.image_size_px,
                    window_bounds_logical: raw.window_bounds_logical,
                    crop_bounds_logical: resolved_crop.map(|(_, global)| global),
                    dpi_scale: raw.dpi_scale,
                    redacted_regions_count: encoded.redacted_regions_count,
                    border_shown: raw.border_shown,
                    capture_backend: raw.capture_backend,
                }
            }
        };

        self.cache.store_screenshot_geometry(
            CachedScreenshotGeometry {
                screenshot_id: result.screenshot_id.clone(),
                window_id: result.window_id.clone(),
                window_bounds_logical: result.window_bounds_logical,
                crop_bounds_logical: result.crop_bounds_logical,
                image_size_px: result.image_size_px,
                dpi_scale: result.dpi_scale,
                created_at: now,
            },
            now,
        );

        Ok(result)
    }

    fn handle_action(
        &mut self,
        params: DesktopCuaActionParams,
    ) -> Result<DesktopCuaActionResult, HelperError> {
        self.driver.check_session_ready(params.window_id.as_deref())?;

        if params.action == DesktopCuaActionName::LaunchApp {
            let app_id = params.app_id.as_deref().ok_or_else(|| {
                HelperError::rpc(JSONRPC_INVALID_PARAMS, "launch_app requires appId")
            })?;
            if is_hard_denylisted_app_id(app_id) {
                return Err(HelperError::cua(
                    DesktopCuaErrorCode::AppDenylisted,
                    "Target application is blocked by the immutable desktop CUA security denylist.",
                )
                .with_app_id(app_id));
            }
            return self.driver.execute_action(None, &params, None, None, None);
        }

        let window_id = params.window_id.as_deref().ok_or_else(|| {
            HelperError::rpc(
                JSONRPC_INVALID_PARAMS,
                format!("Action {:?} requires windowId", params.action),
            )
        })?;

        let window = self.driver.get_window(window_id)?;

        // 1. Immutable hard-denylist guard (verified process identity ONLY).
        if is_hard_denylisted(&window.app) {
            return Err(HelperError::cua(
                DesktopCuaErrorCode::AppDenylisted,
                "Target application is blocked by the immutable desktop CUA security denylist.",
            )
            .with_window_id(&window.window_id)
            .with_app_id(&window.app.app_id));
        }

        // 2. Elevation / UIPI privilege guard.
        if self.driver.is_elevation_blocked(&window) {
            let msg = self.driver.elevation_blocked_message();
            return Err(
                HelperError::cua(DesktopCuaErrorCode::ElevationRequired, msg)
                    .with_window_id(&window.window_id),
            );
        }

        let now = Instant::now();

        // 3. Element reference staleness & password field protection.
        let resolved_target = if let Some(target_ref) = params.target.as_deref() {
            let live_pid = window.pid;
            let live_start_ms = window
                .process_start_time_ms
                .or(window.app.process_start_time_ms);

            let pre_node = self.cache.validate_element_ref(
                &window.window_id,
                params.snapshot_id.as_deref(),
                target_ref,
                live_pid,
                live_start_ms,
                None,
                now,
            )?;

            if pre_node.is_password && params.action.is_text_input() {
                return Err(HelperError::cua(
                    DesktopCuaErrorCode::PasswordFieldBlocked,
                    "Typing into secure/password fields via desktop CUA is blocked.",
                )
                .with_window_id(&window.window_id)
                .with_target(target_ref));
            }

            if let Some(live_probe) = self.driver.probe_element(&window, &pre_node)? {
                if live_probe.is_password && params.action.is_text_input() {
                    return Err(HelperError::cua(
                        DesktopCuaErrorCode::PasswordFieldBlocked,
                        "Typing into secure/password fields via desktop CUA is blocked.",
                    )
                    .with_window_id(&window.window_id)
                    .with_target(target_ref));
                }

                let verified = self.cache.validate_element_ref(
                    &window.window_id,
                    params.snapshot_id.as_deref(),
                    target_ref,
                    live_pid,
                    live_start_ms,
                    Some((live_probe.role.as_str(), live_probe.bounds)),
                    now,
                )?;
                Some(verified)
            } else {
                Some(pre_node)
            }
        } else {
            None
        };

        // 4. Coordinate point mapping (`image_px` / `window_norm` -> physical screen pixels).
        let resolve_pt = |pt: &crate::protocol::DesktopCuaPoint,
                          cache: &mut SnapshotCache<D::NodeHandle>|
         -> Result<ResolvedPoint, HelperError> {
            let geom = pt
                .screenshot_id
                .as_deref()
                .and_then(|sid| cache.get_screenshot_geometry(sid, now))
                .or_else(|| cache.latest_screenshot_for_window(&window.window_id, now));

            let (logical_bounds, crop_bounds, dpi_scale, image_size) = if let Some(g) = geom {
                (
                    g.window_bounds_logical,
                    g.crop_bounds_logical,
                    g.dpi_scale,
                    Some(g.image_size_px),
                )
            } else {
                (window.bounds, None, window.dpi_scale, None)
            };

            let (physical_x, physical_y) = map_point_with_crop_from_logical_bounds(
                pt,
                &logical_bounds,
                crop_bounds.as_ref(),
                dpi_scale,
                image_size,
            )?;
            Ok(ResolvedPoint {
                physical_x,
                physical_y,
            })
        };

        let resolved_point = if let Some(point) = params.point.as_ref() {
            Some(resolve_pt(point, &mut self.cache)?)
        } else {
            None
        };

        let resolved_to_point = if let Some(to_point) = params.to_point.as_ref() {
            Some(resolve_pt(to_point, &mut self.cache)?)
        } else {
            None
        };

        let action_result = self.driver.execute_action(
            Some(&window),
            &params,
            resolved_target.as_ref(),
            resolved_point,
            resolved_to_point,
        );

        match action_result {
            Ok(mut res) => {
                if res.window_id.is_none() {
                    res.window_id = Some(window.window_id);
                }
                Ok(res)
            }
            Err(mut err) => {
                if params.action.is_text_input() {
                    if let Some(secret_text) = params.text.as_deref() {
                        if !secret_text.is_empty() {
                            if err.message.contains(secret_text) {
                                err.message = "Desktop text input failed.".to_string();
                            }
                            if let Some(ref d) = err.detail {
                                if d.contains(secret_text) {
                                    err.detail = None;
                                }
                            }
                        }
                    }
                }
                Err(err)
            }
        }
    }
}

fn matches_window_app_filter(win: &DesktopCuaWindowInfo, wanted_norm: &str) -> bool {
    if normalize_app_id(&win.app.app_id) == wanted_norm {
        return true;
    }
    if let Some(bundle) = win.app.bundle_id.as_deref() {
        if normalize_app_id(bundle) == wanted_norm {
            return true;
        }
    }
    if let Some(exe) = win.app.executable_path.as_deref() {
        if normalize_app_id(exe) == wanted_norm {
            return true;
        }
        if let Some(base) = canonical_executable_basename(exe) {
            if base == wanted_norm {
                return true;
            }
        }
    }
    if let Some(pfn) = win.app.package_family_name.as_deref() {
        if normalize_app_id(pfn) == wanted_norm {
            return true;
        }
    }
    false
}

fn parse_params<T: serde::de::DeserializeOwned>(val: Value) -> Result<T, HelperError> {
    serde_json::from_value(val)
        .map_err(|err| HelperError::rpc(JSONRPC_INVALID_PARAMS, format!("Invalid params: {err}")))
}

fn to_json_value<T: serde::Serialize>(val: T) -> Result<Value, HelperError> {
    serde_json::to_value(val)
        .map_err(|err| HelperError::rpc(-32603, format!("Serialization failed: {err}")))
}

/// Checks if a window info matches `DesktopCuaSensitiveCategory::PasswordManager` or `SecurityAgent`.
pub fn is_sensitive_redaction_window(win: &DesktopCuaWindowInfo) -> bool {
    is_hard_denylisted(&win.app)
        || matches!(
            win.app
                .sensitive_category
                .unwrap_or_else(|| classify_sensitive_category(&win.app)),
            DesktopCuaSensitiveCategory::PasswordManager
                | DesktopCuaSensitiveCategory::SecurityAgent
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{DesktopCuaActionTier, DesktopCuaAppInfo, DesktopCuaProvider};
    use image::Rgba;

    struct MockDriver {
        windows: HashMap<String, DesktopCuaWindowInfo>,
        last_point: Option<ResolvedPoint>,
        last_to_point: Option<ResolvedPoint>,
        last_fullscreen: bool,
    }

    impl MockDriver {
        fn new() -> Self {
            let mut windows = HashMap::new();
            windows.insert(
                "win_1".to_string(),
                DesktopCuaWindowInfo {
                    window_id: "win_1".to_string(),
                    pid: 42,
                    process_start_time_ms: Some(1000),
                    title: "Editor".to_string(),
                    app: DesktopCuaVerifiedAppIdentity {
                        app_id: "editor".to_string(),
                        pid: 42,
                        process_start_time_ms: Some(1000),
                        bundle_id: None,
                        executable_path: Some("/usr/bin/editor".to_string()),
                        package_family_name: None,
                        signing_team_id: None,
                        code_sign_valid: None,
                        elevated: Some(false),
                        sensitive_category: None,
                    },
                    bounds: DesktopCuaRect::new(100.0, 200.0, 800.0, 600.0),
                    dpi_scale: 1.5,
                    minimized: false,
                    focused: true,
                    elevated: false,
                },
            );
            windows.insert(
                "win_vault".to_string(),
                DesktopCuaWindowInfo {
                    window_id: "win_vault".to_string(),
                    pid: 99,
                    process_start_time_ms: Some(2000),
                    title: "Harmless Title".to_string(),
                    app: DesktopCuaVerifiedAppIdentity {
                        app_id: "1password".to_string(),
                        pid: 99,
                        process_start_time_ms: Some(2000),
                        bundle_id: None,
                        executable_path: Some("/usr/bin/1password".to_string()),
                        package_family_name: None,
                        signing_team_id: None,
                        code_sign_valid: None,
                        elevated: Some(false),
                        sensitive_category: None,
                    },
                    bounds: DesktopCuaRect::new(0.0, 0.0, 400.0, 400.0),
                    dpi_scale: 1.0,
                    minimized: false,
                    focused: false,
                    elevated: false,
                },
            );
            Self {
                windows,
                last_point: None,
                last_to_point: None,
                last_fullscreen: false,
            }
        }
    }

    impl DesktopCuaDriver for MockDriver {
        type NodeHandle = Vec<i32>;

        fn capabilities(
            &mut self,
            _params: &DesktopCuaCapabilitiesParams,
        ) -> Result<DesktopCuaCapabilities, HelperError> {
            Ok(DesktopCuaCapabilities {
                available: true,
                provider: DesktopCuaProvider::LinuxAtspi,
                background_input: true,
                helper_version: Some(HELPER_VERSION.to_string()),
                responsible_process: Some("mock-helper".to_string()),
                session_state: None,
                permissions: None,
                unavailable_reason: None,
            })
        }

        fn list_apps(
            &mut self,
            _params: &DesktopCuaAppsParams,
        ) -> Result<DesktopCuaAppsResult, HelperError> {
            Ok(DesktopCuaAppsResult {
                apps: vec![DesktopCuaAppInfo {
                    app: self.windows.get("win_1").unwrap().app.clone(),
                    name: "Editor".to_string(),
                    active: true,
                    window_count: 1,
                }],
            })
        }

        fn list_windows(
            &mut self,
            _params: &DesktopCuaWindowsParams,
        ) -> Result<DesktopCuaWindowsResult, HelperError> {
            Ok(DesktopCuaWindowsResult {
                windows: self.windows.values().cloned().collect(),
            })
        }

        fn get_window(&mut self, window_id: &str) -> Result<DesktopCuaWindowInfo, HelperError> {
            self.windows.get(window_id).cloned().ok_or_else(|| {
                HelperError::cua(DesktopCuaErrorCode::WindowNotFound, "not found")
                    .with_window_id(window_id)
            })
        }

        fn capture_snapshot(
            &mut self,
            _window: &DesktopCuaWindowInfo,
            _params: &DesktopCuaSnapshotParams,
        ) -> Result<SnapshotCapture<Self::NodeHandle>, HelperError> {
            Ok(SnapshotCapture {
                snapshot_id: None,
                tree: vec![DesktopCuaA11yNode {
                    ref_id: String::new(),
                    role: "password_field".to_string(),
                    name: Some("Secret".to_string()),
                    value: Some("top-secret".to_string()),
                    description: None,
                    bounds: Some(DesktopCuaRect::new(10.0, 10.0, 200.0, 30.0)),
                    enabled: Some(true),
                    focused: Some(true),
                    is_password: Some(true),
                    interactive: Some(true),
                    actions: None,
                    children: None,
                }],
                native_handles: HashMap::new(),
                precomputed_diff: None,
            })
        }

        fn capture_screenshot(
            &mut self,
            window: Option<&DesktopCuaWindowInfo>,
            params: &DesktopCuaScreenshotParams,
            _cached_password_rects: &[DesktopCuaRect],
            _cached_annotations: &[(String, DesktopCuaRect)],
        ) -> Result<ScreenshotCapture, HelperError> {
            self.last_fullscreen = window.is_none() && params.full_screen;
            Ok(ScreenshotCapture::Raw(RawScreenshotCapture {
                screenshot_id: None,
                window_id: window.map(|w| w.window_id.clone()),
                app: window.map(|w| w.app.clone()),
                image: RgbaImage::from_pixel(200, 100, Rgba([20, 40, 60, 255])),
                window_bounds_logical: window
                    .map(|w| w.bounds)
                    .unwrap_or_else(|| DesktopCuaRect::new(0.0, 0.0, 1920.0, 1080.0)),
                dpi_scale: window.map(|w| w.dpi_scale).unwrap_or(1.0),
                redaction_rects: vec![],
                annotations: vec![],
                border_shown: Some(false),
                capture_backend: Some("mock".to_string()),
            }))
        }

        fn execute_action(
            &mut self,
            window: Option<&DesktopCuaWindowInfo>,
            params: &DesktopCuaActionParams,
            _target: Option<&CachedNode<Self::NodeHandle>>,
            resolved_point: Option<ResolvedPoint>,
            resolved_to_point: Option<ResolvedPoint>,
        ) -> Result<DesktopCuaActionResult, HelperError> {
            self.last_point = resolved_point;
            self.last_to_point = resolved_to_point;
            Ok(DesktopCuaActionResult {
                ok: true,
                action: params.action,
                window_id: window.map(|w| w.window_id.clone()),
                tier_used: Some(DesktopCuaActionTier::ForegroundInput),
                focus_changed: Some(false),
                detail: None,
            })
        }
    }

    #[test]
    fn router_supports_aliases_fullscreen_screenshot_drag_and_security_guards() {
        let mut router = Router::new(MockDriver::new());

        // list_apps and list_windows aliases
        let apps_resp: Value = serde_json::from_str(
            &router.handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"list_apps","params":{}}"#),
        )
        .unwrap();
        assert_eq!(apps_resp["result"]["apps"].as_array().unwrap().len(), 1);

        let wins_resp: Value = serde_json::from_str(
            &router.handle_line(r#"{"jsonrpc":"2.0","id":2,"method":"list_windows","params":{"appId":"editor"}}"#),
        )
        .unwrap();
        assert_eq!(wins_resp["result"]["windows"].as_array().unwrap().len(), 1);

        // Optional-window fullscreen screenshot succeeds; missing windowId without fullScreen fails -32602
        let fs_resp: Value = serde_json::from_str(
            &router.handle_line(r#"{"jsonrpc":"2.0","id":3,"method":"screenshot","params":{"fullScreen":true}}"#),
        )
        .unwrap();
        assert!(fs_resp["result"]["screenshotId"].as_str().is_some());
        assert!(router.driver_mut().last_fullscreen);

        let bad_shot: Value = serde_json::from_str(
            &router.handle_line(r#"{"jsonrpc":"2.0","id":4,"method":"screenshot","params":{}}"#),
        )
        .unwrap();
        assert_eq!(bad_shot["error"]["code"], JSONRPC_INVALID_PARAMS);

        // Denylisted window blocked
        let denied: Value = serde_json::from_str(
            &router.handle_line(r#"{"jsonrpc":"2.0","id":5,"method":"snapshot","params":{"windowId":"win_vault"}}"#),
        )
        .unwrap();
        assert_eq!(denied["error"]["data"]["errorCode"], "APP_DENYLISTED");

        // Snapshot redacts password field, and typing into it returns PASSWORD_FIELD_BLOCKED
        let snap: Value = serde_json::from_str(
            &router.handle_line(r#"{"jsonrpc":"2.0","id":6,"method":"snapshot","params":{"windowId":"win_1"}}"#),
        )
        .unwrap();
        assert_eq!(snap["result"]["redactedPasswordCount"], 1);
        assert_eq!(snap["result"]["tree"][0]["value"], "[REDACTED_PASSWORD]");
        let ref_id = snap["result"]["tree"][0]["ref"].as_str().unwrap();

        let type_pw: Value = serde_json::from_str(&router.handle_line(&format!(
            r#"{{"jsonrpc":"2.0","id":7,"method":"action","params":{{"windowId":"win_1","action":"type_text","target":"{ref_id}","text":"abc"}}}}"#
        )))
        .unwrap();
        assert_eq!(type_pw["error"]["data"]["errorCode"], "PASSWORD_FIELD_BLOCKED");

        // Drag resolves both point and toPoint in physical coordinates (dpi_scale = 1.5)
        let drag: Value = serde_json::from_str(&router.handle_line(
            r#"{"jsonrpc":"2.0","id":8,"method":"action","params":{"windowId":"win_1","action":"drag","point":{"x":0.0,"y":0.0,"space":"window_norm"},"toPoint":{"x":1.0,"y":1.0,"space":"window_norm"}}}"#,
        ))
        .unwrap();
        assert_eq!(drag["result"]["ok"], true);
        let p1 = router.driver_mut().last_point.unwrap();
        let p2 = router.driver_mut().last_to_point.unwrap();
        assert!((p1.physical_x - 150.0).abs() < 1e-6);
        assert!((p1.physical_y - 300.0).abs() < 1e-6);
        assert!((p2.physical_x - 1350.0).abs() < 1e-6);
        assert!((p2.physical_y - 1200.0).abs() < 1e-6);

        // ping & shutdown
        let ping: Value = serde_json::from_str(
            &router.handle_line(r#"{"jsonrpc":"2.0","id":9,"method":"ping","params":{}}"#),
        )
        .unwrap();
        assert_eq!(ping["result"]["ok"], true);
        assert!(ping["result"]["version"].as_str().is_some());
        assert!(!router.should_exit());

        let _ = router.handle_line(r#"{"jsonrpc":"2.0","id":10,"method":"shutdown","params":{}}"#);
        assert!(router.should_exit());
    }

    #[test]
    fn preemption_guard_respects_deadband_ticks_and_escape() {
        let mut guard = HumanInputPreemptionGuard::new();
        guard.arm(Some((100, 100)), Some(1000), Some(12.0));
        guard.record_synthetic(Some((500, 500)), Some(1100));

        // Movement within deadband does not preempt.
        guard.observe_poll(Some((505, 504)), Some(1200), false, 2000);
        assert!(!guard.status(true).preempted);

        // Movement beyond deadband with stale/synthetic tick (<= 40ms) does not preempt.
        guard.observe_poll(Some((550, 500)), Some(1120), false, 2050);
        assert!(!guard.status(true).preempted);

        // Genuine physical movement with newer tick preempts.
        guard.observe_poll(Some((550, 500)), Some(1250), false, 2100);
        assert!(guard.status(true).preempted);
        assert_eq!(
            guard.assert_not_preempted(Some("win_1")).unwrap_err().error_code,
            Some(DesktopCuaErrorCode::HumanInputPreempted)
        );

        // Escape key preempts immediately even without cursor move.
        guard.arm(Some((100, 100)), None, Some(12.0));
        guard.observe_poll(Some((100, 100)), None, true, 3000);
        assert_eq!(
            guard.status(true).reason,
            Some(DesktopCuaInputMonitorReason::EscapeKey)
        );
    }
}
