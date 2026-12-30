use crate::protocol::{
    DesktopCuaA11yNode, DesktopCuaErrorCode, DesktopCuaImageSize, DesktopCuaRect,
    DesktopCuaTreeDiff, DesktopCuaTreeDiffChange, HelperError, PASSWORD_REDACTED,
};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

pub const MAX_CACHED_WINDOWS: usize = 8;
pub const MAX_CACHED_SCREENSHOTS: usize = 16;
pub const MAX_NODES_PER_WINDOW: usize = 2_000;
pub const SNAPSHOT_TTL: Duration = Duration::from_secs(300);
pub const MAX_BOUNDS_DRIFT_RATIO: f64 = 0.50;

/// Live AT-SPI2 D-Bus reference `(bus_name, object_path)` for an accessibility node.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AtspiNodeRef {
    pub bus_name: String,
    pub object_path: String,
}

#[derive(Debug, Clone)]
pub struct CachedNode {
    pub ref_id: String,
    pub role: String,
    pub name: Option<String>,
    pub bounds: Option<DesktopCuaRect>,
    pub is_password: bool,
    pub interactive: bool,
    pub atspi_ref: Option<AtspiNodeRef>,
}

#[derive(Debug, Clone)]
pub struct CachedSnapshot {
    pub snapshot_id: String,
    pub window_id: String,
    pub pid: u32,
    pub process_start_time_ms: Option<u64>,
    pub bounds: DesktopCuaRect,
    pub dpi_scale: f64,
    pub tree: Vec<DesktopCuaA11yNode>,
    pub nodes: HashMap<String, CachedNode>,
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
struct WindowSnapshotSlot {
    snapshots: Vec<CachedSnapshot>,
    next_ref_index: u32,
    key_to_ref: HashMap<String, String>,
    last_accessed: Instant,
    has_stored_snapshot: bool,
}

#[derive(Debug)]
pub struct SnapshotCache {
    windows: HashMap<String, WindowSnapshotSlot>,
    screenshots: HashMap<String, CachedScreenshotGeometry>,
    next_snapshot_seq: u64,
    next_screenshot_seq: u64,
    ttl: Duration,
    max_windows: usize,
    max_nodes_per_window: usize,
}

impl Default for SnapshotCache {
    fn default() -> Self {
        Self::new(SNAPSHOT_TTL, MAX_CACHED_WINDOWS, MAX_NODES_PER_WINDOW)
    }
}

impl SnapshotCache {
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
    pub fn assign_refs(
        &mut self,
        window_id: &str,
        tree: &mut Vec<DesktopCuaA11yNode>,
        atspi_refs: &HashMap<String, AtspiNodeRef>,
        now: Instant,
    ) -> HashMap<String, AtspiNodeRef> {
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
        let mut resolved_atspi_refs = HashMap::new();
        let mut counter = 0usize;

        assign_refs_recursive(
            tree,
            "root",
            slot,
            &mut used_refs,
            atspi_refs,
            &mut resolved_atspi_refs,
            &mut counter,
        );

        resolved_atspi_refs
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
        atspi_refs: HashMap<String, AtspiNodeRef>,
        now: Instant,
    ) {
        self.purge_expired(now);

        let mut nodes = HashMap::new();
        index_nodes_recursive(&tree, &atspi_refs, &mut nodes);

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
    ) -> Option<&CachedSnapshot> {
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
    ) -> Result<CachedNode, HelperError> {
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

fn assign_refs_recursive(
    nodes: &mut [DesktopCuaA11yNode],
    parent_path: &str,
    slot: &mut WindowSnapshotSlot,
    used_refs: &mut HashSet<String>,
    atspi_refs: &HashMap<String, AtspiNodeRef>,
    resolved_atspi_refs: &mut HashMap<String, AtspiNodeRef>,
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

        let maybe_atspi = atspi_refs
            .get(&node.ref_id)
            .or_else(|| atspi_refs.get(&ordinal_key))
            .cloned();

        let stable_key = if let Some(ref ar) = maybe_atspi {
            format!("atspi:{}:{}", ar.bus_name, ar.object_path)
        } else {
            path_key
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
        if let Some(ar) = maybe_atspi {
            resolved_atspi_refs.insert(node.ref_id.clone(), ar);
        }

        if let Some(children) = node.children.as_mut() {
            let child_parent = format!("{}/{}", parent_path, node.ref_id);
            assign_refs_recursive(
                children,
                &child_parent,
                slot,
                used_refs,
                atspi_refs,
                resolved_atspi_refs,
                counter,
            );
        }
    }
}

fn index_nodes_recursive(
    nodes: &[DesktopCuaA11yNode],
    atspi_refs: &HashMap<String, AtspiNodeRef>,
    out: &mut HashMap<String, CachedNode>,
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
                atspi_ref: atspi_refs.get(&node.ref_id).cloned(),
            },
        );
        if let Some(children) = node.children.as_deref() {
            index_nodes_recursive(children, atspi_refs, out);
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

/// Recursively scrubs any password field value to `[REDACTED_PASSWORD]` and returns the count.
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
