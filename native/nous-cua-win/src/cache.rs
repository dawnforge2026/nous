pub use nous_cua_core::cache::{
    bounds_drift_ratio, collect_annotation_targets, collect_password_rects, compute_tree_diff,
    count_nodes, redact_password_nodes, truncate_tree_to_limit, CachedScreenshotGeometry,
    NodeHandle, MAX_BOUNDS_DRIFT_RATIO, MAX_CACHED_SCREENSHOTS, MAX_CACHED_WINDOWS,
    MAX_NODES_PER_WINDOW, SNAPSHOT_TTL,
};

pub type CachedNode = nous_cua_core::cache::CachedNode<Vec<i32>>;
pub type CachedSnapshot = nous_cua_core::cache::CachedSnapshot<Vec<i32>>;
pub type SnapshotCache = nous_cua_core::cache::SnapshotCache<Vec<i32>>;
