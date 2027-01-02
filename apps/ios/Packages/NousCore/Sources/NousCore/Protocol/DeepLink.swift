import Foundation

/// Deep link route parsed from `nous://open?hub=<id>&session=<sid>&kind=<kind>`.
public struct DeepLinkRoute: Sendable, Equatable {
    public let hubId: String?
    public let sessionId: String?
    public let kind: String?

    public init(hubId: String?, sessionId: String?, kind: String?) {
        self.hubId = hubId
        self.sessionId = sessionId
        self.kind = kind
    }

    public static func parse(_ url: URL) -> DeepLinkRoute? {
        guard let scheme = url.scheme?.lowercased(), scheme == "nous" else {
            return nil
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let host = (components.host ?? "").lowercased()
        let path = components.path.lowercased()
        guard host == "open" || path == "/open" else {
            return nil
        }
        let items = components.queryItems ?? []
        func value(_ name: String) -> String? {
            let v = items.first(where: { $0.name == name })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (v?.isEmpty == false) ? v : nil
        }
        let hubId = value("hub")
        let sessionId = value("session")
        let kind = value("kind")
        if hubId == nil && sessionId == nil && kind == nil {
            return nil
        }
        return DeepLinkRoute(hubId: hubId, sessionId: sessionId, kind: kind)
    }

    public var prefersNeedsYouTab: Bool {
        kind == "approval_req"
            || kind == "decision_requested"
            || kind == "browser_takeover_req"
            || kind == "terminal_attention_opened"
    }
}

/// Deep link route parsed from `nous://voice` or `nous://voice?bot=<slug>&hub=<id>`.
public struct VoiceDeepLinkRoute: Sendable, Equatable {
    public let botQuery: String?
    public let hubId: String?

    public init(botQuery: String? = nil, hubId: String? = nil) {
        self.botQuery = botQuery
        self.hubId = hubId
    }

    public static func parse(_ url: URL) -> VoiceDeepLinkRoute? {
        guard let scheme = url.scheme?.lowercased(), scheme == "nous" else {
            return nil
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let host = (components.host ?? "").lowercased()
        let path = components.path.lowercased()
        guard host == "voice" || path == "/voice" else {
            return nil
        }
        let items = components.queryItems ?? []
        func value(_ name: String) -> String? {
            let v = items.first(where: { $0.name == name })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (v?.isEmpty == false) ? v : nil
        }
        return VoiceDeepLinkRoute(botQuery: value("bot"), hubId: value("hub"))
    }
}

/// Deep link route parsed from `nous://dispatch?bot=<slug>&prompt=<encoded>&hub=<id>`.
public struct DispatchDeepLinkRoute: Sendable, Equatable {
    public let prompt: String
    public let botQuery: String?
    public let hubId: String?

    public init(prompt: String, botQuery: String? = nil, hubId: String? = nil) {
        self.prompt = prompt
        self.botQuery = botQuery
        self.hubId = hubId
    }

    public static func parse(_ url: URL) -> DispatchDeepLinkRoute? {
        guard let scheme = url.scheme?.lowercased(), scheme == "nous" else {
            return nil
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let host = (components.host ?? "").lowercased()
        let path = components.path.lowercased()
        guard host == "dispatch" || path == "/dispatch" else {
            return nil
        }
        let items = components.queryItems ?? []
        func value(_ name: String) -> String? {
            let v = items.first(where: { $0.name == name })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (v?.isEmpty == false) ? v : nil
        }
        guard let prompt = value("prompt") else {
            return nil
        }
        return DispatchDeepLinkRoute(prompt: prompt, botQuery: value("bot"), hubId: value("hub"))
    }
}

/// Deep link route parsed from `nous://needs-you` or `nous://needs-you?hub=<id>`.
public struct NeedsYouDeepLinkRoute: Sendable, Equatable {
    public let hubId: String?

    public init(hubId: String? = nil) {
        self.hubId = hubId
    }

    public static func parse(_ url: URL) -> NeedsYouDeepLinkRoute? {
        guard let scheme = url.scheme?.lowercased(), scheme == "nous" else {
            return nil
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let host = (components.host ?? "").lowercased()
        let path = components.path.lowercased()
        guard host == "needs-you" || host == "needsyou" || path == "/needs-you" else {
            return nil
        }
        let items = components.queryItems ?? []
        let hub = items.first(where: { $0.name == "hub" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
        return NeedsYouDeepLinkRoute(hubId: (hub?.isEmpty == false) ? hub : nil)
    }
}

/// Deep link route parsed from
/// `nous://share?text=...&url=...&note=...&handoffId=...&hub=...&bot=...&action=...&autosend=1&source=clipboard`.
public struct ShareDeepLinkRoute: Sendable, Equatable {
    public let text: String?
    public let url: String?
    public let note: String?
    public let handoffId: String?
    public let hubId: String?
    public let botId: String?
    public let action: QuickForwardAction?
    public let autoSend: Bool?
    public let source: String?

    public init(
        text: String? = nil,
        url: String? = nil,
        note: String? = nil,
        handoffId: String? = nil,
        hubId: String? = nil,
        botId: String? = nil,
        action: QuickForwardAction? = nil,
        autoSend: Bool? = nil,
        source: String? = nil
    ) {
        self.text = text
        self.url = url
        self.note = note
        self.handoffId = handoffId
        self.hubId = hubId
        self.botId = botId
        self.action = action
        self.autoSend = autoSend
        self.source = source
    }

    public var composedDraftText: String {
        NousSharedInboxItem(
            id: handoffId ?? "url",
            text: text,
            url: url,
            note: note
        ).composedDraftText
    }

    public static func parse(_ url: URL) -> ShareDeepLinkRoute? {
        guard let scheme = url.scheme?.lowercased(), scheme == "nous" else {
            return nil
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let host = (components.host ?? "").lowercased()
        let path = components.path.lowercased()
        guard host == "share" || path == "/share" else {
            return nil
        }
        let items = components.queryItems ?? []
        func value(_ name: String) -> String? {
            let v = items.first(where: { $0.name == name })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (v?.isEmpty == false) ? v : nil
        }
        let autoSendValue: Bool?
        if let rawAuto = value("autosend")?.lowercased() {
            switch rawAuto {
            case "1", "true", "yes": autoSendValue = true
            case "0", "false", "no": autoSendValue = false
            default: autoSendValue = nil
            }
        } else {
            autoSendValue = nil
        }
        return ShareDeepLinkRoute(
            text: value("text"),
            url: value("url"),
            note: value("note"),
            handoffId: value("handoffId"),
            hubId: value("hub"),
            botId: value("bot"),
            action: QuickForwardAction.parse(value("action")),
            autoSend: autoSendValue,
            source: value("source")
        )
    }
}

/// Unified deep link parser for all `nous://` URLs:
/// - `nous://open?hub=<id>&session=<sid>&kind=<kind>` (push / session navigation)
/// - `nous://session/<sid>?hub=<id>` (Live Activity / Widget direct session jump)
/// - `nous://needs-you?hub=<id>` (Widget / Dynamic Island Needs You jump)
/// - `nous://share?text=...&url=...&note=...&handoffId=...` (Share Extension composer handoff)
/// - `nous://pair?v=1&data=<base64url>` (native iOS Camera QR pairing handoff)
/// - `nous://voice` / `nous://voice?bot=<slug>` (Action Button / Widget / Siri Voice Dispatch)
/// - `nous://dispatch?bot=<slug>&prompt=<encoded>` (Shortcuts / Siri task dispatch)
public enum NousDeepLink: Sendable, Equatable {
    case open(DeepLinkRoute)
    case needsYou(NeedsYouDeepLinkRoute)
    case share(ShareDeepLinkRoute)
    case pair(uri: String, payload: PairingQrPayload)
    case voice(VoiceDeepLinkRoute)
    case dispatch(DispatchDeepLinkRoute)

    public static func parse(_ url: URL) -> NousDeepLink? {
        if let openRoute = DeepLinkRoute.parse(url) {
            return .open(openRoute)
        }
        if let sessionRoute = parseSessionPathRoute(url) {
            return .open(sessionRoute)
        }
        if let needsYouRoute = NeedsYouDeepLinkRoute.parse(url) {
            return .needsYou(needsYouRoute)
        }
        if let shareRoute = ShareDeepLinkRoute.parse(url) {
            return .share(shareRoute)
        }
        if let voiceRoute = VoiceDeepLinkRoute.parse(url) {
            return .voice(voiceRoute)
        }
        if let dispatchRoute = DispatchDeepLinkRoute.parse(url) {
            return .dispatch(dispatchRoute)
        }
        let raw = url.absoluteString
        if raw.lowercased().hasPrefix("nous://"),
           let payload = try? PairingQrPayload.parse(from: raw) {
            return .pair(uri: raw, payload: payload)
        }
        return nil
    }

    private static func parseSessionPathRoute(_ url: URL) -> DeepLinkRoute? {
        guard let scheme = url.scheme?.lowercased(), scheme == "nous",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let host = (components.host ?? "").lowercased()
        guard host == "session" else { return nil }
        let items = components.queryItems ?? []
        func value(_ name: String) -> String? {
            let v = items.first(where: { $0.name == name })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (v?.isEmpty == false) ? v : nil
        }
        let trimmedPath = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        let sessionId = !trimmedPath.isEmpty ? trimmedPath : value("id") ?? value("session")
        guard let sessionId, !sessionId.isEmpty else { return nil }
        return DeepLinkRoute(hubId: value("hub"), sessionId: sessionId, kind: value("kind"))
    }

    public static func needsYouURL(hubId: String? = nil) -> URL {
        var components = URLComponents()
        components.scheme = "nous"
        components.host = "needs-you"
        if let hubId = hubId?.trimmingCharacters(in: .whitespacesAndNewlines), !hubId.isEmpty {
            components.queryItems = [URLQueryItem(name: "hub", value: hubId)]
        }
        return components.url ?? URL(string: "nous://needs-you")!
    }

    public static func sessionURL(sessionId: String, hubId: String? = nil) -> URL {
        var components = URLComponents()
        components.scheme = "nous"
        components.host = "session"
        components.path = "/\(sessionId)"
        if let hubId = hubId?.trimmingCharacters(in: .whitespacesAndNewlines), !hubId.isEmpty {
            components.queryItems = [URLQueryItem(name: "hub", value: hubId)]
        }
        return components.url ?? URL(string: "nous://open?session=\(sessionId)")!
    }

    public static func shareURL(
        text: String? = nil,
        url: String? = nil,
        note: String? = nil,
        handoffId: String? = nil,
        hubId: String? = nil,
        botId: String? = nil,
        action: QuickForwardAction? = nil,
        autoSend: Bool? = nil,
        source: String? = nil
    ) -> URL {
        var components = URLComponents()
        components.scheme = "nous"
        components.host = "share"
        var items: [URLQueryItem] = []
        if let handoffId = handoffId?.trimmingCharacters(in: .whitespacesAndNewlines), !handoffId.isEmpty {
            items.append(URLQueryItem(name: "handoffId", value: handoffId))
        }
        if let note = note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
            items.append(URLQueryItem(name: "note", value: String(note.prefix(500))))
        }
        if let url = url?.trimmingCharacters(in: .whitespacesAndNewlines), !url.isEmpty {
            items.append(URLQueryItem(name: "url", value: String(url.prefix(1000))))
        }
        if let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
            items.append(URLQueryItem(name: "text", value: String(text.prefix(1200))))
        }
        if let hubId = hubId?.trimmingCharacters(in: .whitespacesAndNewlines), !hubId.isEmpty {
            items.append(URLQueryItem(name: "hub", value: hubId))
        }
        if let botId = botId?.trimmingCharacters(in: .whitespacesAndNewlines), !botId.isEmpty {
            items.append(URLQueryItem(name: "bot", value: botId))
        }
        if let action {
            items.append(URLQueryItem(name: "action", value: action.rawValue))
        }
        if let autoSend {
            items.append(URLQueryItem(name: "autosend", value: autoSend ? "1" : "0"))
        }
        if let source = source?.trimmingCharacters(in: .whitespacesAndNewlines), !source.isEmpty {
            items.append(URLQueryItem(name: "source", value: source))
        }
        if !items.isEmpty {
            components.queryItems = items
        }
        return components.url ?? URL(string: "nous://share")!
    }

    public static func voiceURL(bot: String? = nil, hubId: String? = nil) -> URL {
        var components = URLComponents()
        components.scheme = "nous"
        components.host = "voice"
        var items: [URLQueryItem] = []
        if let bot = bot?.trimmingCharacters(in: .whitespacesAndNewlines), !bot.isEmpty {
            items.append(URLQueryItem(name: "bot", value: bot))
        }
        if let hubId = hubId?.trimmingCharacters(in: .whitespacesAndNewlines), !hubId.isEmpty {
            items.append(URLQueryItem(name: "hub", value: hubId))
        }
        if !items.isEmpty {
            components.queryItems = items
        }
        if let url = components.url {
            return url
        }
        var fallback = URLComponents()
        fallback.scheme = "nous"
        fallback.host = "voice"
        return fallback.url ?? URL(fileURLWithPath: "/")
    }

    public static func dispatchURL(prompt: String, bot: String? = nil, hubId: String? = nil) -> URL? {
        let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPrompt.isEmpty else { return nil }
        var components = URLComponents()
        components.scheme = "nous"
        components.host = "dispatch"
        var items: [URLQueryItem] = []
        if let bot = bot?.trimmingCharacters(in: .whitespacesAndNewlines), !bot.isEmpty {
            items.append(URLQueryItem(name: "bot", value: bot))
        }
        items.append(URLQueryItem(name: "prompt", value: cleanPrompt))
        if let hubId = hubId?.trimmingCharacters(in: .whitespacesAndNewlines), !hubId.isEmpty {
            items.append(URLQueryItem(name: "hub", value: hubId))
        }
        components.queryItems = items
        return components.url
    }
}

// MARK: - AppIntents Routing & Privacy-Safe Inbox Summary Helpers

public struct IntentBotResolution: Sendable, Equatable {
    public let targetBot: BotSummary?
    public let effectivePrompt: String
    public let matchedExplicitBot: Bool
    /// Non-nil when the caller explicitly requested a non-empty `botName` that matched no Bot on the Hub.
    public let unmatchedBotQuery: String?

    public init(
        targetBot: BotSummary?,
        effectivePrompt: String,
        matchedExplicitBot: Bool,
        unmatchedBotQuery: String? = nil
    ) {
        self.targetBot = targetBot
        self.effectivePrompt = effectivePrompt
        self.matchedExplicitBot = matchedExplicitBot
        self.unmatchedBotQuery = unmatchedBotQuery
    }
}

/// Deterministic Bot resolution for Siri / Shortcuts / DeepLink dispatches.
/// Matches explicit `botName` (slug or name, case-insensitive) or routes via `VoiceHotwordRouter`
/// before falling back to the active Hub's default Bot.
public enum NousIntentBotResolver {
    public static func matchBot(query: String?, in bots: [BotSummary]) -> BotSummary? {
        guard let raw = query?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let clean = raw.hasPrefix("@") ? String(raw.dropFirst()).trimmingCharacters(in: .whitespaces) : raw
        guard !clean.isEmpty else { return nil }
        let lower = clean.lowercased()

        // 1. Exact slug or display name match (case-insensitive)
        if let exact = bots.first(where: {
            $0.slug.lowercased() == lower || $0.name.lowercased() == lower || $0.id.lowercased() == lower
        }) {
            return exact
        }

        // 2. Prefix match via VoiceHotwordRouter
        let routed = VoiceHotwordRouter.route(transcript: clean, bots: bots)
        if routed.matchedPrefix, let bot = routed.targetBot {
            return bot
        }

        // 3. Substring containment fallback (e.g. "Ops" -> "Ops Pilot")
        return bots.first(where: {
            $0.name.lowercased().contains(lower) || $0.slug.lowercased().contains(lower)
        })
    }

    public static func resolve(
        botName: String?,
        prompt: String,
        bots: [BotSummary],
        defaultBot: BotSummary? = nil
    ) -> IntentBotResolution {
        let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)

        if let rawBotQuery = botName?.trimmingCharacters(in: .whitespacesAndNewlines), !rawBotQuery.isEmpty {
            if let explicitBot = matchBot(query: rawBotQuery, in: bots) {
                return IntentBotResolution(
                    targetBot: explicitBot,
                    effectivePrompt: cleanPrompt,
                    matchedExplicitBot: true,
                    unmatchedBotQuery: nil
                )
            }
            return IntentBotResolution(
                targetBot: nil,
                effectivePrompt: cleanPrompt,
                matchedExplicitBot: false,
                unmatchedBotQuery: rawBotQuery
            )
        }

        let routed = VoiceHotwordRouter.route(
            transcript: cleanPrompt,
            bots: bots,
            defaultBot: defaultBot ?? bots.first
        )
        let finalPrompt = routed.prompt.isEmpty ? cleanPrompt : routed.prompt
        return IntentBotResolution(
            targetBot: routed.targetBot ?? defaultBot ?? bots.first,
            effectivePrompt: finalPrompt,
            matchedExplicitBot: routed.matchedPrefix,
            unmatchedBotQuery: nil
        )
    }
}

/// Formats privacy-safe spoken/text inbox summaries for Siri & Shortcuts.
/// Strictly reports ONLY aggregate counts and Hub name — NEVER leaks command previews,
/// matched snippets, file paths, tokens, or error details.
public enum NousInboxSummaryFormatter {
    public struct Counts: Sendable, Equatable {
        public let totalApprovals: Int
        public let hardL2Count: Int
        public let decisionCount: Int
        public let failedJobCount: Int
        public let offlineNodeCount: Int

        public init(inbox: InboxPayload) {
            self.totalApprovals = inbox.pendingApprovals.count
            self.hardL2Count = inbox.pendingApprovals.filter { $0.isHardL2 }.count
            self.decisionCount = inbox.pendingDecisions.count
            self.failedJobCount = inbox.failedJobs.count
            self.offlineNodeCount = inbox.offlineNodes.count
        }

        public var actionableTotal: Int {
            totalApprovals + decisionCount + failedJobCount
        }
    }

    public static func format(
        hubName: String,
        inbox: InboxPayload,
        isChinese: Bool = false,
        fromCache: Bool = false
    ) -> String {
        let counts = Counts(inbox: inbox)
        let cacheNote = fromCache
            ? (isChinese ? "（来自离线缓存）" : " (from cached snapshot)")
            : ""

        if counts.actionableTotal == 0 {
            if counts.offlineNodeCount > 0 {
                if isChinese {
                    return "\(hubName) 当前无待审批或决策项，但有 \(counts.offlineNodeCount) 个节点离线\(cacheNote)。"
                }
                let nodeWord = counts.offlineNodeCount == 1 ? "offline node" : "offline nodes"
                return "No pending approvals or decisions on \(hubName), with \(counts.offlineNodeCount) \(nodeWord)\(cacheNote)."
            }
            if isChinese {
                return "\(hubName) 当前全部清空，没有待处理的审批、决策或失败任务\(cacheNote)。"
            }
            return "All clear on \(hubName). No pending approvals, decisions, or failed jobs\(cacheNote)."
        }

        if isChinese {
            var parts: [String] = []
            if counts.totalApprovals > 0 {
                if counts.hardL2Count > 0 {
                    parts.append("\(counts.totalApprovals) 项待审批（含 \(counts.hardL2Count) 项高危 L2）")
                } else {
                    parts.append("\(counts.totalApprovals) 项待审批")
                }
            }
            if counts.decisionCount > 0 {
                parts.append("\(counts.decisionCount) 张决策卡片")
            }
            if counts.failedJobCount > 0 {
                parts.append("\(counts.failedJobCount) 个失败任务")
            }
            return "\(hubName) 当前有 " + parts.joined(separator: "、") + "\(cacheNote)。"
        }

        var parts: [String] = []
        if counts.totalApprovals > 0 {
            let word = counts.totalApprovals == 1 ? "pending approval" : "pending approvals"
            if counts.hardL2Count > 0 {
                parts.append("\(counts.totalApprovals) \(word) (\(counts.hardL2Count) Hard L2)")
            } else {
                parts.append("\(counts.totalApprovals) \(word)")
            }
        }
        if counts.decisionCount > 0 {
            let word = counts.decisionCount == 1 ? "decision card" : "decision cards"
            parts.append("\(counts.decisionCount) \(word)")
        }
        if counts.failedJobCount > 0 {
            let word = counts.failedJobCount == 1 ? "failed job" : "failed jobs"
            parts.append("\(counts.failedJobCount) \(word)")
        }

        let joined: String
        switch parts.count {
        case 1:
            joined = parts[0]
        case 2:
            joined = "\(parts[0]) and \(parts[1])"
        default:
            joined = parts.dropLast().joined(separator: ", ") + ", and " + (parts.last ?? "")
        }
        return "You have \(joined) on \(hubName)\(cacheNote)."
    }
}
