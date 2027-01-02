import Foundation
#if canImport(ActivityKit) && os(iOS)
import ActivityKit
#endif

// MARK: - Live Activity State & Attributes (Cross-Target Shared Contract)

public enum NousTurnActivityStatus: String, Codable, Sendable, Hashable, CaseIterable {
    case running
    case awaitingApproval = "awaiting_approval"
    case completed
    case failed

    public var isTerminal: Bool {
        self == .completed || self == .failed
    }

    public var displayLabelEn: String {
        switch self {
        case .running: return "Running"
        case .awaitingApproval: return "Needs Approval"
        case .completed: return "Completed"
        case .failed: return "Failed"
        }
    }

    public var displayLabelZh: String {
        switch self {
        case .running: return "运行中"
        case .awaitingApproval: return "待审批"
        case .completed: return "已完成"
        case .failed: return "执行失败"
        }
    }
}

public struct NousTurnActivityContentState: Codable, Sendable, Hashable {
    public var status: NousTurnActivityStatus
    public var activeToolSummary: String?
    public var pendingApprovalsCount: Int
    public var updatedAt: Date

    public init(
        status: NousTurnActivityStatus,
        activeToolSummary: String? = nil,
        pendingApprovalsCount: Int = 0,
        updatedAt: Date = Date()
    ) {
        self.status = status
        self.activeToolSummary = activeToolSummary
        self.pendingApprovalsCount = max(0, pendingApprovalsCount)
        self.updatedAt = updatedAt
    }

    /// Deep link URL prioritizing Needs You when awaiting approval, otherwise jumping to the session.
    public func deepLinkURL(hubId: String?, sessionId: String) -> URL {
        if status == .awaitingApproval || pendingApprovalsCount > 0 {
            return NousDeepLink.needsYouURL(hubId: hubId)
        }
        return NousDeepLink.sessionURL(sessionId: sessionId, hubId: hubId)
    }
}

/// Pure, deterministic state transition engine for Live Activities (unit-testable on macOS & iOS).
public enum NousTurnActivityStateMachine {
    public struct SnapshotInput: Sendable, Equatable {
        public let hubId: String?
        public let sessionId: String
        public let sessionTitle: String
        public let botName: String
        public let sessionStatus: String
        public let isLiveStreaming: Bool
        public let activeToolSummary: String?
        public let pendingApprovalsCount: Int
        public let startedAt: Date

        public init(
            hubId: String?,
            sessionId: String,
            sessionTitle: String,
            botName: String,
            sessionStatus: String,
            isLiveStreaming: Bool = false,
            activeToolSummary: String? = nil,
            pendingApprovalsCount: Int = 0,
            startedAt: Date = Date()
        ) {
            self.hubId = hubId
            self.sessionId = sessionId
            self.sessionTitle = sessionTitle
            self.botName = botName
            self.sessionStatus = sessionStatus
            self.isLiveStreaming = isLiveStreaming
            self.activeToolSummary = activeToolSummary
            self.pendingApprovalsCount = max(0, pendingApprovalsCount)
            self.startedAt = startedAt
        }
    }

    public static func deriveStatus(
        sessionStatus: String,
        isLiveStreaming: Bool,
        pendingApprovalsCount: Int
    ) -> NousTurnActivityStatus {
        let normalized = sessionStatus.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalized == "awaiting_approval" || pendingApprovalsCount > 0 {
            return .awaitingApproval
        }
        if normalized == "running" || normalized == "checkpointing" || isLiveStreaming {
            return .running
        }
        if normalized == "error" || normalized == "failed" || normalized == "interrupted_unknown" {
            return .failed
        }
        return .completed
    }

    public static func deriveContentState(
        from input: SnapshotInput,
        now: Date = Date()
    ) -> NousTurnActivityContentState {
        let status = deriveStatus(
            sessionStatus: input.sessionStatus,
            isLiveStreaming: input.isLiveStreaming,
            pendingApprovalsCount: input.pendingApprovalsCount
        )
        let cleanTool = input.activeToolSummary?.trimmingCharacters(in: .whitespacesAndNewlines)
        return NousTurnActivityContentState(
            status: status,
            activeToolSummary: (cleanTool?.isEmpty == false) ? String(cleanTool!.prefix(80)) : nil,
            pendingApprovalsCount: input.pendingApprovalsCount,
            updatedAt: now
        )
    }

    public static func shouldStartOrKeepAlive(for status: NousTurnActivityStatus) -> Bool {
        status == .running || status == .awaitingApproval
    }

    public static func shouldThrottleUpdate(
        previous: NousTurnActivityContentState?,
        next: NousTurnActivityContentState,
        minIntervalSeconds: TimeInterval = 2.0
    ) -> Bool {
        guard let previous else { return false }
        // Always flush status transitions or approval count changes immediately.
        if previous.status != next.status || previous.pendingApprovalsCount != next.pendingApprovalsCount {
            return false
        }
        if previous.activeToolSummary == next.activeToolSummary {
            return true
        }
        return next.updatedAt.timeIntervalSince(previous.updatedAt) < minIntervalSeconds
    }

    public static func makeDeepLinkString(
        hubId: String?,
        sessionId: String,
        status: NousTurnActivityStatus,
        pendingApprovalsCount: Int
    ) -> String {
        if status == .awaitingApproval || pendingApprovalsCount > 0 {
            return NousDeepLink.needsYouURL(hubId: hubId).absoluteString
        }
        return NousDeepLink.sessionURL(sessionId: sessionId, hubId: hubId).absoluteString
    }
}

#if canImport(ActivityKit) && os(iOS)
public struct NousTurnActivityAttributes: ActivityAttributes, Sendable, Hashable {
    public typealias ContentState = NousTurnActivityContentState

    public let sessionId: String
    public let hubId: String?
    public let sessionTitle: String
    public let botName: String
    public let startedAt: Date
    public let deepLinkUrl: String

    public init(
        sessionId: String,
        hubId: String? = nil,
        sessionTitle: String,
        botName: String,
        startedAt: Date = Date(),
        deepLinkUrl: String? = nil
    ) {
        self.sessionId = sessionId
        self.hubId = hubId
        self.sessionTitle = sessionTitle
        self.botName = botName
        self.startedAt = startedAt
        self.deepLinkUrl = deepLinkUrl
            ?? NousDeepLink.sessionURL(sessionId: sessionId, hubId: hubId).absoluteString
    }
}
#endif

// MARK: - WidgetKit Fleet Snapshot & Share Extension Handoff Models

public struct NousWidgetFleetSnapshot: Codable, Sendable, Equatable {
    public let hubName: String
    public let hubId: String?
    public let connectionLabel: String
    public let isConnected: Bool
    public let runningSessionsCount: Int
    public let pendingApprovalsCount: Int
    public let hardL2Count: Int
    public let pendingDecisionsCount: Int
    public let failedJobsCount: Int
    public let activeBotSummary: String?
    public let updatedAt: Date

    public init(
        hubName: String,
        hubId: String? = nil,
        connectionLabel: String = "Standby",
        isConnected: Bool = false,
        runningSessionsCount: Int = 0,
        pendingApprovalsCount: Int = 0,
        hardL2Count: Int = 0,
        pendingDecisionsCount: Int = 0,
        failedJobsCount: Int = 0,
        activeBotSummary: String? = nil,
        updatedAt: Date = Date()
    ) {
        self.hubName = hubName
        self.hubId = hubId
        self.connectionLabel = connectionLabel
        self.isConnected = isConnected
        self.runningSessionsCount = max(0, runningSessionsCount)
        self.pendingApprovalsCount = max(0, pendingApprovalsCount)
        self.hardL2Count = max(0, hardL2Count)
        self.pendingDecisionsCount = max(0, pendingDecisionsCount)
        self.failedJobsCount = max(0, failedJobsCount)
        self.activeBotSummary = activeBotSummary
        self.updatedAt = updatedAt
    }

    public var actionableCount: Int {
        pendingApprovalsCount + pendingDecisionsCount + failedJobsCount
    }

    public static let placeholder = NousWidgetFleetSnapshot(
        hubName: "Nous Hub",
        hubId: nil,
        connectionLabel: "Ready",
        isConnected: false,
        runningSessionsCount: 0,
        pendingApprovalsCount: 0,
        hardL2Count: 0,
        pendingDecisionsCount: 0,
        failedJobsCount: 0,
        activeBotSummary: "Open Nous to sync live Fleet status",
        updatedAt: Date()
    )
}

public struct NousSharedAttachmentRef: Codable, Sendable, Equatable {
    public let filename: String
    public let mimeType: String

    public init(filename: String, mimeType: String) {
        self.filename = filename
        self.mimeType = mimeType
    }
}

public struct NousSharedAttachmentPayload: Sendable, Equatable {
    public let data: Data
    public let filename: String
    public let mimeType: String

    public init(data: Data, filename: String, mimeType: String) {
        self.data = data
        self.filename = filename
        self.mimeType = mimeType
    }
}

public struct NousSharedInboxItem: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let text: String?
    public let url: String?
    public let note: String?
    public let imageFilename: String?
    public let imageMimeType: String?
    public let attachments: [NousSharedAttachmentRef]?
    public let actionRaw: String?
    public let autoSend: Bool?
    public let createdAt: Date

    public init(
        id: String = UUID().uuidString,
        text: String? = nil,
        url: String? = nil,
        note: String? = nil,
        imageFilename: String? = nil,
        imageMimeType: String? = nil,
        attachments: [NousSharedAttachmentRef]? = nil,
        actionRaw: String? = nil,
        autoSend: Bool? = nil,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.text = text
        self.url = url
        self.note = note
        self.imageFilename = imageFilename
        self.imageMimeType = imageMimeType
        self.attachments = attachments
        self.actionRaw = actionRaw
        self.autoSend = autoSend
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case id, text, url, note, imageFilename, imageMimeType, attachments, actionRaw, autoSend, createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.text = try c.decodeIfPresent(String.self, forKey: .text)
        self.url = try c.decodeIfPresent(String.self, forKey: .url)
        self.note = try c.decodeIfPresent(String.self, forKey: .note)
        self.imageFilename = try c.decodeIfPresent(String.self, forKey: .imageFilename)
        self.imageMimeType = try c.decodeIfPresent(String.self, forKey: .imageMimeType)
        self.attachments = try c.decodeIfPresent([NousSharedAttachmentRef].self, forKey: .attachments)
        self.actionRaw = try c.decodeIfPresent(String.self, forKey: .actionRaw)
        self.autoSend = try c.decodeIfPresent(Bool.self, forKey: .autoSend)
        self.createdAt = (try? c.decodeIfPresent(Date.self, forKey: .createdAt)) ?? Date()
    }

    /// Formats the shared item into a clean, ready-to-send composer draft string.
    public var composedDraftText: String {
        var parts: [String] = []
        if let n = note?.trimmingCharacters(in: .whitespacesAndNewlines), !n.isEmpty {
            parts.append(n)
        }
        if let u = url?.trimmingCharacters(in: .whitespacesAndNewlines), !u.isEmpty {
            parts.append(u)
        }
        if let t = text?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            if t != url?.trimmingCharacters(in: .whitespacesAndNewlines) {
                parts.append(t)
            }
        }
        return parts.joined(separator: "\n\n")
    }
}

/// Optional App Group container storage shared between `NousApp`, `NousWidgets`, and `NousShareExtension`.
/// Reads `NousAppGroupIdentifier` from `Info.plist` (empty by default in open-source `Base.xcconfig`,
/// opt-in via gitignored `Local.xcconfig`). Degrades cleanly to no-op when unconfigured.
public enum NousSharedContainerStore {
    public static let infoPlistKey = "NousAppGroupIdentifier"
    private static let widgetSnapshotKey = "nous.shared.widgetSnapshot.v1"
    private static let shareQueueKey = "nous.shared.shareInboxQueue.v1"
    private static let quickForwardPrefsKey = "nous.shared.quickForwardPrefs.v1"
    private static let shareAttachmentsDirName = "SharedInboxAttachments"

    /// Resolves the configured App Group ID from bundle `Info.plist`, returning `nil` if empty or unset.
    public static func configuredAppGroupId(bundle: Bundle = .main) -> String? {
        guard let raw = bundle.object(forInfoDictionaryKey: infoPlistKey) as? String else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.hasPrefix("group."), !trimmed.contains("$(") else {
            return nil
        }
        return trimmed
    }

    public static func sharedDefaults(appGroupId: String? = configuredAppGroupId()) -> UserDefaults? {
        guard let appGroupId, !appGroupId.isEmpty else { return nil }
        return UserDefaults(suiteName: appGroupId)
    }

    public static func sharedContainerURL(appGroupId: String? = configuredAppGroupId()) -> URL? {
        guard let appGroupId, !appGroupId.isEmpty else { return nil }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupId)
    }

    // MARK: Widget Fleet Snapshot

    @discardableResult
    public static func saveWidgetSnapshot(
        _ snapshot: NousWidgetFleetSnapshot,
        defaults: UserDefaults? = sharedDefaults()
    ) -> Bool {
        guard let defaults, let data = try? JSONEncoder().encode(snapshot) else {
            return false
        }
        defaults.set(data, forKey: widgetSnapshotKey)
        return true
    }

    public static func loadWidgetSnapshot(
        defaults: UserDefaults? = sharedDefaults()
    ) -> NousWidgetFleetSnapshot? {
        guard let defaults, let data = defaults.data(forKey: widgetSnapshotKey) else {
            return nil
        }
        return try? JSONDecoder().decode(NousWidgetFleetSnapshot.self, from: data)
    }

    // MARK: Quick Forward Preferences Mirror

    @discardableResult
    public static func saveQuickForwardPreferences(
        _ preferences: QuickForwardPreferences,
        defaults: UserDefaults? = sharedDefaults()
    ) -> Bool {
        guard let defaults, let data = try? JSONEncoder().encode(preferences) else {
            return false
        }
        defaults.set(data, forKey: quickForwardPrefsKey)
        return true
    }

    public static func loadQuickForwardPreferences(
        defaults: UserDefaults? = sharedDefaults()
    ) -> QuickForwardPreferences? {
        guard let defaults, let data = defaults.data(forKey: quickForwardPrefsKey) else {
            return nil
        }
        return try? JSONDecoder().decode(QuickForwardPreferences.self, from: data)
    }

    // MARK: Share Extension Handoff Queue

    @discardableResult
    public static func enqueueSharedItem(
        _ item: NousSharedInboxItem,
        imageData: Data? = nil,
        defaults: UserDefaults? = sharedDefaults(),
        containerURL: URL? = sharedContainerURL()
    ) -> Bool {
        guard let defaults else { return false }

        var storedItem = item
        if let imageData, !imageData.isEmpty, let containerURL {
            let dir = containerURL.appendingPathComponent(shareAttachmentsDirName, isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let ext = (item.imageMimeType == "image/png") ? "png" : "jpg"
            let filename = item.imageFilename ?? "share-\(item.id).\(ext)"
            let dest = dir.appendingPathComponent(filename)
            if (try? imageData.write(to: dest, options: .atomic)) != nil {
                storedItem = NousSharedInboxItem(
                    id: item.id,
                    text: item.text,
                    url: item.url,
                    note: item.note,
                    imageFilename: filename,
                    imageMimeType: item.imageMimeType ?? "image/jpeg",
                    createdAt: item.createdAt
                )
            }
        }

        var existing = loadQueuedSharedItems(defaults: defaults)
        existing.append(storedItem)
        // Cap queue to latest 10 items to keep shared UserDefaults tiny.
        if existing.count > 10 {
            existing = Array(existing.suffix(10))
        }
        guard let encoded = try? JSONEncoder().encode(existing) else { return false }
        defaults.set(encoded, forKey: shareQueueKey)
        return true
    }

    public static func loadQueuedSharedItems(
        defaults: UserDefaults? = sharedDefaults()
    ) -> [NousSharedInboxItem] {
        guard let defaults, let data = defaults.data(forKey: shareQueueKey) else {
            return []
        }
        return (try? JSONDecoder().decode([NousSharedInboxItem].self, from: data)) ?? []
    }

    @discardableResult
    public static func enqueueSharedItem(
        _ item: NousSharedInboxItem,
        attachments: [NousSharedAttachmentPayload],
        defaults: UserDefaults? = sharedDefaults(),
        containerURL: URL? = sharedContainerURL()
    ) -> Bool {
        guard let defaults else { return false }

        var storedRefs: [NousSharedAttachmentRef] = []
        if !attachments.isEmpty, let containerURL {
            let dir = containerURL.appendingPathComponent(shareAttachmentsDirName, isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            for (index, att) in attachments.enumerated() where !att.data.isEmpty {
                let safeName = att.filename
                    .replacingOccurrences(of: "[^a-zA-Z0-9._-]", with: "_", options: .regularExpression)
                let storedFilename = "share-\(item.id)-\(index)-\(safeName)"
                let dest = dir.appendingPathComponent(storedFilename)
                if (try? att.data.write(to: dest, options: .atomic)) != nil {
                    storedRefs.append(NousSharedAttachmentRef(filename: storedFilename, mimeType: att.mimeType))
                }
            }
        }

        let firstImage = storedRefs.first(where: { $0.mimeType.hasPrefix("image/") }) ?? storedRefs.first
        let storedItem = NousSharedInboxItem(
            id: item.id,
            text: item.text,
            url: item.url,
            note: item.note,
            imageFilename: firstImage?.filename ?? item.imageFilename,
            imageMimeType: firstImage?.mimeType ?? item.imageMimeType,
            attachments: storedRefs.isEmpty ? item.attachments : storedRefs,
            actionRaw: item.actionRaw,
            autoSend: item.autoSend,
            createdAt: item.createdAt
        )

        var existing = loadQueuedSharedItems(defaults: defaults)
        existing.append(storedItem)
        if existing.count > 10 {
            existing = Array(existing.suffix(10))
        }
        guard let encoded = try? JSONEncoder().encode(existing) else { return false }
        defaults.set(encoded, forKey: shareQueueKey)
        return true
    }

    public static func consumeSharedItemWithAttachments(
        id handoffId: String? = nil,
        defaults: UserDefaults? = sharedDefaults(),
        containerURL: URL? = sharedContainerURL()
    ) -> (item: NousSharedInboxItem, attachments: [NousSharedAttachmentPayload])? {
        guard let defaults else { return nil }
        var queue = loadQueuedSharedItems(defaults: defaults)
        guard !queue.isEmpty else { return nil }

        let targetIndex: Int?
        if let handoffId, !handoffId.isEmpty {
            targetIndex = queue.firstIndex(where: { $0.id == handoffId })
        } else {
            targetIndex = queue.indices.last
        }
        guard let idx = targetIndex else { return nil }

        let item = queue.remove(at: idx)
        if queue.isEmpty {
            defaults.removeObject(forKey: shareQueueKey)
        } else if let encoded = try? JSONEncoder().encode(queue) {
            defaults.set(encoded, forKey: shareQueueKey)
        }

        var payloads: [NousSharedAttachmentPayload] = []
        if let containerURL {
            let dir = containerURL.appendingPathComponent(shareAttachmentsDirName, isDirectory: true)
            let refs: [NousSharedAttachmentRef]
            if let multi = item.attachments, !multi.isEmpty {
                refs = multi
            } else if let filename = item.imageFilename {
                refs = [NousSharedAttachmentRef(filename: filename, mimeType: item.imageMimeType ?? "image/jpeg")]
            } else {
                refs = []
            }
            for ref in refs {
                let fileURL = dir.appendingPathComponent(ref.filename)
                if let data = try? Data(contentsOf: fileURL), !data.isEmpty {
                    payloads.append(NousSharedAttachmentPayload(
                        data: data,
                        filename: ref.filename,
                        mimeType: ref.mimeType
                    ))
                }
                try? FileManager.default.removeItem(at: fileURL)
            }
        }
        return (item, payloads)
    }

    /// Pops either the matching `handoffId` item or the latest queued item, along with any stored image bytes.
    public static func consumeSharedItem(
        id handoffId: String? = nil,
        defaults: UserDefaults? = sharedDefaults(),
        containerURL: URL? = sharedContainerURL()
    ) -> (item: NousSharedInboxItem, imageData: Data?)? {
        guard let consumed = consumeSharedItemWithAttachments(
            id: handoffId,
            defaults: defaults,
            containerURL: containerURL
        ) else {
            return nil
        }
        return (consumed.item, consumed.attachments.first?.data)
    }
}
