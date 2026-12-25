use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=nous-cua-win.manifest");
    println!("cargo:rerun-if-changed=build.rs");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    if target_os == "windows" && target_env == "msvc" {
        let manifest_dir = PathBuf::from(
            env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR must be set"),
        );
        let manifest_path = manifest_dir.join("nous-cua-win.manifest");
        println!("cargo:rustc-link-arg-bin=nous-cua-win=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg-bin=nous-cua-win=/MANIFESTUAC:NO");
        println!(
            "cargo:rustc-link-arg-bin=nous-cua-win=/MANIFESTINPUT:{}",
            manifest_path.display()
        );
    }
}
