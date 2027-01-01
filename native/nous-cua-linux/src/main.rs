use nous_cua_core::stdio::run_ndjson_stdio_loop;
use nous_cua_linux::protocol::{HELPER_NAME, HELPER_VERSION};
use nous_cua_linux::router::Router;

#[cfg(not(target_os = "linux"))]
use nous_cua_core::stdio::UnsupportedPlatformDriver;
#[cfg(not(target_os = "linux"))]
use nous_cua_linux::protocol::DesktopCuaCapabilitiesParams;
#[cfg(not(target_os = "linux"))]
use nous_cua_linux::router::DesktopCuaDriver;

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
        let caps = UnsupportedPlatformDriver::new(
            HELPER_NAME,
            HELPER_VERSION,
            "nous-cua-linux native backend is only supported on Linux.",
        )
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
        run_ndjson_stdio_loop(Router::new(driver), HELPER_NAME);
    }

    #[cfg(not(target_os = "linux"))]
    {
        let driver = UnsupportedPlatformDriver::new(
            HELPER_NAME,
            HELPER_VERSION,
            "nous-cua-linux native backend is only supported on Linux.",
        );
        run_ndjson_stdio_loop(Router::new(driver), HELPER_NAME);
    }
}
