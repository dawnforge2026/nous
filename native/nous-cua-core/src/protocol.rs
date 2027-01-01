use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fmt;

pub const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const PASSWORD_REDACTED: &str = "[REDACTED_PASSWORD]";

pub const JSONRPC_PARSE_ERROR: i32 = -32700;
pub const JSONRPC_INVALID_REQUEST: i32 = -32600;
pub const JSONRPC_METHOD_NOT_FOUND: i32 = -32601;
pub const JSONRPC_INVALID_PARAMS: i32 = -32602;
pub const JSONRPC_INTERNAL_ERROR: i32 = -32603;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DesktopCuaProvider {
    #[serde(rename = "macos-ax")]
    MacosAx,
    #[serde(rename = "windows-uia")]
    WindowsUia,
    #[serde(rename = "linux-atspi")]
    LinuxAtspi,
    #[serde(rename = "none")]
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaPermissionState {
    Granted,
    Denied,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaSessionState {
    Active,
    Locked,
    Disconnected,
    #[serde(rename = "session0")]
    Session0,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DesktopCuaErrorCode {
    DesktopCuaDisabled,
    PermissionDenied,
    DesktopSessionLocked,
    DesktopSessionDisconnected,
    SecureDesktopActive,
    SecureInputActive,
    NoActiveDisplay,
    WindowMinimized,
    CaptureProtected,
    ElevationRequired,
    ForegroundFocusRequired,
    FocusDenied,
    StaleElementRef,
    AppDenylisted,
    AppNotAllowlisted,
    PasswordFieldBlocked,
    #[serde(rename = "WINDOWS_SESSION_0_UNSUPPORTED")]
    WindowsSession0Unsupported,
    InsecureTransportBlocked,
    HelperUnavailable,
    WindowNotFound,
    HumanInputPreempted,
    WindowFullscreen,
}

impl DesktopCuaErrorCode {
    pub fn jsonrpc_code(self) -> i32 {
        match self {
            Self::DesktopCuaDisabled => -32000,
            Self::PermissionDenied => -32001,
            Self::DesktopSessionLocked => -32002,
            Self::DesktopSessionDisconnected => -32003,
            Self::SecureDesktopActive => -32004,
            Self::SecureInputActive => -32005,
            Self::NoActiveDisplay => -32006,
            Self::WindowMinimized => -32007,
            Self::CaptureProtected => -32008,
            Self::ElevationRequired => -32009,
            Self::ForegroundFocusRequired => -32010,
            Self::FocusDenied => -32011,
            Self::StaleElementRef => -32012,
            Self::AppDenylisted => -32013,
            Self::AppNotAllowlisted => -32014,
            Self::PasswordFieldBlocked => -32015,
            Self::WindowsSession0Unsupported => -32016,
            Self::InsecureTransportBlocked => -32017,
            Self::HelperUnavailable => -32018,
            Self::WindowNotFound => -32019,
            Self::HumanInputPreempted => -32020,
            Self::WindowFullscreen => -32021,
        }
    }

    pub fn is_retryable(self) -> bool {
        matches!(
            self,
            Self::DesktopSessionLocked
                | Self::DesktopSessionDisconnected
                | Self::SecureDesktopActive
                | Self::SecureInputActive
                | Self::NoActiveDisplay
                | Self::WindowMinimized
                | Self::ForegroundFocusRequired
                | Self::FocusDenied
                | Self::StaleElementRef
                | Self::HelperUnavailable
                | Self::WindowNotFound
                | Self::HumanInputPreempted
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaFocusPolicy {
    BackgroundOnly,
    AllowFocus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaSensitiveCategory {
    PasswordManager,
    SecurityAgent,
    Terminal,
    Browser,
    ImMail,
    SystemSettings,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaPointSpace {
    ImagePx,
    WindowNorm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaActionName {
    Click,
    DoubleClick,
    RightClick,
    Move,
    Drag,
    SetValue,
    TypeText,
    PressKey,
    Scroll,
    Focus,
    MoveResize,
    LaunchApp,
}

impl DesktopCuaActionName {
    pub fn is_text_input(self) -> bool {
        matches!(self, Self::TypeText | Self::SetValue)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaActionTier {
    A11ySemantic,
    BackgroundEvent,
    ForegroundInput,
    WindowApi,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaImageFormat {
    Jpeg,
    Png,
}

impl DesktopCuaImageFormat {
    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaPermissions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accessibility: Option<DesktopCuaPermissionState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screen_recording: Option<DesktopCuaPermissionState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaCapabilities {
    pub available: bool,
    pub provider: DesktopCuaProvider,
    pub background_input: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub helper_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsible_process: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_state: Option<DesktopCuaSessionState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permissions: Option<DesktopCuaPermissions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<DesktopCuaErrorCode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaVerifiedAppIdentity {
    pub app_id: String,
    pub pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_start_time_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_family_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signing_team_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_sign_valid: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elevated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sensitive_category: Option<DesktopCuaSensitiveCategory>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl DesktopCuaRect {
    pub fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            x,
            y,
            width: width.max(0.0),
            height: height.max(0.0),
        }
    }

    pub fn right(&self) -> f64 {
        self.x + self.width
    }

    pub fn bottom(&self) -> f64 {
        self.y + self.height
    }

    pub fn center(&self) -> (f64, f64) {
        (self.x + self.width * 0.5, self.y + self.height * 0.5)
    }

    pub fn intersect(&self, other: &Self) -> Option<Self> {
        let left = self.x.max(other.x);
        let top = self.y.max(other.y);
        let right = self.right().min(other.right());
        let bottom = self.bottom().min(other.bottom());
        if right > left && bottom > top {
            Some(Self::new(left, top, right - left, bottom - top))
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaAppInfo {
    pub app: DesktopCuaVerifiedAppIdentity,
    pub name: String,
    pub active: bool,
    pub window_count: u32,
}

fn default_dpi_scale() -> f64 {
    1.0
}

fn default_true() -> bool {
    true
}

fn default_max_depth() -> u32 {
    6
}

fn default_jpeg() -> DesktopCuaImageFormat {
    DesktopCuaImageFormat::Jpeg
}

fn default_quality() -> u8 {
    82
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaWindowInfo {
    pub window_id: String,
    pub pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_start_time_ms: Option<u64>,
    pub title: String,
    pub app: DesktopCuaVerifiedAppIdentity,
    pub bounds: DesktopCuaRect,
    #[serde(default = "default_dpi_scale")]
    pub dpi_scale: f64,
    #[serde(default)]
    pub minimized: bool,
    #[serde(default)]
    pub focused: bool,
    #[serde(default)]
    pub elevated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaA11yNode {
    #[serde(rename = "ref")]
    pub ref_id: String,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<DesktopCuaRect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_password: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interactive: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<DesktopCuaA11yNode>>,
}

impl DesktopCuaA11yNode {
    pub fn is_password_node(&self) -> bool {
        self.is_password == Some(true)
            || self.role.eq_ignore_ascii_case("secure_text_field")
            || self.role.eq_ignore_ascii_case("password_field")
            || self.role.eq_ignore_ascii_case("password-text")
            || self.role.eq_ignore_ascii_case("password text")
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaTreeDiffChange {
    #[serde(rename = "ref")]
    pub ref_id: String,
    pub fields: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaTreeDiff {
    pub base_snapshot_id: String,
    pub added: Vec<DesktopCuaA11yNode>,
    pub removed_refs: Vec<String>,
    pub changed: Vec<DesktopCuaTreeDiffChange>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaCapabilitiesParams {
    #[serde(default)]
    pub refresh: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaAppsParams {
    #[serde(default)]
    pub include_background: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaAppsResult {
    pub apps: Vec<DesktopCuaAppInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaWindowsParams {
    #[serde(default)]
    pub app_id: Option<String>,
    #[serde(default = "default_true")]
    pub include_minimized: bool,
}

impl Default for DesktopCuaWindowsParams {
    fn default() -> Self {
        Self {
            app_id: None,
            include_minimized: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaWindowsResult {
    pub windows: Vec<DesktopCuaWindowInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaSnapshotParams {
    pub window_id: String,
    #[serde(default = "default_max_depth")]
    pub max_depth: u32,
    #[serde(default = "default_true")]
    pub interactive_only: bool,
    #[serde(default)]
    pub delta: bool,
    #[serde(default)]
    pub base_snapshot_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaSnapshotResult {
    pub snapshot_id: String,
    pub window_id: String,
    pub app: DesktopCuaVerifiedAppIdentity,
    pub bounds: DesktopCuaRect,
    pub dpi_scale: f64,
    pub tree: Vec<DesktopCuaA11yNode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<DesktopCuaTreeDiff>,
    pub redacted_password_count: u32,
    pub node_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaImageSize {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaCrop {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub space: DesktopCuaPointSpace,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaScreenshotParams {
    #[serde(default)]
    pub window_id: Option<String>,
    #[serde(default)]
    pub full_screen: bool,
    #[serde(default)]
    pub annotated: bool,
    #[serde(default = "default_jpeg")]
    pub format: DesktopCuaImageFormat,
    #[serde(default = "default_quality")]
    pub quality: u8,
    #[serde(default)]
    pub max_width: Option<u32>,
    #[serde(default)]
    pub crop: Option<DesktopCuaCrop>,
    #[serde(default)]
    pub inline_image: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaScreenshotResult {
    pub screenshot_id: String,
    pub window_id: String,
    pub app: DesktopCuaVerifiedAppIdentity,
    pub mime_type: String,
    pub base64: String,
    pub byte_size: usize,
    pub image_size_px: DesktopCuaImageSize,
    pub window_bounds_logical: DesktopCuaRect,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crop_bounds_logical: Option<DesktopCuaRect>,
    pub dpi_scale: f64,
    pub redacted_regions_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub border_shown: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_backend: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaPoint {
    pub x: f64,
    pub y: f64,
    pub space: DesktopCuaPointSpace,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshot_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaActionParams {
    #[serde(default)]
    pub window_id: Option<String>,
    pub action: DesktopCuaActionName,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub snapshot_id: Option<String>,
    #[serde(default)]
    pub point: Option<DesktopCuaPoint>,
    #[serde(default)]
    pub to_point: Option<DesktopCuaPoint>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub keys: Option<Vec<String>>,
    #[serde(default)]
    pub direction: Option<DesktopCuaScrollDirection>,
    #[serde(default)]
    pub amount: Option<u32>,
    #[serde(default)]
    pub bounds: Option<DesktopCuaRect>,
    #[serde(default)]
    pub app_id: Option<String>,
    #[serde(default)]
    pub focus_policy: Option<DesktopCuaFocusPolicy>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaActionResult {
    pub ok: bool,
    pub action: DesktopCuaActionName,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier_used: Option<DesktopCuaActionTier>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus_changed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaInputMonitorAction {
    Arm,
    Check,
    Disarm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCuaInputMonitorReason {
    MouseMove,
    MouseClick,
    EscapeKey,
    PhysicalInput,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaInputMonitorParams {
    pub action: DesktopCuaInputMonitorAction,
    #[serde(default)]
    pub deadband_px: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaInputMonitorResult {
    pub supported: bool,
    pub armed: bool,
    pub preempted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<DesktopCuaInputMonitorReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaShutdownResult {
    pub ok: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCuaPingResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcId {
    Number(i64),
    String(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    pub id: JsonRpcId,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonRpcErrorData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<DesktopCuaErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<JsonRpcErrorData>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcSuccessResponse {
    pub jsonrpc: String,
    pub id: JsonRpcId,
    pub result: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcErrorResponse {
    pub jsonrpc: String,
    pub id: Option<JsonRpcId>,
    pub error: JsonRpcError,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcResponse {
    Success(JsonRpcSuccessResponse),
    Error(JsonRpcErrorResponse),
}

impl JsonRpcResponse {
    pub fn ok(id: JsonRpcId, result: Value) -> Self {
        Self::Success(JsonRpcSuccessResponse {
            jsonrpc: "2.0".to_string(),
            id,
            result,
        })
    }

    pub fn err(id: Option<JsonRpcId>, error: JsonRpcError) -> Self {
        Self::Error(JsonRpcErrorResponse {
            jsonrpc: "2.0".to_string(),
            id,
            error,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HelperError {
    pub code: i32,
    pub message: String,
    pub error_code: Option<DesktopCuaErrorCode>,
    pub retryable: Option<bool>,
    pub detail: Option<String>,
    pub window_id: Option<String>,
    pub app_id: Option<String>,
    pub target: Option<String>,
}

impl HelperError {
    pub fn cua(error_code: DesktopCuaErrorCode, message: impl Into<String>) -> Self {
        Self {
            code: error_code.jsonrpc_code(),
            message: message.into(),
            error_code: Some(error_code),
            retryable: Some(error_code.is_retryable()),
            detail: None,
            window_id: None,
            app_id: None,
            target: None,
        }
    }

    pub fn rpc(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            error_code: None,
            retryable: Some(false),
            detail: None,
            window_id: None,
            app_id: None,
            target: None,
        }
    }

    pub fn with_window_id(mut self, window_id: impl Into<String>) -> Self {
        self.window_id = Some(window_id.into());
        self
    }

    pub fn with_app_id(mut self, app_id: impl Into<String>) -> Self {
        self.app_id = Some(app_id.into());
        self
    }

    pub fn with_target(mut self, target: impl Into<String>) -> Self {
        self.target = Some(target.into());
        self
    }

    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    pub fn with_retryable(mut self, retryable: bool) -> Self {
        self.retryable = Some(retryable);
        self
    }

    pub fn to_jsonrpc_error(&self) -> JsonRpcError {
        let has_data = self.error_code.is_some()
            || self.retryable.is_some()
            || self.detail.is_some()
            || self.window_id.is_some()
            || self.app_id.is_some()
            || self.target.is_some();

        JsonRpcError {
            code: self.code,
            message: self.message.clone(),
            data: if has_data {
                Some(JsonRpcErrorData {
                    error_code: self.error_code,
                    retryable: self.retryable,
                    detail: self.detail.clone(),
                    window_id: self.window_id.clone(),
                    app_id: self.app_id.clone(),
                    target: self.target.clone(),
                })
            } else {
                None
            },
        }
    }
}

impl fmt::Display for HelperError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for HelperError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn action_name_round_trips_all_12_variants() {
        let all = [
            (DesktopCuaActionName::Click, "\"click\""),
            (DesktopCuaActionName::DoubleClick, "\"double_click\""),
            (DesktopCuaActionName::RightClick, "\"right_click\""),
            (DesktopCuaActionName::Move, "\"move\""),
            (DesktopCuaActionName::Drag, "\"drag\""),
            (DesktopCuaActionName::SetValue, "\"set_value\""),
            (DesktopCuaActionName::TypeText, "\"type_text\""),
            (DesktopCuaActionName::PressKey, "\"press_key\""),
            (DesktopCuaActionName::Scroll, "\"scroll\""),
            (DesktopCuaActionName::Focus, "\"focus\""),
            (DesktopCuaActionName::MoveResize, "\"move_resize\""),
            (DesktopCuaActionName::LaunchApp, "\"launch_app\""),
        ];

        for (variant, expected_json) in all {
            let serialized = serde_json::to_string(&variant).unwrap();
            assert_eq!(serialized, expected_json);
            let parsed: DesktopCuaActionName = serde_json::from_str(&serialized).unwrap();
            assert_eq!(parsed, variant);
        }
    }

    #[test]
    fn screenshot_params_support_window_and_fullscreen_defaults() {
        let win_params: DesktopCuaScreenshotParams =
            serde_json::from_str(r#"{"windowId":"win_1"}"#).unwrap();
        assert_eq!(win_params.window_id.as_deref(), Some("win_1"));
        assert!(!win_params.full_screen);
        assert_eq!(win_params.format, DesktopCuaImageFormat::Jpeg);
        assert_eq!(win_params.quality, 82);

        let fs_params: DesktopCuaScreenshotParams =
            serde_json::from_str(r#"{"fullScreen":true,"format":"png"}"#).unwrap();
        assert_eq!(fs_params.window_id, None);
        assert!(fs_params.full_screen);
        assert_eq!(fs_params.format, DesktopCuaImageFormat::Png);
    }

    #[test]
    fn action_params_round_trip_drag_with_to_point() {
        let raw = r#"{
            "windowId": "win_42",
            "action": "drag",
            "point": { "x": 0.1, "y": 0.2, "space": "window_norm" },
            "toPoint": { "x": 0.8, "y": 0.9, "space": "window_norm" }
        }"#;
        let params: DesktopCuaActionParams = serde_json::from_str(raw).unwrap();
        assert_eq!(params.action, DesktopCuaActionName::Drag);
        assert_eq!(params.window_id.as_deref(), Some("win_42"));
        assert!(params.point.is_some());
        let to = params.to_point.expect("toPoint parsed");
        assert!((to.x - 0.8).abs() < 1e-9);
        assert!((to.y - 0.9).abs() < 1e-9);
    }

    #[test]
    fn error_codes_map_deterministically_and_build_jsonrpc_error() {
        assert_eq!(DesktopCuaErrorCode::DesktopCuaDisabled.jsonrpc_code(), -32000);
        assert_eq!(DesktopCuaErrorCode::WindowFullscreen.jsonrpc_code(), -32021);
        assert_eq!(DesktopCuaErrorCode::HumanInputPreempted.jsonrpc_code(), -32020);
        assert!(DesktopCuaErrorCode::StaleElementRef.is_retryable());
        assert!(!DesktopCuaErrorCode::AppDenylisted.is_retryable());

        let err = HelperError::cua(DesktopCuaErrorCode::PasswordFieldBlocked, "blocked")
            .with_window_id("win_1")
            .with_target("@u7")
            .to_jsonrpc_error();
        assert_eq!(err.code, -32015);
        let data = err.data.expect("error data");
        assert_eq!(data.error_code, Some(DesktopCuaErrorCode::PasswordFieldBlocked));
        assert_eq!(data.retryable, Some(false));
        assert_eq!(data.window_id.as_deref(), Some("win_1"));
        assert_eq!(data.target.as_deref(), Some("@u7"));
    }

    #[test]
    fn rect_intersection_and_password_role_detection() {
        let a = DesktopCuaRect::new(0.0, 0.0, 100.0, 100.0);
        let b = DesktopCuaRect::new(50.0, 50.0, 100.0, 100.0);
        assert_eq!(a.intersect(&b), Some(DesktopCuaRect::new(50.0, 50.0, 50.0, 50.0)));
        assert_eq!(a.intersect(&DesktopCuaRect::new(200.0, 0.0, 10.0, 10.0)), None);

        for role in ["secure_text_field", "password_field", "password-text", "password text"] {
            let node = DesktopCuaA11yNode {
                ref_id: "@u1".to_string(),
                role: role.to_string(),
                name: None,
                value: None,
                description: None,
                bounds: None,
                enabled: None,
                focused: None,
                is_password: None,
                interactive: None,
                actions: None,
                children: None,
            };
            assert!(node.is_password_node(), "expected {role} to be detected as password");
        }
    }
}
