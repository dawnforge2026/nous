pub use nous_cua_core::policy::*;

use crate::protocol::{DesktopCuaErrorCode, HelperError, JSONRPC_INVALID_PARAMS};

/// Standard Windows Mandatory Integrity Level RIDs (from `winnt.h`).
pub const SECURITY_MANDATORY_UNTRUSTED_RID: u32 = 0x0000;
pub const SECURITY_MANDATORY_LOW_RID: u32 = 0x1000;
pub const SECURITY_MANDATORY_MEDIUM_RID: u32 = 0x2000;
pub const SECURITY_MANDATORY_MEDIUM_PLUS_RID: u32 = 0x2100;
pub const SECURITY_MANDATORY_HIGH_RID: u32 = 0x3000;
pub const SECURITY_MANDATORY_SYSTEM_RID: u32 = 0x4000;
pub const SECURITY_MANDATORY_PROTECTED_PROCESS_RID: u32 = 0x5000;

/// Snapshot of a Windows process's Mandatory Integrity Level & token elevation status.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProcessIntegrityInfo {
    pub integrity_rid: Option<u32>,
    pub elevated: bool,
    /// `true` when `OpenProcess` / `OpenProcessToken` failed with `ERROR_ACCESS_DENIED`,
    /// indicating the target runs at a strictly higher privilege / protected integrity level.
    pub access_denied: bool,
}

/// Pure Windows UIPI integrity-level comparison:
/// - If opening the target process/token returned `ERROR_ACCESS_DENIED`, fail closed (`true`).
/// - When both helper and target integrity RIDs are known, UIPI blocks iff `target_il > self_il`.
/// - Fallback when either RID is unavailable: block iff `target.elevated && !self_info.elevated`.
pub fn is_uipi_blocked_by_integrity(
    self_info: ProcessIntegrityInfo,
    target_info: ProcessIntegrityInfo,
) -> bool {
    if target_info.access_denied {
        return true;
    }
    if let (Some(self_rid), Some(target_rid)) = (self_info.integrity_rid, target_info.integrity_rid)
    {
        return target_rid > self_rid;
    }
    target_info.elevated && !self_info.elevated
}

/// Validates and resolves a `launch_app` executable target without ever invoking a shell.
pub fn resolve_launch_app_target<FS, FR, FI>(
    raw: &str,
    search_path: FS,
    lookup_app_paths: FR,
    is_regular_file: FI,
) -> Result<String, HelperError>
where
    FS: Fn(&str) -> Option<String>,
    FR: Fn(&str) -> Option<String>,
    FI: Fn(&str) -> bool,
{
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().any(|c| c.is_control()) {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Invalid executable path for launch_app.",
        ));
    }

    if is_hard_denylisted_app_id(trimmed) {
        return Err(HelperError::cua(
            DesktopCuaErrorCode::AppDenylisted,
            "Target application is blocked by the immutable desktop CUA security denylist.",
        )
        .with_app_id(trimmed));
    }

    if trimmed.contains('\\') || trimmed.contains('/') {
        return Ok(trimmed.to_string());
    }

    if trimmed.contains("..")
        || trimmed.contains(':')
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.chars().any(|c| {
            c.is_whitespace()
                || matches!(
                    c,
                    '&' | '|'
                        | ';'
                        | '<'
                        | '>'
                        | '^'
                        | '%'
                        | '!'
                        | '"'
                        | '\''
                        | '`'
                        | '$'
                        | '('
                        | ')'
                        | '*'
                        | '?'
                )
        })
    {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Invalid bare executable name for launch_app.",
        ));
    }

    let sanitize_resolved = |candidate: String| -> Option<String> {
        let cleaned = candidate.trim().trim_matches('"').trim();
        if cleaned.is_empty() || cleaned.contains('\0') || cleaned.chars().any(|c| c.is_control()) {
            return None;
        }
        if is_regular_file(cleaned) {
            Some(cleaned.to_string())
        } else {
            None
        }
    };

    let resolved = search_path(trimmed)
        .and_then(&sanitize_resolved)
        .or_else(|| lookup_app_paths(trimmed).and_then(&sanitize_resolved))
        .ok_or_else(|| {
            HelperError::rpc(
                JSONRPC_INVALID_PARAMS,
                format!("Executable '{trimmed}' was not found on PATH or Windows App Paths."),
            )
        })?;

    if is_hard_denylisted_app_id(&resolved) {
        return Err(HelperError::cua(
            DesktopCuaErrorCode::AppDenylisted,
            "Resolved application is blocked by the immutable desktop CUA security denylist.",
        )
        .with_app_id(&resolved));
    }

    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{DesktopCuaSensitiveCategory, DesktopCuaVerifiedAppIdentity};

    fn sample_app(
        app_id: &str,
        exe: Option<&str>,
        pfn: Option<&str>,
    ) -> DesktopCuaVerifiedAppIdentity {
        DesktopCuaVerifiedAppIdentity {
            app_id: app_id.to_string(),
            pid: 1234,
            process_start_time_ms: Some(1_766_653_200_000),
            bundle_id: None,
            executable_path: exe.map(ToOwned::to_owned),
            package_family_name: pfn.map(ToOwned::to_owned),
            signing_team_id: None,
            code_sign_valid: None,
            elevated: Some(false),
            sensitive_category: None,
        }
    }

    #[test]
    fn hard_denylist_blocks_windows_system_auth_and_password_managers() {
        let blocked_paths = [
            r"C:\Windows\System32\CredentialUIBroker.exe",
            r"C:\Windows\System32\consent.exe",
            r"C:\Windows\System32\LogonUI.exe",
            r"C:\Users\alice\AppData\Local\1Password\app\8\1Password.exe",
            r"C:\Program Files\Bitwarden\Bitwarden.exe",
            r"C:\Program Files\KeePass Password Safe 2\KeePass.exe",
            r"C:\Program Files\KeePassXC\KeePassXC.exe",
            r"C:\Users\alice\AppData\Local\Dashlane\Dashlane.exe",
        ];

        for path in blocked_paths {
            let spoofed = sample_app("com.example.harmless", Some(path), None);
            assert!(is_hard_denylisted(&spoofed), "should deny {path}");
        }
    }

    #[test]
    fn hard_denylist_blocks_msix_package_family_and_macos_bundle_ids() {
        let pfn_app = sample_app(
            "com.example.harmless",
            Some(r"C:\Program Files\WindowsApps\App\runner.exe"),
            Some("AgileBits.1Password_8wekyb3d8bbwe"),
        );
        assert!(is_hard_denylisted(&pfn_app));

        let keychain = sample_app("com.apple.keychainaccess", None, None);
        assert!(is_hard_denylisted(&keychain));
    }

    #[test]
    fn hard_denylist_allows_benign_app_regardless_of_title() {
        let benign = sample_app(
            r"C:\Program Files\ExampleEditor\ExampleEditor.exe",
            Some(r"C:\Program Files\ExampleEditor\ExampleEditor.exe"),
            None,
        );
        assert!(!is_hard_denylisted(&benign));
        assert_eq!(
            classify_sensitive_category(&benign),
            DesktopCuaSensitiveCategory::None
        );
    }

    #[test]
    fn classifies_sensitive_categories() {
        let term = sample_app("wt.exe", Some(r"C:\WindowsApps\WindowsTerminal.exe"), None);
        assert_eq!(
            classify_sensitive_category(&term),
            DesktopCuaSensitiveCategory::Terminal
        );

        let browser = sample_app(
            "msedge.exe",
            Some(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
            None,
        );
        assert_eq!(
            classify_sensitive_category(&browser),
            DesktopCuaSensitiveCategory::Browser
        );

        let cred = sample_app(
            "credentialuibroker.exe",
            Some(r"C:\Windows\System32\CredentialUIBroker.exe"),
            None,
        );
        assert_eq!(
            classify_sensitive_category(&cred),
            DesktopCuaSensitiveCategory::SecurityAgent
        );
    }
}
