import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Full-width left-aligned Calm Precision structured card for Hub-injected synthetic system turns
/// (Scheduled Wakeup, Lifecycle Report, Decision Answered, Browser Takeover, External Delegation,
/// Batch Override, and Cron/System catch-all), matching `apps/web/src/components/conversation/SystemEventCard.tsx`.
struct SystemEventCardView: View {
    let envelope: SystemTurnEnvelope
    var turnIndex: Int? = nil
    var createdAtMs: Int64? = nil
    var store: MultiHubStore? = nil

    @State private var copied = false

    private var railColor: Color {
        switch envelope {
        case .scheduledWakeup:
            return NousTheme.wakeup
        case .lifecycleReport(let env):
            return lifecycleAccentColor(env)
        case .decisionAnswered:
            return NousTheme.ok
        case .browserTakeover(let env):
            return env.outcome == .completed ? NousTheme.ok : NousTheme.warn
        case .externalDelegation:
            return NousTheme.accent
        case .batchOverride:
            return NousTheme.warn
        case .genericSystem(let env):
            return env.category == .cron ? NousTheme.wakeup : NousTheme.accent
        }
    }

    private var copyPayload: String {
        switch envelope {
        case .scheduledWakeup(let e):
            return e.promptBody.isEmpty ? e.rawText : e.promptBody
        case .decisionAnswered(let e):
            var lines: [String] = [e.title]
            if !e.question.isEmpty { lines.append(e.question) }
            lines.append(contentsOf: e.selectedOptions.map { "- \($0.label)" })
            if let custom = e.customAnswer { lines.append(custom) }
            return lines.joined(separator: "\n")
        default:
            return envelope.rawText
        }
    }

    var body: some View {
        HStack(spacing: 0) {
            Rectangle()
                .fill(railColor)
                .frame(width: 3)

            VStack(alignment: .leading, spacing: 9) {
                switch envelope {
                case .scheduledWakeup(let env):
                    ScheduledWakeupCardBody(env: env, store: store)
                case .lifecycleReport(let env):
                    LifecycleReportCardBody(env: env, accentColor: railColor, store: store)
                case .decisionAnswered(let env):
                    DecisionAnsweredCardBody(env: env)
                case .browserTakeover(let env):
                    BrowserTakeoverCardBody(env: env)
                case .externalDelegation(let env):
                    ExternalDelegationCardBody(env: env, store: store)
                case .batchOverride(let env):
                    BatchOverrideCardBody(env: env)
                case .genericSystem(let env):
                    GenericSystemCardBody(env: env, store: store)
                }

                footerView
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(NousTheme.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("system-event-card")
    }

    private var footerView: some View {
        HStack(spacing: 8) {
            Spacer()
            if let turnIndex, turnIndex > 0 {
                Text(L10n.t("Turn \(turnIndex)", "第 \(turnIndex) 轮"))
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkTertiary)
            }
            if let createdAtMs, createdAtMs > 0 {
                Text(Self.formatClockTime(epochMs: createdAtMs))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(NousTheme.inkTertiary)
            }
            Button {
                Haptics.light()
                #if canImport(UIKit)
                UIPasteboard.general.string = copyPayload
                #endif
                copied = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(copied ? NousTheme.ok : NousTheme.inkTertiary)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 3)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Copy system event", "复制系统事件"))
        }
        .padding(.top, 2)
    }

    private func lifecycleAccentColor(_ env: LifecycleReportEnvelope) -> Color {
        let status = env.status.lowercased()
        if status == "rolled_back" { return NousTheme.warn }
        if status == "failed" || status == "error" || status == "timeout" { return NousTheme.danger }
        if status == "succeeded" || status == "ok" || env.action.lowercased() == "restart" || env.action.lowercased() == "upgrade" {
            return NousTheme.ok
        }
        return NousTheme.accent
    }

    @MainActor
    private static let clockTimeFormatter: DateFormatter = {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.dateFormat = "HH:mm:ss"
        return fmt
    }()

    @MainActor
    private static func formatClockTime(epochMs: Int64) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(epochMs) / 1000)
        return clockTimeFormatter.string(from: date)
    }
}

// MARK: - Compact Metadata Pill

struct SystemCardMetaPill: View {
    let text: String
    var icon: String? = nil
    var tint: Color = NousTheme.inkSecondary
    var background: Color = NousTheme.surfaceSubtle
    var isMonospaced: Bool = false

    var body: some View {
        HStack(spacing: 4) {
            if let icon {
                Image(systemName: icon)
                    .font(.system(size: 10, weight: .semibold))
            }
            Text(text)
                .font(isMonospaced ? .caption2.monospaced().weight(.medium) : .caption2.weight(.semibold))
                .lineLimit(1)
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(background, in: Capsule())
    }
}

// MARK: - 1. Scheduled Wakeup Body

private struct ScheduledWakeupCardBody: View {
    let env: ScheduledWakeupEnvelope
    var store: MultiHubStore?

    @State private var promptExpanded = false
    @State private var rawMetaOpen = false

    private var estimatedVisualLines: Int {
        let lines = env.promptBody.components(separatedBy: "\n")
        return lines.reduce(0) { acc, line in
            acc + max(1, Int(ceil(Double(max(1, line.count)) / 42.0)))
        }
    }

    private var isLongPrompt: Bool {
        estimatedVisualLines > 4
    }

    private var scheduledDisplay: String {
        SystemTurnEnvelopeParser.formatIsoToLocalDisplay(env.scheduledAt)
    }

    private var firedDisplay: String {
        SystemTurnEnvelopeParser.formatIsoToLocalDisplay(env.firedAt)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "bell.badge.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.wakeup)
                SystemCardMetaPill(
                    text: L10n.t("Scheduled Wakeup", "定时唤醒"),
                    tint: NousTheme.wakeup,
                    background: NousTheme.wakeup.opacity(0.14)
                )
                Text(env.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(2)
            }

            if !scheduledDisplay.isEmpty || !firedDisplay.isEmpty {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) { timestampPills }
                    VStack(alignment: .leading, spacing: 4) { timestampPills }
                }
            }

            if !env.promptBody.isEmpty {
                if isLongPrompt {
                    DisclosureGroup(isExpanded: $promptExpanded) {
                        MarkdownContentView(text: env.promptBody, store: store, density: .compact)
                            .equatable()
                            .padding(.top, 6)
                    } label: {
                        if !promptExpanded {
                            Text(env.promptBody)
                                .font(.footnote)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(3)
                                .multilineTextAlignment(.leading)
                        } else {
                            Text(L10n.t("Task Prompt", "任务指令"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                    }
                    .tint(NousTheme.wakeup)
                } else {
                    MarkdownContentView(text: env.promptBody, store: store, density: .compact)
                        .equatable()
                }
            }

            DisclosureGroup(isExpanded: $rawMetaOpen) {
                Text(metadataSummary)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkSecondary)
                    .textSelection(.enabled)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .padding(.top, 4)
            } label: {
                Text(L10n.t("Raw Metadata", "查看原始元数据"))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(NousTheme.inkTertiary)
            }
            .tint(NousTheme.inkTertiary)
        }
    }

    @ViewBuilder
    private var timestampPills: some View {
        if !scheduledDisplay.isEmpty {
            SystemCardMetaPill(
                text: L10n.t("Scheduled \(scheduledDisplay)", "计划 \(scheduledDisplay)"),
                icon: "clock",
                isMonospaced: true
            )
        }
        if !firedDisplay.isEmpty {
            SystemCardMetaPill(
                text: L10n.t("Fired \(firedDisplay)", "触发 \(firedDisplay)"),
                isMonospaced: true
            )
        }
    }

    private var metadataSummary: String {
        var lines: [String] = []
        if !env.id.isEmpty { lines.append("id: \(env.id)") }
        if let s = env.scheduledAt { lines.append("scheduledAt: \(s)") }
        if let f = env.firedAt { lines.append("firedAt: \(f)") }
        return lines.isEmpty ? env.rawText : lines.joined(separator: "\n")
    }
}

// MARK: - 2. Lifecycle Report Body

private struct LifecycleReportCardBody: View {
    let env: LifecycleReportEnvelope
    let accentColor: Color
    var store: MultiHubStore?

    @State private var detailsOpen = false

    private var headerMeta: (title: String, statusLabel: String, icon: String) {
        let status = env.status.lowercased()
        let action = env.action.lowercased()
        if status == "rolled_back" {
            return (L10n.t("Upgrade Rolled Back", "系统升级已回滚"), L10n.t("Rolled Back", "已自动回滚"), "arrow.uturn.backward.circle.fill")
        }
        if status == "failed" || status == "error" || status == "timeout" {
            return (L10n.t("Lifecycle Error", "系统运维异常"), L10n.t("Failed", "执行异常"), "exclamationmark.triangle.fill")
        }
        if action == "restart" {
            return (L10n.t("Restart Complete", "系统自重启完成"), L10n.t("Online", "已恢复在线"), "arrow.clockwise.circle.fill")
        }
        if action == "upgrade" || action == "update" {
            return (L10n.t("Upgrade Complete", "系统自升级完成"), L10n.t("Succeeded", "升级成功"), "checkmark.shield.fill")
        }
        return (L10n.t("Lifecycle Report", "系统运维回执"), env.status, "checkmark.shield.fill")
    }

    private var versionText: String? {
        if let from = env.fromVersion, let to = env.toVersion {
            return from == to ? to : "\(from) → \(to)"
        }
        return env.toVersion ?? env.fromVersion
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: headerMeta.icon)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(accentColor)
                Text(headerMeta.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                SystemCardMetaPill(
                    text: headerMeta.statusLabel,
                    tint: accentColor,
                    background: accentColor.opacity(0.14)
                )
            }

            FlowPillLayout(spacing: 6) {
                if let profile = env.profile {
                    SystemCardMetaPill(text: "Profile: \(profile)", isMonospaced: true)
                }
                if let version = versionText {
                    SystemCardMetaPill(text: L10n.t("v \(version)", "版本 \(version)"), isMonospaced: true)
                }
                if let ref = env.ref {
                    SystemCardMetaPill(text: "Ref: \(ref)", isMonospaced: true)
                }
                if let online = env.onlineNodesCount, let total = env.totalNodesCount {
                    SystemCardMetaPill(text: L10n.t("Nodes \(online)/\(total)", "在线节点 \(online)/\(total)"), isMonospaced: true)
                }
                if let rb = env.rollback {
                    let isNone = rb.lowercased() == "none"
                    SystemCardMetaPill(
                        text: L10n.t("Rollback: \(isNone ? "None" : rb)", "回滚: \(isNone ? "无" : rb)"),
                        tint: isNone ? NousTheme.inkSecondary : NousTheme.warn,
                        background: isNone ? NousTheme.surfaceSubtle : NousTheme.warn.opacity(0.14)
                    )
                }
            }

            if let summary = env.summaryBody, !summary.isEmpty {
                MarkdownContentView(text: summary, store: store, density: .compact)
                    .equatable()
            }

            DisclosureGroup(isExpanded: $detailsOpen) {
                VStack(alignment: .leading, spacing: 6) {
                    if !env.nodes.isEmpty {
                        Text(env.nodes.joined(separator: "\n"))
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkSecondary)
                            .textSelection(.enabled)
                            .padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    if let log = env.rawLog, !log.isEmpty {
                        ScrollView(.horizontal, showsIndicators: true) {
                            Text(log)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NousTheme.inkSecondary)
                                .textSelection(.enabled)
                                .padding(8)
                        }
                        .background(NousTheme.codeBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    Text(env.rawText)
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkTertiary)
                        .textSelection(.enabled)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .padding(.top, 5)
            } label: {
                Text(L10n.t("Execution Log & Raw Payload", "查看执行日志与原始回执"))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(NousTheme.inkTertiary)
            }
            .tint(NousTheme.inkTertiary)
        }
    }
}

// MARK: - 3. Decision Answered Body

private struct DecisionAnsweredCardBody: View {
    let env: DecisionAnsweredEnvelope

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 6) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.ok)
                SystemCardMetaPill(
                    text: L10n.t("Decision Confirmed", "已完成决策"),
                    tint: NousTheme.ok,
                    background: NousTheme.ok.opacity(0.14)
                )
                .fixedSize()
                Spacer(minLength: 4)
                if let by = env.answeredBy, !by.isEmpty {
                    SystemCardMetaPill(text: L10n.t("By \(by)", "决策人: \(by)"))
                        .fixedSize()
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if !env.title.isEmpty {
                Text(env.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            if !env.question.isEmpty {
                Text(env.question)
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            if !env.selectedOptions.isEmpty {
                FlowPillLayout(spacing: 6) {
                    ForEach(env.selectedOptions) { opt in
                        SystemCardMetaPill(
                            text: opt.label,
                            icon: "checkmark",
                            tint: NousTheme.accent,
                            background: NousTheme.accentSoft
                        )
                    }
                }
            }

            if let custom = env.customAnswer, !custom.isEmpty {
                Text(custom)
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.inkPrimary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(NousTheme.hairline, lineWidth: 1)
                    )
                    .textSelection(.enabled)
            }
        }
    }
}

// MARK: - 4. Browser Takeover Body

private struct BrowserTakeoverCardBody: View {
    let env: BrowserTakeoverEnvelope
    @State private var rawOpen = false

    private var isCompleted: Bool { env.outcome == .completed }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: isCompleted ? "globe" : "hand.raised.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isCompleted ? NousTheme.ok : NousTheme.warn)
                SystemCardMetaPill(
                    text: isCompleted
                        ? L10n.t("Browser Takeover Completed", "浏览器接管已完成")
                        : L10n.t("Browser Takeover Cancelled", "浏览器接管已取消"),
                    tint: isCompleted ? NousTheme.ok : NousTheme.warn,
                    background: (isCompleted ? NousTheme.ok : NousTheme.warn).opacity(0.14)
                )
            }

            FlowPillLayout(spacing: 6) {
                if !env.node.isEmpty {
                    SystemCardMetaPill(text: "Node: \(env.node)", isMonospaced: true)
                }
                if !env.profile.isEmpty {
                    SystemCardMetaPill(text: "Profile: \(env.profile)", isMonospaced: true)
                }
                if let lease = env.lease, !lease.isEmpty {
                    let suffix = env.reacquiredLease ? L10n.t(" (reacquired)", " (自动续租)") : ""
                    SystemCardMetaPill(text: "Lease: \(lease)\(suffix)", isMonospaced: true)
                }
                if let sso = env.ssoStatus, !sso.isEmpty {
                    let healthy = sso.lowercased() == "healthy"
                    SystemCardMetaPill(
                        text: "SSO: \(sso)",
                        tint: healthy ? NousTheme.ok : NousTheme.warn,
                        background: (healthy ? NousTheme.ok : NousTheme.warn).opacity(0.14)
                    )
                }
            }

            if let urlStr = env.resolvedUrl, !urlStr.isEmpty {
                Text(L10n.t("URL: \(urlStr)", "页面地址：\(urlStr)"))
                    .font(.caption.monospaced())
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(2)
                    .textSelection(.enabled)
            }

            if let note = env.note, !note.isEmpty {
                Text(note)
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.inkPrimary)
                    .textSelection(.enabled)
            }

            DisclosureGroup(isExpanded: $rawOpen) {
                Text(env.rawPrompt)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
                    .textSelection(.enabled)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .padding(.top, 4)
            } label: {
                Text(L10n.t("Raw Prompt", "查看原始指令"))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(NousTheme.inkTertiary)
            }
            .tint(NousTheme.inkTertiary)
        }
    }
}

// MARK: - 5. External Delegation Body (Shared with ChildReportCardView)

struct ExternalDelegationCardBody: View {
    let env: ExternalDelegationEnvelope
    var store: MultiHubStore? = nil

    @Environment(\.openURL) private var openURL
    @State private var expandedInline = false

    private var primaryItem: ExternalDelegationItem? {
        env.batchItems.first
    }

    private var singlePrURL: URL? {
        guard let pr = env.prUrl, let url = URL(string: pr),
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return nil
        }
        return url
    }

    private var hasSingleMetaPills: Bool {
        (env.targetHub?.isEmpty == false)
            || ((env.stepCount ?? 0) > 0)
            || (env.branch?.isEmpty == false)
            || (singlePrURL != nil)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 6) {
                Image(systemName: "globe.americas.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
                Text(headerTitle)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(env.mode == .batch ? 2 : 1)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                if env.mode != .batch, let status = env.status ?? primaryItem?.status {
                    let badge = ChildReportStatusBadgeMeta.resolve(status)
                    SystemCardMetaPill(
                        text: badge.label,
                        tint: badge.color,
                        background: badge.color.opacity(0.14)
                    )
                    .fixedSize()
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if env.mode == .single {
                if let title = env.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                    Text(title)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                if hasSingleMetaPills {
                    FlowPillLayout(spacing: 6) {
                        if let hub = env.targetHub, !hub.isEmpty {
                            SystemCardMetaPill(text: hub)
                        }
                        if let steps = env.stepCount, steps > 0 {
                            SystemCardMetaPill(text: L10n.t("\(steps) steps", "\(steps) 步"), isMonospaced: true)
                        }
                        if let branch = env.branch, !branch.isEmpty {
                            SystemCardMetaPill(text: branch, icon: "arrow.triangle.branch", isMonospaced: true)
                        }
                        if let url = singlePrURL {
                            Button {
                                Haptics.light()
                                openURL(url)
                            } label: {
                                SystemCardMetaPill(
                                    text: L10n.t("View PR", "查看 PR"),
                                    icon: "arrow.up.right.square",
                                    tint: NousTheme.accent,
                                    background: NousTheme.accentSoft
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if let summary = env.summary, !summary.isEmpty {
                    let truncated = ChildReportParser.truncateMarkdownSafely(summary)
                    let displayed = expandedInline ? summary : truncated.preview
                    MarkdownContentView(text: displayed, store: store, density: .compact)
                        .equatable()
                    if truncated.truncated {
                        Button {
                            Haptics.selection()
                            withAnimation(.easeInOut(duration: 0.18)) {
                                expandedInline.toggle()
                            }
                        } label: {
                            Text(expandedInline ? L10n.t("Show less", "收起摘要") : L10n.t("Expand full report", "展开完整回报"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                        }
                        .buttonStyle(.plain)
                    }
                } else {
                    Text(L10n.t("External delegation status updated.", "跨 Hub 外部委派状态已更新。"))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
            } else if env.mode == .batch {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(env.batchItems) { item in
                        let st = ChildReportStatusBadgeMeta.resolve(item.status)
                        let itemPrUrl: URL? = {
                            guard let pr = item.prUrl, let url = URL(string: pr),
                                  let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
                                return nil
                            }
                            return url
                        }()
                        let hasItemPills = ((item.stepCount ?? 0) > 0)
                            || (item.branch?.isEmpty == false)
                            || (itemPrUrl != nil)

                        VStack(alignment: .leading, spacing: 6) {
                            HStack(alignment: .center, spacing: 6) {
                                Text(item.targetBot ?? L10n.t("Remote Bot", "远端 Bot"))
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                if let hub = item.targetHub, !hub.isEmpty {
                                    Text("@\(hub)")
                                        .font(.caption2)
                                        .foregroundStyle(NousTheme.inkTertiary)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                }
                                Spacer(minLength: 4)
                                SystemCardMetaPill(
                                    text: st.label,
                                    tint: st.color,
                                    background: st.color.opacity(0.14)
                                )
                                .fixedSize()
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)

                            if let title = item.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                                Text(title)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }

                            if hasItemPills {
                                FlowPillLayout(spacing: 6) {
                                    if let steps = item.stepCount, steps > 0 {
                                        SystemCardMetaPill(text: L10n.t("\(steps) steps", "\(steps) 步"), isMonospaced: true)
                                    }
                                    if let branch = item.branch, !branch.isEmpty {
                                        SystemCardMetaPill(text: branch, icon: "arrow.triangle.branch", isMonospaced: true)
                                    }
                                    if let url = itemPrUrl {
                                        Button {
                                            Haptics.light()
                                            openURL(url)
                                        } label: {
                                            SystemCardMetaPill(
                                                text: "PR",
                                                icon: "arrow.up.right.square",
                                                tint: NousTheme.accent,
                                                background: NousTheme.accentSoft
                                            )
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }

                            if let summary = item.summary, !summary.isEmpty {
                                Text(summary)
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }
                        }
                        .padding(9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(NousTheme.hairline, lineWidth: 1)
                        )
                    }
                }
            } else {
                Text(L10n.t("External delegation status updated.", "跨 Hub 外部委派状态已更新。"))
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
            }
        }
    }

    private var headerTitle: String {
        if env.mode == .batch {
            let enKeyLabel = env.batchKey.map { " \"\($0)\"" } ?? ""
            let zhKeyLabel = env.batchKey.map { "「\($0)」" } ?? ""
            let done = env.completedCount ?? 0
            let total = env.totalCount ?? env.batchItems.count
            return L10n.t(
                "External Batch\(enKeyLabel) · \(done)/\(total) done",
                "批量外部委派\(zhKeyLabel) · \(done)/\(total) 完成"
            )
        }
        let bot = env.targetBot ?? L10n.t("Remote Bot", "远端 Bot")
        return L10n.t("Cross-Hub Delegation · \(bot)", "跨 Hub 委派回报 · \(bot)")
    }
}

// MARK: - 6. Batch Override Body

struct BatchOverrideCardBody: View {
    let env: BatchOverrideEnvelope

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Image(systemName: "forward.end.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.warn)
                SystemCardMetaPill(
                    text: L10n.t("Batch Override", "批次提前汇总"),
                    tint: NousTheme.warn,
                    background: NousTheme.warn.opacity(0.14)
                )
                SystemCardMetaPill(
                    text: "\(env.completedCount)/\(env.expectedCount)",
                    isMonospaced: true
                )
                if !env.batchId.isEmpty {
                    SystemCardMetaPill(text: env.batchId, isMonospaced: true)
                }
            }

            if !env.note.isEmpty {
                Text(env.note)
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !env.remainingUncompleted.isEmpty {
                FlowPillLayout(spacing: 5) {
                    ForEach(env.remainingUncompleted, id: \.self) { rem in
                        SystemCardMetaPill(text: rem, icon: "hourglass", isMonospaced: true)
                    }
                }
            }
        }
    }
}

// MARK: - 7. Generic Cron / System Body

private struct GenericSystemCardBody: View {
    let env: GenericSystemEnvelope
    var store: MultiHubStore?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: env.category == .cron ? "clock.badge.checkmark" : "terminal")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(env.category == .cron ? NousTheme.wakeup : NousTheme.inkSecondary)
                SystemCardMetaPill(
                    text: env.category == .cron ? L10n.t("Cron Event", "定时任务触发") : L10n.t("System Event", "系统事件"),
                    tint: env.category == .cron ? NousTheme.wakeup : NousTheme.inkSecondary,
                    background: env.category == .cron ? NousTheme.wakeup.opacity(0.14) : NousTheme.surfaceSubtle
                )
                if let title = env.attributes["title"], !title.isEmpty {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                } else {
                    Text(env.tag)
                        .font(.caption.monospaced())
                        .foregroundStyle(NousTheme.inkSecondary)
                }
            }

            if !env.body.isEmpty {
                MarkdownContentView(text: env.body, store: store, density: .compact)
                    .equatable()
            }
        }
    }
}

// MARK: - Lightweight Wrapping Flow Layout for Metadata Pills (iOS 16+)

struct FlowPillLayout: Layout {
    var spacing: CGFloat = 6

    private struct PlacedItem {
        let index: Int
        let x: CGFloat
        let width: CGFloat
        let height: CGFloat
    }

    private struct Row {
        var items: [PlacedItem]
        var y: CGFloat
        var height: CGFloat
    }

    private func computeRows(
        subviews: Subviews,
        maxWidth: CGFloat,
        proposedWidth: CGFloat?
    ) -> (rows: [Row], maxRowWidth: CGFloat, totalHeight: CGFloat) {
        guard !subviews.isEmpty else {
            return ([], 0, 0)
        }

        var rows: [Row] = []
        var currentItems: [PlacedItem] = []
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var maxRowWidth: CGFloat = 0

        for (idx, subview) in subviews.enumerated() {
            let measured = subview.sizeThatFits(
                ProposedViewSize(width: proposedWidth, height: nil)
            )
            let w = min(measured.width, maxWidth)
            let h = measured.height

            if x > 0 && x + w > maxWidth + 0.5 {
                let finishedWidth = max(x - spacing, 0)
                maxRowWidth = max(maxRowWidth, finishedWidth)
                rows.append(Row(items: currentItems, y: y, height: rowHeight))
                currentItems = []
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }

            currentItems.append(PlacedItem(index: idx, x: x, width: w, height: h))
            rowHeight = max(rowHeight, h)
            x += w + spacing
        }

        if !currentItems.isEmpty {
            let finishedWidth = max(x - spacing, 0)
            maxRowWidth = max(maxRowWidth, finishedWidth)
            rows.append(Row(items: currentItems, y: y, height: rowHeight))
        }

        let totalHeight = rows.last.map { $0.y + $0.height } ?? 0
        return (rows, min(maxWidth, maxRowWidth), totalHeight)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let proposedFiniteWidth: CGFloat? = {
            guard let w = proposal.width, w.isFinite, w > 0 else { return nil }
            return w
        }()
        let maxWidth = proposedFiniteWidth ?? .infinity

        guard !subviews.isEmpty else {
            return CGSize(width: proposedFiniteWidth ?? 0, height: 0)
        }

        let layout = computeRows(
            subviews: subviews,
            maxWidth: maxWidth,
            proposedWidth: proposedFiniteWidth
        )
        return CGSize(width: proposedFiniteWidth ?? layout.maxRowWidth, height: layout.totalHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard !subviews.isEmpty else { return }
        let proposedFiniteWidth: CGFloat? = bounds.width.isFinite && bounds.width > 0 ? bounds.width : nil
        let maxWidth = proposedFiniteWidth ?? .infinity

        let layout = computeRows(
            subviews: subviews,
            maxWidth: maxWidth,
            proposedWidth: proposedFiniteWidth
        )

        for row in layout.rows {
            for item in row.items {
                let yOffset = (row.height - item.height) / 2
                subviews[item.index].place(
                    at: CGPoint(x: bounds.minX + item.x, y: bounds.minY + row.y + yOffset),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(width: item.width, height: item.height)
                )
            }
        }
    }
}
