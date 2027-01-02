import AppIntents
import ImageIO
import NousCore
import SwiftUI
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif

/// Bridges the running SwiftUI `MultiHubStore` with Apple `AppIntents` (Siri, Shortcuts,
/// Spotlight, Back Tap, and the iPhone Action Button). When an intent runs in the background
/// without an active scene, creates a transient `MultiHubStore` and tears down its transport cleanly.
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

// MARK: - AppEnum for Quick Forward Actions

enum QuickForwardActionAppEnum: String, AppEnum, Sendable {
    case quickSummary = "quick_summary"
    case deepDive = "deep_dive"
    case devilsAdvocate = "devils_advocate"
    case saveOnly = "save_only"
    case raw = "raw"

    static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Forward Action")

    static let caseDisplayRepresentations: [QuickForwardActionAppEnum: DisplayRepresentation] = [
        .quickSummary: DisplayRepresentation(
            title: "Quick Summary",
            subtitle: "3-line TL;DR + confidence + blindspot"
        ),
        .deepDive: DisplayRepresentation(
            title: "Deep Dive",
            subtitle: "Primary sources + counter-arguments + micro-experiment"
        ),
        .devilsAdvocate: DisplayRepresentation(
            title: "Devil's Advocate",
            subtitle: "Attack the 2 weakest implicit assumptions"
        ),
        .saveOnly: DisplayRepresentation(
            title: "Save Only",
            subtitle: "Archive with brief 2-sentence index summary"
        ),
        .raw: DisplayRepresentation(
            title: "Raw Forward",
            subtitle: "Send cleaned link and note as-is"
        ),
    ]

    var coreAction: QuickForwardAction {
        QuickForwardAction(rawValue: rawValue) ?? .quickSummary
    }
}

// MARK: - 1. Forward to Nous Intent (Zero-App-Switch Share Sheet / Shortcuts, No App Group Required)

struct ForwardToNousIntent: AppIntent {
    static let title: LocalizedStringResource = "Forward to Nous"
    static let description = IntentDescription(
        "Clean and forward a link, post, text, or files straight to your default Nous Hub & Bot without switching apps.",
        categoryName: "Quick Forward"
    )
    static let openAppWhenRun: Bool = false

    @Parameter(
        title: "URL",
        description: "Optional web or social post URL to clean and forward."
    )
    var url: URL?

    @Parameter(
        title: "Text",
        description: "Optional shared post text or copy-paste snippet."
    )
    var text: String?

    @Parameter(
        title: "Attachments",
        description: "Optional images, PDFs, or documents to attach.",
        supportedTypeIdentifiers: ["public.image", "com.adobe.pdf", "public.plain-text", "net.daringfireball.markdown"]
    )
    var attachments: [IntentFile]?

    @Parameter(
        title: "Action",
        description: "Processing template (defaults to your Quick Forward setting)."
    )
    var action: QuickForwardActionAppEnum?

    @Parameter(
        title: "Note",
        description: "Optional instruction or context note."
    )
    var note: String?

    @Parameter(
        title: "Hub Name",
        description: "Optional target Hub name (defaults to your configured Quick Forward Hub)."
    )
    var hubName: String?

    @Parameter(
        title: "Bot Name",
        description: "Optional target Bot name or slug (defaults to your configured Quick Forward Bot)."
    )
    var botName: String?

    static var parameterSummary: some ParameterSummary {
        When(\.$action, .hasAnyValue) {
            Summary("Forward \(\.$url) with \(\.$action)") {
                \.$text
                \.$attachments
                \.$note
                \.$hubName
                \.$botName
            }
        } otherwise: {
            Summary("Forward \(\.$url) to Nous") {
                \.$text
                \.$attachments
                \.$note
                \.$hubName
                \.$botName
            }
        }
    }

    func perform() async throws -> some IntentResult & ProvidesDialog & ShowsSnippetView {
        let isChinese = AppLocale.resolve() == .zhHans
        let preparedAttachments = Self.prepareAttachments(attachments ?? [])
        let input = QuickForwardInput(
            rawURL: url?.absoluteString,
            rawText: text,
            userNote: note,
            attachments: preparedAttachments,
            action: action?.coreAction,
            hubName: hubName,
            botName: botName,
            requireConfiguredTarget: false
        )

        let outcome = await NousAppCoordinator.shared.withStore { store in
            await store.dispatchQuickForward(input, isChinese: isChinese)
        }
        return makeForwardIntentResult(outcome: outcome, isChinese: isChinese)
    }

    fileprivate static func prepareAttachments(_ files: [IntentFile]) -> [QuickForwardAttachment] {
        var result: [QuickForwardAttachment] = []
        let maxFiles = 9
        let maxNonImageBytes = 12 * 1024 * 1024
        for file in files.prefix(maxFiles) {
            let rawData = file.data
            guard !rawData.isEmpty else { continue }
            let utType = file.type
            let isImage = utType?.conforms(to: .image) == true
                || file.filename.lowercased().hasSuffix(".jpg")
                || file.filename.lowercased().hasSuffix(".jpeg")
                || file.filename.lowercased().hasSuffix(".png")
                || file.filename.lowercased().hasSuffix(".heic")
                || file.filename.lowercased().hasSuffix(".webp")

            if isImage {
                let downsampled = downsampleImageData(rawData, maxPixelSize: 1600)
                let filename = file.filename.isEmpty ? "forward-\(result.count + 1).jpg" : file.filename
                result.append(QuickForwardAttachment(
                    data: downsampled,
                    filename: filename.hasSuffix(".jpg") ? filename : "\(filename).jpg",
                    mimeType: "image/jpeg"
                ))
            } else if rawData.count <= maxNonImageBytes {
                let mimeType = utType?.preferredMIMEType ?? "application/octet-stream"
                let filename = file.filename.isEmpty ? "attachment-\(result.count + 1)" : file.filename
                result.append(QuickForwardAttachment(
                    data: rawData,
                    filename: filename,
                    mimeType: mimeType
                ))
            }
        }
        return result
    }

    fileprivate static func downsampleImageData(_ rawData: Data, maxPixelSize: Int) -> Data {
        guard let source = CGImageSourceCreateWithData(rawData as CFData, nil) else {
            return rawData
        }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        #if canImport(UIKit)
        if let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary),
           let jpeg = UIImage(cgImage: cg).jpegData(compressionQuality: 0.8) {
            return jpeg
        }
        #endif
        return rawData
    }
}

// MARK: - 2. Forward Clipboard to Nous Intent (Back Tap / Action Button / WeChat & Xiaohongshu Copy Link)

struct ForwardClipboardToNousIntent: AppIntent {
    static let title: LocalizedStringResource = "Forward Clipboard to Nous"
    static let description = IntentDescription(
        "Read the latest copied link, post, or screenshot from your clipboard and forward it to your default Nous Hub & Bot without leaving your current app.",
        categoryName: "Quick Forward"
    )
    static let openAppWhenRun: Bool = false

    @Parameter(
        title: "Action",
        description: "Optional processing template override (defaults to your Quick Forward setting)."
    )
    var action: QuickForwardActionAppEnum?

    @Parameter(
        title: "Note",
        description: "Optional note appended to the clipboard capture."
    )
    var note: String?

    @Parameter(
        title: "Hub Name",
        description: "Optional target Hub name override."
    )
    var hubName: String?

    @Parameter(
        title: "Bot Name",
        description: "Optional target Bot name override."
    )
    var botName: String?

    static var parameterSummary: some ParameterSummary {
        When(\.$action, .hasAnyValue) {
            Summary("Forward clipboard with \(\.$action)") {
                \.$note
                \.$hubName
                \.$botName
            }
        } otherwise: {
            Summary("Forward clipboard to Nous") {
                \.$note
                \.$hubName
                \.$botName
            }
        }
    }

    func perform() async throws -> some IntentResult & ProvidesDialog & ShowsSnippetView {
        let isChinese = AppLocale.resolve() == .zhHans
        let snapshot = await readClipboardPayload()

        let input = QuickForwardInput(
            rawURL: snapshot.urlString,
            rawText: snapshot.text,
            userNote: note,
            attachments: snapshot.attachments,
            action: action?.coreAction,
            hubName: hubName,
            botName: botName,
            requireConfiguredTarget: false
        )

        let outcome = await NousAppCoordinator.shared.withStore { store in
            await store.dispatchQuickForward(input, isChinese: isChinese)
        }
        return makeForwardIntentResult(outcome: outcome, isChinese: isChinese)
    }

    private struct ClipboardPayload: Sendable {
        let urlString: String?
        let text: String?
        let attachments: [QuickForwardAttachment]
    }

    @MainActor
    private func readClipboardPayload() -> ClipboardPayload {
        #if canImport(UIKit)
        let pb = UIPasteboard.general
        let urlString = pb.url?.absoluteString
        let text = pb.string
        var attachments: [QuickForwardAttachment] = []
        if let image = pb.image, let jpeg = image.jpegData(compressionQuality: 0.82) {
            let downsampled = ForwardToNousIntent.downsampleImageData(jpeg, maxPixelSize: 1600)
            attachments.append(QuickForwardAttachment(
                data: downsampled,
                filename: "clipboard-\(Int(Date().timeIntervalSince1970)).jpg",
                mimeType: "image/jpeg"
            ))
        }
        return ClipboardPayload(urlString: urlString, text: text, attachments: attachments)
        #else
        return ClipboardPayload(urlString: nil, text: nil, attachments: [])
        #endif
    }
}

private func makeForwardIntentResult(
    outcome: QuickForwardOutcome,
    isChinese: Bool
) -> some IntentResult & ProvidesDialog & ShowsSnippetView {
    switch outcome {
    case .dispatched(_, let hubName, _, let botName, _, let reusedDailyInbox, let platform, let action, let title):
        let actionLabel = action.shortLabel(isChinese: isChinese)
        let dialogText = isChinese
            ? "已以「\(actionLabel)」转发至 \(hubName) · \(botName)。"
            : "Forwarded (\(actionLabel)) to \(hubName) · \(botName)."
        return .result(
            dialog: IntentDialog(stringLiteral: dialogText),
            view: ForwardToNousSnippetView(
                statusTitle: reusedDailyInbox
                    ? (isChinese ? "已归档到今日 Inbox" : "Saved to Today's Inbox")
                    : (isChinese ? "已转发给智能体" : "Forwarded to Bot"),
                hubName: hubName,
                botName: botName,
                platformBadge: platform.badgeLabel(isChinese: isChinese),
                actionLabel: action.chipLabel(isChinese: isChinese),
                detailText: title,
                isError: false,
                isQueued: false
            )
        )

    case .queuedOffline(_, let hubName, let botName, _, let platform, let action):
        let dialogText = isChinese
            ? "\(hubName) 当前离线，已加密暂存至离线队列，恢复连接后自动发送给 \(botName)。"
            : "\(hubName) is offline; queued securely for \(botName) on reconnect."
        return .result(
            dialog: IntentDialog(stringLiteral: dialogText),
            view: ForwardToNousSnippetView(
                statusTitle: isChinese ? "已加入离线队列" : "Queued Offline",
                hubName: hubName,
                botName: botName,
                platformBadge: platform.badgeLabel(isChinese: isChinese),
                actionLabel: action.chipLabel(isChinese: isChinese),
                detailText: dialogText,
                isError: false,
                isQueued: true
            )
        )

    case .noHubPaired:
        let text = isChinese
            ? "尚未配对 Nous Hub，请先打开 Nous 完成扫码配对。"
            : "No Nous Hub is paired yet. Open Nous to pair your Hub."
        return .result(
            dialog: IntentDialog(stringLiteral: text),
            view: ForwardToNousSnippetView(
                statusTitle: isChinese ? "未配对 Hub" : "No Hub Paired",
                hubName: "Nous",
                botName: nil,
                platformBadge: nil,
                actionLabel: nil,
                detailText: text,
                isError: true,
                isQueued: false
            )
        )

    case .emptyContent:
        let text = isChinese
            ? "未检测到可转发的链接、文本或图片。"
            : "Nothing found to forward (no link, text, or image)."
        return .result(
            dialog: IntentDialog(stringLiteral: text),
            view: ForwardToNousSnippetView(
                statusTitle: isChinese ? "内容为空" : "Nothing to Forward",
                hubName: "Nous",
                botName: nil,
                platformBadge: nil,
                actionLabel: nil,
                detailText: text,
                isError: true,
                isQueued: false
            )
        )

    case .targetNotConfigured:
        let text = isChinese
            ? "请先在 Nous 设置 → 快捷转发 中选择默认 Hub 与智能体。"
            : "Configure a default Hub & Bot in Nous Settings → Quick Forward first."
        return .result(
            dialog: IntentDialog(stringLiteral: text),
            view: ForwardToNousSnippetView(
                statusTitle: isChinese ? "未配置默认转发目标" : "Default Target Not Set",
                hubName: "Nous",
                botName: nil,
                platformBadge: nil,
                actionLabel: nil,
                detailText: text,
                isError: true,
                isQueued: false
            )
        )

    case .hubNotFound(let query):
        let text = isChinese
            ? "未找到名为“\(query)”的已配对 Hub。"
            : "No paired Hub matched \"\(query)\"."
        return .result(
            dialog: IntentDialog(stringLiteral: text),
            view: ForwardToNousSnippetView(
                statusTitle: isChinese ? "未找到目标 Hub" : "Hub Not Found",
                hubName: "Nous",
                botName: nil,
                platformBadge: nil,
                actionLabel: nil,
                detailText: text,
                isError: true,
                isQueued: false
            )
        )

    case .botNotFound(let hubName, let query):
        let text: String
        if let query, !query.isEmpty {
            text = isChinese
                ? "\(hubName) 上未找到名为“\(query)”的智能体。"
                : "No Bot matching \"\(query)\" was found on \(hubName)."
        } else {
            text = isChinese
                ? "\(hubName) 上暂无可用智能体。"
                : "No Bot is available on \(hubName)."
        }
        return .result(
            dialog: IntentDialog(stringLiteral: text),
            view: ForwardToNousSnippetView(
                statusTitle: isChinese ? "未找到目标智能体" : "Bot Not Found",
                hubName: hubName,
                botName: nil,
                platformBadge: nil,
                actionLabel: nil,
                detailText: text,
                isError: true,
                isQueued: false
            )
        )

    case .offline(let hubName, _):
        let text = isChinese
            ? "\(hubName) 当前离线，无法立即转发，请稍后重试。"
            : "\(hubName) is currently unreachable. Retry when back online."
        return .result(
            dialog: IntentDialog(stringLiteral: text),
            view: ForwardToNousSnippetView(
                statusTitle: isChinese ? "Hub 离线" : "Hub Offline",
                hubName: hubName,
                botName: nil,
                platformBadge: nil,
                actionLabel: nil,
                detailText: text,
                isError: true,
                isQueued: false
            )
        )

    case .failed(let hubName, let message):
        let text = isChinese
            ? "转发失败（\(hubName)）：\(message)"
            : "Forward failed on \(hubName): \(message)"
        return .result(
            dialog: IntentDialog(stringLiteral: text),
            view: ForwardToNousSnippetView(
                statusTitle: isChinese ? "转发失败" : "Forward Failed",
                hubName: hubName,
                botName: nil,
                platformBadge: nil,
                actionLabel: nil,
                detailText: String(message.prefix(140)),
                isError: true,
                isQueued: false
            )
        )
    }
}

// MARK: - 3. Ask Nous Intent (Siri / Shortcuts Direct Task Dispatch)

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

// MARK: - 4. Check Nous Inbox Intent (Privacy-Safe Pending Approvals & Decisions Summary)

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

// MARK: - 5. Open Nous Voice Dispatch Intent (iPhone Action Button Ready)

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

// MARK: - AppShortcutsProvider (Siri, Shortcuts, Spotlight, Back Tap & Action Button)

struct NousShortcutsProvider: AppShortcutsProvider {
    static let shortcutTileColor: ShortcutTileColor = .blue

    @AppShortcutsBuilder
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: ForwardClipboardToNousIntent(),
            phrases: [
                "Forward clipboard to \(.applicationName)",
                "Send copied link to \(.applicationName)",
                "转发剪贴板给 \(.applicationName)",
                "把复制的链接发给 \(.applicationName)",
            ],
            shortTitle: "Forward Clipboard",
            systemImageName: "doc.on.clipboard.fill"
        )

        AppShortcut(
            intent: ForwardToNousIntent(),
            phrases: [
                "Forward to \(.applicationName)",
                "Save post to \(.applicationName)",
                "转发给 \(.applicationName)",
                "收藏内容到 \(.applicationName)",
            ],
            shortTitle: "Forward to Nous",
            systemImageName: "arrowshape.turn.up.right.fill"
        )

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

private struct ForwardToNousSnippetView: View {
    let statusTitle: String
    let hubName: String
    let botName: String?
    let platformBadge: String?
    let actionLabel: String?
    let detailText: String
    let isError: Bool
    let isQueued: Bool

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
                Image(systemName: isError ? "exclamationmark.triangle.fill" : (isQueued ? "clock.arrow.circlepath" : "checkmark.circle.fill"))
                    .foregroundStyle(isError ? NousTheme.warn : (isQueued ? NousTheme.wakeup : NousTheme.ok))
            }

            if platformBadge != nil || actionLabel != nil {
                HStack(spacing: 6) {
                    if let platformBadge {
                        Text(platformBadge)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(NousTheme.surface, in: Capsule())
                    }
                    if let actionLabel {
                        Text(actionLabel)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }
                }
            }

            if !detailText.isEmpty {
                Text(detailText)
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(14)
    }
}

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
