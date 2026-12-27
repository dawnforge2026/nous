import Foundation
import Observation

public enum CockpitTab: Int, CaseIterable, Sendable {
    case needsYou = 0
    case sessions = 1
    case fleet = 2
}

/// Top-level `@MainActor @Observable` store managing multiple paired Hubs, active Hub sync state,
/// QR device pairing, deep-link navigation, privacy shield / memoryOnly purge, and preferences.
@MainActor
@Observable
public final class MultiHubStore: SyncEngineDelegate {
    private static let hubsStorageKey = "nous.ios.hubs.v1"
    private static let activeHubKey = "nous.ios.activeHubId.v1"
    private static let voiceReleaseToSendKey = "nous.ios.voice.releaseToSend.v1"
    private static let requireFaceIdKey = "nous.ios.security.requireFaceIdHardL2.v1"

    public private(set) var hubs: [HubProfile] = []
    public var activeHubId: String?
    public var selectedTab: CockpitTab = .needsYou
    public var selectedSessionId: String?

    public private(set) var snapshot: CachedHubSnapshot = CachedHubSnapshot()
    public private(set) var connectionStatus: ConnectionStatus = ConnectionStatus(badge: .offline)
    public private(set) var activeSessionEvents: [SessionEvent] = []
    public private(set) var streamingText: String = ""
    public private(set) var streamingThinking: String = ""
    public private(set) var activeTurnStartedAtMs: Int64?
    public private(set) var lastErrorMessage: String?
    public private(set) var revokedNotice: String?
    public private(set) var isSyncing: Bool = false
    /// Populated when a `nous://pair?v=1&data=...` deep link opens the app (e.g. from native iOS Camera).
    public var pendingPairingUri: String?

    public var voiceReleaseToSend: Bool {
        didSet { userDefaults.set(voiceReleaseToSend, forKey: Self.voiceReleaseToSendKey) }
    }

    public var requireFaceIdForHardL2: Bool {
        didSet { userDefaults.set(requireFaceIdForHardL2, forKey: Self.requireFaceIdKey) }
    }

    private let keychain: KeychainStore
    private let cacheStore: EncryptedCacheStore
    private let biometricGuard: BiometricGuard
    private let userDefaults: UserDefaults
    private var activeEngine: SyncEngine?
    private var backgroundEnteredAt: Date?

    public init(
        keychain: KeychainStore = KeychainStore(),
        cacheStore: EncryptedCacheStore? = nil,
        biometricGuard: BiometricGuard = BiometricGuard(),
        userDefaults: UserDefaults = .standard
    ) {
        self.keychain = keychain
        self.cacheStore = cacheStore ?? EncryptedCacheStore(keychain: keychain)
        self.biometricGuard = biometricGuard
        self.userDefaults = userDefaults
        self.voiceReleaseToSend = userDefaults.bool(forKey: Self.voiceReleaseToSendKey)
        self.requireFaceIdForHardL2 = userDefaults.object(forKey: Self.requireFaceIdKey) == nil
            ? true
            : userDefaults.bool(forKey: Self.requireFaceIdKey)
        loadPersistedHubs()
    }

    public var activeHub: HubProfile? {
        guard let id = activeHubId else { return hubs.first }
        return hubs.first(where: { $0.id == id }) ?? hubs.first
    }

    // MARK: - Persistence (Non-Secret Hub Metadata Only)

    private func loadPersistedHubs() {
        if let data = userDefaults.data(forKey: Self.hubsStorageKey),
           let decoded = try? JSONDecoder().decode([HubProfile].self, from: data) {
            self.hubs = decoded
        }
        self.activeHubId = userDefaults.string(forKey: Self.activeHubKey) ?? hubs.first?.id
    }

    private func savePersistedHubs() {
        if let encoded = try? JSONEncoder().encode(hubs) {
            userDefaults.set(encoded, forKey: Self.hubsStorageKey)
        }
        userDefaults.set(activeHubId, forKey: Self.activeHubKey)
    }

    // MARK: - Pairing (`POST /api/v1/devices/pair`)

    public func pairHub(from rawQrInput: String, deviceLabel: String = "Nous iOS") async throws -> HubProfile {
        let payload = try PairingQrPayload.parse(from: rawQrInput)
        return try await pairHub(payload: payload, deviceLabel: deviceLabel)
    }

    public func pairHub(payload: PairingQrPayload, deviceLabel: String = "Nous iOS") async throws -> HubProfile {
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
        guard !orderedUrls.isEmpty else {
            throw HubTransportError.disconnected("No reachable Hub URL in pairing payload")
        }

        var attemptDiagnostics: [String] = []
        var pairResponse: PairDeviceResponse?

        for urlString in orderedUrls {
            guard let baseUrl = URL(string: urlString) else {
                attemptDiagnostics.append("\(urlString) (invalid URL)")
                continue
            }
            let direct = DirectTransport(baseUrl: baseUrl, deviceToken: "")
            do {
                let res = try await direct.request(
                    method: "POST",
                    path: "/api/v1/devices/pair",
                    headers: ["content-type": "application/json"],
                    body: bodyData,
                    timeoutSeconds: 5
                )
                await direct.close()
                if (200..<300).contains(res.status) {
                    pairResponse = try res.decode(PairDeviceResponse.self)
                    break
                } else {
                    let detail = res.text.trimmingCharacters(in: .whitespacesAndNewlines)
                    attemptDiagnostics.append("\(urlString) (HTTP \(res.status)\(detail.isEmpty ? "" : ": \(detail.prefix(120))"))")
                }
            } catch {
                await direct.close()
                attemptDiagnostics.append("\(urlString) (\(error.localizedDescription))")
            }
        }

        guard let response = pairResponse else {
            let summary = attemptDiagnostics.joined(separator: "; ")
            throw HubTransportError.disconnected("Could not reach Hub on any direct URL: \(summary)")
        }

        let hubId = (response.hubFingerprint?.prefix(16)).map(String.init)
            ?? (payload.relay?.hubFingerprint.prefix(16)).map(String.init)
            ?? "hub_\(UUID().uuidString.prefix(12))"

        let allowInsecureWs = payload.relay?.url.hasPrefix("ws://127.0.0.1") == true
            || payload.relay?.url.hasPrefix("ws://localhost") == true

        let profile = HubProfile(
            id: hubId,
            name: payload.hubName,
            profileName: payload.profile,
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
        savePersistedHubs()

        await connectActiveHub()
        return profile
    }

    // MARK: - Hub Switching, Lifecycle & Policies

    public func switchHub(to hubId: String) async {
        guard hubs.contains(where: { $0.id == hubId }) else { return }
        activeHubId = hubId
        selectedSessionId = nil
        activeSessionEvents = []
        streamingText = ""
        streamingThinking = ""
        activeTurnStartedAtMs = nil
        savePersistedHubs()
        await connectActiveHub()
    }

    public func connectActiveHub() async {
        if let engine = activeEngine {
            activeEngine = nil
            await engine.stop()
        }

        guard let hub = activeHub else {
            snapshot = CachedHubSnapshot()
            connectionStatus = ConnectionStatus(badge: .offline)
            return
        }

        isSyncing = true
        lastErrorMessage = nil
        revokedNotice = nil
        defer { isSyncing = false }

        let token = (try? keychain.loadDeviceToken(hubId: hub.id)) ?? ""
        let identity = try? keychain.loadIdentity(hubId: hub.id)

        let router = SmartRouter(
            hub: hub,
            deviceToken: token,
            identity: identity,
            onStatusChanged: { [weak self] status in
                Task { @MainActor in self?.connectionStatus = status }
            }
        )

        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: cacheStore,
            biometricGuard: biometricGuard,
            delegate: self
        )
        self.activeEngine = engine

        do {
            try await engine.start()
        } catch {
            lastErrorMessage = error.localizedDescription
            connectionStatus = ConnectionStatus(badge: .offline)
        }
    }

    public func refreshActiveHub() async {
        guard let engine = activeEngine else {
            await connectActiveHub()
            return
        }
        isSyncing = true
        defer { isSyncing = false }
        do {
            try await engine.refreshDelta()
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func removeHub(_ hubId: String) async {
        if activeHubId == hubId, let engine = activeEngine {
            activeEngine = nil
            await engine.stop()
        }
        try? await cacheStore.selfDestruct(hubId: hubId)
        hubs.removeAll(where: { $0.id == hubId })
        if activeHubId == hubId {
            activeHubId = hubs.first?.id
        }
        savePersistedHubs()
        await connectActiveHub()
    }

    public func updateStoragePolicy(_ policy: StoragePolicy, for hubId: String) async {
        guard let idx = hubs.firstIndex(where: { $0.id == hubId }) else { return }
        hubs[idx].storagePolicy = policy
        savePersistedHubs()
        if policy == .memoryOnly {
            try? await cacheStore.clearCache(hubId: hubId)
        }
        if activeHubId == hubId {
            await connectActiveHub()
        }
    }

    public func clearCache(for hubId: String) async {
        try? await cacheStore.clearCache(hubId: hubId)
        if activeHubId == hubId {
            activeSessionEvents = []
        }
    }

    /// Invoked when app transitions to background/inactive or returns to active.
    public func handleScenePhaseChanged(isActive: Bool) {
        if !isActive {
            backgroundEnteredAt = Date()
        } else {
            if let entered = backgroundEnteredAt,
               Date().timeIntervalSince(entered) > 300,
               activeHub?.storagePolicy == .memoryOnly {
                Task {
                    if let hid = activeHubId {
                        await cacheStore.clearMemoryCache(hubId: hid)
                    }
                    self.snapshot = CachedHubSnapshot()
                    self.activeSessionEvents = []
                    await self.refreshActiveHub()
                }
            }
            backgroundEnteredAt = nil
        }
    }

    // MARK: - Deep Link Routing (`nous://open?...` & `nous://pair?v=1&data=...`)

    public func handleDeepLink(_ url: URL) async {
        guard let link = NousDeepLink.parse(url) else { return }
        switch link {
        case .pair(let uri, _):
            self.pendingPairingUri = uri
            return

        case .open(let route):
            if let targetHub = route.hubId {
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
            if route.prefersNeedsYouTab {
                selectedTab = .needsYou
            } else if let sid = route.sessionId {
                selectedTab = .sessions
                await openSession(sid)
            }
        }
    }

    // MARK: - Session & Inbox Actions

    public func openSession(_ sessionId: String) async {
        selectedSessionId = sessionId
        streamingText = ""
        streamingThinking = ""

        guard let engine = activeEngine else { return }
        await engine.setActiveSession(sessionId)

        let cached = await engine.loadCachedEvents(sessionId: sessionId)
        if !cached.isEmpty {
            activeSessionEvents = cached
        }

        if let summary = snapshot.sessions.first(where: { $0.id == sessionId }) {
            activeTurnStartedAtMs = summary.activeTurnStartedAt
        }

        do {
            let afterSeq = cached.last?.seq
            let res = try await engine.fetchSessionEvents(sessionId: sessionId, afterSeq: afterSeq)
            if afterSeq != nil {
                var bySeq = Dictionary(uniqueKeysWithValues: activeSessionEvents.map { ($0.seq, $0) })
                for e in res.events { bySeq[e.seq] = e }
                activeSessionEvents = bySeq.values.sorted(by: { $0.seq < $1.seq })
            } else {
                activeSessionEvents = res.events
            }
            activeTurnStartedAtMs = res.activeTurnStartedAt ?? res.session?.activeTurnStartedAt
            if let thinking = res.liveThinking {
                streamingThinking = thinking
            }
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func startNewSession(botId: String, title: String? = nil, initialPrompt: String? = nil) async {
        guard let engine = activeEngine else { return }
        do {
            let created = try await engine.createSession(botId: botId, title: title)
            selectedTab = .sessions
            await openSession(created.id)
            if let prompt = initialPrompt?.trimmingCharacters(in: .whitespacesAndNewlines), !prompt.isEmpty {
                _ = try await engine.submitTurn(sessionId: created.id, prompt: prompt)
                await openSession(created.id)
            }
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func sendTurnOrSteer(sessionId: String, text: String, artifacts: [ArtifactRef] = []) async {
        guard let engine = activeEngine else { return }
        let isRunning = snapshot.sessions.first(where: { $0.id == sessionId })?.isActiveTurn ?? false
        do {
            if isRunning {
                try await engine.steerSession(sessionId: sessionId, text: text, artifacts: artifacts)
            } else {
                streamingText = ""
                streamingThinking = ""
                activeTurnStartedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
                _ = try await engine.submitTurn(sessionId: sessionId, prompt: text, artifacts: artifacts)
            }
            await openSession(sessionId)
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func cancelSession(_ sessionId: String) async {
        guard let engine = activeEngine else { return }
        do {
            try await engine.cancelSession(sessionId: sessionId)
            await refreshActiveHub()
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func rollbackAndEdit(sessionId: String, targetTurnIndex: Int) async {
        guard let engine = activeEngine else { return }
        do {
            try await engine.rollbackSession(sessionId: sessionId, targetTurnIndex: targetTurnIndex, chatOnly: true)
            await openSession(sessionId)
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func resolveApproval(_ approval: ApprovalRequest, decision: ApprovalDecision) async {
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
        guard let engine = activeEngine else { return }
        do {
            try await engine.answerDecision(
                decisionId: decision.id,
                selectedOptionIds: optionIds,
                customText: customText
            )
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func retryFailedJob(_ job: FailedJob) async {
        guard let engine = activeEngine else { return }
        do {
            try await engine.retryFailedJob(jobId: job.jobId)
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func searchSessions(query: String) async -> [SessionSearchHit] {
        guard let engine = activeEngine else { return [] }
        return (try? await engine.searchSessions(query: query)) ?? []
    }

    public func uploadAttachment(data: Data, mimeType: String, sessionId: String?, filename: String?) async throws -> ArtifactRef {
        guard let engine = activeEngine else {
            throw HubTransportError.disconnected("No active Hub connection")
        }
        let res = try await engine.uploadAttachment(data: data, mimeType: mimeType, sessionId: sessionId, filename: filename)
        return ArtifactRef(
            artifactId: res.artifact.id,
            mime: res.artifact.mimeType,
            byteSize: res.artifact.byteSize,
            sha256: res.artifact.sha256,
            filename: filename,
            downloadUrl: res.downloadUrl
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
        self.snapshot = snapshot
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
    }

    public func syncEngineDidUpdateConnection(_ status: ConnectionStatus) {
        self.connectionStatus = status
    }

    public func syncEngineDidReceiveEphemeralDelta(_ delta: LiveStreamDelta) {
        guard delta.sessionId == selectedSessionId else { return }
        if let text = delta.textDelta {
            streamingText += text
        }
        if let thinking = delta.thinkingDelta {
            streamingThinking += thinking
        }
    }

    public func syncEngineDidReceiveDurableEvent(_ event: SessionEvent) {
        guard event.sessionId == selectedSessionId else { return }
        if event.kind == "assistant_final" || event.kind == "error" {
            streamingText = ""
            streamingThinking = ""
            activeTurnStartedAtMs = nil
        }
        if !activeSessionEvents.contains(where: { $0.id == event.id }) {
            activeSessionEvents.append(event)
            activeSessionEvents.sort(by: { $0.seq < $1.seq })
        }
    }

    public func syncEngineDidFollowRollover(from oldSessionId: String, to newSessionId: String) {
        if selectedSessionId == oldSessionId {
            Task { await openSession(newSessionId) }
        }
    }

    public func syncEngineDidSelfDestruct(hubId: String, reason: String) {
        hubs.removeAll(where: { $0.id == hubId })
        if activeHubId == hubId {
            activeHubId = hubs.first?.id
            snapshot = CachedHubSnapshot()
            activeSessionEvents = []
            connectionStatus = ConnectionStatus(badge: .offline)
        }
        savePersistedHubs()
        revokedNotice = "This device was revoked by the Hub (\(reason)). All local credentials and encrypted cache have been wiped."
    }
}
