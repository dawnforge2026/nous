use nous_cua_core::stdio::run_ndjson_stdio_loop;
use nous_cua_win::protocol::{HELPER_NAME, HELPER_VERSION};
use nous_cua_win::router::Router;

#[cfg(not(windows))]
use nous_cua_core::stdio::UnsupportedPlatformDriver;
#[cfg(not(windows))]
use nous_cua_win::protocol::DesktopCuaCapabilitiesParams;
#[cfg(not(windows))]
use nous_cua_win::router::DesktopCuaDriver;

fn main() {
    let args: Vec<String> = std::env::args().collect();

    // --version performs ZERO COM / UIA / WinRT initialization.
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
        #[cfg(windows)]
        let caps = {
            nous_cua_win::win_backend::init_dpi_awareness();
            nous_cua_win::win_backend::probe_capabilities()
        };

        #[cfg(not(windows))]
        let caps = UnsupportedPlatformDriver::new(
            HELPER_NAME,
            HELPER_VERSION,
            "nous-cua-win native backend is only supported on Windows.",
        )
        .capabilities(&DesktopCuaCapabilitiesParams::default())
        .expect("capabilities probe must be infallible");

        println!(
            "{}",
            serde_json::to_string(&caps).expect("capabilities serialization must succeed")
        );
        return;
    }

    #[cfg(windows)]
    {
        nous_cua_win::win_backend::init_dpi_awareness();
        let driver = nous_cua_win::win_backend::WinDesktopCuaDriver::new();
        run_ndjson_stdio_loop(Router::new(driver), HELPER_NAME);
    }

    #[cfg(not(windows))]
    {
        let driver = UnsupportedPlatformDriver::new(
            HELPER_NAME,
            HELPER_VERSION,
            "nous-cua-win native backend is only supported on Windows.",
        );
        run_ndjson_stdio_loop(Router::new(driver), HELPER_NAME);
    }
}
