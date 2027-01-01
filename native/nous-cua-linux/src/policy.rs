pub use nous_cua_core::policy::*;

use crate::protocol::{DesktopCuaErrorCode, HelperError, JSONRPC_INVALID_PARAMS};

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

    let mut cleaned = Vec::with_capacity(tokens.len());
    for (idx, tok) in tokens.into_iter().enumerate() {
        if idx > 0
            && tok.len() == 2
            && tok.starts_with('%')
            && matches!(
                tok.as_bytes()[1],
                b'f' | b'F'
                    | b'u'
                    | b'U'
                    | b'd'
                    | b'D'
                    | b'n'
                    | b'N'
                    | b'i'
                    | b'c'
                    | b'k'
                    | b'v'
                    | b'm'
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

/// Validates and resolves a Linux `launch_app` target without ever invoking a shell.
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
    use crate::protocol::{DesktopCuaSensitiveCategory, DesktopCuaVerifiedAppIdentity};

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
