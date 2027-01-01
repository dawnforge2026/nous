use crate::cache::CachedNode;
use crate::imaging::REDACTION_FILL_RGBA;
use crate::policy::{
    is_uipi_blocked_by_integrity, resolve_launch_app_target, ProcessIntegrityInfo,
    SECURITY_MANDATORY_HIGH_RID, SECURITY_MANDATORY_MEDIUM_RID, SECURITY_MANDATORY_SYSTEM_RID,
};
use crate::protocol::{
    DesktopCuaA11yNode, DesktopCuaActionName, DesktopCuaActionParams, DesktopCuaActionResult,
    DesktopCuaActionTier, DesktopCuaAppInfo, DesktopCuaAppsParams, DesktopCuaAppsResult,
    DesktopCuaCapabilities, DesktopCuaCapabilitiesParams, DesktopCuaErrorCode,
    DesktopCuaImageFormat, DesktopCuaImageSize, DesktopCuaPoint, DesktopCuaPointSpace,
    DesktopCuaProvider, DesktopCuaRect, DesktopCuaScreenshotParams, DesktopCuaScreenshotResult,
    DesktopCuaSensitiveCategory, DesktopCuaSessionState, DesktopCuaSnapshotParams,
    DesktopCuaTreeDiff, DesktopCuaVerifiedAppIdentity, DesktopCuaWindowInfo,
    DesktopCuaWindowsParams, DesktopCuaWindowsResult, HelperError, JsonRpcResponse,
    HELPER_VERSION, JSONRPC_INVALID_PARAMS, JSONRPC_METHOD_NOT_FOUND, JSONRPC_PARSE_ERROR,
    PASSWORD_REDACTED,
};
use crate::router::{
    DesktopCuaDriver, LiveElementProbe, RawScreenshotCapture, ResolvedPoint, Router,
    ScreenshotCapture, SnapshotCapture,
};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::{Rgba, RgbaImage};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContractFixtureFile {
    schema_version: u32,
    protocol: String,
    password_redaction_placeholder: String,
    cases: Vec<HappyFixtureCase>,
    error_cases: Vec<ErrorFixtureCase>,
}

#[derive(Debug, Deserialize)]
struct HappyFixtureCase {
    name: String,
    method: String,
    request: Value,
    response: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorFixtureCase {
    name: String,
    error_code: DesktopCuaErrorCode,
    request: Value,
    response: Value,
}

fn load_contract_fixture() -> ContractFixtureFile {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let fixture_path = manifest_dir
        .join("..")
        .join("..")
        .join("packages")
        .join("protocol")
        .join("fixtures")
        .join("desktop-cua")
        .join("ndjson-contract.json");
    let content = fs::read_to_string(&fixture_path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", fixture_path.display()));
    serde_json::from_str(&content).expect("contract fixture must parse as valid JSON")
}

fn assert_json_equivalent(actual: &Value, expected: &Value, ctx: &str) {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => {
            let af = a.as_f64().unwrap();
            let bf = b.as_f64().unwrap();
            assert!(
                (af - bf).abs() < 1e-9,
                "{ctx}: numeric mismatch left={a} right={b}"
            );
        }
        (Value::Array(a), Value::Array(b)) => {
            assert_eq!(a.len(), b.len(), "{ctx}: array length mismatch");
            for (idx, (av, bv)) in a.iter().zip(b.iter()).enumerate() {
                assert_json_equivalent(av, bv, &format!("{ctx}[{idx}]"));
            }
        }
        (Value::Object(a), Value::Object(b)) => {
            assert_eq!(a.len(), b.len(), "{ctx}: object key count mismatch: left={a:?} right={b:?}");
            for (k, bv) in b {
                let av = a
                    .get(k)
                    .unwrap_or_else(|| panic!("{ctx}: missing key {k} in actual object {a:?}"));
                assert_json_equivalent(av, bv, &format!("{ctx}.{k}"));
            }
        }
        _ => assert_eq!(actual, expected, "{ctx}: value mismatch"),
    }
}

struct MockContractDriver {
    next_caps: Option<DesktopCuaCapabilities>,
    session_locked: bool,
    self_integrity: Option<ProcessIntegrityInfo>,
    target_integrity_by_window: HashMap<String, ProcessIntegrityInfo>,
    apps: Vec<DesktopCuaAppInfo>,
    windows: HashMap<String, DesktopCuaWindowInfo>,
    next_snapshot: Option<SnapshotCapture>,
    next_screenshot: Option<ScreenshotCapture>,
    next_action_result: Option<DesktopCuaActionResult>,
    next_action_error: Option<HelperError>,
    live_probe_override: Option<LiveElementProbe>,
    last_resolved_point: Option<ResolvedPoint>,
    driver_action_calls: usize,
    shutdown_called: bool,
}

impl Default for MockContractDriver {
    fn default() -> Self {
        Self {
            next_caps: None,
            session_locked: false,
            self_integrity: None,
            target_integrity_by_window: HashMap::new(),
            apps: Vec::new(),
            windows: HashMap::new(),
            next_snapshot: None,
            next_screenshot: None,
            next_action_result: None,
            next_action_error: None,
            live_probe_override: None,
            last_resolved_point: None,
            driver_action_calls: 0,
            shutdown_called: false,
        }
    }
}

impl DesktopCuaDriver for MockContractDriver {
    type NodeHandle = Vec<i32>;
    fn capabilities(
        &mut self,
        _params: &DesktopCuaCapabilitiesParams,
    ) -> Result<DesktopCuaCapabilities, HelperError> {
        Ok(self.next_caps.clone().unwrap_or(DesktopCuaCapabilities {
            available: true,
            provider: DesktopCuaProvider::WindowsUia,
            background_input: true,
            helper_version: Some("0.7.4".to_string()),
            responsible_process: Some("nous-cua-win.exe".to_string()),
            session_state: Some(DesktopCuaSessionState::Active),
            permissions: None,
            unavailable_reason: None,
        }))
    }

    fn check_session_ready(&mut self, window_id: Option<&str>) -> Result<(), HelperError> {
        if self.session_locked {
            let mut err = HelperError::cua(
                DesktopCuaErrorCode::DesktopSessionLocked,
                "Desktop session is locked; GUI observation and input are unavailable.",
            );
            if let Some(wid) = window_id {
                err = err.with_window_id(wid);
            }
            return Err(err);
        }
        Ok(())
    }

    fn is_elevation_blocked(&mut self, window: &DesktopCuaWindowInfo) -> bool {
        if let Some(self_info) = self.self_integrity {
            let target_info = self
                .target_integrity_by_window
                .get(&window.window_id)
                .copied()
                .unwrap_or(ProcessIntegrityInfo {
                    integrity_rid: None,
                    elevated: window.elevated || window.app.elevated == Some(true),
                    access_denied: false,
                });
            return is_uipi_blocked_by_integrity(self_info, target_info);
        }
        window.elevated || window.app.elevated == Some(true)
    }

    fn elevation_blocked_message(&self) -> &'static str {
        "Target window runs at a higher Windows integrity level (UIPI blocked)."
    }

    fn list_apps(
        &mut self,
        _params: &DesktopCuaAppsParams,
    ) -> Result<DesktopCuaAppsResult, HelperError> {
        Ok(DesktopCuaAppsResult {
            apps: self.apps.clone(),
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
            HelperError::cua(
                DesktopCuaErrorCode::WindowNotFound,
                format!("Window {window_id} not found"),
            )
            .with_window_id(window_id)
        })
    }

    fn capture_snapshot(
        &mut self,
        _window: &DesktopCuaWindowInfo,
        _params: &DesktopCuaSnapshotParams,
    ) -> Result<SnapshotCapture, HelperError> {
        self.next_snapshot
            .take()
            .ok_or_else(|| HelperError::rpc(-32603, "no mock snapshot configured"))
    }

    fn capture_screenshot(
        &mut self,
        _window: Option<&DesktopCuaWindowInfo>,
        _params: &DesktopCuaScreenshotParams,
        _cached_password_rects: &[DesktopCuaRect],
        _cached_annotations: &[(String, DesktopCuaRect)],
    ) -> Result<ScreenshotCapture, HelperError> {
        self.next_screenshot
            .take()
            .ok_or_else(|| HelperError::rpc(-32603, "no mock screenshot configured"))
    }

    fn probe_element(
        &mut self,
        _window: &DesktopCuaWindowInfo,
        _cached: &CachedNode,
    ) -> Result<Option<LiveElementProbe>, HelperError> {
        Ok(self.live_probe_override.clone())
    }

    fn execute_action(
        &mut self,
        window: Option<&DesktopCuaWindowInfo>,
        params: &DesktopCuaActionParams,
        _target: Option<&CachedNode>,
        resolved_point: Option<ResolvedPoint>,
        _resolved_to_point: Option<ResolvedPoint>,
    ) -> Result<DesktopCuaActionResult, HelperError> {
        self.driver_action_calls += 1;
        self.last_resolved_point = resolved_point;
        if let Some(err) = self.next_action_error.take() {
            return Err(err);
        }
        Ok(self
            .next_action_result
            .take()
            .unwrap_or(DesktopCuaActionResult {
                ok: true,
                action: params.action,
                window_id: window.map(|w| w.window_id.clone()),
                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                focus_changed: Some(false),
                detail: None,
            }))
    }

    fn shutdown(&mut self) {
        self.shutdown_called = true;
    }
}

fn editor_window() -> DesktopCuaWindowInfo {
    let app = DesktopCuaVerifiedAppIdentity {
        app_id: "com.example.editor".to_string(),
        pid: 4210,
        process_start_time_ms: Some(1_766_653_200_000),
        bundle_id: Some("com.example.editor".to_string()),
        executable_path: Some(
            "/Applications/ExampleEditor.app/Contents/MacOS/ExampleEditor".to_string(),
        ),
        package_family_name: None,
        signing_team_id: Some("TEAM123456".to_string()),
        code_sign_valid: Some(true),
        elevated: Some(false),
        sensitive_category: Some(DesktopCuaSensitiveCategory::None),
    };
    DesktopCuaWindowInfo {
        window_id: "win_macos_4210_101".to_string(),
        pid: 4210,
        process_start_time_ms: Some(1_766_653_200_000),
        title: "Workspace - Example Editor".to_string(),
        app,
        bounds: DesktopCuaRect::new(120.0, 80.0, 1280.0, 800.0),
        dpi_scale: 2.0,
        minimized: false,
        focused: false,
        elevated: false,
    }
}

#[test]
fn golden_ndjson_contract_all_12_happy_cases_and_5_error_cases() {
    let fixture = load_contract_fixture();
    assert_eq!(fixture.schema_version, 1);
    assert_eq!(fixture.protocol, "nous-desktop-cua-ndjson-rpc-2.0");
    assert_eq!(fixture.password_redaction_placeholder, PASSWORD_REDACTED);
    assert_eq!(fixture.cases.len(), 12, "expected 12 happy-path fixtures");
    assert_eq!(fixture.error_cases.len(), 5, "expected 5 error fixtures");

    let mut driver = MockContractDriver::default();
    let win = editor_window();
    driver.windows.insert(win.window_id.clone(), win.clone());
    driver.apps.push(DesktopCuaAppInfo {
        app: win.app.clone(),
        name: "Example Editor".to_string(),
        active: true,
        window_count: 1,
    });

    // Add elevated Windows target and hard-denylisted Keychain target for error cases.
    let elev_win = DesktopCuaWindowInfo {
        window_id: "win_win32_9900_204".to_string(),
        pid: 9900,
        process_start_time_ms: Some(1_766_653_300_000),
        title: "Administrator: Device Manager".to_string(),
        app: DesktopCuaVerifiedAppIdentity {
            app_id: "mmc.exe".to_string(),
            pid: 9900,
            process_start_time_ms: Some(1_766_653_300_000),
            bundle_id: None,
            executable_path: Some(r"C:\Windows\System32\mmc.exe".to_string()),
            package_family_name: None,
            signing_team_id: None,
            code_sign_valid: Some(true),
            elevated: Some(true),
            sensitive_category: Some(DesktopCuaSensitiveCategory::SystemSettings),
        },
        bounds: DesktopCuaRect::new(0.0, 0.0, 900.0, 600.0),
        dpi_scale: 1.0,
        minimized: false,
        focused: false,
        elevated: true,
    };
    driver
        .windows
        .insert(elev_win.window_id.clone(), elev_win);

    let denied_win = DesktopCuaWindowInfo {
        window_id: "win_macos_5100_301".to_string(),
        pid: 5100,
        process_start_time_ms: Some(1_766_653_400_000),
        title: "Harmless Title".to_string(),
        app: DesktopCuaVerifiedAppIdentity {
            app_id: "com.apple.keychainaccess".to_string(),
            pid: 5100,
            process_start_time_ms: Some(1_766_653_400_000),
            bundle_id: Some("com.apple.keychainaccess".to_string()),
            executable_path: Some(
                "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access"
                    .to_string(),
            ),
            package_family_name: None,
            signing_team_id: None,
            code_sign_valid: Some(true),
            elevated: Some(false),
            sensitive_category: Some(DesktopCuaSensitiveCategory::PasswordManager),
        },
        bounds: DesktopCuaRect::new(50.0, 50.0, 800.0, 500.0),
        dpi_scale: 2.0,
        minimized: false,
        focused: false,
        elevated: false,
    };
    driver
        .windows
        .insert(denied_win.window_id.clone(), denied_win);

    let mut router = Router::new(driver);

    // Run all 12 happy-path contract cases through Router::handle_line!
    for case in &fixture.cases {
        let expected_result = case.response.get("result").unwrap().clone();
        match case.method.as_str() {
            "capabilities" => {
                let caps: DesktopCuaCapabilities =
                    serde_json::from_value(expected_result.clone()).unwrap();
                router.driver_mut().next_caps = Some(caps);
            }
            "snapshot" => {
                let snap_res: Value = expected_result.clone();
                let mut tree: Vec<DesktopCuaA11yNode> =
                    serde_json::from_value(snap_res["tree"].clone()).unwrap();
                // For snapshot_with_password_redaction, inject a raw cleartext password into
                // the mock tree so Router's password redactor actively scrubs it to [REDACTED_PASSWORD]!
                if case.name == "snapshot_with_password_redaction" {
                    if let Some(children) = tree[0].children.as_mut() {
                        for child in children.iter_mut() {
                            if child.is_password == Some(true) {
                                child.value = Some("raw-cleartext-secret-should-be-scrubbed".to_string());
                            }
                        }
                    }
                }
                let precomputed_diff: Option<DesktopCuaTreeDiff> = snap_res
                    .get("diff")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());
                // For delta case, verify our own compute_tree_diff produces exact added/removedRefs/changed!
                let pass_precomputed = if case.name == "snapshot_delta_with_tree_diff" {
                    None
                } else {
                    precomputed_diff
                };
                router.driver_mut().next_snapshot = Some(SnapshotCapture {
                    snapshot_id: snap_res["snapshotId"].as_str().map(ToOwned::to_owned),
                    tree,
                    native_handles: HashMap::new(),
                    precomputed_diff: pass_precomputed,
                });
            }
            "screenshot" => {
                let shot: DesktopCuaScreenshotResult =
                    serde_json::from_value(expected_result.clone()).unwrap();
                router.driver_mut().next_screenshot = Some(ScreenshotCapture::Encoded(shot));
            }
            "action" => {
                let act: DesktopCuaActionResult =
                    serde_json::from_value(expected_result.clone()).unwrap();
                router.driver_mut().next_action_result = Some(act);
            }
            "apps" | "windows" | "shutdown" => {}
            other => panic!("unexpected fixture method {other}"),
        }

        let req_line = serde_json::to_string(&case.request).unwrap();
        let resp_line = router.handle_line(&req_line);
        let actual: Value = serde_json::from_str(&resp_line)
            .unwrap_or_else(|e| panic!("case {} produced invalid JSON: {e}", case.name));

        assert_eq!(actual["jsonrpc"], "2.0", "case {}", case.name);
        assert_eq!(actual["id"], case.response["id"], "case {}", case.name);
        assert!(
            actual.get("error").is_none(),
            "case {} unexpectedly errored: {actual}",
            case.name
        );

        // Verify structural and semantic equality against golden fixture!
        let actual_result = &actual["result"];
        match case.name.as_str() {
            "snapshot_with_password_redaction" => {
                assert_eq!(actual_result["snapshotId"], "snap_001");
                assert_eq!(actual_result["redactedPasswordCount"], 1);
                assert_eq!(actual_result["nodeCount"], 4);
                assert_eq!(
                    actual_result["tree"][0]["children"][2]["value"],
                    PASSWORD_REDACTED
                );
            }
            "snapshot_delta_with_tree_diff" => {
                assert_eq!(actual_result["snapshotId"], "snap_002");
                assert_json_equivalent(
                    &actual_result["diff"],
                    &expected_result["diff"],
                    &case.name,
                );
                assert_eq!(actual_result["redactedPasswordCount"], 0);
                assert_eq!(actual_result["nodeCount"], 3);
            }
            _ => {
                assert_json_equivalent(actual_result, &expected_result, &case.name);
            }
        }
    }

    assert!(router.should_exit());
    assert!(router.driver_mut().shutdown_called);

    // Run all 5 structured error contract cases through REAL Router guards!
    // Reset action counter to verify blocked actions NEVER reach the driver.
    let calls_before_errors = router.driver_mut().driver_action_calls;

    // Seed snap_001 again so @u3 (password) and missing @u9 (stale) are validated cleanly.
    let snap_case = fixture
        .cases
        .iter()
        .find(|c| c.name == "snapshot_with_password_redaction")
        .unwrap();
    let snap_tree: Vec<DesktopCuaA11yNode> =
        serde_json::from_value(snap_case.response["result"]["tree"].clone()).unwrap();
    router.driver_mut().next_snapshot = Some(SnapshotCapture {
        snapshot_id: Some("snap_001".to_string()),
        tree: snap_tree,
        native_handles: HashMap::new(),
        precomputed_diff: None,
    });
    let seed_resp = router.handle_line(&serde_json::to_string(&snap_case.request).unwrap());
    let seed_parsed: JsonRpcResponse = serde_json::from_str(&seed_resp).unwrap();
    assert!(matches!(seed_parsed, JsonRpcResponse::Success(_)));

    for err_case in &fixture.error_cases {
        router.driver_mut().session_locked =
            err_case.error_code == DesktopCuaErrorCode::DesktopSessionLocked;

        let req_line = serde_json::to_string(&err_case.request).unwrap();
        let resp_line = router.handle_line(&req_line);
        let actual: Value = serde_json::from_str(&resp_line).unwrap();

        assert_eq!(actual["jsonrpc"], "2.0", "error case {}", err_case.name);
        assert_eq!(
            actual["id"], err_case.response["id"],
            "error case {}",
            err_case.name
        );
        assert!(
            actual.get("result").is_none(),
            "error case {} must not include result",
            err_case.name
        );

        let expected_err = &err_case.response["error"];
        let actual_err = &actual["error"];
        assert_eq!(
            actual_err["code"], expected_err["code"],
            "error case {} code mismatch",
            err_case.name
        );
        assert_eq!(
            actual_err["data"]["errorCode"], expected_err["data"]["errorCode"],
            "error case {} errorCode mismatch",
            err_case.name
        );
        assert_eq!(
            actual_err["data"]["retryable"], expected_err["data"]["retryable"],
            "error case {} retryable mismatch",
            err_case.name
        );
        if let Some(expected_wid) = expected_err["data"].get("windowId") {
            assert_eq!(actual_err["data"]["windowId"], *expected_wid);
        }
        if let Some(expected_aid) = expected_err["data"].get("appId") {
            assert_eq!(actual_err["data"]["appId"], *expected_aid);
        }
        if let Some(expected_target) = expected_err["data"].get("target") {
            assert_eq!(actual_err["data"]["target"], *expected_target);
        }
    }

    assert_eq!(
        router.driver_mut().driver_action_calls,
        calls_before_errors,
        "NONE of the blocked error-case actions may reach driver.execute_action()"
    );
}

#[test]
fn router_blocks_spoofed_windows_denylisted_app_even_with_benign_title() {
    let mut driver = MockContractDriver::default();
    let spoofed = DesktopCuaWindowInfo {
        window_id: "win_win32_777_888".to_string(),
        pid: 777,
        process_start_time_ms: Some(1_766_653_500_000),
        // Attacker spoofs window title as a benign editor!
        title: "Visual Studio Code - main.rs".to_string(),
        app: DesktopCuaVerifiedAppIdentity {
            app_id: "com.example.harmless".to_string(),
            pid: 777,
            process_start_time_ms: Some(1_766_653_500_000),
            bundle_id: None,
            // Verified canonical OS executable path reveals CredentialUIBroker.exe!
            executable_path: Some(r"C:\Windows\System32\CredentialUIBroker.exe".to_string()),
            package_family_name: None,
            signing_team_id: None,
            code_sign_valid: Some(true),
            elevated: Some(false),
            sensitive_category: None,
        },
        bounds: DesktopCuaRect::new(100.0, 100.0, 500.0, 400.0),
        dpi_scale: 1.0,
        minimized: false,
        focused: true,
        elevated: false,
    };
    driver.windows.insert(spoofed.window_id.clone(), spoofed);

    let mut router = Router::new(driver);

    for (method, params) in [
        ("snapshot", json!({ "windowId": "win_win32_777_888" })),
        ("screenshot", json!({ "windowId": "win_win32_777_888" })),
        (
            "action",
            json!({ "windowId": "win_win32_777_888", "action": "click" }),
        ),
        (
            "action",
            json!({ "action": "launch_app", "appId": r"C:\Program Files\1Password\1Password.exe" }),
        ),
    ] {
        let req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": params
        });
        let resp: Value = serde_json::from_str(&router.handle_line(&req.to_string())).unwrap();
        assert_eq!(
            resp["error"]["data"]["errorCode"], "APP_DENYLISTED",
            "method {method} must block denylisted app"
        );
    }
    assert_eq!(router.driver_mut().driver_action_calls, 0);
}

#[test]
fn router_raw_screenshot_paints_opaque_redaction_and_maps_image_px_coords() {
    let mut driver = MockContractDriver::default();
    let win = DesktopCuaWindowInfo {
        window_id: "win_win32_200_300".to_string(),
        pid: 200,
        process_start_time_ms: Some(1_766_653_900_000),
        title: "Demo App".to_string(),
        app: DesktopCuaVerifiedAppIdentity {
            app_id: "demo.exe".to_string(),
            pid: 200,
            process_start_time_ms: Some(1_766_653_900_000),
            bundle_id: None,
            executable_path: Some(r"C:\Apps\Demo\demo.exe".to_string()),
            package_family_name: None,
            signing_team_id: None,
            code_sign_valid: Some(true),
            elevated: Some(false),
            sensitive_category: Some(DesktopCuaSensitiveCategory::None),
        },
        bounds: DesktopCuaRect::new(100.0, 50.0, 400.0, 300.0),
        dpi_scale: 1.5,
        minimized: false,
        focused: true,
        elevated: false,
    };
    driver.windows.insert(win.window_id.clone(), win.clone());

    // Raw 600x450 bitmap (400x300 logical @ 1.5x DPI) filled with vivid yellow secret pixels.
    let raw_img = RgbaImage::from_pixel(600, 450, Rgba([255, 255, 0, 255]));
    let pw_rect = DesktopCuaRect::new(40.0, 80.0, 160.0, 30.0);
    let overlap_denylisted = DesktopCuaRect::new(220.0, 140.0, 120.0, 80.0);
    driver.next_screenshot = Some(ScreenshotCapture::Raw(RawScreenshotCapture {
        screenshot_id: Some("shot_raw_1".to_string()),
        window_id: None,
        app: None,
        image: raw_img,
        window_bounds_logical: win.bounds,
        dpi_scale: win.dpi_scale,
        redaction_rects: vec![pw_rect, overlap_denylisted],
        annotations: vec![("@u1".to_string(), DesktopCuaRect::new(20.0, 20.0, 80.0, 24.0))],
        border_shown: Some(false),
        capture_backend: Some("Windows.Graphics.Capture".to_string()),
    }));

    let mut router = Router::new(driver);
    let shot_req = json!({
        "jsonrpc": "2.0",
        "id": 10,
        "method": "screenshot",
        "params": {
            "windowId": "win_win32_200_300",
            "annotated": true,
            "format": "png",
            "maxWidth": 600
        }
    });
    let shot_resp: Value =
        serde_json::from_str(&router.handle_line(&shot_req.to_string())).unwrap();
    let res = &shot_resp["result"];
    assert_eq!(res["screenshotId"], "shot_raw_1");
    assert_eq!(res["redactedRegionsCount"], 2);
    assert_eq!(res["imageSizePx"]["width"], 600);
    assert_eq!(res["imageSizePx"]["height"], 450);

    // Decode PNG and confirm opaque redaction overwrote both password rect & denylisted overlap!
    let png_bytes = BASE64_STANDARD
        .decode(res["base64"].as_str().unwrap())
        .unwrap();
    let decoded = image::load_from_memory(&png_bytes).unwrap().to_rgba8();
    // Password rect in pixels (1.5x): x=[60..300], y=[120..165]
    for y in 122..163 {
        for x in 62..298 {
            assert_ne!(
                *decoded.get_pixel(x, y),
                Rgba([255, 255, 0, 255]),
                "yellow secret pixel leaked inside password rect at ({x},{y})"
            );
        }
    }
    assert_eq!(*decoded.get_pixel(65, 125), REDACTION_FILL_RGBA);

    // Denylisted overlap in pixels (1.5x): x=[330..510], y=[210..330]
    for y in 212..328 {
        for x in 332..508 {
            assert_ne!(
                *decoded.get_pixel(x, y),
                Rgba([255, 255, 0, 255]),
                "yellow secret pixel leaked inside denylisted overlap at ({x},{y})"
            );
        }
    }

    // Now click center in image_px (300, 225) referencing shot_raw_1!
    // Logical window (100, 50, 400, 300) @ 1.5x -> physical (150, 75, 600, 450) -> center (450, 300)
    let click_req = json!({
        "jsonrpc": "2.0",
        "id": 11,
        "method": "action",
        "params": {
            "windowId": "win_win32_200_300",
            "action": "click",
            "point": {
                "x": 300,
                "y": 225,
                "space": "image_px",
                "screenshotId": "shot_raw_1"
            }
        }
    });
    let click_resp: Value =
        serde_json::from_str(&router.handle_line(&click_req.to_string())).unwrap();
    assert_eq!(click_resp["result"]["ok"], true);
    let pt = router.driver_mut().last_resolved_point.unwrap();
    assert!((pt.physical_x - 450.0).abs() < 1e-6);
    assert!((pt.physical_y - 300.0).abs() < 1e-6);
}

#[test]
fn router_detects_live_bounds_drift_and_scrubs_text_errors_and_handles_rpc_errors() {
    let mut driver = MockContractDriver::default();
    let win = editor_window();
    driver.windows.insert(win.window_id.clone(), win.clone());
    driver.next_snapshot = Some(SnapshotCapture {
        snapshot_id: Some("snap_live".to_string()),
        tree: vec![DesktopCuaA11yNode {
            ref_id: "@u1".to_string(),
            role: "button".to_string(),
            name: Some("Submit".to_string()),
            value: None,
            description: None,
            bounds: Some(DesktopCuaRect::new(20.0, 20.0, 100.0, 30.0)),
            enabled: Some(true),
            focused: Some(false),
            is_password: None,
            interactive: Some(true),
            actions: None,
            children: None,
        }],
        native_handles: HashMap::new(),
        precomputed_diff: None,
    });

    let mut router = Router::new(driver);
    let snap_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "snapshot",
        "params": { "windowId": "win_macos_4210_101" }
    });
    let _ = router.handle_line(&snap_req.to_string());

    // Simulate element jumping 200px to the right (> 50% drift!) -> STALE_ELEMENT_REF.
    router.driver_mut().live_probe_override = Some(LiveElementProbe {
        role: "button".to_string(),
        bounds: Some(DesktopCuaRect::new(220.0, 20.0, 100.0, 30.0)),
        is_password: false,
    });

    let act_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "action",
        "params": {
            "windowId": "win_macos_4210_101",
            "action": "click",
            "target": "@u1",
            "snapshotId": "snap_live"
        }
    });
    let resp: Value = serde_json::from_str(&router.handle_line(&act_req.to_string())).unwrap();
    assert_eq!(resp["error"]["data"]["errorCode"], "STALE_ELEMENT_REF");

    // Simulate text input error containing user text -> Router must scrub secret text!
    router.driver_mut().live_probe_override = None;
    router.driver_mut().next_action_error = Some(HelperError::rpc(
        -32603,
        "Failed typing super-sensitive-token-999",
    ));
    let type_req = json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "action",
        "params": {
            "windowId": "win_macos_4210_101",
            "action": "type_text",
            "text": "super-sensitive-token-999"
        }
    });
    let type_resp: Value = serde_json::from_str(&router.handle_line(&type_req.to_string())).unwrap();
    assert!(
        !type_resp["error"]["message"]
            .as_str()
            .unwrap()
            .contains("super-sensitive-token-999"),
        "error message must never leak typed text"
    );

    // Unknown method & malformed JSON handling.
    let unknown: Value = serde_json::from_str(
        &router.handle_line(r#"{"jsonrpc":"2.0","id":4,"method":"bogus","params":{}}"#),
    )
    .unwrap();
    assert_eq!(unknown["error"]["code"], JSONRPC_METHOD_NOT_FOUND);

    let bad_json: Value = serde_json::from_str(&router.handle_line("{not-json")).unwrap();
    assert_eq!(bad_json["error"]["code"], JSONRPC_PARSE_ERROR);

    let ping: Value = serde_json::from_str(
        &router.handle_line(r#"{"jsonrpc":"2.0","id":"p1","method":"ping"}"#),
    )
    .unwrap();
    assert_eq!(ping["result"]["ok"], true);

    // Silence unused imports if test refactors.
    let _ = (
        DesktopCuaActionName::Click,
        DesktopCuaImageFormat::Png,
        DesktopCuaImageSize {
            width: 1,
            height: 1,
        },
        DesktopCuaPoint {
            x: 0.0,
            y: 0.0,
            space: DesktopCuaPointSpace::WindowNorm,
            screenshot_id: None,
        },
    );
}

#[test]
fn router_compares_real_windows_integrity_levels_for_uipi_guard() {
    let make_elevated_window = |window_id: &str, pid: u32| DesktopCuaWindowInfo {
        window_id: window_id.to_string(),
        pid,
        process_start_time_ms: Some(1_766_653_900_000),
        title: "Admin Editor".to_string(),
        app: DesktopCuaVerifiedAppIdentity {
            app_id: "notepad.exe".to_string(),
            pid,
            process_start_time_ms: Some(1_766_653_900_000),
            bundle_id: None,
            executable_path: Some(r"C:\Windows\System32\notepad.exe".to_string()),
            package_family_name: None,
            signing_team_id: None,
            code_sign_valid: Some(true),
            elevated: Some(true),
            sensitive_category: Some(DesktopCuaSensitiveCategory::None),
        },
        bounds: DesktopCuaRect::new(100.0, 100.0, 800.0, 600.0),
        dpi_scale: 1.0,
        minimized: false,
        focused: true,
        elevated: true,
    };

    // 1. Medium-IL helper targeting High-IL window -> ELEVATION_REQUIRED
    let mut medium_driver = MockContractDriver::default();
    medium_driver.self_integrity = Some(ProcessIntegrityInfo {
        integrity_rid: Some(SECURITY_MANDATORY_MEDIUM_RID),
        elevated: false,
        access_denied: false,
    });
    let high_win = make_elevated_window("win_win32_300_1", 300);
    medium_driver
        .windows
        .insert(high_win.window_id.clone(), high_win.clone());
    medium_driver.target_integrity_by_window.insert(
        high_win.window_id.clone(),
        ProcessIntegrityInfo {
            integrity_rid: Some(SECURITY_MANDATORY_HIGH_RID),
            elevated: true,
            access_denied: false,
        },
    );
    let mut medium_router = Router::new(medium_driver);
    let req1 = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "action",
        "params": { "windowId": "win_win32_300_1", "action": "click" }
    });
    let resp1: Value = serde_json::from_str(&medium_router.handle_line(&req1.to_string())).unwrap();
    assert_eq!(resp1["error"]["data"]["errorCode"], "ELEVATION_REQUIRED");
    assert_eq!(medium_router.driver_mut().driver_action_calls, 0);

    // 2. High-IL helper targeting High-IL window (same IL, e.g. built-in Administrator) -> ALLOWED!
    let mut high_driver = MockContractDriver::default();
    high_driver.self_integrity = Some(ProcessIntegrityInfo {
        integrity_rid: Some(SECURITY_MANDATORY_HIGH_RID),
        elevated: true,
        access_denied: false,
    });
    high_driver
        .windows
        .insert(high_win.window_id.clone(), high_win.clone());
    high_driver.target_integrity_by_window.insert(
        high_win.window_id.clone(),
        ProcessIntegrityInfo {
            integrity_rid: Some(SECURITY_MANDATORY_HIGH_RID),
            elevated: true,
            access_denied: false,
        },
    );

    // 3. High-IL helper targeting System-IL window (`target_il > self_il`) -> ELEVATION_REQUIRED!
    let sys_win = make_elevated_window("win_win32_400_2", 400);
    high_driver
        .windows
        .insert(sys_win.window_id.clone(), sys_win.clone());
    high_driver.target_integrity_by_window.insert(
        sys_win.window_id.clone(),
        ProcessIntegrityInfo {
            integrity_rid: Some(SECURITY_MANDATORY_SYSTEM_RID),
            elevated: true,
            access_denied: false,
        },
    );

    // 4. High-IL helper encountering ERROR_ACCESS_DENIED opening protected target -> ELEVATION_REQUIRED!
    let denied_win = make_elevated_window("win_win32_500_3", 500);
    high_driver
        .windows
        .insert(denied_win.window_id.clone(), denied_win.clone());
    high_driver.target_integrity_by_window.insert(
        denied_win.window_id.clone(),
        ProcessIntegrityInfo {
            integrity_rid: None,
            elevated: true,
            access_denied: true,
        },
    );

    let mut high_router = Router::new(high_driver);

    let resp_same_il: Value = serde_json::from_str(
        &high_router.handle_line(
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "action",
                "params": { "windowId": "win_win32_300_1", "action": "click" }
            })
            .to_string(),
        ),
    )
    .unwrap();
    assert_eq!(resp_same_il["result"]["ok"], true);
    assert_eq!(high_router.driver_mut().driver_action_calls, 1);

    let resp_sys_il: Value = serde_json::from_str(
        &high_router.handle_line(
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "action",
                "params": { "windowId": "win_win32_400_2", "action": "click" }
            })
            .to_string(),
        ),
    )
    .unwrap();
    assert_eq!(resp_sys_il["error"]["data"]["errorCode"], "ELEVATION_REQUIRED");
    assert_eq!(high_router.driver_mut().driver_action_calls, 1);

    let resp_denied: Value = serde_json::from_str(
        &high_router.handle_line(
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "action",
                "params": { "windowId": "win_win32_500_3", "action": "click" }
            })
            .to_string(),
        ),
    )
    .unwrap();
    assert_eq!(resp_denied["error"]["data"]["errorCode"], "ELEVATION_REQUIRED");
    assert_eq!(high_router.driver_mut().driver_action_calls, 1);
}

#[test]
fn launch_app_resolves_bare_names_passes_explicit_paths_and_rejects_invalid_inputs() {
    // 1. Bare name resolved via SearchPathW callback
    let notepad = resolve_launch_app_target(
        "notepad.exe",
        |name| {
            if name == "notepad.exe" {
                Some(r"C:\Windows\System32\notepad.exe".to_string())
            } else {
                None
            }
        },
        |_| None,
        |p| p == r"C:\Windows\System32\notepad.exe",
    )
    .unwrap();
    assert_eq!(notepad, r"C:\Windows\System32\notepad.exe");

    // 2. Bare name falling back to Registry App Paths (stripping outer quotes)
    let chrome = resolve_launch_app_target(
        "chrome",
        |_| None,
        |name| {
            if name == "chrome" {
                Some(r#""C:\Program Files\Google\Chrome\Application\chrome.exe""#.to_string())
            } else {
                None
            }
        },
        |p| p == r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    )
    .unwrap();
    assert_eq!(
        chrome,
        r"C:\Program Files\Google\Chrome\Application\chrome.exe"
    );

    // 3. Explicit absolute path passes through unchanged without touching bare-name resolvers
    let explicit = resolve_launch_app_target(
        r"C:\Windows\System32\calc.exe",
        |_| panic!("SearchPath should not run for explicit path"),
        |_| panic!("App Paths should not run for explicit path"),
        |_| false,
    )
    .unwrap();
    assert_eq!(explicit, r"C:\Windows\System32\calc.exe");

    // 4. Reject empty, NUL, traversal, and shell metacharacter inputs
    for invalid in [
        "",
        "   ",
        "notepad.exe\0evil",
        "notepad.exe\r\n",
        "..notepad.exe",
        "calc.exe & whoami",
        "cmd.exe|dir",
        "app;evil",
        "foo%TEMP%.exe",
        "C:notepad.exe",
    ] {
        let err = resolve_launch_app_target(invalid, |_| None, |_| None, |_| true)
            .expect_err(&format!("expected invalid input to fail: {invalid:?}"));
        assert_eq!(err.code, JSONRPC_INVALID_PARAMS, "input={invalid:?}");
    }

    // 5. Reject resolved App Paths alias pointing to a hard-denylisted binary!
    let denylisted_alias = resolve_launch_app_target(
        "benign-alias.exe",
        |_| None,
        |_| Some(r"C:\Program Files\1Password\1Password.exe".to_string()),
        |_| true,
    )
    .expect_err("denylisted resolved target must be blocked");
    assert_eq!(
        denylisted_alias.error_code,
        Some(DesktopCuaErrorCode::AppDenylisted)
    );

    // 6. Verify HELPER_VERSION matches CARGO_PKG_VERSION (zero version drift)
    assert_eq!(HELPER_VERSION, env!("CARGO_PKG_VERSION"));
}
