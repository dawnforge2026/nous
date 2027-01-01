pub use nous_cua_core::router::{
    is_sensitive_redaction_window, DesktopCuaDriver, HumanInputPreemptionGuard, LiveElementProbe,
    RawScreenshotCapture, ResolvedPoint, Router, ScreenshotCapture,
};

pub type SnapshotCapture = nous_cua_core::router::SnapshotCapture<crate::cache::AtspiNodeRef>;
