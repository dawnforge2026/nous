use crate::protocol::{DesktopCuaSensitiveCategory, DesktopCuaVerifiedAppIdentity};

/// Immutable hard-denylisted executable basenames (Linux, Windows, and cross-platform).
/// Matching strictly inspects verified OS process identities — NEVER mutable window titles.
pub const HARD_DENYLIST_EXE_BASENAMES: &[&str] = &[
    // Linux password managers & keyrings
    "1password",
    "1password-cli",
    "bitwarden",
    "bitwarden-desktop",
    "keepass",
    "keepass2",
    "keepassxc",
    "seahorse",
    "gnome-keyring",
    "gnome-keyring-daemon",
    "kwalletmanager",
    "kwalletmanager5",
    "kwalletd5",
    "kwalletd6",
    "dashlane",
    "enpass",
    "buttercup",
    "secrets",
    // Linux polkit / credential / pinentry security agents
    "polkit-gnome-authentication-agent-1",
    "polkit-kde-authentication-agent-1",
    "polkit-mate-authentication-agent-1",
    "lxpolkit",
    "xfce-polkit",
    "gcr-prompter",
    "pinentry",
    "pinentry-gtk-2",
    "pinentry-gnome3",
    "pinentry-qt",
    "ssh-askpass",
    "ksshaskpass",
    // Windows cross-platform parity
    "credentialuibroker.exe",
    "consent.exe",
    "logonui.exe",
    "1password.exe",
    "bitwarden.exe",
    "keepass.exe",
    "keepassxc.exe",
    "dashlane.exe",
];

/// Immutable hard-denylisted application/bundle/.desktop IDs (Linux + macOS + Windows).
pub const HARD_DENYLIST_APP_IDS: &[&str] = &[
    // Linux desktop/GTK/Flatpak IDs & bare names
    "1password",
    "1password.desktop",
    "bitwarden",
    "bitwarden.desktop",
    "keepassxc",
    "keepassxc.desktop",
    "org.keepassxc.keepassxc",
    "org.keepassxc.keepassxc.desktop",
    "seahorse",
    "seahorse.desktop",
    "org.gnome.seahorse",
    "org.gnome.seahorse.application",
    "org.gnome.seahorse.application.desktop",
    "gnome-keyring",
    "gnome-keyring-daemon",
    "kwalletmanager",
    "kwalletmanager5",
    "org.kde.kwalletmanager",
    "org.kde.kwalletmanager.desktop",
    "org.gnome.world.secrets",
    "org.gnome.world.secrets.desktop",
    "gcr-prompter",
    // macOS bundle IDs
    "com.apple.keychainaccess",
    "com.apple.passwords",
    "com.apple.securityagent",
    "com.apple.coreauthui",
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.bitwarden.desktop",
    "com.dashlane.dashlanephonefinal",
    // Windows executables
    "credentialuibroker.exe",
    "consent.exe",
    "logonui.exe",
    "1password.exe",
    "bitwarden.exe",
    "keepass.exe",
    "keepassxc.exe",
    "dashlane.exe",
];

/// Immutable hard-denylisted package / MSIX / bundle prefixes.
pub const HARD_DENYLIST_PREFIXES: &[&str] = &[
    "com.1password.",
    "com.agilebits.onepassword",
    "com.bitwarden.",
    "org.keepassxc.",
    "org.gnome.seahorse",
    "org.gnome.world.secrets",
    "org.kde.kwallet",
    "com.dashlane.",
    "agilebits.1password",
    "bitwarden.bitwarden",
    "8bitssolutions.bitwarden",
    "8bitsolutionsllc.bitwarden",
    "keepassxc.keepassxc",
    "dashlane.dashlane",
    "microsoft.windows.credentialuibroker",
    "microsoft.creddialoghost",
];

/// Alias preserved for Windows callers referencing package family prefixes.
pub const HARD_DENYLIST_PACKAGE_PREFIXES: &[&str] = HARD_DENYLIST_PREFIXES;

/// Mirrors `normalizeDesktopCuaAppId` from `packages/protocol/src/desktop-cua.ts`.
pub fn normalize_app_id(app_id: &str) -> String {
    app_id
        .trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// Extracts the normalized canonical executable basename from a POSIX or Windows path.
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

fn strip_desktop_or_exe_suffix(token: &str) -> &str {
    token
        .strip_suffix(".desktop")
        .or_else(|| token.strip_suffix(".exe"))
        .unwrap_or(token)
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

    let stripped = strip_desktop_or_exe_suffix(&normalized);
    if HARD_DENYLIST_APP_IDS.contains(&stripped)
        || HARD_DENYLIST_EXE_BASENAMES.contains(&stripped)
    {
        return true;
    }

    for prefix in HARD_DENYLIST_PREFIXES {
        if normalized.starts_with(prefix) {
            return true;
        }
    }

    if let Some(basename) = canonical_executable_basename(&normalized) {
        if HARD_DENYLIST_EXE_BASENAMES.contains(&basename.as_str()) {
            return true;
        }
        let base_stripped = strip_desktop_or_exe_suffix(&basename);
        if HARD_DENYLIST_EXE_BASENAMES.contains(&base_stripped) {
            return true;
        }
    }

    let prefix = package_family_prefix(&normalized);
    if HARD_DENYLIST_PREFIXES.contains(&prefix.as_str()) {
        return true;
    }

    false
}

/// Checks whether a verified OS app identity is blocked by the immutable hard-denylist.
/// Only inspects verified `appId`, `bundleId`, `executablePath`, and `packageFamilyName`
/// — NEVER mutable window titles!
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

/// Checks whether a raw app identifier (e.g. for `launch_app`) matches the immutable hard-denylist.
pub fn is_hard_denylisted_app_id(app_id: &str) -> bool {
    matches_denylist_token(app_id)
}

/// Classifies a verified OS app identity into `DesktopCuaSensitiveCategory`.
pub fn classify_sensitive_category(
    app: &DesktopCuaVerifiedAppIdentity,
) -> DesktopCuaSensitiveCategory {
    let mut tokens = Vec::with_capacity(8);
    let mut push = |raw: &str| {
        let norm = normalize_app_id(raw);
        if !norm.is_empty() {
            let stripped = strip_desktop_or_exe_suffix(&norm).to_string();
            tokens.push(norm.clone());
            if stripped != norm {
                tokens.push(stripped);
            }
            if let Some(base) = canonical_executable_basename(&norm) {
                let base_stripped = strip_desktop_or_exe_suffix(&base).to_string();
                tokens.push(base.clone());
                if base_stripped != base {
                    tokens.push(base_stripped);
                }
            }
        }
    };

    push(&app.app_id);
    if let Some(b) = app.bundle_id.as_deref() {
        push(b);
    }
    if let Some(exe) = app.executable_path.as_deref() {
        push(exe);
    }
    if let Some(pfn) = app.package_family_name.as_deref() {
        push(pfn);
        tokens.push(package_family_prefix(pfn));
    }

    for token in &tokens {
        let t = token.as_str();
        if matches!(
            t,
            "polkit-gnome-authentication-agent-1"
                | "polkit-kde-authentication-agent-1"
                | "polkit-mate-authentication-agent-1"
                | "lxpolkit"
                | "xfce-polkit"
                | "gcr-prompter"
                | "pinentry"
                | "pinentry-gtk-2"
                | "pinentry-gnome3"
                | "pinentry-qt"
                | "ssh-askpass"
                | "ksshaskpass"
                | "credentialuibroker"
                | "credentialuibroker.exe"
                | "consent"
                | "consent.exe"
                | "logonui"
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
            "1password"
                | "1password-cli"
                | "bitwarden"
                | "bitwarden-desktop"
                | "keepass"
                | "keepass2"
                | "keepassxc"
                | "seahorse"
                | "org.gnome.seahorse"
                | "org.gnome.seahorse.application"
                | "gnome-keyring"
                | "gnome-keyring-daemon"
                | "kwalletmanager"
                | "kwalletmanager5"
                | "org.kde.kwalletmanager"
                | "kwalletd5"
                | "kwalletd6"
                | "org.gnome.world.secrets"
                | "dashlane"
                | "enpass"
                | "buttercup"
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
            "gnome-terminal"
                | "gnome-terminal-server"
                | "org.gnome.terminal"
                | "org.gnome.console"
                | "kgx"
                | "konsole"
                | "org.kde.konsole"
                | "xfce4-terminal"
                | "mate-terminal"
                | "tilix"
                | "terminator"
                | "xterm"
                | "uxterm"
                | "urxvt"
                | "rxvt"
                | "alacritty"
                | "kitty"
                | "wezterm"
                | "wezterm-gui"
                | "ghostty"
                | "foot"
                | "st"
                | "sakura"
                | "guake"
                | "yakuake"
                | "hyper"
                | "windowsterminal"
                | "wt"
                | "cmd"
                | "powershell"
                | "pwsh"
                | "conhost"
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
            "google-chrome"
                | "google-chrome-stable"
                | "google-chrome-beta"
                | "google-chrome-unstable"
                | "chrome"
                | "chromium"
                | "chromium-browser"
                | "firefox"
                | "firefox-esr"
                | "org.mozilla.firefox"
                | "brave"
                | "brave-browser"
                | "microsoft-edge"
                | "microsoft-edge-stable"
                | "msedge"
                | "vivaldi"
                | "vivaldi-bin"
                | "opera"
                | "arc"
                | "com.apple.safari"
                | "com.google.chrome"
                | "com.microsoft.edgemac"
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
            "thunderbird"
                | "org.mozilla.thunderbird"
                | "evolution"
                | "geary"
                | "slack"
                | "telegram"
                | "telegram-desktop"
                | "org.telegram.desktop"
                | "discord"
                | "signal-desktop"
                | "element-desktop"
                | "feishu"
                | "lark"
                | "wechat"
                | "weixin"
                | "outlook"
                | "olk"
                | "teams"
                | "ms-teams"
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
            "gnome-control-center"
                | "org.gnome.settings"
                | "systemsettings"
                | "systemsettings5"
                | "org.kde.systemsettings"
                | "xfce4-settings-manager"
                | "nm-connection-editor"
                | "control"
                | "mmc"
                | "regedit"
                | "taskmgr"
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

    fn identity(app_id: &str, exe: Option<&str>) -> DesktopCuaVerifiedAppIdentity {
        DesktopCuaVerifiedAppIdentity {
            app_id: app_id.to_string(),
            pid: 100,
            process_start_time_ms: None,
            bundle_id: None,
            executable_path: exe.map(ToOwned::to_owned),
            package_family_name: None,
            signing_team_id: None,
            code_sign_valid: None,
            elevated: Some(false),
            sensitive_category: None,
        }
    }

    #[test]
    fn normalizes_paths_and_enforces_cross_os_denylist() {
        assert_eq!(
            normalize_app_id("  C:\\Program Files\\1Password\\1Password.exe\\  "),
            "c:/program files/1password/1password.exe"
        );
        assert_eq!(
            canonical_executable_basename("C:\\Windows\\System32\\consent.exe").as_deref(),
            Some("consent.exe")
        );
        assert!(is_hard_denylisted(&identity("1Password.exe", None)));
        assert!(is_hard_denylisted(&identity("org.keepassxc.KeePassXC.desktop", None)));
        assert!(is_hard_denylisted(&identity(
            "benign",
            Some("/usr/libexec/polkit-gnome-authentication-agent-1")
        )));
        assert!(is_hard_denylisted_app_id("com.apple.keychainaccess"));
        assert!(!is_hard_denylisted(&identity("notepad.exe", Some("C:\\Windows\\notepad.exe"))));
    }

    #[test]
    fn classifies_sensitive_categories_across_platforms() {
        assert_eq!(
            classify_sensitive_category(&identity("consent.exe", None)),
            DesktopCuaSensitiveCategory::SecurityAgent
        );
        assert_eq!(
            classify_sensitive_category(&identity("keepassxc", None)),
            DesktopCuaSensitiveCategory::PasswordManager
        );
        assert_eq!(
            classify_sensitive_category(&identity("WindowsTerminal.exe", None)),
            DesktopCuaSensitiveCategory::Terminal
        );
        assert_eq!(
            classify_sensitive_category(&identity("firefox", None)),
            DesktopCuaSensitiveCategory::Browser
        );
        assert_eq!(
            classify_sensitive_category(&identity("notepad.exe", None)),
            DesktopCuaSensitiveCategory::None
        );
    }
}
