use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

pub const NOUS_APP_SCHEME: &str = "nous-app";
pub const WEB_BUNDLE_MAX_FILES: usize = 512;
pub const WEB_BUNDLE_MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB
pub const WEB_BUNDLE_MAX_CACHED_VERSIONS: usize = 3;
pub const WEB_BUNDLE_BOOT_TIMEOUT_MS: u64 = 10_000;
pub const WEB_BUNDLE_DOWNLOAD_CONCURRENCY: usize = 6;
pub const WEB_PREFS_MAX_VALUE_BYTES: usize = 64 * 1024; // 64 KiB per key
pub const WEB_PREFS_BRIDGE_TTL_SECS: u64 = 15;
pub const NOUS_APP_DEFAULT_CSP: &str = "default-src 'self'; connect-src 'self' http: https: ws: wss:; img-src 'self' http: https: data: blob:; media-src 'self' http: https: blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'self' data: about: blob: http: https: nous-visual: http://nous-visual.localhost https://nous-visual.localhost nous-plugin: http://nous-plugin.localhost https://nous-plugin.localhost; object-src 'self' blob:;";

/// Strict allowlist of non-secret frontend `localStorage` preference keys bridged across
/// `tauri://localhost` <-> `nous-app://localhost` origin transitions.
/// Hub API tokens live in the OS native credential store (Keychain / Credential Manager / Secret Service)
/// and MUST NEVER be passed through the prefs bridge.
pub const ALLOWED_WEB_PREFS_KEYS: &[&str] = &[
    // Active keys used by `apps/web/src/lib/api.ts` & `tauri-bridge.ts`
    "nous_hub_base_url",
    "nous_saved_hubs_v1",
    "nous_panel_sizes_v1",
    "nous_cockpit_theme",
    "nous.updaterEndpoint",
    // Canonical aliases for forward/cross-version compatibility
    "nous.hubUrl",
    "nous.savedHubs",
    "nous.panelSize",
    "nous.theme",
    // Sidebar, Inspector & Workstream layout preferences
    "nous.sidebar.activeTab",
    "nous.sidebar.hidden",
    "nous.sidebar.workstreamsExpanded",
    "nous.sidebar.expandedWorkstreams",
    "nous.sidebar.expandedBots",
    "nous.sidebar.expandedProjects",
    "nous.inspector.open",
    "nous.inspector.tab",
    "nous.workstream.lastSubTab",
    // UI density & zoom preferences
    "nous.ui.density",
    "nous.ui.zoomFactor",
    // Composer, bookmarks, read state, split pane, links, SSH aliases, search, spotlight, observatory, quota, voice
    "nous.composer.drafts.v1",
    "nous.composer.sendShortcut",
    "nous.turn.bookmarks.v1",
    "nous.session.readState.v1",
    "nous.split.sessionId.v1",
    "nous.split.panelRatio.v1",
    "nous.ui.linkOpenPolicy",
    "nous.ui.nodeSshHostAliases",
    "nous.globalSearch.recentQueries",
    "nous.spotlight.lastBotId",
    "nous.observatory.pricingRates.v1",
    "nous.quotaPopover.selectedNodeId",
    "nous.voice.dictationLang",
    "nous:composer-busy-mode",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebBundleFileEntry {
    pub path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HubWebBundleManifest {
    pub available: bool,
    pub bundle_id: Option<String>,
    pub short_id: Option<String>,
    pub hub_version: Option<String>,
    pub file_count: Option<usize>,
    pub total_bytes: Option<u64>,
    pub built_at: Option<String>,
    pub files: Option<Vec<WebBundleFileEntry>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedWebBundleManifest {
    pub bundle_id: String,
    pub short_id: String,
    pub hub_version: Option<String>,
    pub built_at: Option<String>,
    pub total_bytes: u64,
    pub files: Vec<WebBundleFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebBundlePersistedState {
    #[serde(default)]
    pub follow_hub: bool,
    pub active_bundle_id: Option<String>,
    pub active_hub_url: Option<String>,
    pub active_hub_version: Option<String>,
    pub active_built_at: Option<String>,
    pub active_file_count: Option<usize>,
    pub active_total_bytes: Option<u64>,
    pub last_synced_at: Option<String>,
    pub last_rollback_reason: Option<String>,
    pub last_rollback_at: Option<String>,
    #[serde(default)]
    pub cached_bundles: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebBundleStatus {
    /// `"builtin"` or `"hub"`
    pub source: String,
    pub builtin_version: String,
    pub follow_hub: bool,
    pub active_bundle_id: Option<String>,
    pub active_short_id: Option<String>,
    pub active_hub_url: Option<String>,
    pub active_hub_version: Option<String>,
    pub active_built_at: Option<String>,
    pub active_file_count: Option<usize>,
    pub active_total_bytes: Option<u64>,
    pub last_synced_at: Option<String>,
    pub last_rollback_reason: Option<String>,
    pub last_rollback_at: Option<String>,
    pub pending_boot_confirm: bool,
    pub cached_bundle_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncWebBundleResult {
    /// `"updated"` | `"up_to_date"` | `"unavailable"`
    pub status: String,
    pub reloaded: bool,
    pub message: String,
    pub bundle_status: WebBundleStatus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NousAppResponseData {
    pub status: u16,
    pub content_type: String,
    pub csp: Option<String>,
    pub cache_control: &'static str,
    pub body: Vec<u8>,
}

pub fn format_nous_app_url_for_os(is_windows: bool) -> &'static str {
    if is_windows {
        "http://nous-app.localhost/"
    } else {
        "nous-app://localhost/"
    }
}

pub fn format_nous_app_url() -> &'static str {
    format_nous_app_url_for_os(cfg!(target_os = "windows"))
}

pub fn format_builtin_app_url_for_os(is_windows: bool) -> &'static str {
    if is_windows {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    }
}

pub fn format_builtin_app_url() -> &'static str {
    format_builtin_app_url_for_os(cfg!(target_os = "windows"))
}

pub fn is_nous_app_origin_url(url: &Url) -> bool {
    match url.scheme() {
        NOUS_APP_SCHEME => url.host_str() == Some("localhost"),
        "http" => url.host_str() == Some("nous-app.localhost"),
        _ => false,
    }
}

pub fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Computes the canonical 64-hex SHA-256 `bundleId` over `path`-sorted `path:sha256:size` lines
/// joined by `\n`. Identical to Hub's `computeCanonicalBundleId` in `apps/hub/src/web-bundle.ts`.
pub fn compute_canonical_bundle_id(entries: &[WebBundleFileEntry]) -> String {
    let mut sorted = entries.to_vec();
    sorted.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
    let mut canonical = String::new();
    for (idx, entry) in sorted.iter().enumerate() {
        if idx > 0 {
            canonical.push('\n');
        }
        canonical.push_str(&entry.path);
        canonical.push(':');
        canonical.push_str(&entry.sha256);
        canonical.push(':');
        canonical.push_str(&entry.size.to_string());
    }
    compute_sha256_hex(canonical.as_bytes())
}

/// Strictly validates a relative POSIX bundle asset path.
/// Rejects empty strings, control/NUL bytes, backslashes, leading `/`, Windows drive prefixes,
/// empty segments, `.` / `..` segments, hidden segments (starting with `.`), and paths > 1024 bytes.
pub fn validate_bundle_rel_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > 1024 {
        return Err("Bundle asset path must be between 1 and 1024 bytes".to_string());
    }
    if raw.bytes().any(|b| b == 0 || b < 0x20 || b == 0x7f) {
        return Err("Bundle asset path contains disallowed control or NUL byte".to_string());
    }
    if raw.contains('\\') {
        return Err("Bundle asset path must use POSIX '/' separators".to_string());
    }
    if raw.starts_with('/') {
        return Err("Bundle asset path must not be absolute".to_string());
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err("Bundle asset path must not contain a drive prefix".to_string());
    }
    let mut parts = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() {
            return Err("Bundle asset path must not contain empty segments".to_string());
        }
        if seg == "." || seg == ".." {
            return Err("Bundle asset path must not contain traversal segments".to_string());
        }
        if seg.starts_with('.') {
            return Err("Bundle asset path must not access hidden files".to_string());
        }
        parts.push(seg);
    }
    Ok(parts.join("/"))
}

pub fn verify_hub_manifest(
    manifest: &HubWebBundleManifest,
) -> Result<ValidatedWebBundleManifest, String> {
    if !manifest.available {
        return Err("Hub web bundle is unavailable".to_string());
    }
    let bundle_id = manifest
        .bundle_id
        .as_deref()
        .map(str::trim)
        .filter(|id| is_valid_sha256_hex(id))
        .ok_or_else(|| "Manifest bundleId is missing or not a valid 64-char hex SHA-256".to_string())?
        .to_string();

    let raw_files = manifest
        .files
        .as_ref()
        .ok_or_else(|| "Manifest is missing files list".to_string())?;
    if raw_files.is_empty() {
        return Err("Manifest contains zero files".to_string());
    }
    if raw_files.len() > WEB_BUNDLE_MAX_FILES {
        return Err(format!(
            "Manifest exceeds maximum file count ({} > {})",
            raw_files.len(),
            WEB_BUNDLE_MAX_FILES
        ));
    }

    let mut seen_paths = HashSet::with_capacity(raw_files.len());
    let mut validated_files = Vec::with_capacity(raw_files.len());
    let mut total_bytes: u64 = 0;
    let mut has_index_html = false;

    for entry in raw_files {
        let rel_path = validate_bundle_rel_path(&entry.path)?;
        if !seen_paths.insert(rel_path.clone()) {
            return Err(format!("Manifest contains duplicate path: {}", rel_path));
        }
        if !is_valid_sha256_hex(&entry.sha256) {
            return Err(format!(
                "Manifest entry '{}' has invalid sha256 digest",
                rel_path
            ));
        }
        total_bytes = total_bytes
            .checked_add(entry.size)
            .ok_or_else(|| "Manifest total byte size overflow".to_string())?;
        if total_bytes > WEB_BUNDLE_MAX_TOTAL_BYTES {
            return Err(format!(
                "Manifest total size exceeds 64 MiB limit ({} bytes)",
                total_bytes
            ));
        }
        if rel_path == "index.html" {
            has_index_html = true;
        }
        validated_files.push(WebBundleFileEntry {
            path: rel_path,
            sha256: entry.sha256.clone(),
            size: entry.size,
        });
    }

    if !has_index_html {
        return Err("Manifest is missing required index.html entry".to_string());
    }

    validated_files.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
    let computed_id = compute_canonical_bundle_id(&validated_files);
    if computed_id != bundle_id {
        return Err(format!(
            "Manifest bundleId mismatch: expected {}, computed {}",
            bundle_id, computed_id
        ));
    }

    Ok(ValidatedWebBundleManifest {
        short_id: bundle_id[..12].to_string(),
        bundle_id,
        hub_version: manifest.hub_version.clone(),
        built_at: manifest.built_at.clone(),
        total_bytes,
        files: validated_files,
    })
}

pub fn infer_web_bundle_mime_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs" | "cjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("webmanifest") => "application/manifest+json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        Some("xml") => "application/xml; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Pure-Rust UTC ISO-8601 formatter (Howard Hinnant's civil-from-days algorithm, zero crate deps).
pub fn unix_secs_to_iso8601(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, m, d, hour, minute, second
    )
}

pub fn now_iso8601() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    unix_secs_to_iso8601(secs)
}

/// Resolves the persistent `web-bundles` store root directory.
/// When running in isolated test-instance mode (`test_data_dir` is `Some`), all bundle state
/// and staging files are strictly contained under `<test_data_dir>/web-bundles` so production
/// user AppData is never touched.
pub fn resolve_web_bundles_root_dir(
    app_data_dir: Option<PathBuf>,
    test_data_dir: Option<&Path>,
) -> PathBuf {
    if let Some(test_dir) = test_data_dir {
        return test_dir.join("web-bundles");
    }
    app_data_dir
        .unwrap_or_else(|| std::env::temp_dir().join("dev.nous.cockpit"))
        .join("web-bundles")
}

fn percent_decode_uri_path(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("Truncated percent-encoding in URI path".to_string());
            }
            let hi = (bytes[i + 1] as char)
                .to_digit(16)
                .ok_or_else(|| "Invalid percent-encoding hex digit".to_string())?;
            let lo = (bytes[i + 2] as char)
                .to_digit(16)
                .ok_or_else(|| "Invalid percent-encoding hex digit".to_string())?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "URI path is not valid UTF-8".to_string())
}

fn is_path_within_dir(candidate: &Path, canonical_root: &Path) -> bool {
    let Ok(canonical_candidate) = fs::canonicalize(candidate) else {
        return false;
    };
    canonical_candidate.starts_with(canonical_root) && canonical_candidate != canonical_root
}

fn atomic_replace_file(src_tmp: &Path, dst: &Path) -> Result<(), String> {
    match fs::rename(src_tmp, dst) {
        Ok(()) => Ok(()),
        Err(first_err) => {
            // On Windows, `fs::rename` fails with AlreadyExists if destination file exists.
            if dst.exists() {
                let _ = fs::remove_file(dst);
                fs::rename(src_tmp, dst).map_err(|e| {
                    format!(
                        "Failed to replace {} after cleanup (initial error: {}): {}",
                        dst.display(),
                        first_err,
                        e
                    )
                })
            } else {
                Err(format!(
                    "Failed to rename {} -> {}: {}",
                    src_tmp.display(),
                    dst.display(),
                    first_err
                ))
            }
        }
    }
}

pub(crate) fn atomic_replace_dir(staging_dir: &Path, target_dir: &Path) -> Result<(), String> {
    let mut backup_dir: Option<PathBuf> = None;
    if target_dir.exists() {
        let parent = target_dir.parent().ok_or_else(|| {
            format!(
                "Target bundle directory has no parent directory: {}",
                target_dir.display()
            )
        })?;
        let name = target_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("bundle");
        let bak = parent.join(format!("{}.{}.bak", name, uuid::Uuid::new_v4().simple()));
        fs::rename(target_dir, &bak).map_err(|e| {
            format!(
                "Failed to move existing target bundle directory {} to backup {}: {}",
                target_dir.display(),
                bak.display(),
                e
            )
        })?;
        backup_dir = Some(bak);
    }

    match fs::rename(staging_dir, target_dir) {
        Ok(()) => {
            if let Some(bak) = backup_dir {
                let _ = fs::remove_dir_all(&bak);
            }
            Ok(())
        }
        Err(rename_err) => {
            // Roll back backup into target_dir so an active bundle is never left deleted mid-flight.
            if let Some(bak) = backup_dir {
                let _ = fs::rename(&bak, target_dir);
            }
            Err(format!(
                "Failed to atomically move staged bundle into {}: {}",
                target_dir.display(),
                rename_err
            ))
        }
    }
}

/// Thread-safe, generation-fenced boot watchdog state machine.
/// Armed whenever the main window boots or switches onto a hot-reloaded `nous-app` bundle.
/// If the React frontend fails to invoke `confirm_web_bundle_boot` within `WEB_BUNDLE_BOOT_TIMEOUT_MS`,
/// the watchdog rolls back to the built-in `tauri://localhost` origin automatically.
#[derive(Debug, Default)]
struct BootWatchdogInner {
    generation: u64,
    pending_bundle_id: Option<String>,
    confirmed: bool,
}

#[derive(Debug, Default)]
pub struct BootWatchdogState {
    inner: Mutex<BootWatchdogInner>,
}

impl BootWatchdogState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn arm(&self, bundle_id: &str) -> u64 {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = guard.generation.wrapping_add(1);
        guard.generation = if next == 0 { 1 } else { next };
        guard.pending_bundle_id = Some(bundle_id.to_string());
        guard.confirmed = false;
        guard.generation
    }

    pub fn confirm(&self) -> Option<String> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.confirmed = true;
        guard.pending_bundle_id.take()
    }

    pub fn disarm(&self) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = guard.generation.wrapping_add(1);
        guard.generation = if next == 0 { 1 } else { next };
        guard.pending_bundle_id = None;
        guard.confirmed = true;
    }

    pub fn should_rollback(&self, generation: u64) -> Option<String> {
        if generation == 0 {
            return None;
        }
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.generation == generation && !guard.confirmed {
            guard.pending_bundle_id.clone()
        } else {
            None
        }
    }

    pub fn is_pending(&self) -> bool {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        !guard.confirmed && guard.pending_bundle_id.is_some()
    }
}

/// Thread-safe TTL-windowed bridge preserving allowlisted non-secret frontend `localStorage`
/// preferences across `tauri://localhost` <-> `nous-app://localhost` origin transitions.
/// Multiple cockpit windows (e.g. `"main"` and `"nous-popout-*"`) reloading simultaneously can
/// all read the bridged preferences within the short TTL window (`WEB_PREFS_BRIDGE_TTL_SECS`),
/// until `"main"` clears the bridge upon `confirm_web_bundle_boot` or the TTL expires.
#[derive(Debug, Default)]
struct WebPrefsBridgeInner {
    entries: HashMap<String, String>,
    saved_at: Option<Instant>,
}

#[derive(Debug)]
pub struct WebPrefsBridge {
    ttl: Duration,
    inner: Mutex<WebPrefsBridgeInner>,
}

impl Default for WebPrefsBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl WebPrefsBridge {
    pub fn new() -> Self {
        Self::with_ttl(Duration::from_secs(WEB_PREFS_BRIDGE_TTL_SECS))
    }

    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            ttl,
            inner: Mutex::new(WebPrefsBridgeInner::default()),
        }
    }

    pub fn is_allowed_key(key: &str) -> bool {
        ALLOWED_WEB_PREFS_KEYS.contains(&key)
    }

    pub fn save(&self, entries: HashMap<String, String>) -> Result<usize, String> {
        self.save_at(entries, Instant::now())
    }

    pub fn save_at(&self, entries: HashMap<String, String>, now: Instant) -> Result<usize, String> {
        let mut filtered = HashMap::new();
        for (k, v) in entries {
            if !Self::is_allowed_key(&k) {
                continue;
            }
            if v.len() > WEB_PREFS_MAX_VALUE_BYTES {
                return Err(format!(
                    "Preference '{}' exceeds maximum size ({} bytes)",
                    k, WEB_PREFS_MAX_VALUE_BYTES
                ));
            }
            filtered.insert(k, v);
        }
        let count = filtered.len();
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.entries = filtered;
        guard.saved_at = if count > 0 { Some(now) } else { None };
        Ok(count)
    }

    pub fn take(&self) -> HashMap<String, String> {
        self.take_at(Instant::now())
    }

    pub fn take_at(&self, now: Instant) -> HashMap<String, String> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(saved_at) = guard.saved_at else {
            return HashMap::new();
        };
        if now.saturating_duration_since(saved_at) > self.ttl {
            guard.entries.clear();
            guard.saved_at = None;
            return HashMap::new();
        }
        guard.entries.clone()
    }

    pub fn clear(&self) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.entries.clear();
        guard.saved_at = None;
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StagedAssetSource {
    Downloaded(Vec<u8>),
    CachedFile(PathBuf),
}

fn collect_regular_files_within(dir: &Path, canon_root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_regular_files_within(&path, canon_root, out);
        } else if meta.is_file() && is_path_within_dir(&path, canon_root) {
            out.push(path);
        }
    }
}

pub struct WebBundleStore {
    root_dir: PathBuf,
    builtin_version: String,
    state: Mutex<WebBundlePersistedState>,
    pub sync_lock: tauri::async_runtime::Mutex<()>,
    pub watchdog: BootWatchdogState,
    pub prefs_bridge: WebPrefsBridge,
}

impl WebBundleStore {
    pub fn new(root_dir: PathBuf, builtin_version: String) -> Self {
        let _ = fs::create_dir_all(root_dir.join("bundles"));
        let _ = fs::create_dir_all(root_dir.join("staging"));

        // Clean up any leftover staging directories from an interrupted prior sync
        if let Ok(entries) = fs::read_dir(root_dir.join("staging")) {
            for entry in entries.flatten() {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
        // Clean up any leftover `.bak` directories from an interrupted atomic replace
        if let Ok(entries) = fs::read_dir(root_dir.join("bundles")) {
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy().ends_with(".bak") {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }

        let mut persisted = Self::load_state_file(&root_dir).unwrap_or_default();

        // Validate that any persisted active bundle still exists with an `index.html`.
        if let Some(ref active_id) = persisted.active_bundle_id {
            let valid = is_valid_sha256_hex(active_id)
                && root_dir
                    .join("bundles")
                    .join(active_id)
                    .join("index.html")
                    .is_file();
            if !valid {
                persisted.active_bundle_id = None;
            }
        }

        // Filter cached_bundles to only existing valid directories
        persisted.cached_bundles.retain(|id| {
            is_valid_sha256_hex(id) && root_dir.join("bundles").join(id).join("index.html").is_file()
        });

        Self {
            root_dir,
            builtin_version,
            state: Mutex::new(persisted),
            sync_lock: tauri::async_runtime::Mutex::new(()),
            watchdog: BootWatchdogState::new(),
            prefs_bridge: WebPrefsBridge::new(),
        }
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    fn state_file_path(root_dir: &Path) -> PathBuf {
        root_dir.join("state.json")
    }

    fn load_state_file(root_dir: &Path) -> Option<WebBundlePersistedState> {
        let raw = fs::read_to_string(Self::state_file_path(root_dir)).ok()?;
        serde_json::from_str(&raw).ok()
    }

    fn persist_state_locked(&self, state: &WebBundlePersistedState) -> Result<(), String> {
        fs::create_dir_all(&self.root_dir)
            .map_err(|e| format!("Failed to create web-bundles directory: {}", e))?;
        let serialized = serde_json::to_string_pretty(state)
            .map_err(|e| format!("Failed to serialize web-bundle state: {}", e))?;
        let tmp_path = self.root_dir.join(format!(
            "state.{}.tmp",
            uuid::Uuid::new_v4().simple()
        ));
        fs::write(&tmp_path, serialized)
            .map_err(|e| format!("Failed to write temporary web-bundle state: {}", e))?;
        if let Err(err) = atomic_replace_file(&tmp_path, &Self::state_file_path(&self.root_dir)) {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }
        Ok(())
    }

    pub fn bundle_dir(&self, bundle_id: &str) -> Option<PathBuf> {
        if !is_valid_sha256_hex(bundle_id) {
            return None;
        }
        Some(self.root_dir.join("bundles").join(bundle_id))
    }

    pub fn active_bundle_id(&self) -> Option<String> {
        let guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.active_bundle_id.clone()
    }

    pub fn active_bundle_dir(&self) -> Option<PathBuf> {
        let id = self.active_bundle_id()?;
        let dir = self.bundle_dir(&id)?;
        if dir.join("index.html").is_file() {
            Some(dir)
        } else {
            None
        }
    }

    pub fn status(&self, running_from_hub_origin: Option<bool>) -> WebBundleStatus {
        let guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let has_valid_active = guard.active_bundle_id.as_deref().is_some_and(|id| {
            is_valid_sha256_hex(id)
                && self
                    .root_dir
                    .join("bundles")
                    .join(id)
                    .join("index.html")
                    .is_file()
        });
        let is_hub_source = match running_from_hub_origin {
            Some(on_hub) => on_hub && has_valid_active,
            None => has_valid_active,
        };
        let active_bundle_id = if has_valid_active {
            guard.active_bundle_id.clone()
        } else {
            None
        };
        let active_short_id = active_bundle_id
            .as_deref()
            .map(|id| id[..12.min(id.len())].to_string());

        WebBundleStatus {
            source: if is_hub_source {
                "hub".to_string()
            } else {
                "builtin".to_string()
            },
            builtin_version: self.builtin_version.clone(),
            follow_hub: guard.follow_hub,
            active_bundle_id,
            active_short_id,
            active_hub_url: guard.active_hub_url.clone(),
            active_hub_version: guard.active_hub_version.clone(),
            active_built_at: guard.active_built_at.clone(),
            active_file_count: guard.active_file_count,
            active_total_bytes: guard.active_total_bytes,
            last_synced_at: guard.last_synced_at.clone(),
            last_rollback_reason: guard.last_rollback_reason.clone(),
            last_rollback_at: guard.last_rollback_at.clone(),
            pending_boot_confirm: self.watchdog.is_pending(),
            cached_bundle_count: guard.cached_bundles.len(),
        }
    }

    pub fn set_follow_hub(&self, enabled: bool) -> Result<WebBundleStatus, String> {
        {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.follow_hub = enabled;
            self.persist_state_locked(&guard)?;
        }
        Ok(self.status(None))
    }

    pub fn reset_to_builtin(
        &self,
        rollback_reason: Option<String>,
        rollback_at: Option<String>,
    ) -> Result<WebBundleStatus, String> {
        self.watchdog.disarm();
        {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.active_bundle_id = None;
            guard.follow_hub = false;
            guard.last_rollback_reason = rollback_reason;
            guard.last_rollback_at = rollback_at;
            self.persist_state_locked(&guard)?;
        }
        Ok(self.status(Some(false)))
    }

    pub fn verify_cached_bundle_integrity(&self, manifest: &ValidatedWebBundleManifest) -> bool {
        let Some(bundle_dir) = self.bundle_dir(&manifest.bundle_id) else {
            return false;
        };
        let Ok(canon_root) = fs::canonicalize(&bundle_dir) else {
            return false;
        };
        let mut verified_entries = Vec::with_capacity(manifest.files.len());
        let mut total_bytes: u64 = 0;

        for entry in &manifest.files {
            let candidate = bundle_dir.join(&entry.path);
            if !is_path_within_dir(&candidate, &canon_root) {
                return false;
            }
            let Ok(bytes) = fs::read(&candidate) else {
                return false;
            };
            let size = bytes.len() as u64;
            if size != entry.size {
                return false;
            }
            total_bytes = match total_bytes.checked_add(size) {
                Some(v) if v <= WEB_BUNDLE_MAX_TOTAL_BYTES => v,
                _ => return false,
            };
            if compute_sha256_hex(&bytes) != entry.sha256 {
                return false;
            }
            verified_entries.push(WebBundleFileEntry {
                path: entry.path.clone(),
                sha256: entry.sha256.clone(),
                size,
            });
        }

        compute_canonical_bundle_id(&verified_entries) == manifest.bundle_id
    }

    /// Scans existing cached bundles under `<root>/bundles/*/` and returns a map of
    /// `(sha256, size) -> local_file_path` for assets matching `needed`.
    /// Files whose byte size does not match any needed entry are skipped without hashing.
    pub fn index_cached_assets_by_sha256_and_size(
        &self,
        needed: &HashSet<(String, u64)>,
    ) -> HashMap<(String, u64), PathBuf> {
        let mut found = HashMap::new();
        if needed.is_empty() {
            return found;
        }
        let bundles_root = self.root_dir.join("bundles");
        let Ok(canon_bundles_root) = fs::canonicalize(&bundles_root) else {
            return found;
        };
        let needed_sizes: HashSet<u64> = needed.iter().map(|(_, size)| *size).collect();
        let mut candidates = Vec::new();
        collect_regular_files_within(&bundles_root, &canon_bundles_root, &mut candidates);

        for path in candidates {
            if found.len() == needed.len() {
                break;
            }
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            let size = meta.len();
            if !needed_sizes.contains(&size) {
                continue;
            }
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            if bytes.len() as u64 != size {
                continue;
            }
            let sha = compute_sha256_hex(&bytes);
            let key = (sha, size);
            if needed.contains(&key) {
                found.entry(key).or_insert(path);
            }
        }
        found
    }

    /// Stages assets from either newly downloaded payloads or verified local cached files
    /// (preferring `fs::hard_link` with automatic `fs::copy` fallback), verifies every staged
    /// file's byte size & SHA-256 + canonical `bundleId`, and atomically promotes the bundle
    /// into `<root>/bundles/<bundleId>/`. Cleans up staging on any failure.
    pub fn install_bundle_from_sources(
        &self,
        manifest: &ValidatedWebBundleManifest,
        sources: &HashMap<String, StagedAssetSource>,
    ) -> Result<PathBuf, String> {
        let staging_root = self.root_dir.join("staging");
        let bundles_root = self.root_dir.join("bundles");
        fs::create_dir_all(&staging_root)
            .map_err(|e| format!("Failed to create staging dir: {}", e))?;
        fs::create_dir_all(&bundles_root)
            .map_err(|e| format!("Failed to create bundles dir: {}", e))?;

        let staging_dir = staging_root.join(format!(
            "{}-{}",
            &manifest.short_id,
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&staging_dir)
            .map_err(|e| format!("Failed to create bundle staging dir: {}", e))?;

        let result = (|| -> Result<PathBuf, String> {
            let mut total_written: u64 = 0;
            let mut verified_entries = Vec::with_capacity(manifest.files.len());

            for entry in &manifest.files {
                let rel_path = validate_bundle_rel_path(&entry.path)?;
                let source = sources
                    .get(&rel_path)
                    .ok_or_else(|| format!("Missing payload for '{}'", rel_path))?;

                let dest = staging_dir.join(&rel_path);
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).map_err(|e| {
                        format!("Failed to create parent directory for '{}': {}", rel_path, e)
                    })?;
                }

                let (actual_size, actual_sha) = match source {
                    StagedAssetSource::Downloaded(bytes) => {
                        let actual_size = bytes.len() as u64;
                        if actual_size != entry.size {
                            return Err(format!(
                                "Size mismatch for '{}': expected {} bytes, got {}",
                                rel_path, entry.size, actual_size
                            ));
                        }
                        let actual_sha = compute_sha256_hex(bytes);
                        if actual_sha != entry.sha256 {
                            return Err(format!(
                                "SHA-256 mismatch for '{}': expected {}, got {}",
                                rel_path, entry.sha256, actual_sha
                            ));
                        }
                        fs::write(&dest, bytes).map_err(|e| {
                            format!("Failed to write staged file '{}': {}", rel_path, e)
                        })?;
                        (actual_size, actual_sha)
                    }
                    StagedAssetSource::CachedFile(src_path) => {
                        if fs::hard_link(src_path, &dest).is_err() {
                            fs::copy(src_path, &dest).map_err(|e| {
                                format!(
                                    "Failed to stage cached asset '{}' from {}: {}",
                                    rel_path,
                                    src_path.display(),
                                    e
                                )
                            })?;
                        }
                        let staged_bytes = fs::read(&dest).map_err(|e| {
                            format!("Failed to verify staged cached file '{}': {}", rel_path, e)
                        })?;
                        let actual_size = staged_bytes.len() as u64;
                        if actual_size != entry.size {
                            return Err(format!(
                                "Size mismatch for cached '{}': expected {} bytes, got {}",
                                rel_path, entry.size, actual_size
                            ));
                        }
                        let actual_sha = compute_sha256_hex(&staged_bytes);
                        if actual_sha != entry.sha256 {
                            return Err(format!(
                                "SHA-256 mismatch for cached '{}': expected {}, got {}",
                                rel_path, entry.sha256, actual_sha
                            ));
                        }
                        (actual_size, actual_sha)
                    }
                };

                total_written = total_written
                    .checked_add(actual_size)
                    .ok_or_else(|| "Bundle size overflow".to_string())?;
                if total_written > WEB_BUNDLE_MAX_TOTAL_BYTES {
                    return Err(format!(
                        "Bundle exceeds 64 MiB limit ({} bytes)",
                        total_written
                    ));
                }

                verified_entries.push(WebBundleFileEntry {
                    path: rel_path,
                    sha256: actual_sha,
                    size: actual_size,
                });
            }

            if !staging_dir.join("index.html").is_file() {
                return Err("Staged bundle is missing required index.html".to_string());
            }
            let recomputed_id = compute_canonical_bundle_id(&verified_entries);
            if recomputed_id != manifest.bundle_id {
                return Err(format!(
                    "Recomputed bundleId mismatch: expected {}, got {}",
                    manifest.bundle_id, recomputed_id
                ));
            }

            let target_dir = bundles_root.join(&manifest.bundle_id);
            atomic_replace_dir(&staging_dir, &target_dir)?;
            Ok(target_dir)
        })();

        if result.is_err() {
            let _ = fs::remove_dir_all(&staging_dir);
        }
        result
    }

    /// Stages, verifies every file's byte size & SHA-256 + canonical `bundleId`, and atomically
    /// promotes the bundle into `<root>/bundles/<bundleId>/`. Cleans up staging on any failure.
    pub fn install_bundle_from_bytes(
        &self,
        manifest: &ValidatedWebBundleManifest,
        files_bytes: &HashMap<String, Vec<u8>>,
    ) -> Result<PathBuf, String> {
        let mut sources = HashMap::with_capacity(files_bytes.len());
        for (path, bytes) in files_bytes {
            sources.insert(path.clone(), StagedAssetSource::Downloaded(bytes.clone()));
        }
        self.install_bundle_from_sources(manifest, &sources)
    }

    pub fn activate_verified_bundle(
        &self,
        manifest: &ValidatedWebBundleManifest,
        hub_url: &str,
        synced_at: String,
    ) -> Result<WebBundleStatus, String> {
        let Some(bundle_dir) = self.bundle_dir(&manifest.bundle_id) else {
            return Err("Invalid bundleId".to_string());
        };
        if !bundle_dir.join("index.html").is_file() {
            return Err("Cannot activate bundle: index.html missing on disk".to_string());
        }

        {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.active_bundle_id = Some(manifest.bundle_id.clone());
            guard.active_hub_url = Some(hub_url.trim().trim_end_matches('/').to_string());
            guard.active_hub_version = manifest.hub_version.clone();
            guard.active_built_at = manifest.built_at.clone();
            guard.active_file_count = Some(manifest.files.len());
            guard.active_total_bytes = Some(manifest.total_bytes);
            guard.last_synced_at = Some(synced_at);
            guard.last_rollback_reason = None;
            guard.last_rollback_at = None;

            // Update LRU cached bundle list and prune beyond WEB_BUNDLE_MAX_CACHED_VERSIONS
            guard.cached_bundles.retain(|id| id != &manifest.bundle_id);
            guard.cached_bundles.push(manifest.bundle_id.clone());
            while guard.cached_bundles.len() > WEB_BUNDLE_MAX_CACHED_VERSIONS {
                let evicted = guard.cached_bundles.remove(0);
                if guard.active_bundle_id.as_deref() != Some(evicted.as_str()) {
                    let _ = fs::remove_dir_all(self.root_dir.join("bundles").join(&evicted));
                }
            }

            // Also prune any orphan directories in `bundles/` not tracked in `cached_bundles`
            let keep: HashSet<String> = guard.cached_bundles.iter().cloned().collect();
            if let Ok(entries) = fs::read_dir(self.root_dir.join("bundles")) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if !keep.contains(&name) {
                        let _ = fs::remove_dir_all(entry.path());
                    }
                }
            }

            self.persist_state_locked(&guard)?;
        }

        Ok(self.status(Some(true)))
    }

    /// Serves a `nous-app://localhost/...` (or Windows `http://nous-app.localhost/...`) request
    /// from the active verified bundle directory with strict path-traversal rejection, standard MIME
    /// types, CSP consistent with `tauri.conf.json`, SPA `index.html` fallback, and transparent
    /// fallback to the built-in embedded asset resolver when hot-reload is inactive or unavailable.
    pub fn serve_protocol_request<F>(
        &self,
        method: &str,
        raw_uri_path: &str,
        csp: &str,
        builtin_fallback: F,
    ) -> NousAppResponseData
    where
        F: Fn(&str) -> Option<(Vec<u8>, String)>,
    {
        if method != "GET" && method != "HEAD" {
            return NousAppResponseData {
                status: 405,
                content_type: "text/plain; charset=utf-8".to_string(),
                csp: None,
                cache_control: "no-store",
                body: b"Method Not Allowed".to_vec(),
            };
        }

        let is_head = method == "HEAD";
        let path_only = raw_uri_path
            .split('#')
            .next()
            .unwrap_or(raw_uri_path)
            .split('?')
            .next()
            .unwrap_or(raw_uri_path);
        let decoded = match percent_decode_uri_path(path_only) {
            Ok(p) => p,
            Err(_) => {
                return NousAppResponseData {
                    status: 400,
                    content_type: "text/plain; charset=utf-8".to_string(),
                    csp: None,
                    cache_control: "no-store",
                    body: if is_head { Vec::new() } else { b"Bad Request".to_vec() },
                };
            }
        };

        let trimmed = decoded.trim_start_matches('/').trim_end_matches('/');
        let rel_path = if trimmed.is_empty() {
            "index.html".to_string()
        } else {
            match validate_bundle_rel_path(trimmed) {
                Ok(p) => p,
                Err(_) => {
                    return NousAppResponseData {
                        status: 400,
                        content_type: "text/plain; charset=utf-8".to_string(),
                        csp: None,
                        cache_control: "no-store",
                        body: if is_head {
                            Vec::new()
                        } else {
                            b"Invalid Path".to_vec()
                        },
                    };
                }
            }
        };

        // 1. Attempt serving from active verified Hub bundle
        if let Some(bundle_dir) = self.active_bundle_dir() {
            if let Ok(canon_root) = fs::canonicalize(&bundle_dir) {
                let candidate = bundle_dir.join(&rel_path);
                if is_path_within_dir(&candidate, &canon_root) && candidate.is_file() {
                    if let Ok(bytes) = fs::read(&candidate) {
                        let mime = infer_web_bundle_mime_type(&candidate);
                        let is_html = mime.starts_with("text/html");
                        return NousAppResponseData {
                            status: 200,
                            content_type: mime.to_string(),
                            csp: if is_html { Some(csp.to_string()) } else { None },
                            cache_control: if is_html { "no-store" } else { "no-cache" },
                            body: if is_head { Vec::new() } else { bytes },
                        };
                    }
                }

                // SPA fallback to active bundle's `index.html` for extension-less routes (e.g. `/settings`)
                let has_extension = Path::new(&rel_path).extension().is_some();
                if !has_extension {
                    let index_path = bundle_dir.join("index.html");
                    if is_path_within_dir(&index_path, &canon_root) && index_path.is_file() {
                        if let Ok(bytes) = fs::read(&index_path) {
                            return NousAppResponseData {
                                status: 200,
                                content_type: "text/html; charset=utf-8".to_string(),
                                csp: Some(csp.to_string()),
                                cache_control: "no-store",
                                body: if is_head { Vec::new() } else { bytes },
                            };
                        }
                    }
                } else {
                    // Do not mix missing static chunks from a hot bundle with mismatched built-in assets.
                    return NousAppResponseData {
                        status: 404,
                        content_type: "text/plain; charset=utf-8".to_string(),
                        csp: None,
                        cache_control: "no-store",
                        body: if is_head {
                            Vec::new()
                        } else {
                            b"Not Found".to_vec()
                        },
                    };
                }
            }
        }

        // 2. Transparent fallback to built-in embedded asset resolver
        if let Some((bytes, mime)) = builtin_fallback(&rel_path) {
            let is_html = mime.starts_with("text/html");
            return NousAppResponseData {
                status: 200,
                content_type: mime,
                csp: if is_html { Some(csp.to_string()) } else { None },
                cache_control: if is_html { "no-store" } else { "no-cache" },
                body: if is_head { Vec::new() } else { bytes },
            };
        }

        if rel_path != "index.html" && Path::new(&rel_path).extension().is_none() {
            if let Some((bytes, mime)) = builtin_fallback("index.html") {
                return NousAppResponseData {
                    status: 200,
                    content_type: mime,
                    csp: Some(csp.to_string()),
                    cache_control: "no-store",
                    body: if is_head { Vec::new() } else { bytes },
                };
            }
        }

        NousAppResponseData {
            status: 404,
            content_type: "text/plain; charset=utf-8".to_string(),
            csp: None,
            cache_control: "no-store",
            body: if is_head {
                Vec::new()
            } else {
                b"Not Found".to_vec()
            },
        }
    }
}

#[allow(deprecated)]
pub fn ensure_rustls_crypto_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

fn is_loopback_host(url: &Url) -> bool {
    matches!(
        url.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
    )
}

pub fn build_web_bundle_http_client_for_url(url: &Url) -> Result<reqwest::Client, String> {
    ensure_rustls_crypto_provider();
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .user_agent(format!("NousDesktop/{}", env!("CARGO_PKG_VERSION")));
    if is_loopback_host(url) {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {}", e))
}

async fn download_and_verify_bundle_file(
    client: &reqwest::Client,
    clean_base: &str,
    bearer_token: Option<&str>,
    entry: &WebBundleFileEntry,
) -> Result<Vec<u8>, String> {
    let mut file_url = Url::parse(&format!("{}/api/v1/web-bundle/file", clean_base))
        .map_err(|e| format!("Failed to construct bundle file URL: {}", e))?;
    file_url.query_pairs_mut().append_pair("path", &entry.path);

    let mut req = client.get(file_url);
    if let Some(tok) = bearer_token.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(tok);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("下载前端资源 '{}' 失败：{}", entry.path, e))?;
    let code = resp.status();
    if code.as_u16() == 401 {
        return Err("下载前端资源时 Hub 认证失败（HTTP 401）".to_string());
    }
    if !code.is_success() {
        return Err(format!(
            "下载前端资源 '{}' 失败（HTTP {}）",
            entry.path,
            code.as_u16()
        ));
    }

    if let Some(hdr_sha) = resp
        .headers()
        .get("x-nous-file-sha256")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    {
        if hdr_sha != entry.sha256 {
            return Err(format!(
                "资源 '{}' 响应头 SHA-256 校验失败",
                entry.path
            ));
        }
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取前端资源 '{}' 内容失败：{}", entry.path, e))?
        .to_vec();
    let actual_size = bytes.len() as u64;
    if actual_size != entry.size {
        return Err(format!(
            "资源 '{}' 大小不匹配（预期 {} 字节，实际 {} 字节）",
            entry.path, entry.size, actual_size
        ));
    }
    let actual_sha = compute_sha256_hex(&bytes);
    if actual_sha != entry.sha256 {
        return Err(format!(
            "资源 '{}' SHA-256 完整性校验失败，已中止切换",
            entry.path
        ));
    }
    Ok(bytes)
}

/// Fetches the manifest from a Hub, reuses identical SHA-256 cached assets locally, and downloads
/// only changed/missing files with bounded concurrency before installing into `store`.
/// Never logs `bearer_token`.
pub async fn fetch_and_install_hub_bundle(
    store: &WebBundleStore,
    hub_url: &str,
    bearer_token: Option<&str>,
    force_reload: bool,
    currently_on_hub_origin: bool,
) -> Result<(String, bool, String, WebBundleStatus), String> {
    let clean_base = hub_url.trim().trim_end_matches('/');
    let base_url = Url::parse(clean_base)
        .map_err(|e| format!("Invalid Hub URL '{}': {}", clean_base, e))?;
    if !matches!(base_url.scheme(), "http" | "https") {
        return Err("Hub URL must use http:// or https://".to_string());
    }

    let client = build_web_bundle_http_client_for_url(&base_url)?;
    let manifest_url = format!("{}/api/v1/web-bundle/manifest", clean_base);
    let mut manifest_req = client.get(&manifest_url);
    if let Some(tok) = bearer_token.map(str::trim).filter(|s| !s.is_empty()) {
        manifest_req = manifest_req.bearer_auth(tok);
    }

    let manifest_res = manifest_req
        .send()
        .await
        .map_err(|e| format!("无法连接 Hub 获取前端清单：{}", e))?;
    let status_code = manifest_res.status();
    if status_code.as_u16() == 401 {
        return Err("Hub 认证失败（HTTP 401），请重新登录或检查凭据".to_string());
    }
    if !status_code.is_success() {
        return Err(format!(
            "获取 Hub 前端清单失败（HTTP {}）",
            status_code.as_u16()
        ));
    }

    let raw_manifest: HubWebBundleManifest = manifest_res
        .json()
        .await
        .map_err(|e| format!("解析 Hub 前端清单失败：{}", e))?;

    if !raw_manifest.available {
        let status = store.status(Some(currently_on_hub_origin));
        return Ok((
            "unavailable".to_string(),
            false,
            "目标 Hub 未启用内置 Web 静态资源（webDistDir 未配置）".to_string(),
            status,
        ));
    }

    let validated = verify_hub_manifest(&raw_manifest)?;

    // Fast path: already running this exact verified bundle on `nous-app` and caller didn't force reload
    if !force_reload
        && currently_on_hub_origin
        && store.active_bundle_id().as_deref() == Some(validated.bundle_id.as_str())
        && store.verify_cached_bundle_integrity(&validated)
    {
        let status = store.status(Some(true));
        return Ok((
            "up_to_date".to_string(),
            false,
            format!("当前已是 Hub 最新前端（#{}）", validated.short_id),
            status,
        ));
    }

    // Reuse intact cached bundle if already downloaded & integrity-verified on disk
    if !store.verify_cached_bundle_integrity(&validated) {
        let needed_keys: HashSet<(String, u64)> = validated
            .files
            .iter()
            .map(|e| (e.sha256.clone(), e.size))
            .collect();
        let cached_index = store.index_cached_assets_by_sha256_and_size(&needed_keys);

        let mut sources: HashMap<String, StagedAssetSource> =
            HashMap::with_capacity(validated.files.len());
        let mut missing_entries: Vec<WebBundleFileEntry> = Vec::new();
        let mut total_bytes: u64 = 0;

        for entry in &validated.files {
            if let Some(cached_path) = cached_index.get(&(entry.sha256.clone(), entry.size)) {
                total_bytes = total_bytes
                    .checked_add(entry.size)
                    .ok_or_else(|| "前端资源总大小溢出".to_string())?;
                if total_bytes > WEB_BUNDLE_MAX_TOTAL_BYTES {
                    return Err("前端资源总大小超过 64 MiB 安全上限".to_string());
                }
                sources.insert(
                    entry.path.clone(),
                    StagedAssetSource::CachedFile(cached_path.clone()),
                );
            } else {
                missing_entries.push(entry.clone());
            }
        }

        if !missing_entries.is_empty() {
            let worker_count = WEB_BUNDLE_DOWNLOAD_CONCURRENCY.min(missing_entries.len());
            let queue = Arc::new(Mutex::new(VecDeque::from(missing_entries)));
            let abort_flag = Arc::new(AtomicBool::new(false));
            let bearer_owned = bearer_token
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);

            let mut handles = Vec::with_capacity(worker_count);
            for _ in 0..worker_count {
                let queue = Arc::clone(&queue);
                let abort_flag = Arc::clone(&abort_flag);
                let client = client.clone();
                let base = clean_base.to_string();
                let bearer = bearer_owned.clone();
                handles.push(tauri::async_runtime::spawn(async move {
                    let mut downloaded: Vec<(String, Vec<u8>)> = Vec::new();
                    loop {
                        if abort_flag.load(Ordering::Relaxed) {
                            return Ok(downloaded);
                        }
                        let next_entry = {
                            let mut guard = queue
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            guard.pop_front()
                        };
                        let Some(entry) = next_entry else {
                            break;
                        };
                        match download_and_verify_bundle_file(
                            &client,
                            &base,
                            bearer.as_deref(),
                            &entry,
                        )
                        .await
                        {
                            Ok(bytes) => downloaded.push((entry.path, bytes)),
                            Err(err) => {
                                abort_flag.store(true, Ordering::Relaxed);
                                return Err(err);
                            }
                        }
                    }
                    Ok(downloaded)
                }));
            }

            let mut first_error: Option<String> = None;
            for handle in handles {
                match handle.await {
                    Ok(Ok(batch)) => {
                        for (path, bytes) in batch {
                            total_bytes = total_bytes
                                .checked_add(bytes.len() as u64)
                                .ok_or_else(|| "前端资源总大小溢出".to_string())?;
                            if total_bytes > WEB_BUNDLE_MAX_TOTAL_BYTES {
                                return Err("前端资源总大小超过 64 MiB 安全上限".to_string());
                            }
                            sources.insert(path, StagedAssetSource::Downloaded(bytes));
                        }
                    }
                    Ok(Err(err)) => {
                        if first_error.is_none() {
                            first_error = Some(err);
                        }
                    }
                    Err(join_err) => {
                        if first_error.is_none() {
                            first_error =
                                Some(format!("并发下载前端资源任务异常终止：{}", join_err));
                        }
                    }
                }
            }
            if let Some(err) = first_error {
                return Err(err);
            }
        }

        store.install_bundle_from_sources(&validated, &sources)?;
    }

    let status = store.activate_verified_bundle(&validated, clean_base, now_iso8601())?;
    Ok((
        "updated".to_string(),
        true,
        format!("已同步并校验 Hub 最新前端（#{}），正在切换...", validated.short_id),
        status,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_bundle_root(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("nous-web-bundle-test-{}-{}", label, nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_valid_bundle(
        index_html: &[u8],
        app_js: &[u8],
    ) -> (HubWebBundleManifest, HashMap<String, Vec<u8>>) {
        let mut files_map = HashMap::new();
        files_map.insert("index.html".to_string(), index_html.to_vec());
        files_map.insert("assets/app.js".to_string(), app_js.to_vec());

        let mut entries = vec![
            WebBundleFileEntry {
                path: "assets/app.js".to_string(),
                sha256: compute_sha256_hex(app_js),
                size: app_js.len() as u64,
            },
            WebBundleFileEntry {
                path: "index.html".to_string(),
                sha256: compute_sha256_hex(index_html),
                size: index_html.len() as u64,
            },
        ];
        entries.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
        let bundle_id = compute_canonical_bundle_id(&entries);
        let total_bytes = entries.iter().map(|e| e.size).sum();

        let manifest = HubWebBundleManifest {
            available: true,
            bundle_id: Some(bundle_id.clone()),
            short_id: Some(bundle_id[..12].to_string()),
            hub_version: Some("0.7.5".to_string()),
            file_count: Some(entries.len()),
            total_bytes: Some(total_bytes),
            built_at: Some("2026-12-26T04:00:00Z".to_string()),
            files: Some(entries),
        };
        (manifest, files_map)
    }

    #[test]
    fn canonical_bundle_id_is_deterministic_regardless_of_input_order() {
        let e1 = WebBundleFileEntry {
            path: "assets/app.js".to_string(),
            sha256: compute_sha256_hex(b"console.log(1);"),
            size: 15,
        };
        let e2 = WebBundleFileEntry {
            path: "index.html".to_string(),
            sha256: compute_sha256_hex(b"<html></html>"),
            size: 13,
        };
        let id_asc = compute_canonical_bundle_id(&[e1.clone(), e2.clone()]);
        let id_desc = compute_canonical_bundle_id(&[e2.clone(), e1.clone()]);
        assert_eq!(id_asc, id_desc);
        assert!(is_valid_sha256_hex(&id_asc));

        let expected_canonical = format!(
            "assets/app.js:{}:15\nindex.html:{}:13",
            e1.sha256, e2.sha256
        );
        assert_eq!(id_asc, compute_sha256_hex(expected_canonical.as_bytes()));
    }

    #[test]
    fn rejects_tampered_files_path_traversal_missing_index_and_oversized_manifests() {
        let root = make_temp_bundle_root("reject");
        let store = WebBundleStore::new(root.clone(), "0.7.4".to_string());

        // 1. Path traversal in manifest is rejected
        let bad_path_manifest = HubWebBundleManifest {
            available: true,
            bundle_id: Some("a".repeat(64)),
            short_id: Some("a".repeat(12)),
            hub_version: Some("0.7.5".to_string()),
            file_count: Some(2),
            total_bytes: Some(10),
            built_at: None,
            files: Some(vec![
                WebBundleFileEntry {
                    path: "../escape.js".to_string(),
                    sha256: compute_sha256_hex(b"evil"),
                    size: 4,
                },
                WebBundleFileEntry {
                    path: "index.html".to_string(),
                    sha256: compute_sha256_hex(b"<html>"),
                    size: 6,
                },
            ]),
        };
        assert!(verify_hub_manifest(&bad_path_manifest).is_err());

        // 2. Missing index.html is rejected
        let only_js = vec![WebBundleFileEntry {
            path: "assets/app.js".to_string(),
            sha256: compute_sha256_hex(b"ok"),
            size: 2,
        }];
        let no_index = HubWebBundleManifest {
            available: true,
            bundle_id: Some(compute_canonical_bundle_id(&only_js)),
            short_id: None,
            hub_version: None,
            file_count: Some(1),
            total_bytes: Some(2),
            built_at: None,
            files: Some(only_js),
        };
        let err_no_index = verify_hub_manifest(&no_index).expect_err("must reject missing index.html");
        assert!(err_no_index.contains("index.html"));

        // 3. Oversized (> 64 MiB) manifest is rejected before download
        let huge_entries = vec![
            WebBundleFileEntry {
                path: "index.html".to_string(),
                sha256: compute_sha256_hex(b"<html></html>"),
                size: 13,
            },
            WebBundleFileEntry {
                path: "assets/huge.bin".to_string(),
                sha256: "0".repeat(64),
                size: WEB_BUNDLE_MAX_TOTAL_BYTES,
            },
        ];
        let huge_manifest = HubWebBundleManifest {
            available: true,
            bundle_id: Some(compute_canonical_bundle_id(&huge_entries)),
            short_id: None,
            hub_version: None,
            file_count: Some(2),
            total_bytes: Some(WEB_BUNDLE_MAX_TOTAL_BYTES + 13),
            built_at: None,
            files: Some(huge_entries),
        };
        let err_huge = verify_hub_manifest(&huge_manifest).expect_err("must reject > 64 MiB");
        assert!(err_huge.contains("64 MiB"));

        // 4. Tampered file bytes fail SHA-256 verification and clean up staging dir
        let (manifest, mut files_map) = make_valid_bundle(b"<html>ok</html>", b"console.log(1);");
        let validated = verify_hub_manifest(&manifest).unwrap();
        files_map.insert("assets/app.js".to_string(), b"console.log(9);".to_vec());
        let err_tamper = store
            .install_bundle_from_bytes(&validated, &files_map)
            .expect_err("tampered payload must fail SHA-256 check");
        assert!(err_tamper.contains("SHA-256 mismatch"));
        assert!(!root.join("bundles").join(&validated.bundle_id).exists());
        assert_eq!(fs::read_dir(root.join("staging")).unwrap().count(), 0);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn installs_atomically_prunes_beyond_3_versions_and_serves_nous_app_with_fallbacks() {
        let root = make_temp_bundle_root("serve");
        let store = WebBundleStore::new(root.clone(), "0.7.4".to_string());

        // Before activation, nous-app transparently falls back to built-in asset resolver
        let builtin_res = store.serve_protocol_request("GET", "/", NOUS_APP_DEFAULT_CSP, |p| {
            if p == "index.html" {
                Some((b"<html>builtin</html>".to_vec(), "text/html; charset=utf-8".to_string()))
            } else {
                None
            }
        });
        assert_eq!(builtin_res.status, 200);
        assert_eq!(builtin_res.body, b"<html>builtin</html>");
        assert_eq!(builtin_res.csp.as_deref(), Some(NOUS_APP_DEFAULT_CSP));

        // Install 4 distinct versions and verify LRU pruning keeps at most 3
        let mut bundle_ids = Vec::new();
        for v in 1..=4 {
            let html = format!("<html>hot-v{}</html>", v);
            let js = format!("export const v = {};", v);
            let (m, map) = make_valid_bundle(html.as_bytes(), js.as_bytes());
            let validated = verify_hub_manifest(&m).unwrap();
            store.install_bundle_from_bytes(&validated, &map).unwrap();
            let st = store
                .activate_verified_bundle(&validated, "http://127.0.0.1:8787", "2026-12-26T04:00:00Z".to_string())
                .unwrap();
            assert_eq!(st.source, "hub");
            assert_eq!(st.active_bundle_id.as_deref(), Some(validated.bundle_id.as_str()));
            bundle_ids.push(validated.bundle_id);
        }

        // First version evicted; versions 2..=4 retained
        assert!(!root.join("bundles").join(&bundle_ids[0]).exists());
        assert!(root.join("bundles").join(&bundle_ids[1]).exists());
        assert!(root.join("bundles").join(&bundle_ids[2]).exists());
        assert!(root.join("bundles").join(&bundle_ids[3]).exists());
        assert_eq!(store.status(Some(true)).cached_bundle_count, 3);

        // Protocol serves hot v4 files + CSP + SPA fallback + blocks traversal
        let hot_index = store.serve_protocol_request("GET", "/", NOUS_APP_DEFAULT_CSP, |_| None);
        assert_eq!(hot_index.status, 200);
        assert_eq!(hot_index.body, b"<html>hot-v4</html>");
        assert_eq!(hot_index.csp.as_deref(), Some(NOUS_APP_DEFAULT_CSP));

        let hot_js =
            store.serve_protocol_request("GET", "/assets/app.js", NOUS_APP_DEFAULT_CSP, |_| None);
        assert_eq!(hot_js.status, 200);
        assert_eq!(hot_js.content_type, "application/javascript; charset=utf-8");
        assert_eq!(hot_js.body, b"export const v = 4;");
        assert!(hot_js.csp.is_none());

        let spa_route =
            store.serve_protocol_request("GET", "/settings", NOUS_APP_DEFAULT_CSP, |_| None);
        assert_eq!(spa_route.status, 200);
        assert_eq!(spa_route.body, b"<html>hot-v4</html>");

        let traversal = store.serve_protocol_request(
            "GET",
            "/assets/../../state.json",
            NOUS_APP_DEFAULT_CSP,
            |_| None,
        );
        assert_eq!(traversal.status, 400);

        let hidden =
            store.serve_protocol_request("GET", "/.env", NOUS_APP_DEFAULT_CSP, |_| None);
        assert_eq!(hidden.status, 400);

        let missing_chunk = store.serve_protocol_request(
            "GET",
            "/assets/missing.js",
            NOUS_APP_DEFAULT_CSP,
            |_| Some((b"wrong-builtin-chunk".to_vec(), "application/javascript".to_string())),
        );
        assert_eq!(missing_chunk.status, 404);

        // Reloading store from disk restores persisted active bundle & cached count
        let reloaded = WebBundleStore::new(root.clone(), "0.7.4".to_string());
        let st_reloaded = reloaded.status(None);
        assert_eq!(st_reloaded.source, "hub");
        assert_eq!(
            st_reloaded.active_bundle_id.as_deref(),
            Some(bundle_ids[3].as_str())
        );
        assert_eq!(st_reloaded.cached_bundle_count, 3);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn watchdog_auto_rollback_state_machine_handles_timeout_confirm_and_superseding() {
        let root = make_temp_bundle_root("watchdog");
        let store = WebBundleStore::new(root.clone(), "0.7.4".to_string());
        let (m, map) = make_valid_bundle(b"<html>broken</html>", b"throw new Error('boom');");
        let validated = verify_hub_manifest(&m).unwrap();
        store.install_bundle_from_bytes(&validated, &map).unwrap();
        store.set_follow_hub(true).unwrap();
        store
            .activate_verified_bundle(&validated, "http://127.0.0.1:8787", "2026-12-26T04:00:00Z".to_string())
            .unwrap();

        // Arm generation 1 -> unconfirmed timeout triggers rollback
        let gen1 = store.watchdog.arm(&validated.bundle_id);
        assert!(store.watchdog.is_pending());
        assert_eq!(
            store.watchdog.should_rollback(gen1).as_deref(),
            Some(validated.bundle_id.as_str())
        );

        // Confirming boot disarms rollback
        assert_eq!(
            store.watchdog.confirm().as_deref(),
            Some(validated.bundle_id.as_str())
        );
        assert!(!store.watchdog.is_pending());
        assert_eq!(store.watchdog.should_rollback(gen1), None);

        // Arming gen2 and superseding with gen3 invalidates stale gen2 timer
        let gen2 = store.watchdog.arm(&validated.bundle_id);
        let gen3 = store.watchdog.arm(&validated.bundle_id);
        assert!(gen3 > gen2);
        assert_eq!(store.watchdog.should_rollback(gen2), None);
        assert_eq!(
            store.watchdog.should_rollback(gen3).as_deref(),
            Some(validated.bundle_id.as_str())
        );

        // Simulated watchdog timeout resets active bundle, disables followHub, and records reason
        let reason = "Boot confirm timed out after 10s".to_string();
        let rolled = store
            .reset_to_builtin(Some(reason.clone()), Some("2026-12-26T04:00:10Z".to_string()))
            .unwrap();
        assert_eq!(rolled.source, "builtin");
        assert!(!rolled.follow_hub);
        assert_eq!(rolled.active_bundle_id, None);
        assert_eq!(rolled.last_rollback_reason.as_deref(), Some(reason.as_str()));
        assert!(!store.watchdog.is_pending());

        // Persisted rollback reason survives restart
        let reopened = WebBundleStore::new(root.clone(), "0.7.4".to_string());
        let st = reopened.status(None);
        assert_eq!(st.source, "builtin");
        assert!(!st.follow_hub);
        assert_eq!(st.last_rollback_reason.as_deref(), Some(reason.as_str()));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn prefs_bridge_filters_allowlist_blocks_secrets_supports_multi_window_ttl_and_explicit_clear() {
        let bridge = WebPrefsBridge::with_ttl(Duration::from_secs(15));
        let t0 = Instant::now();
        let mut input = HashMap::new();
        input.insert("nous_hub_base_url".to_string(), "http://127.0.0.1:8787".to_string());
        input.insert("nous_cockpit_theme".to_string(), "dark".to_string());
        input.insert("nous.updaterEndpoint".to_string(), "http://mirror.local/latest.json".to_string());
        input.insert("nous.hubUrl".to_string(), "http://127.0.0.1:8787".to_string());
        input.insert("nous.sidebar.activeTab".to_string(), "workstreams".to_string());
        input.insert("nous.inspector.open".to_string(), "true".to_string());
        input.insert("nous.ui.density".to_string(), "compact".to_string());
        input.insert("nous.ui.zoomFactor".to_string(), "1.1".to_string());
        // Secrets / unknown keys MUST be stripped
        input.insert("nous_hub_api_token".to_string(), "secret_token_never_bridge".to_string());
        input.insert("arbitrary_key".to_string(), "ignored".to_string());

        let saved = bridge.save_at(input, t0).unwrap();
        assert_eq!(saved, 8);

        // Pop-out window reads first within TTL without stealing prefs from main
        let popout_read = bridge.take_at(t0 + Duration::from_secs(1));
        assert_eq!(popout_read.len(), 8);
        assert_eq!(
            popout_read.get("nous_hub_base_url").map(String::as_str),
            Some("http://127.0.0.1:8787")
        );
        assert_eq!(
            popout_read.get("nous.sidebar.activeTab").map(String::as_str),
            Some("workstreams")
        );
        assert_eq!(
            popout_read.get("nous.ui.density").map(String::as_str),
            Some("compact")
        );
        assert_eq!(
            popout_read.get("nous.ui.zoomFactor").map(String::as_str),
            Some("1.1")
        );
        assert!(!popout_read.contains_key("nous_hub_api_token"));
        assert!(!popout_read.contains_key("arbitrary_key"));

        // Main window reads shortly after within TTL and still gets the full prefs snapshot
        let main_read = bridge.take_at(t0 + Duration::from_secs(3));
        assert_eq!(main_read, popout_read);

        // Clearing on confirm_web_bundle_boot from "main" empties the bridge immediately
        bridge.clear();
        assert!(bridge.take_at(t0 + Duration::from_secs(4)).is_empty());

        // TTL expiration automatically evicts unconfirmed prefs
        let mut input2 = HashMap::new();
        input2.insert("nous.ui.zoomFactor".to_string(), "1.25".to_string());
        assert_eq!(bridge.save_at(input2, t0).unwrap(), 1);
        assert_eq!(
            bridge
                .take_at(t0 + Duration::from_secs(15))
                .get("nous.ui.zoomFactor")
                .map(String::as_str),
            Some("1.25")
        );
        assert!(bridge.take_at(t0 + Duration::from_secs(16)).is_empty());
        // Once expired and cleared, subsequent reads stay empty
        assert!(bridge.take_at(t0 + Duration::from_secs(17)).is_empty());
    }

    #[test]
    fn prefs_bridge_allows_all_14_extended_non_secret_user_state_keys() {
        const EXTENDED_KEYS: [&str; 14] = [
            "nous.composer.drafts.v1",
            "nous.composer.sendShortcut",
            "nous.turn.bookmarks.v1",
            "nous.session.readState.v1",
            "nous.split.sessionId.v1",
            "nous.split.panelRatio.v1",
            "nous.ui.linkOpenPolicy",
            "nous.ui.nodeSshHostAliases",
            "nous.globalSearch.recentQueries",
            "nous.spotlight.lastBotId",
            "nous.observatory.pricingRates.v1",
            "nous.quotaPopover.selectedNodeId",
            "nous.voice.dictationLang",
            "nous:composer-busy-mode",
        ];

        let bridge = WebPrefsBridge::with_ttl(Duration::from_secs(15));
        let t0 = Instant::now();
        let mut input = HashMap::new();
        for (idx, key) in EXTENDED_KEYS.iter().enumerate() {
            assert!(
                WebPrefsBridge::is_allowed_key(key),
                "expected '{}' to be in ALLOWED_WEB_PREFS_KEYS",
                key
            );
            input.insert((*key).to_string(), format!("val_{}", idx));
        }
        // Secrets must still be rejected
        input.insert("nous_hub_api_token".to_string(), "top-secret".to_string());
        input.insert("nous.auth.cookie".to_string(), "never-bridge".to_string());

        let saved = bridge.save_at(input, t0).unwrap();
        assert_eq!(saved, EXTENDED_KEYS.len());

        let restored = bridge.take_at(t0 + Duration::from_secs(1));
        assert_eq!(restored.len(), EXTENDED_KEYS.len());
        for (idx, key) in EXTENDED_KEYS.iter().enumerate() {
            assert_eq!(
                restored.get(*key).map(String::as_str),
                Some(format!("val_{}", idx).as_str())
            );
        }
        assert!(!restored.contains_key("nous_hub_api_token"));
        assert!(!restored.contains_key("nous.auth.cookie"));
    }

    #[test]
    fn atomic_replace_dir_swaps_cleanly_and_restores_backup_on_rename_failure() {
        let root = make_temp_bundle_root("atomic-replace");
        let target = root.join("target-bundle");
        let staging = root.join("staging-bundle");
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&staging).unwrap();
        fs::write(target.join("index.html"), b"<html>v1</html>").unwrap();
        fs::write(staging.join("index.html"), b"<html>v2</html>").unwrap();

        // 1. Successful swap replaces target with staging and cleans up `.bak`
        atomic_replace_dir(&staging, &target).expect("swap should succeed");
        assert_eq!(fs::read(target.join("index.html")).unwrap(), b"<html>v2</html>");
        assert!(!staging.exists());
        let leftover_bak = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().ends_with(".bak"));
        assert!(!leftover_bak, "backup dir must be cleaned up on success");

        // 2. Failed swap (missing staging dir) restores original target from `.bak`
        let missing_staging = root.join("does-not-exist");
        let err = atomic_replace_dir(&missing_staging, &target)
            .expect_err("missing staging dir must fail");
        assert!(err.contains("Failed to atomically move staged bundle"));
        assert_eq!(
            fs::read(target.join("index.html")).unwrap(),
            b"<html>v2</html>",
            "original bundle must be restored intact on failure"
        );
        let leftover_bak_after_fail = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().ends_with(".bak"));
        assert!(
            !leftover_bak_after_fail,
            "backup dir must be moved back into target on failure"
        );

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn sync_lock_serializes_concurrent_bundle_sync_tasks() {
        let root = make_temp_bundle_root("sync-lock");
        let store = Arc::new(WebBundleStore::new(root.clone(), "0.9.0".to_string()));
        let active_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let max_observed = Arc::new(std::sync::atomic::AtomicUsize::new(0));

        tauri::async_runtime::block_on(async {
            let mut handles = Vec::new();
            for _ in 0..4 {
                let s = Arc::clone(&store);
                let active = Arc::clone(&active_count);
                let max_obs = Arc::clone(&max_observed);
                handles.push(tauri::async_runtime::spawn(async move {
                    let _guard = s.sync_lock.lock().await;
                    let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_obs.fetch_max(cur, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(15));
                    active.fetch_sub(1, Ordering::SeqCst);
                }));
            }
            for h in handles {
                h.await.unwrap();
            }
        });

        assert_eq!(
            max_observed.load(Ordering::SeqCst),
            1,
            "single-flight sync_lock must serialize concurrent sync callers"
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn formats_os_origin_urls_and_iso8601_timestamps_accurately() {
        assert_eq!(format_nous_app_url_for_os(false), "nous-app://localhost/");
        assert_eq!(format_nous_app_url_for_os(true), "http://nous-app.localhost/");
        assert_eq!(format_builtin_app_url_for_os(false), "tauri://localhost/");
        assert_eq!(format_builtin_app_url_for_os(true), "http://tauri.localhost/");

        assert!(is_nous_app_origin_url(&Url::parse("nous-app://localhost/").unwrap()));
        assert!(is_nous_app_origin_url(&Url::parse("http://nous-app.localhost/settings").unwrap()));
        assert!(!is_nous_app_origin_url(&Url::parse("https://nous-app.localhost/").unwrap()));
        assert!(!is_nous_app_origin_url(&Url::parse("tauri://localhost/").unwrap()));

        assert_eq!(unix_secs_to_iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(unix_secs_to_iso8601(1_798_286_400), "2026-12-26T12:00:00Z");
    }

    #[test]
    fn default_csp_matches_tauri_conf_and_allows_blob_pdf_objects() {
        let conf_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json");
        let raw = fs::read_to_string(&conf_path).expect("tauri.conf.json must exist");
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).expect("tauri.conf.json must be valid JSON");
        let conf_csp = parsed
            .pointer("/app/security/csp")
            .and_then(|v| v.as_str())
            .expect("tauri.conf.json must define app.security.csp");

        assert_eq!(conf_csp, NOUS_APP_DEFAULT_CSP);
        assert!(conf_csp.contains("media-src 'self' http: https: blob: data:;"));
        assert!(conf_csp.contains("object-src 'self' blob:;"));

        let frame_src = conf_csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("frame-src "))
            .expect("CSP must define a frame-src directive");
        let frame_tokens: Vec<&str> = frame_src.split_whitespace().collect();
        assert!(
            frame_tokens.contains(&"nous-plugin:"),
            "frame-src must allow nous-plugin: custom protocol: {}",
            frame_src
        );
        assert!(
            frame_tokens.contains(&"http://nous-plugin.localhost"),
            "frame-src must allow http://nous-plugin.localhost: {}",
            frame_src
        );
        assert!(
            frame_tokens.contains(&"https://nous-plugin.localhost"),
            "frame-src must allow https://nous-plugin.localhost: {}",
            frame_src
        );
    }

    #[test]
    fn resolves_web_bundles_root_dir_with_test_instance_override() {
        let app_dir = PathBuf::from("/prod/app-data");
        let test_dir = PathBuf::from("/tmp/nous-test-isolated");

        assert_eq!(
            resolve_web_bundles_root_dir(Some(app_dir.clone()), None),
            app_dir.join("web-bundles")
        );
        assert_eq!(
            resolve_web_bundles_root_dir(Some(app_dir), Some(&test_dir)),
            test_dir.join("web-bundles")
        );
        assert_eq!(
            resolve_web_bundles_root_dir(None, Some(&test_dir)),
            test_dir.join("web-bundles")
        );
    }

    fn make_multi_file_bundle(
        files: &[(&str, &[u8])],
    ) -> (HubWebBundleManifest, HashMap<String, Vec<u8>>) {
        let mut files_map = HashMap::new();
        let mut entries = Vec::with_capacity(files.len());
        for (path, content) in files {
            files_map.insert((*path).to_string(), content.to_vec());
            entries.push(WebBundleFileEntry {
                path: (*path).to_string(),
                sha256: compute_sha256_hex(content),
                size: content.len() as u64,
            });
        }
        entries.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
        let bundle_id = compute_canonical_bundle_id(&entries);
        let total_bytes = entries.iter().map(|e| e.size).sum();

        let manifest = HubWebBundleManifest {
            available: true,
            bundle_id: Some(bundle_id.clone()),
            short_id: Some(bundle_id[..12].to_string()),
            hub_version: Some("0.9.0".to_string()),
            file_count: Some(entries.len()),
            total_bytes: Some(total_bytes),
            built_at: Some("2026-12-28T05:00:00Z".to_string()),
            files: Some(entries),
        };
        (manifest, files_map)
    }

    fn spawn_mock_web_bundle_server(
        manifest_state: Arc<Mutex<(HubWebBundleManifest, HashMap<String, Vec<u8>>)>>,
        requested_files: Arc<Mutex<Vec<String>>>,
        tamper_path: Arc<Mutex<Option<String>>>,
    ) -> (String, Arc<AtomicBool>, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock HTTP server");
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);

        let handle = std::thread::spawn(move || {
            while !stop_flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let manifest_state = Arc::clone(&manifest_state);
                        let requested_files = Arc::clone(&requested_files);
                        let tamper_path = Arc::clone(&tamper_path);
                        std::thread::spawn(move || {
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                            let mut buf = [0u8; 8192];
                            let n = stream.read(&mut buf).unwrap_or(0);
                            if n == 0 {
                                return;
                            }
                            let req_str = String::from_utf8_lossy(&buf[..n]);
                            let target = req_str
                                .lines()
                                .next()
                                .and_then(|line| line.split_whitespace().nth(1))
                                .unwrap_or("/");

                            if target == "/api/v1/web-bundle/manifest" {
                                let body = {
                                    let guard = manifest_state.lock().unwrap();
                                    serde_json::to_vec(&guard.0).unwrap()
                                };
                                let header = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    body.len()
                                );
                                let _ = stream.write_all(header.as_bytes());
                                let _ = stream.write_all(&body);
                            } else if target.starts_with("/api/v1/web-bundle/file?") {
                                let full_url =
                                    Url::parse(&format!("http://127.0.0.1{}", target)).unwrap();
                                let rel_path = full_url
                                    .query_pairs()
                                    .find(|(k, _)| k == "path")
                                    .map(|(_, v)| v.into_owned())
                                    .unwrap_or_default();
                                requested_files.lock().unwrap().push(rel_path.clone());

                                let maybe_bytes = {
                                    let guard = manifest_state.lock().unwrap();
                                    guard.1.get(&rel_path).cloned()
                                };
                                if let Some(mut body) = maybe_bytes {
                                    let sha = compute_sha256_hex(&body);
                                    if tamper_path.lock().unwrap().as_deref()
                                        == Some(rel_path.as_str())
                                    {
                                        if let Some(first) = body.first_mut() {
                                            *first ^= 0xFF;
                                        }
                                    }
                                    let header = format!(
                                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nX-Nous-File-Sha256: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                        sha,
                                        body.len()
                                    );
                                    let _ = stream.write_all(header.as_bytes());
                                    let _ = stream.write_all(&body);
                                } else {
                                    let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot Found";
                                    let _ = stream.write_all(resp.as_bytes());
                                }
                            } else {
                                let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot Found";
                                let _ = stream.write_all(resp.as_bytes());
                            }
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        (format!("http://{}", addr), stop, handle)
    }

    #[test]
    fn reuses_identical_sha256_cached_chunks_and_downloads_only_changed_files_concurrently() {
        let root = make_temp_bundle_root("dedup-concurrent");
        let store = WebBundleStore::new(root.clone(), "0.9.0".to_string());

        let (v1_manifest, v1_files) = make_multi_file_bundle(&[
            ("index.html", b"<html><body>v1</body></html>"),
            ("assets/vendor.js", b"export const vendor = 'stable-vendor-chunk-v1';"),
            ("assets/shared.css", b"body { color: #111; background: #fff; }"),
            ("assets/chunk-a.js", b"export const a = 101;"),
            ("assets/chunk-b.js", b"export const b = 202;"),
            ("assets/chunk-c.js", b"export const c = 303;"),
            ("assets/chunk-d.js", b"export const d = 404;"),
            ("assets/chunk-e.js", b"export const e = 'v1-only';"),
        ]);
        let v1_validated = verify_hub_manifest(&v1_manifest).unwrap();

        let manifest_state = Arc::new(Mutex::new((v1_manifest.clone(), v1_files.clone())));
        let requested_files = Arc::new(Mutex::new(Vec::<String>::new()));
        let tamper_path = Arc::new(Mutex::new(None::<String>));

        let (base_url, stop, server_handle) = spawn_mock_web_bundle_server(
            Arc::clone(&manifest_state),
            Arc::clone(&requested_files),
            Arc::clone(&tamper_path),
        );

        // 1. Initial sync downloads all 8 files concurrently (exercising >6 concurrency bound)
        let (status1, reloaded1, _msg1, bundle_st1) = tauri::async_runtime::block_on(
            fetch_and_install_hub_bundle(&store, &base_url, None, false, false),
        )
        .expect("v1 sync must succeed");
        assert_eq!(status1, "updated");
        assert!(reloaded1);
        assert_eq!(
            bundle_st1.active_bundle_id.as_deref(),
            Some(v1_validated.bundle_id.as_str())
        );
        {
            let mut reqs = requested_files.lock().unwrap();
            assert_eq!(reqs.len(), 8);
            reqs.clear();
        }

        // 2. Publish v2 where ONLY `index.html` and `assets/chunk-e.js` changed;
        //    the other 6 assets have identical content & SHA-256 and MUST be reused locally.
        let (v2_manifest, v2_files) = make_multi_file_bundle(&[
            ("index.html", b"<html><body>v2-updated</body></html>"),
            ("assets/vendor.js", b"export const vendor = 'stable-vendor-chunk-v1';"),
            ("assets/shared.css", b"body { color: #111; background: #fff; }"),
            ("assets/chunk-a.js", b"export const a = 101;"),
            ("assets/chunk-b.js", b"export const b = 202;"),
            ("assets/chunk-c.js", b"export const c = 303;"),
            ("assets/chunk-d.js", b"export const d = 404;"),
            ("assets/chunk-e.js", b"export const e = 'v2-changed';"),
        ]);
        let v2_validated = verify_hub_manifest(&v2_manifest).unwrap();
        *manifest_state.lock().unwrap() = (v2_manifest.clone(), v2_files.clone());

        let (status2, reloaded2, _msg2, bundle_st2) = tauri::async_runtime::block_on(
            fetch_and_install_hub_bundle(&store, &base_url, None, false, true),
        )
        .expect("v2 deduped sync must succeed");
        assert_eq!(status2, "updated");
        assert!(reloaded2);
        assert_eq!(
            bundle_st2.active_bundle_id.as_deref(),
            Some(v2_validated.bundle_id.as_str())
        );
        assert!(store.verify_cached_bundle_integrity(&v2_validated));

        // Verify mock HTTP server ONLY served the 2 modified files; zero unchanged chunks re-fetched!
        {
            let mut downloaded: Vec<String> = requested_files.lock().unwrap().clone();
            downloaded.sort();
            assert_eq!(
                downloaded,
                vec!["assets/chunk-e.js".to_string(), "index.html".to_string()]
            );
            requested_files.lock().unwrap().clear();
        }

        // Verify reused & updated assets are served accurately from v2
        let served_vendor = store.serve_protocol_request(
            "GET",
            "/assets/vendor.js",
            NOUS_APP_DEFAULT_CSP,
            |_| None,
        );
        assert_eq!(served_vendor.status, 200);
        assert_eq!(
            served_vendor.body,
            b"export const vendor = 'stable-vendor-chunk-v1';"
        );
        let served_changed = store.serve_protocol_request(
            "GET",
            "/assets/chunk-e.js",
            NOUS_APP_DEFAULT_CSP,
            |_| None,
        );
        assert_eq!(served_changed.status, 200);
        assert_eq!(served_changed.body, b"export const e = 'v2-changed';");

        // 3. Publish v3 with a tampered modified file -> SHA-256 verification MUST reject it
        //    and leave active bundle untouched on v2 with zero staging leaks.
        let (v3_manifest, v3_files) = make_multi_file_bundle(&[
            ("index.html", b"<html><body>v3-tampered</body></html>"),
            ("assets/vendor.js", b"export const vendor = 'stable-vendor-chunk-v1';"),
        ]);
        *manifest_state.lock().unwrap() = (v3_manifest, v3_files);
        *tamper_path.lock().unwrap() = Some("index.html".to_string());

        let err = tauri::async_runtime::block_on(fetch_and_install_hub_bundle(
            &store, &base_url, None, false, true,
        ))
        .expect_err("tampered download must fail SHA-256 verification");
        assert!(err.contains("SHA-256"));
        assert_eq!(
            store.active_bundle_id().as_deref(),
            Some(v2_validated.bundle_id.as_str())
        );
        assert_eq!(fs::read_dir(root.join("staging")).unwrap().count(), 0);

        stop.store(true, Ordering::Relaxed);
        let _ = server_handle.join();
        let _ = fs::remove_dir_all(root);
    }
}
