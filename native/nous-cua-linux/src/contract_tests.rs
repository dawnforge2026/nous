use crate::cache::CachedNode;
use crate::imaging::{map_point_from_logical_bounds, REDACTION_FILL_RGBA};
use crate::policy::{
    extract_desktop_entry_exec, parse_desktop_exec, resolve_linux_launch_target,
    ResolvedLaunchCommand,
};
use crate::protocol::{
    DesktopCuaA11yNode, DesktopCuaActionParams, DesktopCuaActionResult,
    DesktopCuaActionTier, DesktopCuaAppInfo, DesktopCuaAppsParams, DesktopCuaAppsResult,
    DesktopCuaCapabilities, DesktopCuaCapabilitiesParams, DesktopCuaErrorCode,
    DesktopCuaImageSize, DesktopCuaPoint, DesktopCuaPointSpace, DesktopCuaProvider,
    DesktopCuaRect, DesktopCuaScreenshotParams, DesktopCuaScreenshotResult,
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
            assert_eq!(
                a.len(),
                b.len(),
                "{ctx}: object key count mismatch: left={a:?} right={b:?}"
            );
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

#[derive(Default)]
struct MockLinuxDriver {
    next_caps: Option<DesktopCuaCapabilities>,
    session_locked: bool,
    apps: Vec<DesktopCuaAppInfo>,
    windows: HashMap<String, DesktopCuaWindowInfo>,
    next_snapshot: Option<SnapshotCapture>,
    next_screenshot: Option<ScreenshotCapture>,
    next_action_result: Option<DesktopCuaActionResult>,
    next_action_error: Option<HelperError>,
    live_probe_override: Option<LiveElementProbe>,
    last_resolved_point: Option<ResolvedPoint>,
    last_resolved_to_point: Option<ResolvedPoint>,
    driver_action_calls: usize,
    shutdown_called: bool,
}

impl DesktopCuaDriver for MockLinuxDriver {
    type NodeHandle = crate::cache::AtspiNodeRef;
    fn capabilities(
        &mut self,
        _params: &DesktopCuaCapabilitiesParams,
    ) -> Result<DesktopCuaCapabilities, HelperError> {
        Ok(self.next_caps.clone().unwrap_or(DesktopCuaCapabilities {
            available: true,
            provider: DesktopCuaProvider::LinuxAtspi,
            background_input: true,
            helper_version: Some(HELPER_VERSION.to_string()),
            responsible_process: Some("nous-cua-linux".to_string()),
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
        resolved_to_point: Option<ResolvedPoint>,
    ) -> Result<DesktopCuaActionResult, HelperError> {
        self.driver_action_calls += 1;
        self.last_resolved_point = resolved_point;
        self.last_resolved_to_point = resolved_to_point;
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
    assert_eq!(fixture.cases.len(), 12);
    assert_eq!(fixture.error_cases.len(), 5);

    let mut driver = MockLinuxDriver::default();
    let win = editor_window();
    driver.windows.insert(win.window_id.clone(), win.clone());
    driver.apps.push(DesktopCuaAppInfo {
        app: win.app.clone(),
        name: "Example Editor".to_string(),
        active: true,
        window_count: 1,
    });

    let elev_win = DesktopCuaWindowInfo {
        window_id: "win_win32_9900_204".to_string(),
        pid: 9900,
        process_start_time_ms: Some(1_766_653_300_000),
        title: "Root Tool".to_string(),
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
    driver.windows.insert(elev_win.window_id.clone(), elev_win);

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
                if case.name == "snapshot_with_password_redaction" {
                    if let Some(children) = tree[0].children.as_mut() {
                        for child in children.iter_mut() {
                            if child.is_password == Some(true) {
                                child.value = Some("raw-cleartext-secret".to_string());
                            }
                        }
                    }
                }
                let precomputed_diff: Option<DesktopCuaTreeDiff> = snap_res
                    .get("diff")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());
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
        let actual: Value = serde_json::from_str(&resp_line).unwrap();

        assert_eq!(actual["jsonrpc"], "2.0", "case {}", case.name);
        assert_eq!(actual["id"], case.response["id"], "case {}", case.name);
        assert!(
            actual.get("error").is_none(),
            "case {} unexpectedly errored: {actual}",
            case.name
        );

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
                assert_json_equivalent(&actual_result["diff"], &expected_result["diff"], &case.name);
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

    // Seed snap_001 again for error cases.
    let calls_before_errors = router.driver_mut().driver_action_calls;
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
        assert_eq!(actual["id"], err_case.response["id"]);
        assert!(actual.get("result").is_none());

        let expected_err = &err_case.response["error"];
        let actual_err = &actual["error"];
        assert_eq!(actual_err["code"], expected_err["code"]);
        assert_eq!(
            actual_err["data"]["errorCode"],
            expected_err["data"]["errorCode"]
        );
        assert_eq!(
            actual_err["data"]["retryable"],
            expected_err["data"]["retryable"]
        );
    }

    assert_eq!(
        router.driver_mut().driver_action_calls,
        calls_before_errors,
        "NONE of the blocked error-case actions may reach driver.execute_action()"
    );
}

#[test]
fn router_blocks_linux_password_managers_redacts_password_text_and_supports_aliases() {
    let mut driver = MockLinuxDriver::default();
    let keepass_win = DesktopCuaWindowInfo {
        window_id: "win_x11_12345_777".to_string(),
        pid: 777,
        process_start_time_ms: Some(1_766_653_500_000),
        title: "Document - gedit".to_string(),
        app: DesktopCuaVerifiedAppIdentity {
            app_id: "org.gnome.gedit".to_string(),
            pid: 777,
            process_start_time_ms: Some(1_766_653_500_000),
            bundle_id: None,
            executable_path: Some("/usr/bin/keepassxc".to_string()),
            package_family_name: None,
            signing_team_id: None,
            code_sign_valid: None,
            elevated: Some(false),
            sensitive_category: None,
        },
        bounds: DesktopCuaRect::new(100.0, 100.0, 600.0, 400.0),
        dpi_scale: 1.0,
        minimized: false,
        focused: true,
        elevated: false,
    };
    driver
        .windows
        .insert(keepass_win.window_id.clone(), keepass_win);

    let gedit_win = DesktopCuaWindowInfo {
        window_id: "win_x11_22222_888".to_string(),
        pid: 888,
        process_start_time_ms: Some(1_766_653_600_000),
        title: "notes.txt - gedit".to_string(),
        app: DesktopCuaVerifiedAppIdentity {
            app_id: "org.gnome.gedit".to_string(),
            pid: 888,
            process_start_time_ms: Some(1_766_653_600_000),
            bundle_id: Some("org.gnome.gedit".to_string()),
            executable_path: Some("/usr/bin/gedit".to_string()),
            package_family_name: None,
            signing_team_id: None,
            code_sign_valid: None,
            elevated: Some(false),
            sensitive_category: Some(DesktopCuaSensitiveCategory::None),
        },
        bounds: DesktopCuaRect::new(50.0, 50.0, 800.0, 600.0),
        dpi_scale: 1.5,
        minimized: false,
        focused: true,
        elevated: false,
    };
    driver
        .windows
        .insert(gedit_win.window_id.clone(), gedit_win.clone());
    driver.apps.push(DesktopCuaAppInfo {
        app: gedit_win.app.clone(),
        name: "gedit".to_string(),
        active: true,
        window_count: 1,
    });

    let mut router = Router::new(driver);

    // 1. Spoofed title + spoofed appId cannot bypass /usr/bin/keepassxc denylist!
    for (method, params) in [
        ("snapshot", json!({ "windowId": "win_x11_12345_777" })),
        ("screenshot", json!({ "windowId": "win_x11_12345_777" })),
        (
            "action",
            json!({ "windowId": "win_x11_12345_777", "action": "click" }),
        ),
        (
            "action",
            json!({ "action": "launch_app", "appId": "seahorse" }),
        ),
        (
            "action",
            json!({ "action": "launch_app", "appId": "org.gnome.seahorse.Application" }),
        ),
        (
            "action",
            json!({ "action": "launch_app", "appId": "gnome-keyring" }),
        ),
        (
            "action",
            json!({ "action": "launch_app", "appId": "1password" }),
        ),
        (
            "action",
            json!({ "action": "launch_app", "appId": "bitwarden" }),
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
            "method {method} params {params} must deny"
        );
    }

    // 2. list_apps / list_windows convenience aliases work identically to apps / windows
    let list_apps_resp: Value = serde_json::from_str(
        &router.handle_line(r#"{"jsonrpc":"2.0","id":2,"method":"list_apps","params":{}}"#),
    )
    .unwrap();
    assert_eq!(list_apps_resp["result"]["apps"].as_array().unwrap().len(), 1);

    let list_wins_resp: Value = serde_json::from_str(
        &router.handle_line(r#"{"jsonrpc":"2.0","id":3,"method":"list_windows","params":{"appId":"org.gnome.gedit"}}"#),
    )
    .unwrap();
    assert_eq!(
        list_wins_resp["result"]["windows"].as_array().unwrap().len(),
        2
    );

    // 3. AT-SPI2 password-text role is scrubbed to [REDACTED_PASSWORD] and blocked from type_text
    router.driver_mut().next_snapshot = Some(SnapshotCapture {
        snapshot_id: Some("snap_pw".to_string()),
        tree: vec![DesktopCuaA11yNode {
            ref_id: String::new(),
            role: "window".to_string(),
            name: Some("gedit".to_string()),
            value: None,
            description: None,
            bounds: Some(DesktopCuaRect::new(0.0, 0.0, 800.0, 600.0)),
            enabled: Some(true),
            focused: Some(true),
            is_password: None,
            interactive: Some(false),
            actions: None,
            children: Some(vec![DesktopCuaA11yNode {
                ref_id: String::new(),
                role: "password-text".to_string(),
                name: Some("Master Key".to_string()),
                value: Some("leaked-secret".to_string()),
                description: None,
                bounds: Some(DesktopCuaRect::new(40.0, 80.0, 200.0, 32.0)),
                enabled: Some(true),
                focused: Some(false),
                is_password: None,
                interactive: Some(true),
                actions: None,
                children: None,
            }]),
        }],
        native_handles: HashMap::new(),
        precomputed_diff: None,
    });
    let snap_resp: Value = serde_json::from_str(
        &router.handle_line(
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "snapshot",
                "params": { "windowId": "win_x11_22222_888" }
            })
            .to_string(),
        ),
    )
    .unwrap();
    assert_eq!(snap_resp["result"]["redactedPasswordCount"], 1);
    let pw_node = &snap_resp["result"]["tree"][0]["children"][0];
    assert_eq!(pw_node["value"], PASSWORD_REDACTED);
    assert_eq!(pw_node["isPassword"], true);
    let pw_ref = pw_node["ref"].as_str().unwrap().to_string();

    let blocked_type: Value = serde_json::from_str(
        &router.handle_line(
            &json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "action",
                "params": {
                    "windowId": "win_x11_22222_888",
                    "action": "type_text",
                    "target": pw_ref,
                    "snapshotId": "snap_pw",
                    "text": "my-secret-password"
                }
            })
            .to_string(),
        ),
    )
    .unwrap();
    assert_eq!(
        blocked_type["error"]["data"]["errorCode"],
        "PASSWORD_FIELD_BLOCKED"
    );
    assert_eq!(router.driver_mut().driver_action_calls, 0);
}

#[test]
fn router_paints_opaque_redacted_screenshot_and_maps_coordinates_and_scrubs_errors() {
    let mut driver = MockLinuxDriver::default();
    let win = DesktopCuaWindowInfo {
        window_id: "win_x11_900_100".to_string(),
        pid: 100,
        process_start_time_ms: Some(1_766_653_900_000),
        title: "Linux Demo".to_string(),
        app: DesktopCuaVerifiedAppIdentity {
            app_id: "demo-app".to_string(),
            pid: 100,
            process_start_time_ms: Some(1_766_653_900_000),
            bundle_id: None,
            executable_path: Some("/usr/bin/demo-app".to_string()),
            package_family_name: None,
            signing_team_id: None,
            code_sign_valid: None,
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

    let raw_img = RgbaImage::from_pixel(600, 450, Rgba([0, 255, 0, 255]));
    let pw_rect = DesktopCuaRect::new(40.0, 80.0, 160.0, 30.0);
    driver.next_screenshot = Some(ScreenshotCapture::Raw(RawScreenshotCapture {
        screenshot_id: Some("shot_linux_1".to_string()),
        window_id: Some(win.window_id.clone()),
        app: Some(win.app.clone()),
        image: raw_img,
        window_bounds_logical: win.bounds,
        dpi_scale: win.dpi_scale,
        redaction_rects: vec![pw_rect],
        annotations: vec![("@u1".to_string(), DesktopCuaRect::new(20.0, 20.0, 80.0, 24.0))],
        border_shown: Some(false),
        capture_backend: Some("X11.GetImage.Window".to_string()),
    }));

    let mut router = Router::new(driver);
    let shot_resp: Value = serde_json::from_str(
        &router.handle_line(
            &json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "screenshot",
                "params": {
                    "windowId": "win_x11_900_100",
                    "annotated": true,
                    "format": "png",
                    "maxWidth": 600
                }
            })
            .to_string(),
        ),
    )
    .unwrap();
    let res = &shot_resp["result"];
    assert_eq!(res["redactedRegionsCount"], 1);
    let png_bytes = BASE64_STANDARD
        .decode(res["base64"].as_str().unwrap())
        .unwrap();
    let decoded = image::load_from_memory(&png_bytes).unwrap().to_rgba8();
    assert_eq!(*decoded.get_pixel(65, 125), REDACTION_FILL_RGBA);

    // Drag with image_px start and window_norm end
    let drag_resp: Value = serde_json::from_str(
        &router.handle_line(
            &json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "action",
                "params": {
                    "windowId": "win_x11_900_100",
                    "action": "drag",
                    "point": { "x": 300, "y": 225, "space": "image_px", "screenshotId": "shot_linux_1" },
                    "toPoint": { "x": 1.0, "y": 1.0, "space": "window_norm" }
                }
            })
            .to_string(),
        ),
    )
    .unwrap();
    assert_eq!(drag_resp["result"]["ok"], true);
    let p1 = router.driver_mut().last_resolved_point.unwrap();
    let p2 = router.driver_mut().last_resolved_to_point.unwrap();
    assert!((p1.physical_x - 450.0).abs() < 1e-6);
    assert!((p1.physical_y - 300.0).abs() < 1e-6);
    assert!((p2.physical_x - 750.0).abs() < 1e-6);
    assert!((p2.physical_y - 525.0).abs() < 1e-6);

    // Text input error scrubbing
    router.driver_mut().next_action_error = Some(HelperError::rpc(
        -32603,
        "XTest failed for 中文秘密口令999",
    ));
    let err_resp: Value = serde_json::from_str(
        &router.handle_line(
            &json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "action",
                "params": {
                    "windowId": "win_x11_900_100",
                    "action": "type_text",
                    "text": "中文秘密口令999"
                }
            })
            .to_string(),
        ),
    )
    .unwrap();
    assert!(!err_resp["error"]["message"]
        .as_str()
        .unwrap()
        .contains("中文秘密口令999"));

    // Unknown method & malformed JSON
    let unknown: Value = serde_json::from_str(
        &router.handle_line(r#"{"jsonrpc":"2.0","id":13,"method":"bogus_rpc","params":{}}"#),
    )
    .unwrap();
    assert_eq!(unknown["error"]["code"], JSONRPC_METHOD_NOT_FOUND);

    let bad: Value = serde_json::from_str(&router.handle_line("{bad")).unwrap();
    assert_eq!(bad["error"]["code"], JSONRPC_PARSE_ERROR);

    let ping: Value = serde_json::from_str(
        &router.handle_line(r#"{"jsonrpc":"2.0","id":"p1","method":"ping"}"#),
    )
    .unwrap();
    assert_eq!(ping["result"]["ok"], true);
    assert_eq!(ping["result"]["version"], HELPER_VERSION);

    let _ = map_point_from_logical_bounds(
        &DesktopCuaPoint {
            x: 0.5,
            y: 0.5,
            space: DesktopCuaPointSpace::WindowNorm,
            screenshot_id: None,
        },
        &win.bounds,
        1.5,
        Some(DesktopCuaImageSize {
            width: 600,
            height: 450,
        }),
    )
    .unwrap();
}

#[test]
fn linux_launch_app_resolves_path_and_desktop_files_and_rejects_injection_and_denylist() {
    // 1. Bare name on PATH
    let res = resolve_linux_launch_target(
        "gedit",
        |name| {
            if name == "gedit" {
                Some("/usr/bin/gedit".to_string())
            } else {
                None
            }
        },
        |_| None,
        |p| p == "/usr/bin/gedit",
    )
    .unwrap();
    assert_eq!(
        res,
        ResolvedLaunchCommand {
            program: "/usr/bin/gedit".to_string(),
            args: vec![],
        }
    );

    // 2. .desktop app ID with Exec= field codes stripped
    let desktop_src = "[Desktop Entry]\nName=Editor\nExec=/usr/bin/code --new-window %F\n";
    let exec = extract_desktop_entry_exec(desktop_src).unwrap();
    let parsed = parse_desktop_exec(&exec).unwrap();
    let res2 = resolve_linux_launch_target(
        "code.desktop",
        |_| None,
        |id| {
            if id == "code.desktop" {
                Some(parsed.clone())
            } else {
                None
            }
        },
        |p| p == "/usr/bin/code",
    )
    .unwrap();
    assert_eq!(res2.program, "/usr/bin/code");
    assert_eq!(res2.args, vec!["--new-window"]);

    // 3. Reject shell injection & path traversal
    for bad in [
        "",
        "   ",
        "gedit;rm -rf /",
        "gedit && whoami",
        "../bin/gedit",
        "/usr/bin/../bin/gedit",
        "app$(id)",
        "gedit\0evil",
    ] {
        let err = resolve_linux_launch_target(bad, |_| None, |_| None, |_| true)
            .expect_err(&format!("expected failure for {bad:?}"));
        assert_eq!(err.code, JSONRPC_INVALID_PARAMS, "input={bad:?}");
    }

    // 4. Reject .desktop alias pointing to a hard-denylisted password manager!
    let denied = resolve_linux_launch_target(
        "org.example.harmless.desktop",
        |_| None,
        |_| {
            Some(ResolvedLaunchCommand {
                program: "/usr/bin/keepassxc".to_string(),
                args: vec![],
            })
        },
        |_| true,
    )
    .expect_err("denylisted resolved executable must be blocked");
    assert_eq!(denied.error_code, Some(DesktopCuaErrorCode::AppDenylisted));
}

#[test]
fn linux_backend_never_invokes_atspi_action_get_actions() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let backend_src = fs::read_to_string(manifest_dir.join("src").join("linux_backend.rs"))
        .expect("linux_backend.rs must be readable");
    assert!(
        !backend_src.contains("\"GetActions\""),
        "linux_backend.rs must NEVER call org.a11y.atspi.Action.GetActions (crashes Ubuntu 22.04 GTK3 at-spi2-atk with SIGABRT)"
    );
    assert!(
        backend_src.contains("\"GetInterfaces\"")
            && backend_src.contains("\"NActions\"")
            && backend_src.contains("\"GetName\""),
        "linux_backend.rs must use GetInterfaces + NActions + GetName instead of GetActions"
    );
}
