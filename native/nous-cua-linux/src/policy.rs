use crate::protocol::{
    DesktopCuaErrorCode, DesktopCuaSensitiveCategory, DesktopCuaVerifiedAppIdentity, HelperError,
    JSONRPC_INVALID_PARAMS,
};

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

/// Immutable hard-denylisted package prefixes.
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

/// Resolved command line (`program` + `args`) for `launch_app` without ever invoking a shell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedLaunchCommand {
    pub program: String,
    pub args: Vec<String>,
}

/// Parses a Freedesktop `.desktop` `[Desktop Entry]` `Exec=` value into `(program, args)`,
/// stripping freedesktop field codes (`%u`, `%U`, `%f`, `%F`, `%i`, `%c`, `%k`, etc.).
pub fn parse_desktop_exec(exec_line: &str) -> Option<ResolvedLaunchCommand> {
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut quote_char = '\0';
    let mut chars = exec_line.trim().chars().peekable();

    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '\\' {
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            } else if ch == quote_char {
                in_quotes = false;
                quote_char = '\0';
            } else {
                current.push(ch);
            }
        } else {
            match ch {
                '"' | '\'' => {
                    in_quotes = true;
                    quote_char = ch;
                }
                '\\' => {
                    if let Some(next) = chars.next() {
                        current.push(next);
                    }
                }
                c if c.is_whitespace() => {
                    if !current.is_empty() {
                        tokens.push(std::mem::take(&mut current));
                    }
                }
                _ => current.push(ch),
            }
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }

    if tokens.is_empty() {
        return None;
    }

    // Strip Freedesktop Exec field codes (%f, %F, %u, %U, %d, %D, %n, %N, %i, %c, %k, %v, %m)
    // and unescape literal `%%` -> `%`.
    let mut cleaned = Vec::with_capacity(tokens.len());
    for (idx, tok) in tokens.into_iter().enumerate() {
        if idx > 0
            && tok.len() == 2
            && tok.starts_with('%')
            && matches!(
                tok.as_bytes()[1],
                b'f' | b'F' | b'u' | b'U' | b'd' | b'D' | b'n' | b'N' | b'i' | b'c' | b'k' | b'v' | b'm'
            )
        {
            continue;
        }
        let unescaped = tok.replace("%%", "%");
        if !unescaped.is_empty() {
            cleaned.push(unescaped);
        }
    }

    if cleaned.is_empty() {
        return None;
    }

    let program = cleaned.remove(0);
    Some(ResolvedLaunchCommand {
        program,
        args: cleaned,
    })
}

/// Extracts the `Exec=` value from the `[Desktop Entry]` section of a `.desktop` file.
pub fn extract_desktop_entry_exec(desktop_file_content: &str) -> Option<String> {
    let mut in_desktop_entry = false;
    for raw_line in desktop_file_content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_desktop_entry = line == "[Desktop Entry]";
            continue;
        }
        if in_desktop_entry {
            if let Some(rest) = line.strip_prefix("Exec=") {
                let val = rest.trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

/// Validates and resolves a Linux `launch_app` target without ever invoking a shell:
/// 1. Enforces `is_hard_denylisted_app_id` BEFORE resolution.
/// 2. Explicit absolute path (`/usr/bin/...`): validates clean path and passes through.
/// 3. Bare executable name or `.desktop` ID (`gedit`, `org.gnome.gedit`, `firefox.desktop`):
///    rejects traversal/metacharacters, checks `.desktop` lookup first when it contains `.`
///    (or fallback if not on `PATH`), resolves bare executable via `search_path`, verifies
///    the resolved program is an executable file, and re-enforces `is_hard_denylisted_app_id`.
pub fn resolve_linux_launch_target<FP, FD, FI>(
    raw: &str,
    search_path: FP,
    lookup_desktop_exec: FD,
    is_regular_file: FI,
) -> Result<ResolvedLaunchCommand, HelperError>
where
    FP: Fn(&str) -> Option<String>,
    FD: Fn(&str) -> Option<ResolvedLaunchCommand>,
    FI: Fn(&str) -> bool,
{
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.chars().any(|c| c.is_control()) {
        return Err(HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            "Invalid application identifier for launch_app.",
        ));
    }

    if is_hard_denylisted_app_id(trimmed) {
        return Err(HelperError::cua(
            DesktopCuaErrorCode::AppDenylisted,
            "Target application is blocked by the immutable desktop CUA security denylist.",
        )
        .with_app_id(trimmed));
    }

    // Explicit path (contains '/') -> disallow `..` segments and pass through.
    if trimmed.contains('/') {
        if trimmed.split('/').any(|seg| seg == "..") || !trimmed.starts_with('/') {
            return Err(HelperError::rpc(
                JSONRPC_INVALID_PARAMS,
                "launch_app path must be an absolute path without '..' segments.",
            ));
        }
        return Ok(ResolvedLaunchCommand {
            program: trimmed.to_string(),
            args: Vec::new(),
        });
    }

    // Bare executable name or `.desktop` ID -> reject traversal & shell metacharacters.
    if trimmed.contains("..")
        || trimmed.contains('\\')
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
            "Invalid application name or desktop ID for launch_app.",
        ));
    }

    let validate_resolved = |mut cmd: ResolvedLaunchCommand| -> Option<ResolvedLaunchCommand> {
        let prog = cmd.program.trim();
        if prog.is_empty() || prog.contains('\0') || prog.chars().any(|c| c.is_control()) {
            return None;
        }
        let resolved_prog = if prog.starts_with('/') {
            if is_regular_file(prog) {
                prog.to_string()
            } else {
                return None;
            }
        } else {
            let found = search_path(prog)?;
            if is_regular_file(&found) {
                found
            } else {
                return None;
            }
        };
        cmd.program = resolved_prog;
        Some(cmd)
    };

    let prefer_desktop = trimmed.contains('.');
    let resolved = if prefer_desktop {
        lookup_desktop_exec(trimmed)
            .and_then(&validate_resolved)
            .or_else(|| {
                search_path(trimmed)
                    .map(|p| ResolvedLaunchCommand {
                        program: p,
                        args: Vec::new(),
                    })
                    .and_then(&validate_resolved)
            })
    } else {
        search_path(trimmed)
            .map(|p| ResolvedLaunchCommand {
                program: p,
                args: Vec::new(),
            })
            .and_then(&validate_resolved)
            .or_else(|| lookup_desktop_exec(trimmed).and_then(&validate_resolved))
    }
    .ok_or_else(|| {
        HelperError::rpc(
            JSONRPC_INVALID_PARAMS,
            format!("Application '{trimmed}' was not found on PATH or desktop entries."),
        )
    })?;

    if is_hard_denylisted_app_id(&resolved.program) {
        return Err(HelperError::cua(
            DesktopCuaErrorCode::AppDenylisted,
            "Resolved application is blocked by the immutable desktop CUA security denylist.",
        )
        .with_app_id(&resolved.program));
    }

    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_app(
        app_id: &str,
        exe: Option<&str>,
        bundle: Option<&str>,
    ) -> DesktopCuaVerifiedAppIdentity {
        DesktopCuaVerifiedAppIdentity {
            app_id: app_id.to_string(),
            pid: 4242,
            process_start_time_ms: Some(1_766_653_200_000),
            bundle_id: bundle.map(ToOwned::to_owned),
            executable_path: exe.map(ToOwned::to_owned),
            package_family_name: None,
            signing_team_id: None,
            code_sign_valid: None,
            elevated: Some(false),
            sensitive_category: None,
        }
    }

    #[test]
    fn hard_denylist_blocks_linux_password_managers_and_auth_agents() {
        let blocked = [
            "/usr/bin/keepassxc",
            "/usr/bin/seahorse",
            "/usr/bin/gnome-keyring-daemon",
            "/opt/1Password/1password",
            "/opt/Bitwarden/bitwarden",
            "/usr/bin/kwalletmanager5",
            "/usr/libexec/gcr-prompter",
            "/usr/lib/policykit-1-gnome/polkit-gnome-authentication-agent-1",
            "/usr/bin/pinentry-gnome3",
        ];

        for path in blocked {
            // Even when appId is spoofed as benign, verified executable_path catches it!
            let spoofed = sample_app("org.example.harmless", Some(path), None);
            assert!(is_hard_denylisted(&spoofed), "should deny {path}");
        }

        assert!(is_hard_denylisted_app_id("org.gnome.seahorse.Application"));
        assert!(is_hard_denylisted_app_id("org.keepassxc.KeePassXC.desktop"));
        assert!(is_hard_denylisted_app_id("1password"));
        assert!(is_hard_denylisted_app_id("bitwarden"));
        assert!(is_hard_denylisted_app_id("gnome-keyring"));
    }

    #[test]
    fn classifies_linux_sensitive_categories() {
        assert_eq!(
            classify_sensitive_category(&sample_app(
                "gnome-terminal-server",
                Some("/usr/libexec/gnome-terminal-server"),
                None
            )),
            DesktopCuaSensitiveCategory::Terminal
        );
        assert_eq!(
            classify_sensitive_category(&sample_app(
                "google-chrome",
                Some("/opt/google/chrome/chrome"),
                None
            )),
            DesktopCuaSensitiveCategory::Browser
        );
        assert_eq!(
            classify_sensitive_category(&sample_app(
                "org.gnome.Settings",
                Some("/usr/bin/gnome-control-center"),
                None
            )),
            DesktopCuaSensitiveCategory::SystemSettings
        );
        assert_eq!(
            classify_sensitive_category(&sample_app(
                "org.gnome.gedit",
                Some("/usr/bin/gedit"),
                None
            )),
            DesktopCuaSensitiveCategory::None
        );
    }

    #[test]
    fn parses_desktop_entry_exec_lines_cleanly() {
        let content = r#"
[Desktop Entry]
Name=Text Editor
Exec="/usr/bin/gedit" --new-window %U
Type=Application

[Desktop Action new-window]
Exec=gedit --standalone
"#;
        let exec = extract_desktop_entry_exec(content).unwrap();
        assert_eq!(exec, "\"/usr/bin/gedit\" --new-window %U");
        let parsed = parse_desktop_exec(&exec).unwrap();
        assert_eq!(parsed.program, "/usr/bin/gedit");
        assert_eq!(parsed.args, vec!["--new-window"]);
    }
}
