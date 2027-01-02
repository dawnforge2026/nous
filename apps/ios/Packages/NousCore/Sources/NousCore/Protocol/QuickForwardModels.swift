import Foundation

// MARK: - Quick Forward Action & Session Strategy

/// Predefined processing intents for Cross-App Quick Forward.
public enum QuickForwardAction: String, Codable, Sendable, CaseIterable, Identifiable, Equatable, Hashable {
    case quickSummary = "quick_summary"
    case deepDive = "deep_dive"
    case devilsAdvocate = "devils_advocate"
    case saveOnly = "save_only"
    case raw = "raw"

    public var id: String { rawValue }

    /// The 4 primary one-tap action chips displayed in Share Extension & Share Handoff.
    public static let primaryChipActions: [QuickForwardAction] = [
        .quickSummary,
        .deepDive,
        .devilsAdvocate,
        .saveOnly,
    ]

    public var badgeEmoji: String {
        switch self {
        case .quickSummary: return "⚡"
        case .deepDive: return "🔬"
        case .devilsAdvocate: return "😈"
        case .saveOnly: return "📥"
        case .raw: return "📎"
        }
    }

    public var sfSymbolName: String {
        switch self {
        case .quickSummary: return "bolt.fill"
        case .deepDive: return "magnifyingglass.circle.fill"
        case .devilsAdvocate: return "flame.fill"
        case .saveOnly: return "tray.and.arrow.down.fill"
        case .raw: return "paperclip"
        }
    }

    public var shortLabelEn: String {
        switch self {
        case .quickSummary: return "Summary"
        case .deepDive: return "Deep Dive"
        case .devilsAdvocate: return "Challenge"
        case .saveOnly: return "Save"
        case .raw: return "Raw"
        }
    }

    public var shortLabelZh: String {
        switch self {
        case .quickSummary: return "速览"
        case .deepDive: return "深挖"
        case .devilsAdvocate: return "杠一下"
        case .saveOnly: return "仅存"
        case .raw: return "原样"
        }
    }

    public var fullLabelEn: String {
        switch self {
        case .quickSummary: return "Quick Summary"
        case .deepDive: return "Deep Dive"
        case .devilsAdvocate: return "Devil's Advocate"
        case .saveOnly: return "Save Only"
        case .raw: return "Raw Forward"
        }
    }

    public var fullLabelZh: String {
        switch self {
        case .quickSummary: return "速览要点"
        case .deepDive: return "多源深挖"
        case .devilsAdvocate: return "反方挑刺"
        case .saveOnly: return "仅存归档"
        case .raw: return "原样转发"
        }
    }

    public func shortLabel(isChinese: Bool) -> String {
        isChinese ? shortLabelZh : shortLabelEn
    }

    public func fullLabel(isChinese: Bool) -> String {
        isChinese ? fullLabelZh : fullLabelEn
    }

    public func chipLabel(isChinese: Bool) -> String {
        "\(badgeEmoji) \(shortLabel(isChinese: isChinese))"
    }

    public static func parse(_ raw: String?) -> QuickForwardAction? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        let lower = trimmed.lowercased()
        if let exact = QuickForwardAction(rawValue: lower) {
            return exact
        }
        switch lower {
        case "quicksummary", "summary", "tldr", "brief":
            return .quickSummary
        case "deepdive", "deep", "research":
            return .deepDive
        case "devilsadvocate", "devil", "challenge", "critique":
            return .devilsAdvocate
        case "saveonly", "save", "archive", "inbox":
            return .saveOnly
        case "raw", "asis", "direct":
            return .raw
        default:
            return nil
        }
    }
}

/// Controls how Quick Forward maps incoming shared items to sessions on the target Bot.
public enum QuickForwardSessionStrategy: String, Codable, Sendable, CaseIterable, Identifiable, Equatable, Hashable {
    /// New dedicated `[Platform] <title>` session for active analysis actions; reuses today's
    /// `Inbox · YYYY-MM-DD` session for `.saveOnly`.
    case smart = "smart"
    /// Always creates a fresh dedicated session for every forwarded item.
    case alwaysNew = "always_new"
    /// Always reuses (or creates) today's `Inbox · YYYY-MM-DD` session on the target Bot.
    case dailyInbox = "daily_inbox"

    public var id: String { rawValue }

    public var labelEn: String {
        switch self {
        case .smart: return "Smart Split"
        case .alwaysNew: return "Always New Session"
        case .dailyInbox: return "Daily Inbox"
        }
    }

    public var labelZh: String {
        switch self {
        case .smart: return "智能分流"
        case .alwaysNew: return "始终新建会话"
        case .dailyInbox: return "每日收件箱"
        }
    }

    public var descriptionEn: String {
        switch self {
        case .smart:
            return "Dedicated [Platform] session for analysis; reuses today's Inbox for Save Only."
        case .alwaysNew:
            return "Every forwarded post starts a clean, isolated session."
        case .dailyInbox:
            return "Collects all forwards into today's Inbox · YYYY-MM-DD session."
        }
    }

    public var descriptionZh: String {
        switch self {
        case .smart:
            return "分析类动作新建独立 [平台] 会话；「仅存」自动复用当日 Inbox · YYYY-MM-DD 会话。"
        case .alwaysNew:
            return "每次转发都新建独立会话，避免不同帖子上下文互相污染。"
        case .dailyInbox:
            return "所有转发统一归集到当日 Inbox · YYYY-MM-DD 会话中。"
        }
    }

    public func shouldReuseDailyInbox(for action: QuickForwardAction) -> Bool {
        switch self {
        case .smart:
            return action == .saveOnly
        case .alwaysNew:
            return false
        case .dailyInbox:
            return true
        }
    }
}

// MARK: - Quick Forward Preferences & Store

public struct QuickForwardPreferences: Codable, Sendable, Equatable {
    public var defaultHubId: String?
    public var defaultBotId: String?
    public var defaultAction: QuickForwardAction
    public var sessionStrategy: QuickForwardSessionStrategy
    public var autoSendFromShare: Bool

    public init(
        defaultHubId: String? = nil,
        defaultBotId: String? = nil,
        defaultAction: QuickForwardAction = .quickSummary,
        sessionStrategy: QuickForwardSessionStrategy = .smart,
        autoSendFromShare: Bool = true
    ) {
        self.defaultHubId = Self.cleanOptional(defaultHubId)
        self.defaultBotId = Self.cleanOptional(defaultBotId)
        self.defaultAction = defaultAction
        self.sessionStrategy = sessionStrategy
        self.autoSendFromShare = autoSendFromShare
    }

    public var hasDefaultTarget: Bool {
        Self.cleanOptional(defaultHubId) != nil && Self.cleanOptional(defaultBotId) != nil
    }

    private static func cleanOptional(_ value: String?) -> String? {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty == false) ? trimmed : nil
    }

    enum CodingKeys: String, CodingKey {
        case defaultHubId, defaultBotId, defaultAction, sessionStrategy, autoSendFromShare
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.defaultHubId = Self.cleanOptional(try c.decodeIfPresent(String.self, forKey: .defaultHubId))
        self.defaultBotId = Self.cleanOptional(try c.decodeIfPresent(String.self, forKey: .defaultBotId))
        self.defaultAction = (try? c.decodeIfPresent(QuickForwardAction.self, forKey: .defaultAction)) ?? .quickSummary
        self.sessionStrategy = (try? c.decodeIfPresent(QuickForwardSessionStrategy.self, forKey: .sessionStrategy)) ?? .smart
        self.autoSendFromShare = (try? c.decodeIfPresent(Bool.self, forKey: .autoSendFromShare)) ?? true
    }
}

/// Persists `QuickForwardPreferences` in standard `UserDefaults` and mirrors to the optional
/// App Group shared container when configured so `NousShareExtension` can read the user's
/// default action without requiring an App Group entitlement.
public enum QuickForwardPreferencesStore {
    public static let storageKey = "nous.ios.quickForward.preferences.v1"

    public static func load(
        defaults: UserDefaults = .standard,
        sharedDefaults: UserDefaults? = NousSharedContainerStore.sharedDefaults()
    ) -> QuickForwardPreferences {
        if let data = defaults.data(forKey: storageKey),
           let decoded = try? JSONDecoder().decode(QuickForwardPreferences.self, from: data) {
            return decoded
        }
        if let mirrored = NousSharedContainerStore.loadQuickForwardPreferences(defaults: sharedDefaults) {
            return mirrored
        }
        return QuickForwardPreferences()
    }

    public static func save(
        _ preferences: QuickForwardPreferences,
        defaults: UserDefaults = .standard,
        sharedDefaults: UserDefaults? = NousSharedContainerStore.sharedDefaults()
    ) {
        if let encoded = try? JSONEncoder().encode(preferences) {
            defaults.set(encoded, forKey: storageKey)
        }
        _ = NousSharedContainerStore.saveQuickForwardPreferences(preferences, defaults: sharedDefaults)
    }

    /// Reads mirrored preferences from the optional App Group container (used by `NousShareExtension`),
    /// falling back cleanly to defaults (`.quickSummary`, `.smart`, `autoSendFromShare = true`)
    /// when App Group is unconfigured.
    public static func loadMirroredOrDefault(
        sharedDefaults: UserDefaults? = NousSharedContainerStore.sharedDefaults()
    ) -> QuickForwardPreferences {
        NousSharedContainerStore.loadQuickForwardPreferences(defaults: sharedDefaults)
            ?? QuickForwardPreferences()
    }
}

// MARK: - Quick Forward Dispatch Contracts

public struct QuickForwardAttachment: Sendable, Equatable {
    public let data: Data
    public let filename: String
    public let mimeType: String

    public init(data: Data, filename: String, mimeType: String) {
        self.data = data
        self.filename = filename
        self.mimeType = mimeType
    }
}

public struct QuickForwardInput: Sendable, Equatable {
    public let rawURL: String?
    public let rawText: String?
    public let userNote: String?
    public let attachments: [QuickForwardAttachment]
    public let action: QuickForwardAction?
    public let sessionStrategy: QuickForwardSessionStrategy?
    public let hubId: String?
    public let hubName: String?
    public let botId: String?
    public let botName: String?
    /// When `true` (default for Share auto-send), requires an explicit Hub+Bot or saved default Hub+Bot
    /// instead of falling back to an unrelated active Hub.
    public let requireConfiguredTarget: Bool
    public let now: Date

    public init(
        rawURL: String? = nil,
        rawText: String? = nil,
        userNote: String? = nil,
        attachments: [QuickForwardAttachment] = [],
        action: QuickForwardAction? = nil,
        sessionStrategy: QuickForwardSessionStrategy? = nil,
        hubId: String? = nil,
        hubName: String? = nil,
        botId: String? = nil,
        botName: String? = nil,
        requireConfiguredTarget: Bool = false,
        now: Date = Date()
    ) {
        self.rawURL = rawURL
        self.rawText = rawText
        self.userNote = userNote
        self.attachments = attachments
        self.action = action
        self.sessionStrategy = sessionStrategy
        self.hubId = hubId
        self.hubName = hubName
        self.botId = botId
        self.botName = botName
        self.requireConfiguredTarget = requireConfiguredTarget
        self.now = now
    }
}

public enum QuickForwardOutcome: Sendable, Equatable {
    case noHubPaired
    case emptyContent
    case targetNotConfigured
    case hubNotFound(query: String)
    case botNotFound(hubName: String, query: String?)
    case offline(hubName: String, message: String)
    case queuedOffline(
        hubId: String,
        hubName: String,
        botName: String,
        sessionId: String,
        platform: SharedPostPlatform,
        action: QuickForwardAction
    )
    case dispatched(
        hubId: String,
        hubName: String,
        botId: String,
        botName: String,
        sessionId: String,
        reusedDailyInbox: Bool,
        platform: SharedPostPlatform,
        action: QuickForwardAction,
        title: String
    )
    case failed(hubName: String, message: String)
}

public struct QuickForwardToastBanner: Sendable, Equatable, Identifiable {
    public let id: UUID
    public let hubId: String
    public let hubName: String
    public let botName: String
    public let sessionId: String
    public let platform: SharedPostPlatform
    public let action: QuickForwardAction
    public let isQueuedOffline: Bool

    public init(
        id: UUID = UUID(),
        hubId: String,
        hubName: String,
        botName: String,
        sessionId: String,
        platform: SharedPostPlatform,
        action: QuickForwardAction,
        isQueuedOffline: Bool = false
    ) {
        self.id = id
        self.hubId = hubId
        self.hubName = hubName
        self.botName = botName
        self.sessionId = sessionId
        self.platform = platform
        self.action = action
        self.isQueuedOffline = isQueuedOffline
    }
}
