use crate::protocol::{
    DesktopCuaA11yNode, DesktopCuaErrorCode, DesktopCuaImageSize, DesktopCuaRect,
    DesktopCuaTreeDiff, DesktopCuaTreeDiffChange, HelperError, PASSWORD_REDACTED,
};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fmt::Debug;
use std::time::{Duration, Instant};

pub const MAX_CACHED_WINDOWS: usize = 8;
pub const MAX_CACHED_SCREENSHOTS: usize = 16;
pub const MAX_NODES_PER_WINDOW: usize = 2_000;
pub const SNAPSHOT_TTL: Duration = Duration::from_secs(300);
pub const MAX_BOUNDS_DRIFT_RATIO: f64 = 0.50;

/// Platform-specific native accessibility handle stored alongside each cached `@uN` node
/// (e.g., Linux AT-SPI2 `(bus_name, object_path)` or Windows UIA `RuntimeId` `Vec<i32>`).
pub trait NodeHandle: Clone + Debug {
    fn stable_key(&self) -> String;
}

impl NodeHandle for () {
    fn stable_key(&self) -> String {
        String::new()
    }
}

impl NodeHandle for Vec<i32> {
    fn stable_key(&self) -> String {
        format!("rid:{self:?}")
    }
}

impl NodeHandle for String {
    fn stable_key(&self) -> String {
        format!("handle:{self}")
    }
}

#[derive(Debug, Clone)]
pub struct CachedNode<H: NodeHandle = Vec<i32>> {
    pub ref_id: String,
    pub role: String,
    pub name: Option<String>,
    pub bounds: Option<DesktopCuaRect>,
    pub is_password: bool,
    pub interactive: bool,
    pub native_handle: Option<H>,
}

#[derive(Debug, Clone)]
pub struct CachedSnapshot<H: NodeHandle = Vec<i32>> {
    pub snapshot_id: String,
    pub window_id: String,
    pub pid: u32,
    pub process_start_time_ms: Option<u64>,
    pub bounds: DesktopCuaRect,
    pub dpi_scale: f64,
    pub tree: Vec<DesktopCuaA11yNode>,
    pub nodes: HashMap<String, CachedNode<H>>,
    pub created_at: Instant,
    pub last_accessed: Instant,
}

#[derive(Debug, Clone)]
pub struct CachedScreenshotGeometry {
    pub screenshot_id: String,
    pub window_id: String,
    pub window_bounds_logical: DesktopCuaRect,
    pub crop_bounds_logical: Option<DesktopCuaRect>,
    pub image_size_px: DesktopCuaImageSize,
    pub dpi_scale: f64,
    pub created_at: Instant,
}

#[derive(Debug, Clone)]
struct WindowSnapshotSlot<H: NodeHandle> {
    snapshots: Vec<CachedSnapshot<H>>,
    next_ref_index: u32,
    key_to_ref: HashMap<String, String>,
    last_accessed: Instant,
    has_stored_snapshot: bool,
}

#[derive(Debug)]
pub struct SnapshotCache<H: NodeHandle = Vec<i32>> {
    windows: HashMap<String, WindowSnapshotSlot<H>>,
    screenshots: HashMap<String, CachedScreenshotGeometry>,
    next_snapshot_seq: u64,
    next_screenshot_seq: u64,
    ttl: Duration,
    max_windows: usize,
    max_nodes_per_window: usize,
}

impl<H: NodeHandle> Default for SnapshotCache<H> {
    fn default() -> Self {
        Self::new(SNAPSHOT_TTL, MAX_CACHED_WINDOWS, MAX_NODES_PER_WINDOW)
    }
}

impl<H: NodeHandle> SnapshotCache<H> {
    pub fn new(ttl: Duration, max_windows: usize, max_nodes_per_window: usize) -> Self {
        Self {
            windows: HashMap::new(),
            screenshots: HashMap::new(),
            next_snapshot_seq: 0,
            next_screenshot_seq: 0,
            ttl,
            max_windows: max_windows.max(1),
            max_nodes_per_window: max_nodes_per_window.max(1),
        }
    }

    pub fn next_snapshot_id(&mut self) -> String {
        self.next_snapshot_seq += 1;
        format!("snap_{:03}", self.next_snapshot_seq)
    }

    pub fn next_screenshot_id(&mut self) -> String {
        self.next_screenshot_seq += 1;
        format!("shot_{:03}", self.next_screenshot_seq)
    }

    pub fn purge_expired(&mut self, now: Instant) {
        let ttl = self.ttl;
        self.windows.retain(|_, slot| {
            slot.snapshots
                .retain(|snap| now.saturating_duration_since(snap.created_at) <= ttl);
            !slot.snapshots.is_empty()
                || (!slot.has_stored_snapshot
                    && now.saturating_duration_since(slot.last_accessed) <= ttl)
        });
        self.screenshots
            .retain(|_, shot| now.saturating_duration_since(shot.created_at) <= ttl);
    }

    /// Assigns deterministic `@u0`, `@u1`, ... references to any node with an empty `ref_id`,
    /// reusing stable ref IDs across snapshots of the same window when possible.
    /// Existing non-empty `ref_id` values are preserved and tracked so future refs never collide.
    pub fn assign_refs(
        &mut self,
        window_id: &str,
        tree: &mut Vec<DesktopCuaA11yNode>,
        native_handles: &HashMap<String, H>,
        now: Instant,
    ) -> HashMap<String, H> {
        self.purge_expired(now);
        truncate_tree_to_limit(tree, self.max_nodes_per_window);

        let slot = self
            .windows
            .entry(window_id.to_string())
            .or_insert_with(|| WindowSnapshotSlot {
                snapshots: Vec::new(),
                next_ref_index: 0,
                key_to_ref: HashMap::new(),
                last_accessed: now,
                has_stored_snapshot: false,
            });
        slot.last_accessed = now;

        let mut used_refs: HashSet<String> = HashSet::new();
        let mut resolved_handles = HashMap::new();
        let mut counter = 0usize;

        assign_refs_recursive(
            tree,
            "root",
            slot,
            &mut used_refs,
            native_handles,
            &mut resolved_handles,
            &mut counter,
        );

        resolved_handles
    }

    #[allow(clippy::too_many_arguments)]
    pub fn store_snapshot(
        &mut self,
        snapshot_id: String,
        window_id: String,
        pid: u32,
        process_start_time_ms: Option<u64>,
        bounds: DesktopCuaRect,
        dpi_scale: f64,
        tree: Vec<DesktopCuaA11yNode>,
        native_handles: HashMap<String, H>,
        now: Instant,
    ) {
        self.purge_expired(now);

        let mut nodes = HashMap::new();
        index_nodes_recursive(&tree, &native_handles, &mut nodes);

        let cached = CachedSnapshot {
            snapshot_id,
            window_id: window_id.clone(),
            pid,
            process_start_time_ms,
            bounds,
            dpi_scale,
            tree,
            nodes,
            created_at: now,
            last_accessed: now,
        };

        let slot = self
            .windows
            .entry(window_id.clone())
            .or_insert_with(|| WindowSnapshotSlot {
                snapshots: Vec::new(),
                next_ref_index: 0,
                key_to_ref: HashMap::new(),
                last_accessed: now,
                has_stored_snapshot: false,
            });
        slot.last_accessed = now;
        slot.has_stored_snapshot = true;

        for ref_id in cached.nodes.keys() {
            if let Some(num) = parse_ref_number(ref_id) {
                if num >= slot.next_ref_index {
                    slot.next_ref_index = num + 1;
                }
            }
        }

        slot.snapshots.push(cached);
        if slot.snapshots.len() > 4 {
            let excess = slot.snapshots.len() - 4;
            slot.snapshots.drain(0..excess);
        }

        while self.windows.len() > self.max_windows {
            if let Some(oldest_key) = self
                .windows
                .iter()
                .filter(|(k, _)| k.as_str() != window_id.as_str())
                .min_by_key(|(_, v)| v.last_accessed)
                .map(|(k, _)| k.clone())
            {
                self.windows.remove(&oldest_key);
            } else {
                break;
            }
        }
    }

    pub fn get_snapshot(
        &mut self,
        window_id: &str,
        snapshot_id: Option<&str>,
        now: Instant,
    ) -> Option<&CachedSnapshot<H>> {
        self.purge_expired(now);
        let slot = self.windows.get_mut(window_id)?;
        slot.last_accessed = now;

        let idx = if let Some(sid) = snapshot_id {
            slot.snapshots.iter().rposition(|s| s.snapshot_id == sid)?
        } else {
            slot.snapshots.len().checked_sub(1)?
        };
        slot.snapshots[idx].last_accessed = now;
        Some(&slot.snapshots[idx])
    }

    pub fn store_screenshot_geometry(&mut self, geom: CachedScreenshotGeometry, now: Instant) {
        self.purge_expired(now);
        let id = geom.screenshot_id.clone();
        self.screenshots.insert(id.clone(), geom);
        while self.screenshots.len() > MAX_CACHED_SCREENSHOTS {
            if let Some(oldest_id) = self
                .screenshots
                .iter()
                .filter(|(k, _)| k.as_str() != id.as_str())
                .min_by_key(|(_, v)| v.created_at)
                .map(|(k, _)| k.clone())
            {
                self.screenshots.remove(&oldest_id);
            } else {
                break;
            }
        }
    }

    pub fn get_screenshot_geometry(
        &mut self,
        screenshot_id: &str,
        now: Instant,
    ) -> Option<CachedScreenshotGeometry> {
        self.purge_expired(now);
        self.screenshots.get(screenshot_id).cloned()
    }

    pub fn latest_screenshot_for_window(
        &mut self,
        window_id: &str,
        now: Instant,
    ) -> Option<CachedScreenshotGeometry> {
        self.purge_expired(now);
        self.screenshots
            .values()
            .filter(|s| s.window_id == window_id)
            .max_by_key(|s| s.created_at)
            .cloned()
    }

    pub fn cached_window_count(&self) -> usize {
        self.windows.len()
    }

    pub fn cached_screenshot_count(&self) -> usize {
        self.screenshots.len()
    }

    /// Validates an `@uN` target reference against cached snapshot metadata and live window/element
    /// attributes (`pid`, `processStartTimeMs`, `windowId`, `role`, `boundsDrift <= 50%`).
    #[allow(clippy::too_many_arguments)]
    pub fn validate_element_ref(
        &mut self,
        window_id: &str,
        snapshot_id: Option<&str>,
        target_ref: &str,
        live_pid: u32,
        live_process_start_time_ms: Option<u64>,
        live_element: Option<(&str, Option<DesktopCuaRect>)>,
        now: Instant,
    ) -> Result<CachedNode<H>, HelperError> {
        let stale = |reason: &str| {
            HelperError::cua(
                DesktopCuaErrorCode::StaleElementRef,
                format!(
                    "Element reference {target_ref} is stale or no longer matches verified bounds/role ({reason})."
                ),
            )
            .with_window_id(window_id)
            .with_target(target_ref)
        };

        let snap = self
            .get_snapshot(window_id, snapshot_id, now)
            .ok_or_else(|| stale("snapshot not found or expired"))?;

        if snap.window_id != window_id {
            return Err(stale("windowId mismatch"));
        }

        if snap.pid != live_pid {
            return Err(stale("process pid changed"));
        }

        if let (Some(cached_ts), Some(live_ts)) =
            (snap.process_start_time_ms, live_process_start_time_ms)
        {
            if cached_ts != live_ts {
                return Err(stale("process start time changed (pid reused)"));
            }
        }

        let node = snap
            .nodes
            .get(target_ref)
            .cloned()
            .ok_or_else(|| stale("ref missing from snapshot"))?;

        if let Some((live_role, live_bounds)) = live_element {
            if !node.role.eq_ignore_ascii_case(live_role) {
                return Err(stale("element role changed"));
            }
            if let (Some(old_bounds), Some(new_bounds)) = (node.bounds, live_bounds) {
                let drift = bounds_drift_ratio(&old_bounds, &new_bounds);
                if drift > MAX_BOUNDS_DRIFT_RATIO {
                    return Err(stale("element bounds drifted > 50%"));
                }
            }
        }

        Ok(node)
    }
}

fn parse_ref_number(ref_id: &str) -> Option<u32> {
    ref_id.strip_prefix("@u")?.parse::<u32>().ok()
}

fn assign_refs_recursive<H: NodeHandle>(
    nodes: &mut [DesktopCuaA11yNode],
    parent_path: &str,
    slot: &mut WindowSnapshotSlot<H>,
    used_refs: &mut HashSet<String>,
    native_handles: &HashMap<String, H>,
    resolved_handles: &mut HashMap<String, H>,
    counter: &mut usize,
) {
    for (idx, node) in nodes.iter_mut().enumerate() {
        let ordinal_key = format!("__ord_{}", *counter);
        *counter += 1;

        let path_key = format!(
            "{}/{}:{}#{}",
            parent_path,
            node.role.to_lowercase(),
            node.name.as_deref().unwrap_or(""),
            idx
        );

        let maybe_handle = native_handles
            .get(&node.ref_id)
            .or_else(|| native_handles.get(&ordinal_key))
            .cloned();

        let stable_key = match maybe_handle.as_ref() {
            Some(handle) => {
                let key = handle.stable_key();
                if key.is_empty() {
                    path_key
                } else {
                    key
                }
            }
            None => path_key,
        };

        if node.ref_id.is_empty() {
            if let Some(existing) = slot.key_to_ref.get(&stable_key) {
                if !used_refs.contains(existing) {
                    node.ref_id = existing.clone();
                }
            }
            if node.ref_id.is_empty() {
                loop {
                    let candidate = format!("@u{}", slot.next_ref_index);
                    slot.next_ref_index += 1;
                    if !used_refs.contains(&candidate) {
                        node.ref_id = candidate;
                        break;
                    }
                }
            }
        } else if let Some(num) = parse_ref_number(&node.ref_id) {
            if num >= slot.next_ref_index {
                slot.next_ref_index = num + 1;
            }
        }

        used_refs.insert(node.ref_id.clone());
        slot.key_to_ref.insert(stable_key, node.ref_id.clone());
        if let Some(handle) = maybe_handle {
            resolved_handles.insert(node.ref_id.clone(), handle);
        }

        if let Some(children) = node.children.as_mut() {
            let child_parent = format!("{}/{}", parent_path, node.ref_id);
            assign_refs_recursive(
                children,
                &child_parent,
                slot,
                used_refs,
                native_handles,
                resolved_handles,
                counter,
            );
        }
    }
}

fn index_nodes_recursive<H: NodeHandle>(
    nodes: &[DesktopCuaA11yNode],
    native_handles: &HashMap<String, H>,
    out: &mut HashMap<String, CachedNode<H>>,
) {
    for node in nodes {
        out.insert(
            node.ref_id.clone(),
            CachedNode {
                ref_id: node.ref_id.clone(),
                role: node.role.clone(),
                name: node.name.clone(),
                bounds: node.bounds,
                is_password: node.is_password_node(),
                interactive: node.interactive.unwrap_or(false),
                native_handle: native_handles.get(&node.ref_id).cloned(),
            },
        );
        if let Some(children) = node.children.as_deref() {
            index_nodes_recursive(children, native_handles, out);
        }
    }
}

/// Computes normalized bounds drift ratio (`0.0` = identical, `> 0.50` = stale).
pub fn bounds_drift_ratio(old: &DesktopCuaRect, new: &DesktopCuaRect) -> f64 {
    let (old_cx, old_cy) = old.center();
    let (new_cx, new_cy) = new.center();
    let ref_w = old.width.max(1.0);
    let ref_h = old.height.max(1.0);
    let dx = (old_cx - new_cx).abs() / ref_w;
    let dy = (old_cy - new_cy).abs() / ref_h;
    let dw = (old.width - new.width).abs() / ref_w;
    let dh = (old.height - new.height).abs() / ref_h;
    dx.max(dy).max(dw).max(dh)
}

/// Recursively scrubs any password field value to `[REDACTED_PASSWORD]` and returns the count
/// of redacted password nodes.
pub fn redact_password_nodes(nodes: &mut [DesktopCuaA11yNode]) -> u32 {
    let mut count = 0u32;
    for node in nodes.iter_mut() {
        if node.is_password_node() {
            node.is_password = Some(true);
            node.value = Some(PASSWORD_REDACTED.to_string());
            count += 1;
        }
        if let Some(children) = node.children.as_mut() {
            count += redact_password_nodes(children);
        }
    }
    count
}

/// Counts all nodes in a tree recursively.
pub fn count_nodes(nodes: &[DesktopCuaA11yNode]) -> u32 {
    let mut total = 0u32;
    for node in nodes {
        total += 1;
        if let Some(children) = node.children.as_deref() {
            total += count_nodes(children);
        }
    }
    total
}

/// Truncates a tree in pre-order to stay strictly within `max_nodes`.
pub fn truncate_tree_to_limit(nodes: &mut Vec<DesktopCuaA11yNode>, max_nodes: usize) {
    let mut remaining = max_nodes;
    truncate_recursive(nodes, &mut remaining);
}

fn truncate_recursive(nodes: &mut Vec<DesktopCuaA11yNode>, remaining: &mut usize) {
    let mut keep = 0usize;
    for node in nodes.iter_mut() {
        if *remaining == 0 {
            break;
        }
        *remaining -= 1;
        keep += 1;
        if let Some(children) = node.children.as_mut() {
            truncate_recursive(children, remaining);
            if children.is_empty() {
                node.children = None;
            }
        }
    }
    nodes.truncate(keep);
}

/// Collects bounding rectangles for all password fields in a snapshot tree.
pub fn collect_password_rects(nodes: &[DesktopCuaA11yNode]) -> Vec<DesktopCuaRect> {
    let mut rects = Vec::new();
    collect_password_rects_recursive(nodes, &mut rects);
    rects
}

fn collect_password_rects_recursive(nodes: &[DesktopCuaA11yNode], out: &mut Vec<DesktopCuaRect>) {
    for node in nodes {
        if node.is_password_node() {
            if let Some(rect) = node.bounds {
                if rect.width > 0.0 && rect.height > 0.0 {
                    out.push(rect);
                }
            }
        }
        if let Some(children) = node.children.as_deref() {
            collect_password_rects_recursive(children, out);
        }
    }
}

/// Collects `(ref_id, bounds)` pairs for interactive elements suitable for screenshot annotation.
pub fn collect_annotation_targets(nodes: &[DesktopCuaA11yNode]) -> Vec<(String, DesktopCuaRect)> {
    let mut targets = Vec::new();
    collect_annotation_targets_recursive(nodes, &mut targets);
    targets
}

fn collect_annotation_targets_recursive(
    nodes: &[DesktopCuaA11yNode],
    out: &mut Vec<(String, DesktopCuaRect)>,
) {
    for node in nodes {
        if node.interactive == Some(true) {
            if let Some(rect) = node.bounds {
                if rect.width > 0.0 && rect.height > 0.0 {
                    out.push((node.ref_id.clone(), rect));
                }
            }
        }
        if let Some(children) = node.children.as_deref() {
            collect_annotation_targets_recursive(children, out);
        }
    }
}

/// Computes a structured diff (`added`, `removedRefs`, `changed`) between two snapshot trees.
pub fn compute_tree_diff(
    base_snapshot_id: &str,
    previous: &[DesktopCuaA11yNode],
    current: &[DesktopCuaA11yNode],
) -> DesktopCuaTreeDiff {
    let mut prev_order: Vec<&DesktopCuaA11yNode> = Vec::new();
    flatten_nodes(previous, &mut prev_order);
    let mut curr_order: Vec<&DesktopCuaA11yNode> = Vec::new();
    flatten_nodes(current, &mut curr_order);

    let prev_map: HashMap<&str, &DesktopCuaA11yNode> = prev_order
        .iter()
        .map(|node| (node.ref_id.as_str(), *node))
        .collect();
    let curr_set: HashSet<&str> = curr_order
        .iter()
        .map(|node| node.ref_id.as_str())
        .collect();

    let mut added = Vec::new();
    let mut changed = Vec::new();

    for node in curr_order {
        match prev_map.get(node.ref_id.as_str()) {
            None => {
                let mut shallow = node.clone();
                shallow.children = None;
                added.push(shallow);
            }
            Some(old) => {
                let fields = diff_node_fields(old, node);
                if !fields.is_empty() {
                    changed.push(DesktopCuaTreeDiffChange {
                        ref_id: node.ref_id.clone(),
                        fields,
                    });
                }
            }
        }
    }

    let removed_refs = prev_order
        .into_iter()
        .filter(|node| !curr_set.contains(node.ref_id.as_str()))
        .map(|node| node.ref_id.clone())
        .collect();

    DesktopCuaTreeDiff {
        base_snapshot_id: base_snapshot_id.to_string(),
        added,
        removed_refs,
        changed,
    }
}

fn flatten_nodes<'a>(nodes: &'a [DesktopCuaA11yNode], out: &mut Vec<&'a DesktopCuaA11yNode>) {
    for node in nodes {
        out.push(node);
        if let Some(children) = node.children.as_deref() {
            flatten_nodes(children, out);
        }
    }
}

fn diff_node_fields(old: &DesktopCuaA11yNode, new: &DesktopCuaA11yNode) -> Map<String, Value> {
    let mut fields = Map::new();
    if old.role != new.role {
        fields.insert("role".to_string(), Value::String(new.role.clone()));
    }
    if old.name != new.name {
        fields.insert(
            "name".to_string(),
            new.name
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
    }
    if old.value != new.value {
        let safe_val = if new.is_password_node() {
            Some(PASSWORD_REDACTED.to_string())
        } else {
            new.value.clone()
        };
        fields.insert(
            "value".to_string(),
            safe_val.map(Value::String).unwrap_or(Value::Null),
        );
    }
    if old.description != new.description {
        fields.insert(
            "description".to_string(),
            new.description
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
    }
    if old.enabled != new.enabled {
        fields.insert(
            "enabled".to_string(),
            new.enabled.map(Value::Bool).unwrap_or(Value::Null),
        );
    }
    if old.focused != new.focused {
        fields.insert(
            "focused".to_string(),
            new.focused.map(Value::Bool).unwrap_or(Value::Null),
        );
    }
    if old.is_password != new.is_password {
        fields.insert(
            "isPassword".to_string(),
            new.is_password.map(Value::Bool).unwrap_or(Value::Null),
        );
    }
    if old.interactive != new.interactive {
        fields.insert(
            "interactive".to_string(),
            new.interactive.map(Value::Bool).unwrap_or(Value::Null),
        );
    }
    fields
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leaf(ref_id: &str, role: &str, name: &str, bounds: DesktopCuaRect) -> DesktopCuaA11yNode {
        DesktopCuaA11yNode {
            ref_id: ref_id.to_string(),
            role: role.to_string(),
            name: Some(name.to_string()),
            value: None,
            description: None,
            bounds: Some(bounds),
            enabled: Some(true),
            focused: Some(false),
            is_password: None,
            interactive: Some(true),
            actions: None,
            children: None,
        }
    }

    #[test]
    fn computes_tree_diff_add_remove_change() {
        let prev = vec![DesktopCuaA11yNode {
            ref_id: "@u0".to_string(),
            role: "window".to_string(),
            name: Some("Editor".to_string()),
            value: None,
            description: None,
            bounds: Some(DesktopCuaRect::new(0.0, 0.0, 1280.0, 800.0)),
            enabled: Some(true),
            focused: None,
            is_password: None,
            interactive: Some(false),
            actions: None,
            children: Some(vec![
                leaf("@u1", "button", "Run Build", DesktopCuaRect::new(24.0, 48.0, 110.0, 32.0)),
                leaf("@u2", "text_field", "Filter", DesktopCuaRect::new(160.0, 48.0, 240.0, 32.0)),
            ]),
        }];

        let curr = vec![DesktopCuaA11yNode {
            ref_id: "@u0".to_string(),
            role: "window".to_string(),
            name: Some("Editor".to_string()),
            value: None,
            description: None,
            bounds: Some(DesktopCuaRect::new(0.0, 0.0, 1280.0, 800.0)),
            enabled: Some(true),
            focused: None,
            is_password: None,
            interactive: Some(false),
            actions: None,
            children: Some(vec![
                leaf(
                    "@u1",
                    "button",
                    "Build Succeeded",
                    DesktopCuaRect::new(24.0, 48.0, 130.0, 32.0),
                ),
                leaf("@u4", "button", "View Logs", DesktopCuaRect::new(168.0, 48.0, 96.0, 32.0)),
            ]),
        }];

        let diff = compute_tree_diff("snap_001", &prev, &curr);
        assert_eq!(diff.base_snapshot_id, "snap_001");
        assert_eq!(diff.added.len(), 1);
        assert_eq!(diff.added[0].ref_id, "@u4");
        assert_eq!(diff.removed_refs, vec!["@u2"]);
        assert_eq!(diff.changed.len(), 1);
        assert_eq!(diff.changed[0].ref_id, "@u1");
        assert_eq!(
            diff.changed[0].fields.get("name"),
            Some(&Value::String("Build Succeeded".to_string()))
        );
    }

    #[test]
    fn enforces_lru_window_limit_and_ttl_and_staleness() {
        let mut cache: SnapshotCache<Vec<i32>> = SnapshotCache::new(Duration::from_secs(300), 2, 2000);
        let t0 = Instant::now();
        let rect = DesktopCuaRect::new(10.0, 10.0, 100.0, 30.0);

        for i in 0..3 {
            let win_id = format!("win_{i}");
            let snap_id = cache.next_snapshot_id();
            cache.store_snapshot(
                snap_id,
                win_id,
                100 + i,
                Some(1_000_000),
                DesktopCuaRect::new(0.0, 0.0, 800.0, 600.0),
                1.0,
                vec![leaf("@u1", "button", "OK", rect)],
                HashMap::new(),
                t0 + Duration::from_secs(i as u64),
            );
        }

        assert_eq!(cache.cached_window_count(), 2);
        assert!(cache.get_snapshot("win_0", None, t0 + Duration::from_secs(5)).is_none());
        assert!(cache.get_snapshot("win_2", None, t0 + Duration::from_secs(5)).is_some());

        let ok = cache.validate_element_ref(
            "win_2",
            Some("snap_003"),
            "@u1",
            102,
            Some(1_000_000),
            Some(("button", Some(DesktopCuaRect::new(20.0, 12.0, 100.0, 30.0)))),
            t0 + Duration::from_secs(10),
        );
        assert!(ok.is_ok());

        let drifted = cache.validate_element_ref(
            "win_2",
            Some("snap_003"),
            "@u1",
            102,
            Some(1_000_000),
            Some(("button", Some(DesktopCuaRect::new(200.0, 10.0, 100.0, 30.0)))),
            t0 + Duration::from_secs(10),
        );
        assert_eq!(
            drifted.unwrap_err().error_code,
            Some(DesktopCuaErrorCode::StaleElementRef)
        );

        let pid_mismatch = cache.validate_element_ref(
            "win_2",
            Some("snap_003"),
            "@u1",
            999,
            Some(1_000_000),
            None,
            t0 + Duration::from_secs(10),
        );
        assert_eq!(
            pid_mismatch.unwrap_err().error_code,
            Some(DesktopCuaErrorCode::StaleElementRef)
        );

        let start_time_mismatch = cache.validate_element_ref(
            "win_2",
            Some("snap_003"),
            "@u1",
            102,
            Some(2_000_000),
            None,
            t0 + Duration::from_secs(10),
        );
        assert_eq!(
            start_time_mismatch.unwrap_err().error_code,
            Some(DesktopCuaErrorCode::StaleElementRef)
        );

        let role_mismatch = cache.validate_element_ref(
            "win_2",
            Some("snap_003"),
            "@u1",
            102,
            Some(1_000_000),
            Some(("text_field", Some(rect))),
            t0 + Duration::from_secs(10),
        );
        assert_eq!(
            role_mismatch.unwrap_err().error_code,
            Some(DesktopCuaErrorCode::StaleElementRef)
        );

        let expired = cache.validate_element_ref(
            "win_2",
            Some("snap_003"),
            "@u1",
            102,
            Some(1_000_000),
            None,
            t0 + Duration::from_secs(305),
        );
        assert_eq!(
            expired.unwrap_err().error_code,
            Some(DesktopCuaErrorCode::StaleElementRef)
        );
    }

    #[test]
    fn redacts_password_nodes_recursively_and_truncates_node_limit() {
        let mut tree = vec![DesktopCuaA11yNode {
            ref_id: "@u0".to_string(),
            role: "window".to_string(),
            name: Some("Login".to_string()),
            value: None,
            description: None,
            bounds: None,
            enabled: Some(true),
            focused: None,
            is_password: None,
            interactive: Some(false),
            actions: None,
            children: Some(vec![
                DesktopCuaA11yNode {
                    ref_id: "@u1".to_string(),
                    role: "secure_text_field".to_string(),
                    name: Some("Password".to_string()),
                    value: Some("super-secret-123".to_string()),
                    description: None,
                    bounds: Some(DesktopCuaRect::new(10.0, 20.0, 200.0, 30.0)),
                    enabled: Some(true),
                    focused: Some(false),
                    is_password: Some(true),
                    interactive: Some(true),
                    actions: None,
                    children: None,
                },
                leaf("@u2", "button", "Submit", DesktopCuaRect::new(10.0, 60.0, 80.0, 30.0)),
            ]),
        }];

        let count = redact_password_nodes(&mut tree);
        assert_eq!(count, 1);
        let child = &tree[0].children.as_ref().unwrap()[0];
        assert_eq!(child.value.as_deref(), Some(PASSWORD_REDACTED));
        assert_eq!(child.is_password, Some(true));
        assert_eq!(collect_password_rects(&tree).len(), 1);
        assert_eq!(collect_annotation_targets(&tree).len(), 2);

        truncate_tree_to_limit(&mut tree, 2);
        assert_eq!(count_nodes(&tree), 2);
    }

    #[test]
    fn assigns_stable_refs_across_deltas_by_native_handle_and_bounds_screenshots() {
        let mut cache: SnapshotCache<Vec<i32>> = SnapshotCache::default();
        let now = Instant::now();

        let mut tree1 = vec![DesktopCuaA11yNode {
            ref_id: String::new(),
            role: "window".to_string(),
            name: Some("App".to_string()),
            value: None,
            description: None,
            bounds: Some(DesktopCuaRect::new(0.0, 0.0, 800.0, 600.0)),
            enabled: Some(true),
            focused: None,
            is_password: None,
            interactive: Some(false),
            actions: None,
            children: Some(vec![
                leaf("", "button", "Run", DesktopCuaRect::new(10.0, 10.0, 80.0, 30.0)),
                leaf("", "text_field", "Query", DesktopCuaRect::new(100.0, 10.0, 200.0, 30.0)),
            ]),
        }];
        let mut rids1 = HashMap::new();
        rids1.insert("__ord_0".to_string(), vec![42, 100]);
        rids1.insert("__ord_1".to_string(), vec![42, 101]);
        rids1.insert("__ord_2".to_string(), vec![42, 102]);

        let resolved1 = cache.assign_refs("win_1", &mut tree1, &rids1, now);
        assert_eq!(tree1[0].ref_id, "@u0");
        assert_eq!(tree1[0].children.as_ref().unwrap()[0].ref_id, "@u1");
        assert_eq!(tree1[0].children.as_ref().unwrap()[1].ref_id, "@u2");
        assert_eq!(resolved1.get("@u1"), Some(&vec![42, 101]));

        cache.store_snapshot(
            "snap_001".to_string(),
            "win_1".to_string(),
            1234,
            Some(999),
            DesktopCuaRect::new(0.0, 0.0, 800.0, 600.0),
            1.0,
            tree1.clone(),
            resolved1,
            now,
        );

        let mut tree2 = vec![DesktopCuaA11yNode {
            ref_id: String::new(),
            role: "window".to_string(),
            name: Some("App".to_string()),
            value: None,
            description: None,
            bounds: Some(DesktopCuaRect::new(0.0, 0.0, 800.0, 600.0)),
            enabled: Some(true),
            focused: None,
            is_password: None,
            interactive: Some(false),
            actions: None,
            children: Some(vec![
                leaf("", "button", "Done", DesktopCuaRect::new(10.0, 10.0, 80.0, 30.0)),
                leaf("", "button", "Logs", DesktopCuaRect::new(100.0, 10.0, 80.0, 30.0)),
            ]),
        }];
        let mut rids2 = HashMap::new();
        rids2.insert("__ord_0".to_string(), vec![42, 100]);
        rids2.insert("__ord_1".to_string(), vec![42, 101]);
        rids2.insert("__ord_2".to_string(), vec![42, 103]);

        let resolved2 = cache.assign_refs("win_1", &mut tree2, &rids2, now + Duration::from_secs(1));
        assert_eq!(tree2[0].ref_id, "@u0");
        assert_eq!(tree2[0].children.as_ref().unwrap()[0].ref_id, "@u1");
        assert_eq!(tree2[0].children.as_ref().unwrap()[1].ref_id, "@u3");
        assert_eq!(resolved2.get("@u3"), Some(&vec![42, 103]));

        let diff = compute_tree_diff("snap_001", &tree1, &tree2);
        assert_eq!(diff.removed_refs, vec!["@u2"]);
        assert_eq!(diff.added.len(), 1);
        assert_eq!(diff.added[0].ref_id, "@u3");
        assert_eq!(diff.changed.len(), 1);
        assert_eq!(diff.changed[0].ref_id, "@u1");

        // Screenshot LRU cap enforcement (MAX_CACHED_SCREENSHOTS = 16).
        for i in 0..20u64 {
            let sid = cache.next_screenshot_id();
            cache.store_screenshot_geometry(
                CachedScreenshotGeometry {
                    screenshot_id: sid,
                    window_id: "win_1".to_string(),
                    window_bounds_logical: DesktopCuaRect::new(0.0, 0.0, 800.0, 600.0),
                    crop_bounds_logical: None,
                    image_size_px: DesktopCuaImageSize { width: 800, height: 600 },
                    dpi_scale: 1.0,
                    created_at: now + Duration::from_millis(i),
                },
                now + Duration::from_millis(i),
            );
        }
        assert_eq!(cache.cached_screenshot_count(), MAX_CACHED_SCREENSHOTS);
        assert!(cache.get_screenshot_geometry("shot_001", now + Duration::from_secs(1)).is_none());
        let latest = cache.latest_screenshot_for_window("win_1", now + Duration::from_secs(1)).unwrap();
        assert_eq!(latest.screenshot_id, "shot_020");
    }
}
