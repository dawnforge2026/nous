import Foundation
import NousCore

enum AppLocale: String, Sendable, Equatable {
    case en
    case zhHans = "zh-Hans"

    static func resolve(arguments: [String] = ProcessInfo.processInfo.arguments) -> AppLocale {
        if let idx = arguments.firstIndex(of: "-nous-locale"), idx + 1 < arguments.count {
            let arg = arguments[idx + 1].lowercased()
            if arg.hasPrefix("zh") { return .zhHans }
            if arg.hasPrefix("en") { return .en }
        }
        if let preferred = Locale.preferredLanguages.first?.lowercased(), preferred.hasPrefix("zh") {
            return .zhHans
        }
        return .en
    }
}

/// Unified, zero-mixed-language localization helper supporting `en` and `zh-Hans` cleanly.
/// Honors `-nous-locale <zh-Hans|en>` launch argument for deterministic visual inspection.
@MainActor
enum L10n {
    static var current: AppLocale = AppLocale.resolve()

    static var isChinese: Bool {
        current == .zhHans
    }

    static func t(_ en: String, _ zh: String) -> String {
        isChinese ? zh : en
    }

    // MARK: - Domain Labels

    static func tabNeedsYou() -> String { t("Needs You", "待处理") }
    static func tabSessions() -> String { t("Sessions", "会话") }
    static func tabFleet() -> String { t("Fleet", "军团") }

    static func connectionBadge(_ badge: ConnectionBadge) -> String {
        switch badge {
        case .directLan: return t("Direct LAN", "局域网直连")
        case .directVpn: return t("Direct VPN", "VPN 直连")
        case .e2eeRelay: return t("E2EE Relay", "端到端中继")
        case .connecting: return t("Connecting", "连接中")
        case .offline: return t("Offline", "已离线")
        }
    }

    static func sessionState(_ state: SessionDerivedState) -> String {
        switch state {
        case .running: return t("Running", "运行中")
        case .needsYou: return t("Needs You", "待确认")
        case .waitingWakeup: return t("Wakeup", "待唤醒")
        case .waitingDelegation: return t("Delegating", "协作中")
        case .idle: return t("Idle", "空闲")
        case .error: return t("Error", "异常")
        case .closed: return t("Closed", "已关闭")
        }
    }

    static func networkBoundary(_ boundary: NetworkBoundary) -> String {
        switch boundary {
        case .intranetOnly: return t("Intranet Only", "仅限内网")
        case .localOnly: return t("Local Only", "仅限本机")
        case .lan: return t("LAN Direct", "局域网直连")
        case .lanWithRelay: return t("LAN + E2EE Relay", "局域网 + 端到端中继")
        }
    }

    static func storagePolicy(_ policy: StoragePolicy) -> String {
        switch policy {
        case .ephemeralEncrypted:
            return t("Encrypted Cache · No iCloud", "本地加密缓存 · 不同步 iCloud")
        case .memoryOnly:
            return t("Memory Only · Zero Disk", "仅存内存 · 零落盘")
        }
    }

    static func pushEvent(_ kind: MobilePushEventKind) -> String {
        switch kind {
        case .turnCompleted: return t("Turn Completed", "任务完成")
        case .turnFailed: return t("Turn Failed", "任务失败")
        case .approvalReq: return t("L2 Approval Needed", "需要 L2 审批")
        case .decisionRequested: return t("Decision Card", "决策卡片")
        case .anomalyCritical: return t("Critical Anomaly", "严重异常告警")
        case .browserTakeoverReq: return t("Browser Takeover", "浏览器接管请求")
        case .terminalAttentionOpened: return t("Terminal Attention", "终端待关注")
        }
    }

    static func appearance(_ mode: AppAppearanceMode) -> String {
        switch mode {
        case .system: return t("System", "跟随系统")
        case .light: return t("Light", "浅色")
        case .dark: return t("Dark", "深色")
        }
    }

    static func workstreamPhase(_ phase: String) -> String {
        switch phase {
        case "planning": return t("Planning", "规划中")
        case "in_progress": return t("In Progress", "进行中")
        case "verifying": return t("Verifying", "验证中")
        case "ready_to_archive": return t("Ready to Archive", "待归档")
        default: return phase
        }
    }

    static func effortLevel(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "", "default", "auto": return t("Default", "默认")
        case "off", "none": return t("Off", "关闭")
        case "minimal": return t("Minimal", "极简")
        case "low": return t("Low", "低")
        case "medium": return t("Medium", "中")
        case "high": return t("High", "高")
        case "xhigh": return t("Extra High", "超高")
        case "max": return t("Max", "极高")
        default: return raw
        }
    }

    static func permissionMode(_ mode: SessionPermissionMode) -> String {
        switch mode {
        case .fullAccess: return t("Full Access", "完全访问")
        case .autoEdit: return t("Auto Edit", "自动编辑")
        case .ask: return t("Ask", "每次询问")
        case .readOnly: return t("Read Only", "只读")
        }
    }

    static func permissionModeDescription(_ mode: SessionPermissionMode) -> String {
        switch mode {
        case .fullAccess:
            return t("Default · Full harness access with Hub redlines", "默认 · 完整代理权限，仅保留 Hub 红线")
        case .autoEdit:
            return t("Auto-allow reads & edits; ask on shell exec", "自动允许读写文件，执行命令时询问")
        case .ask:
            return t("Allow reads; ask on edits & shell exec", "自动允许只读检查，编辑与执行时询问")
        case .readOnly:
            return t("Strict read-only inspection only", "严格只读，禁止修改文件与执行写入")
        }
    }

    static func approvalDecision(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "allow_once": return t("Confirmed Once", "已单次确认")
        case "allow_session", "allow_tree": return t("Allowed for Session", "已本会话放行")
        case "reject", "rejected", "deny", "denied": return t("Rejected", "已拒绝")
        case "expired", "timeout": return t("Expired", "已过期")
        default: return raw
        }
    }

    static func subagentStatus(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "running", "working", "in_progress", "pending": return t("Running", "执行中")
        case "completed", "succeeded", "success", "done", "ok": return t("Completed", "已完成")
        case "failed", "error", "timeout": return t("Failed", "失败")
        case "cancelled", "canceled": return t("Cancelled", "已中止")
        default: return raw
        }
    }

    private static let shortDateFormatter: DateFormatter = {
        let fmt = DateFormatter()
        fmt.dateStyle = .short
        fmt.timeStyle = .none
        return fmt
    }()

    static func relativeTime(fromMs epochMs: Int64, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> String {
        guard epochMs > 0 else { return "" }
        let diffSec = max(0, Int((nowMs - epochMs) / 1000))
        if diffSec < 45 {
            return t("just now", "刚刚")
        }
        let mins = diffSec / 60
        if mins < 60 {
            return isChinese ? "\(mins)分钟前" : "\(mins)m ago"
        }
        let hours = mins / 60
        if hours < 24 {
            return isChinese ? "\(hours)小时前" : "\(hours)h ago"
        }
        let days = hours / 24
        if days < 30 {
            return isChinese ? "\(days)天前" : "\(days)d ago"
        }
        let date = Date(timeIntervalSince1970: TimeInterval(epochMs) / 1000)
        return shortDateFormatter.string(from: date)
    }
}
