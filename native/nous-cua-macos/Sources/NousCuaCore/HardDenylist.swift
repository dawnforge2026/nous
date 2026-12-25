import Foundation

/// Immutable security hard-denylist and sensitive application classifier.
/// Matches ONLY against OS-verified identifiers (`bundleId`, canonical `executablePath` basename,
/// `packageFamilyName`, `appId`) — NEVER against mutable window titles or display names.
public enum HardDenylist {
    public static let denylistedBundleIds: Set<String> = [
        "com.apple.keychainaccess",
        "com.apple.passwords",
        "com.apple.securityagent",
        "com.apple.coreauthui",
        "com.1password.1password",
        "com.agilebits.onepassword7",
        "com.agilebits.onepassword-osx",
        "com.bitwarden.desktop",
        "org.keepassxc.keepassxc",
        "com.dashlane.dashlanephonefinal",
        "com.dashlane.dashlane"
    ]

    public static let denylistedExecutableBasenames: Set<String> = [
        "keychain access",
        "passwords",
        "securityagent",
        "coreauthui",
        "1password",
        "1password.exe",
        "bitwarden",
        "bitwarden.exe",
        "keepassxc",
        "keepassxc.exe",
        "keepass",
        "keepass.exe",
        "dashlane",
        "dashlane.exe",
        "credentialuibroker.exe",
        "consent.exe",
        "logonui.exe"
    ]

    private static let passwordManagerIds: Set<String> = [
        "com.apple.keychainaccess",
        "com.apple.passwords",
        "com.1password.1password",
        "com.agilebits.onepassword7",
        "com.agilebits.onepassword-osx",
        "com.bitwarden.desktop",
        "org.keepassxc.keepassxc",
        "com.dashlane.dashlanephonefinal",
        "com.dashlane.dashlane",
        "keychain access",
        "passwords",
        "1password",
        "1password.exe",
        "bitwarden",
        "bitwarden.exe",
        "keepassxc",
        "keepassxc.exe",
        "keepass",
        "keepass.exe",
        "dashlane",
        "dashlane.exe"
    ]

    private static let securityAgentIds: Set<String> = [
        "com.apple.securityagent",
        "com.apple.coreauthui",
        "securityagent",
        "coreauthui",
        "credentialuibroker.exe",
        "consent.exe",
        "logonui.exe"
    ]

    private static let terminalIds: Set<String> = [
        "com.apple.terminal",
        "com.googlecode.iterm2",
        "dev.warp.warp-stable",
        "com.mitchellh.ghostty",
        "net.kovidgoyal.kitty",
        "org.alacritty",
        "com.github.wez.wezterm",
        "terminal",
        "iterm2",
        "ghostty",
        "kitty",
        "alacritty",
        "wezterm-gui"
    ]

    private static let browserIds: Set<String> = [
        "com.apple.safari",
        "com.google.chrome",
        "com.google.chrome.canary",
        "com.microsoft.edgemac",
        "org.mozilla.firefox",
        "company.thebrowser.browser",
        "com.brave.browser",
        "com.operasoftware.opera",
        "com.vivaldi.vivaldi",
        "safari",
        "google chrome",
        "microsoft edge",
        "firefox",
        "arc",
        "brave browser"
    ]

    private static let imMailIds: Set<String> = [
        "com.apple.mail",
        "com.apple.mobilesms",
        "com.microsoft.outlook",
        "com.tinyspeck.slackmacgap",
        "com.electron.lark",
        "com.larksuite.larkapp",
        "com.tencent.xinwechat",
        "ru.keepcoder.telegram",
        "com.hnc.discord",
        "mail",
        "messages",
        "slack",
        "lark",
        "feishu",
        "wechat",
        "telegram",
        "discord"
    ]

    private static let systemSettingsIds: Set<String> = [
        "com.apple.systempreferences",
        "com.apple.systemsettings",
        "system settings",
        "system preferences",
        "systemsettings.exe",
        "control.exe"
    ]

    public static func canonicalBasename(of path: String) -> String {
        let normalized = normalizeDesktopCuaAppId(path)
        guard !normalized.isEmpty else { return "" }
        if let last = normalized.split(separator: "/").last {
            return String(last)
        }
        return normalized
    }

    public static func isDenylistedAppId(_ appId: String) -> Bool {
        let normalized = normalizeDesktopCuaAppId(appId)
        guard !normalized.isEmpty else { return false }
        if denylistedBundleIds.contains(normalized) {
            return true
        }
        let base = canonicalBasename(of: normalized)
        return denylistedExecutableBasenames.contains(base)
    }

    public static func isDenylisted(_ app: VerifiedAppIdentity) -> Bool {
        if isDenylistedAppId(app.appId) {
            return true
        }
        if let bundleId = app.bundleId, isDenylistedAppId(bundleId) {
            return true
        }
        if let packageFamily = app.packageFamilyName, isDenylistedAppId(packageFamily) {
            return true
        }
        if let exePath = app.executablePath {
            let base = canonicalBasename(of: exePath)
            if denylistedExecutableBasenames.contains(base) {
                return true
            }
        }
        return false
    }

    public static func classifySensitiveCategory(_ app: VerifiedAppIdentity) -> DesktopCuaSensitiveCategory {
        var candidates: [String] = []
        candidates.append(normalizeDesktopCuaAppId(app.appId))
        if let bundleId = app.bundleId {
            candidates.append(normalizeDesktopCuaAppId(bundleId))
        }
        if let packageFamily = app.packageFamilyName {
            candidates.append(normalizeDesktopCuaAppId(packageFamily))
        }
        if let exePath = app.executablePath {
            candidates.append(canonicalBasename(of: exePath))
        }
        candidates.append(canonicalBasename(of: app.appId))

        for candidate in candidates where !candidate.isEmpty {
            if securityAgentIds.contains(candidate) { return .securityAgent }
            if passwordManagerIds.contains(candidate) { return .passwordManager }
        }
        for candidate in candidates where !candidate.isEmpty {
            if systemSettingsIds.contains(candidate) { return .systemSettings }
            if terminalIds.contains(candidate) { return .terminal }
            if browserIds.contains(candidate) { return .browser }
            if imMailIds.contains(candidate) { return .imMail }
        }
        return .none
    }
}
