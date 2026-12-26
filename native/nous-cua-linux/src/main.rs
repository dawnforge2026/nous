use nous_cua_linux::protocol::{HELPER_NAME, HELPER_VERSION};
use nous_cua_linux::router::{DesktopCuaDriver, Router};
use std::io::{self, BufRead, Write};

#[cfg(not(target_os = "linux"))]
use nous_cua_linux::cache::CachedNode;
#[cfg(not(target_os = "linux"))]
use nous_cua_linux::protocol::{
    DesktopCuaActionParams, DesktopCuaActionResult, DesktopCuaAppsParams, DesktopCuaAppsResult,
    DesktopCuaCapabilities, DesktopCuaCapabilitiesParams, DesktopCuaErrorCode, DesktopCuaProvider,
    DesktopCuaRect, DesktopCuaScreenshotParams, DesktopCuaSessionState, DesktopCuaSnapshotParams,
    DesktopCuaWindowInfo, DesktopCuaWindowsParams, DesktopCuaWindowsResult, HelperError,
};
#[cfg(not(target_os = "linux"))]
use nous_cua_linux::router::{ResolvedPoint, ScreenshotCapture, SnapshotCapture};

#[cfg(not(target_os = "linux"))]
struct UnsupportedPlatformDriver;

#[cfg(not(target_os = "linux"))]
impl DesktopCuaDriver for UnsupportedPlatformDriver {
    fn capabilities(
        &mut self,
        _params: &DesktopCuaCapabilitiesParams,
    ) -> Result<DesktopCuaCapabilities, HelperError> {
        Ok(DesktopCuaCapabilities {
            available: false,
            provider: DesktopCuaProvider::None,
            background_input: false,
            helper_version: Some(HELPER_VERSION.to_string()),
            responsible_process: Some(HELPER_NAME.to_string()),
            session_state: Some(DesktopCuaSessionState::Unknown),
            permissions: None,
            unavailable_reason: Some(DesktopCuaErrorCode::HelperUnavailable),
        })
    }

    fn list_apps(
        &mut self,
        _params: &DesktopCuaAppsParams,
    ) -> Result<DesktopCuaAppsResult, HelperError> {
        Err(HelperError::cua(
            DesktopCuaErrorCode::HelperUnavailable,
            "nous-cua-linux native backend is only supported on Linux.",
        ))
    }

    fn list_windows(
        &mut self,
        _params: &DesktopCuaWindowsParams,
    ) -> Result<DesktopCuaWindowsResult, HelperError> {
        Err(HelperError::cua(
            DesktopCuaErrorCode::HelperUnavailable,
            "nous-cua-linux native backend is only supported on Linux.",
        ))
    }

    fn get_window(&mut self, _window_id: &str) -> Result<DesktopCuaWindowInfo, HelperError> {
        Err(HelperError::cua(
            DesktopCuaErrorCode::HelperUnavailable,
            "nous-cua-linux native backend is only supported on Linux.",
        ))
    }

    fn capture_snapshot(
        &mut self,
        _window: &DesktopCuaWindowInfo,
        _params: &DesktopCuaSnapshotParams,
    ) -> Result<SnapshotCapture, HelperError> {
        Err(HelperError::cua(
            DesktopCuaErrorCode::HelperUnavailable,
            "nous-cua-linux native backend is only supported on Linux.",
        ))
    }

    fn capture_screenshot(
        &mut self,
        _window: Option<&DesktopCuaWindowInfo>,
        _params: &DesktopCuaScreenshotParams,
        _cached_password_rects: &[DesktopCuaRect],
        _cached_annotations: &[(String, DesktopCuaRect)],
    ) -> Result<ScreenshotCapture, HelperError> {
        Err(HelperError::cua(
            DesktopCuaErrorCode::HelperUnavailable,
            "nous-cua-linux native backend is only supported on Linux.",
        ))
    }

    fn execute_action(
        &mut self,
        _window: Option<&DesktopCuaWindowInfo>,
        _params: &DesktopCuaActionParams,
        _target: Option<&CachedNode>,
        _resolved_point: Option<ResolvedPoint>,
        _resolved_to_point: Option<ResolvedPoint>,
    ) -> Result<DesktopCuaActionResult, HelperError> {
        Err(HelperError::cua(
            DesktopCuaErrorCode::HelperUnavailable,
            "nous-cua-linux native backend is only supported on Linux.",
        ))
    }
}

fn run_ndjson_loop<D: DesktopCuaDriver>(mut router: Router<D>) {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(err) => {
                eprintln!("[nous-cua-linux] stdin read error: {err}");
                break;
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let response_line = router.handle_line(trimmed);
        if writeln!(out, "{response_line}").is_err() || out.flush().is_err() {
            break;
        }
        if router.should_exit() {
            break;
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();

    // --version performs ZERO X11 / D-Bus initialization.
    if args.iter().any(|a| a == "--version" || a == "-V") {
        let payload = serde_json::json!({
            "name": HELPER_NAME,
            "version": HELPER_VERSION,
        });
        println!("{payload}");
        return;
    }

    // --probe prints stateless DesktopCuaCapabilities JSON and exits 0 with zero lingering threads.
    if args.iter().any(|a| a == "--probe") {
        #[cfg(target_os = "linux")]
        let caps = nous_cua_linux::linux_backend::probe_capabilities();

        #[cfg(not(target_os = "linux"))]
        let caps = UnsupportedPlatformDriver
            .capabilities(&DesktopCuaCapabilitiesParams::default())
            .expect("capabilities probe must be infallible");

        println!(
            "{}",
            serde_json::to_string(&caps).expect("capabilities serialization must succeed")
        );
        return;
    }

    #[cfg(target_os = "linux")]
    {
        let driver = nous_cua_linux::linux_backend::LinuxDesktopCuaDriver::new();
        run_ndjson_loop(Router::new(driver));
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = (DesktopCuaProvider::None, DesktopCuaSessionState::Unknown);
        run_ndjson_loop(Router::new(UnsupportedPlatformDriver));
    }
}
