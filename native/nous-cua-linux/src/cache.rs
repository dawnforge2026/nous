pub use nous_cua_core::cache::{
    bounds_drift_ratio, collect_annotation_targets, collect_password_rects, compute_tree_diff,
    count_nodes, redact_password_nodes, truncate_tree_to_limit, CachedScreenshotGeometry,
    NodeHandle, MAX_BOUNDS_DRIFT_RATIO, MAX_CACHED_SCREENSHOTS, MAX_CACHED_WINDOWS,
    MAX_NODES_PER_WINDOW, SNAPSHOT_TTL,
};

/// Live AT-SPI2 D-Bus reference `(bus_name, object_path)` for an accessibility node.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AtspiNodeRef {
    pub bus_name: String,
    pub object_path: String,
}

impl NodeHandle for AtspiNodeRef {
    fn stable_key(&self) -> String {
        format!("atspi:{}:{}", self.bus_name, self.object_path)
    }
}

pub type CachedNode = nous_cua_core::cache::CachedNode<AtspiNodeRef>;
pub type CachedSnapshot = nous_cua_core::cache::CachedSnapshot<AtspiNodeRef>;
pub type SnapshotCache = nous_cua_core::cache::SnapshotCache<AtspiNodeRef>;
