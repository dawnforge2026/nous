import AppIntents
import NousCore
import SwiftUI

/// Bridges the running SwiftUI `MultiHubStore` with Apple `AppIntents` (Siri, Shortcuts,
/// Spotlight, and the iPhone Action Button). When an intent runs in the background without an
/// active scene, creates a transient `MultiHubStore` and tears down its transport cleanly after use.
@MainActor
final class NousAppCoordinator {
    static let shared = NousAppCoordinator()
    private(set) weak var attachedStore: MultiHubStore?
    private var deferredDeepLinkURL: URL?

    func attach(store: MultiHubStore) {
        self.attachedStore = store
        if let pending = deferredDeepLinkURL {
            deferredDeepLinkURL = nil
            Task { await store.handleDeepLink(pending) }
        }
    }

    func openDeepLink(_ url: URL) async {
        if let live = attachedStore {
            await live.handleDeepLink(url)
        } else {
            deferredDeepLinkURL = url
        }
    }

    func withStore<T: Sendable>(_ operation: @MainActor (MultiHubStore) async -> T) async -> T {
        if let live = attachedStore {
            return await operation(live)
        }
        let transient = MultiHubStore()
        let result = await operation(transient)
        await transient.disconnectActiveHub()
        return result
    }
}

// MARK: - 1. Ask Nous Intent (Siri / Shortcuts Direct Task Dispatch)

struct AskNousIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask Nous"
    static let description = IntentDescription(
        "Dispatch a task directly to an AI agent on your active Nous Hub.",
        categoryName: "Agents"
    )
    static let openAppWhenRun: Bool = false

    @Parameter(
        title: "Prompt",
        description: "The task or question to send to Nous.",
        requestValueDialog: IntentDialog("What would you like Nous to do?")
    )
    var prompt: String

    @Parameter(
        title: "Bot Name",
        description: "Optional Bot name or slug (e.g. Architect, Ops). Defaults to hotword routing or your primary Bot."
    )
    var botName: String?

    static var parameterSummary: some ParameterSummary {
        When(\.$botName, .hasAnyValue) {
            Summary("Ask \(\.$botName) to \(\.$prompt)")
        } otherwise: {
            Summary("Ask Nous to \(\.$prompt)")
        }
    }

    func perform() async throws -> some IntentResult & ProvidesDialog & ShowsSnippetView {
        let isChinese = AppLocale.resolve() == .zhHans
        let outcome = await NousAppCoordinator.shared.withStore { store in
            await store.dispatchFromIntent(prompt: prompt, botName: botName)
        }

        switch outcome {
        case .dispatched(let hubName, let botName, _, let dispatchedPrompt):
            let dialogText = isChinese
                ? "已派发给 \(hubName) 上的 \(botName)。"
                : "Dispatched to \(botName) on \(hubName)."
            return .result(
                dialog: IntentDialog(stringLiteral: dialogText),
                view: AskNousSnippetView(
                    statusTitle: isChinese ? "任务已派发" : "Task Dispatched",
                    hubName: hubName,
                    botName: botName,
                    promptPreview: String(dispatchedPrompt.prefix(120)),
                    isError: false
                )
            )

        case .noHubPaired:
            let dialogText = isChinese
                ? "尚未配对 Nous Hub，请先打开 Nous 扫码配对。"
                : "No Nous Hub is paired yet. Open Nous to pair your Hub via QR code."
            return .result(
                dialog: IntentDialog(stringLiteral: dialogText),
                view: AskNousSnippetView(
                    statusTitle: isChinese ? "未配对 Hub" : "No Hub Paired",
                    hubName: "Nous",
                    botName: nil,
                    promptPreview: dialogText,
                    isError: true
                )
            )

        case .emptyPrompt:
            let dialogText = isChinese
                ? "请提供要发送给 Nous 的任务内容。"
                : "Please provide a task prompt for Nous."
            return .result(
                dialog: IntentDialog(stringLiteral: dialogText),
                view: AskNousSnippetView(
                    statusTitle: isChinese ? "缺少任务内容" : "Empty Prompt",
                    hubName: "Nous",
                    botName: nil,
                    promptPreview: dialogText,
                    isError: true
                )
            )

        case .hubOffline(let hubName):
            let dialogText = isChinese
                ? "\(hubName) 当前离线，无法派发任务。请稍后打开 Nous 重试。"
                : "\(hubName) is currently offline. Open Nous when back on LAN or E2EE Relay."
            return .result(
                dialog: IntentDialog(stringLiteral: dialogText),
                view: AskNousSnippetView(
                    statusTitle: isChinese ? "Hub 离线" : "Hub Offline",
                    hubName: hubName,
                    botName: nil,
                    promptPreview: dialogText,
                    isError: true
                )
            )

        case .noBotAvailable(let hubName):
            let dialogText = isChinese
                ? "\(hubName) 上暂无可用智能体。"
                : "No Bot is currently available on \(hubName)."
            return .result(
                dialog: IntentDialog(stringLiteral: dialogText),
                view: AskNousSnippetView(
                    statusTitle: isChinese ? "无可用智能体" : "No Bot Available",
                    hubName: hubName,
                    botName: nil,
                    promptPreview: dialogText,
                    isError: true
                )
            )

        case .failed(let hubName, let message):
            let dialogText = isChinese
                ? "派发失败：\(message)"
                : "Dispatch failed on \(hubName): \(message)"
            return .result(
                dialog: IntentDialog(stringLiteral: dialogText),
                view: AskNousSnippetView(
                    statusTitle: isChinese ? "派发失败" : "Dispatch Failed",
                    hubName: hubName,
                    botName: nil,
                    promptPreview: String(message.prefix(120)),
                    isError: true
                )
            )
        }
    }
}

// MARK: - 2. Check Nous Inbox Intent (Privacy-Safe Pending Approvals & Decisions Summary)

struct CheckNousInboxIntent: AppIntent {
    static let title: LocalizedStringResource = "Check Nous Inbox"
    static let description = IntentDescription(
        "Check pending L2 approvals, decision cards, and failed jobs on your active Nous Hub without exposing sensitive details.",
        categoryName: "Inbox"
    )
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog & ShowsSnippetView {
        let isChinese = AppLocale.resolve() == .zhHans
        let outcome = await NousAppCoordinator.shared.withStore { store in
            await store.fetchInboxForIntent()
        }

        switch outcome {
        case .noHubPaired:
            let text = isChinese
                ? "尚未配对 Nous Hub，请打开 Nous 完成扫码配对。"
                : "No Nous Hub is paired yet. Open Nous to pair your Hub."
            return .result(
                dialog: IntentDialog(stringLiteral: text),
                view: InboxSummarySnippetView(
                    hubName: "Nous",
                    counts: nil,
                    summaryText: text,
                    fromCache: false,
                    isChinese: isChinese
                )
            )

        case .offlineNoCache(let hubName):
            let text = isChinese
                ? "\(hubName) 当前离线，且本地暂无缓存快照。"
                : "\(hubName) is offline and no cached snapshot is available."
            return .result(
                dialog: IntentDialog(stringLiteral: text),
                view: InboxSummarySnippetView(
                    hubName: hubName,
                    counts: nil,
                    summaryText: text,
                    fromCache: true,
                    isChinese: isChinese
                )
            )

        case .ready(let hubName, let inbox, let fromCache):
            let counts = NousInboxSummaryFormatter.Counts(inbox: inbox)
            let summary = NousInboxSummaryFormatter.format(
                hubName: hubName,
                inbox: inbox,
                isChinese: isChinese,
                fromCache: fromCache
            )
            return .result(
                dialog: IntentDialog(stringLiteral: summary),
                view: InboxSummarySnippetView(
                    hubName: hubName,
                    counts: counts,
                    summaryText: summary,
                    fromCache: fromCache,
                    isChinese: isChinese
                )
            )
        }
    }
}

// MARK: - 3. Open Nous Voice Dispatch Intent (iPhone Action Button Ready)

struct OpenNousVoiceDispatchIntent: AppIntent {
    static let title: LocalizedStringResource = "Nous Voice Dispatch"
    static let description = IntentDescription(
        "Launch Nous straight into on-device Voice Dispatch. Ideal for the iPhone Action Button.",
        categoryName: "Voice"
    )
    static let openAppWhenRun: Bool = true

    @Parameter(
        title: "Bot Name",
        description: "Optional Bot to pre-select for Voice Dispatch."
    )
    var botName: String?

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let isChinese = AppLocale.resolve() == .zhHans
        let url = NousDeepLink.voiceURL(bot: botName)
        await NousAppCoordinator.shared.openDeepLink(url)
        let dialogText = isChinese
            ? "正在打开 Nous 语音派单。"
            : "Opening Nous Voice Dispatch."
        return .result(dialog: IntentDialog(stringLiteral: dialogText))
    }
}

// MARK: - AppShortcutsProvider (Siri, Shortcuts, Spotlight & Action Button)

struct NousShortcutsProvider: AppShortcutsProvider {
    static let shortcutTileColor: ShortcutTileColor = .blue

    @AppShortcutsBuilder
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: AskNousIntent(),
            phrases: [
                "Ask \(.applicationName)",
                "Send a task to \(.applicationName)",
                "给 \(.applicationName) 派活",
                "让 \(.applicationName) 处理任务",
            ],
            shortTitle: "Ask Nous",
            systemImageName: "paperplane.fill"
        )

        AppShortcut(
            intent: CheckNousInboxIntent(),
            phrases: [
                "Check \(.applicationName) inbox",
                "What needs me in \(.applicationName)",
                "查看 \(.applicationName) 待处理",
                "检查 \(.applicationName) 审批",
            ],
            shortTitle: "Check Inbox",
            systemImageName: "tray.badge.fill"
        )

        AppShortcut(
            intent: OpenNousVoiceDispatchIntent(),
            phrases: [
                "\(.applicationName) voice dispatch",
                "Talk to \(.applicationName)",
                "打开 \(.applicationName) 语音派单",
                "语音联系 \(.applicationName)",
            ],
            shortTitle: "Voice Dispatch",
            systemImageName: "mic.fill"
        )
    }
}

// MARK: - Calm Precision Intent Snippet Views

private struct AskNousSnippetView: View {
    let statusTitle: String
    let hubName: String
    let botName: String?
    let promptPreview: String
    let isError: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                PrismFacetMark(size: 30, showTileBackground: true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(statusTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(isError ? NousTheme.danger : NousTheme.inkPrimary)
                    HStack(spacing: 5) {
                        Text(hubName)
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                        if let botName {
                            Text("·")
                                .foregroundStyle(NousTheme.inkTertiary)
                            Text(botName)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                        }
                    }
                }
                Spacer()
                Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                    .foregroundStyle(isError ? NousTheme.warn : NousTheme.ok)
            }

            Text(promptPreview)
                .font(.footnote)
                .foregroundStyle(NousTheme.inkSecondary)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(14)
    }
}

private struct InboxSummarySnippetView: View {
    let hubName: String
    let counts: NousInboxSummaryFormatter.Counts?
    let summaryText: String
    let fromCache: Bool
    let isChinese: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                PrismFacetMark(size: 30, showTileBackground: true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(hubName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(fromCache
                         ? (isChinese ? "离线缓存快照" : "Cached Snapshot")
                         : (isChinese ? "实时状态" : "Live Status"))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                Spacer()
                if let counts {
                    Text(counts.actionableTotal == 0
                         ? (isChinese ? "已清空" : "Clear")
                         : "\(counts.actionableTotal)")
                        .font(.caption.monospacedDigit().weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(
                            counts.hardL2Count > 0
                                ? NousTheme.dangerButtonFill
                                : (counts.actionableTotal > 0 ? NousTheme.warnButtonBg : NousTheme.okButtonBg),
                            in: Capsule()
                        )
                }
            }

            if let counts {
                HStack(spacing: 8) {
                    countChip(
                        value: counts.totalApprovals,
                        label: isChinese ? "审批" : "Approvals",
                        tint: counts.hardL2Count > 0 ? NousTheme.danger : NousTheme.warn
                    )
                    countChip(
                        value: counts.decisionCount,
                        label: isChinese ? "决策" : "Decisions",
                        tint: NousTheme.accent
                    )
                    countChip(
                        value: counts.failedJobCount,
                        label: isChinese ? "失败" : "Failed",
                        tint: NousTheme.danger
                    )
                }
            }

            Text(summaryText)
                .font(.caption)
                .foregroundStyle(NousTheme.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(14)
    }

    private func countChip(value: Int, label: String, tint: Color) -> some View {
        VStack(spacing: 2) {
            Text("\(value)")
                .font(.headline.monospacedDigit().weight(.bold))
                .foregroundStyle(value > 0 ? tint : NousTheme.inkTertiary)
            Text(label)
                .font(.caption2)
                .foregroundStyle(NousTheme.inkSecondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
        .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}
