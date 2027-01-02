import Foundation
import Observation

public enum CockpitTab: Int, CaseIterable, Sendable {
    case sessions = 0
    case needsYou = 1
    case fleet = 2
}

public struct LoadedRolloverChapter: Sendable, Equatable, Identifiable {
    public var id: String { generation.sessionId }
    public let generation: RolloverChainGeneration
    public var events: [SessionEvent]
    public var hasMore: Bool
    public var earliestSeq: Int?

    public init(
        generation: RolloverChainGeneration,
        events: [SessionEvent],
        hasMore: Bool = false,
        earliestSeq: Int? = nil
    ) {
        self.generation = generation
        self.events = events
        self.hasMore = hasMore
        self.earliestSeq = earliestSeq ?? events.filter { $0.seq > 0 }.map(\.seq).min()
    }
}

public enum AppScenePhase: Sendable, Equatable {
    case active
    case inactive
    case background
}

public enum AppAppearanceMode: String, Codable, Sendable, CaseIterable, Identifiable {
    case system
    case light
    case dark

    public var id: String { rawValue }
}

public struct VoiceSheetRequest: Sendable, Equatable, Identifiable {
    public let id: UUID
    public let botQuery: String?

    public init(id: UUID = UUID(), botQuery: String? = nil) {
        self.id = id
        self.botQuery = botQuery
    }
}

public struct ShareHandoffRequest: Sendable, Equatable, Identifiable {
    public let id: UUID
    public let draftText: String
    public let rawText: String?
    public let urlString: String?
    public let userNote: String?
    public let imageData: Data?
    public let imageFilename: String?
    public let imageMimeType: String?
    public let attachments: [QuickForwardAttachment]
    public let hubId: String?
    public let botId: String?
    public let action: QuickForwardAction?
    public let autoSend: Bool?
    public let source: String?

    public init(
        id: UUID = UUID(),
        draftText: String,
        rawText: String? = nil,
        urlString: String? = nil,
        userNote: String? = nil,
        imageData: Data? = nil,
        imageFilename: String? = nil,
        imageMimeType: String? = nil,
        attachments: [QuickForwardAttachment] = [],
        hubId: String? = nil,
        botId: String? = nil,
        action: QuickForwardAction? = nil,
        autoSend: Bool? = nil,
        source: String? = nil
    ) {
        self.id = id
        self.draftText = draftText
        self.rawText = rawText
        self.urlString = urlString
        self.userNote = userNote
        self.imageData = imageData ?? attachments.first(where: { $0.mimeType.hasPrefix("image/") })?.data
        self.imageFilename = imageFilename ?? attachments.first(where: { $0.mimeType.hasPrefix("image/") })?.filename
        self.imageMimeType = imageMimeType ?? attachments.first(where: { $0.mimeType.hasPrefix("image/") })?.mimeType
        if attachments.isEmpty, let imageData, !imageData.isEmpty {
            self.attachments = [
                QuickForwardAttachment(
                    data: imageData,
                    filename: imageFilename ?? "shared.jpg",
                    mimeType: imageMimeType ?? "image/jpeg"
                ),
            ]
        } else {
            self.attachments = attachments
        }
        self.hubId = hubId
        self.botId = botId
        self.action = action
        self.autoSend = autoSend
        self.source = source
    }
}

public enum IntentDispatchOutcome: Sendable, Equatable {
    case noHubPaired
    case emptyPrompt
    case hubOffline(hubName: String)
    case noBotAvailable(hubName: String)
    case dispatched(hubName: String, botName: String, sessionId: String, prompt: String)
    case failed(hubName: String, message: String)
}

public enum IntentInboxOutcome: Sendable, Equatable {
    case noHubPaired
    case ready(hubName: String, inbox: InboxPayload, fromCache: Bool)
    case offlineNoCache(hubName: String)
}

/// Top-level `@MainActor @Observable` store managing multiple paired Hubs, active Hub sync state,
/// QR device pairing, deep-link navigation, privacy shield / memoryOnly purge, artifact fetching, and preferences.
@MainActor
@Observable
public final class MultiHubStore: SyncEngineDelegate {
    private struct PersistedHubNavigationState: Codable, Equatable {
        var selectedTabRaw: Int
        var selectedSessionId: String?
    }

    private static let hubsStorageKey = "nous.ios.hubs.v1"
    private static let activeHubKey = "nous.ios.activeHubId.v1"
    private static let navigationStateByHubKey = "nous.ios.navigationStateByHub.v1"
    private static let lastCreatedBotIdByHubKey = "nous.ios.lastCreatedBotIdByHub.v1"
    private static let voiceReleaseToSendKey = "nous.ios.voice.releaseToSend.v1"
    private static let requireFaceIdKey = "nous.ios.security.requireFaceIdHardL2.v1"
    private static let appearanceModeKey = "nous.ios.ui.appearanceMode.v1"

    public private(set) var hubs: [HubProfile] = []
    public var activeHubId: String?
    public var selectedTab: CockpitTab = .sessions {
        didSet {
            guard !isSuppressingNavigationPersistence, selectedTab != oldValue else { return }
            persistActiveHubNavigationState()
        }
    }
    public var selectedSessionId: String? {
        didSet {
            guard !isSuppressingNavigationPersistence, selectedSessionId != oldValue else { return }
            if selectedSessionId != nil, let hubId = activeHub?.id {
                pendingRestoreSessionIdByHub.removeValue(forKey: hubId)
            }
            persistActiveHubNavigationState()
        }
    }
    public var selectedWorkstreamId: String?
    public var selectedPluginTarget: PluginNavigationTarget? = nil
    public var selectedCollabRoomId: String? = nil
    public var pendingHighlightTurnIndex: Int? = nil
    public var pendingSidechatRoute: PendingSidechatRoute? = nil
    /// Most recently used Bot ID for new sessions on the active Hub (persisted per Hub when not `.memoryOnly`).
    public private(set) var lastCreatedBotId: String? = nil

    public private(set) var snapshot: CachedHubSnapshot = CachedHubSnapshot()
    /// Monotonic revision incremented ONLY when `snapshot` is replaced/mutated by authoritative sync/state transitions.
    /// High-frequency ephemeral deltas NEVER mutate `snapshot` or increment `snapshotRevision`.
    public private(set) var snapshotRevision: Int = 0
    /// Dedicated fine-grained `@Observable` store for 20Hz ephemeral streaming text, thinking,
    /// step count deltas, and live context token readings.
    public let liveStream = StreamingActivityStore()
    public private(set) var connectionStatus: ConnectionStatus = ConnectionStatus(badge: .offline)
    public private(set) var activeSessionEvents: [SessionEvent] = []
    public private(set) var activeSessionSubagentSummaries: [SubagentSummaryRecord] = []
    public private(set) var loadedSessionId: String? = nil
    /// Non-nil while `openSession` is actively hydrating an uncached session so the UI shows a
    /// loading indicator instead of flashing the empty-conversation onboarding view.
    public private(set) var isLoadingSessionId: String? = nil
    public private(set) var earliestLoadedSeq: Int? = nil
    public private(set) var hasMoreSessionEvents: Bool = false
    public private(set) var isLoadingEarlierEvents: Bool = false
    public private(set) var activeRolloverChain: RolloverChainResponse? = nil
    public private(set) var priorChapters: [LoadedRolloverChapter] = []
    public private(set) var isLoadingPreviousChapter: Bool = false
    public private(set) var isLoadingEarlierChapterEvents: Bool = false
    public private(set) var lastHistoryLoadError: String? = nil
    /// Backward-compatible forwarding accessors backed by `liveStream`.
    public var streamingText: String { liveStream.streamingText }
    public var streamingThinking: String { liveStream.streamingThinking }
    public private(set) var activeTurnStartedAtMs: Int64?
    public internal(set) var lastErrorMessage: String?
    public private(set) var revokedNotice: String?
    public private(set) var isSyncing: Bool = false
    public private(set) var isAppActive: Bool = true
    public private(set) var currentScenePhase: AppScenePhase = .active
    public private(set) var cronJobs: [CronJobRecord] = []
    public private(set) var providerCatalog: [ProviderCatalogEntry] = []
    public private(set) var pairedDevices: [ClientDeviceRecord] = []
    /// Scopes granted to the active paired device (populated from `GET /api/v1/devices/me` or cached `pairedDevices`).
    public internal(set) var activeDeviceScopes: [String]? = nil
    public internal(set) var races: [SessionRaceRecord] = []
    public internal(set) var collabRooms: [CollabRoomSummary] = []
    public internal(set) var collabRoomDetailsById: [String: CollabRoomDetailResponse] = [:]
    public internal(set) var collabRoomsUnsupportedByHub: Bool = false
    public internal(set) var activeApprovalGrants: [ApprovalGrantRecord] = []
    public internal(set) var hubDrainStatus: HubDrainStatus? = nil
    public internal(set) var hubLifecycleStatus: HubLifecycleStatusResponse? = nil
    public internal(set) var isLifecycleUnsupported: Bool = false
    public internal(set) var nativeCapabilitiesBySessionId: [String: ProviderNativeCapabilitiesSnapshot] = [:]
    public private(set) var nativeCapabilitiesByProviderKey: [String: ProviderNativeCapabilitiesSnapshot] = [:]
    public internal(set) var sessionQueuesBySessionId: [String: SessionQueueState] = [:]
    public private(set) var compactingSessionIds: Set<String> = []
    public internal(set) var observatoryOverview: ObservatoryOverview? = nil
    public internal(set) var observatoryRange: ObservatoryRange = .h24
    public internal(set) var anomalies: [AgentAnomalyRecord] = []
    public internal(set) var anomalySummary: AgentAnomalySummary? = nil
    public internal(set) var promptTemplates: [PromptTemplateSummary] = []
    public internal(set) var memoryCards: [MemoryCardSummary] = []
    public internal(set) var memoryQuotas: MemoryQuotasSnapshot? = nil
    public internal(set) var observatoryUnsupportedByHub: Bool = false
    public internal(set) var anomaliesUnsupportedByHub: Bool = false
    public internal(set) var promptTemplatesUnsupportedByHub: Bool = false
    public internal(set) var memoryCardsUnsupportedByHub: Bool = false
    public internal(set) var plugins: [PluginSummaryItem] = []
    public internal(set) var pluginsDir: String = ""
    public internal(set) var isLoadingPlugins: Bool = false
    public internal(set) var pluginsUnsupportedByHub: Bool = false
    public internal(set) var pluginsUpdatedEpoch: Int = 0
    public internal(set) var lastPluginsUpdatedEvent: PluginsUpdatedEvent? = nil
    public internal(set) var lastPluginSnapshotEvent: PluginSnapshotUpdatedEvent? = nil
    public internal(set) var pluginSnapshotEventRevision: Int = 0
    @ObservationIgnored internal var pluginBadgeRefreshTask: Task<Void, Never>? = nil
    /// Queued offline mutations for the active Hub awaiting FIFO replay with stable `Idempotency-Key`.
    public private(set) var pendingOfflineMutations: [OfflineQueuedMutation] = []
    /// True while `flushOfflineOutboxIfOnline()` is actively draining queued mutations.
    public private(set) var isFlushingOfflineOutbox: Bool = false
    /// Reusable Bark push template stored securely in Keychain across Hubs.
    public private(set) var savedBarkTemplate: SavedBarkTemplate?
    /// Queued cold-launch deep link route replayed once `connectActiveHub()` finishes.
    public private(set) var pendingDeepLinkRoute: DeepLinkRoute?
    /// Populated when a `nous://pair?v=1&data=...` deep link opens the app (e.g. from native iOS Camera).
    public var pendingPairingUri: String?
    /// Populated when `nous://voice` or `OpenNousVoiceDispatchIntent` triggers Voice Dispatch.
    public var pendingVoiceSheetRequest: VoiceSheetRequest?
    /// Populated when `nous://share` or the iOS Share Extension hands off text/URL/image into NousApp.
    public var pendingShareHandoff: ShareHandoffRequest?
    /// Non-blocking confirmation toast shown after a background Quick Forward succeeds or queues offline.
    public var pendingQuickForwardToast: QuickForwardToastBanner?
    /// User preferences for Cross-App Quick Forward (default Hub/Bot, action, session strategy, auto-send).
    public var quickForwardPreferences: QuickForwardPreferences {
        didSet {
            guard !isSuppressingQuickForwardPersistence, quickForwardPreferences != oldValue else { return }
            persistQuickForwardPreferences()
        }
    }
    #if DEBUG
    /// True when booted via `#if DEBUG -nous-showcase` so connectActiveHub() does not overwrite fixture state.
    public private(set) var isShowcaseMode: Bool = false
    #else
    /// Compile-time constant `false` in Release builds (all showcase storage and mock paths are stripped).
    public var isShowcaseMode: Bool { false }
    #endif
    public var isDemoMode: Bool { isShowcaseMode }

    /// App-layer hook invoked whenever a new deduplicated alert arrives over live WS or delta sync.
    public var onAlert: ((MobileAlertItem) -> Void)?
    /// App-layer hook invoked whenever `snapshot.inbox.actionableCount` changes so App Icon badge stays synced.
    public var onBadgeCountChanged: ((Int) -> Void)?

    public var voiceReleaseToSend: Bool {
        didSet { userDefaults.set(voiceReleaseToSend, forKey: Self.voiceReleaseToSendKey) }
    }

    public var requireFaceIdForHardL2: Bool {
        didSet { userDefaults.set(requireFaceIdForHardL2, forKey: Self.requireFaceIdKey) }
    }

    public var appearanceMode: AppAppearanceMode {
        didSet { userDefaults.set(appearanceMode.rawValue, forKey: Self.appearanceModeKey) }
    }

    internal let keychain: KeychainStore
    internal let cacheStore: EncryptedCacheStore
    internal let offlineOutbox: EncryptedOfflineOutbox
    private let biometricGuard: BiometricGuard
    internal let userDefaults: UserDefaults
    private let syncEngineFactory: (@MainActor (HubProfile, String, NousIdentity?, any SyncEngineDelegate) -> SyncEngine)?
    internal var pairingDirectTransportFactory: (@Sendable (URL) -> any HubTransport)? = nil
    internal var pairingRelayTransportFactory: (@Sendable (PairingQrRelayInfo, NousIdentity, Bool) throws -> any HubTransport)? = nil
    internal var transientTransportFactory: (@Sendable (HubProfile, String, NousIdentity?) async throws -> (transport: any HubTransport, cleanup: @Sendable () async -> Void))? = nil
    internal var activeEngine: SyncEngine?
    private struct InFlightOpenSession: Equatable {
        let hubId: String?
        let sessionId: String
        let epoch: Int
    }

    private var connectTask: Task<Void, Never>?
    private var connectEpoch: Int = 0
    private var openSessionEpoch: Int = 0
    @ObservationIgnored private var inFlightOpenSession: InFlightOpenSession? = nil
    @ObservationIgnored private var inFlightOpenSessionTask: Task<Void, Never>? = nil
    private var outboxFlushTask: Task<Void, Never>?
    private var lastOutboxFlushConnectEpoch: Int = -1
    private var backgroundEnteredAt: Date?
    private var isSuppressingNavigationPersistence = false
    private var isSuppressingQuickForwardPersistence = false
    private var pendingRestoreSessionIdByHub: [String: String] = [:]
    /// Per-session unsent composer drafts isolated across iPhone back-navigation and iPad split switching.
    @ObservationIgnored private var composerDraftsBySessionId: [String: String] = [:]
    /// Per-session uploaded draft attachments retained across navigation and session switches.
    @ObservationIgnored private var composerDraftAttachmentsBySessionId: [String: [ComposerDraftAttachment]] = [:]
    private var alertTracker = MobileAlertTracker()
    private let artifactCache = NSCache<NSString, NSData>()
    private let fileRawCache = NSCache<NSString, NSData>()
    #if DEBUG
    private var showcaseEventsBySessionId: [String: [SessionEvent]] = [:]
    private var showcaseEarlierPagesBySessionId: [String: [[SessionEvent]]] = [:]
    private var showcaseSnapshotsByHubId: [String: CachedHubSnapshot] = [:]
    private var showcaseDefaultSessionIdByHubId: [String: String] = [:]
    private var showcaseWorkstreamDetailsById: [String: WorkstreamDetail] = [:]
    private var showcaseWorkstreamDocsByKey: [String: WorkstreamDoc] = [:]
    private var showcaseFilePreviewsByPath: [String: FilePreviewResponse] = [:]
    private var showcaseFileRawDataByPath: [String: Data] = [:]
    private var showcaseWorkspaceTreesByKey: [String: WorkspaceTreeResponse] = [:]
    internal var showcaseObservatoryByRange: [ObservatoryRange: ObservatoryOverview] = [:]
    internal var showcaseAnomalies: [AgentAnomalyRecord] = []
    internal var showcasePromptTemplates: [PromptTemplateDetail] = []
    internal var showcaseMemoryCards: [MemoryCardDetail] = []
    internal var showcaseMemoryQuotas: MemoryQuotasSnapshot? = nil
    #endif

    public init(
        keychain: KeychainStore = KeychainStore(),
        cacheStore: EncryptedCacheStore? = nil,
        offlineOutbox: EncryptedOfflineOutbox? = nil,
        biometricGuard: BiometricGuard = BiometricGuard(),
        userDefaults: UserDefaults = .standard,
        syncEngineFactory: (@MainActor (HubProfile, String, NousIdentity?, any SyncEngineDelegate) -> SyncEngine)? = nil
    ) {
        self.keychain = keychain
        self.cacheStore = cacheStore ?? EncryptedCacheStore(keychain: keychain)
        self.offlineOutbox = offlineOutbox ?? EncryptedOfflineOutbox(keychain: keychain)
        self.biometricGuard = biometricGuard
        self.userDefaults = userDefaults
        self.syncEngineFactory = syncEngineFactory
        self.voiceReleaseToSend = userDefaults.bool(forKey: Self.voiceReleaseToSendKey)
        self.requireFaceIdForHardL2 = userDefaults.object(forKey: Self.requireFaceIdKey) == nil
            ? true
            : userDefaults.bool(forKey: Self.requireFaceIdKey)
        if let rawAppearance = userDefaults.string(forKey: Self.appearanceModeKey),
           let parsed = AppAppearanceMode(rawValue: rawAppearance) {
            self.appearanceMode = parsed
        } else {
            self.appearanceMode = .system
        }
        self.quickForwardPreferences = QuickForwardPreferencesStore.load(defaults: userDefaults)
        artifactCache.countLimit = 48
        artifactCache.totalCostLimit = 48 * 1024 * 1024
        fileRawCache.countLimit = 24
        fileRawCache.totalCostLimit = 32 * 1024 * 1024
        self.savedBarkTemplate = try? keychain.loadBarkTemplate()
        loadPersistedHubs()
        Task { await self.reloadPendingOfflineMutations() }
    }

    public var activeHub: HubProfile? {
        guard let id = activeHubId else { return hubs.first }
        return hubs.first(where: { $0.id == id }) ?? hubs.first
    }

    /// Whether the active paired device carries the `admin` scope (`nil` when scopes have not been fetched yet).
    public var activeDeviceHasAdminScope: Bool? {
        if let scopes = activeDeviceScopes {
            return DeviceMeResponse.hasAdminScope(scopes)
        }
        if let deviceId = activeHub?.deviceId,
           let record = pairedDevices.first(where: { $0.deviceId == deviceId }) {
            return record.hasAdminScope
        }
        return nil
    }

    internal var currentActiveEngine: SyncEngine? { activeEngine }

    internal var sharedEngine: SyncEngine? {
        activeEngine
    }

    internal var sharedBiometricGuard: BiometricGuard {
        biometricGuard
    }

    internal func setLastErrorMessage(_ message: String?) {
        lastErrorMessage = message
    }

    public func showError(_ message: String) {
        lastErrorMessage = message
    }
    public func clearError() {
        lastErrorMessage = nil
    }

    public func clearRevokedNotice() {
        revokedNotice = nil
    }

    public func composerDraft(for sessionId: String) -> String {
        composerDraftsBySessionId[sessionId] ?? ""
    }

    public func setComposerDraft(_ text: String, for sessionId: String) {
        guard !sessionId.isEmpty else { return }
        if text.isEmpty {
            composerDraftsBySessionId.removeValue(forKey: sessionId)
        } else {
            composerDraftsBySessionId[sessionId] = text
        }
    }

    public func clearComposerDraft(for sessionId: String) {
        composerDraftsBySessionId.removeValue(forKey: sessionId)
        composerDraftAttachmentsBySessionId.removeValue(forKey: sessionId)
    }

    public func composerDraftAttachments(for sessionId: String) -> [ComposerDraftAttachment] {
        guard !sessionId.isEmpty else { return [] }
        return composerDraftAttachmentsBySessionId[sessionId] ?? []
    }

    public func setComposerDraftAttachments(_ attachments: [ComposerDraftAttachment], for sessionId: String) {
        guard !sessionId.isEmpty else { return }
        if attachments.isEmpty {
            composerDraftAttachmentsBySessionId.removeValue(forKey: sessionId)
        } else {
            composerDraftAttachmentsBySessionId[sessionId] = attachments
        }
    }

    public func appendComposerDraftAttachment(_ attachment: ComposerDraftAttachment, for sessionId: String) {
        guard !sessionId.isEmpty else { return }
        var current = composerDraftAttachmentsBySessionId[sessionId] ?? []
        if let existingIdx = current.firstIndex(where: { $0.id == attachment.id }) {
            current[existingIdx] = attachment
        } else {
            current.append(attachment)
        }
        composerDraftAttachmentsBySessionId[sessionId] = current
    }

    public func removeComposerDraftAttachment(id: String, for sessionId: String) {
        guard !sessionId.isEmpty else { return }
        guard var current = composerDraftAttachmentsBySessionId[sessionId] else { return }
        current.removeAll(where: { $0.id == id })
        if current.isEmpty {
            composerDraftAttachmentsBySessionId.removeValue(forKey: sessionId)
        } else {
            composerDraftAttachmentsBySessionId[sessionId] = current
        }
    }

    public var orderedBotsForNewSession: [BotSummary] {
        SmartNewSessionPlanner.orderedBots(snapshot.bots, lastCreatedBotId: lastCreatedBotId)
    }

    public func recordLastCreatedBotId(_ botId: String) {
        let trimmed = botId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        lastCreatedBotId = trimmed
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let hub = activeHub else { return }
        if hub.storagePolicy == .memoryOnly {
            clearPersistedLastCreatedBotId(for: hub.id)
            return
        }
        var map = loadPersistedLastCreatedBotIdMap()
        map[hub.id] = trimmed
        savePersistedLastCreatedBotIdMap(map)
    }

    public func disconnectActiveHub() async {
        connectEpoch &+= 1
        connectTask?.cancel()
        connectTask = nil
        if let engine = activeEngine {
            activeEngine = nil
            await engine.stop()
        }
    }

    /// Crash-safe, deterministic merge for session events.
    /// Never uses `Dictionary(uniqueKeysWithValues:)` so duplicate `seq` (including `seq == 0`
    /// or optimistic events) can NEVER trigger a Swift `fatalError`.
    public nonisolated static func mergeSessionEvents(
        existing: [SessionEvent],
        incoming: [SessionEvent]
    ) -> [SessionEvent] {
        var positiveBySeq = Dictionary(
            existing.filter { $0.seq > 0 && $0.eventId?.hasPrefix("optimistic-") != true }.map { ($0.seq, $0) },
            uniquingKeysWith: { _, newer in newer }
        )
        for ev in incoming where ev.seq > 0 && ev.eventId?.hasPrefix("optimistic-") != true {
            positiveBySeq[ev.seq] = ev
        }

        let durableUserEvents: [SessionEvent] = positiveBySeq.values.filter {
            $0.kind == "user_msg" || $0.kind == "user_steer"
        }

        var ephemeralById: [String: SessionEvent] = [:]
        for ev in existing + incoming {
            let isOptimistic = ev.eventId?.hasPrefix("optimistic-") == true
            guard ev.seq <= 0 || isOptimistic else { continue }
            if isOptimistic, let text = ev.textContent {
                // Only deduplicate an optimistic bubble against a durable user event within a close
                // timestamp or turn window so repeated short prompts ("continue", "yes") never vanish.
                let matchedDurable = durableUserEvents.contains { durable in
                    guard durable.kind == ev.kind, durable.textContent == text else { return false }
                    let withinTimeWindow = ev.createdAt > 0 && durable.createdAt > 0
                        && abs(durable.createdAt - ev.createdAt) <= 120_000
                    let withinTurnWindow = ev.turnIndex > 0 && durable.turnIndex >= ev.turnIndex - 1
                    return withinTimeWindow || withinTurnWindow
                }
                if matchedDurable {
                    continue
                }
            }
            ephemeralById[ev.id] = ev
        }

        let sortedPositive = positiveBySeq.values.sorted { lhs, rhs in
            if lhs.seq != rhs.seq { return lhs.seq < rhs.seq }
            if lhs.createdAt != rhs.createdAt { return lhs.createdAt < rhs.createdAt }
            return lhs.id < rhs.id
        }
        let sortedEphemeral = ephemeralById.values.sorted { lhs, rhs in
            if lhs.createdAt != rhs.createdAt { return lhs.createdAt < rhs.createdAt }
            return lhs.id < rhs.id
        }
        return sortedPositive + sortedEphemeral
    }

    public var nextPreviousChapterGeneration: RolloverChainGeneration? {
        guard let chain = activeRolloverChain,
              chain.generations.count > 1,
              let currentId = loadedSessionId ?? selectedSessionId else {
            return nil
        }
        let earliestLoadedSessionId = priorChapters.first?.generation.sessionId ?? currentId
        guard let earliestIdx = chain.generations.firstIndex(where: { $0.sessionId == earliestLoadedSessionId }),
              earliestIdx > 0 else {
            return nil
        }
        return chain.generations[earliestIdx - 1]
    }

    public func resolveBot(matching query: String?) -> BotSummary? {
        NousIntentBotResolver.matchBot(query: query, in: snapshot.bots)
    }

    #if DEBUG
    // MARK: - Deterministic Showcase Hydration (`#if DEBUG -nous-showcase`)

    public func loadShowcaseState(
        hubs: [HubProfile],
        activeHubId: String?,
        connectionStatus: ConnectionStatus,
        snapshot: CachedHubSnapshot,
        eventsBySessionId: [String: [SessionEvent]],
        earlierPagesBySessionId: [String: [[SessionEvent]]] = [:],
        snapshotsByHubId: [String: CachedHubSnapshot] = [:],
        defaultSessionIdByHubId: [String: String] = [:],
        cronJobs: [CronJobRecord] = [],
        providerCatalog: [ProviderCatalogEntry] = [],
        pairedDevices: [ClientDeviceRecord] = [],
        workstreamDetailsById: [String: WorkstreamDetail] = [:],
        workstreamDocsByKey: [String: WorkstreamDoc] = [:],
        filePreviewsByPath: [String: FilePreviewResponse] = [:],
        fileRawDataByPath: [String: Data] = [:],
        workspaceTreesByKey: [String: WorkspaceTreeResponse] = [:],
        observatoryByRange: [ObservatoryRange: ObservatoryOverview] = [:],
        anomalies: [AgentAnomalyRecord] = [],
        promptTemplates: [PromptTemplateDetail] = [],
        memoryCards: [MemoryCardDetail] = [],
        memoryQuotas: MemoryQuotasSnapshot? = nil,
        nativeCapabilitiesBySessionId: [String: ProviderNativeCapabilitiesSnapshot] = [:],
        selectedTab: CockpitTab = .sessions,
        selectedSessionId: String? = nil,
        selectedWorkstreamId: String? = nil,
        streamingText: String = "",
        streamingThinking: String = ""
    ) {
        self.isShowcaseMode = true
        self.hubs = hubs
        self.activeHubId = activeHubId ?? hubs.first?.id
        self.connectionStatus = connectionStatus
        self.snapshot = snapshot
        self.snapshotRevision &+= 1
        self.liveStream.resetAll()
        self.showcaseEventsBySessionId = eventsBySessionId
        self.showcaseEarlierPagesBySessionId = earlierPagesBySessionId
        self.showcaseSnapshotsByHubId = snapshotsByHubId
        self.showcaseDefaultSessionIdByHubId = defaultSessionIdByHubId
        self.showcaseWorkstreamDetailsById = workstreamDetailsById
        self.showcaseWorkstreamDocsByKey = workstreamDocsByKey
        self.showcaseFilePreviewsByPath = filePreviewsByPath
        self.showcaseFileRawDataByPath = fileRawDataByPath
        self.showcaseWorkspaceTreesByKey = workspaceTreesByKey
        self.showcaseObservatoryByRange = observatoryByRange
        self.showcaseAnomalies = anomalies
        self.showcasePromptTemplates = promptTemplates
        self.showcaseMemoryCards = memoryCards
        self.showcaseMemoryQuotas = memoryQuotas
        self.nativeCapabilitiesBySessionId = nativeCapabilitiesBySessionId
        self.observatoryRange = .h24
        self.observatoryOverview = observatoryByRange[.h24] ?? observatoryByRange.values.first
        self.anomalies = anomalies
        self.anomalySummary = anomalies.isEmpty ? nil : AgentAnomalySummary.computed(from: anomalies)
        self.promptTemplates = promptTemplates.map { $0.toSummary() }
        self.memoryCards = memoryCards.map { $0.summaryRecord }
        self.memoryQuotas = memoryQuotas
        self.observatoryUnsupportedByHub = false
        self.anomaliesUnsupportedByHub = false
        self.promptTemplatesUnsupportedByHub = false
        self.memoryCardsUnsupportedByHub = false
        self.cronJobs = cronJobs
        self.providerCatalog = providerCatalog
        self.pairedDevices = pairedDevices
        withSuppressedNavigationPersistence {
            self.selectedTab = selectedTab
            self.selectedSessionId = selectedSessionId
        }
        self.loadedSessionId = selectedSessionId
        self.isLoadingSessionId = nil
        self.composerDraftsBySessionId.removeAll()
        self.composerDraftAttachmentsBySessionId.removeAll()
        self.lastCreatedBotId = nil
        self.selectedWorkstreamId = selectedWorkstreamId
        if let sid = selectedSessionId {
            self.activeSessionEvents = eventsBySessionId[sid] ?? []
            self.earliestLoadedSeq = self.activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).min()
            self.activeTurnStartedAtMs = snapshot.sessions.first(where: { $0.id == sid })?.activeTurnStartedAt
        } else {
            self.activeSessionEvents = []
            self.earliestLoadedSeq = nil
            self.activeTurnStartedAtMs = nil
        }
        self.activeRolloverChain = nil
        self.priorChapters = []
        self.liveStream.setActiveStream(sessionId: selectedSessionId, text: streamingText, thinking: streamingThinking)
        self.hasMoreSessionEvents = selectedSessionId != nil
        self.lastHistoryLoadError = nil
        self.lastErrorMessage = nil
        self.revokedNotice = nil
    }
    #endif

    // MARK: - Persistence (Non-Secret Hub Metadata Only)

    private func withSuppressedNavigationPersistence(_ body: () -> Void) {
        let previous = isSuppressingNavigationPersistence
        isSuppressingNavigationPersistence = true
        defer { isSuppressingNavigationPersistence = previous }
        body()
    }

    private func loadPersistedHubs() {
        if let data = userDefaults.data(forKey: Self.hubsStorageKey),
           let decoded = try? JSONDecoder().decode([HubProfile].self, from: data) {
            self.hubs = decoded
        }
        self.activeHubId = userDefaults.string(forKey: Self.activeHubKey) ?? hubs.first?.id
        prepareNavigationRestoreForActiveHub()
    }

    private func savePersistedHubs() {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        if let encoded = try? JSONEncoder().encode(hubs) {
            userDefaults.set(encoded, forKey: Self.hubsStorageKey)
        }
        userDefaults.set(activeHubId, forKey: Self.activeHubKey)
    }

    private func loadPersistedNavigationMap() -> [String: PersistedHubNavigationState] {
        guard let data = userDefaults.data(forKey: Self.navigationStateByHubKey),
              let decoded = try? JSONDecoder().decode([String: PersistedHubNavigationState].self, from: data) else {
            return [:]
        }
        return decoded
    }

    private func savePersistedNavigationMap(_ map: [String: PersistedHubNavigationState]) {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        if map.isEmpty {
            userDefaults.removeObject(forKey: Self.navigationStateByHubKey)
        } else if let encoded = try? JSONEncoder().encode(map) {
            userDefaults.set(encoded, forKey: Self.navigationStateByHubKey)
        }
    }

    private func clearPersistedNavigationState(for hubId: String) {
        pendingRestoreSessionIdByHub.removeValue(forKey: hubId)
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        var map = loadPersistedNavigationMap()
        guard map.removeValue(forKey: hubId) != nil else { return }
        savePersistedNavigationMap(map)
    }

    private func persistActiveHubNavigationState() {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let hub = activeHub else { return }
        // Honor `.memoryOnly` privacy policy: NEVER write session IDs or navigation breadcrumbs to disk
        if hub.storagePolicy == .memoryOnly {
            clearPersistedNavigationState(for: hub.id)
            return
        }
        var map = loadPersistedNavigationMap()
        map[hub.id] = PersistedHubNavigationState(
            selectedTabRaw: selectedTab.rawValue,
            selectedSessionId: selectedSessionId
        )
        savePersistedNavigationMap(map)
    }

    private func loadPersistedLastCreatedBotIdMap() -> [String: String] {
        guard let data = userDefaults.data(forKey: Self.lastCreatedBotIdByHubKey),
              let decoded = try? JSONDecoder().decode([String: String].self, from: data) else {
            return [:]
        }
        return decoded
    }

    private func savePersistedLastCreatedBotIdMap(_ map: [String: String]) {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        if map.isEmpty {
            userDefaults.removeObject(forKey: Self.lastCreatedBotIdByHubKey)
        } else if let encoded = try? JSONEncoder().encode(map) {
            userDefaults.set(encoded, forKey: Self.lastCreatedBotIdByHubKey)
        }
    }

    private func clearPersistedLastCreatedBotId(for hubId: String) {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        var map = loadPersistedLastCreatedBotIdMap()
        guard map.removeValue(forKey: hubId) != nil else { return }
        savePersistedLastCreatedBotIdMap(map)
    }

    private func loadLastCreatedBotIdForActiveHub() {
        guard let hub = activeHub else {
            lastCreatedBotId = nil
            return
        }
        if hub.storagePolicy == .memoryOnly {
            clearPersistedLastCreatedBotId(for: hub.id)
            lastCreatedBotId = nil
            return
        }
        lastCreatedBotId = loadPersistedLastCreatedBotIdMap()[hub.id]
    }

    private func prepareNavigationRestoreForActiveHub() {
        loadLastCreatedBotIdForActiveHub()
        withSuppressedNavigationPersistence {
            guard let hub = activeHub else {
                selectedTab = .sessions
                selectedSessionId = nil
                return
            }
            if hub.storagePolicy == .memoryOnly {
                clearPersistedNavigationState(for: hub.id)
                selectedTab = .sessions
                selectedSessionId = nil
                return
            }
            let map = loadPersistedNavigationMap()
            if let saved = map[hub.id] {
                selectedTab = CockpitTab(rawValue: saved.selectedTabRaw) ?? .sessions
                if let savedSessionId = saved.selectedSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !savedSessionId.isEmpty {
                    pendingRestoreSessionIdByHub[hub.id] = savedSessionId
                } else {
                    pendingRestoreSessionIdByHub.removeValue(forKey: hub.id)
                }
            } else {
                selectedTab = .sessions
                pendingRestoreSessionIdByHub.removeValue(forKey: hub.id)
            }
        }
    }

    private func restorePendingSessionIfEligible(from snapshot: CachedHubSnapshot) {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard pendingDeepLinkRoute == nil,
              selectedSessionId == nil,
              let hub = activeHub,
              hub.storagePolicy != .memoryOnly,
              let candidateId = pendingRestoreSessionIdByHub[hub.id] else {
            return
        }

        if let initialMatch = snapshot.sessions.first(where: { $0.id == candidateId }) {
            pendingRestoreSessionIdByHub.removeValue(forKey: hub.id)

            // Follow rollover chain if the previously viewed session rolled over to an active successor
            var resolved = initialMatch
            var visited: Set<String> = [resolved.id]
            while let nextId = resolved.rolledOverTo?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !nextId.isEmpty,
                  !visited.contains(nextId),
                  let nextSession = snapshot.sessions.first(where: { $0.id == nextId }) {
                visited.insert(nextId)
                resolved = nextSession
            }

            guard !resolved.archived else {
                // Archived sessions must not be restored; clear stale persisted session ID
                persistActiveHubNavigationState()
                return
            }

            selectedSessionId = resolved.id
            activeTurnStartedAtMs = resolved.isActiveTurn ? resolved.activeTurnStartedAt : nil
            let restoredHubId = hub.id
            let restoredEpoch = openSessionEpoch
            if activeEngine != nil {
                Task { @MainActor [weak self] in
                    guard let self,
                          self.activeHubId == restoredHubId,
                          self.selectedSessionId == resolved.id,
                          self.openSessionEpoch == restoredEpoch else {
                        return
                    }
                    await self.openSession(resolved.id)
                }
            }
            return
        }

        // If a non-capped snapshot arrived and the session no longer exists, drop the stale candidate
        let hasHydratedAuthoritativeList = !snapshot.isSessionListCapped
            && (snapshot.savedAtMs > 0 || snapshot.latestSyncSeq > 0 || !snapshot.sessions.isEmpty)
        if hasHydratedAuthoritativeList {
            pendingRestoreSessionIdByHub.removeValue(forKey: hub.id)
            persistActiveHubNavigationState()
        }
    }

    // MARK: - Pairing (`POST /api/v1/devices/pair`)

    public func pairHub(from rawQrInput: String, deviceLabel: String = "Nous iOS") async throws -> HubProfile {
        let payload = try PairingQrPayload.parse(from: rawQrInput)
        return try await pairHub(payload: payload, deviceLabel: deviceLabel)
    }

    public func pairHub(payload: PairingQrPayload, deviceLabel: String = "Nous iOS") async throws -> HubProfile {
        // Pre-validate expiry BEFORE dialing any Hub endpoint
        try payload.validateNotExpired()

        let identity = NousIdentity()
        let signatureB64 = try identity.signDevicePairing(
            ticket: payload.ticket,
            label: deviceLabel,
            platform: "ios"
        )
        let input = PairDeviceInput(
            ticket: payload.ticket,
            label: deviceLabel,
            platform: "ios",
            publicKeyPem: identity.publicKeyPem,
            signatureB64: signatureB64
        )
        let bodyData = try JSONEncoder().encode(input)

        let orderedUrls = payload.orderedDirectUrls
        let canUseRelayPairing = payload.relay != nil && payload.networkBoundary.allowsRelay
        guard !orderedUrls.isEmpty || canUseRelayPairing else {
            throw HubTransportError.disconnected("No reachable Hub URL or relay endpoint in pairing payload")
        }

        let directTimeoutSeconds: TimeInterval = canUseRelayPairing ? 2.5 : 5.0
        var attemptDiagnostics: [String] = []
        var pairResponse: PairDeviceResponse?

        for urlString in orderedUrls {
            guard let baseUrl = URL(string: urlString) else {
                attemptDiagnostics.append("\(urlString) (invalid URL)")
                continue
            }
            let direct: any HubTransport = pairingDirectTransportFactory?(baseUrl)
                ?? DirectTransport(baseUrl: baseUrl, deviceToken: "")
            do {
                let res = try await direct.request(
                    method: "POST",
                    path: "/api/v1/devices/pair",
                    headers: ["content-type": "application/json"],
                    body: bodyData,
                    timeoutSeconds: directTimeoutSeconds
                )
                await direct.close()
                if (200..<300).contains(res.status) {
                    pairResponse = try res.decode(PairDeviceResponse.self)
                    break
                } else if res.status == 401 {
                    // Distinguish pre-auth pairing ticket rejection from post-auth device revocation;
                    // fail immediately without falling back to relay.
                    let detail = res.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    throw HubTransportError.httpError(
                        status: 401,
                        body: detail.isEmpty
                            ? "Pairing ticket is invalid or expired. Generate a fresh QR code on your Hub."
                            : "Pairing ticket rejected: \(detail)"
                    )
                } else {
                    let detail = res.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    attemptDiagnostics.append("\(urlString) (HTTP \(res.status)\(detail.isEmpty ? "" : ": \(detail.prefix(120))"))")
                }
            } catch let err as HubTransportError {
                await direct.close()
                if case .httpError(let status, _) = err, status == 401 {
                    throw err
                }
                attemptDiagnostics.append("\(urlString) (\(err.localizedDescription))")
            } catch {
                await direct.close()
                attemptDiagnostics.append("\(urlString) (\(error.localizedDescription))")
            }
        }

        let allowInsecureWs = payload.relay.map { PairingQrPayload.isLoopbackUrlString($0.url) } ?? false

        // Automatic Zero-LAN / Off-VPN E2EE Relay-Bootstrap Pairing fallback
        if pairResponse == nil, canUseRelayPairing, let relayInfo = payload.relay {
            var relayTransport: (any HubTransport)?
            do {
                let transport: any HubTransport
                if let factory = pairingRelayTransportFactory {
                    transport = try factory(relayInfo, identity, allowInsecureWs)
                } else {
                    transport = try RelayTransport(
                        relayUrl: relayInfo.url,
                        roomId: relayInfo.roomId,
                        peerIdentity: identity,
                        hubPublicKeyPem: relayInfo.hubPublicKeyPem,
                        allowLocalInsecureWs: allowInsecureWs,
                        keepaliveIntervalSeconds: 0,
                        pairingMode: true
                    )
                }
                relayTransport = transport
                let res = try await transport.request(
                    method: "POST",
                    path: "/api/v1/devices/pair",
                    headers: ["content-type": "application/json"],
                    body: bodyData,
                    timeoutSeconds: 10
                )
                await transport.close()
                relayTransport = nil
                if (200..<300).contains(res.status) {
                    pairResponse = try res.decode(PairDeviceResponse.self)
                } else if res.status == 401 {
                    let detail = res.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    throw HubTransportError.httpError(
                        status: 401,
                        body: detail.isEmpty
                            ? "Pairing ticket is invalid or expired. Generate a fresh QR code on your Hub."
                            : "Pairing ticket rejected: \(detail)"
                    )
                } else {
                    let detail = res.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    attemptDiagnostics.append("relay \(relayInfo.url) (HTTP \(res.status)\(detail.isEmpty ? "" : ": \(detail.prefix(120))"))")
                }
            } catch let err as HubTransportError {
                if let relayTransport {
                    await relayTransport.close()
                }
                if case .httpError(let status, _) = err, status == 401 {
                    throw err
                }
                if case .unauthorized = err {
                    throw HubTransportError.httpError(
                        status: 401,
                        body: "Pairing ticket is invalid or expired. Generate a fresh QR code on your Hub."
                    )
                }
                attemptDiagnostics.append("relay \(relayInfo.url) (\(err.localizedDescription))")
            } catch {
                if let relayTransport {
                    await relayTransport.close()
                }
                attemptDiagnostics.append("relay \(relayInfo.url) (\(error.localizedDescription))")
            }
        }

        guard let response = pairResponse else {
            let summary = attemptDiagnostics.joined(separator: "; ")
            let prefix = canUseRelayPairing
                ? "Could not reach Hub via direct or E2EE relay"
                : "Could not reach Hub on any direct URL"
            throw HubTransportError.disconnected("\(prefix): \(summary)")
        }

        let responseHubId: String? = response.hubFingerprint.map { String($0.prefix(16)) }
        let relayHubId: String? = payload.relay.map { String($0.hubFingerprint.prefix(16)) }
        let hubId: String = responseHubId
            ?? relayHubId
            ?? response.hubInstanceId
            ?? "hub_\(UUID().uuidString.prefix(12))"

        let resolvedHubName: String = {
            if let serverName = response.hubName?.trimmingCharacters(in: .whitespacesAndNewlines),
               !serverName.isEmpty,
               !HubProfile.isRawHostPortName(serverName) {
                return serverName
            }
            if !HubProfile.isRawHostPortName(payload.hubName) {
                return payload.hubName
            }
            let prof = response.profileName ?? payload.profile
            return prof.isEmpty ? "Nous Hub" : "Nous (\(prof))"
        }()

        let profile = HubProfile(
            id: hubId,
            name: resolvedHubName,
            profileName: response.profileName ?? payload.profile,
            networkBoundary: payload.networkBoundary,
            directUrls: orderedUrls,
            relay: payload.networkBoundary == .intranetOnly ? nil : payload.relay,
            deviceId: response.device.deviceId,
            deviceFingerprint: identity.fingerprint,
            hubFingerprint: response.hubFingerprint ?? payload.relay?.hubFingerprint,
            storagePolicy: .ephemeralEncrypted,
            allowLocalInsecureRelayWs: allowInsecureWs
        )

        try keychain.saveIdentity(identity, hubId: hubId)
        try keychain.saveDeviceToken(response.deviceToken, hubId: hubId)

        hubs.removeAll(where: { $0.id == hubId })
        hubs.insert(profile, at: 0)
        activeHubId = hubId
        #if DEBUG
        isShowcaseMode = false
        #endif
        savePersistedHubs()

        await connectActiveHub(force: true)
        return profile
    }

    // MARK: - Hub Switching, Lifecycle & Policies

    private func resetActiveHubRuntimeState(for nextHubId: String?) {
        // Fence any in-flight openSession / history-pagination tasks from the previous Hub
        // so stale async completions can NEVER mutate the newly active Hub's session state.
        openSessionEpoch &+= 1
        inFlightOpenSession = nil
        inFlightOpenSessionTask?.cancel()
        inFlightOpenSessionTask = nil
        isLoadingEarlierEvents = false
        isLoadingPreviousChapter = false
        isLoadingEarlierChapterEvents = false

        withSuppressedNavigationPersistence {
            selectedSessionId = nil
        }
        loadedSessionId = nil
        isLoadingSessionId = nil
        composerDraftsBySessionId.removeAll()
        composerDraftAttachmentsBySessionId.removeAll()
        lastCreatedBotId = nil
        earliestLoadedSeq = nil
        selectedWorkstreamId = nil
        pendingHighlightTurnIndex = nil
        snapshot = CachedHubSnapshot()
        snapshotRevision &+= 1
        cronJobs = []
        providerCatalog = []
        pairedDevices = []
        activeDeviceScopes = nil
        resetOpsAndKnowledgeState()
        resetPluginsState()
        resetCollabRoomsState()
        activeSessionEvents = []
        activeSessionSubagentSummaries = []
        activeRolloverChain = nil
        priorChapters = []
        hasMoreSessionEvents = false
        lastHistoryLoadError = nil
        liveStream.resetAll()
        activeTurnStartedAtMs = nil
        pendingOfflineMutations = []
        races = []
        activeApprovalGrants = []
        hubDrainStatus = nil
        hubLifecycleStatus = nil
        isLifecycleUnsupported = false
        nativeCapabilitiesBySessionId = [:]
        nativeCapabilitiesByProviderKey = [:]
        compactingSessionIds = []
        alertTracker.reset(for: nextHubId)
        artifactCache.removeAllObjects()
        fileRawCache.removeAllObjects()
    }

    public func switchHub(to hubId: String) async {
        guard hubs.contains(where: { $0.id == hubId }) else { return }
        activeHubId = hubId
        resetActiveHubRuntimeState(for: hubId)
        prepareNavigationRestoreForActiveHub()
        savePersistedHubs()
        #if DEBUG
        if isShowcaseMode {
            if let hubSnapshot = showcaseSnapshotsByHubId[hubId] {
                snapshot = hubSnapshot
                snapshotRevision &+= 1
                if let restoredSid = showcaseDefaultSessionIdByHubId[hubId],
                   hubSnapshot.sessions.contains(where: { $0.id == restoredSid && !$0.archived }) {
                    await openSession(restoredSid)
                }
            }
            return
        }
        #endif
        await reloadPendingOfflineMutations()
        await connectActiveHub(force: true)
    }

    public func renameHub(_ hubId: String, to newName: String) {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let idx = hubs.firstIndex(where: { $0.id == hubId }) else { return }
        hubs[idx].name = trimmed
        savePersistedHubs()
    }

    public func updateDirectUrls(_ urls: [String], for hubId: String) async {
        guard let idx = hubs.firstIndex(where: { $0.id == hubId }) else { return }
        var seen = Set<String>()
        let cleaned = urls
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0).inserted }
        guard !cleaned.isEmpty else { return }
        hubs[idx].directUrls = cleaned
        savePersistedHubs()
        if activeHubId == hubId && !isShowcaseMode {
            await connectActiveHub(force: true)
        }
    }

    public func saveBarkTemplate(_ template: SavedBarkTemplate) {
        try? keychain.saveBarkTemplate(template)
        self.savedBarkTemplate = template
    }

    public func clearBarkTemplate() {
        try? keychain.deleteBarkTemplate()
        self.savedBarkTemplate = nil
    }

    /// Serialized active-Hub connection entrypoint.
    /// When `force == false` and a connection attempt is already in flight, awaits the existing task
    /// instead of tearing down and racing an active transport.
    public func connectActiveHub(force: Bool = false) async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        if !force, let existingTask = connectTask {
            await existingTask.value
            return
        }

        connectEpoch &+= 1
        let myEpoch = connectEpoch
        let previousTask = connectTask
        previousTask?.cancel()

        let task = Task { @MainActor [weak self] in
            if let previousTask {
                await previousTask.value
            }
            guard let self, self.connectEpoch == myEpoch else { return }
            await self.performConnectActiveHub(epoch: myEpoch)
        }
        connectTask = task
        await task.value
        if connectEpoch == myEpoch {
            connectTask = nil
        }
    }

    private func performConnectActiveHub(epoch: Int) async {
        if let engine = activeEngine {
            activeEngine = nil
            await engine.stop()
        }
        guard connectEpoch == epoch else { return }

        guard let hub = activeHub else {
            snapshot = CachedHubSnapshot()
            pendingOfflineMutations = []
            connectionStatus = ConnectionStatus(badge: .offline)
            resetOpsAndKnowledgeState()
            resetPluginsState()
            resetCollabRoomsState()
            onBadgeCountChanged?(0)
            return
        }

        await reloadPendingOfflineMutations()
        isSyncing = true
        lastErrorMessage = nil
        revokedNotice = nil
        defer {
            if connectEpoch == epoch {
                isSyncing = false
            }
        }

        let token = (try? keychain.loadDeviceToken(hubId: hub.id)) ?? ""
        let identity = try? keychain.loadIdentity(hubId: hub.id)

        let engine: SyncEngine
        if let factory = syncEngineFactory {
            engine = factory(hub, token, identity, self)
        } else {
            let router = SmartRouter(
                hub: hub,
                deviceToken: token,
                identity: identity,
                onStatusChanged: { [weak self] status in
                    Task { @MainActor in
                        guard let self, self.connectEpoch == epoch else { return }
                        self.applyConnectionStatus(status)
                    }
                }
            )

            engine = SyncEngine(
                hub: hub,
                router: router,
                cacheStore: cacheStore,
                offlineOutbox: offlineOutbox,
                biometricGuard: biometricGuard,
                delegate: self
            )
        }
        self.activeEngine = engine

        do {
            try await engine.start()
            guard connectEpoch == epoch else {
                await engine.stop()
                return
            }
            Task { await self.refreshAuxiliaryData() }
            await replayPendingDeepLinkIfNeeded()
            if let existingFlush = outboxFlushTask {
                await existingFlush.value
            } else if lastOutboxFlushConnectEpoch != epoch {
                lastOutboxFlushConnectEpoch = epoch
                await flushOfflineOutboxIfOnline()
            }
        } catch {
            guard connectEpoch == epoch else {
                await engine.stop()
                return
            }
            lastErrorMessage = error.localizedDescription
            connectionStatus = ConnectionStatus(badge: .offline)
        }
    }

    public func refreshActiveHub() async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine else {
            await connectActiveHub()
            return
        }
        isSyncing = true
        defer { isSyncing = false }
        do {
            try await engine.refreshDelta()
            lastErrorMessage = nil
            await refreshAuxiliaryData()
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    /// Reconnects immediately when the active Hub is offline, or refreshes delta state if already connected.
    public func reconnectActiveHub() async {
        #if DEBUG
        if isShowcaseMode {
            if connectionStatus.badge == .offline {
                connectionStatus = ConnectionStatus(badge: .directLan, rttMs: 9, endpointDescription: activeHub?.directUrls.first)
            }
            return
        }
        #endif
        if activeEngine == nil || connectionStatus.badge == .offline {
            await connectActiveHub()
        } else {
            await refreshActiveHub()
        }
    }

    public func refreshAuxiliaryData() async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine else { return }
        if let jobs = try? await engine.fetchCronJobs() {
            self.cronJobs = jobs
        }
        if let catalog = try? await engine.fetchProviderModels() {
            self.providerCatalog = catalog
        }
        if let devices = try? await engine.fetchDevices() {
            self.pairedDevices = devices
            if self.activeDeviceScopes == nil,
               let deviceId = activeHub?.deviceId,
               let match = devices.first(where: { $0.deviceId == deviceId }) {
                self.activeDeviceScopes = match.scopes
            }
        }
        _ = await refreshActiveDeviceScopes()
        await refreshArenaAndGovernanceAuxiliary()
        await refreshCollabRoomsAuxiliary()
        _ = await fetchPlugins()
    }

    public func removeHub(_ hubId: String) async {
        if activeHubId == hubId {
            await disconnectActiveHub()
        }
        try? await cacheStore.selfDestruct(hubId: hubId)
        try? await offlineOutbox.wipe(hubId: hubId)
        clearPersistedNavigationState(for: hubId)
        clearPersistedLastCreatedBotId(for: hubId)
        hubs.removeAll(where: { $0.id == hubId })
        if quickForwardPreferences.defaultHubId == hubId {
            var updatedPrefs = quickForwardPreferences
            updatedPrefs.defaultHubId = nil
            updatedPrefs.defaultBotId = nil
            quickForwardPreferences = updatedPrefs
        }
        if activeHubId == hubId {
            activeHubId = hubs.first?.id
            resetActiveHubRuntimeState(for: activeHubId)
            prepareNavigationRestoreForActiveHub()
        }
        savePersistedHubs()
        await connectActiveHub(force: true)
    }

    public func updateStoragePolicy(_ policy: StoragePolicy, for hubId: String) async {
        guard let idx = hubs.firstIndex(where: { $0.id == hubId }) else { return }
        hubs[idx].storagePolicy = policy
        savePersistedHubs()
        if policy == .memoryOnly {
            clearPersistedNavigationState(for: hubId)
            clearPersistedLastCreatedBotId(for: hubId)
            try? await cacheStore.clearCache(hubId: hubId)
            try? await offlineOutbox.enforceMemoryOnly(hubId: hubId)
        }
        if activeHubId == hubId && !isShowcaseMode {
            await connectActiveHub(force: true)
        }
    }

    public func updateCacheTtlDays(_ ttlDays: Int, for hubId: String) {
        guard let idx = hubs.firstIndex(where: { $0.id == hubId }) else { return }
        hubs[idx].cacheTtlDays = max(1, min(90, ttlDays))
        savePersistedHubs()
    }

    public func clearCache(for hubId: String) async {
        try? await cacheStore.clearCache(hubId: hubId)
        artifactCache.removeAllObjects()
        fileRawCache.removeAllObjects()
        if activeHubId == hubId && !isShowcaseMode {
            activeSessionEvents = []
        }
    }

    /// Invoked when app transitions between `.active`, `.inactive`, and `.background`.
    /// `.inactive` (e.g. Face ID prompt, permission alert, Control Center) does NOT mark
    /// `backgroundEnteredAt`, avoiding spurious reconnects or `memoryOnly` wipes.
    public func handleScenePhaseChanged(_ phase: AppScenePhase) {
        self.currentScenePhase = phase
        switch phase {
        case .inactive:
            self.isAppActive = false
            return

        case .background:
            self.isAppActive = false
            #if DEBUG
            guard !isShowcaseMode else { return }
            #endif
            if backgroundEnteredAt == nil {
                backgroundEnteredAt = Date()
            }

        case .active:
            self.isAppActive = true
            #if DEBUG
            guard !isShowcaseMode else { return }
            #endif
            guard let enteredAt = backgroundEnteredAt else {
                // Initial cold-launch `.active` or return from `.inactive` (Face ID / alert) -> no-op
                return
            }
            let elapsed = Date().timeIntervalSince(enteredAt)
            backgroundEnteredAt = nil
            guard activeHub != nil else { return }
            guard !isSyncing && connectTask == nil else { return }

            Task {
                if elapsed > 300, activeHub?.storagePolicy == .memoryOnly {
                    if let hid = activeHubId {
                        await cacheStore.clearMemoryCache(hubId: hid)
                        await offlineOutbox.clearMemory(hubId: hid)
                    }
                    self.snapshot = CachedHubSnapshot()
                    self.activeSessionEvents = []
                    self.pendingOfflineMutations = []
                    self.composerDraftsBySessionId.removeAll()
                    self.composerDraftAttachmentsBySessionId.removeAll()
                    self.lastCreatedBotId = nil
                }
                if self.activeEngine == nil || self.connectionStatus.badge == .offline {
                    await self.connectActiveHub()
                } else {
                    if let engine = self.activeEngine {
                        await engine.ensureRealtimeConnected()
                    }
                    await self.refreshActiveHub()
                }
                if let sid = self.selectedSessionId {
                    await self.refreshOpenSessionEvents(sid)
                }
            }
        }
    }

    /// Legacy Bool convenience overload forwarding to `handleScenePhaseChanged(_ phase: AppScenePhase)`.
    public func handleScenePhaseChanged(isActive: Bool) {
        handleScenePhaseChanged(isActive ? .active : .background)
    }

    // MARK: - Deep Link Routing (`nous://open`, `nous://pair`, `nous://voice`, `nous://dispatch`)

    public func handleDeepLink(_ url: URL) async {
        guard let link = NousDeepLink.parse(url) else { return }
        switch link {
        case .pair(let uri, _):
            self.pendingPairingUri = uri
            return

        case .voice(let route):
            await switchHubIfMatched(route.hubId)
            self.pendingVoiceSheetRequest = VoiceSheetRequest(botQuery: route.botQuery)
            return

        case .needsYou(let route):
            await switchHubIfMatched(route.hubId)
            self.selectedTab = .needsYou
            return

        case .share(let route):
            let queued = NousSharedContainerStore.consumeSharedItemWithAttachments(id: route.handoffId)
            let draftText: String
            if let queuedText = queued?.item.composedDraftText, !queuedText.isEmpty {
                draftText = queuedText
            } else {
                draftText = route.composedDraftText
            }
            let effectiveUrl = queued?.item.url ?? route.url
            let effectiveRawText = queued?.item.text ?? route.text
            let effectiveNote = queued?.item.note ?? route.note
            let effectiveAction = route.action ?? QuickForwardAction.parse(queued?.item.actionRaw)
            let effectiveAutoSend = route.autoSend ?? queued?.item.autoSend
            let attachments: [QuickForwardAttachment] = (queued?.attachments ?? []).map {
                QuickForwardAttachment(data: $0.data, filename: $0.filename, mimeType: $0.mimeType)
            }
            if !draftText.isEmpty || !attachments.isEmpty || route.source == "clipboard" {
                self.pendingShareHandoff = ShareHandoffRequest(
                    draftText: draftText,
                    rawText: effectiveRawText,
                    urlString: effectiveUrl,
                    userNote: effectiveNote,
                    attachments: attachments,
                    hubId: route.hubId,
                    botId: route.botId,
                    action: effectiveAction,
                    autoSend: effectiveAutoSend,
                    source: route.source
                )
            }
            return

        case .dispatch(let route):
            await switchHubIfMatched(route.hubId)
            let outcome = await dispatchFromIntent(prompt: route.prompt, botName: route.botQuery)
            switch outcome {
            case .dispatched:
                break
            case .noHubPaired:
                lastErrorMessage = "Pair a Nous Hub first to dispatch tasks."
            case .hubOffline(let hubName):
                lastErrorMessage = "\(hubName) is currently unreachable."
            case .noBotAvailable(let hubName):
                lastErrorMessage = "No Bot is available on \(hubName)."
            case .failed(_, let message):
                lastErrorMessage = message
            case .emptyPrompt:
                break
            }
            return

        case .open(let route):
            if !isShowcaseMode && !hubs.isEmpty && (connectTask != nil || activeEngine == nil) {
                self.pendingDeepLinkRoute = route
                return
            }
            await applyOpenDeepLinkRoute(route)
        }
    }

    private func replayPendingDeepLinkIfNeeded() async {
        guard let queued = pendingDeepLinkRoute else { return }
        pendingDeepLinkRoute = nil
        await applyOpenDeepLinkRoute(queued)
    }

    private func applyOpenDeepLinkRoute(_ route: DeepLinkRoute) async {
        await switchHubIfMatched(route.hubId)
        if route.prefersNeedsYouTab {
            selectedTab = .needsYou
        } else if let sid = route.sessionId {
            selectedTab = .sessions
            await openSession(sid)
        }
    }

    public func switchHubIfMatched(_ targetHub: String?) async {
        guard let targetHub, !targetHub.isEmpty else { return }
        if let match = hubs.first(where: {
            $0.id == targetHub ||
            $0.profileName == targetHub ||
            ($0.hubFingerprint?.hasPrefix(targetHub) == true)
        }) {
            if match.id != activeHubId {
                await switchHub(to: match.id)
            }
        }
    }

    // MARK: - AppIntents Direct Execution Helpers

    public func dispatchFromIntent(prompt: String, botName: String?) async -> IntentDispatchOutcome {
        let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPrompt.isEmpty else {
            return .emptyPrompt
        }
        guard let hub = activeHub else {
            return .noHubPaired
        }

        if !isShowcaseMode {
            if activeEngine == nil || connectionStatus.badge == .offline {
                await connectActiveHub()
            } else if snapshot.bots.isEmpty {
                await refreshActiveHub()
            }
            guard activeEngine != nil, connectionStatus.badge != .offline else {
                return .hubOffline(hubName: hub.name)
            }
        }

        let resolution = NousIntentBotResolver.resolve(
            botName: botName,
            prompt: cleanPrompt,
            bots: snapshot.bots
        )
        if let unmatchedQuery = resolution.unmatchedBotQuery {
            let message = "No Bot matching \"\(unmatchedQuery)\" was found on \(hub.name)."
            lastErrorMessage = message
            return .failed(hubName: hub.name, message: message)
        }
        guard let bot = resolution.targetBot else {
            return .noBotAvailable(hubName: hub.name)
        }

        let effectivePrompt = resolution.effectivePrompt.isEmpty ? cleanPrompt : resolution.effectivePrompt

        #if DEBUG
        if isShowcaseMode {
            await startNewSession(
                botId: bot.id,
                title: String(effectivePrompt.prefix(48)),
                initialPrompt: effectivePrompt
            )
            return .dispatched(
                hubName: hub.name,
                botName: bot.name,
                sessionId: selectedSessionId ?? "sess_intent",
                prompt: effectivePrompt
            )
        }
        #endif

        guard let engine = activeEngine else {
            return .hubOffline(hubName: hub.name)
        }
        do {
            let created = try await engine.createSession(
                botId: bot.id,
                title: String(effectivePrompt.prefix(48)),
                projectId: bot.defaultProjectId,
                model: nil,
                effort: nil
            )
            selectedTab = .sessions
            selectedSessionId = created.id
            _ = try await engine.submitTurn(sessionId: created.id, prompt: effectivePrompt, artifacts: [])
            try? await engine.refreshDelta()
            return .dispatched(
                hubName: hub.name,
                botName: bot.name,
                sessionId: created.id,
                prompt: effectivePrompt
            )
        } catch {
            lastErrorMessage = error.localizedDescription
            return .failed(hubName: hub.name, message: error.localizedDescription)
        }
    }

    public func fetchInboxForIntent() async -> IntentInboxOutcome {
        guard let hub = activeHub else {
            return .noHubPaired
        }
        #if DEBUG
        if isShowcaseMode {
            return .ready(hubName: hub.name, inbox: snapshot.inbox, fromCache: false)
        }
        #endif
        if activeEngine == nil || connectionStatus.badge == .offline {
            await connectActiveHub()
        } else {
            await refreshActiveHub()
        }
        if connectionStatus.badge != .offline {
            return .ready(hubName: hub.name, inbox: snapshot.inbox, fromCache: false)
        }
        if let cached = try? await cacheStore.loadSnapshot(
            hubId: hub.id,
            policy: hub.storagePolicy,
            ttlDays: hub.cacheTtlDays
        ) {
            self.snapshot = cached
            return .ready(hubName: hub.name, inbox: cached.inbox, fromCache: true)
        }
        if snapshot.savedAtMs > 0 {
            return .ready(hubName: hub.name, inbox: snapshot.inbox, fromCache: true)
        }
        return .offlineNoCache(hubName: hub.name)
    }

    // MARK: - Session & Inbox Actions

    public static let maxAutoSkipToolOnlyPages = 4
    public static let minInitialVisibleTurns = 4
    public static let minLoadEarlierVisibleItems = 6
    public static let minMessagesBeforeAutoPreloadChapter = 6
    public static let initialHistoryEventLimit = 80
    public static let initialHistoryTurnsLimit = 5
    public static let earlierHistoryEventLimit = 35
    public static let earlierHistoryTurnsLimit = 4

    private static func countConversationalVisible(_ events: [SessionEvent]) -> Int {
        events.reduce(into: 0) { count, ev in
            if ev.isConversationalVisible { count += 1 }
        }
    }

    private static func countDistinctVisibleTurns(_ events: [SessionEvent]) -> Int {
        var turns = Set<Int>()
        for ev in events where ev.isConversationalVisible {
            turns.insert(ev.turnIndex)
        }
        return turns.count
    }

    private static func mergeSubagentSummaries(
        existing: [SubagentSummaryRecord],
        incoming: [SubagentSummaryRecord]
    ) -> [SubagentSummaryRecord] {
        guard !incoming.isEmpty else { return existing }
        var byId = Dictionary(existing.map { ($0.subagentId, $0) }, uniquingKeysWith: { _, newer in newer })
        for item in incoming {
            byId[item.subagentId] = item
        }
        return byId.values.sorted { lhs, rhs in
            if lhs.turnIndex != rhs.turnIndex { return lhs.turnIndex < rhs.turnIndex }
            if lhs.startedAt != rhs.startedAt { return lhs.startedAt < rhs.startedAt }
            return lhs.subagentId < rhs.subagentId
        }
    }

    public func openSession(_ sessionId: String, forceFullReload: Bool = false) async {
        let currentHubId = activeHubId

        // Coalesce concurrent overlapping `openSession` calls for the same `(activeHubId, sessionId)`
        // (e.g. 0ms cache auto-restore racing against `ConversationDetailView.task(id:)`) so we never
        // abort/restart an in-flight hydration or emit back-to-back List mutation bursts.
        if !forceFullReload,
           let inFlight = inFlightOpenSession,
           inFlight.hubId == currentHubId,
           inFlight.sessionId == sessionId,
           inFlight.epoch == openSessionEpoch,
           let existingTask = inFlightOpenSessionTask {
            selectedCollabRoomId = nil
            selectedSessionId = sessionId
            await existingTask.value
            return
        }

        let isSwitchingSession = (loadedSessionId != sessionId)
        selectedCollabRoomId = nil
        selectedSessionId = sessionId
        openSessionEpoch &+= 1
        let myEpoch = openSessionEpoch
        inFlightOpenSessionTask?.cancel()
        inFlightOpenSessionTask = nil
        inFlightOpenSession = nil

        if isSwitchingSession || forceFullReload {
            if !isShowcaseMode {
                isLoadingSessionId = sessionId
            }
            loadedSessionId = sessionId
            activeSessionEvents = []
            activeSessionSubagentSummaries = []
            earliestLoadedSeq = nil
            activeRolloverChain = nil
            priorChapters = []
            liveStream.clearStream(for: sessionId, selectedSessionId: selectedSessionId)
            hasMoreSessionEvents = false
            lastHistoryLoadError = nil
        }

        #if DEBUG
        if isShowcaseMode {
            isLoadingSessionId = nil
            let events = showcaseEventsBySessionId[sessionId] ?? []
            let nextEvents = Self.mergeSessionEvents(existing: [], incoming: events)
            if activeSessionEvents != nextEvents {
                activeSessionEvents = nextEvents
            }
            earliestLoadedSeq = activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).min()
            activeTurnStartedAtMs = snapshot.sessions.first(where: { $0.id == sessionId })?.activeTurnStartedAt
            hasMoreSessionEvents = !activeSessionEvents.isEmpty
            return
        }
        #endif

        guard let engine = activeEngine else {
            if openSessionEpoch == myEpoch {
                isLoadingSessionId = nil
            }
            return
        }

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performOpenSession(
                sessionId: sessionId,
                hubId: currentHubId,
                engine: engine,
                epoch: myEpoch,
                isSwitchingSession: isSwitchingSession,
                forceFullReload: forceFullReload
            )
        }
        inFlightOpenSession = InFlightOpenSession(hubId: currentHubId, sessionId: sessionId, epoch: myEpoch)
        inFlightOpenSessionTask = task
        await task.value
        if inFlightOpenSession?.epoch == myEpoch {
            inFlightOpenSession = nil
            inFlightOpenSessionTask = nil
        }
    }

    private func performOpenSession(
        sessionId: String,
        hubId: String?,
        engine: SyncEngine,
        epoch myEpoch: Int,
        isSwitchingSession: Bool,
        forceFullReload: Bool
    ) async {
        defer {
            if openSessionEpoch == myEpoch && isLoadingSessionId == sessionId {
                isLoadingSessionId = nil
            }
        }
        await engine.setActiveSession(sessionId)

        let cached = forceFullReload ? [] : await engine.loadCachedEvents(sessionId: sessionId)
        guard openSessionEpoch == myEpoch && activeHubId == hubId && selectedSessionId == sessionId else { return }

        if isSwitchingSession || forceFullReload {
            let nextEvents = Self.mergeSessionEvents(existing: [], incoming: cached)
            if activeSessionEvents != nextEvents {
                activeSessionEvents = nextEvents
            }
        } else if !cached.isEmpty && activeSessionEvents.isEmpty {
            let nextEvents = Self.mergeSessionEvents(existing: [], incoming: cached)
            if activeSessionEvents != nextEvents {
                activeSessionEvents = nextEvents
            }
        }
        if !activeSessionEvents.isEmpty && isLoadingSessionId == sessionId {
            isLoadingSessionId = nil
        }
        earliestLoadedSeq = activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).min()
        if let earliest = earliestLoadedSeq, earliest > 1 {
            hasMoreSessionEvents = true
        }

        if let summary = snapshot.sessions.first(where: { $0.id == sessionId }) {
            activeTurnStartedAtMs = summary.activeTurnStartedAt
        }

        do {
            let afterSeq = forceFullReload ? nil : activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).max()
            let res = try await engine.fetchSessionEvents(
                sessionId: sessionId,
                afterSeq: afterSeq,
                tail: Self.initialHistoryEventLimit,
                limit: Self.initialHistoryEventLimit,
                turnsLimit: Self.initialHistoryTurnsLimit
            )
            guard openSessionEpoch == myEpoch && activeHubId == hubId && selectedSessionId == sessionId else { return }

            if afterSeq != nil {
                let nextEvents = Self.mergeSessionEvents(existing: activeSessionEvents, incoming: res.events)
                if activeSessionEvents != nextEvents {
                    activeSessionEvents = nextEvents
                }
                earliestLoadedSeq = activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).min()
                // NEVER overwrite `hasMoreSessionEvents = false` from an `afterSeq` incremental sync
                if let earliest = earliestLoadedSeq, earliest > 1 {
                    hasMoreSessionEvents = true
                }
            } else {
                let nextEvents = Self.mergeSessionEvents(existing: [], incoming: res.events)
                if activeSessionEvents != nextEvents {
                    activeSessionEvents = nextEvents
                }
                earliestLoadedSeq = activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).min()
                hasMoreSessionEvents = res.hasMore
            }
            if isLoadingSessionId == sessionId {
                isLoadingSessionId = nil
            }
            if let incomingSummaries = res.subagentSummaries, !incomingSummaries.isEmpty {
                activeSessionSubagentSummaries = Self.mergeSubagentSummaries(
                    existing: afterSeq != nil ? activeSessionSubagentSummaries : [],
                    incoming: incomingSummaries
                )
            }
            activeTurnStartedAtMs = res.activeTurnStartedAt ?? res.session?.activeTurnStartedAt
            let hydratedText = (res.liveText?.isEmpty == false) ? (res.liveText ?? "") : liveStream.streamingText
            let hydratedThinking = (res.liveThinking?.isEmpty == false) ? (res.liveThinking ?? "") : liveStream.streamingThinking
            if (res.liveText?.isEmpty == false) || (res.liveThinking?.isEmpty == false) {
                liveStream.setActiveStream(sessionId: sessionId, text: hydratedText, thinking: hydratedThinking)
            }

            // Backfill earlier turns when cached/initial visible turns < minInitialVisibleTurns & hasMore
            var autoPages = 0
            while Self.countDistinctVisibleTurns(activeSessionEvents) < Self.minInitialVisibleTurns
                    && hasMoreSessionEvents
                    && autoPages < Self.maxAutoSkipToolOnlyPages {
                guard let earliest = earliestLoadedSeq, earliest > 1 else {
                    hasMoreSessionEvents = false
                    break
                }
                let olderRes = try await engine.fetchSessionEvents(
                    sessionId: sessionId,
                    beforeSeq: earliest,
                    limit: Self.earlierHistoryEventLimit,
                    turnsLimit: Self.earlierHistoryTurnsLimit
                )
                guard openSessionEpoch == myEpoch && activeHubId == hubId && selectedSessionId == sessionId else { return }
                let prevEarliest = earliestLoadedSeq
                let nextEvents = Self.mergeSessionEvents(existing: activeSessionEvents, incoming: olderRes.events)
                if activeSessionEvents != nextEvents {
                    activeSessionEvents = nextEvents
                }
                if let olderSummaries = olderRes.subagentSummaries, !olderSummaries.isEmpty {
                    activeSessionSubagentSummaries = Self.mergeSubagentSummaries(
                        existing: activeSessionSubagentSummaries,
                        incoming: olderSummaries
                    )
                }
                earliestLoadedSeq = activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).min()
                hasMoreSessionEvents = olderRes.hasMore
                autoPages += 1
                if olderRes.events.isEmpty || earliestLoadedSeq == prevEarliest {
                    break
                }
            }

            // Fetch rollover chain in the background and auto-preload adjacent prior chapter
            // when the active rolled-over session has < 6 conversational messages.
            Task { [weak self] in
                guard let self, let chain = try? await engine.fetchRolloverChain(sessionId: sessionId) else { return }
                guard self.openSessionEpoch == myEpoch && self.activeHubId == hubId && self.selectedSessionId == sessionId else { return }
                self.activeRolloverChain = chain
                if Self.countConversationalVisible(self.activeSessionEvents) < Self.minMessagesBeforeAutoPreloadChapter,
                   self.nextPreviousChapterGeneration != nil {
                    await self.loadPreviousRolloverChapter(for: sessionId)
                }
            }
        } catch {
            guard openSessionEpoch == myEpoch && activeHubId == hubId && selectedSessionId == sessionId else { return }
            lastErrorMessage = error.localizedDescription
        }
    }

    /// Quietly fetches any missed events for an already-open session without clearing streaming buffers
    /// or clobbering `hasMoreSessionEvents` from an `afterSeq` incremental sync.
    private func refreshOpenSessionEvents(_ sessionId: String) async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine, selectedSessionId == sessionId else { return }
        let myEpoch = openSessionEpoch
        let afterSeq = activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).max()
        if let res = try? await engine.fetchSessionEvents(sessionId: sessionId, afterSeq: afterSeq) {
            guard openSessionEpoch == myEpoch && selectedSessionId == sessionId else { return }
            if afterSeq != nil {
                activeSessionEvents = Self.mergeSessionEvents(existing: activeSessionEvents, incoming: res.events)
                earliestLoadedSeq = activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).min()
            } else {
                activeSessionEvents = Self.mergeSessionEvents(existing: [], incoming: res.events)
                earliestLoadedSeq = activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).min()
                hasMoreSessionEvents = res.hasMore
            }
            if let incomingSummaries = res.subagentSummaries, !incomingSummaries.isEmpty {
                activeSessionSubagentSummaries = Self.mergeSubagentSummaries(
                    existing: afterSeq != nil ? activeSessionSubagentSummaries : [],
                    incoming: incomingSummaries
                )
            }
            let nextText = (res.liveText?.isEmpty == false && streamingText.isEmpty) ? (res.liveText ?? "") : streamingText
            let nextThinking = (res.liveThinking?.isEmpty == false && streamingThinking.isEmpty) ? (res.liveThinking ?? "") : streamingThinking
            if nextText != streamingText || nextThinking != streamingThinking {
                liveStream.setActiveStream(sessionId: sessionId, text: nextText, thinking: nextThinking)
            }
        }
    }

    public func loadEarlierSessionEvents(sessionId: String) async {
        guard !isLoadingEarlierEvents, hasMoreSessionEvents else { return }
        lastHistoryLoadError = nil
        #if DEBUG
        if isShowcaseMode {
            isLoadingEarlierEvents = true
            defer { isLoadingEarlierEvents = false }
            if var pages = showcaseEarlierPagesBySessionId[sessionId], !pages.isEmpty {
                let nextPage = pages.removeFirst()
                showcaseEarlierPagesBySessionId[sessionId] = pages
                activeSessionEvents = Self.mergeSessionEvents(existing: activeSessionEvents, incoming: nextPage)
                earliestLoadedSeq = activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).min()
                hasMoreSessionEvents = !pages.isEmpty
            } else {
                hasMoreSessionEvents = false
            }
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        let myEpoch = openSessionEpoch
        guard let startEarliest = earliestLoadedSeq ?? activeSessionEvents.filter({ $0.seq > 0 }).map(\.seq).min(),
              startEarliest > 1 else {
            hasMoreSessionEvents = false
            return
        }
        isLoadingEarlierEvents = true
        defer {
            if openSessionEpoch == myEpoch {
                isLoadingEarlierEvents = false
            }
        }
        let initialVisibleCount = Self.countConversationalVisible(activeSessionEvents)
        do {
            var cursor = startEarliest
            var pagesLoaded = 0
            while pagesLoaded < Self.maxAutoSkipToolOnlyPages {
                let res = try await engine.fetchSessionEvents(
                    sessionId: sessionId,
                    beforeSeq: cursor,
                    limit: Self.earlierHistoryEventLimit,
                    turnsLimit: Self.earlierHistoryTurnsLimit
                )
                guard openSessionEpoch == myEpoch && selectedSessionId == sessionId else { return }
                let prevEarliest = earliestLoadedSeq
                activeSessionEvents = Self.mergeSessionEvents(existing: activeSessionEvents, incoming: res.events)
                if let incomingSummaries = res.subagentSummaries, !incomingSummaries.isEmpty {
                    activeSessionSubagentSummaries = Self.mergeSubagentSummaries(
                        existing: activeSessionSubagentSummaries,
                        incoming: incomingSummaries
                    )
                }
                earliestLoadedSeq = activeSessionEvents.filter { $0.seq > 0 }.map(\.seq).min()
                hasMoreSessionEvents = res.hasMore
                pagesLoaded += 1

                let addedVisible = Self.countConversationalVisible(activeSessionEvents) - initialVisibleCount
                if addedVisible >= Self.minLoadEarlierVisibleItems
                    || !hasMoreSessionEvents
                    || res.events.isEmpty
                    || earliestLoadedSeq == prevEarliest {
                    break
                }
                guard let nextCursor = earliestLoadedSeq, nextCursor > 1 else {
                    hasMoreSessionEvents = false
                    break
                }
                cursor = nextCursor
            }
        } catch {
            guard openSessionEpoch == myEpoch && selectedSessionId == sessionId else { return }
            lastHistoryLoadError = error.localizedDescription
            lastErrorMessage = error.localizedDescription
        }
    }

    public func loadPreviousRolloverChapter(for sessionId: String) async {
        guard !isLoadingPreviousChapter,
              let prevGen = nextPreviousChapterGeneration,
              let engine = activeEngine else { return }
        let myEpoch = openSessionEpoch
        lastHistoryLoadError = nil
        isLoadingPreviousChapter = true
        defer {
            if openSessionEpoch == myEpoch {
                isLoadingPreviousChapter = false
            }
        }
        do {
            let res = try await engine.fetchSessionEvents(
                sessionId: prevGen.sessionId,
                tail: Self.initialHistoryEventLimit,
                limit: Self.initialHistoryEventLimit,
                turnsLimit: Self.initialHistoryTurnsLimit
            )
            guard openSessionEpoch == myEpoch && selectedSessionId == sessionId else { return }
            let chapterEvents = Self.mergeSessionEvents(existing: [], incoming: res.events)
            let earliest = chapterEvents.filter { $0.seq > 0 }.map(\.seq).min()
            let chapter = LoadedRolloverChapter(
                generation: prevGen,
                events: chapterEvents,
                hasMore: res.hasMore,
                earliestSeq: earliest
            )
            if !priorChapters.contains(where: { $0.id == chapter.id }) {
                priorChapters.insert(chapter, at: 0)
            }
        } catch {
            guard openSessionEpoch == myEpoch && selectedSessionId == sessionId else { return }
            lastHistoryLoadError = error.localizedDescription
            lastErrorMessage = error.localizedDescription
        }
    }

    public func loadEarlierChapterEvents(chapterSessionId: String) async {
        guard !isLoadingEarlierChapterEvents,
              let chapterIdx = priorChapters.firstIndex(where: { $0.id == chapterSessionId }),
              priorChapters[chapterIdx].hasMore,
              let engine = activeEngine else { return }
        guard let startEarliest = priorChapters[chapterIdx].earliestSeq, startEarliest > 1 else {
            priorChapters[chapterIdx].hasMore = false
            return
        }
        let myEpoch = openSessionEpoch
        let targetSessionId = selectedSessionId
        lastHistoryLoadError = nil
        isLoadingEarlierChapterEvents = true
        defer {
            if openSessionEpoch == myEpoch {
                isLoadingEarlierChapterEvents = false
            }
        }
        let initialVisibleCount = Self.countConversationalVisible(priorChapters[chapterIdx].events)
        do {
            var cursor = startEarliest
            var pagesLoaded = 0
            while pagesLoaded < Self.maxAutoSkipToolOnlyPages {
                let res = try await engine.fetchSessionEvents(
                    sessionId: chapterSessionId,
                    beforeSeq: cursor,
                    limit: Self.earlierHistoryEventLimit,
                    turnsLimit: Self.earlierHistoryTurnsLimit
                )
                guard openSessionEpoch == myEpoch && selectedSessionId == targetSessionId,
                      let idx = priorChapters.firstIndex(where: { $0.id == chapterSessionId }) else { return }
                let prevEarliest = priorChapters[idx].earliestSeq
                let merged = Self.mergeSessionEvents(existing: priorChapters[idx].events, incoming: res.events)
                let nextEarliest = merged.filter { $0.seq > 0 }.map(\.seq).min()
                priorChapters[idx].events = merged
                priorChapters[idx].earliestSeq = nextEarliest
                priorChapters[idx].hasMore = res.hasMore
                pagesLoaded += 1

                let addedVisible = Self.countConversationalVisible(merged) - initialVisibleCount
                if addedVisible >= Self.minLoadEarlierVisibleItems
                    || !res.hasMore
                    || res.events.isEmpty
                    || nextEarliest == prevEarliest {
                    break
                }
                guard let nextCursor = nextEarliest, nextCursor > 1 else {
                    priorChapters[idx].hasMore = false
                    break
                }
                cursor = nextCursor
            }
        } catch {
            guard openSessionEpoch == myEpoch && selectedSessionId == targetSessionId else { return }
            lastHistoryLoadError = error.localizedDescription
            lastErrorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func startNewSession(
        botId: String,
        title: String? = nil,
        projectId: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        workstreamId: String? = nil,
        initialPrompt: String? = nil
    ) async -> Bool {
        let normalizedWorkstreamId: String? = {
            guard let ws = workstreamId?.trimmingCharacters(in: .whitespacesAndNewlines), !ws.isEmpty else {
                return nil
            }
            return ws
        }()
        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let newId = "sess_demo_\(Int.random(in: 100...999))"
            let bot = snapshot.bots.first(where: { $0.id == botId })
            let created = SessionSummary(
                id: newId,
                botId: botId,
                nodeId: bot?.defaultNodeId ?? "node_mac",
                title: title ?? initialPrompt.map { String($0.prefix(48)) } ?? "New Session",
                projectId: projectId,
                workstreamId: normalizedWorkstreamId,
                provider: bot?.defaultProvider ?? "codex-acp",
                model: model ?? bot?.defaultModel ?? "gpt-5.4",
                effort: effort ?? bot?.defaultEffort,
                status: "idle",
                derivedState: .idle,
                firstUserPreview: initialPrompt,
                createdAt: nowMs,
                updatedAt: nowMs
            )
            snapshot.sessions.insert(created, at: 0)
            if let prompt = initialPrompt, !prompt.isEmpty {
                showcaseEventsBySessionId[newId] = [
                    SessionEvent(
                        seq: 1,
                        sessionId: newId,
                        turnIndex: 1,
                        generation: 1,
                        kind: "user_msg",
                        payload: .object(["text": .string(prompt)]),
                        createdAt: nowMs
                    )
                ]
            }
            recordLastCreatedBotId(botId)
            selectedTab = .sessions
            await openSession(newId)
            return true
        }
        #endif

        guard let engine = activeEngine else { return false }
        do {
            let created: SessionSummary
            if let projectId, !projectId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                created = try await engine.createProjectSession(
                    projectId: projectId,
                    mode: "new_worktree",
                    botId: botId,
                    title: title,
                    workstreamId: normalizedWorkstreamId
                )
                let requestedModel = model?.trimmingCharacters(in: .whitespacesAndNewlines)
                let requestedEffort = effort?.trimmingCharacters(in: .whitespacesAndNewlines)
                let hasModelOverride = (requestedModel != nil && !requestedModel!.isEmpty && requestedModel != created.model)
                let hasEffortOverride = (requestedEffort != nil && !requestedEffort!.isEmpty && requestedEffort != created.effort)
                if hasModelOverride || hasEffortOverride {
                    _ = try? await engine.switchSessionModel(
                        sessionId: created.id,
                        provider: nil,
                        model: (requestedModel?.isEmpty == false ? requestedModel! : created.model),
                        effort: (requestedEffort?.isEmpty == false ? requestedEffort : nil)
                    )
                }
            } else {
                created = try await engine.createSession(
                    botId: botId,
                    title: title,
                    projectId: nil,
                    model: model,
                    effort: effort,
                    workstreamId: normalizedWorkstreamId
                )
            }
            recordLastCreatedBotId(botId)
            selectedTab = .sessions
            await openSession(created.id)
            if let prompt = initialPrompt?.trimmingCharacters(in: .whitespacesAndNewlines), !prompt.isEmpty {
                return await sendTurnOrSteer(sessionId: created.id, text: prompt)
            }
            return true
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    public func updateSession(
        sessionId: String,
        title: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        permissionMode: String? = nil,
        includeSubtree: Bool? = nil,
        cancelPendingWakeups: Bool? = nil
    ) async {
        #if DEBUG
        if isShowcaseMode {
            if let idx = snapshot.sessions.firstIndex(where: { $0.id == sessionId }) {
                if let title { snapshot.sessions[idx].title = title }
                if let pinned { snapshot.sessions[idx].pinned = pinned }
                if let archived { snapshot.sessions[idx].archived = archived }
                if let permissionMode, snapshot.sessions[idx].ownerLockedReadonly != true {
                    snapshot.sessions[idx].permissionMode = permissionMode
                }
            }
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            _ = try await engine.updateSession(
                sessionId: sessionId,
                title: title,
                pinned: pinned,
                archived: archived,
                permissionMode: permissionMode,
                includeSubtree: includeSubtree,
                cancelPendingWakeups: cancelPendingWakeups
            )
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func archiveSession(sessionId: String, cancelPendingWakeups: Bool = true) async {
        await updateSession(
            sessionId: sessionId,
            archived: true,
            cancelPendingWakeups: cancelPendingWakeups
        )
    }

    public func deleteSession(sessionId: String) async {
        #if DEBUG
        if isShowcaseMode {
            snapshot.sessions.removeAll(where: { $0.id == sessionId })
            clearComposerDraft(for: sessionId)
            if selectedSessionId == sessionId { selectedSessionId = nil }
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.deleteSession(sessionId: sessionId)
            clearComposerDraft(for: sessionId)
            if selectedSessionId == sessionId {
                selectedSessionId = nil
                activeSessionEvents = []
            }
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func fetchArchivePreview(sessionId: String) async -> ArchiveLeakGuardSummary {
        #if DEBUG
        if isShowcaseMode {
            let s = snapshot.sessions.first(where: { $0.id == sessionId })
            let wakeups = s?.pendingWakeupsCount ?? 0
            let delegations = s?.activeDelegationsCount ?? 0
            return ArchiveLeakGuardSummary(
                hasRisks: wakeups > 0 || delegations > 0,
                pendingWakeupsCount: wakeups,
                pendingDecisionsCount: 0,
                activeDelegationsCount: delegations,
                pendingApprovalsCount: 0
            )
        }
        #endif
        guard let engine = activeEngine else { return ArchiveLeakGuardSummary() }
        return (try? await engine.fetchArchivePreview(sessionId: sessionId)) ?? ArchiveLeakGuardSummary()
    }

    public func switchSessionModel(
        sessionId: String,
        provider: String? = nil,
        model: String,
        effort: String? = nil
    ) async {
        let normalizedEffort = effort?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveEffort = (normalizedEffort?.isEmpty == false) ? normalizedEffort : nil
        let previousProvider = snapshot.sessions.first(where: { $0.id == sessionId })?.provider
        let providerChanged: Bool = {
            guard let nextProv = provider?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !nextProv.isEmpty,
                  let prevProv = previousProvider else {
                return false
            }
            return ProviderNativeCapabilitiesSnapshot.normalizeProviderId(nextProv)
                != ProviderNativeCapabilitiesSnapshot.normalizeProviderId(prevProv)
        }()
        #if DEBUG
        if isShowcaseMode {
            if let idx = snapshot.sessions.firstIndex(where: { $0.id == sessionId }) {
                if let provider { snapshot.sessions[idx].provider = provider }
                snapshot.sessions[idx].model = model
                if let effectiveEffort { snapshot.sessions[idx].effort = effectiveEffort }
                if providerChanged {
                    snapshot.sessions[idx].currentModeId = nil
                    snapshot.sessions[idx].extraConfigOptions = nil
                    nativeCapabilitiesBySessionId.removeValue(forKey: sessionId)
                }
            }
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            _ = try await engine.switchSessionModel(sessionId: sessionId, provider: provider, model: model, effort: effectiveEffort)
            if providerChanged {
                nativeCapabilitiesBySessionId.removeValue(forKey: sessionId)
                if let idx = snapshot.sessions.firstIndex(where: { $0.id == sessionId }) {
                    if let provider { snapshot.sessions[idx].provider = provider }
                    snapshot.sessions[idx].model = model
                    snapshot.sessions[idx].currentModeId = nil
                    snapshot.sessions[idx].extraConfigOptions = nil
                }
                _ = await fetchSessionNativeCapabilities(sessionId: sessionId)
            }
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func sendTurnOrSteer(sessionId: String, text: String, artifacts: [ArtifactRef] = []) async -> Bool {
        let isRunning = snapshot.sessions.first(where: { $0.id == sessionId })?.isActiveTurn ?? false
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        // Insert optimistic user bubble immediately WITHOUT wiping early WS streaming deltas
        let optimisticId = "optimistic-\(UUID().uuidString)"
        let nextSeq = (activeSessionEvents.map(\.seq).max() ?? 0) + 1
        var payloadObj: [String: JSONValue] = ["text": .string(text)]
        if !artifacts.isEmpty {
            payloadObj["artifacts"] = .array(artifacts.map { art in
                var dict: [String: JSONValue] = [
                    "artifactId": .string(art.artifactId),
                    "mime": .string(art.mime),
                    "byteSize": .number(Double(art.byteSize)),
                    "sha256": .string(art.sha256),
                ]
                if let fn = art.filename { dict["filename"] = .string(fn) }
                if let url = art.downloadUrl { dict["downloadUrl"] = .string(url) }
                return .object(dict)
            })
        }
        let optimisticEvent = SessionEvent(
            seq: nextSeq,
            eventId: optimisticId,
            sessionId: sessionId,
            turnIndex: (snapshot.sessions.first(where: { $0.id == sessionId })?.turnCount ?? 0) + 1,
            generation: 1,
            kind: isRunning ? "user_steer" : "user_msg",
            payload: .object(payloadObj),
            createdAt: nowMs
        )
        if selectedSessionId == sessionId {
            activeSessionEvents.append(optimisticEvent)
        }

        #if DEBUG
        if isShowcaseMode {
            showcaseEventsBySessionId[sessionId, default: []].append(optimisticEvent)
            return true
        }
        #endif

        // Offline Outbox: when offline (or no engine yet) and no binary attachments,
        // persist into EncryptedOfflineOutbox instead of dropping the user's message.
        if artifacts.isEmpty,
           let hub = activeHub,
           (activeEngine == nil || connectionStatus.badge == .offline) {
            activeSessionEvents.removeAll(where: { $0.eventId == optimisticId })
            return await enqueueOfflineMutation(
                OfflineQueuedMutation(
                    hubId: hub.id,
                    kind: .sendTurn(sessionId: sessionId, text: text),
                    createdAtMs: nowMs
                ),
                for: hub
            )
        }

        guard let engine = activeEngine else {
            activeSessionEvents.removeAll(where: { $0.eventId == optimisticId })
            return false
        }
        do {
            if isRunning {
                do {
                    try await engine.steerSession(sessionId: sessionId, text: text, artifacts: artifacts)
                } catch HubTransportError.httpError(let status, let body)
                    where status == 409 && body.localizedCaseInsensitiveContains("not_running") {
                    // Turn completed just before steer arrived -> seamlessly fall back to submitTurn
                    liveStream.clearStream(for: sessionId, selectedSessionId: selectedSessionId)
                    activeTurnStartedAtMs = nowMs
                    _ = try await engine.submitTurn(sessionId: sessionId, prompt: text, artifacts: artifacts)
                }
            } else {
                liveStream.clearStream(for: sessionId, selectedSessionId: selectedSessionId)
                activeTurnStartedAtMs = nowMs
                _ = try await engine.submitTurn(sessionId: sessionId, prompt: text, artifacts: artifacts)
            }
            // Do NOT call openSession() here — it would wipe early streamingText arriving over WS!
            try? await engine.refreshDelta()
            lastErrorMessage = nil
            return true
        } catch {
            // Roll back temporary optimistic bubble
            activeSessionEvents.removeAll(where: { $0.eventId == optimisticId })
            if artifacts.isEmpty,
               let hub = activeHub,
               Self.isOfflineOrTransientNetworkError(error) {
                return await enqueueOfflineMutation(
                    OfflineQueuedMutation(
                        hubId: hub.id,
                        kind: .sendTurn(sessionId: sessionId, text: text),
                        createdAtMs: nowMs
                    ),
                    for: hub
                )
            }
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    public func cancelSession(_ sessionId: String) async {
        #if DEBUG
        if isShowcaseMode {
            liveStream.clearStream(for: sessionId, selectedSessionId: selectedSessionId)
            if sessionId == selectedSessionId {
                activeTurnStartedAtMs = nil
            }
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.cancelSession(sessionId: sessionId)
            liveStream.clearStream(for: sessionId, selectedSessionId: selectedSessionId)
            await refreshActiveHub()
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func rollbackAndEdit(sessionId: String, targetTurnIndex: Int) async {
        #if DEBUG
        if isShowcaseMode {
            activeSessionEvents.removeAll(where: { $0.turnIndex > targetTurnIndex })
            showcaseEventsBySessionId[sessionId] = activeSessionEvents
            liveStream.clearStream(for: sessionId, selectedSessionId: selectedSessionId)
            activeTurnStartedAtMs = nil
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.rollbackSession(sessionId: sessionId, targetTurnIndex: targetTurnIndex, chatOnly: true)
            await openSession(sessionId, forceFullReload: true)
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func resolveApproval(_ approval: ApprovalRequest, decision: ApprovalDecision) async {
        #if DEBUG
        if isShowcaseMode {
            let remaining = snapshot.inbox.pendingApprovals.filter { $0.approvalId != approval.approvalId }
            snapshot.inbox = InboxPayload(
                generatedAt: snapshot.inbox.generatedAt,
                pendingApprovals: remaining,
                pendingDecisions: snapshot.inbox.pendingDecisions,
                pendingDrafts: snapshot.inbox.pendingDrafts,
                pendingTakeovers: snapshot.inbox.pendingTakeovers,
                pendingTerminalAttention: snapshot.inbox.pendingTerminalAttention,
                offlineNodes: snapshot.inbox.offlineNodes,
                failedJobs: snapshot.inbox.failedJobs
            )
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.resolveApproval(
                approval: approval,
                decision: decision,
                requireBiometricsForHardL2: requireFaceIdForHardL2
            )
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func answerDecision(_ decision: DecisionRequest, optionIds: [String], customText: String?) async {
        _ = await answerDecisionById(
            decisionId: decision.id,
            sessionId: decision.sessionId,
            optionIds: optionIds,
            customText: customText
        )
    }

    /// Resolves a Soft L2 approval directly by ID (used by Lock-Screen interactive notification actions).
    /// Defensively refuses any Hard L2 or unknown-riskTier approval so Hard L2 ALWAYS requires foreground Face ID.
    /// Automatically queues into `EncryptedOfflineOutbox` when offline or on transient network drop.
    @discardableResult
    public func resolveApprovalById(
        approvalId: String,
        sessionId: String? = nil,
        decision: ApprovalDecision,
        riskTier: String? = "soft_l2"
    ) async -> Bool {
        let cleanId = approvalId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return false }

        // Fail-safe Hard L2 rejection: background resolve is strictly Soft L2 only!
        let normalizedTier = riskTier?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard normalizedTier == "soft_l2" else {
            return false
        }
        let existing = snapshot.inbox.pendingApprovals.first(where: { $0.approvalId == cleanId })
        if existing?.isHardL2 == true {
            return false
        }

        let effectiveDecision: ApprovalDecision = (decision == .reject) ? .reject : .allowOnce
        let effectiveSessionId = (sessionId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? sessionId!.trimmingCharacters(in: .whitespacesAndNewlines)
            : existing?.sessionId

        func removeOptimisticallyAndSyncBadge() {
            let remaining = snapshot.inbox.pendingApprovals.filter { $0.approvalId != cleanId }
            if remaining.count != snapshot.inbox.pendingApprovals.count {
                snapshot.inbox = InboxPayload(
                    generatedAt: snapshot.inbox.generatedAt,
                    pendingApprovals: remaining,
                    pendingDecisions: snapshot.inbox.pendingDecisions,
                    pendingDrafts: snapshot.inbox.pendingDrafts,
                    pendingTakeovers: snapshot.inbox.pendingTakeovers,
                    pendingTerminalAttention: snapshot.inbox.pendingTerminalAttention,
                    offlineNodes: snapshot.inbox.offlineNodes,
                    failedJobs: snapshot.inbox.failedJobs
                )
            }
            onBadgeCountChanged?(snapshot.inbox.actionableCount)
        }

        #if DEBUG
        if isShowcaseMode {
            removeOptimisticallyAndSyncBadge()
            return true
        }
        #endif

        if let hub = activeHub, (activeEngine == nil || connectionStatus.badge == .offline) {
            let queued = await enqueueOfflineMutation(
                OfflineQueuedMutation(
                    hubId: hub.id,
                    kind: .resolveSoftApproval(
                        approvalId: cleanId,
                        sessionId: effectiveSessionId,
                        decision: effectiveDecision
                    )
                ),
                for: hub
            )
            if queued {
                removeOptimisticallyAndSyncBadge()
            }
            return queued
        }

        guard let engine = activeEngine else { return false }
        do {
            try await engine.resolveSoftApprovalById(
                approvalId: cleanId,
                sessionId: effectiveSessionId,
                decision: effectiveDecision
            )
            removeOptimisticallyAndSyncBadge()
            lastErrorMessage = nil
            return true
        } catch {
            if let hub = activeHub, Self.isOfflineOrTransientNetworkError(error) {
                let queued = await enqueueOfflineMutation(
                    OfflineQueuedMutation(
                        hubId: hub.id,
                        kind: .resolveSoftApproval(
                            approvalId: cleanId,
                            sessionId: effectiveSessionId,
                            decision: effectiveDecision
                        )
                    ),
                    for: hub
                )
                if queued {
                    removeOptimisticallyAndSyncBadge()
                }
                return queued
            }
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    /// Answers a Decision Card by ID (used by in-app cards and Lock-Screen `QUICK_REPLY`).
    /// Queues into `EncryptedOfflineOutbox` when offline or on transient network drop.
    @discardableResult
    public func answerDecisionById(
        decisionId: String,
        sessionId: String? = nil,
        optionIds: [String] = [],
        customText: String?
    ) async -> Bool {
        let cleanId = decisionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return false }

        let existing = snapshot.inbox.pendingDecisions.first(where: { $0.id == cleanId })
        let effectiveSessionId = (sessionId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? sessionId!.trimmingCharacters(in: .whitespacesAndNewlines)
            : existing?.sessionId

        func removeOptimisticallyAndSyncBadge() {
            let remaining = snapshot.inbox.pendingDecisions.filter { $0.id != cleanId }
            if remaining.count != snapshot.inbox.pendingDecisions.count {
                snapshot.inbox = InboxPayload(
                    generatedAt: snapshot.inbox.generatedAt,
                    pendingApprovals: snapshot.inbox.pendingApprovals,
                    pendingDecisions: remaining,
                    pendingDrafts: snapshot.inbox.pendingDrafts,
                    pendingTakeovers: snapshot.inbox.pendingTakeovers,
                    pendingTerminalAttention: snapshot.inbox.pendingTerminalAttention,
                    offlineNodes: snapshot.inbox.offlineNodes,
                    failedJobs: snapshot.inbox.failedJobs
                )
            }
            onBadgeCountChanged?(snapshot.inbox.actionableCount)
        }

        #if DEBUG
        if isShowcaseMode {
            removeOptimisticallyAndSyncBadge()
            return true
        }
        #endif

        if let hub = activeHub, (activeEngine == nil || connectionStatus.badge == .offline) {
            let queued = await enqueueOfflineMutation(
                OfflineQueuedMutation(
                    hubId: hub.id,
                    kind: .answerDecision(
                        sessionId: effectiveSessionId,
                        decisionId: cleanId,
                        selectedOptionIds: optionIds,
                        customText: customText
                    )
                ),
                for: hub
            )
            if queued {
                removeOptimisticallyAndSyncBadge()
            }
            return queued
        }

        guard let engine = activeEngine else { return false }
        do {
            try await engine.answerDecision(
                decisionId: cleanId,
                selectedOptionIds: optionIds,
                customText: customText
            )
            removeOptimisticallyAndSyncBadge()
            lastErrorMessage = nil
            return true
        } catch {
            if let hub = activeHub, Self.isOfflineOrTransientNetworkError(error) {
                let queued = await enqueueOfflineMutation(
                    OfflineQueuedMutation(
                        hubId: hub.id,
                        kind: .answerDecision(
                            sessionId: effectiveSessionId,
                            decisionId: cleanId,
                            selectedOptionIds: optionIds,
                            customText: customText
                        )
                    ),
                    for: hub
                )
                if queued {
                    removeOptimisticallyAndSyncBadge()
                }
                return queued
            }
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: - Encrypted Offline Mutation Outbox

    public func pendingOfflineMutations(for sessionId: String) -> [OfflineQueuedMutation] {
        pendingOfflineMutations.filter { $0.sessionId == sessionId }
    }

    public func reloadPendingOfflineMutations() async {
        #if DEBUG
        if isShowcaseMode {
            pendingOfflineMutations = []
            return
        }
        #endif
        guard let hub = activeHub else {
            pendingOfflineMutations = []
            return
        }
        pendingOfflineMutations = (try? await offlineOutbox.list(hubId: hub.id, policy: hub.storagePolicy)) ?? []
    }

    private func enqueueOfflineMutation(_ mutation: OfflineQueuedMutation, for hub: HubProfile) async -> Bool {
        do {
            let updated = try await offlineOutbox.enqueue(mutation, policy: hub.storagePolicy)
            if activeHub?.id == hub.id {
                pendingOfflineMutations = updated
            }
            lastErrorMessage = nil
            return true
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    /// Replays all queued offline mutations for the active Hub strictly FIFO using each item's
    /// stable `Idempotency-Key` header via `SyncEngine`'s shared transport & revocation guard.
    public func flushOfflineOutboxIfOnline() async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard !isFlushingOfflineOutbox else { return }
        guard let hub = activeHub, let engine = activeEngine else { return }
        guard connectionStatus.badge != .offline && connectionStatus.badge != .connecting else { return }

        let queued = (try? await offlineOutbox.list(hubId: hub.id, policy: hub.storagePolicy)) ?? []
        pendingOfflineMutations = queued
        guard !queued.isEmpty else { return }

        isFlushingOfflineOutbox = true
        defer { isFlushingOfflineOutbox = false }

        var touchedSessionIds = Set<String>()
        for mutation in queued {
            guard activeHub?.id == hub.id,
                  connectionStatus.badge != .offline else {
                break
            }
            do {
                try await engine.replayOfflineMutation(mutation)
                let remaining = (try? await offlineOutbox.remove(
                    id: mutation.id,
                    hubId: hub.id,
                    policy: hub.storagePolicy
                )) ?? []
                if activeHub?.id == hub.id {
                    pendingOfflineMutations = remaining
                }
                if let sid = mutation.sessionId {
                    touchedSessionIds.insert(sid)
                }
                lastErrorMessage = nil
            } catch let err as HubTransportError where err.triggersSelfDestruct {
                // Self-destruct will wipe credentials, cache, and outbox immediately
                break
            } catch HubTransportError.httpError(let status, let body) where status == 404 || status == 409 || status == 403 {
                // Non-retryable permanent rejection (e.g. approval already resolved/expired or Hard L2 blocked):
                // remove so it does not block subsequent FIFO mutations.
                let remaining = (try? await offlineOutbox.remove(
                    id: mutation.id,
                    hubId: hub.id,
                    policy: hub.storagePolicy
                )) ?? []
                if activeHub?.id == hub.id {
                    pendingOfflineMutations = remaining
                }
                lastErrorMessage = "Skipped queued action (HTTP \(status)): \(body.prefix(120))"
            } catch {
                let updated = (try? await offlineOutbox.recordFailure(
                    id: mutation.id,
                    hubId: hub.id,
                    error: error.localizedDescription,
                    policy: hub.storagePolicy
                )) ?? pendingOfflineMutations
                if activeHub?.id == hub.id {
                    pendingOfflineMutations = updated
                }
                // Preserve strict FIFO ordering — stop draining on transient/offline failure
                break
            }
        }

        if let sid = selectedSessionId, touchedSessionIds.contains(sid) {
            await refreshOpenSessionEvents(sid)
        }
    }

    public func cancelOfflineMutation(id: UUID) async {
        guard let hub = activeHub else { return }
        #if DEBUG
        if isShowcaseMode {
            pendingOfflineMutations.removeAll(where: { $0.id == id })
            return
        }
        #endif
        let remaining = (try? await offlineOutbox.remove(id: id, hubId: hub.id, policy: hub.storagePolicy)) ?? []
        if activeHub?.id == hub.id {
            pendingOfflineMutations = remaining
        }
    }

    public func retryOfflineOutboxNow() async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        if activeEngine == nil || connectionStatus.badge == .offline {
            await reconnectActiveHub()
        }
        await flushOfflineOutboxIfOnline()
    }

    private func applyConnectionStatus(_ status: ConnectionStatus) {
        let previousBadge = self.connectionStatus.badge
        self.connectionStatus = status
        let wasDisconnected = (previousBadge == .offline || previousBadge == .connecting)
        let isNowOnline = (status.badge == .directLan || status.badge == .directVpn || status.badge == .e2eeRelay)
        if wasDisconnected && isNowOnline && !isShowcaseMode && !isFlushingOfflineOutbox && outboxFlushTask == nil {
            lastOutboxFlushConnectEpoch = connectEpoch
            outboxFlushTask = Task { @MainActor [weak self] in
                guard let self else { return }
                defer { self.outboxFlushTask = nil }
                await self.flushOfflineOutboxIfOnline()
            }
        }
    }

    internal static func isOfflineOrTransientNetworkError(_ error: Error) -> Bool {
        if let transportErr = error as? HubTransportError {
            switch transportErr {
            case .disconnected, .timeout:
                return true
            case .unauthorized, .deviceRevoked, .relayForbiddenByBoundary,
                 .relayInsecureTransport, .invalidUrl, .httpError, .handshakeFailed, .uploadFailed,
                 .decompressionFailed:
                return false
            }
        }
        if let urlErr = error as? URLError {
            switch urlErr.code {
            case .notConnectedToInternet,
                 .networkConnectionLost,
                 .timedOut,
                 .cannotConnectToHost,
                 .cannotFindHost,
                 .dnsLookupFailed,
                 .dataNotAllowed,
                 .internationalRoamingOff:
                return true
            default:
                return false
            }
        }
        return false
    }

    public func dismissDecision(_ decision: DecisionRequest, reason: String? = nil) async {
        #if DEBUG
        if isShowcaseMode {
            let remaining = snapshot.inbox.pendingDecisions.filter { $0.id != decision.id }
            snapshot.inbox = InboxPayload(
                generatedAt: snapshot.inbox.generatedAt,
                pendingApprovals: snapshot.inbox.pendingApprovals,
                pendingDecisions: remaining,
                pendingDrafts: snapshot.inbox.pendingDrafts,
                pendingTakeovers: snapshot.inbox.pendingTakeovers,
                pendingTerminalAttention: snapshot.inbox.pendingTerminalAttention,
                offlineNodes: snapshot.inbox.offlineNodes,
                failedJobs: snapshot.inbox.failedJobs
            )
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.dismissDecision(decisionId: decision.id, reason: reason)
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func retryFailedJob(_ job: FailedJob) async {
        #if DEBUG
        if isShowcaseMode {
            let remaining = snapshot.inbox.failedJobs.filter { $0.jobId != job.jobId }
            snapshot.inbox = InboxPayload(
                generatedAt: snapshot.inbox.generatedAt,
                pendingApprovals: snapshot.inbox.pendingApprovals,
                pendingDecisions: snapshot.inbox.pendingDecisions,
                pendingDrafts: snapshot.inbox.pendingDrafts,
                pendingTakeovers: snapshot.inbox.pendingTakeovers,
                pendingTerminalAttention: snapshot.inbox.pendingTerminalAttention,
                offlineNodes: snapshot.inbox.offlineNodes,
                failedJobs: remaining
            )
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.retryFailedJob(jobId: job.jobId)
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    /// Retries the latest failed job for `sessionId`, or calls Hub's native
    /// `POST /api/v1/sessions/:id/retry` endpoint (falling back to prompt re-submission in showcase mode).
    @discardableResult
    public func retryFailedTurn(sessionId: String, errorTurnIndex: Int? = nil) async -> Bool {
        if let failedJob = snapshot.inbox.failedJobs
            .filter({ $0.sessionId == sessionId })
            .sorted(by: { $0.createdAt > $1.createdAt })
            .first {
            await retryFailedJob(failedJob)
            return true
        }

        if !isShowcaseMode, let engine = activeEngine {
            do {
                liveStream.clearStream(for: sessionId, selectedSessionId: selectedSessionId)
                activeTurnStartedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
                _ = try await engine.retrySessionTurn(sessionId: sessionId)
                try? await engine.refreshDelta()
                lastErrorMessage = nil
                return true
            } catch {
                lastErrorMessage = error.localizedDescription
                return false
            }
        }

        let userEvents = activeSessionEvents.filter {
            $0.sessionId == sessionId
                && ($0.kind == "user_msg" || $0.kind == "user_steer")
                && !($0.textContent?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        }
        let targetUserEvent: SessionEvent?
        if let errTurn = errorTurnIndex {
            targetUserEvent = userEvents.last(where: { $0.turnIndex <= errTurn }) ?? userEvents.last
        } else {
            targetUserEvent = userEvents.last
        }

        guard let promptEvent = targetUserEvent,
              let prompt = promptEvent.textContent?.trimmingCharacters(in: .whitespacesAndNewlines),
              !prompt.isEmpty else {
            return false
        }
        return await sendTurnOrSteer(sessionId: sessionId, text: prompt, artifacts: promptEvent.artifacts)
    }

    public func reviewDraft(_ draft: SkillDraftSummary, approve: Bool, scope: String? = nil) async {
        #if DEBUG
        if isShowcaseMode {
            let remaining = snapshot.inbox.pendingDrafts.filter { $0.id != draft.id }
            snapshot.inbox = InboxPayload(
                generatedAt: snapshot.inbox.generatedAt,
                pendingApprovals: snapshot.inbox.pendingApprovals,
                pendingDecisions: snapshot.inbox.pendingDecisions,
                pendingDrafts: remaining,
                pendingTakeovers: snapshot.inbox.pendingTakeovers,
                pendingTerminalAttention: snapshot.inbox.pendingTerminalAttention,
                offlineNodes: snapshot.inbox.offlineNodes,
                failedJobs: snapshot.inbox.failedJobs
            )
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.reviewDraft(id: draft.id, approve: approve, scope: scope)
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func replyTerminalAttention(_ item: TerminalAttention, text: String) async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.replyTerminalAttention(id: item.id, text: text)
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func dismissTerminalAttention(_ item: TerminalAttention) async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.dismissTerminalAttention(id: item.id)
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func completeBrowserTakeover(_ takeover: BrowserTakeover, note: String? = nil) async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.completeBrowserTakeover(id: takeover.id, note: note)
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func cancelBrowserTakeover(_ takeover: BrowserTakeover, reason: String? = nil) async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.cancelBrowserTakeover(id: takeover.id, reason: reason)
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func dismissOfflineNode(_ node: NodeSummary) async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.dismissOfflineNode(nodeId: node.id)
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func dismissAllFailedJobs() async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.dismissAllFailedJobs()
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func forkSession(
        sessionId: String,
        atTurn: Int? = nil,
        title: String? = nil,
        cloneWorktree: Bool? = nil,
        includeUncommitted: Bool? = nil
    ) async -> SessionSummary? {
        #if DEBUG
        guard !isShowcaseMode else { return nil }
        #endif
        guard let engine = activeEngine else { return nil }
        do {
            let res = try await engine.forkSession(
                sessionId: sessionId,
                atTurn: atTurn,
                title: title,
                cloneWorktree: cloneWorktree,
                includeUncommitted: includeUncommitted
            )
            lastErrorMessage = nil
            selectedTab = .sessions
            await openSession(res.session.id)
            return res.session
        } catch {
            lastErrorMessage = error.localizedDescription
            return nil
        }
    }

    public func exportSessionMarkdown(sessionId: String, includeRolloverChain: Bool = true) async throws -> String {
        guard let engine = activeEngine else { throw HubTransportError.disconnected("Offline") }
        return try await engine.exportSessionMarkdown(sessionId: sessionId, includeRolloverChain: includeRolloverChain)
    }

    public func muteSessionPush(sessionId: String, muted: Bool) async throws -> DevicePushChannelSummary {
        guard let engine = activeEngine else { throw HubTransportError.disconnected("Offline") }
        return try await engine.muteSessionPush(sessionId: sessionId, muted: muted)
    }

    public func previewCron(expr: String, timezone: String? = nil) async throws -> CronPreviewResponse {
        guard let engine = activeEngine else { throw HubTransportError.disconnected("Offline") }
        return try await engine.previewCron(expr: expr, timezone: timezone)
    }

    public func fetchCronRuns(id: String) async throws -> [CronRunHistoryItem] {
        guard let engine = activeEngine else { throw HubTransportError.disconnected("Offline") }
        return try await engine.fetchCronRuns(id: id)
    }

    public func updateDeviceLabel(deviceId: String, label: String) async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine else { return }
        do {
            let updated = try await engine.updateDeviceLabel(deviceId: deviceId, label: label)
            if let idx = pairedDevices.firstIndex(where: { $0.id == updated.id }) {
                pairedDevices[idx] = updated
            }
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func rotateDeviceToken(deviceId: String) async -> Bool {
        #if DEBUG
        guard !isShowcaseMode else { return false }
        #endif
        guard let engine = activeEngine, let hub = activeHub else { return false }
        do {
            let res = try await engine.rotateDeviceToken(deviceId: deviceId)
            if deviceId == hub.deviceId {
                try keychain.saveDeviceToken(res.deviceToken, hubId: hub.id)
                await connectActiveHub(force: true)
            }
            lastErrorMessage = nil
            return true
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    public func dismissFailedJob(_ job: FailedJob) async {
        #if DEBUG
        if isShowcaseMode {
            let remaining = snapshot.inbox.failedJobs.filter { $0.jobId != job.jobId }
            snapshot.inbox = InboxPayload(
                generatedAt: snapshot.inbox.generatedAt,
                pendingApprovals: snapshot.inbox.pendingApprovals,
                pendingDecisions: snapshot.inbox.pendingDecisions,
                pendingDrafts: snapshot.inbox.pendingDrafts,
                pendingTakeovers: snapshot.inbox.pendingTakeovers,
                pendingTerminalAttention: snapshot.inbox.pendingTerminalAttention,
                offlineNodes: snapshot.inbox.offlineNodes,
                failedJobs: remaining
            )
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.dismissFailedJob(jobId: job.jobId)
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func fetchWorkstreamDetail(workstreamId: String) async throws -> WorkstreamDetail {
        #if DEBUG
        if isShowcaseMode {
            if let cached = showcaseWorkstreamDetailsById[workstreamId] {
                return cached
            }
            if let ws = snapshot.workstreams.first(where: { $0.id == workstreamId }) {
                let linkedSessions = snapshot.sessions.filter { $0.workstreamId == workstreamId }
                return WorkstreamDetail(workstream: ws, docs: [], sessions: linkedSessions)
            }
            throw HubTransportError.httpError(status: 404, body: "Unknown workstream: \(workstreamId)")
        }
        #endif
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("Offline")
        }
        return try await engine.fetchWorkstreamDetail(workstreamId: workstreamId)
    }

    public func fetchWorkstreamDoc(workstreamId: String, slug: String) async throws -> WorkstreamDoc {
        #if DEBUG
        if isShowcaseMode {
            let key = "\(workstreamId):\(slug)"
            if let doc = showcaseWorkstreamDocsByKey[key] {
                return doc
            }
            throw HubTransportError.httpError(status: 404, body: "Unknown workstream doc: \(slug)")
        }
        #endif
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("Offline")
        }
        return try await engine.fetchWorkstreamDoc(workstreamId: workstreamId, slug: slug)
    }

    @discardableResult
    public func createCronJob(_ input: CreateCronJobInput) async throws -> CronJobRecord {
        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let resolvedRunAt: Int64? = input.runAt ?? input.delaySeconds.map { nowMs + Int64($0) * 1000 }
            let created = CronJobRecord(
                id: "cron_demo_\(UUID().uuidString.prefix(8))",
                name: input.name,
                scheduleMode: input.scheduleMode,
                cronExpr: input.cronExpr,
                timezone: input.timezone,
                runAt: resolvedRunAt,
                autoDelete: input.autoDelete ?? (input.scheduleMode == "once"),
                firedAt: nil,
                kind: input.kind,
                botId: input.botId,
                sessionId: input.sessionId,
                prompt: input.prompt,
                enabled: input.enabled,
                lastRunAt: nil,
                createdAt: nowMs
            )
            cronJobs.insert(created, at: 0)
            lastErrorMessage = nil
            return created
        }
        #endif
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("Offline")
        }
        let created = try await engine.createCronJob(input)
        cronJobs.removeAll(where: { $0.id == created.id })
        cronJobs.insert(created, at: 0)
        lastErrorMessage = nil
        return created
    }

    @discardableResult
    public func updateCronJob(id: String, patch: UpdateCronJobInput) async throws -> CronJobRecord {
        #if DEBUG
        if isShowcaseMode {
            if let idx = cronJobs.firstIndex(where: { $0.id == id }) {
                let old = cronJobs[idx]
                let updated = CronJobRecord(
                    id: old.id,
                    name: patch.name ?? old.name,
                    scheduleMode: old.scheduleMode,
                    cronExpr: patch.cronExpr ?? old.cronExpr,
                    timezone: patch.timezone ?? old.timezone,
                    runAt: patch.runAt ?? old.runAt,
                    autoDelete: old.autoDelete,
                    firedAt: old.firedAt,
                    kind: old.kind,
                    botId: old.botId,
                    sessionId: old.sessionId,
                    prompt: patch.prompt ?? old.prompt,
                    enabled: patch.enabled ?? old.enabled,
                    lastRunAt: old.lastRunAt,
                    createdAt: old.createdAt
                )
                cronJobs[idx] = updated
                lastErrorMessage = nil
                return updated
            }
            throw HubTransportError.httpError(status: 404, body: "Cron job not found")
        }
        #endif
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("Offline")
        }
        let updated = try await engine.updateCronJob(id: id, patch: patch)
        if let idx = cronJobs.firstIndex(where: { $0.id == id }) {
            cronJobs[idx] = updated
        } else {
            cronJobs.insert(updated, at: 0)
        }
        lastErrorMessage = nil
        return updated
    }

    @discardableResult
    public func updateWorkstream(
        id: String,
        title: String? = nil,
        phase: String? = nil,
        briefMd: String? = nil
    ) async throws -> WorkstreamSummary {
        #if DEBUG
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if isShowcaseMode {
            if let idx = snapshot.workstreams.firstIndex(where: { $0.id == id }) {
                let old = snapshot.workstreams[idx]
                let updated = WorkstreamSummary(
                    id: old.id,
                    title: title ?? old.title,
                    status: old.status,
                    phase: phase ?? old.phase,
                    coordinatorBotId: old.coordinatorBotId,
                    briefMd: briefMd ?? old.briefMd,
                    closureSummary: old.closureSummary,
                    tags: old.tags,
                    activeSessionCount: old.activeSessionCount,
                    totalSessionCount: old.totalSessionCount,
                    activeWorktreeCount: old.activeWorktreeCount,
                    docCount: old.docCount,
                    createdAt: old.createdAt,
                    updatedAt: nowMs
                )
                snapshot.workstreams[idx] = updated
                if let detail = showcaseWorkstreamDetailsById[id] {
                    showcaseWorkstreamDetailsById[id] = WorkstreamDetail(
                        workstream: updated,
                        docs: detail.docs,
                        sessions: detail.sessions
                    )
                }
                return updated
            }
            throw HubTransportError.httpError(status: 404, body: "Workstream not found")
        }
        #endif
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("Offline")
        }
        let updated = try await engine.updateWorkstream(id: id, title: title, phase: phase, briefMd: briefMd)
        if let idx = snapshot.workstreams.firstIndex(where: { $0.id == id }) {
            snapshot.workstreams[idx] = updated
        }
        lastErrorMessage = nil
        return updated
    }

    public func toggleWorkstreamArchive(id: String, archive: Bool) async throws {
        #if DEBUG
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if isShowcaseMode {
            if let idx = snapshot.workstreams.firstIndex(where: { $0.id == id }) {
                let old = snapshot.workstreams[idx]
                let updated = WorkstreamSummary(
                    id: old.id,
                    title: old.title,
                    status: archive ? "archived" : "active",
                    phase: old.phase,
                    coordinatorBotId: old.coordinatorBotId,
                    briefMd: old.briefMd,
                    closureSummary: old.closureSummary,
                    tags: old.tags,
                    activeSessionCount: old.activeSessionCount,
                    totalSessionCount: old.totalSessionCount,
                    activeWorktreeCount: old.activeWorktreeCount,
                    docCount: old.docCount,
                    createdAt: old.createdAt,
                    updatedAt: nowMs
                )
                snapshot.workstreams[idx] = updated
                if let detail = showcaseWorkstreamDetailsById[id] {
                    showcaseWorkstreamDetailsById[id] = WorkstreamDetail(
                        workstream: updated,
                        docs: detail.docs,
                        sessions: detail.sessions
                    )
                }
            }
            return
        }
        #endif
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("Offline")
        }
        if archive {
            try await engine.archiveWorkstream(id: id)
        } else {
            try await engine.reopenWorkstream(id: id, restoreSessions: false)
        }
        await refreshActiveHub()
    }

    public func runNodeDoctor(nodeId: String) async throws -> JSONValue {
        #if DEBUG
        if isShowcaseMode {
            return .object([
                "ok": .bool(true),
                "report": .object([
                    "nodeId": .string(nodeId),
                    "status": .string("healthy"),
                    "checkedAt": .number(Double(Int64(Date().timeIntervalSince1970 * 1000))),
                ]),
            ])
        }
        #endif
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("Offline")
        }
        let res = try await engine.runNodeDoctor(nodeId: nodeId)
        await refreshActiveHub()
        return res
    }

    public func toggleCronJobEnabled(_ job: CronJobRecord) async {
        let nextEnabled = !job.enabled
        #if DEBUG
        if isShowcaseMode {
            if let idx = cronJobs.firstIndex(where: { $0.id == job.id }) {
                cronJobs[idx].enabled = nextEnabled
            }
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            let updated = try await engine.updateCronJob(
                id: job.id,
                patch: UpdateCronJobInput(enabled: nextEnabled)
            )
            if let idx = cronJobs.firstIndex(where: { $0.id == updated.id }) {
                cronJobs[idx] = updated
            }
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func runCronJob(_ job: CronJobRecord) async {
        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            if let idx = cronJobs.firstIndex(where: { $0.id == job.id }) {
                cronJobs[idx].lastRunAt = nowMs
            }
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.runCronJob(id: job.id)
            await refreshAuxiliaryData()
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func revokeDevice(_ device: ClientDeviceRecord) async {
        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            if let idx = pairedDevices.firstIndex(where: { $0.id == device.id }) {
                pairedDevices[idx].status = "revoked"
                pairedDevices[idx].revokedAt = nowMs
            }
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            let revoked = try await engine.revokeDevice(deviceId: device.deviceId)
            if let idx = pairedDevices.firstIndex(where: { $0.id == revoked.id }) {
                pairedDevices[idx] = revoked
            } else {
                await refreshAuxiliaryData()
            }
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func deleteCronJob(_ job: CronJobRecord) async {
        #if DEBUG
        if isShowcaseMode {
            cronJobs.removeAll(where: { $0.id == job.id })
            return
        }
        #endif
        guard let engine = activeEngine else { return }
        do {
            try await engine.deleteCronJob(id: job.id)
            cronJobs.removeAll(where: { $0.id == job.id })
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func searchSessions(query: String) async -> [SessionSearchHit] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return [] }
        #if DEBUG
        if isShowcaseMode {
            return snapshot.sessions.compactMap { s in
                let title = s.displayTitle
                let preview = s.lastMessagePreview ?? s.firstUserPreview ?? ""
                if title.localizedCaseInsensitiveContains(q) || preview.localizedCaseInsensitiveContains(q) {
                    return SessionSearchHit(
                        sessionId: s.id,
                        botId: s.botId,
                        sessionTitle: title,
                        turnIndex: max(1, s.turnCount),
                        role: "assistant",
                        snippet: preview.isEmpty ? title : preview,
                        content: preview
                    )
                }
                return nil
            }
        }
        #endif
        guard let engine = activeEngine else { return [] }
        return (try? await engine.searchSessions(query: q)) ?? []
    }

    public func uploadAttachment(data: Data, mimeType: String, sessionId: String?, filename: String?) async throws -> ArtifactRef {
        #if DEBUG
        if isShowcaseMode {
            let syntheticId = "art_showcase_\(UUID().uuidString.prefix(8))"
            artifactCache.setObject(data as NSData, forKey: syntheticId as NSString, cost: data.count)
            return ArtifactRef(
                artifactId: syntheticId,
                mime: mimeType,
                byteSize: data.count,
                sha256: "",
                filename: filename,
                downloadUrl: nil
            )
        }
        #endif
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("No active Hub connection")
        }
        let res = try await engine.uploadAttachment(data: data, mimeType: mimeType, sessionId: sessionId, filename: filename)
        if data.count <= 8 * 1024 * 1024 {
            artifactCache.setObject(data as NSData, forKey: res.artifact.id as NSString, cost: data.count)
        }
        return ArtifactRef(
            artifactId: res.artifact.id,
            mime: res.artifact.mimeType,
            byteSize: res.artifact.byteSize,
            sha256: res.artifact.sha256,
            filename: filename,
            downloadUrl: res.downloadUrl
        )
    }

    /// Returns a fresh signed Direct LAN/VPN URL (`GET /api/v1/artifacts/:id/sign`) for native `AVPlayer` streaming,
    /// or `nil` when running over E2EE Relay / showcase mode (caller falls back to `fetchArtifactData`).
    public func resolveDirectSignedArtifactUrl(artifactId: String) async -> URL? {
        #if DEBUG
        if isShowcaseMode {
            return nil
        }
        #endif
        guard connectionStatus.badge != .e2eeRelay, let engine = activeEngine else {
            return nil
        }
        return try? await engine.fetchSignedDirectArtifactUrl(artifactId: artifactId)
    }

    /// Loads raw artifact data via `HubTransport` (with in-memory `NSCache`), ensuring images and videos render over BOTH Direct LAN and E2EE Relay.
    public func fetchArtifactData(
        artifactId: String,
        downloadUrl: String? = nil,
        expectedByteSize: Int? = nil
    ) async throws -> Data {
        if let cached = artifactCache.object(forKey: artifactId as NSString) {
            return cached as Data
        }
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("No active Hub connection")
        }
        let timeout: TimeInterval = {
            if let expectedByteSize, expectedByteSize > 0 {
                return ArtifactUploadTimeoutPolicy.timeoutSeconds(forByteCount: expectedByteSize)
            }
            return 25
        }()
        let data = try await engine.fetchArtifactData(
            artifactId: artifactId,
            downloadUrl: downloadUrl,
            timeoutSeconds: timeout
        )
        if data.count <= 8 * 1024 * 1024 {
            artifactCache.setObject(data as NSData, forKey: artifactId as NSString, cost: data.count)
        }
        return data
    }

    // MARK: - Universal File Preview & Workspace File Browser

    public func fetchFilePreview(
        target: FilePreviewTarget,
        path: String
    ) async throws -> FilePreviewResponse {
        #if DEBUG
        if isShowcaseMode {
            let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
            if let hit = showcaseFilePreviewsByPath[trimmed] {
                return hit
            }
            let normalized = trimmed.hasPrefix("./") ? String(trimmed.dropFirst(2)) : trimmed
            if let hit = showcaseFilePreviewsByPath[normalized] {
                return hit
            }
            if let suffixHit = showcaseFilePreviewsByPath.first(where: { key, val in
                key.hasSuffix("/\(normalized)") || val.path.hasSuffix("/\(normalized)") || val.name == normalized
            })?.value {
                return suffixHit
            }
            throw FilePreviewError(
                code: .fileNotFound,
                status: 404,
                message: "Showcase fixture file not found: \(path)"
            )
        }
        #endif
        guard let engine = activeEngine else {
            throw FilePreviewError(
                code: .nodeOffline,
                status: 503,
                message: "No active Hub connection"
            )
        }
        return try await engine.fetchFilePreview(target: target, path: path)
    }

    public func fetchFileRawData(
        target: FilePreviewTarget,
        path: String,
        bypassCache: Bool = false
    ) async throws -> Data {
        let cacheKey = "\(target.sessionId ?? "")|\(target.nodeId ?? "")|\(target.cwd ?? "")|\(path)" as NSString
        if !bypassCache, let cached = fileRawCache.object(forKey: cacheKey) {
            return cached as Data
        }
        #if DEBUG
        if isShowcaseMode {
            if let data = showcaseFileRawDataByPath[path] {
                fileRawCache.setObject(data as NSData, forKey: cacheKey, cost: data.count)
                return data
            }
            let normalized = path.hasPrefix("./") ? String(path.dropFirst(2)) : path
            if let hit = showcaseFileRawDataByPath.first(where: { key, _ in
                key == normalized || key.hasSuffix("/\(normalized)")
            })?.value {
                fileRawCache.setObject(hit as NSData, forKey: cacheKey, cost: hit.count)
                return hit
            }
            throw FilePreviewError(
                code: .fileNotFound,
                status: 404,
                message: "Raw showcase data unavailable for \(path)"
            )
        }
        #endif
        guard let engine = activeEngine else {
            throw FilePreviewError(
                code: .nodeOffline,
                status: 503,
                message: "No active Hub connection"
            )
        }
        let data = try await engine.fetchFileRawData(target: target, path: path)
        fileRawCache.setObject(data as NSData, forKey: cacheKey, cost: data.count)
        return data
    }

    public func resolveDirectFileStreamUrl(for preview: FilePreviewResponse) async -> URL? {
        #if DEBUG
        if isShowcaseMode {
            return nil
        }
        #endif
        guard connectionStatus.badge != .e2eeRelay, let engine = activeEngine else {
            return nil
        }
        return await engine.resolveDirectFileStreamUrl(preview: preview)
    }

    public func downloadFilePreviewToTempURL(
        target: FilePreviewTarget,
        preview: FilePreviewResponse,
        directory: URL,
        onProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> URL {
        let ext = preview.mediaFileExtension
        let rawStem = (preview.name as NSString).deletingPathExtension
        let safeStem = rawStem
            .replacingOccurrences(of: #"[^A-Za-z0-9._\-\u{4E00}-\u{9FFF}]+"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: ".-_ "))
        let stem = safeStem.isEmpty ? "nous-media" : String(safeStem.prefix(40))
        let filename = "\(stem)-\(UUID().uuidString.prefix(8)).\(ext)"
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let destinationURL = directory.appendingPathComponent(filename)

        #if DEBUG
        if isShowcaseMode {
            let normalized = preview.path.hasPrefix("./") ? String(preview.path.dropFirst(2)) : preview.path
            if let data = showcaseFileRawDataByPath[preview.path]
                ?? showcaseFileRawDataByPath[normalized]
                ?? showcaseFileRawDataByPath.first(where: { key, _ in
                    key == normalized || key.hasSuffix("/\(normalized)")
                })?.value {
                try data.write(to: destinationURL, options: [.atomic])
                onProgress?(1.0)
                return destinationURL
            }
            throw FilePreviewError(
                code: .fileNotFound,
                status: 404,
                message: "Raw showcase media unavailable for \(preview.path)"
            )
        }
        #endif

        guard let engine = activeEngine else {
            throw FilePreviewError(
                code: .nodeOffline,
                status: 503,
                message: "No active Hub connection"
            )
        }
        return try await engine.downloadFileChunkedToURL(
            target: target,
            path: preview.path,
            expectedByteSize: preview.size > 0 ? preview.size : nil,
            destinationURL: destinationURL,
            onProgress: onProgress
        )
    }

    public func openFileExternally(
        target: FilePreviewTarget,
        path: String,
        app: String = "vscode",
        line: Int? = nil,
        column: Int? = nil
    ) async throws -> FilePreviewOpenExternalResponse {
        #if DEBUG
        if isShowcaseMode {
            return FilePreviewOpenExternalResponse(
                ok: true,
                opened: true,
                path: path,
                app: app,
                command: app == "vscode" ? "code -g \(path)" : "open \(path)"
            )
        }
        #endif
        guard let engine = activeEngine else {
            throw FilePreviewError(
                code: .nodeOffline,
                status: 503,
                message: "No active Hub connection"
            )
        }
        return try await engine.openFileExternally(
            target: target,
            path: path,
            app: app,
            line: line,
            column: column
        )
    }

    public func fetchWorkspaceFileTree(
        nodeId: String,
        cwd: String,
        relPath: String = "",
        maxEntries: Int = 200
    ) async throws -> WorkspaceTreeResponse {
        #if DEBUG
        if isShowcaseMode {
            let trimmedRel = relPath.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
            if let hit = showcaseWorkspaceTreesByKey[trimmedRel] {
                return hit
            }
            return WorkspaceTreeResponse(relPath: trimmedRel, entries: [], truncated: false)
        }
        #endif
        guard let engine = activeEngine else {
            throw FilePreviewError(
                code: .nodeOffline,
                status: 503,
                message: "No active Hub connection"
            )
        }
        return try await engine.fetchWorkspaceFileTree(
            nodeId: nodeId,
            cwd: cwd,
            relPath: relPath,
            maxEntries: maxEntries
        )
    }

    public func fetchPushChannel() async throws -> DevicePushGetResponse {
        guard let engine = activeEngine else { throw HubTransportError.disconnected("Offline") }
        return try await engine.fetchPushChannel()
    }

    public func savePushChannel(_ config: DevicePushChannelConfig) async throws -> DevicePushChannelSummary {
        guard let engine = activeEngine else { throw HubTransportError.disconnected("Offline") }
        return try await engine.savePushChannel(config)
    }

    public func testPushNotification() async throws -> DevicePushTestResponse {
        guard let engine = activeEngine else { throw HubTransportError.disconnected("Offline") }
        return try await engine.testPushNotification()
    }

    // MARK: - SyncEngineDelegate

    public func syncEngineDidUpdateSnapshot(_ snapshot: CachedHubSnapshot) {
        let previousById = Dictionary(self.snapshot.sessions.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
        let incomingById = Dictionary(snapshot.sessions.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
        if !compactingSessionIds.isEmpty {
            for sid in Array(compactingSessionIds) {
                guard let updated = incomingById[sid] else {
                    compactingSessionIds.remove(sid)
                    continue
                }
                let wasRunning = previousById[sid]?.isActiveTurn == true || previousById[sid]?.status == "running"
                let isNowRunning = updated.isActiveTurn || updated.status == "running"
                if wasRunning && !isNowRunning {
                    compactingSessionIds.remove(sid)
                }
            }
        }
        self.snapshot = snapshot
        self.snapshotRevision &+= 1
        self.liveStream.reconcileWithAuthoritativeSnapshot(snapshot)
        restorePendingSessionIfEligible(from: snapshot)
        if let sid = selectedSessionId,
           let s = snapshot.sessions.first(where: { $0.id == sid }) {
            if s.isActiveTurn {
                if let started = s.activeTurnStartedAt {
                    activeTurnStartedAtMs = started
                }
            } else {
                activeTurnStartedAtMs = nil
            }
        }
        onBadgeCountChanged?(snapshot.inbox.actionableCount)
        if let hubId = activeHub?.id, !isShowcaseMode {
            let newAlerts = alertTracker.ingestSnapshot(snapshot, hubId: hubId)
            for alert in newAlerts {
                onAlert?(alert)
            }
        }
    }

    public func syncEngineDidUpdateConnection(_ status: ConnectionStatus) {
        applyConnectionStatus(status)
    }

    /// Effective step count combining authoritative snapshot count with live ephemeral deltas.
    public func effectiveStepCount(for session: SessionSummary) -> Int {
        liveStream.effectiveStepCount(for: session)
    }

    /// Effective current context token usage incorporating live ephemeral deltas.
    public func effectiveContextTokens(for session: SessionSummary) -> Int? {
        liveStream.effectiveContextTokens(for: session)
    }

    /// Effective peak context token usage incorporating live ephemeral deltas.
    public func effectivePeakContextTokens(for session: SessionSummary) -> Int? {
        liveStream.effectivePeakContextTokens(for: session)
    }

    /// Builds `SessionUsageMetrics` blending authoritative `SessionSummary` with live `StreamingActivityStore` readings.
    public func effectiveSessionMetrics(
        for session: SessionSummary,
        catalogContextWindowTokens: Int? = nil
    ) -> SessionUsageMetrics {
        let current = liveStream.effectiveContextTokens(for: session)
            ?? session.lastTurnInputTokens
            ?? liveStream.effectivePeakContextTokens(for: session)
            ?? 0
        let peak = max(liveStream.effectivePeakContextTokens(for: session) ?? 0, current)
        let window = session.contextWindowTokens ?? catalogContextWindowTokens
        return SessionUsageMetrics(
            currentContextTokens: current,
            peakContextTokens: peak,
            contextWindowTokens: window,
            totalInputTokens: session.totalInputTokens,
            totalCachedTokens: session.totalCachedTokens,
            totalOutputTokens: session.totalOutputTokens
        )
    }

    public func syncEngineDidReceiveEphemeralDelta(_ delta: LiveStreamDelta) {
        liveStream.applyDelta(delta, selectedSessionId: selectedSessionId)
    }

    public func syncEngineDidReceiveDurableEvent(_ event: SessionEvent) {
        if event.kind == "acp_extension",
           event.payload["kind"]?.stringValue == "compaction_update" {
            let status = (event.payload["status"]?.stringValue ?? "").lowercased()
            if status == "in_progress" || status == "started" || status == "running" {
                compactingSessionIds.insert(event.sessionId)
            } else if status == "completed" || status == "done" || status == "failed" || status == "error" {
                compactingSessionIds.remove(event.sessionId)
                if (status == "completed" || status == "done"),
                   let tokensAfter = event.payload["tokensAfter"]?.intValue,
                   tokensAfter >= 0,
                   let idx = snapshot.sessions.firstIndex(where: { $0.id == event.sessionId }) {
                    snapshot.sessions[idx].lastTurnContextTokens = tokensAfter
                }
            }
        }

        if event.kind == "assistant_final"
            || event.kind == "error"
            || event.kind == "cancelled"
            || event.isInterruptedUnknownJobState
            || event.kind == "session_rolled_over"
            || event.kind == "rollback" {
            compactingSessionIds.remove(event.sessionId)
        }

        // Evaluate alerts across ALL sessions BEFORE filtering by `selectedSessionId`
        if let hubId = activeHub?.id, !isShowcaseMode {
            if let alert = alertTracker.ingestDurableEvent(
                event,
                hubId: hubId,
                sessions: snapshot.sessions,
                bots: snapshot.bots
            ) {
                onAlert?(alert)
            }
        }

        // Always notify fine-grained StreamingActivityStore (enables live Side Chat tracking too)
        liveStream.recordDurableEvent(event, selectedSessionId: selectedSessionId)

        guard event.sessionId == selectedSessionId else { return }
        if StreamingActivityStore.isTerminalTurnEvent(event) {
            activeTurnStartedAtMs = nil
        }
        if event.kind == "rollback" {
            Task { await self.openSession(event.sessionId, forceFullReload: true) }
            return
        }
        // Fast-path O(1) append when incoming event has strictly monotonic seq and no optimistic reconciliation is needed
        let isUserLike = (event.kind == "user_msg" || event.kind == "user_steer")
        if event.seq > 0,
           !isUserLike,
           let last = activeSessionEvents.last,
           last.seq > 0,
           last.eventId?.hasPrefix("optimistic-") != true,
           event.seq > last.seq {
            activeSessionEvents.append(event)
            if earliestLoadedSeq == nil {
                earliestLoadedSeq = event.seq
            }
        } else {
            activeSessionEvents = Self.mergeSessionEvents(existing: activeSessionEvents, incoming: [event])
            if let minSeq = activeSessionEvents.filter({ $0.seq > 0 }).map(\.seq).min() {
                earliestLoadedSeq = min(earliestLoadedSeq ?? minSeq, minSeq)
            }
        }
    }

    public func syncEngineDidReceiveHubMetadata(_ metadata: HubBootstrapMetadata) {
        guard let activeId = activeHubId,
              let idx = hubs.firstIndex(where: { $0.id == activeId }) else { return }
        var changed = false
        if let serverName = metadata.hubName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !serverName.isEmpty,
           !HubProfile.isRawHostPortName(serverName),
           (hubs[idx].name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
               || HubProfile.isRawHostPortName(hubs[idx].name)) {
            hubs[idx].name = serverName
            changed = true
        }
        if let prof = metadata.profileName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !prof.isEmpty,
           hubs[idx].profileName != prof {
            hubs[idx].profileName = prof
            changed = true
        }
        if let fp = metadata.hubFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines),
           !fp.isEmpty,
           hubs[idx].hubFingerprint != fp {
            hubs[idx].hubFingerprint = fp
            changed = true
        }
        if changed {
            savePersistedHubs()
        }
    }

    public func syncEngineDidReceiveCronUpdated() {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = activeEngine else { return }
        Task { [weak self] in
            guard let self, let jobs = try? await engine.fetchCronJobs() else { return }
            self.cronJobs = jobs
        }
    }

    public func syncEngineDidReceiveRaceUpdated() {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        Task { [weak self] in
            guard let self else { return }
            _ = await self.fetchRaces()
        }
    }

    public func syncEngineDidReceiveSessionQueueUpdated(_ queue: SessionQueueState) {
        sessionQueuesBySessionId[queue.sessionId] = queue
    }

    public func syncEngineDidReceivePluginsUpdated(_ event: PluginsUpdatedEvent) {
        handlePluginsUpdatedWsEvent(event)
    }

    public func syncEngineDidReceivePluginSnapshotUpdated(_ event: PluginSnapshotUpdatedEvent) {
        handlePluginSnapshotUpdatedWsEvent(event)
    }

    public func syncEngineDidReceiveCollabRoomEvent(_ notification: CollabRoomWsNotification) {
        handleCollabRoomWsNotification(notification)
    }

    public func syncEngineDidReceiveNativeMeta(_ update: SessionNativeMetaUpdate) {
        if let nodeId = update.nodeId, !nodeId.isEmpty {
            let pKey = Self.nativeProviderCacheKey(nodeId: nodeId, provider: update.provider)
            if let existing = nativeCapabilitiesByProviderKey[pKey] {
                nativeCapabilitiesByProviderKey[pKey] = existing.merged(with: update.snapshot)
            } else {
                nativeCapabilitiesByProviderKey[pKey] = update.snapshot
            }
        }
        if let sid = update.sessionId, !sid.isEmpty {
            let incomingNorm = ProviderNativeCapabilitiesSnapshot.normalizeProviderId(
                update.snapshot.provider.isEmpty ? update.provider : update.snapshot.provider
            )
            if let existing = nativeCapabilitiesBySessionId[sid],
               existing.provider.isEmpty || ProviderNativeCapabilitiesSnapshot.normalizeProviderId(existing.provider) == incomingNorm {
                nativeCapabilitiesBySessionId[sid] = existing.merged(with: update.snapshot)
            } else {
                nativeCapabilitiesBySessionId[sid] = update.snapshot
            }
            if let modeId = update.snapshot.currentModeId,
               let idx = snapshot.sessions.firstIndex(where: { $0.id == sid }) {
                snapshot.sessions[idx].currentModeId = modeId
            }
        }
    }

    // MARK: - Provider-Native Capabilities (Slash Commands, Modes, Extra ConfigOptions & Compact)

    public static func nativeProviderCacheKey(nodeId: String, provider: String) -> String {
        let cleanNode = nodeId.trimmingCharacters(in: .whitespacesAndNewlines)
        let normProv = ProviderNativeCapabilitiesSnapshot.normalizeProviderId(provider)
        return "\(cleanNode)\u{0}\(normProv)"
    }

    public func nativeCapabilities(for session: SessionSummary) -> ProviderNativeCapabilitiesSnapshot? {
        let pKey = Self.nativeProviderCacheKey(nodeId: session.nodeId, provider: session.provider)
        let normSessProv = ProviderNativeCapabilitiesSnapshot.normalizeProviderId(session.provider)
        let base = nativeCapabilitiesByProviderKey[pKey]
        let rawSessSnap = nativeCapabilitiesBySessionId[session.id]
        let sessSnap: ProviderNativeCapabilitiesSnapshot? = {
            guard let s = rawSessSnap else { return nil }
            guard s.provider.isEmpty || ProviderNativeCapabilitiesSnapshot.normalizeProviderId(s.provider) == normSessProv else {
                return nil
            }
            return s
        }()
        let merged: ProviderNativeCapabilitiesSnapshot?
        if let b = base, let s = sessSnap {
            merged = b.merged(with: s)
        } else {
            merged = sessSnap ?? base
        }
        guard var resolved = merged else { return nil }
        if let persistedMode = session.currentModeId, !persistedMode.isEmpty {
            resolved.currentModeId = persistedMode
        }
        if let persistedExtra = session.extraConfigOptions, !persistedExtra.isEmpty {
            resolved.extraConfigOptions = resolved.extraConfigOptions.map { opt in
                guard let val = persistedExtra[opt.id] else { return opt }
                var copy = opt
                copy.currentValue = val
                return copy
            }
        }
        return resolved
    }

    @discardableResult
    public func fetchSessionNativeCapabilities(sessionId: String) async -> ProviderNativeCapabilitiesSnapshot? {
        #if DEBUG
        if isShowcaseMode {
            return nativeCapabilitiesBySessionId[sessionId]
        }
        #endif
        guard let engine = activeEngine else { return nativeCapabilitiesBySessionId[sessionId] }
        do {
            let snap = try await engine.fetchSessionNativeCapabilities(sessionId: sessionId)
            nativeCapabilitiesBySessionId[sessionId] = snap
            if let sess = snapshot.sessions.first(where: { $0.id == sessionId }) {
                let pKey = Self.nativeProviderCacheKey(nodeId: sess.nodeId, provider: snap.provider.isEmpty ? sess.provider : snap.provider)
                nativeCapabilitiesByProviderKey[pKey] = snap
            }
            return snap
        } catch {
            return nativeCapabilitiesBySessionId[sessionId]
        }
    }

    @discardableResult
    public func setSessionMode(sessionId: String, modeId: String) async -> Bool {
        #if DEBUG
        if isShowcaseMode {
            if let idx = snapshot.sessions.firstIndex(where: { $0.id == sessionId }) {
                snapshot.sessions[idx].currentModeId = modeId
            }
            if var snap = nativeCapabilitiesBySessionId[sessionId] {
                snap.currentModeId = modeId
                nativeCapabilitiesBySessionId[sessionId] = snap
            }
            return true
        }
        #endif
        guard let engine = activeEngine else {
            lastErrorMessage = "Hub is offline"
            return false
        }
        do {
            let res = try await engine.setSessionMode(sessionId: sessionId, modeId: modeId)
            if let idx = snapshot.sessions.firstIndex(where: { $0.id == sessionId }) {
                snapshot.sessions[idx].currentModeId = res.currentModeId
            }
            if let snap = res.snapshot {
                nativeCapabilitiesBySessionId[sessionId] = snap
            }
            lastErrorMessage = nil
            return true
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func setSessionConfigOption(sessionId: String, configId: String, value: String) async -> Bool {
        #if DEBUG
        if isShowcaseMode {
            if let idx = snapshot.sessions.firstIndex(where: { $0.id == sessionId }) {
                var extra = snapshot.sessions[idx].extraConfigOptions ?? [:]
                extra[configId] = value
                snapshot.sessions[idx].extraConfigOptions = extra
            }
            if var snap = nativeCapabilitiesBySessionId[sessionId] {
                snap.extraConfigOptions = snap.extraConfigOptions.map { opt in
                    guard opt.id == configId else { return opt }
                    var copy = opt
                    copy.currentValue = value
                    return copy
                }
                nativeCapabilitiesBySessionId[sessionId] = snap
            }
            return true
        }
        #endif
        guard let engine = activeEngine else {
            lastErrorMessage = "Hub is offline"
            return false
        }
        do {
            let res = try await engine.setSessionConfigOption(sessionId: sessionId, configId: configId, value: value)
            if let idx = snapshot.sessions.firstIndex(where: { $0.id == sessionId }) {
                var extra = snapshot.sessions[idx].extraConfigOptions ?? [:]
                extra[res.configId] = res.value
                snapshot.sessions[idx].extraConfigOptions = extra
            }
            if let snap = res.snapshot {
                nativeCapabilitiesBySessionId[sessionId] = snap
            }
            lastErrorMessage = nil
            return true
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func triggerSessionCompact(sessionId: String) async -> Bool {
        #if DEBUG
        if isShowcaseMode {
            return true
        }
        #endif
        guard let engine = activeEngine else {
            lastErrorMessage = "Hub is offline"
            return false
        }
        compactingSessionIds.insert(sessionId)
        do {
            _ = try await engine.triggerSessionCompact(sessionId: sessionId)
            lastErrorMessage = nil
            return true
        } catch {
            compactingSessionIds.remove(sessionId)
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    public func syncEngineDidFollowRollover(from oldSessionId: String, to newSessionId: String) {
        if selectedSessionId == oldSessionId {
            Task { await openSession(newSessionId) }
        }
    }

    public func syncEngineDidSelfDestruct(hubId: String, reason: String) {
        Task { try? await self.offlineOutbox.wipe(hubId: hubId) }
        clearPersistedNavigationState(for: hubId)
        hubs.removeAll(where: { $0.id == hubId })
        if quickForwardPreferences.defaultHubId == hubId {
            var updatedPrefs = quickForwardPreferences
            updatedPrefs.defaultHubId = nil
            updatedPrefs.defaultBotId = nil
            quickForwardPreferences = updatedPrefs
        }
        if activeHubId == hubId {
            activeHubId = hubs.first?.id
            resetActiveHubRuntimeState(for: activeHubId)
            prepareNavigationRestoreForActiveHub()
            connectionStatus = ConnectionStatus(badge: .offline)
            onBadgeCountChanged?(0)
        }
        savePersistedHubs()
        revokedNotice = "This device was revoked by the Hub (\(reason)). All local credentials and encrypted cache have been wiped."
    }
}
