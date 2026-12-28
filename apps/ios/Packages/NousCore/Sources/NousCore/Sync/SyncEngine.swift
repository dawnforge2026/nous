import Foundation

public struct LiveStreamDelta: Sendable, Equatable {
    public let sessionId: String
    public let textDelta: String?
    public let thinkingDelta: String?
    public let stepCountDelta: Int
    public let currentContextTokens: Int?
}

public protocol SyncEngineDelegate: AnyObject, Sendable {
    @MainActor func syncEngineDidUpdateSnapshot(_ snapshot: CachedHubSnapshot)
    @MainActor func syncEngineDidUpdateConnection(_ status: ConnectionStatus)
    @MainActor func syncEngineDidReceiveEphemeralDelta(_ delta: LiveStreamDelta)
    @MainActor func syncEngineDidReceiveDurableEvent(_ event: SessionEvent)
    @MainActor func syncEngineDidFollowRollover(from oldSessionId: String, to newSessionId: String)
    @MainActor func syncEngineDidSelfDestruct(hubId: String, reason: String)
}

/// Coordinates 0ms encrypted cache hydration, monotonic `/api/v1/sync/delta` (with bounded pagination),
/// `/api/v1/bootstrap?view=mobile` reset fallback, `/api/v1/sessions/:id/events` (`afterSeq` & `beforeSeq`),
/// selective `/ws/ui` `active_only` subscriptions with capped exponential backoff reconnect and
/// seamless Relay→Direct hot-switch migration, idempotent writes, and `401`/`4001` self-destruct.
public actor SyncEngine {
    public static let defaultReconnectBackoffSeconds: [TimeInterval] = [1, 2, 4, 8, 15, 30]
    public static let maxDeltaPagesPerSync = 10

    public let hub: HubProfile
    private let router: SmartRouter
    private let cacheStore: EncryptedCacheStore
    private let biometricGuard: BiometricGuard
    private let reconnectBackoffSeconds: [TimeInterval]
    private let deltaDebounceMs: UInt64
    private weak var delegate: (any SyncEngineDelegate)?

    private var snapshot: CachedHubSnapshot = CachedHubSnapshot()
    private var activeSessionId: String?
    private var wsHandle: UiEventStreamHandle?
    private var wsEpoch: Int = 0
    private var reconnectTask: Task<Void, Never>?
    private var reconnectAttempt: Int = 0
    private var debouncedDeltaTask: Task<Void, Never>?
    private var isStopped = false
    private var revokedTriggered = false

    public init(
        hub: HubProfile,
        router: SmartRouter,
        cacheStore: EncryptedCacheStore,
        biometricGuard: BiometricGuard = BiometricGuard(),
        reconnectBackoffSeconds: [TimeInterval] = SyncEngine.defaultReconnectBackoffSeconds,
        deltaDebounceMs: UInt64 = 120,
        delegate: (any SyncEngineDelegate)? = nil
    ) {
        self.hub = hub
        self.router = router
        self.cacheStore = cacheStore
        self.biometricGuard = biometricGuard
        self.reconnectBackoffSeconds = reconnectBackoffSeconds.isEmpty ? Self.defaultReconnectBackoffSeconds : reconnectBackoffSeconds
        self.deltaDebounceMs = deltaDebounceMs
        self.delegate = delegate
    }

    public nonisolated static func reconnectDelaySeconds(
        attempt: Int,
        schedule: [TimeInterval] = SyncEngine.defaultReconnectBackoffSeconds
    ) -> TimeInterval {
        guard !schedule.isEmpty else { return 1 }
        let clampedIndex = min(max(0, attempt), schedule.count - 1)
        return schedule[clampedIndex]
    }

    public func setDelegate(_ delegate: (any SyncEngineDelegate)?) {
        self.delegate = delegate
    }

    public func currentSnapshot() -> CachedHubSnapshot {
        snapshot
    }

    /// 0ms cache hydrate -> wire hot-switch callback -> delta sync (or bootstrap fallback) -> open selective `/ws/ui`.
    public func start() async throws {
        isStopped = false
        reconnectAttempt = 0
        reconnectTask?.cancel()
        reconnectTask = nil

        // Wire Relay -> Direct hot-switch callback so WS migrates seamlessly instead of dropping offline
        await router.setOnTransportChanged { [weak self] newTransport, status in
            Task { await self?.handleTransportHotSwitch(to: newTransport, status: status) }
        }

        // 1. 0ms instant hydration from per-Hub encrypted cache (or memory)
        var needsFullOnlineHydration = false
        if let cached = try? await cacheStore.loadSnapshot(
            hubId: hub.id,
            policy: hub.storagePolicy,
            ttlDays: hub.cacheTtlDays
        ) {
            self.snapshot = cached
            await notifySnapshot()
            // Disk cache intentionally caps at `EncryptedCacheStore.maxCachedSessions` (30).
            // When the loaded cache hit that cap, re-hydrate the full online list via bootstrap
            // after instant render so cold relaunch never permanently shrinks the online list.
            if cached.isSessionListCapped || cached.sessions.count >= EncryptedCacheStore.maxCachedSessions {
                needsFullOnlineHydration = true
            }
        }

        // 2. Resolve best transport via Happy Eyeballs & Layer 5 guard
        let transport = try await resolveWithRevocationGuard()
        let connStatus = await router.status
        await notifyConnection(connStatus)

        // 3. Synchronize state
        try await syncDeltaOrBootstrap(via: transport, forceBootstrap: needsFullOnlineHydration)

        // 4. Open `/ws/ui` with `active_only` ephemeral filtering
        try await openRealtimeStream(via: transport)
    }

    public func stop() async {
        isStopped = true
        wsEpoch &+= 1
        reconnectTask?.cancel()
        reconnectTask = nil
        debouncedDeltaTask?.cancel()
        debouncedDeltaTask = nil
        if let ws = wsHandle {
            wsHandle = nil
            await ws.close()
        }
        await router.setOnTransportChanged(nil)
        await router.stop()
    }

    public func setActiveSession(_ sessionId: String?) async {
        activeSessionId = sessionId
        if let ws = wsHandle {
            await ws.updateSubscription(activeSessionId: sessionId, ephemeralMode: .activeOnly)
        }
    }

    public func refreshDelta() async throws {
        let transport = try await resolveWithRevocationGuard()
        try await syncDeltaOrBootstrap(via: transport)
    }

    public func fetchRolloverChain(sessionId: String) async throws -> RolloverChainResponse {
        try await withTransportRetry { transport in
            try await transport.getJSON(
                path: "/api/v1/sessions/\(urlEscape(sessionId))/rollover-chain",
                as: RolloverChainResponse.self
            )
        }
    }

    public func fetchSessionEvents(
        sessionId: String,
        afterSeq: Int? = nil,
        beforeSeq: Int? = nil,
        tail: Int = 100,
        limit: Int = 60
    ) async throws -> SessionEventsResponse {
        var path = "/api/v1/sessions/\(urlEscape(sessionId))/events"
        if let beforeSeq, beforeSeq > 0 {
            path += "?beforeSeq=\(beforeSeq)&limit=\(limit)"
        } else if let afterSeq, afterSeq > 0 {
            path += "?afterSeq=\(afterSeq)"
        } else {
            path += "?tail=\(tail)"
        }
        let res = try await withTransportRetry { transport in
            try await transport.getJSON(path: path, as: SessionEventsResponse.self)
        }
        // Merge into cache (bounded to 3 recent sessions x 100 events)
        let existing = (try? await cacheStore.loadSessionEvents(
            sessionId: sessionId,
            hubId: hub.id,
            policy: hub.storagePolicy,
            ttlDays: hub.cacheTtlDays
        )) ?? []
        var bySeq: [Int: SessionEvent] = [:]
        for e in existing where e.seq > 0 { bySeq[e.seq] = e }
        for e in res.events where e.seq > 0 { bySeq[e.seq] = e }
        let merged = bySeq.values.sorted(by: { $0.seq < $1.seq })
        try? await cacheStore.saveSessionEvents(
            merged,
            sessionId: sessionId,
            hubId: hub.id,
            policy: hub.storagePolicy
        )
        if let updatedSession = res.session {
            upsertSessionInSnapshot(updatedSession)
            await persistAndNotifySnapshot()
        }
        return res
    }

    public func loadCachedEvents(sessionId: String) async -> [SessionEvent] {
        (try? await cacheStore.loadSessionEvents(
            sessionId: sessionId,
            hubId: hub.id,
            policy: hub.storagePolicy,
            ttlDays: hub.cacheTtlDays
        )) ?? []
    }

    // MARK: - Idempotent Control-Plane Actions

    public func createSession(
        botId: String,
        title: String? = nil,
        projectId: String? = nil,
        model: String? = nil,
        effort: String? = nil
    ) async throws -> SessionSummary {
        struct Body: Encodable {
            let botId: String
            let title: String?
            let projectId: String?
            let model: String?
            let effort: String?
            let source: String
        }
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions",
                body: Body(
                    botId: botId,
                    title: title,
                    projectId: projectId,
                    model: model,
                    effort: effort,
                    source: "ios"
                ),
                idempotencyKey: UUID().uuidString,
                as: CreateSessionResponse.self
            )
            upsertSessionInSnapshot(res.session)
            await persistAndNotifySnapshot()
            return res.session
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func updateSession(
        sessionId: String,
        title: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        includeSubtree: Bool? = nil
    ) async throws -> SessionSummary {
        struct Body: Encodable {
            let title: String?
            let pinned: Bool?
            let archived: Bool?
            let includeSubtree: Bool?
        }
        struct PatchRes: Decodable {
            let session: SessionSummary
        }
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.requestJSON(
                method: "PATCH",
                path: "/api/v1/sessions/\(urlEscape(sessionId))",
                body: Body(title: title, pinned: pinned, archived: archived, includeSubtree: includeSubtree),
                as: PatchRes.self
            )
            upsertSessionInSnapshot(res.session)
            await persistAndNotifySnapshot()
            return res.session
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func deleteSession(sessionId: String) async throws {
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.request(
                method: "DELETE",
                path: "/api/v1/sessions/\(urlEscape(sessionId))",
                headers: [:],
                body: nil,
                timeoutSeconds: 15
            )
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            try? await cacheStore.removeSessionEvents(sessionId: sessionId, hubId: hub.id, policy: hub.storagePolicy)
            snapshot.sessions.removeAll(where: { $0.id == sessionId })
            await persistAndNotifySnapshot()
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func fetchArchivePreview(sessionId: String) async throws -> ArchiveLeakGuardSummary {
        let transport = try await resolveWithRevocationGuard()
        do {
            return try await transport.getJSON(
                path: "/api/v1/sessions/\(urlEscape(sessionId))/archive-preview",
                as: ArchiveLeakGuardSummary.self
            )
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func submitTurn(
        sessionId: String,
        prompt: String,
        artifacts: [ArtifactRef] = []
    ) async throws -> SubmitTurnResponse {
        struct Body: Encodable {
            let userPrompt: String
            let artifacts: [ArtifactRef]?
        }
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/turns",
                body: Body(userPrompt: prompt, artifacts: artifacts.isEmpty ? nil : artifacts),
                idempotencyKey: UUID().uuidString,
                as: SubmitTurnResponse.self
            )
            if res.sessionId != sessionId {
                await notifyRollover(from: sessionId, to: res.sessionId)
            }
            return res
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func steerSession(
        sessionId: String,
        text: String,
        artifacts: [ArtifactRef] = []
    ) async throws {
        struct Body: Encodable {
            let text: String
            let artifacts: [ArtifactRef]?
        }
        struct OkRes: Decodable { let ok: Bool? }
        let transport = try await resolveWithRevocationGuard()
        do {
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/steer",
                body: Body(text: text, artifacts: artifacts.isEmpty ? nil : artifacts),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func cancelSession(sessionId: String, reason: String = "ios_user_cancel") async throws {
        struct Body: Encodable { let reason: String }
        struct AnyRes: Decodable { let ok: Bool? }
        let transport = try await resolveWithRevocationGuard()
        do {
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/cancel",
                body: Body(reason: reason),
                idempotencyKey: UUID().uuidString,
                as: AnyRes.self
            )
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func rollbackSession(sessionId: String, targetTurnIndex: Int, chatOnly: Bool = true) async throws {
        struct Body: Encodable {
            let targetTurnIndex: Int
            let chatOnly: Bool
        }
        struct OkRes: Decodable { let ok: Bool }
        let transport = try await resolveWithRevocationGuard()
        do {
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/rollback",
                body: Body(targetTurnIndex: targetTurnIndex, chatOnly: chatOnly),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            // Invalidate cached session events so superseded turns never linger as ghosts
            try? await cacheStore.removeSessionEvents(sessionId: sessionId, hubId: hub.id, policy: hub.storagePolicy)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func resolveApproval(
        approval: ApprovalRequest,
        decision: ApprovalDecision,
        reason: String? = nil,
        requireBiometricsForHardL2: Bool = true
    ) async throws {
        // Hard L2 safety invariant: never allow scoped session/tree grants & require biometrics before approve
        var effectiveDecision = decision
        if approval.isHardL2 && (decision == .allowSession || decision == .allowTree) {
            effectiveDecision = .allowOnce
        }
        if approval.isHardL2 && effectiveDecision != .reject && requireBiometricsForHardL2 {
            let auth = await biometricGuard.authorizeHardL2Approval(
                reason: "Authorize Hard L2 action: \(approval.matchedRule ?? approval.toolName)"
            )
            guard auth.isAuthorized else {
                throw HubTransportError.httpError(status: 403, body: "Biometric authorization cancelled")
            }
        }

        struct Body: Encodable {
            let sessionId: String
            let decision: String
            let resolvedBy: String
            let reason: String?
        }
        struct OkRes: Decodable { let ok: Bool }

        let transport = try await resolveWithRevocationGuard()
        do {
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/approvals/\(urlEscape(approval.approvalId))/resolve",
                body: Body(
                    sessionId: approval.sessionId,
                    decision: effectiveDecision.rawValue,
                    resolvedBy: "ios:\(hub.deviceId)",
                    reason: reason
                ),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func answerDecision(
        decisionId: String,
        selectedOptionIds: [String],
        customText: String?
    ) async throws {
        struct Body: Encodable {
            let selectedOptionIds: [String]?
            let customText: String?
            let answeredBy: String
        }
        struct OkRes: Decodable { let ok: Bool }
        let transport = try await resolveWithRevocationGuard()
        let cleanedText = customText?.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/decisions/\(urlEscape(decisionId))/answer",
                body: Body(
                    selectedOptionIds: selectedOptionIds.isEmpty ? nil : selectedOptionIds,
                    customText: (cleanedText?.isEmpty == false) ? cleanedText : nil,
                    answeredBy: "ios:\(hub.deviceId)"
                ),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func dismissDecision(decisionId: String, reason: String? = nil) async throws {
        struct Body: Encodable {
            let dismissedBy: String
            let reason: String?
        }
        struct OkRes: Decodable { let ok: Bool }
        let transport = try await resolveWithRevocationGuard()
        do {
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/decisions/\(urlEscape(decisionId))/dismiss",
                body: Body(dismissedBy: "ios:\(hub.deviceId)", reason: reason),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func retryFailedJob(jobId: String) async throws {
        struct EmptyBody: Encodable {}
        struct OkRes: Decodable { let ok: Bool }
        let transport = try await resolveWithRevocationGuard()
        do {
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/jobs/\(urlEscape(jobId))/retry",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func dismissFailedJob(jobId: String) async throws {
        struct EmptyBody: Encodable {}
        struct OkRes: Decodable { let ok: Bool }
        let transport = try await resolveWithRevocationGuard()
        do {
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/jobs/\(urlEscape(jobId))/dismiss",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func fetchProviderModels() async throws -> [ProviderCatalogEntry] {
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.getJSON(path: "/api/v1/providers/models", as: ProviderModelsResponse.self)
            return res.providers
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func switchSessionModel(
        sessionId: String,
        provider: String? = nil,
        model: String,
        effort: String? = nil
    ) async throws -> SessionSummary {
        struct Body: Encodable {
            let provider: String?
            let model: String
            let effort: String?
        }
        struct Res: Decodable { let session: SessionSummary }
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/switch-model",
                body: Body(provider: provider, model: model, effort: effort),
                as: Res.self
            )
            upsertSessionInSnapshot(res.session)
            await persistAndNotifySnapshot()
            return res.session
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func fetchWorkstreamDetail(workstreamId: String) async throws -> WorkstreamDetail {
        let transport = try await resolveWithRevocationGuard()
        do {
            return try await transport.getJSON(
                path: "/api/v1/workstreams/\(urlEscape(workstreamId))",
                as: WorkstreamDetail.self
            )
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func fetchWorkstreamDoc(workstreamId: String, slug: String) async throws -> WorkstreamDoc {
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.getJSON(
                path: "/api/v1/workstreams/\(urlEscape(workstreamId))/docs/\(urlEscape(slug))",
                as: WorkstreamDocResponse.self
            )
            return res.doc
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func fetchCronJobs() async throws -> [CronJobRecord] {
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.getJSON(path: "/api/v1/cron", as: CronJobsResponse.self)
            return res.jobs
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func createCronJob(_ input: CreateCronJobInput) async throws -> CronJobRecord {
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/cron",
                body: input,
                idempotencyKey: UUID().uuidString,
                as: CronJobMutationResponse.self
            )
            return res.job
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func updateCronJob(id: String, patch: UpdateCronJobInput) async throws -> CronJobRecord {
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.requestJSON(
                method: "PATCH",
                path: "/api/v1/cron/\(urlEscape(id))",
                body: patch,
                as: CronJobMutationResponse.self
            )
            return res.job
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func runCronJob(id: String) async throws {
        struct EmptyBody: Encodable {}
        struct OkRes: Decodable { let ok: Bool? }
        let transport = try await resolveWithRevocationGuard()
        do {
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/cron/\(urlEscape(id))/run",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func deleteCronJob(id: String) async throws {
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.request(
                method: "DELETE",
                path: "/api/v1/cron/\(urlEscape(id))",
                headers: [:],
                body: nil,
                timeoutSeconds: 15
            )
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func fetchDevices() async throws -> [ClientDeviceRecord] {
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.getJSON(path: "/api/v1/devices", as: DevicesListResponse.self)
            return res.devices
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func revokeDevice(deviceId: String) async throws -> ClientDeviceRecord {
        struct EmptyBody: Encodable {}
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/devices/\(urlEscape(deviceId))/revoke",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: RevokeDeviceResponse.self
            )
            return res.device
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    /// Fetches raw artifact bytes via the active `HubTransport` so images render reliably
    /// across BOTH Direct LAN/VPN and E2EE Relay tunnels.
    public func fetchArtifactData(artifactId: String, downloadUrl: String? = nil) async throws -> Data {
        let transport = try await resolveWithRevocationGuard()
        let path: String
        if let rawUrl = downloadUrl, let comps = URLComponents(string: rawUrl), !comps.path.isEmpty {
            if let q = comps.percentEncodedQuery, !q.isEmpty {
                path = "\(comps.path)?\(q)"
            } else {
                path = comps.path
            }
        } else {
            path = "/api/v1/artifacts/\(urlEscape(artifactId))"
        }
        do {
            let res = try await transport.request(method: "GET", path: path, headers: [:], body: nil, timeoutSeconds: 25)
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return res.body
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func searchSessions(query: String, limit: Int = 20) async throws -> [SessionSearchHit] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let transport = try await resolveWithRevocationGuard()
        let encodedQ = urlEscape(trimmed)
        let res = try await transport.getJSON(
            path: "/api/v1/sessions/search?q=\(encodedQ)&limit=\(limit)",
            as: SessionSearchResponse.self
        )
        return res.hits
    }

    public func uploadAttachment(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse {
        let transport = try await resolveWithRevocationGuard()
        do {
            return try await transport.uploadArtifact(
                data: data,
                mimeType: mimeType,
                sessionId: sessionId,
                filename: filename
            )
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    public func fetchPushChannel() async throws -> DevicePushGetResponse {
        let transport = try await resolveWithRevocationGuard()
        return try await transport.getJSON(
            path: "/api/v1/devices/\(urlEscape(hub.deviceId))/push",
            as: DevicePushGetResponse.self
        )
    }

    public func savePushChannel(_ config: DevicePushChannelConfig) async throws -> DevicePushChannelSummary {
        struct PutRes: Decodable {
            let ok: Bool
            let channel: DevicePushChannelSummary
        }
        let transport = try await resolveWithRevocationGuard()
        let res = try await transport.requestJSON(
            method: "PUT",
            path: "/api/v1/devices/\(urlEscape(hub.deviceId))/push",
            body: config,
            as: PutRes.self
        )
        return res.channel
    }

    public func testPushNotification() async throws -> DevicePushTestResponse {
        struct EmptyBody: Encodable {}
        let transport = try await resolveWithRevocationGuard()
        return try await transport.requestJSON(
            method: "POST",
            path: "/api/v1/devices/\(urlEscape(hub.deviceId))/push/test",
            body: EmptyBody(),
            as: DevicePushTestResponse.self
        )
    }

    // MARK: - Internal Sync & Realtime Mechanics

    private func resolveWithRevocationGuard(forceReconnect: Bool = false) async throws -> any HubTransport {
        do {
            return try await router.resolveTransport(forceReconnect: forceReconnect)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    private func withTransportRetry<T: Sendable>(
        initialTransport: (any HubTransport)? = nil,
        _ operation: (any HubTransport) async throws -> T
    ) async throws -> T {
        let first: any HubTransport
        if let initialTransport {
            first = initialTransport
        } else {
            first = try await resolveWithRevocationGuard()
        }
        do {
            return try await operation(first)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        } catch HubTransportError.disconnected {
            // Transparently retry once if the underlying transport was replaced mid-request
            let fresh = try await resolveWithRevocationGuard()
            do {
                return try await operation(fresh)
            } catch let retryErr as HubTransportError where retryErr.triggersSelfDestruct {
                await triggerSelfDestruct(reason: retryErr.localizedDescription)
                throw retryErr
            }
        }
    }

    private func syncDeltaOrBootstrap(via transport: any HubTransport, forceBootstrap: Bool = false) async throws {
        try await withTransportRetry(initialTransport: transport) { activeTransport in
            var needsBootstrap = forceBootstrap || snapshot.latestSyncSeq <= 0
            if !needsBootstrap {
                var pages = 0
                while pages < Self.maxDeltaPagesPerSync {
                    let prevSeq = snapshot.latestSyncSeq
                    let delta = try await activeTransport.getJSON(
                        path: "/api/v1/sync/delta?afterSyncSeq=\(prevSeq)&view=mobile&limit=200",
                        as: SyncDeltaResponse.self
                    )
                    if delta.reset {
                        needsBootstrap = true
                        break
                    }
                    applyDelta(delta)
                    pages += 1
                    if delta.hasMore != true || snapshot.latestSyncSeq <= prevSeq {
                        break
                    }
                }
                if !needsBootstrap {
                    await persistAndNotifySnapshot()
                    return
                }
            }

            let boot = try await activeTransport.getJSON(
                path: "/api/v1/bootstrap?view=mobile",
                as: MobileBootstrapResponse.self
            )
            // Preserve existing non-nil `latestPlan` across mobile-trimmed bootstrap payloads
            let existingById = Dictionary(snapshot.sessions.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
            let mergedSessions = boot.sessions.map { incoming in
                Self.mergeSessionPreservingPlan(incoming: incoming, existing: existingById[incoming.id])
            }
            snapshot = CachedHubSnapshot(
                latestSyncSeq: boot.latestSyncSeq,
                bots: boot.bots,
                nodes: boot.nodes,
                projects: boot.projects,
                workstreams: boot.workstreams,
                sessions: mergedSessions,
                inbox: boot.inbox,
                isSessionListCapped: false
            )
            await persistAndNotifySnapshot()
        }
    }

    public nonisolated static func mergeSessionPreservingPlan(
        incoming: SessionSummary,
        existing: SessionSummary?
    ) -> SessionSummary {
        guard incoming.latestPlan == nil, let prevPlan = existing?.latestPlan else {
            return incoming
        }
        var merged = incoming
        merged.latestPlan = prevPlan
        return merged
    }

    private func applyDelta(_ delta: SyncDeltaResponse) {
        snapshot.latestSyncSeq = max(snapshot.latestSyncSeq, delta.latestSyncSeq)

        if let upserts = delta.upserts {
            var botsById = Dictionary(snapshot.bots.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
            for b in upserts.bots { botsById[b.id] = b }
            snapshot.bots = botsById.values.sorted(by: { $0.name < $1.name })

            var nodesById = Dictionary(snapshot.nodes.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
            for n in upserts.nodes { nodesById[n.id] = n }
            snapshot.nodes = nodesById.values.sorted(by: { $0.name < $1.name })

            var sessionsById = Dictionary(snapshot.sessions.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
            for s in upserts.sessions {
                sessionsById[s.id] = Self.mergeSessionPreservingPlan(incoming: s, existing: sessionsById[s.id])
            }
            snapshot.sessions = sessionsById.values.sorted(by: { $0.updatedAt > $1.updatedAt })

            if !upserts.workstreams.isEmpty {
                var wsById = Dictionary(snapshot.workstreams.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
                for w in upserts.workstreams { wsById[w.id] = w }
                snapshot.workstreams = wsById.values.sorted(by: { $0.updatedAt > $1.updatedAt })
            }
        }

        if let deletes = delta.deletes {
            for item in deletes {
                switch item.entityType {
                case "bot": snapshot.bots.removeAll(where: { $0.id == item.entityId })
                case "node": snapshot.nodes.removeAll(where: { $0.id == item.entityId })
                case "session": snapshot.sessions.removeAll(where: { $0.id == item.entityId })
                case "workstream": snapshot.workstreams.removeAll(where: { $0.id == item.entityId })
                default: break
                }
            }
        }

        if let inbox = delta.inbox {
            snapshot.inbox = inbox
        }
    }

    private func openRealtimeStream(via transport: any HubTransport) async throws {
        wsEpoch &+= 1
        let myEpoch = wsEpoch
        if let existing = wsHandle {
            wsHandle = nil
            await existing.close()
        }
        let handle = try await transport.openUiEventStream(
            activeSessionId: activeSessionId,
            ephemeralMode: .activeOnly,
            onFrame: { [weak self] frame in
                Task { await self?.handleWsFrame(frame) }
            },
            onClose: { [weak self] code, reason in
                Task { await self?.handleWsClose(epoch: myEpoch, code: code, reason: reason) }
            }
        )
        wsHandle = handle
    }

    private func handleTransportHotSwitch(to newTransport: any HubTransport, status: ConnectionStatus) async {
        guard !isStopped, !revokedTriggered else { return }
        reconnectTask?.cancel()
        reconnectTask = nil
        reconnectAttempt = 0
        await notifyConnection(status)
        do {
            try await openRealtimeStream(via: newTransport)
            try await syncDeltaOrBootstrap(via: newTransport)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
        } catch {
            scheduleReconnect()
        }
    }

    private func scheduleDebouncedDeltaRefresh() {
        guard !isStopped, !revokedTriggered else { return }
        let delayNs = deltaDebounceMs * 1_000_000
        debouncedDeltaTask?.cancel()
        debouncedDeltaTask = Task { [weak self] in
            if delayNs > 0 {
                try? await Task.sleep(nanoseconds: delayNs)
            }
            guard !Task.isCancelled, let self else { return }
            try? await self.refreshDelta()
        }
    }

    private func handleWsFrame(_ frame: UiWsFrame) async {
        if frame.isPong || frame.isSystemSubscribed {
            return
        }
        if frame.isSystemHello {
            if let remoteSeq = frame.event?["latestSyncSeq"]?.intValue, remoteSeq > snapshot.latestSyncSeq {
                scheduleDebouncedDeltaRefresh()
            }
            return
        }

        if frame.isEphemeral, let evt = frame.event {
            let sid = evt["sessionId"]?.stringValue ?? activeSessionId ?? ""
            let inner = evt["delta"] ?? evt
            let deltaType = inner["type"]?.stringValue ?? ""
            var textDelta: String? = nil
            var thinkingDelta: String? = nil
            var stepDelta = 0
            var contextTokens: Int? = nil

            if deltaType == "text_delta" {
                textDelta = inner["text"]?.stringValue
            } else if deltaType == "thinking_delta" {
                thinkingDelta = inner["text"]?.stringValue
            } else if deltaType == "step_usage" {
                stepDelta = 1
                contextTokens = inner["currentContextTokens"]?.intValue
            }

            if textDelta != nil || thinkingDelta != nil || stepDelta > 0 {
                let delta = LiveStreamDelta(
                    sessionId: sid,
                    textDelta: textDelta,
                    thinkingDelta: thinkingDelta,
                    stepCountDelta: stepDelta,
                    currentContextTokens: contextTokens
                )
                let del = delegate
                await MainActor.run { del?.syncEngineDidReceiveEphemeralDelta(delta) }
            }
            return
        }

        if frame.isDurable, let evt = frame.event {
            if let kind = evt["kind"]?.stringValue,
               let sid = evt["sessionId"]?.stringValue {
                let sessionEvt = SessionEvent(
                    seq: evt["seq"]?.intValue ?? 0,
                    eventId: evt["eventId"]?.stringValue,
                    sessionId: sid,
                    turnIndex: evt["turnIndex"]?.intValue ?? 0,
                    generation: evt["generation"]?.intValue ?? 1,
                    kind: kind,
                    payload: evt["payload"] ?? .null,
                    createdAt: Int64(evt["createdAt"]?.intValue ?? Int(Date().timeIntervalSince1970 * 1000))
                )

                // Live-update `latestPlan` directly from durable `plan_update` events
                if kind == "plan_update", let parsedPlan = Self.extractPlanSnapshot(from: sessionEvt) {
                    if let idx = snapshot.sessions.firstIndex(where: { $0.id == sid }) {
                        snapshot.sessions[idx].latestPlan = parsedPlan
                        await persistAndNotifySnapshot()
                    }
                }

                // Clear cached session events on durable `rollback` so ghost messages never linger
                if kind == "rollback" {
                    try? await cacheStore.removeSessionEvents(sessionId: sid, hubId: hub.id, policy: hub.storagePolicy)
                }

                let del = delegate
                await MainActor.run { del?.syncEngineDidReceiveDurableEvent(sessionEvt) }

                // Automatic rollover chain following (Hub emits `successorSessionId`, with legacy fallbacks)
                if kind == "session_rolled_over",
                   let nextSid = sessionEvt.payload["successorSessionId"]?.stringValue
                       ?? sessionEvt.payload["newSessionId"]?.stringValue
                       ?? sessionEvt.payload["rolledOverTo"]?.stringValue,
                   !nextSid.isEmpty,
                   activeSessionId == sid {
                    activeSessionId = nextSid
                    await wsHandle?.updateSubscription(activeSessionId: nextSid, ephemeralMode: .activeOnly)
                    await notifyRollover(from: sid, to: nextSid)
                }
            }
            if let seq = frame.syncSeq, seq > snapshot.latestSyncSeq {
                scheduleDebouncedDeltaRefresh()
            }
        }
    }

    private static func extractPlanSnapshot(from event: SessionEvent) -> SessionPlanSnapshot? {
        let candidate = event.payload["plan"] ?? event.payload
        guard let encoded = try? JSONEncoder().encode(candidate) else { return nil }
        if let full = try? JSONDecoder().decode(SessionPlanSnapshot.self, from: encoded) {
            return full
        }
        // Fallback when payload contains `entries` array without full metadata
        if let entriesVal = candidate["entries"],
           let entriesData = try? JSONEncoder().encode(entriesVal),
           let entries = try? JSONDecoder().decode([PlanEntry].self, from: entriesData) {
            return SessionPlanSnapshot(
                planId: candidate["planId"]?.stringValue,
                entries: entries,
                markdown: candidate["markdown"]?.stringValue,
                source: candidate["source"]?.stringValue,
                turnIndex: event.turnIndex,
                updatedAt: event.createdAt,
                priorCompletedCount: candidate["priorCompletedCount"]?.intValue
            )
        }
        return nil
    }

    private func handleWsClose(epoch: Int, code: Int, reason: String) async {
        // Ignore close callbacks from superseded WS instances (e.g. during Relay -> Direct hot-switch)
        guard epoch == wsEpoch, !isStopped else { return }
        wsHandle = nil

        if code == 4001 || reason == "DEVICE_REVOKED" || reason == "PEER_REVOKED" {
            await triggerSelfDestruct(reason: reason.isEmpty ? "DEVICE_REVOKED" : reason)
            return
        }

        await notifyConnection(ConnectionStatus(badge: .offline))
        scheduleReconnect()
    }

    private func scheduleReconnect() {
        guard !isStopped, !revokedTriggered, reconnectTask == nil else { return }
        let schedule = reconnectBackoffSeconds
        reconnectTask = Task { [weak self] in
            guard let self else { return }
            await self.runReconnectLoop(schedule: schedule)
        }
    }

    private func runReconnectLoop(schedule: [TimeInterval]) async {
        defer { reconnectTask = nil }
        while !Task.isCancelled && !isStopped && !revokedTriggered {
            let delay = Self.reconnectDelaySeconds(attempt: reconnectAttempt, schedule: schedule)
            reconnectAttempt += 1
            let delayNs = UInt64(max(0.01, delay) * 1_000_000_000)
            try? await Task.sleep(nanoseconds: delayNs)
            guard !Task.isCancelled && !isStopped && !revokedTriggered else { return }

            await notifyConnection(ConnectionStatus(badge: .connecting))
            do {
                let transport = try await resolveWithRevocationGuard(forceReconnect: true)
                let connStatus = await router.status
                await notifyConnection(connStatus)
                try await syncDeltaOrBootstrap(via: transport)
                try await openRealtimeStream(via: transport)
                reconnectAttempt = 0
                return
            } catch let err as HubTransportError where err.triggersSelfDestruct {
                await triggerSelfDestruct(reason: err.localizedDescription)
                return
            } catch {
                await notifyConnection(ConnectionStatus(badge: .offline))
            }
        }
    }

    public func triggerSelfDestruct(reason: String) async {
        guard !revokedTriggered else { return }
        revokedTriggered = true
        isStopped = true
        wsEpoch &+= 1
        reconnectTask?.cancel()
        reconnectTask = nil
        debouncedDeltaTask?.cancel()
        debouncedDeltaTask = nil
        if let ws = wsHandle {
            wsHandle = nil
            await ws.close()
        }
        await router.setOnTransportChanged(nil)
        await router.stop()
        try? await cacheStore.selfDestruct(hubId: hub.id)
        let del = delegate
        let hubId = hub.id
        await MainActor.run {
            del?.syncEngineDidSelfDestruct(hubId: hubId, reason: reason)
        }
    }

    private func upsertSessionInSnapshot(_ session: SessionSummary) {
        var map = Dictionary(snapshot.sessions.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
        map[session.id] = Self.mergeSessionPreservingPlan(incoming: session, existing: map[session.id])
        snapshot.sessions = map.values.sorted(by: { $0.updatedAt > $1.updatedAt })
    }

    private func persistAndNotifySnapshot() async {
        try? await cacheStore.saveSnapshot(snapshot, hubId: hub.id, policy: hub.storagePolicy)
        await notifySnapshot()
    }

    private func notifySnapshot() async {
        let snap = snapshot
        let del = delegate
        await MainActor.run { del?.syncEngineDidUpdateSnapshot(snap) }
    }

    private func notifyConnection(_ status: ConnectionStatus) async {
        let del = delegate
        await MainActor.run { del?.syncEngineDidUpdateConnection(status) }
    }

    private func notifyRollover(from oldId: String, to newId: String) async {
        let del = delegate
        await MainActor.run { del?.syncEngineDidFollowRollover(from: oldId, to: newId) }
    }

    private func urlEscape(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? value
    }
}
