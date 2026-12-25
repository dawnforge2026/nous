use crate::protocol::{
    DesktopCuaErrorCode, DesktopCuaSensitiveCategory, DesktopCuaVerifiedAppIdentity, HelperError,
    JSONRPC_INVALID_PARAMS,
};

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
/// - Explicit paths (containing `\` or `/`) are validated for empty/NUL/control chars and passed through.
/// - Bare executable names (e.g. `"notepad.exe"`, `"calc"`, `"chrome.exe"`) reject path traversal and
///   shell metacharacters, resolve via `search_path` (e.g. Win32 `SearchPathW`) and fallback to
///   `lookup_app_paths` (HKCU/HKLM `App Paths`), verify the resolved path is an existing regular file,
///   and enforce `is_hard_denylisted_app_id` on the resolved target as well.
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
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.chars().any(|c| c.is_control())
    {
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

    // Explicit path (contains a path separator) -> pass through directly to CreateProcessW.
    if trimmed.contains('\\') || trimmed.contains('/') {
        return Ok(trimmed.to_string());
    }

    // Bare executable name -> strictly reject path traversal, drive prefixes, whitespace, and shell metacharacters.
    if trimmed.contains("..")
        || trimmed.contains(':')
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.chars().any(|c| {
            c.is_whitespace()
                || matches!(
                    c,
                    '&' | '|' | ';' | '<' | '>' | '^' | '%' | '!' | '"' | '\'' | '`' | '$' | '(' | ')' | '*' | '?'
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

/// Immutable hard-denylisted executable basenames (Windows & cross-platform).
/// Matching strictly checks verified OS process identities — NEVER mutable window titles.
pub const HARD_DENYLIST_EXE_BASENAMES: &[&str] = &[
    "credentialuibroker.exe",
    "consent.exe",
    "logonui.exe",
    "1password.exe",
    "bitwarden.exe",
    "keepass.exe",
    "keepassxc.exe",
    "dashlane.exe",
];

/// Immutable hard-denylisted application/bundle IDs (includes macOS bundle IDs for
/// cross-platform fixture parity and defense-in-depth).
pub const HARD_DENYLIST_APP_IDS: &[&str] = &[
    "com.apple.keychainaccess",
    "com.apple.passwords",
    "com.apple.securityagent",
    "com.apple.coreauthui",
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.bitwarden.desktop",
    "org.keepassxc.keepassxc",
    "com.dashlane.dashlanephonefinal",
    "credentialuibroker.exe",
    "consent.exe",
    "logonui.exe",
    "1password.exe",
    "bitwarden.exe",
    "keepass.exe",
    "keepassxc.exe",
    "dashlane.exe",
];

/// Immutable hard-denylisted MSIX/Appx package family prefixes (portion before `_publisherId`).
pub const HARD_DENYLIST_PACKAGE_PREFIXES: &[&str] = &[
    "agilebits.1password",
    "bitwarden.bitwarden",
    "8bitssolutions.bitwarden",
    "keepassxc.keepassxc",
    "dashlane.dashlane",
    "microsoft.windows.credentialuibroker",
    "microsoft.creddialoghost",
];

/// Mirrors `normalizeDesktopCuaAppId` from `packages/protocol/src/desktop-cua.ts`.
pub fn normalize_app_id(app_id: &str) -> String {
    app_id
        .trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// Extracts the normalized canonical executable basename from an OS path (Windows or POSIX).
pub fn canonical_executable_basename(path: &str) -> Option<String> {
    let normalized = normalize_app_id(path);
    if normalized.is_empty() {
        return None;
    }
    normalized
        .rsplit('/')
        .find(|segment| !segment.is_empty())
        .map(ToOwned::to_owned)
}

fn package_family_prefix(family_name: &str) -> String {
    let normalized = normalize_app_id(family_name);
    normalized
        .split('_')
        .next()
        .unwrap_or(normalized.as_str())
        .to_string()
}

fn matches_denylist_token(raw: &str) -> bool {
    let normalized = normalize_app_id(raw);
    if normalized.is_empty() {
        return false;
    }

    if HARD_DENYLIST_APP_IDS.contains(&normalized.as_str()) {
        return true;
    }

    if let Some(basename) = canonical_executable_basename(&normalized) {
        if HARD_DENYLIST_EXE_BASENAMES.contains(&basename.as_str()) {
            return true;
        }
    }

    let prefix = package_family_prefix(&normalized);
    if HARD_DENYLIST_PACKAGE_PREFIXES.contains(&prefix.as_str()) {
        return true;
    }

    false
}

/// Checks whether a verified OS app identity is blocked by the immutable hard-denylist.
/// Only inspects verified `appId`, `bundleId`, `executablePath`, and `packageFamilyName`
/// — NEVER window title or display label!
pub fn is_hard_denylisted(app: &DesktopCuaVerifiedAppIdentity) -> bool {
    if matches_denylist_token(&app.app_id) {
        return true;
    }
    if let Some(bundle_id) = app.bundle_id.as_deref() {
        if matches_denylist_token(bundle_id) {
            return true;
        }
    }
    if let Some(exe_path) = app.executable_path.as_deref() {
        if matches_denylist_token(exe_path) {
            return true;
        }
    }
    if let Some(family_name) = app.package_family_name.as_deref() {
        if matches_denylist_token(family_name) {
            return true;
        }
    }
    false
}

/// Checks whether a raw app identifier (e.g., for `launch_app`) matches the immutable hard-denylist.
pub fn is_hard_denylisted_app_id(app_id: &str) -> bool {
    matches_denylist_token(app_id)
}

/// Classifies a verified OS app identity into a sensitivity category matching
/// `packages/protocol/src/desktop-cua.ts` (`DesktopCuaSensitiveCategory`).
pub fn classify_sensitive_category(
    app: &DesktopCuaVerifiedAppIdentity,
) -> DesktopCuaSensitiveCategory {
    let mut tokens = Vec::with_capacity(6);
    tokens.push(normalize_app_id(&app.app_id));
    if let Some(b) = app.bundle_id.as_deref() {
        tokens.push(normalize_app_id(b));
    }
    if let Some(exe) = app.executable_path.as_deref() {
        if let Some(base) = canonical_executable_basename(exe) {
            tokens.push(base);
        }
    }
    if let Some(pfn) = app.package_family_name.as_deref() {
        tokens.push(normalize_app_id(pfn));
        tokens.push(package_family_prefix(pfn));
    }
    if let Some(base) = canonical_executable_basename(&app.app_id) {
        tokens.push(base);
    }

    for token in &tokens {
        let t = token.as_str();
        if matches!(
            t,
            "credentialuibroker.exe"
                | "consent.exe"
                | "logonui.exe"
                | "com.apple.securityagent"
                | "com.apple.coreauthui"
                | "microsoft.windows.credentialuibroker"
                | "microsoft.creddialoghost"
        ) {
            return DesktopCuaSensitiveCategory::SecurityAgent;
        }
    }

    for token in &tokens {
        let t = token.as_str();
        if matches!(
            t,
            "1password.exe"
                | "bitwarden.exe"
                | "keepass.exe"
                | "keepassxc.exe"
                | "dashlane.exe"
                | "com.apple.keychainaccess"
                | "com.apple.passwords"
                | "com.1password.1password"
                | "com.agilebits.onepassword7"
                | "com.bitwarden.desktop"
                | "org.keepassxc.keepassxc"
                | "com.dashlane.dashlanephonefinal"
                | "agilebits.1password"
                | "bitwarden.bitwarden"
                | "8bitssolutions.bitwarden"
                | "keepassxc.keepassxc"
                | "dashlane.dashlane"
        ) {
            return DesktopCuaSensitiveCategory::PasswordManager;
        }
    }

    for token in &tokens {
        let t = token.as_str();
        if matches!(
            t,
            "windowsterminal.exe"
                | "wt.exe"
                | "cmd.exe"
                | "powershell.exe"
                | "pwsh.exe"
                | "conhost.exe"
                | "alacritty.exe"
                | "wezterm-gui.exe"
                | "mintty.exe"
                | "microsoft.windowsterminal"
                | "com.apple.terminal"
                | "com.googlecode.iterm2"
                | "dev.warp.warp-stable"
                | "com.mitchellh.ghostty"
        ) {
            return DesktopCuaSensitiveCategory::Terminal;
        }
    }

    for token in &tokens {
        let t = token.as_str();
        if matches!(
            t,
            "chrome.exe"
                | "msedge.exe"
                | "firefox.exe"
                | "brave.exe"
                | "arc.exe"
                | "opera.exe"
                | "vivaldi.exe"
                | "com.apple.safari"
                | "com.google.chrome"
                | "com.microsoft.edgemac"
                | "org.mozilla.firefox"
                | "company.thebrowser.browser"
                | "com.brave.browser"
        ) {
            return DesktopCuaSensitiveCategory::Browser;
        }
    }

    for token in &tokens {
        let t = token.as_str();
        if matches!(
            t,
            "outlook.exe"
                | "olk.exe"
                | "thunderbird.exe"
                | "slack.exe"
                | "feishu.exe"
                | "lark.exe"
                | "wechat.exe"
                | "weixin.exe"
                | "telegram.exe"
                | "discord.exe"
                | "teams.exe"
                | "ms-teams.exe"
                | "com.apple.mail"
                | "com.apple.mobilesms"
                | "com.tinyspeck.slackmacgap"
                | "com.electron.lark"
                | "com.tencent.xinwechat"
                | "ru.keepcoder.telegram"
                | "com.hnc.discord"
        ) {
            return DesktopCuaSensitiveCategory::ImMail;
        }
    }

    for token in &tokens {
        let t = token.as_str();
        if matches!(
            t,
            "systemsettings.exe"
                | "control.exe"
                | "mmc.exe"
                | "regedit.exe"
                | "taskmgr.exe"
                | "windows.immersivecontrolpanel"
                | "com.apple.systempreferences"
                | "com.apple.systemsettings"
        ) {
            return DesktopCuaSensitiveCategory::SystemSettings;
        }
    }

    DesktopCuaSensitiveCategory::None
}

#[cfg(test)]
mod tests {
    use super::*;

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
            // Even if appId claims to be a benign app, verified executablePath catches it!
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
        // Window titles are never even passed to is_hard_denylisted.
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
