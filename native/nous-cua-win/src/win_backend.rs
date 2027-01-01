#![cfg(windows)]

use crate::cache::{CachedNode, MAX_NODES_PER_WINDOW};
use crate::imaging::{
    bgra_buffer_to_rgba_image, compute_print_window_crop_plan, crop_rgba_image,
    physical_to_virtual_desktop_abs, VirtualDesktopMetrics,
};
use crate::win_helpers::{
    normalize_scroll_notches, plan_text_input_fallback, recv_mta_reply_checked,
    TextInputFallbackStep, MTA_SHUTDOWN_JOIN_TIMEOUT, MTA_WORKER_TIMEOUT,
};
use crate::policy::{
    canonical_executable_basename, classify_sensitive_category, is_uipi_blocked_by_integrity,
    normalize_app_id, resolve_launch_app_target, ProcessIntegrityInfo,
    SECURITY_MANDATORY_HIGH_RID,
};
use crate::protocol::{
    DesktopCuaA11yNode, DesktopCuaActionName, DesktopCuaActionParams, DesktopCuaActionResult,
    DesktopCuaActionTier, DesktopCuaAppInfo, DesktopCuaAppsParams, DesktopCuaAppsResult,
    DesktopCuaCapabilities, DesktopCuaCapabilitiesParams, DesktopCuaErrorCode,
    DesktopCuaFocusPolicy, DesktopCuaInputMonitorAction, DesktopCuaInputMonitorParams,
    DesktopCuaInputMonitorResult, DesktopCuaPermissionState, DesktopCuaPermissions,
    DesktopCuaProvider, DesktopCuaRect, DesktopCuaScreenshotParams, DesktopCuaScrollDirection,
    DesktopCuaSessionState, DesktopCuaSnapshotParams, DesktopCuaVerifiedAppIdentity,
    DesktopCuaWindowInfo, DesktopCuaWindowsParams, DesktopCuaWindowsResult, HelperError,
    HELPER_VERSION, JSONRPC_INVALID_PARAMS, PASSWORD_REDACTED,
};
use crate::router::{
    is_sensitive_redaction_window, DesktopCuaDriver, HumanInputPreemptionGuard, LiveElementProbe,
    RawScreenshotCapture, ResolvedPoint, ScreenshotCapture, SnapshotCapture,
};
use std::collections::HashMap;
use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use std::path::Path;
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows::core::{factory, Interface, BOOL, BSTR, HSTRING, PCWSTR, PWSTR};
use windows::Foundation::Metadata::ApiInformation;
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, FILETIME, HANDLE,
    HWND, LPARAM, POINT, RECT,
};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC,
    HGDIOBJ, SRCCOPY,
};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenElevation,
    TokenIntegrityLevel, TOKEN_ELEVATION, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::Storage::FileSystem::SearchPathW;
use windows::Win32::Storage::Packaging::Appx::GetPackageFamilyName;
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
    SAFEARRAY,
};
use windows::Win32::System::Ole::{
    SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound,
    SafeArrayUnaccessData,
};
use windows::Win32::System::ProcessStatus::EnumProcesses;
use windows::Win32::System::Registry::{
    RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
};
use windows::Win32::System::RemoteDesktop::{
    ProcessIdToSessionId, WTSActive, WTSConnectQuery, WTSDisconnected, WTSDown, WTSFreeMemory,
    WTSInit, WTSQuerySessionInformationW, WTSReset, WTSSessionInfoEx, WTSINFOEXW,
    WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
    DESKTOP_READOBJECTS, HDESK, UOI_NAME,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, CreateProcessW, GetCurrentProcess, GetCurrentProcessId, GetCurrentThreadId,
    GetProcessTimes, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    CREATE_NEW_PROCESS_GROUP, PROCESS_CREATION_FLAGS, PROCESS_INFORMATION, PROCESS_NAME_FORMAT,
    PROCESS_QUERY_LIMITED_INFORMATION, STARTUPINFOW,
};
use windows::Win32::System::Variant::{VARIANT, VT_BSTR};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, CUIAutomation8, ExpandCollapseState_Collapsed, ExpandCollapseState_LeafNode,
    IUIAutomation, IUIAutomation6, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern,
    IUIAutomationScrollItemPattern, IUIAutomationScrollPattern, IUIAutomationSelectionItemPattern,
    IUIAutomationTogglePattern, IUIAutomationValuePattern, ScrollAmount_LargeDecrement,
    ScrollAmount_LargeIncrement, ScrollAmount_NoAmount, ScrollAmount_SmallDecrement,
    ScrollAmount_SmallIncrement, TreeScope, TreeScope_Children, TreeScope_Element,
    TreeScope_Subtree, UIA_BoundingRectanglePropertyId, UIA_ButtonControlTypeId,
    UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId,
    UIA_CustomControlTypeId, UIA_DataGridControlTypeId, UIA_DataItemControlTypeId,
    UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_ExpandCollapsePatternId,
    UIA_GroupControlTypeId, UIA_HasKeyboardFocusPropertyId, UIA_HeaderControlTypeId,
    UIA_HeaderItemControlTypeId, UIA_HyperlinkControlTypeId, UIA_ImageControlTypeId,
    UIA_InvokePatternId, UIA_IsEnabledPropertyId, UIA_IsOffscreenPropertyId,
    UIA_IsPasswordPropertyId, UIA_ListControlTypeId, UIA_ListItemControlTypeId,
    UIA_MenuBarControlTypeId, UIA_MenuControlTypeId, UIA_MenuItemControlTypeId, UIA_NamePropertyId,
    UIA_PaneControlTypeId, UIA_ProgressBarControlTypeId, UIA_RadioButtonControlTypeId,
    UIA_RuntimeIdPropertyId, UIA_ScrollBarControlTypeId, UIA_ScrollItemPatternId,
    UIA_ScrollPatternId, UIA_SelectionItemPatternId, UIA_SliderControlTypeId,
    UIA_SpinnerControlTypeId, UIA_SplitButtonControlTypeId, UIA_StatusBarControlTypeId,
    UIA_TabControlTypeId, UIA_TabItemControlTypeId, UIA_TableControlTypeId,
    UIA_TextControlTypeId, UIA_TogglePatternId, UIA_ToolBarControlTypeId, UIA_TreeControlTypeId,
    UIA_TreeItemControlTypeId, UIA_ValuePatternId, UIA_ValueValuePropertyId,
    UIA_WindowControlTypeId, UIA_CONTROLTYPE_ID,
};
use windows::Win32::UI::HiDpi::{
    GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, GetLastInputInfo, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE,
    KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, LASTINPUTINFO,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END,
    VK_ESCAPE, VK_F1, VK_F10, VK_F11, VK_F12, VK_F2, VK_F3, VK_F4, VK_F5, VK_F6, VK_F7, VK_F8,
    VK_F9, VK_HOME, VK_LEFT, VK_LWIN, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT,
    VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumWindows, GetCursorPos, GetForegroundWindow, GetSystemMetrics, GetWindow,
    GetWindowDisplayAffinity, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, SetForegroundWindow,
    SetWindowPos, ShowWindow, GW_HWNDPREV, SM_CMONITORS, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SWP_NOACTIVATE, SWP_NOZORDER, SW_RESTORE,
    WDA_EXCLUDEFROMCAPTURE, WDA_MONITOR,
};

const NOUS_INJECTED_EXTRA_INFO: usize = 0x4E4F_5553;
const PW_RENDERFULLCONTENT_FLAG: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(0x0000_0002);
const WINDOWS_EPOCH_DIFF_100NS: u64 = 116_444_736_000_000_000;
const UIA_TRANSACTION_TIMEOUT_MS: u32 = 3_000;
const WGC_FRAME_TIMEOUT: Duration = Duration::from_millis(1_500);
const WHEEL_DELTA_UNIT: i32 = 120;

/// Sets PerMonitorV2 DPI awareness on startup (best-effort fallback when already set via manifest).
pub fn init_dpi_awareness() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

/// Stateless capability probe for `--probe` (starts zero background COM/D3D threads).
pub fn probe_capabilities() -> DesktopCuaCapabilities {
    let (session_state, unavailable_reason) = probe_session_state();
    let available = session_state == DesktopCuaSessionState::Active && unavailable_reason.is_none();

    DesktopCuaCapabilities {
        available,
        provider: DesktopCuaProvider::WindowsUia,
        background_input: available,
        helper_version: Some(HELPER_VERSION.to_string()),
        responsible_process: Some("nous-cua-win.exe".to_string()),
        session_state: Some(session_state),
        permissions: Some(DesktopCuaPermissions {
            accessibility: Some(if available {
                DesktopCuaPermissionState::Granted
            } else {
                DesktopCuaPermissionState::Unknown
            }),
            screen_recording: Some(if available {
                DesktopCuaPermissionState::Granted
            } else {
                DesktopCuaPermissionState::Unknown
            }),
        }),
        unavailable_reason,
    }
}

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

struct OwnedDesktop(HDESK);

impl Drop for OwnedDesktop {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseDesktop(self.0);
            }
        }
    }
}

struct OwnedWtsMem(*mut c_void);

impl Drop for OwnedWtsMem {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                WTSFreeMemory(self.0);
            }
        }
    }
}

struct OwnedDc {
    hwnd: HWND,
    hdc: HDC,
    is_memory: bool,
}

impl Drop for OwnedDc {
    fn drop(&mut self) {
        if !self.hdc.is_invalid() {
            unsafe {
                if self.is_memory {
                    let _ = DeleteDC(self.hdc);
                } else {
                    let _ = ReleaseDC(Some(self.hwnd), self.hdc);
                }
            }
        }
    }
}

struct OwnedBitmap(HBITMAP);

impl Drop for OwnedBitmap {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DeleteObject(HGDIOBJ(self.0 .0));
            }
        }
    }
}

fn current_session_id() -> Option<u32> {
    let pid = unsafe { GetCurrentProcessId() };
    let mut session_id = 0u32;
    unsafe { ProcessIdToSessionId(pid, &mut session_id) }
        .ok()
        .map(|()| session_id)
}

/// Probes Session 0, WTS session disconnect/lock state, and active input desktop (Winlogon/UAC).
pub fn probe_session_state() -> (DesktopCuaSessionState, Option<DesktopCuaErrorCode>) {
    // 1. Session 0 guard (AGENTS.md §4.8 — NEVER Session 0 Windows Service).
    if current_session_id() == Some(0) {
        return (
            DesktopCuaSessionState::Session0,
            Some(DesktopCuaErrorCode::WindowsSession0Unsupported),
        );
    }

    // 2. WTSQuerySessionInformationW(WTSSessionInfoEx) — detects disconnected RDP and lock state.
    let mut wts_locked = false;
    unsafe {
        let mut buf: PWSTR = PWSTR::null();
        let mut bytes_returned = 0u32;
        if WTSQuerySessionInformationW(
            Some(WTS_CURRENT_SERVER_HANDLE),
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buf,
            &mut bytes_returned,
        )
        .is_ok()
            && !buf.is_null()
        {
            let _guard = OwnedWtsMem(buf.0.cast());
            if (bytes_returned as usize) >= size_of::<WTSINFOEXW>() {
                let info = &*(buf.0 as *const WTSINFOEXW);
                if info.Level == 1 {
                    let lvl1 = info.Data.WTSInfoExLevel1;
                    if lvl1.SessionState == WTSDisconnected
                        || lvl1.SessionState == WTSDown
                        || lvl1.SessionState == WTSInit
                        || lvl1.SessionState == WTSReset
                    {
                        return (
                            DesktopCuaSessionState::Disconnected,
                            Some(DesktopCuaErrorCode::DesktopSessionDisconnected),
                        );
                    }
                    if lvl1.SessionFlags as u32 == WTS_SESSIONSTATE_LOCK {
                        wts_locked = true;
                    }
                    if lvl1.SessionState != WTSActive && lvl1.SessionState != WTSConnectQuery {
                        // Other transitional states (Idle/Shadow/Listen) handled defensively.
                    }
                }
            }
        }
    }

    // 3. OpenInputDesktop + GetUserObjectInformationW(UOI_NAME) — detects Winlogon & UAC secure desktop.
    match unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) } {
        Ok(hdesk) => {
            let _desktop_guard = OwnedDesktop(hdesk);
            if let Some(name) = query_desktop_name(hdesk) {
                let lower = name.to_ascii_lowercase();
                if lower == "winlogon" {
                    return (
                        DesktopCuaSessionState::Locked,
                        Some(DesktopCuaErrorCode::DesktopSessionLocked),
                    );
                }
                if lower != "default" {
                    return (
                        DesktopCuaSessionState::Locked,
                        Some(DesktopCuaErrorCode::SecureDesktopActive),
                    );
                }
            }
        }
        Err(_) => {
            // Access denied on OpenInputDesktop indicates either lock screen (Winlogon) or UAC secure desktop.
            if wts_locked {
                return (
                    DesktopCuaSessionState::Locked,
                    Some(DesktopCuaErrorCode::DesktopSessionLocked),
                );
            }
            return (
                DesktopCuaSessionState::Locked,
                Some(DesktopCuaErrorCode::SecureDesktopActive),
            );
        }
    }

    if wts_locked {
        return (
            DesktopCuaSessionState::Locked,
            Some(DesktopCuaErrorCode::DesktopSessionLocked),
        );
    }

    let monitor_count = unsafe { GetSystemMetrics(SM_CMONITORS) };
    if monitor_count <= 0 {
        return (
            DesktopCuaSessionState::Active,
            Some(DesktopCuaErrorCode::NoActiveDisplay),
        );
    }

    (DesktopCuaSessionState::Active, None)
}

fn query_desktop_name(hdesk: HDESK) -> Option<String> {
    let mut needed = 0u32;
    let _ = unsafe {
        GetUserObjectInformationW(HANDLE(hdesk.0), UOI_NAME, None, 0, Some(&mut needed))
    };
    if needed == 0 {
        return None;
    }
    let u16_len = (needed as usize).div_ceil(2);
    let mut buf = vec![0u16; u16_len];
    let ok = unsafe {
        GetUserObjectInformationW(
            HANDLE(hdesk.0),
            UOI_NAME,
            Some(buf.as_mut_ptr().cast()),
            needed,
            Some(&mut needed),
        )
    };
    if ok.is_err() {
        return None;
    }
    let nul_pos = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..nul_pos]))
}

fn filetime_to_unix_ms(ft: FILETIME) -> Option<u64> {
    let ticks = (u64::from(ft.dwHighDateTime) << 32) | u64::from(ft.dwLowDateTime);
    ticks
        .checked_sub(WINDOWS_EPOCH_DIFF_100NS)
        .map(|delta| delta / 10_000)
}

/// Queries Mandatory Integrity Level RID and `TokenElevation` from an open process token.
fn query_token_integrity_and_elevation(token: HANDLE) -> (Option<u32>, bool) {
    let mut elevated = false;
    let mut elev = TOKEN_ELEVATION::default();
    let mut ret_len = 0u32;
    if unsafe {
        GetTokenInformation(
            token,
            TokenElevation,
            Some((&mut elev as *mut TOKEN_ELEVATION).cast()),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
    }
    .is_ok()
    {
        elevated = elev.TokenIsElevated != 0;
    }

    let mut needed = 0u32;
    let _ = unsafe { GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut needed) };
    let mut integrity_rid: Option<u32> = None;
    if needed as usize >= size_of::<TOKEN_MANDATORY_LABEL>() {
        let mut buf = vec![0u8; needed as usize];
        if unsafe {
            GetTokenInformation(
                token,
                TokenIntegrityLevel,
                Some(buf.as_mut_ptr().cast()),
                buf.len() as u32,
                &mut needed,
            )
        }
        .is_ok()
        {
            let label = unsafe { &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL) };
            let sid = label.Label.Sid;
            if !sid.is_invalid() {
                let count_ptr = unsafe { GetSidSubAuthorityCount(sid) };
                if !count_ptr.is_null() {
                    let count = unsafe { *count_ptr };
                    if count > 0 {
                        let rid_ptr = unsafe { GetSidSubAuthority(sid, u32::from(count - 1)) };
                        if !rid_ptr.is_null() {
                            let rid = unsafe { *rid_ptr };
                            integrity_rid = Some(rid);
                            if rid >= SECURITY_MANDATORY_HIGH_RID {
                                elevated = true;
                            }
                        }
                    }
                }
            }
        }
    }

    (integrity_rid, elevated)
}

/// Queries this helper process's own Mandatory Integrity Level RID and elevation once at startup.
fn self_process_integrity() -> ProcessIntegrityInfo {
    static SELF_INTEGRITY: OnceLock<ProcessIntegrityInfo> = OnceLock::new();
    *SELF_INTEGRITY.get_or_init(|| {
        let mut raw_token = HANDLE::default();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token) }.is_ok() {
            let token = OwnedHandle(raw_token);
            let (integrity_rid, elevated) = query_token_integrity_and_elevation(token.0);
            ProcessIntegrityInfo {
                integrity_rid,
                elevated,
                access_denied: false,
            }
        } else {
            ProcessIntegrityInfo::default()
        }
    })
}

/// Queries a target process's Mandatory Integrity Level RID and elevation status.
/// When `OpenProcess` or `OpenProcessToken` returns `ERROR_ACCESS_DENIED`, marks
/// `access_denied = true` and `elevated = true` so UIPI checks fail closed.
fn query_pid_integrity_info(pid: u32) -> ProcessIntegrityInfo {
    match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        Ok(raw_handle) => {
            let handle = OwnedHandle(raw_handle);
            let mut raw_token = HANDLE::default();
            match unsafe { OpenProcessToken(handle.0, TOKEN_QUERY, &mut raw_token) } {
                Ok(()) => {
                    let token = OwnedHandle(raw_token);
                    let (integrity_rid, elevated) = query_token_integrity_and_elevation(token.0);
                    ProcessIntegrityInfo {
                        integrity_rid,
                        elevated,
                        access_denied: false,
                    }
                }
                Err(err) => {
                    let denied = err.code() == ERROR_ACCESS_DENIED.to_hresult();
                    ProcessIntegrityInfo {
                        integrity_rid: None,
                        elevated: denied,
                        access_denied: denied,
                    }
                }
            }
        }
        Err(err) => {
            let denied = err.code() == ERROR_ACCESS_DENIED.to_hresult();
            ProcessIntegrityInfo {
                integrity_rid: None,
                elevated: denied,
                access_denied: denied,
            }
        }
    }
}

/// Inspects verified OS process identity: canonical executable path, MSIX package family name,
/// process start timestamp (`processStartTimeMs`), and `TokenElevation` / `TokenIntegrityLevel` (`elevated`).
fn inspect_process_identity(pid: u32) -> DesktopCuaVerifiedAppIdentity {
    let mut executable_path: Option<String> = None;
    let mut package_family_name: Option<String> = None;
    let mut process_start_time_ms: Option<u64> = None;
    let mut elevated = false;

    match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        Ok(raw_handle) => {
            let handle = OwnedHandle(raw_handle);

            // 1. Canonical full executable path.
            let mut buf = vec![0u16; 1024];
            let mut len = buf.len() as u32;
            if unsafe {
                QueryFullProcessImageNameW(
                    handle.0,
                    PROCESS_NAME_FORMAT(0),
                    PWSTR(buf.as_mut_ptr()),
                    &mut len,
                )
            }
            .is_ok()
                && len > 0
            {
                executable_path = Some(String::from_utf16_lossy(&buf[..len as usize]));
            }

            // 2. Process start time (prevents PID-reuse spoofing).
            let mut creation = FILETIME::default();
            let mut exit = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            if unsafe {
                GetProcessTimes(
                    handle.0,
                    &mut creation,
                    &mut exit,
                    &mut kernel,
                    &mut user,
                )
            }
            .is_ok()
            {
                process_start_time_ms = filetime_to_unix_ms(creation);
            }

            // 3. UWP/MSIX Package Family Name (when packaged).
            let mut pfn_len = 0u32;
            let status = unsafe { GetPackageFamilyName(handle.0, &mut pfn_len, None) };
            if status == ERROR_INSUFFICIENT_BUFFER && pfn_len > 1 {
                let mut pfn_buf = vec![0u16; pfn_len as usize];
                let status2 = unsafe {
                    GetPackageFamilyName(
                        handle.0,
                        &mut pfn_len,
                        Some(PWSTR(pfn_buf.as_mut_ptr())),
                    )
                };
                if status2.0 == 0 {
                    let nul = pfn_buf.iter().position(|&c| c == 0).unwrap_or(pfn_buf.len());
                    if nul > 0 {
                        package_family_name = Some(String::from_utf16_lossy(&pfn_buf[..nul]));
                    }
                }
            }

            // 4. TokenElevation + TokenIntegrityLevel — detect High/System IL processes.
            let mut raw_token = HANDLE::default();
            match unsafe { OpenProcessToken(handle.0, TOKEN_QUERY, &mut raw_token) } {
                Ok(()) => {
                    let token = OwnedHandle(raw_token);
                    let (_il, is_elev) = query_token_integrity_and_elevation(token.0);
                    elevated = is_elev;
                }
                Err(err) => {
                    if err.code() == ERROR_ACCESS_DENIED.to_hresult() {
                        // Helper cannot open higher-IL process token -> fail-closed elevated.
                        elevated = true;
                    }
                }
            }
        }
        Err(err) => {
            if err.code() == ERROR_ACCESS_DENIED.to_hresult() {
                elevated = true;
            }
        }
    }

    let app_id = if let Some(ref pfn) = package_family_name {
        normalize_app_id(pfn)
    } else if let Some(ref exe) = executable_path {
        canonical_executable_basename(exe).unwrap_or_else(|| normalize_app_id(exe))
    } else {
        format!("pid:{pid}")
    };

    let mut identity = DesktopCuaVerifiedAppIdentity {
        app_id,
        pid,
        process_start_time_ms,
        bundle_id: None,
        executable_path,
        package_family_name,
        signing_team_id: None,
        code_sign_valid: None,
        elevated: Some(elevated),
        sensitive_category: None,
    };
    identity.sensitive_category = Some(classify_sensitive_category(&identity));
    identity
}

fn format_window_id(pid: u32, hwnd: HWND) -> String {
    format!("win_win32_{pid}_{}", hwnd.0 as usize)
}

fn parse_window_id(window_id: &str) -> Result<(u32, HWND), HelperError> {
    let rest = window_id.strip_prefix("win_win32_").ok_or_else(|| {
        HelperError::cua(
            DesktopCuaErrorCode::WindowNotFound,
            format!("Unrecognized Windows windowId format: {window_id}"),
        )
        .with_window_id(window_id)
    })?;
    let (pid_str, hwnd_str) = rest.split_once('_').ok_or_else(|| {
        HelperError::cua(
            DesktopCuaErrorCode::WindowNotFound,
            format!("Malformed windowId: {window_id}"),
        )
        .with_window_id(window_id)
    })?;
    let pid: u32 = pid_str.parse().map_err(|_| {
        HelperError::cua(
            DesktopCuaErrorCode::WindowNotFound,
            format!("Invalid PID in windowId: {window_id}"),
        )
        .with_window_id(window_id)
    })?;
    let hwnd_raw: usize = hwnd_str.parse().map_err(|_| {
        HelperError::cua(
            DesktopCuaErrorCode::WindowNotFound,
            format!("Invalid HWND in windowId: {window_id}"),
        )
        .with_window_id(window_id)
    })?;
    let hwnd = HWND(hwnd_raw as *mut c_void);

    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(HelperError::cua(
            DesktopCuaErrorCode::WindowNotFound,
            format!("Window {window_id} no longer exists."),
        )
        .with_window_id(window_id));
    }

    let mut live_pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut live_pid)) };
    if live_pid != pid {
        return Err(HelperError::cua(
            DesktopCuaErrorCode::WindowNotFound,
            format!("Window {window_id} HWND was recycled by a different process."),
        )
        .with_window_id(window_id));
    }

    Ok((pid, hwnd))
}

fn get_window_title(hwnd: HWND) -> String {
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if len <= 0 {
        return String::new();
    }
    let mut buf = vec![0u16; (len + 1) as usize];
    let written = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if written <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..written as usize])
}

fn is_window_cloaked(hwnd: HWND) -> bool {
    let mut cloaked = 0u32;
    unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
    }
    .is_ok()
        && cloaked != 0
}

fn get_window_physical_rect(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    let ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        )
    }
    .is_ok()
        || unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok();

    if ok {
        Some(rect)
    } else {
        None
    }
}

fn get_window_dpi_scale(hwnd: HWND) -> f64 {
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    if dpi > 0 {
        f64::from(dpi) / 96.0
    } else {
        1.0
    }
}

fn physical_rect_to_logical(rect: RECT, dpi_scale: f64) -> DesktopCuaRect {
    let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };
    DesktopCuaRect::new(
        f64::from(rect.left) / scale,
        f64::from(rect.top) / scale,
        f64::from((rect.right - rect.left).max(0)) / scale,
        f64::from((rect.bottom - rect.top).max(0)) / scale,
    )
}

fn build_window_info(hwnd: HWND, pid: u32, fg_hwnd: HWND) -> Option<DesktopCuaWindowInfo> {
    let phys = get_window_physical_rect(hwnd)?;
    let dpi_scale = get_window_dpi_scale(hwnd);
    let minimized = unsafe { IsIconic(hwnd) }.as_bool();
    if !minimized && (phys.right <= phys.left || phys.bottom <= phys.top) {
        return None;
    }
    let app = inspect_process_identity(pid);
    let elevated = app.elevated.unwrap_or(false);
    let bounds = physical_rect_to_logical(phys, dpi_scale);

    Some(DesktopCuaWindowInfo {
        window_id: format_window_id(pid, hwnd),
        pid,
        process_start_time_ms: app.process_start_time_ms,
        title: get_window_title(hwnd),
        app,
        bounds,
        dpi_scale,
        minimized,
        focused: fg_hwnd == hwnd,
        elevated,
    })
}

fn enumerate_visible_windows() -> Vec<DesktopCuaWindowInfo> {
    struct EnumCtx {
        hwnds: Vec<(HWND, u32)>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        if !IsWindowVisible(hwnd).as_bool() || is_window_cloaked(hwnd) {
            return BOOL(1);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return BOOL(1);
        }
        let ctx = &mut *(lparam.0 as *mut EnumCtx);
        ctx.hwnds.push((hwnd, pid));
        BOOL(1)
    }

    let mut ctx = EnumCtx { hwnds: Vec::new() };
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM((&mut ctx as *mut EnumCtx) as isize));
    }

    let fg = unsafe { GetForegroundWindow() };
    let mut windows = Vec::with_capacity(ctx.hwnds.len());
    for (hwnd, pid) in ctx.hwnds {
        if let Some(info) = build_window_info(hwnd, pid, fg) {
            if info.title.is_empty() && info.bounds.width < 10.0 && info.bounds.height < 10.0 {
                continue;
            }
            windows.push(info);
        }
    }
    windows
}

/// Finds overlapping denylisted / password-manager windows stacked above `target_hwnd` in Z-order
/// and returns their clipped window-local logical rects for opaque `[REDACTED]` bitmap masking.
fn collect_overlapping_denylisted_rects(
    target_hwnd: HWND,
    target_phys: RECT,
    dpi_scale: f64,
) -> Vec<DesktopCuaRect> {
    let target_rect = DesktopCuaRect::new(
        f64::from(target_phys.left),
        f64::from(target_phys.top),
        f64::from((target_phys.right - target_phys.left).max(0)),
        f64::from((target_phys.bottom - target_phys.top).max(0)),
    );

    let mut rects = Vec::new();
    let fg = unsafe { GetForegroundWindow() };
    let mut cursor = unsafe { GetWindow(target_hwnd, GW_HWNDPREV) }.ok();

    while let Some(above) = cursor {
        if above.0.is_null() {
            break;
        }
        if unsafe { IsWindowVisible(above) }.as_bool()
            && !unsafe { IsIconic(above) }.as_bool()
            && !is_window_cloaked(above)
        {
            let mut pid = 0u32;
            unsafe { GetWindowThreadProcessId(above, Some(&mut pid)) };
            if pid != 0 {
                if let Some(win_info) = build_window_info(above, pid, fg) {
                    if is_sensitive_redaction_window(&win_info) {
                        if let Some(above_phys) = get_window_physical_rect(above) {
                            let above_rect = DesktopCuaRect::new(
                                f64::from(above_phys.left),
                                f64::from(above_phys.top),
                                f64::from((above_phys.right - above_phys.left).max(0)),
                                f64::from((above_phys.bottom - above_phys.top).max(0)),
                            );
                            if let Some(overlap) = target_rect.intersect(&above_rect) {
                                let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };
                                rects.push(DesktopCuaRect::new(
                                    (overlap.x - target_rect.x) / scale,
                                    (overlap.y - target_rect.y) / scale,
                                    overlap.width / scale,
                                    overlap.height / scale,
                                ));
                            }
                        }
                    }
                }
            }
        }
        cursor = unsafe { GetWindow(above, GW_HWNDPREV) }.ok();
    }

    rects
}

fn query_virtual_desktop_metrics() -> VirtualDesktopMetrics {
    unsafe {
        VirtualDesktopMetrics::new(
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    }
}

fn check_capture_protected(hwnd: HWND, window_id: &str) -> Result<(), HelperError> {
    let mut affinity = 0u32;
    if unsafe { GetWindowDisplayAffinity(hwnd, &mut affinity) }.is_ok()
        && (affinity & (WDA_MONITOR.0 | WDA_EXCLUDEFROMCAPTURE.0)) != 0
    {
        return Err(HelperError::cua(
            DesktopCuaErrorCode::CaptureProtected,
            "Target window has display affinity capture protection enabled.",
        )
        .with_window_id(window_id));
    }
    Ok(())
}

// ============================================================================
// Dedicated COM MTA Worker Thread (UIA CacheRequest + Reused D3D11/WGC Capture)
// ============================================================================

enum WorkerCommand {
    Snapshot {
        window_id: String,
        hwnd: isize,
        dpi_scale: f64,
        max_depth: u32,
        interactive_only: bool,
        reply: mpsc::Sender<Result<SnapshotCapture, HelperError>>,
    },
    ProbeElement {
        window_id: String,
        ref_id: String,
        runtime_id: Option<Vec<i32>>,
        hwnd: isize,
        dpi_scale: f64,
        reply: mpsc::Sender<Result<Option<LiveElementProbe>, HelperError>>,
    },
    Screenshot {
        window_id: Option<String>,
        hwnd: Option<isize>,
        dpi_scale: f64,
        cached_password_rects: Vec<DesktopCuaRect>,
        cached_annotations: Vec<(String, DesktopCuaRect)>,
        reply: mpsc::Sender<Result<ScreenshotCapture, HelperError>>,
    },
    ExecuteAction {
        window_id: Option<String>,
        hwnd: Option<isize>,
        dpi_scale: f64,
        params: DesktopCuaActionParams,
        target: Option<CachedNode>,
        resolved_point: Option<ResolvedPoint>,
        resolved_to_point: Option<ResolvedPoint>,
        reply: mpsc::Sender<Result<DesktopCuaActionResult, HelperError>>,
    },
    Shutdown,
}

struct ComMtaGuard;
impl Drop for ComMtaGuard {
    fn drop(&mut self) {
        unsafe {
            RoUninitialize();
            CoUninitialize();
        }
    }
}

struct MtaState {
    uia: IUIAutomation,
    cache_request: IUIAutomationCacheRequest,
    d3d: Option<D3d11Context>,
    /// Live COM element references cached per `(window_id -> runtime_id -> element)` strictly
    /// inside the COM MTA thread for fast Tier 1 UIA actions and live staleness probing.
    live_elements: HashMap<String, HashMap<Vec<i32>, IUIAutomationElement>>,
    supports_borderless_wgc: bool,
}

struct D3d11Context {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt_device: IDirect3DDevice,
}

impl MtaState {
    fn initialize() -> Result<Self, HelperError> {
        let uia: IUIAutomation = unsafe {
            CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))
        }
        .map_err(|e| {
            HelperError::cua(
                DesktopCuaErrorCode::HelperUnavailable,
                format!("Failed to create IUIAutomation instance: {e}"),
            )
        })?;

        // Enforce 3-second UIA transaction timeout when IUIAutomation6 is available.
        if let Ok(uia6) = uia.cast::<IUIAutomation6>() {
            unsafe {
                let _ = uia6.SetTransactionTimeout(UIA_TRANSACTION_TIMEOUT_MS);
            }
        }

        let cache_request = unsafe { uia.CreateCacheRequest() }.map_err(|e| {
            HelperError::cua(
                DesktopCuaErrorCode::HelperUnavailable,
                format!("Failed to create IUIAutomationCacheRequest: {e}"),
            )
        })?;

        unsafe {
            let _ = cache_request
                .SetTreeScope(TreeScope(TreeScope_Element.0 | TreeScope_Children.0));
            if let Ok(control_view) = uia.ControlViewCondition() {
                let _ = cache_request.SetTreeFilter(&control_view);
            }
            let _ = cache_request.AddProperty(UIA_NamePropertyId);
            let _ = cache_request.AddProperty(UIA_ControlTypePropertyId);
            let _ = cache_request.AddProperty(UIA_BoundingRectanglePropertyId);
            let _ = cache_request.AddProperty(UIA_IsPasswordPropertyId);
            let _ = cache_request.AddProperty(UIA_IsEnabledPropertyId);
            let _ = cache_request.AddProperty(UIA_IsOffscreenPropertyId);
            let _ = cache_request.AddProperty(UIA_HasKeyboardFocusPropertyId);
            let _ = cache_request.AddProperty(UIA_RuntimeIdPropertyId);
            let _ = cache_request.AddProperty(UIA_ValueValuePropertyId);
            let _ = cache_request.AddPattern(UIA_ValuePatternId);
            let _ = cache_request.AddPattern(UIA_InvokePatternId);
            let _ = cache_request.AddPattern(UIA_TogglePatternId);
            let _ = cache_request.AddPattern(UIA_SelectionItemPatternId);
            let _ = cache_request.AddPattern(UIA_ExpandCollapsePatternId);
            let _ = cache_request.AddPattern(UIA_ScrollPatternId);
            let _ = cache_request.AddPattern(UIA_ScrollItemPatternId);
        }

        let supports_borderless_wgc = ApiInformation::IsPropertyPresent(
            &HSTRING::from("Windows.Graphics.Capture.GraphicsCaptureSession"),
            &HSTRING::from("IsBorderRequired"),
        )
        .unwrap_or(false);

        Ok(Self {
            uia,
            cache_request,
            d3d: None,
            live_elements: HashMap::new(),
            supports_borderless_wgc,
        })
    }

    fn ensure_d3d11(&mut self) -> Result<&D3d11Context, HelperError> {
        if self.d3d.is_none() {
            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            unsafe {
                D3D11CreateDevice(
                    None,
                    D3D_DRIVER_TYPE_HARDWARE,
                    Default::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
            }
            .map_err(|e| HelperError::rpc(-32603, format!("D3D11CreateDevice failed: {e}")))?;

            let device = device.ok_or_else(|| {
                HelperError::rpc(-32603, "D3D11CreateDevice returned null device")
            })?;
            let context = context.ok_or_else(|| {
                HelperError::rpc(-32603, "D3D11CreateDevice returned null context")
            })?;
            let dxgi_device: IDXGIDevice = device
                .cast()
                .map_err(|e| HelperError::rpc(-32603, format!("QI IDXGIDevice failed: {e}")))?;
            let inspectable = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi_device) }
                .map_err(|e| {
                    HelperError::rpc(
                        -32603,
                        format!("CreateDirect3D11DeviceFromDXGIDevice failed: {e}"),
                    )
                })?;
            let winrt_device: IDirect3DDevice = inspectable
                .cast()
                .map_err(|e| HelperError::rpc(-32603, format!("QI IDirect3DDevice failed: {e}")))?;

            self.d3d = Some(D3d11Context {
                device,
                context,
                winrt_device,
            });
        }
        Ok(self.d3d.as_ref().expect("d3d initialized"))
    }

    fn capture_snapshot(
        &mut self,
        window_id: &str,
        hwnd: HWND,
        dpi_scale: f64,
        max_depth: u32,
        interactive_only: bool,
    ) -> Result<SnapshotCapture, HelperError> {
        let win_phys = get_window_physical_rect(hwnd).ok_or_else(|| {
            HelperError::cua(
                DesktopCuaErrorCode::WindowNotFound,
                "Unable to query window bounds.",
            )
            .with_window_id(window_id)
        })?;

        let root_el = unsafe { self.uia.ElementFromHandleBuildCache(hwnd, &self.cache_request) }
            .map_err(|e| {
                HelperError::cua(
                    DesktopCuaErrorCode::WindowNotFound,
                    format!("UIA ElementFromHandleBuildCache failed: {e}"),
                )
                .with_window_id(window_id)
            })?;

        let mut live_map = HashMap::new();
        let mut node_budget = MAX_NODES_PER_WINDOW;

        let raw_root = self.walk_cached_element(
            &root_el,
            win_phys,
            dpi_scale,
            0,
            max_depth.clamp(1, 16),
            interactive_only,
            &mut node_budget,
            &mut live_map,
        );

        let mut runtime_ids = HashMap::new();
        let mut ord_counter = 0usize;
        let root_node = materialize_uia_node(raw_root, &mut ord_counter, &mut runtime_ids);

        // Keep live COM handles bounded to 8 windows matching SnapshotCache LRU.
        if self.live_elements.len() >= 8 && !self.live_elements.contains_key(window_id) {
            if let Some(first_key) = self.live_elements.keys().next().cloned() {
                self.live_elements.remove(&first_key);
            }
        }
        self.live_elements.insert(window_id.to_string(), live_map);

        Ok(SnapshotCapture {
            snapshot_id: None,
            tree: vec![root_node],
            native_handles: runtime_ids,
            precomputed_diff: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_cached_element(
        &self,
        el: &IUIAutomationElement,
        win_phys: RECT,
        dpi_scale: f64,
        depth: u32,
        max_depth: u32,
        interactive_only: bool,
        budget: &mut usize,
        live_map: &mut HashMap<Vec<i32>, IUIAutomationElement>,
    ) -> RawUiaNode {
        if *budget > 0 {
            *budget -= 1;
        }

        let control_type = unsafe { el.CachedControlType() }.unwrap_or(UIA_CustomControlTypeId);
        let is_password = unsafe { el.CachedIsPassword() }
            .map(|b| b.as_bool())
            .unwrap_or(false);
        let is_enabled = unsafe { el.CachedIsEnabled() }
            .map(|b| b.as_bool())
            .unwrap_or(true);
        let is_offscreen = unsafe { el.CachedIsOffscreen() }
            .map(|b| b.as_bool())
            .unwrap_or(false);
        let name = unsafe { el.CachedName() }
            .ok()
            .map(|b| b.to_string())
            .filter(|s| !s.is_empty());

        let (role, interactive) = map_uia_control_type(control_type, is_password);
        let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };
        let bounds = unsafe { el.CachedBoundingRectangle() }.ok().and_then(|r| {
            let w = (r.right - r.left).max(0);
            let h = (r.bottom - r.top).max(0);
            if w == 0 && h == 0 {
                None
            } else {
                Some(DesktopCuaRect::new(
                    f64::from(r.left - win_phys.left) / scale,
                    f64::from(r.top - win_phys.top) / scale,
                    f64::from(w) / scale,
                    f64::from(h) / scale,
                ))
            }
        });

        let focused = unsafe { el.GetCachedPropertyValue(UIA_HasKeyboardFocusPropertyId) }
            .ok()
            .and_then(|v| bool::try_from(&v).ok());

        // Security invariant: NEVER read value of a password field from UIA!
        let value = if is_password {
            Some(PASSWORD_REDACTED.to_string())
        } else {
            unsafe { el.GetCachedPropertyValue(UIA_ValueValuePropertyId) }
                .ok()
                .and_then(|v| {
                    if v.vt() == VT_BSTR {
                        Some(unsafe { v.Anonymous.Anonymous.Anonymous.bstrVal.to_string() })
                    } else {
                        None
                    }
                })
        };

        let runtime_id = read_runtime_id(el);
        if let Some(ref rid) = runtime_id {
            live_map.insert(rid.clone(), el.clone());
        }

        let mut children_vec = Vec::new();
        if depth < max_depth && *budget > 0 {
            if let Ok(cached_children) = unsafe { el.GetCachedChildren() } {
                let count = unsafe { cached_children.Length() }.unwrap_or(0);
                for idx in 0..count {
                    if *budget == 0 {
                        break;
                    }
                    let Ok(child) = (unsafe { cached_children.GetElement(idx) }) else {
                        continue;
                    };

                    let child_offscreen = unsafe { child.CachedIsOffscreen() }
                        .map(|b| b.as_bool())
                        .unwrap_or(false);
                    if child_offscreen {
                        continue;
                    }

                    // Refresh subtree cache for the next depth level in a single batched IPC call.
                    let child_with_cache = if depth + 1 < max_depth {
                        unsafe { child.BuildUpdatedCache(&self.cache_request) }.unwrap_or(child)
                    } else {
                        child
                    };

                    let child_raw = self.walk_cached_element(
                        &child_with_cache,
                        win_phys,
                        dpi_scale,
                        depth + 1,
                        max_depth,
                        interactive_only,
                        budget,
                        live_map,
                    );

                    let keep_child = !interactive_only
                        || child_raw.node.interactive == Some(true)
                        || child_raw.node.is_password == Some(true)
                        || !child_raw.children.is_empty();

                    if keep_child {
                        children_vec.push(child_raw);
                    }
                }
            }
        }

        RawUiaNode {
            node: DesktopCuaA11yNode {
                ref_id: String::new(),
                role: role.to_string(),
                name,
                value,
                description: None,
                bounds,
                enabled: Some(is_enabled && !is_offscreen),
                focused,
                is_password: if is_password { Some(true) } else { None },
                interactive: Some(interactive),
                actions: None,
                children: None,
            },
            runtime_id,
            children: children_vec,
        }
    }

    fn probe_element(
        &self,
        window_id: &str,
        ref_id: &str,
        runtime_id: Option<&[i32]>,
        hwnd: HWND,
        dpi_scale: f64,
    ) -> Result<Option<LiveElementProbe>, HelperError> {
        let Some(rid) = runtime_id else {
            return Ok(None);
        };
        let Some(win_map) = self.live_elements.get(window_id) else {
            return Ok(None);
        };
        let Some(el) = win_map.get(rid) else {
            return Ok(None);
        };

        let win_phys = get_window_physical_rect(hwnd).unwrap_or_default();
        let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };

        let Ok(ct) = (unsafe { el.CurrentControlType() }) else {
            return Err(HelperError::cua(
                DesktopCuaErrorCode::StaleElementRef,
                format!("Element reference {ref_id} is no longer valid in UIA tree."),
            )
            .with_window_id(window_id)
            .with_target(ref_id));
        };
        let is_pw = unsafe { el.CurrentIsPassword() }
            .map(|b| b.as_bool())
            .unwrap_or(false);
        let (role, _) = map_uia_control_type(ct, is_pw);
        let bounds = unsafe { el.CurrentBoundingRectangle() }.ok().map(|r| {
            DesktopCuaRect::new(
                f64::from(r.left - win_phys.left) / scale,
                f64::from(r.top - win_phys.top) / scale,
                f64::from((r.right - r.left).max(0)) / scale,
                f64::from((r.bottom - r.top).max(0)) / scale,
            )
        });

        Ok(Some(LiveElementProbe {
            role: role.to_string(),
            bounds,
            is_password: is_pw,
        }))
    }

    /// Fast live UIA query for any `IsPassword == true` controls inside `hwnd` so even cold
    /// screenshots taken without a prior `snapshot` still paint opaque `[REDACTED]` masks.
    fn collect_live_password_rects(
        &self,
        hwnd: HWND,
        win_phys: RECT,
        dpi_scale: f64,
    ) -> Vec<DesktopCuaRect> {
        let mut rects = Vec::new();
        let Ok(root) = (unsafe { self.uia.ElementFromHandle(hwnd) }) else {
            return rects;
        };
        let Ok(cond) = (unsafe {
            self.uia
                .CreatePropertyCondition(UIA_IsPasswordPropertyId, &VARIANT::from(true))
        }) else {
            return rects;
        };
        let Ok(found) = (unsafe { root.FindAll(TreeScope_Subtree, &cond) }) else {
            return rects;
        };
        let count = unsafe { found.Length() }.unwrap_or(0);
        let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };
        for idx in 0..count {
            let Ok(el) = (unsafe { found.GetElement(idx) }) else {
                continue;
            };
            if unsafe { el.CurrentIsOffscreen() }
                .map(|b| b.as_bool())
                .unwrap_or(false)
            {
                continue;
            }
            if let Ok(r) = unsafe { el.CurrentBoundingRectangle() } {
                let w = (r.right - r.left).max(0);
                let h = (r.bottom - r.top).max(0);
                if w > 0 && h > 0 {
                    rects.push(DesktopCuaRect::new(
                        f64::from(r.left - win_phys.left) / scale,
                        f64::from(r.top - win_phys.top) / scale,
                        f64::from(w) / scale,
                        f64::from(h) / scale,
                    ));
                }
            }
        }
        rects
    }

    fn capture_fullscreen_screenshot(&mut self) -> Result<ScreenshotCapture, HelperError> {
        let desktop = query_virtual_desktop_metrics();
        if desktop.width <= 0 || desktop.height <= 0 {
            return Err(HelperError::cua(
                DesktopCuaErrorCode::NoActiveDisplay,
                "Virtual desktop has zero dimensions.",
            ));
        }
        let rgba_img = capture_fullscreen_gdi(desktop)?;
        let logical = DesktopCuaRect::new(
            f64::from(desktop.x),
            f64::from(desktop.y),
            f64::from(desktop.width),
            f64::from(desktop.height),
        );

        let mut redaction_rects = Vec::new();
        for win in enumerate_visible_windows() {
            if !win.minimized && crate::router::is_sensitive_redaction_window(&win) {
                let scale = if win.dpi_scale.is_finite() && win.dpi_scale > 0.0 {
                    win.dpi_scale
                } else {
                    1.0
                };
                let phys_rect = DesktopCuaRect::new(
                    win.bounds.x * scale - f64::from(desktop.x),
                    win.bounds.y * scale - f64::from(desktop.y),
                    win.bounds.width * scale,
                    win.bounds.height * scale,
                );
                if phys_rect.width > 0.0 && phys_rect.height > 0.0 {
                    redaction_rects.push(phys_rect);
                }
            }
        }

        Ok(ScreenshotCapture::Raw(RawScreenshotCapture {
            screenshot_id: None,
            window_id: Some("display_win32_0".to_string()),
            app: Some(DesktopCuaVerifiedAppIdentity {
                app_id: "win32.display".to_string(),
                pid: 0,
                process_start_time_ms: None,
                bundle_id: None,
                executable_path: None,
                package_family_name: None,
                signing_team_id: None,
                code_sign_valid: None,
                elevated: Some(false),
                sensitive_category: Some(crate::protocol::DesktopCuaSensitiveCategory::None),
            }),
            image: rgba_img,
            window_bounds_logical: logical,
            dpi_scale: 1.0,
            redaction_rects,
            annotations: Vec::new(),
            border_shown: Some(false),
            capture_backend: Some("GDI.BitBlt".to_string()),
        }))
    }

    fn capture_screenshot(
        &mut self,
        window_id: &str,
        hwnd: HWND,
        dpi_scale: f64,
        cached_password_rects: Vec<DesktopCuaRect>,
        cached_annotations: Vec<(String, DesktopCuaRect)>,
    ) -> Result<ScreenshotCapture, HelperError> {
        if unsafe { IsIconic(hwnd) }.as_bool() {
            return Err(HelperError::cua(
                DesktopCuaErrorCode::WindowMinimized,
                "Target window is minimized and cannot be captured.",
            )
            .with_window_id(window_id));
        }
        check_capture_protected(hwnd, window_id)?;

        let phys = get_window_physical_rect(hwnd).ok_or_else(|| {
            HelperError::cua(
                DesktopCuaErrorCode::WindowNotFound,
                "Failed to query target window bounds.",
            )
            .with_window_id(window_id)
        })?;
        let phys_w = (phys.right - phys.left).max(0) as u32;
        let phys_h = (phys.bottom - phys.top).max(0) as u32;
        if phys_w == 0 || phys_h == 0 {
            return Err(HelperError::cua(
                DesktopCuaErrorCode::WindowMinimized,
                "Target window has zero capture dimensions.",
            )
            .with_window_id(window_id));
        }

        // Hybrid capture strategy (v073_review_and_tech_plan.md §6.1 #3):
        // - Win11+ (IsBorderRequired supported): prefer WGC borderless, fallback PrintWindow.
        // - Win10: prefer PrintWindow (no yellow border); if all-zero frame, fallback WGC (borderShown=true).
        let (rgba_img, capture_backend, border_shown) = if self.supports_borderless_wgc {
            match self.capture_wgc(hwnd, false) {
                Ok(img) => (img, "Windows.Graphics.Capture", false),
                Err(_) => {
                    let img = capture_print_window(hwnd, phys)?;
                    (img, "PrintWindow", false)
                }
            }
        } else {
            match capture_print_window(hwnd, phys) {
                Ok(img) if !is_image_all_zero(&img) => (img, "PrintWindow", false),
                _ => {
                    let img = self.capture_wgc(hwnd, true)?;
                    (img, "Windows.Graphics.Capture", true)
                }
            }
        };

        // Gather live UIA password rects (covers cold screenshots), cached password rects,
        // AND overlapping denylisted windows stacked above hwnd.
        let mut redaction_rects = self.collect_live_password_rects(hwnd, phys, dpi_scale);
        if redaction_rects.is_empty() {
            redaction_rects = cached_password_rects;
        }
        redaction_rects.extend(collect_overlapping_denylisted_rects(hwnd, phys, dpi_scale));

        let logical = physical_rect_to_logical(phys, dpi_scale);

        Ok(ScreenshotCapture::Raw(RawScreenshotCapture {
            screenshot_id: None,
            window_id: None,
            app: None,
            image: rgba_img,
            window_bounds_logical: logical,
            dpi_scale,
            redaction_rects,
            annotations: cached_annotations,
            border_shown: Some(border_shown),
            capture_backend: Some(capture_backend.to_string()),
        }))
    }

    fn capture_wgc(
        &mut self,
        hwnd: HWND,
        is_win10_fallback: bool,
    ) -> Result<image::RgbaImage, HelperError> {
        let supports_borderless = self.supports_borderless_wgc && !is_win10_fallback;
        let d3d = self.ensure_d3d11()?;

        let interop: IGraphicsCaptureItemInterop =
            factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().map_err(|e| {
                HelperError::rpc(-32603, format!("IGraphicsCaptureItemInterop factory failed: {e}"))
            })?;

        let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd) }.map_err(|e| {
            HelperError::rpc(-32603, format!("WGC CreateForWindow failed: {e}"))
        })?;

        let size = item
            .Size()
            .map_err(|e| HelperError::rpc(-32603, format!("WGC item.Size() failed: {e}")))?;
        if size.Width <= 0 || size.Height <= 0 {
            return Err(HelperError::rpc(-32603, "WGC capture item size is empty"));
        }

        // CRITICAL: CreateFreeThreaded avoids STA message-pump deadlocks on COM MTA thread!
        let frame_pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &d3d.winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            1,
            size,
        )
        .map_err(|e| {
            HelperError::rpc(-32603, format!("Direct3D11CaptureFramePool failed: {e}"))
        })?;

        let session: GraphicsCaptureSession = frame_pool.CreateCaptureSession(&item).map_err(|e| {
            let _ = frame_pool.Close();
            HelperError::rpc(-32603, format!("CreateCaptureSession failed: {e}"))
        })?;

        if supports_borderless {
            let _ = session.SetIsBorderRequired(false);
        }

        let signal = Arc::new((Mutex::new(false), Condvar::new()));
        let signal_cb = Arc::clone(&signal);
        let token = frame_pool
            .FrameArrived(&TypedEventHandler::<
                Direct3D11CaptureFramePool,
                windows::core::IInspectable,
            >::new(move |_, _| {
                let (lock, cv) = &*signal_cb;
                if let Ok(mut arrived) = lock.lock() {
                    *arrived = true;
                    cv.notify_one();
                }
                Ok(())
            }))
            .map_err(|e| {
                let _ = session.Close();
                let _ = frame_pool.Close();
                HelperError::rpc(-32603, format!("FrameArrived subscribe failed: {e}"))
            })?;

        let start_res = session.StartCapture();
        if let Err(e) = start_res {
            let _ = frame_pool.RemoveFrameArrived(token);
            let _ = session.Close();
            let _ = frame_pool.Close();
            return Err(HelperError::rpc(-32603, format!("StartCapture failed: {e}")));
        }

        // Wait up to WGC_FRAME_TIMEOUT for first frame.
        let (lock, cv) = &*signal;
        let arrived = {
            let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
            let (guard, _) = cv
                .wait_timeout_while(guard, WGC_FRAME_TIMEOUT, |done| !*done)
                .unwrap_or_else(|p| p.into_inner());
            *guard
        };

        let frame_res = if arrived {
            frame_pool
                .TryGetNextFrame()
                .map_err(|e| HelperError::rpc(-32603, format!("TryGetNextFrame failed: {e}")))
        } else {
            Err(HelperError::rpc(-32603, "WGC frame capture timed out"))
        };

        let _ = frame_pool.RemoveFrameArrived(token);
        let _ = session.Close();
        let _ = frame_pool.Close();

        let frame = frame_res?;
        let surface = frame
            .Surface()
            .map_err(|e| HelperError::rpc(-32603, format!("frame.Surface() failed: {e}")))?;
        let access: IDirect3DDxgiInterfaceAccess = surface
            .cast()
            .map_err(|e| HelperError::rpc(-32603, format!("QI IDirect3DDxgiInterfaceAccess: {e}")))?;
        let gpu_tex: ID3D11Texture2D = unsafe { access.GetInterface() }
            .map_err(|e| HelperError::rpc(-32603, format!("GetInterface ID3D11Texture2D: {e}")))?;

        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { gpu_tex.GetDesc(&mut desc) };
        let width = desc.Width;
        let height = desc.Height;

        let mut staging_desc = desc;
        staging_desc.Usage = D3D11_USAGE_STAGING;
        staging_desc.BindFlags = 0;
        staging_desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        staging_desc.MiscFlags = 0;

        let mut staging_opt: Option<ID3D11Texture2D> = None;
        unsafe {
            d3d.device
                .CreateTexture2D(&staging_desc, None, Some(&mut staging_opt))
        }
        .map_err(|e| HelperError::rpc(-32603, format!("CreateTexture2D staging failed: {e}")))?;
        let staging = staging_opt
            .ok_or_else(|| HelperError::rpc(-32603, "CreateTexture2D returned null"))?;

        unsafe {
            d3d.context.CopyResource(&staging, &gpu_tex);
        }

        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            d3d.context
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
        }
        .map_err(|e| HelperError::rpc(-32603, format!("ID3D11DeviceContext::Map failed: {e}")))?;

        let row_bytes = (width as usize) * 4;
        let mut bgra = vec![0u8; row_bytes * (height as usize)];
        unsafe {
            let src_base = mapped.pData as *const u8;
            let pitch = mapped.RowPitch as usize;
            for y in 0..(height as usize) {
                let src_row = std::slice::from_raw_parts(src_base.add(y * pitch), row_bytes);
                let dst_row = &mut bgra[y * row_bytes..(y + 1) * row_bytes];
                dst_row.copy_from_slice(src_row);
            }
            d3d.context.Unmap(&staging, 0);
        }

        let _ = frame.Close();
        bgra_buffer_to_rgba_image(width, height, &bgra)
    }

    fn execute_action(
        &mut self,
        window_id: Option<&str>,
        hwnd: Option<HWND>,
        dpi_scale: f64,
        params: &DesktopCuaActionParams,
        target: Option<&CachedNode>,
        resolved_point: Option<ResolvedPoint>,
        resolved_to_point: Option<ResolvedPoint>,
    ) -> Result<DesktopCuaActionResult, HelperError> {
        // 1. launch_app (shell: false via CreateProcessW)
        if params.action == DesktopCuaActionName::LaunchApp {
            let app_id = params.app_id.as_deref().ok_or_else(|| {
                HelperError::rpc(JSONRPC_INVALID_PARAMS, "launch_app requires appId")
            })?;
            return launch_app_no_shell(app_id);
        }

        let hwnd = hwnd.ok_or_else(|| {
            HelperError::rpc(JSONRPC_INVALID_PARAMS, "Action requires valid windowId")
        })?;
        let win_id_str = window_id.unwrap_or_default();
        let focus_policy = params
            .focus_policy
            .unwrap_or(DesktopCuaFocusPolicy::BackgroundOnly);

        // 2. Window API operations (`focus`, `move_resize`).
        if params.action == DesktopCuaActionName::Focus {
            focus_window_verified(hwnd, win_id_str)?;
            return Ok(DesktopCuaActionResult {
                ok: true,
                action: DesktopCuaActionName::Focus,
                window_id: Some(win_id_str.to_string()),
                tier_used: Some(DesktopCuaActionTier::WindowApi),
                focus_changed: Some(true),
                detail: Some("Window focused and verified as foreground".to_string()),
            });
        }

        if params.action == DesktopCuaActionName::MoveResize {
            let bounds = params.bounds.ok_or_else(|| {
                HelperError::rpc(JSONRPC_INVALID_PARAMS, "move_resize requires bounds")
            })?;
            let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };
            let px = (bounds.x * scale).round() as i32;
            let py = (bounds.y * scale).round() as i32;
            let pw = (bounds.width * scale).round().max(1.0) as i32;
            let ph = (bounds.height * scale).round().max(1.0) as i32;
            unsafe {
                SetWindowPos(hwnd, None, px, py, pw, ph, SWP_NOZORDER | SWP_NOACTIVATE)
            }
            .map_err(|e| HelperError::rpc(-32603, format!("SetWindowPos failed: {e}")))?;

            return Ok(DesktopCuaActionResult {
                ok: true,
                action: DesktopCuaActionName::MoveResize,
                window_id: Some(win_id_str.to_string()),
                tier_used: Some(DesktopCuaActionTier::WindowApi),
                focus_changed: Some(false),
                detail: Some("Window moved/resized via SetWindowPos".to_string()),
            });
        }

        // 3. Tier 1: Zero-focus background UIA semantic execution (`Invoke` / `Toggle` / `SetValue`).
        if let Some(cached) = target {
            if let Some(live_el) = cached
                .native_handle
                .as_ref()
                .and_then(|rid| self.live_elements.get(win_id_str).and_then(|m| m.get(rid)))
                .cloned()
            {
                if params.action == DesktopCuaActionName::Click {
                    if let Ok(invoke) =
                        unsafe { live_el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) }
                    {
                        if unsafe { invoke.Invoke() }.is_ok() {
                            return Ok(DesktopCuaActionResult {
                                ok: true,
                                action: DesktopCuaActionName::Click,
                                window_id: Some(win_id_str.to_string()),
                                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                focus_changed: Some(false),
                                detail: Some(format!(
                                    "UIA InvokePattern executed on {}",
                                    cached.ref_id
                                )),
                            });
                        }
                    }
                    if let Ok(toggle) =
                        unsafe { live_el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) }
                    {
                        if unsafe { toggle.Toggle() }.is_ok() {
                            return Ok(DesktopCuaActionResult {
                                ok: true,
                                action: DesktopCuaActionName::Click,
                                window_id: Some(win_id_str.to_string()),
                                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                focus_changed: Some(false),
                                detail: Some(format!(
                                    "UIA TogglePattern executed on {}",
                                    cached.ref_id
                                )),
                            });
                        }
                    }
                    if let Ok(sel) = unsafe {
                        live_el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                            UIA_SelectionItemPatternId,
                        )
                    } {
                        if unsafe { sel.Select() }.is_ok() {
                            return Ok(DesktopCuaActionResult {
                                ok: true,
                                action: DesktopCuaActionName::Click,
                                window_id: Some(win_id_str.to_string()),
                                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                focus_changed: Some(false),
                                detail: Some(format!(
                                    "UIA SelectionItemPattern executed on {}",
                                    cached.ref_id
                                )),
                            });
                        }
                    }
                    if let Ok(ec) = unsafe {
                        live_el.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                            UIA_ExpandCollapsePatternId,
                        )
                    } {
                        if let Ok(state) = unsafe { ec.CurrentExpandCollapseState() } {
                            if state != ExpandCollapseState_LeafNode {
                                let op_ok = if state == ExpandCollapseState_Collapsed {
                                    unsafe { ec.Expand() }.is_ok()
                                } else {
                                    unsafe { ec.Collapse() }.is_ok()
                                };
                                if op_ok {
                                    return Ok(DesktopCuaActionResult {
                                        ok: true,
                                        action: DesktopCuaActionName::Click,
                                        window_id: Some(win_id_str.to_string()),
                                        tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                        focus_changed: Some(false),
                                        detail: Some(format!(
                                            "UIA ExpandCollapsePattern executed on {}",
                                            cached.ref_id
                                        )),
                                    });
                                }
                            }
                        }
                    }
                } else if params.action == DesktopCuaActionName::Scroll {
                    let direction = params
                        .direction
                        .unwrap_or(DesktopCuaScrollDirection::Down);
                    let large = params.amount.unwrap_or(120) >= 300;
                    if let Ok(scroll_pat) = unsafe {
                        live_el.GetCurrentPatternAs::<IUIAutomationScrollPattern>(
                            UIA_ScrollPatternId,
                        )
                    } {
                        let (h_amt, v_amt) = match direction {
                            DesktopCuaScrollDirection::Up => (
                                ScrollAmount_NoAmount,
                                if large { ScrollAmount_LargeDecrement } else { ScrollAmount_SmallDecrement },
                            ),
                            DesktopCuaScrollDirection::Down => (
                                ScrollAmount_NoAmount,
                                if large { ScrollAmount_LargeIncrement } else { ScrollAmount_SmallIncrement },
                            ),
                            DesktopCuaScrollDirection::Left => (
                                if large { ScrollAmount_LargeDecrement } else { ScrollAmount_SmallDecrement },
                                ScrollAmount_NoAmount,
                            ),
                            DesktopCuaScrollDirection::Right => (
                                if large { ScrollAmount_LargeIncrement } else { ScrollAmount_SmallIncrement },
                                ScrollAmount_NoAmount,
                            ),
                        };
                        if unsafe { scroll_pat.Scroll(h_amt, v_amt) }.is_ok() {
                            return Ok(DesktopCuaActionResult {
                                ok: true,
                                action: DesktopCuaActionName::Scroll,
                                window_id: Some(win_id_str.to_string()),
                                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                focus_changed: Some(false),
                                detail: Some(format!(
                                    "UIA ScrollPattern executed on {}",
                                    cached.ref_id
                                )),
                            });
                        }
                    }
                    if let Ok(scroll_item) = unsafe {
                        live_el.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(
                            UIA_ScrollItemPatternId,
                        )
                    } {
                        if unsafe { scroll_item.ScrollIntoView() }.is_ok() {
                            return Ok(DesktopCuaActionResult {
                                ok: true,
                                action: DesktopCuaActionName::Scroll,
                                window_id: Some(win_id_str.to_string()),
                                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                focus_changed: Some(false),
                                detail: Some(format!(
                                    "UIA ScrollItemPattern::ScrollIntoView executed on {}",
                                    cached.ref_id
                                )),
                            });
                        }
                    }
                } else if params.action == DesktopCuaActionName::SetValue {
                    // Defense-in-depth live password check before writing.
                    if unsafe { live_el.CurrentIsPassword() }
                        .map(|b| b.as_bool())
                        .unwrap_or(false)
                    {
                        return Err(HelperError::cua(
                            DesktopCuaErrorCode::PasswordFieldBlocked,
                            "Typing into secure/password fields via desktop CUA is blocked.",
                        )
                        .with_window_id(win_id_str)
                        .with_target(&cached.ref_id));
                    }
                    let text = params.text.as_deref().unwrap_or("");
                    if let Ok(val_pat) =
                        unsafe { live_el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
                    {
                        if unsafe { val_pat.SetValue(&BSTR::from(text)) }.is_ok() {
                            return Ok(DesktopCuaActionResult {
                                ok: true,
                                action: DesktopCuaActionName::SetValue,
                                window_id: Some(win_id_str.to_string()),
                                tier_used: Some(DesktopCuaActionTier::A11ySemantic),
                                focus_changed: Some(false),
                                detail: Some(format!(
                                    "UIA ValuePattern::SetValue executed on {}",
                                    cached.ref_id
                                )),
                            });
                        }
                    }
                }
            }
        }

        // 4. Tier 2: Foreground SendInput (respects focusPolicy strictly).
        let already_foreground = unsafe { GetForegroundWindow() } == hwnd;
        let mut focus_changed = false;
        if !already_foreground {
            if focus_policy == DesktopCuaFocusPolicy::BackgroundOnly {
                return Err(HelperError::cua(
                    DesktopCuaErrorCode::ForegroundFocusRequired,
                    "Action requires foreground focus on Windows; pass focusPolicy='allow_focus' or use an interactive UIA semantic target.",
                )
                .with_window_id(win_id_str));
            }
            focus_window_verified(hwnd, win_id_str)?;
            focus_changed = true;
        }

        let resolve_phys_click = || -> Result<(f64, f64), HelperError> {
            if let Some(pt) = resolved_point {
                return Ok((pt.physical_x, pt.physical_y));
            }
            let win_phys = get_window_physical_rect(hwnd).ok_or_else(|| {
                HelperError::cua(
                    DesktopCuaErrorCode::WindowNotFound,
                    "Cannot query window bounds for SendInput.",
                )
                .with_window_id(win_id_str)
            })?;
            if let Some(cached) = target {
                if let Some(rect) = cached.bounds {
                    let (cx, cy) = rect.center();
                    let scale = if dpi_scale > 0.0 { dpi_scale } else { 1.0 };
                    return Ok((
                        f64::from(win_phys.left) + cx * scale,
                        f64::from(win_phys.top) + cy * scale,
                    ));
                }
            }
            Ok((
                f64::from(win_phys.left + win_phys.right) * 0.5,
                f64::from(win_phys.top + win_phys.bottom) * 0.5,
            ))
        };

        let desktop = query_virtual_desktop_metrics();

        match params.action {
            DesktopCuaActionName::Click
            | DesktopCuaActionName::DoubleClick
            | DesktopCuaActionName::RightClick
            | DesktopCuaActionName::Move => {
                let (px, py) = resolve_phys_click()?;
                let (abs_x, abs_y) = physical_to_virtual_desktop_abs(px, py, desktop)?;
                send_mouse_click(abs_x, abs_y, params.action)?;
            }
            DesktopCuaActionName::Drag => {
                let (px1, py1) = resolve_phys_click()?;
                let to_pt = resolved_to_point.ok_or_else(|| {
                    HelperError::rpc(JSONRPC_INVALID_PARAMS, "drag requires toPoint")
                })?;
                let (abs_x1, abs_y1) = physical_to_virtual_desktop_abs(px1, py1, desktop)?;
                let (abs_x2, abs_y2) =
                    physical_to_virtual_desktop_abs(to_pt.physical_x, to_pt.physical_y, desktop)?;
                send_mouse_drag(abs_x1, abs_y1, abs_x2, abs_y2)?;
            }
            DesktopCuaActionName::Scroll => {
                let (px, py) = resolve_phys_click()?;
                let (abs_x, abs_y) = physical_to_virtual_desktop_abs(px, py, desktop)?;
                let direction = params
                    .direction
                    .unwrap_or(DesktopCuaScrollDirection::Down);
                let notches = normalize_scroll_notches(params.amount.unwrap_or(3));
                send_mouse_scroll(abs_x, abs_y, direction, notches)?;
            }
            DesktopCuaActionName::TypeText | DesktopCuaActionName::SetValue => {
                // Click target first if specified so keyboard focus moves to that control.
                if target.is_some() || resolved_point.is_some() {
                    let (px, py) = resolve_phys_click()?;
                    let (abs_x, abs_y) = physical_to_virtual_desktop_abs(px, py, desktop)?;
                    send_mouse_click(abs_x, abs_y, DesktopCuaActionName::Click)?;
                    // Short settle delay so the clicked control claims keyboard focus before
                    // GetFocusedElement() + send_unicode_text().
                    thread::sleep(Duration::from_millis(25));
                }

                // Defense-in-depth: verify currently focused element is NOT a password control!
                if let Ok(focused_el) = unsafe { self.uia.GetFocusedElement() } {
                    if unsafe { focused_el.CurrentIsPassword() }
                        .map(|b| b.as_bool())
                        .unwrap_or(false)
                    {
                        return Err(HelperError::cua(
                            DesktopCuaErrorCode::PasswordFieldBlocked,
                            "Typing into secure/password fields via desktop CUA is blocked.",
                        )
                        .with_window_id(win_id_str));
                    }
                }

                let text = params.text.as_deref().unwrap_or("");
                for step in plan_text_input_fallback(params.action, text) {
                    match step {
                        TextInputFallbackStep::SelectAll => {
                            send_key_combo(&["ctrl".to_string(), "a".to_string()])?;
                            thread::sleep(Duration::from_millis(20));
                        }
                        TextInputFallbackStep::Backspace => {
                            send_key_combo(&["backspace".to_string()])?;
                        }
                        TextInputFallbackStep::TypeUnicode(chunk) => {
                            send_unicode_text(&chunk)?;
                        }
                    }
                }
            }
            DesktopCuaActionName::PressKey => {
                let keys = params.keys.as_deref().ok_or_else(|| {
                    HelperError::rpc(JSONRPC_INVALID_PARAMS, "press_key requires keys array")
                })?;
                if keys.is_empty() {
                    return Err(HelperError::rpc(
                        JSONRPC_INVALID_PARAMS,
                        "press_key keys array must not be empty",
                    ));
                }
                send_key_combo(keys)?;
            }
            DesktopCuaActionName::Focus
            | DesktopCuaActionName::MoveResize
            | DesktopCuaActionName::LaunchApp => unreachable!(),
        }

        Ok(DesktopCuaActionResult {
            ok: true,
            action: params.action,
            window_id: Some(win_id_str.to_string()),
            tier_used: Some(DesktopCuaActionTier::ForegroundInput),
            focus_changed: Some(focus_changed),
            detail: None,
        })
    }
}

struct RawUiaNode {
    node: DesktopCuaA11yNode,
    runtime_id: Option<Vec<i32>>,
    children: Vec<RawUiaNode>,
}

fn materialize_uia_node(
    mut raw: RawUiaNode,
    ord_counter: &mut usize,
    runtime_ids: &mut HashMap<String, Vec<i32>>,
) -> DesktopCuaA11yNode {
    let ordinal_key = format!("__ord_{}", *ord_counter);
    *ord_counter += 1;
    if let Some(rid) = raw.runtime_id {
        runtime_ids.insert(ordinal_key, rid);
    }
    if !raw.children.is_empty() {
        let mut children = Vec::with_capacity(raw.children.len());
        for child in raw.children {
            children.push(materialize_uia_node(child, ord_counter, runtime_ids));
        }
        raw.node.children = Some(children);
    }
    raw.node
}

fn read_runtime_id(el: &IUIAutomationElement) -> Option<Vec<i32>> {
    let psa: *mut SAFEARRAY = unsafe { el.GetRuntimeId() }.ok()?;
    if psa.is_null() {
        return None;
    }

    struct OwnedSafeArray(*mut SAFEARRAY);
    impl Drop for OwnedSafeArray {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = SafeArrayDestroy(self.0);
                }
            }
        }
    }
    let _guard = OwnedSafeArray(psa);

    let lbound = unsafe { SafeArrayGetLBound(psa, 1) }.ok()?;
    let ubound = unsafe { SafeArrayGetUBound(psa, 1) }.ok()?;
    if ubound < lbound {
        return Some(Vec::new());
    }
    let count = (ubound - lbound + 1) as usize;
    let mut data_ptr: *mut c_void = std::ptr::null_mut();
    unsafe { SafeArrayAccessData(psa, &mut data_ptr) }.ok()?;
    let slice = unsafe { std::slice::from_raw_parts(data_ptr as *const i32, count) };
    let vec = slice.to_vec();
    unsafe {
        let _ = SafeArrayUnaccessData(psa);
    }
    Some(vec)
}

#[allow(non_upper_case_globals)]
fn map_uia_control_type(ct: UIA_CONTROLTYPE_ID, is_password: bool) -> (&'static str, bool) {
    if is_password {
        return ("secure_text_field", true);
    }
    match ct {
        UIA_WindowControlTypeId => ("window", false),
        UIA_ButtonControlTypeId | UIA_SplitButtonControlTypeId => ("button", true),
        UIA_EditControlTypeId => ("text_field", true),
        UIA_CheckBoxControlTypeId => ("checkbox", true),
        UIA_RadioButtonControlTypeId => ("radio_button", true),
        UIA_ComboBoxControlTypeId => ("combo_box", true),
        UIA_HyperlinkControlTypeId => ("link", true),
        UIA_ListControlTypeId => ("list", false),
        UIA_ListItemControlTypeId => ("list_item", true),
        UIA_MenuControlTypeId | UIA_MenuBarControlTypeId => ("menu", false),
        UIA_MenuItemControlTypeId => ("menu_item", true),
        UIA_TabControlTypeId => ("tab", false),
        UIA_TabItemControlTypeId => ("tab_item", true),
        UIA_TreeControlTypeId => ("tree", false),
        UIA_TreeItemControlTypeId => ("tree_item", true),
        UIA_SliderControlTypeId => ("slider", true),
        UIA_SpinnerControlTypeId => ("spinner", true),
        UIA_ScrollBarControlTypeId => ("scroll_bar", true),
        UIA_DocumentControlTypeId => ("document", true),
        UIA_ToolBarControlTypeId => ("toolbar", false),
        UIA_StatusBarControlTypeId => ("status_bar", false),
        UIA_ProgressBarControlTypeId => ("progress_bar", false),
        UIA_GroupControlTypeId | UIA_PaneControlTypeId => ("group", false),
        UIA_TextControlTypeId => ("text", false),
        UIA_ImageControlTypeId => ("image", false),
        UIA_TableControlTypeId | UIA_DataGridControlTypeId => ("table", false),
        UIA_DataItemControlTypeId => ("data_item", true),
        UIA_HeaderControlTypeId => ("header", false),
        UIA_HeaderItemControlTypeId => ("header_item", true),
        _ => ("custom", false),
    }
}

fn capture_fullscreen_gdi(desktop: VirtualDesktopMetrics) -> Result<image::RgbaImage, HelperError> {
    let width = desktop.width.max(0) as u32;
    let height = desktop.height.max(0) as u32;
    if width == 0 || height == 0 {
        return Err(HelperError::cua(
            DesktopCuaErrorCode::NoActiveDisplay,
            "Virtual desktop has zero capture dimensions.",
        ));
    }

    let screen_dc = unsafe { GetDC(None) };
    if screen_dc.is_invalid() {
        return Err(HelperError::rpc(-32603, "GetDC(NULL) failed"));
    }
    let _screen_dc_guard = OwnedDc {
        hwnd: HWND::default(),
        hdc: screen_dc,
        is_memory: false,
    };

    let mem_dc = unsafe { CreateCompatibleDC(Some(screen_dc)) };
    if mem_dc.is_invalid() {
        return Err(HelperError::rpc(-32603, "CreateCompatibleDC failed"));
    }
    let _mem_dc_guard = OwnedDc {
        hwnd: HWND::default(),
        hdc: mem_dc,
        is_memory: true,
    };

    let bmp = unsafe { CreateCompatibleBitmap(screen_dc, width as i32, height as i32) };
    if bmp.is_invalid() {
        return Err(HelperError::rpc(-32603, "CreateCompatibleBitmap failed"));
    }
    let _bmp_guard = OwnedBitmap(bmp);

    let prev_obj = unsafe { SelectObject(mem_dc, HGDIOBJ(bmp.0)) };
    let blt_ok = unsafe {
        BitBlt(
            mem_dc,
            0,
            0,
            width as i32,
            height as i32,
            Some(screen_dc),
            desktop.x,
            desktop.y,
            SRCCOPY,
        )
    };
    if blt_ok.is_err() {
        unsafe {
            let _ = SelectObject(mem_dc, prev_obj);
        }
        return Err(HelperError::rpc(-32603, "GDI BitBlt fullscreen capture failed"));
    }

    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
    let lines = unsafe {
        GetDIBits(
            mem_dc,
            bmp,
            0,
            height,
            Some(bgra.as_mut_ptr().cast()),
            &mut bmi,
            DIB_RGB_COLORS,
        )
    };
    unsafe {
        let _ = SelectObject(mem_dc, prev_obj);
    }

    if lines == 0 {
        return Err(HelperError::rpc(-32603, "GetDIBits returned 0 scanlines"));
    }

    bgra_buffer_to_rgba_image(width, height, &bgra)
}

fn capture_print_window(hwnd: HWND, ext_rect: RECT) -> Result<image::RgbaImage, HelperError> {
    let mut win_rect = RECT::default();
    let plan = if unsafe { GetWindowRect(hwnd, &mut win_rect) }.is_ok() {
        compute_print_window_crop_plan(
            (win_rect.left, win_rect.top, win_rect.right, win_rect.bottom),
            (ext_rect.left, ext_rect.top, ext_rect.right, ext_rect.bottom),
        )
    } else {
        compute_print_window_crop_plan(
            (ext_rect.left, ext_rect.top, ext_rect.right, ext_rect.bottom),
            (ext_rect.left, ext_rect.top, ext_rect.right, ext_rect.bottom),
        )
    }
    .ok_or_else(|| {
        HelperError::cua(
            DesktopCuaErrorCode::WindowMinimized,
            "Target window has zero capture dimensions.",
        )
    })?;

    let width = plan.capture_width;
    let height = plan.capture_height;

    let screen_dc = unsafe { GetDC(None) };
    if screen_dc.is_invalid() {
        return Err(HelperError::rpc(-32603, "GetDC(NULL) failed"));
    }
    let _screen_dc_guard = OwnedDc {
        hwnd: HWND::default(),
        hdc: screen_dc,
        is_memory: false,
    };

    let mem_dc = unsafe { CreateCompatibleDC(Some(screen_dc)) };
    if mem_dc.is_invalid() {
        return Err(HelperError::rpc(-32603, "CreateCompatibleDC failed"));
    }
    let _mem_dc_guard = OwnedDc {
        hwnd: HWND::default(),
        hdc: mem_dc,
        is_memory: true,
    };

    let bmp = unsafe { CreateCompatibleBitmap(screen_dc, width as i32, height as i32) };
    if bmp.is_invalid() {
        return Err(HelperError::rpc(-32603, "CreateCompatibleBitmap failed"));
    }
    let _bmp_guard = OwnedBitmap(bmp);

    let prev_obj = unsafe { SelectObject(mem_dc, HGDIOBJ(bmp.0)) };
    let printed = unsafe { PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT_FLAG) }.as_bool();
    if !printed {
        unsafe {
            let _ = SelectObject(mem_dc, prev_obj);
        }
        return Err(HelperError::rpc(
            -32603,
            "PrintWindow(PW_RENDERFULLCONTENT) failed",
        ));
    }

    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32), // Top-down DIB
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
    let lines = unsafe {
        GetDIBits(
            mem_dc,
            bmp,
            0,
            height,
            Some(bgra.as_mut_ptr().cast()),
            &mut bmi,
            DIB_RGB_COLORS,
        )
    };
    unsafe {
        let _ = SelectObject(mem_dc, prev_obj);
    }

    if lines == 0 {
        return Err(HelperError::rpc(-32603, "GetDIBits returned 0 scanlines"));
    }

    let full_img = bgra_buffer_to_rgba_image(width, height, &bgra)?;
    crop_rgba_image(
        &full_img,
        plan.crop_x,
        plan.crop_y,
        plan.crop_width,
        plan.crop_height,
    )
}

fn is_image_all_zero(img: &image::RgbaImage) -> bool {
    // Check RGB channels only (alpha is normalized to 255).
    img.pixels().all(|p| p.0[0] == 0 && p.0[1] == 0 && p.0[2] == 0)
}

struct ThreadInputAttachment {
    from_tid: u32,
    to_tid: u32,
    attached: bool,
}

impl ThreadInputAttachment {
    fn attach(from_tid: u32, to_tid: u32) -> Self {
        let attached = if from_tid != 0 && to_tid != 0 && from_tid != to_tid {
            unsafe { AttachThreadInput(from_tid, to_tid, true) }.as_bool()
        } else {
            false
        };
        Self {
            from_tid,
            to_tid,
            attached,
        }
    }
}

impl Drop for ThreadInputAttachment {
    fn drop(&mut self) {
        if self.attached {
            unsafe {
                let _ = AttachThreadInput(self.from_tid, self.to_tid, false);
            }
        }
    }
}

fn focus_window_verified(hwnd: HWND, window_id: &str) -> Result<(), HelperError> {
    if unsafe { GetForegroundWindow() } == hwnd {
        return Ok(());
    }

    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
    }

    {
        let cur_tid = unsafe { GetCurrentThreadId() };
        let fg_hwnd = unsafe { GetForegroundWindow() };
        let fg_tid = if !fg_hwnd.0.is_null() {
            unsafe { GetWindowThreadProcessId(fg_hwnd, None) }
        } else {
            0
        };
        let target_tid = unsafe { GetWindowThreadProcessId(hwnd, None) };

        // Attach to foreground/target thread queues strictly inside this lexical scope so
        // RAII Drop always detaches even if an early return occurs.
        let _fg_attach = ThreadInputAttachment::attach(cur_tid, fg_tid);
        let _target_attach = if target_tid != fg_tid {
            Some(ThreadInputAttachment::attach(cur_tid, target_tid))
        } else {
            None
        };

        unsafe {
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }
    }

    let deadline = Instant::now() + Duration::from_millis(200);
    while Instant::now() < deadline {
        if unsafe { GetForegroundWindow() } == hwnd {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(15));
    }

    if unsafe { GetForegroundWindow() } == hwnd {
        Ok(())
    } else {
        Err(HelperError::cua(
            DesktopCuaErrorCode::FocusDenied,
            "Windows denied foreground focus transfer to target window.",
        )
        .with_window_id(window_id))
    }
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), HelperError> {
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(HelperError::rpc(
            -32603,
            "SendInput failed to inject all events (blocked by UIPI or desktop state).",
        ));
    }
    Ok(())
}

fn mouse_input(dx: i32, dy: i32, mouse_data: u32, flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: NOUS_INJECTED_EXTRA_INFO,
            },
        },
    }
}

fn send_mouse_click(
    abs_x: i32,
    abs_y: i32,
    action: DesktopCuaActionName,
) -> Result<(), HelperError> {
    let move_flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let mut events = vec![mouse_input(abs_x, abs_y, 0, move_flags)];

    match action {
        DesktopCuaActionName::Click => {
            events.push(mouse_input(abs_x, abs_y, 0, move_flags | MOUSEEVENTF_LEFTDOWN));
            events.push(mouse_input(abs_x, abs_y, 0, move_flags | MOUSEEVENTF_LEFTUP));
        }
        DesktopCuaActionName::DoubleClick => {
            for _ in 0..2 {
                events.push(mouse_input(abs_x, abs_y, 0, move_flags | MOUSEEVENTF_LEFTDOWN));
                events.push(mouse_input(abs_x, abs_y, 0, move_flags | MOUSEEVENTF_LEFTUP));
            }
        }
        DesktopCuaActionName::RightClick => {
            events.push(mouse_input(abs_x, abs_y, 0, move_flags | MOUSEEVENTF_RIGHTDOWN));
            events.push(mouse_input(abs_x, abs_y, 0, move_flags | MOUSEEVENTF_RIGHTUP));
        }
        DesktopCuaActionName::Move => {}
        _ => {}
    }

    send_inputs(&events)
}

fn send_mouse_drag(
    abs_x1: i32,
    abs_y1: i32,
    abs_x2: i32,
    abs_y2: i32,
) -> Result<(), HelperError> {
    let move_flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    send_inputs(&[
        mouse_input(abs_x1, abs_y1, 0, move_flags),
        mouse_input(abs_x1, abs_y1, 0, move_flags | MOUSEEVENTF_LEFTDOWN),
    ])?;
    let steps = 8i32;
    for step in 1..=steps {
        let nx = abs_x1 + ((abs_x2 - abs_x1) * step) / steps;
        let ny = abs_y1 + ((abs_y2 - abs_y1) * step) / steps;
        send_inputs(&[mouse_input(nx, ny, 0, move_flags)])?;
        thread::sleep(Duration::from_millis(8));
    }
    send_inputs(&[mouse_input(abs_x2, abs_y2, 0, move_flags | MOUSEEVENTF_LEFTUP)])
}

fn send_mouse_scroll(
    abs_x: i32,
    abs_y: i32,
    direction: DesktopCuaScrollDirection,
    amount: i32,
) -> Result<(), HelperError> {
    let move_flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let delta = amount.saturating_mul(WHEEL_DELTA_UNIT);
    let (wheel_flag, wheel_val) = match direction {
        DesktopCuaScrollDirection::Up => (MOUSEEVENTF_WHEEL, delta),
        DesktopCuaScrollDirection::Down => (MOUSEEVENTF_WHEEL, -delta),
        DesktopCuaScrollDirection::Right => (MOUSEEVENTF_HWHEEL, delta),
        DesktopCuaScrollDirection::Left => (MOUSEEVENTF_HWHEEL, -delta),
    };
    let events = [
        mouse_input(abs_x, abs_y, 0, move_flags),
        mouse_input(abs_x, abs_y, wheel_val as u32, wheel_flag),
    ];
    send_inputs(&events)
}

fn send_unicode_text(text: &str) -> Result<(), HelperError> {
    let mut events = Vec::with_capacity(text.len() * 2);
    for code_unit in text.encode_utf16() {
        events.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: code_unit,
                    dwFlags: KEYEVENTF_UNICODE,
                    time: 0,
                    dwExtraInfo: NOUS_INJECTED_EXTRA_INFO,
                },
            },
        });
        events.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: code_unit,
                    dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: NOUS_INJECTED_EXTRA_INFO,
                },
            },
        });
    }
    send_inputs(&events)
}

fn map_key_name_to_vk(key: &str) -> Result<VIRTUAL_KEY, HelperError> {
    let trimmed = key.trim();
    let lower = trimmed.to_ascii_lowercase();
    let vk = match lower.as_str() {
        "ctrl" | "control" => VK_CONTROL,
        "alt" | "option" => VK_MENU,
        "shift" => VK_SHIFT,
        "meta" | "win" | "super" | "cmd" | "command" => VK_LWIN,
        "enter" | "return" => VK_RETURN,
        "tab" => VK_TAB,
        "escape" | "esc" => VK_ESCAPE,
        "backspace" => VK_BACK,
        "delete" | "del" => VK_DELETE,
        "space" | " " => VK_SPACE,
        "up" | "arrowup" => VK_UP,
        "down" | "arrowdown" => VK_DOWN,
        "left" | "arrowleft" => VK_LEFT,
        "right" | "arrowright" => VK_RIGHT,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" | "pgup" => VK_PRIOR,
        "pagedown" | "pgdn" => VK_NEXT,
        "f1" => VK_F1,
        "f2" => VK_F2,
        "f3" => VK_F3,
        "f4" => VK_F4,
        "f5" => VK_F5,
        "f6" => VK_F6,
        "f7" => VK_F7,
        "f8" => VK_F8,
        "f9" => VK_F9,
        "f10" => VK_F10,
        "f11" => VK_F11,
        "f12" => VK_F12,
        _ if trimmed.len() == 1 => {
            let b = trimmed.as_bytes()[0].to_ascii_uppercase();
            if b.is_ascii_alphanumeric() {
                VIRTUAL_KEY(u16::from(b))
            } else {
                return Err(HelperError::rpc(
                    JSONRPC_INVALID_PARAMS,
                    format!("Unsupported key name: {key}"),
                ));
            }
        }
        _ => {
            return Err(HelperError::rpc(
                JSONRPC_INVALID_PARAMS,
                format!("Unsupported key name: {key}"),
            ))
        }
    };
    Ok(vk)
}

fn send_key_combo(keys: &[String]) -> Result<(), HelperError> {
    let mut vks = Vec::with_capacity(keys.len());
    for k in keys {
        vks.push(map_key_name_to_vk(k)?);
    }

    let mut events = Vec::with_capacity(vks.len() * 2);
    for &vk in &vks {
        events.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: KEYBD_EVENT_FLAGS(0),
                    time: 0,
                    dwExtraInfo: NOUS_INJECTED_EXTRA_INFO,
                },
            },
        });
    }
    for &vk in vks.iter().rev() {
        events.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: NOUS_INJECTED_EXTRA_INFO,
                },
            },
        });
    }
    send_inputs(&events)
}

fn search_executable_via_search_path(bare_name: &str) -> Option<String> {
    let file_wide: Vec<u16> = bare_name.encode_utf16().chain(std::iter::once(0)).collect();
    let default_ext: Vec<u16> = ".exe".encode_utf16().chain(std::iter::once(0)).collect();
    let ext_ptr = if bare_name.contains('.') {
        PCWSTR::null()
    } else {
        PCWSTR(default_ext.as_ptr())
    };

    let mut buf = vec![0u16; 1024];
    let len = unsafe {
        SearchPathW(
            PCWSTR::null(),
            PCWSTR(file_wide.as_ptr()),
            ext_ptr,
            Some(&mut buf),
            None,
        )
    };
    if len == 0 {
        return None;
    }
    if (len as usize) >= buf.len() {
        buf.resize((len as usize) + 1, 0);
        let len2 = unsafe {
            SearchPathW(
                PCWSTR::null(),
                PCWSTR(file_wide.as_ptr()),
                ext_ptr,
                Some(&mut buf),
                None,
            )
        };
        if len2 == 0 || (len2 as usize) >= buf.len() {
            return None;
        }
        return Some(String::from_utf16_lossy(&buf[..len2 as usize]));
    }
    Some(String::from_utf16_lossy(&buf[..len as usize]))
}

fn query_app_paths_registry_root(root: HKEY, key_name: &str) -> Option<String> {
    let subkey = format!(r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{key_name}");
    let subkey_wide: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;

    let mut bytes_needed = 0u32;
    let status = unsafe {
        RegGetValueW(
            root,
            PCWSTR(subkey_wide.as_ptr()),
            PCWSTR::null(),
            flags,
            None,
            None,
            Some(&mut bytes_needed),
        )
    };
    if status != ERROR_SUCCESS || bytes_needed < 2 {
        return None;
    }

    let u16_len = (bytes_needed as usize).div_ceil(size_of::<u16>());
    let mut buf = vec![0u16; u16_len];
    let mut actual_bytes = (buf.len() * size_of::<u16>()) as u32;
    let status2 = unsafe {
        RegGetValueW(
            root,
            PCWSTR(subkey_wide.as_ptr()),
            PCWSTR::null(),
            flags,
            None,
            Some(buf.as_mut_ptr().cast()),
            Some(&mut actual_bytes),
        )
    };
    if status2 != ERROR_SUCCESS {
        return None;
    }

    let valid_u16 = ((actual_bytes as usize) / size_of::<u16>()).min(buf.len());
    let nul_pos = buf[..valid_u16]
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(valid_u16);
    if nul_pos == 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&buf[..nul_pos]))
}

fn lookup_executable_via_app_paths_registry(bare_name: &str) -> Option<String> {
    let mut candidates = vec![bare_name.to_string()];
    if !bare_name.to_ascii_lowercase().ends_with(".exe") {
        candidates.push(format!("{bare_name}.exe"));
    }
    for name in &candidates {
        if let Some(found) = query_app_paths_registry_root(HKEY_CURRENT_USER, name) {
            return Some(found);
        }
        if let Some(found) = query_app_paths_registry_root(HKEY_LOCAL_MACHINE, name) {
            return Some(found);
        }
    }
    None
}

/// Launches an application directly via `CreateProcessW` with `shell: false` (no `cmd.exe`
/// interpolation!). Resolves bare executable names (e.g. `"notepad.exe"`, `"calc.exe"`) via
/// `SearchPathW` and HKCU/HKLM `App Paths` registry before invoking `CreateProcessW`.
fn launch_app_no_shell(app_path: &str) -> Result<DesktopCuaActionResult, HelperError> {
    let resolved_path = resolve_launch_app_target(
        app_path,
        search_executable_via_search_path,
        lookup_executable_via_app_paths_registry,
        |candidate| Path::new(candidate).is_file(),
    )?;

    let app_wide: Vec<u16> = resolved_path
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let si = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };

    unsafe {
        CreateProcessW(
            PCWSTR(app_wide.as_ptr()),
            None,
            None,
            None,
            false,
            PROCESS_CREATION_FLAGS(CREATE_NEW_PROCESS_GROUP.0),
            None,
            None,
            &si,
            &mut pi,
        )
    }
    .map_err(|e| HelperError::rpc(-32603, format!("CreateProcessW failed: {e}")))?;

    let _proc_guard = OwnedHandle(pi.hProcess);
    let _thread_guard = OwnedHandle(pi.hThread);

    Ok(DesktopCuaActionResult {
        ok: true,
        action: DesktopCuaActionName::LaunchApp,
        window_id: None,
        tier_used: Some(DesktopCuaActionTier::WindowApi),
        focus_changed: Some(false),
        detail: Some(format!("Launched pid {}", pi.dwProcessId)),
    })
}

fn spawn_mta_worker() -> (mpsc::Sender<WorkerCommand>, JoinHandle<()>, mpsc::Receiver<()>) {
    let (tx, rx) = mpsc::channel::<WorkerCommand>();
    let (done_tx, done_rx) = mpsc::channel::<()>();

    struct WorkerExitSignal(Option<mpsc::Sender<()>>);
    impl Drop for WorkerExitSignal {
        fn drop(&mut self) {
            if let Some(tx) = self.0.take() {
                let _ = tx.send(());
            }
        }
    }

    let handle = thread::Builder::new()
        .name("nous-cua-mta".to_string())
        .spawn(move || {
            let _exit_signal = WorkerExitSignal(Some(done_tx));
            let com_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            let _ro_res = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
            let _guard = ComMtaGuard;

            let mut state = if com_hr.is_ok() {
                MtaState::initialize()
            } else {
                Err(HelperError::cua(
                    DesktopCuaErrorCode::HelperUnavailable,
                    format!("CoInitializeEx(COINIT_MULTITHREADED) failed: {com_hr:?}"),
                ))
            };

            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WorkerCommand::Shutdown => break,
                    WorkerCommand::Snapshot {
                        window_id,
                        hwnd,
                        dpi_scale,
                        max_depth,
                        interactive_only,
                        reply,
                    } => {
                        let res = match state.as_mut() {
                            Ok(st) => st.capture_snapshot(
                                &window_id,
                                HWND(hwnd as *mut c_void),
                                dpi_scale,
                                max_depth,
                                interactive_only,
                            ),
                            Err(err) => Err(err.clone()),
                        };
                        let _ = reply.send(res);
                    }
                    WorkerCommand::ProbeElement {
                        window_id,
                        ref_id,
                        runtime_id,
                        hwnd,
                        dpi_scale,
                        reply,
                    } => {
                        let res = match state.as_ref() {
                            Ok(st) => st.probe_element(
                                &window_id,
                                &ref_id,
                                runtime_id.as_deref(),
                                HWND(hwnd as *mut c_void),
                                dpi_scale,
                            ),
                            Err(err) => Err(err.clone()),
                        };
                        let _ = reply.send(res);
                    }
                    WorkerCommand::Screenshot {
                        window_id,
                        hwnd,
                        dpi_scale,
                        cached_password_rects,
                        cached_annotations,
                        reply,
                    } => {
                        let res = match state.as_mut() {
                            Ok(st) => match (window_id.as_deref(), hwnd) {
                                (Some(wid), Some(h)) => st.capture_screenshot(
                                    wid,
                                    HWND(h as *mut c_void),
                                    dpi_scale,
                                    cached_password_rects,
                                    cached_annotations,
                                ),
                                _ => st.capture_fullscreen_screenshot(),
                            },
                            Err(err) => Err(err.clone()),
                        };
                        let _ = reply.send(res);
                    }
                    WorkerCommand::ExecuteAction {
                        window_id,
                        hwnd,
                        dpi_scale,
                        params,
                        target,
                        resolved_point,
                        resolved_to_point,
                        reply,
                    } => {
                        let res = match state.as_mut() {
                            Ok(st) => st.execute_action(
                                window_id.as_deref(),
                                hwnd.map(|h| HWND(h as *mut c_void)),
                                dpi_scale,
                                &params,
                                target.as_ref(),
                                resolved_point,
                                resolved_to_point,
                            ),
                            Err(err) => Err(err.clone()),
                        };
                        let _ = reply.send(res);
                    }
                }
            }
            // Drop all COM / D3D objects explicitly BEFORE ComMtaGuard uninitializes COM/WinRT.
            drop(state);
        })
        .expect("failed to spawn COM MTA worker thread");

    (tx, handle, done_rx)
}

fn query_win_cursor_pos() -> Option<(i32, i32)> {
    let mut pt = POINT::default();
    if unsafe { GetCursorPos(&mut pt) }.is_ok() {
        Some((pt.x, pt.y))
    } else {
        None
    }
}

fn query_win_last_input_tick() -> Option<u32> {
    let mut info = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    if unsafe { GetLastInputInfo(&mut info) }.as_bool() {
        Some(info.dwTime)
    } else {
        None
    }
}

fn is_win_escape_pressed() -> bool {
    (unsafe { GetAsyncKeyState(i32::from(VK_ESCAPE.0)) } as u16 & 0x8001) != 0
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub struct WinDesktopCuaDriver {
    worker_tx: Option<mpsc::Sender<WorkerCommand>>,
    worker_handle: Option<JoinHandle<()>>,
    worker_done_rx: Option<mpsc::Receiver<()>>,
    preemption: HumanInputPreemptionGuard,
}

impl Default for WinDesktopCuaDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl WinDesktopCuaDriver {
    pub fn new() -> Self {
        Self {
            worker_tx: None,
            worker_handle: None,
            worker_done_rx: None,
            preemption: HumanInputPreemptionGuard::new(),
        }
    }

    fn poll_preemption(&mut self) {
        if !self.preemption.is_armed() {
            return;
        }
        let cursor = query_win_cursor_pos();
        let last_tick = query_win_last_input_tick();
        let esc = is_win_escape_pressed();
        self.preemption
            .observe_poll(cursor, last_tick, esc, now_epoch_ms());
    }

    fn worker(&mut self) -> &mpsc::Sender<WorkerCommand> {
        if self.worker_tx.is_none() {
            let (tx, handle, done_rx) = spawn_mta_worker();
            self.worker_tx = Some(tx);
            self.worker_handle = Some(handle);
            self.worker_done_rx = Some(done_rx);
        }
        self.worker_tx.as_ref().expect("worker initialized")
    }

    fn detach_wedged_worker(&mut self) {
        self.worker_tx = None;
        self.worker_handle = None;
        self.worker_done_rx = None;
    }

    fn wait_mta_reply<T>(
        &mut self,
        reply_rx: mpsc::Receiver<Result<T, HelperError>>,
        operation: &str,
        window_id: Option<&str>,
    ) -> Result<T, HelperError> {
        let (res, channel_failed) =
            recv_mta_reply_checked(&reply_rx, MTA_WORKER_TIMEOUT, operation, window_id);
        if channel_failed {
            self.detach_wedged_worker();
        }
        res
    }
}

impl Drop for WinDesktopCuaDriver {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl DesktopCuaDriver for WinDesktopCuaDriver {
    type NodeHandle = Vec<i32>;
    fn capabilities(
        &mut self,
        _params: &DesktopCuaCapabilitiesParams,
    ) -> Result<DesktopCuaCapabilities, HelperError> {
        Ok(probe_capabilities())
    }

    fn check_session_ready(&mut self, window_id: Option<&str>) -> Result<(), HelperError> {
        let (_state, maybe_reason) = probe_session_state();
        if let Some(code) = maybe_reason {
            let message = match code {
                DesktopCuaErrorCode::WindowsSession0Unsupported => {
                    "Windows Session 0 non-interactive context is unsupported for Desktop CUA."
                }
                DesktopCuaErrorCode::DesktopSessionLocked => {
                    "Desktop session is locked; GUI observation and input are unavailable."
                }
                DesktopCuaErrorCode::DesktopSessionDisconnected => {
                    "Desktop RDP/console session is disconnected."
                }
                DesktopCuaErrorCode::SecureDesktopActive => {
                    "Windows secure desktop (UAC/Winlogon) is currently active."
                }
                DesktopCuaErrorCode::NoActiveDisplay => "No active display monitor detected.",
                _ => "Desktop session is currently unavailable.",
            };
            let mut err = HelperError::cua(code, message);
            if let Some(wid) = window_id {
                err = err.with_window_id(wid);
            }
            return Err(err);
        }
        Ok(())
    }

    fn is_elevation_blocked(&mut self, window: &DesktopCuaWindowInfo) -> bool {
        let self_info = self_process_integrity();
        let target_info = query_pid_integrity_info(window.pid);
        is_uipi_blocked_by_integrity(self_info, target_info)
    }

    fn elevation_blocked_message(&self) -> &'static str {
        "Target window runs at a higher Windows integrity level (UIPI blocked)."
    }

    fn list_apps(
        &mut self,
        params: &DesktopCuaAppsParams,
    ) -> Result<DesktopCuaAppsResult, HelperError> {
        self.check_session_ready(None)?;
        let windows = enumerate_visible_windows();
        let mut by_app: HashMap<u32, DesktopCuaAppInfo> = HashMap::new();

        for win in windows {
            let entry = by_app.entry(win.pid).or_insert_with(|| {
                let display_name = win
                    .app
                    .executable_path
                    .as_deref()
                    .and_then(canonical_executable_basename)
                    .unwrap_or_else(|| win.app.app_id.clone());
                DesktopCuaAppInfo {
                    app: win.app.clone(),
                    name: display_name,
                    active: false,
                    window_count: 0,
                }
            });
            entry.window_count += 1;
            if win.focused {
                entry.active = true;
            }
        }

        if params.include_background == Some(true) {
            let mut pids = vec![0u32; 2048];
            let mut bytes_returned = 0u32;
            if unsafe {
                EnumProcesses(
                    pids.as_mut_ptr(),
                    (pids.len() * size_of::<u32>()) as u32,
                    &mut bytes_returned,
                )
            }
            .is_ok()
            {
                let count = (bytes_returned as usize) / size_of::<u32>();
                for &pid in &pids[..count.min(pids.len())] {
                    if pid == 0 || by_app.contains_key(&pid) {
                        continue;
                    }
                    let identity = inspect_process_identity(pid);
                    if identity.executable_path.is_none() && identity.package_family_name.is_none() {
                        continue;
                    }
                    let display_name = identity
                        .executable_path
                        .as_deref()
                        .and_then(canonical_executable_basename)
                        .unwrap_or_else(|| identity.app_id.clone());
                    by_app.insert(
                        pid,
                        DesktopCuaAppInfo {
                            app: identity,
                            name: display_name,
                            active: false,
                            window_count: 0,
                        },
                    );
                }
            }
        }

        let mut apps: Vec<DesktopCuaAppInfo> = by_app.into_values().collect();
        apps.sort_by(|a, b| a.app.app_id.cmp(&b.app.app_id).then(a.app.pid.cmp(&b.app.pid)));
        Ok(DesktopCuaAppsResult { apps })
    }

    fn list_windows(
        &mut self,
        _params: &DesktopCuaWindowsParams,
    ) -> Result<DesktopCuaWindowsResult, HelperError> {
        self.check_session_ready(None)?;
        let windows = enumerate_visible_windows();
        Ok(DesktopCuaWindowsResult { windows })
    }

    fn get_window(&mut self, window_id: &str) -> Result<DesktopCuaWindowInfo, HelperError> {
        let (pid, hwnd) = parse_window_id(window_id)?;
        let fg = unsafe { GetForegroundWindow() };
        build_window_info(hwnd, pid, fg).ok_or_else(|| {
            HelperError::cua(
                DesktopCuaErrorCode::WindowNotFound,
                format!("Window {window_id} is not accessible."),
            )
            .with_window_id(window_id)
        })
    }

    fn capture_snapshot(
        &mut self,
        window: &DesktopCuaWindowInfo,
        params: &DesktopCuaSnapshotParams,
    ) -> Result<SnapshotCapture, HelperError> {
        let (_pid, hwnd) = parse_window_id(&window.window_id)?;
        let (reply_tx, reply_rx) = mpsc::channel();
        if self
            .worker()
            .send(WorkerCommand::Snapshot {
                window_id: window.window_id.clone(),
                hwnd: hwnd.0 as isize,
                dpi_scale: window.dpi_scale,
                max_depth: params.max_depth,
                interactive_only: params.interactive_only,
                reply: reply_tx,
            })
            .is_err()
        {
            self.detach_wedged_worker();
            return Err(HelperError::cua(
                DesktopCuaErrorCode::HelperUnavailable,
                "COM MTA worker channel disconnected.",
            )
            .with_window_id(&window.window_id));
        }
        self.wait_mta_reply(reply_rx, "capture_snapshot", Some(&window.window_id))
    }

    fn capture_screenshot(
        &mut self,
        window: Option<&DesktopCuaWindowInfo>,
        params: &DesktopCuaScreenshotParams,
        cached_password_rects: &[DesktopCuaRect],
        cached_annotations: &[(String, DesktopCuaRect)],
    ) -> Result<ScreenshotCapture, HelperError> {
        let (window_id, hwnd, dpi_scale) = if params.full_screen && window.is_none() {
            (None, None, 1.0)
        } else if let Some(win) = window {
            let (_pid, h) = parse_window_id(&win.window_id)?;
            (Some(win.window_id.clone()), Some(h.0 as isize), win.dpi_scale)
        } else {
            return Err(HelperError::rpc(
                JSONRPC_INVALID_PARAMS,
                "screenshot requires windowId (or fullScreen=true)",
            ));
        };
        let (reply_tx, reply_rx) = mpsc::channel();
        if self
            .worker()
            .send(WorkerCommand::Screenshot {
                window_id: window_id.clone(),
                hwnd,
                dpi_scale,
                cached_password_rects: cached_password_rects.to_vec(),
                cached_annotations: cached_annotations.to_vec(),
                reply: reply_tx,
            })
            .is_err()
        {
            self.detach_wedged_worker();
            let mut err = HelperError::cua(
                DesktopCuaErrorCode::HelperUnavailable,
                "COM MTA worker channel disconnected.",
            );
            if let Some(ref wid) = window_id {
                err = err.with_window_id(wid);
            }
            return Err(err);
        }
        self.wait_mta_reply(reply_rx, "capture_screenshot", window_id.as_deref())
    }

    fn probe_element(
        &mut self,
        window: &DesktopCuaWindowInfo,
        cached: &CachedNode,
    ) -> Result<Option<LiveElementProbe>, HelperError> {
        let (_pid, hwnd) = parse_window_id(&window.window_id)?;
        let (reply_tx, reply_rx) = mpsc::channel();
        if self
            .worker()
            .send(WorkerCommand::ProbeElement {
                window_id: window.window_id.clone(),
                ref_id: cached.ref_id.clone(),
                runtime_id: cached.native_handle.clone(),
                hwnd: hwnd.0 as isize,
                dpi_scale: window.dpi_scale,
                reply: reply_tx,
            })
            .is_err()
        {
            self.detach_wedged_worker();
            return Err(HelperError::cua(
                DesktopCuaErrorCode::HelperUnavailable,
                "COM MTA worker channel disconnected.",
            )
            .with_window_id(&window.window_id));
        }
        self.wait_mta_reply(reply_rx, "probe_element", Some(&window.window_id))
    }

    fn execute_action(
        &mut self,
        window: Option<&DesktopCuaWindowInfo>,
        params: &DesktopCuaActionParams,
        target: Option<&CachedNode>,
        resolved_point: Option<ResolvedPoint>,
        resolved_to_point: Option<ResolvedPoint>,
    ) -> Result<DesktopCuaActionResult, HelperError> {
        if self.preemption.is_armed() {
            self.poll_preemption();
            self.preemption
                .assert_not_preempted(window.map(|w| w.window_id.as_str()))?;
        }

        let (window_id, hwnd, dpi_scale) = if let Some(win) = window {
            let (_pid, h) = parse_window_id(&win.window_id)?;
            (Some(win.window_id.clone()), Some(h.0 as isize), win.dpi_scale)
        } else {
            (None, None, 1.0)
        };

        let (reply_tx, reply_rx) = mpsc::channel();
        if self
            .worker()
            .send(WorkerCommand::ExecuteAction {
                window_id: window_id.clone(),
                hwnd,
                dpi_scale,
                params: params.clone(),
                target: target.cloned(),
                resolved_point,
                resolved_to_point,
                reply: reply_tx,
            })
            .is_err()
        {
            self.detach_wedged_worker();
            let mut err = HelperError::cua(
                DesktopCuaErrorCode::HelperUnavailable,
                "COM MTA worker channel disconnected.",
            );
            if let Some(ref wid) = window_id {
                err = err.with_window_id(wid);
            }
            return Err(err);
        }
        let res = self.wait_mta_reply(reply_rx, "execute_action", window_id.as_deref());
        if res.is_ok() && self.preemption.is_armed() {
            let cursor = query_win_cursor_pos();
            let tick = query_win_last_input_tick().unwrap_or(0);
            self.preemption.record_synthetic(cursor, Some(tick));
        }
        res
    }

    fn input_monitor(
        &mut self,
        params: &DesktopCuaInputMonitorParams,
    ) -> Result<DesktopCuaInputMonitorResult, HelperError> {
        match params.action {
            DesktopCuaInputMonitorAction::Arm => {
                // Drain latched GetAsyncKeyState low-bit for Escape before arming.
                let _ = unsafe { GetAsyncKeyState(i32::from(VK_ESCAPE.0)) };
                let cursor = query_win_cursor_pos();
                let tick = query_win_last_input_tick().unwrap_or(0);
                self.preemption.arm(cursor, Some(tick), params.deadband_px);
                Ok(self.preemption.status(true))
            }
            DesktopCuaInputMonitorAction::Check => {
                self.poll_preemption();
                Ok(self.preemption.status(true))
            }
            DesktopCuaInputMonitorAction::Disarm => {
                self.preemption.disarm();
                Ok(self.preemption.status(true))
            }
        }
    }

    fn shutdown(&mut self) {
        self.preemption.disarm();
        if let Some(tx) = self.worker_tx.take() {
            let _ = tx.send(WorkerCommand::Shutdown);
        }
        let done_rx = self.worker_done_rx.take();
        if let Some(handle) = self.worker_handle.take() {
            let exited = match done_rx {
                Some(rx) => !matches!(
                    rx.recv_timeout(MTA_SHUTDOWN_JOIN_TIMEOUT),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ),
                None => false,
            };
            if exited {
                let _ = handle.join();
            }
            // Otherwise detach the wedged COM MTA thread so Drop never hangs indefinitely.
        }
    }
}
