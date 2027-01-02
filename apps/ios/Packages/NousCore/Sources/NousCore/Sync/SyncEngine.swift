import Foundation

public struct LiveStreamDelta: Sendable, Equatable {
    public let sessionId: String
    public let textDelta: String?
    public let thinkingDelta: String?
    public let stepCountDelta: Int
    public let currentContextTokens: Int?

    public init(
        sessionId: String,
        textDelta: String? = nil,
        thinkingDelta: String? = nil,
        stepCountDelta: Int = 0,
        currentContextTokens: Int? = nil
    ) {
        self.sessionId = sessionId
        self.textDelta = textDelta
        self.thinkingDelta = thinkingDelta
        self.stepCountDelta = stepCountDelta
        self.currentContextTokens = currentContextTokens
    }
}

public protocol SyncEngineDelegate: AnyObject, Sendable {
    @MainActor func syncEngineDidUpdateSnapshot(_ snapshot: CachedHubSnapshot)
    @MainActor func syncEngineDidUpdateConnection(_ status: ConnectionStatus)
    @MainActor func syncEngineDidReceiveEphemeralDelta(_ delta: LiveStreamDelta)
    @MainActor func syncEngineDidReceiveDurableEvent(_ event: SessionEvent)
    @MainActor func syncEngineDidFollowRollover(from oldSessionId: String, to newSessionId: String)
    @MainActor func syncEngineDidSelfDestruct(hubId: String, reason: String)
    @MainActor func syncEngineDidReceiveHubMetadata(_ metadata: HubBootstrapMetadata)
    @MainActor func syncEngineDidReceiveCronUpdated()
    @MainActor func syncEngineDidReceiveNativeMeta(_ update: SessionNativeMetaUpdate)
    @MainActor func syncEngineDidReceiveRaceUpdated()
    @MainActor func syncEngineDidReceiveSessionQueueUpdated(_ queue: SessionQueueState)
    @MainActor func syncEngineDidReceivePluginsUpdated(_ event: PluginsUpdatedEvent)
    @MainActor func syncEngineDidReceivePluginSnapshotUpdated(_ event: PluginSnapshotUpdatedEvent)
    @MainActor func syncEngineDidReceiveCollabRoomEvent(_ notification: CollabRoomWsNotification)
}

public extension SyncEngineDelegate {
    @MainActor func syncEngineDidReceiveHubMetadata(_ metadata: HubBootstrapMetadata) {}
    @MainActor func syncEngineDidReceiveCronUpdated() {}
    @MainActor func syncEngineDidReceiveNativeMeta(_ update: SessionNativeMetaUpdate) {}
    @MainActor func syncEngineDidReceiveRaceUpdated() {}
    @MainActor func syncEngineDidReceiveSessionQueueUpdated(_ queue: SessionQueueState) {}
    @MainActor func syncEngineDidReceivePluginsUpdated(_ event: PluginsUpdatedEvent) {}
    @MainActor func syncEngineDidReceivePluginSnapshotUpdated(_ event: PluginSnapshotUpdatedEvent) {}
    @MainActor func syncEngineDidReceiveCollabRoomEvent(_ notification: CollabRoomWsNotification) {}
}

/// Coordinates 0ms encrypted cache hydration, monotonic `/api/v1/sync/delta` (with bounded pagination),
/// `/api/v1/bootstrap?view=mobile` reset fallback, turn-aligned `/api/v1/sessions/:id/events`
/// (`turnsLimit`, `afterSeq`, `beforeSeq`, `tail`), strict FIFO `/ws/ui` `active_only` consumption
/// with ~50ms delta coalescing, capped exponential backoff reconnect, seamless Relay<->Direct
/// hot-switch migration, idempotent writes, and verified `401`/`4001` revocation self-destruct.
public actor SyncEngine {
    public static let defaultReconnectBackoffSeconds: [TimeInterval] = [1, 2, 4, 8, 15, 30]
    public static let maxDeltaPagesPerSync = 10
    public static let defaultDeltaCoalesceMs: UInt64 = 50

    public let hub: HubProfile
    private let router: SmartRouter
    private let cacheStore: EncryptedCacheStore
    private let offlineOutbox: EncryptedOfflineOutbox?
    private let biometricGuard: BiometricGuard
    private let reconnectBackoffSeconds: [TimeInterval]
    private let deltaDebounceMs: UInt64
    private let deltaCoalesceMs: UInt64
    private weak var delegate: (any SyncEngineDelegate)?

    private var snapshot: CachedHubSnapshot = CachedHubSnapshot()
    private var activeSessionId: String?
    private var wsHandle: UiEventStreamHandle?
    private var wsFrameContinuation: AsyncStream<UiWsFrame>.Continuation?
    private var wsConsumerTask: Task<Void, Never>?
    private var wsEpoch: Int = 0
    private var reconnectTask: Task<Void, Never>?
    private var reconnectAttempt: Int = 0
    private var debouncedDeltaTask: Task<Void, Never>?
    private var isStopped = false
    private var revokedTriggered = false
    private var activeDeviceScopesStorage: [String]? = nil

    public var activeDeviceScopes: [String]? {
        activeDeviceScopesStorage
    }

    public var activeDeviceHasAdminScope: Bool? {
        activeDeviceScopesStorage.map { DeviceMeResponse.hasAdminScope($0) }
    }

    internal func setActiveDeviceScopes(_ scopes: [String]?) {
        activeDeviceScopesStorage = scopes
    }

    // ~50ms ephemeral delta coalescing state (strictly FIFO relative to durable events)
    private struct BufferedDelta {
        var text: String = ""
        var thinking: String = ""
        var stepCountDelta: Int = 0
        var currentContextTokens: Int?
    }
    private var bufferedDeltasBySession: [String: BufferedDelta] = [:]
    private var bufferedDeltaOrder: [String] = []
    private var deltaFlushTask: Task<Void, Never>?

    public init(
        hub: HubProfile,
        router: SmartRouter,
        cacheStore: EncryptedCacheStore,
        offlineOutbox: EncryptedOfflineOutbox? = nil,
        biometricGuard: BiometricGuard = BiometricGuard(),
        reconnectBackoffSeconds: [TimeInterval] = SyncEngine.defaultReconnectBackoffSeconds,
        deltaDebounceMs: UInt64 = 120,
        deltaCoalesceMs: UInt64 = SyncEngine.defaultDeltaCoalesceMs,
        delegate: (any SyncEngineDelegate)? = nil
    ) {
        self.hub = hub
        self.router = router
        self.cacheStore = cacheStore
        self.offlineOutbox = offlineOutbox
        self.biometricGuard = biometricGuard
        self.reconnectBackoffSeconds = reconnectBackoffSeconds.isEmpty ? Self.defaultReconnectBackoffSeconds : reconnectBackoffSeconds
        self.deltaDebounceMs = deltaDebounceMs
        self.deltaCoalesceMs = deltaCoalesceMs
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

    /// Strict RFC 3986 path-segment escaping (escapes `/`, `?`, `#`, `&`, `=`, `+`, `%`).
    public nonisolated static func escapePathSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#&=+%")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    /// Safe URL path + query builder using `URLComponents` and `URLQueryItem`.
    public nonisolated static func buildPath(_ path: String, queryItems: [URLQueryItem]) -> String {
        guard !queryItems.isEmpty else { return path }
        var comps = URLComponents()
        comps.percentEncodedPath = path
        comps.queryItems = queryItems
        return comps.string ?? path
    }

    public func setDelegate(_ delegate: (any SyncEngineDelegate)?) {
        self.delegate = delegate
    }

    public func currentSnapshot() -> CachedHubSnapshot {
        snapshot
    }

    /// 0ms cache hydrate -> wire hot-switch & revocation callbacks -> delta sync (or bootstrap fallback) -> open selective `/ws/ui`.
    public func start() async throws {
        isStopped = false
        reconnectAttempt = 0
        reconnectTask?.cancel()
        reconnectTask = nil

        // Wire Relay <-> Direct hot-switch callback so WS migrates seamlessly instead of dropping offline
        await router.setOnTransportChanged { [weak self] newTransport, status in
            Task { await self?.handleTransportHotSwitch(to: newTransport, status: status) }
        }
        // Wire authoritative WS/Relay revocation callback from SmartRouter
        await router.setOnRevoked { [weak self] reason in
            Task { await self?.triggerSelfDestruct(reason: reason) }
        }

        // 1. 0ms instant hydration from per-Hub encrypted cache (or memory)
        var needsFullOnlineHydration = false
        if var cached = try? await cacheStore.loadSnapshot(
            hubId: hub.id,
            policy: hub.storagePolicy,
            ttlDays: hub.cacheTtlDays
        ) {
            cached.sessions.removeAll(where: \.isSidechatSession)
            self.snapshot = cached
            await notifySnapshot()
            if cached.isSessionListCapped || cached.sessions.count >= EncryptedCacheStore.maxCachedSessions {
                needsFullOnlineHydration = true
            }
        }

        do {
            // 2. Resolve best transport via Happy Eyeballs & Layer 5 guard
            let transport = try await resolveWithRevocationGuard()
            let connStatus = await router.status
            await notifyConnection(connStatus)

            // 3. Synchronize state
            try await syncDeltaOrBootstrap(via: transport, forceBootstrap: needsFullOnlineHydration)

            // 4. Open `/ws/ui` with `active_only` ephemeral filtering & strict FIFO consumer
            try await openRealtimeStream(via: transport)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            throw err
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            await notifyConnection(ConnectionStatus(badge: .offline))
            scheduleReconnect()
            throw error
        }
    }

    /// Re-verifies transport liveness and reopens the `/ws/ui` realtime stream (e.g. after iOS background suspension).
    public func ensureRealtimeConnected() async {
        guard !isStopped, !revokedTriggered else { return }
        do {
            let transport: any HubTransport
            if let existing = await router.currentTransport(),
               (try? await existing.ping(timeoutSeconds: 3)) != nil {
                transport = existing
            } else {
                transport = try await resolveWithRevocationGuard(forceReconnect: true)
            }
            let connStatus = await router.status
            await notifyConnection(connStatus)
            try await openRealtimeStream(via: transport)
            reconnectTask?.cancel()
            reconnectTask = nil
            reconnectAttempt = 0
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await handlePotentialRevocation(err)
        } catch is CancellationError {
            return
        } catch {
            await notifyConnection(ConnectionStatus(badge: .offline))
            scheduleReconnect()
        }
    }

    public func stop() async {
        isStopped = true
        wsEpoch &+= 1
        reconnectTask?.cancel()
        reconnectTask = nil
        debouncedDeltaTask?.cancel()
        debouncedDeltaTask = nil
        deltaFlushTask?.cancel()
        deltaFlushTask = nil
        bufferedDeltasBySession.removeAll()
        bufferedDeltaOrder.removeAll()
        teardownWsPipeline()
        if let ws = wsHandle {
            wsHandle = nil
            await ws.close()
        }
        await router.setOnTransportChanged(nil)
        await router.setOnRevoked(nil)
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
        tail: Int = 250,
        limit: Int = 250,
        turnsLimit: Int? = 10
    ) async throws -> SessionEventsResponse {
        let basePath = "/api/v1/sessions/\(urlEscape(sessionId))/events"
        var queryItems: [URLQueryItem] = []
        if let beforeSeq, beforeSeq > 0 {
            queryItems.append(URLQueryItem(name: "beforeSeq", value: "\(beforeSeq)"))
            queryItems.append(URLQueryItem(name: "limit", value: "\(limit)"))
            if let turnsLimit, turnsLimit > 0 {
                queryItems.append(URLQueryItem(name: "turnsLimit", value: "\(turnsLimit)"))
            }
        } else if let afterSeq, afterSeq > 0 {
            queryItems.append(URLQueryItem(name: "afterSeq", value: "\(afterSeq)"))
        } else {
            queryItems.append(URLQueryItem(name: "tail", value: "\(tail)"))
            if let turnsLimit, turnsLimit > 0 {
                queryItems.append(URLQueryItem(name: "turnsLimit", value: "\(turnsLimit)"))
            }
        }
        let path = Self.buildPath(basePath, queryItems: queryItems)
        let res = try await withTransportRetry { transport in
            try await transport.getJSON(path: path, as: SessionEventsResponse.self)
        }
        // Merge into cache (bounded to 3 recent sessions x 300 events)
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
        effort: String? = nil,
        workstreamId: String? = nil
    ) async throws -> SessionSummary {
        struct Body: Encodable {
            let botId: String
            let title: String?
            let projectId: String?
            let model: String?
            let effort: String?
            let workstreamId: String?
            let source: String
        }
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions",
                body: Body(
                    botId: botId,
                    title: title,
                    projectId: projectId,
                    model: model,
                    effort: effort,
                    workstreamId: workstreamId,
                    source: "ios"
                ),
                idempotencyKey: UUID().uuidString,
                as: CreateSessionResponse.self
            )
        }
        upsertSessionInSnapshot(res.session)
        await persistAndNotifySnapshot()
        return res.session
    }

    public func createProjectSession(
        projectId: String,
        mode: String = "new_worktree",
        botId: String? = nil,
        branch: String? = nil,
        baseRef: String? = nil,
        title: String? = nil,
        workstreamId: String? = nil
    ) async throws -> SessionSummary {
        struct Body: Encodable {
            let mode: String
            let botId: String?
            let branch: String?
            let baseRef: String?
            let title: String?
            let workstreamId: String?
            let source: String
        }
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/projects/\(urlEscape(projectId))/sessions",
                body: Body(
                    mode: mode,
                    botId: botId,
                    branch: branch,
                    baseRef: baseRef,
                    title: title,
                    workstreamId: workstreamId,
                    source: "ios"
                ),
                idempotencyKey: UUID().uuidString,
                as: CreateSessionResponse.self
            )
        }
        upsertSessionInSnapshot(res.session)
        await persistAndNotifySnapshot()
        return res.session
    }

    public func updateSession(
        sessionId: String,
        title: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        permissionMode: String? = nil,
        tags: [String]? = nil,
        includeSubtree: Bool? = nil,
        cancelPendingWakeups: Bool? = nil
    ) async throws -> SessionSummary {
        struct Body: Encodable {
            let title: String?
            let pinned: Bool?
            let archived: Bool?
            let permissionMode: String?
            let tags: [String]?
            let includeSubtree: Bool?
            let cancelPendingWakeups: Bool?
        }
        struct PatchRes: Decodable {
            let session: SessionSummary
        }
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "PATCH",
                path: "/api/v1/sessions/\(urlEscape(sessionId))",
                body: Body(
                    title: title,
                    pinned: pinned,
                    archived: archived,
                    permissionMode: permissionMode,
                    tags: tags,
                    includeSubtree: includeSubtree,
                    cancelPendingWakeups: cancelPendingWakeups
                ),
                as: PatchRes.self
            )
        }
        upsertSessionInSnapshot(res.session)
        await persistAndNotifySnapshot()
        return res.session
    }

    public func deleteSession(sessionId: String) async throws {
        try await executeWithRevocationGuard { transport in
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
        }
        try? await cacheStore.removeSessionEvents(sessionId: sessionId, hubId: hub.id, policy: hub.storagePolicy)
        snapshot.sessions.removeAll(where: { $0.id == sessionId })
        await persistAndNotifySnapshot()
    }

    public func fetchArchivePreview(sessionId: String) async throws -> ArchiveLeakGuardSummary {
        try await executeWithRevocationGuard { transport in
            try await transport.getJSON(
                path: "/api/v1/sessions/\(urlEscape(sessionId))/archive-preview",
                as: ArchiveLeakGuardSummary.self
            )
        }
    }

    public func submitTurn(
        sessionId: String,
        prompt: String,
        artifacts: [ArtifactRef] = [],
        idempotencyKey: String? = nil
    ) async throws -> SubmitTurnResponse {
        struct Body: Encodable {
            let userPrompt: String
            let artifacts: [ArtifactRef]?
        }
        let stableKey = idempotencyKey ?? UUID().uuidString
        let res = try await withTransportRetry { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/turns",
                body: Body(userPrompt: prompt, artifacts: artifacts.isEmpty ? nil : artifacts),
                idempotencyKey: stableKey,
                as: SubmitTurnResponse.self
            )
        }
        if res.sessionId != sessionId {
            await notifyRollover(from: sessionId, to: res.sessionId)
        }
        return res
    }

    public func retrySessionTurn(sessionId: String) async throws -> SubmitTurnResponse {
        struct EmptyBody: Encodable {}
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/retry",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: SubmitTurnResponse.self
            )
        }
        if res.sessionId != sessionId {
            await notifyRollover(from: sessionId, to: res.sessionId)
        }
        return res
    }

    public func steerSession(
        sessionId: String,
        text: String,
        artifacts: [ArtifactRef] = [],
        idempotencyKey: String? = nil
    ) async throws {
        struct Body: Encodable {
            let text: String
            let artifacts: [ArtifactRef]?
        }
        struct OkRes: Decodable { let ok: Bool? }
        let stableKey = idempotencyKey ?? UUID().uuidString
        _ = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/steer",
                body: Body(text: text, artifacts: artifacts.isEmpty ? nil : artifacts),
                idempotencyKey: stableKey,
                as: OkRes.self
            )
        }
    }

    public func cancelSession(sessionId: String, reason: String = "ios_user_cancel") async throws {
        struct Body: Encodable { let reason: String }
        struct AnyRes: Decodable { let ok: Bool? }
        _ = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/cancel",
                body: Body(reason: reason),
                idempotencyKey: UUID().uuidString,
                as: AnyRes.self
            )
        }
    }

    public func rollbackSession(sessionId: String, targetTurnIndex: Int, chatOnly: Bool = true) async throws {
        struct Body: Encodable {
            let targetTurnIndex: Int
            let chatOnly: Bool
        }
        struct OkRes: Decodable { let ok: Bool }
        _ = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/rollback",
                body: Body(targetTurnIndex: targetTurnIndex, chatOnly: chatOnly),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
        }
        // Invalidate cached session events so superseded turns never linger as ghosts
        try? await cacheStore.removeSessionEvents(sessionId: sessionId, hubId: hub.id, policy: hub.storagePolicy)
    }

    public func forkSession(
        sessionId: String,
        atTurn: Int? = nil,
        title: String? = nil,
        cloneWorktree: Bool? = nil,
        includeUncommitted: Bool? = nil
    ) async throws -> SessionForkResponse {
        struct Body: Encodable {
            let atTurn: Int?
            let title: String?
            let cloneWorktree: Bool?
            let includeUncommitted: Bool?
        }
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/fork",
                body: Body(
                    atTurn: atTurn,
                    title: title,
                    cloneWorktree: cloneWorktree,
                    includeUncommitted: includeUncommitted
                ),
                idempotencyKey: UUID().uuidString,
                as: SessionForkResponse.self
            )
        }
        upsertSessionInSnapshot(res.session)
        await persistAndNotifySnapshot()
        return res
    }

    public func exportSessionMarkdown(
        sessionId: String,
        includeRolloverChain: Bool = true
    ) async throws -> String {
        let path = Self.buildPath(
            "/api/v1/sessions/\(urlEscape(sessionId))/export",
            queryItems: [
                URLQueryItem(name: "format", value: "markdown"),
                URLQueryItem(name: "includeRolloverChain", value: includeRolloverChain ? "true" : "false"),
            ]
        )
        return try await executeWithRevocationGuard { transport in
            let res = try await transport.request(
                method: "GET",
                path: path,
                headers: [:],
                body: nil,
                timeoutSeconds: 20
            )
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return res.text
        }
    }

    public func resolveApproval(
        approval: ApprovalRequest,
        decision: ApprovalDecision,
        reason: String? = nil,
        requireBiometricsForHardL2: Bool = true,
        idempotencyKey: String? = nil
    ) async throws {
        var effectiveDecision = decision
        if approval.isNonCacheableRedline && decision == .allowSession {
            effectiveDecision = .allowOnce
        }
        if approval.isNonCacheableRedline && effectiveDecision != .reject && requireBiometricsForHardL2 {
            let auth = await biometricGuard.authorizeHardL2Approval(
                reason: "Authorize security redline action: \(approval.matchedRule ?? approval.toolName)"
            )
            switch auth {
            case .authenticated, .unavailableFallbackAllowed:
                break
            case .cancelled:
                throw HubTransportError.httpError(status: 403, body: "Biometric authorization cancelled")
            case .failed(let detail):
                let clean = detail.trimmingCharacters(in: .whitespacesAndNewlines)
                let message = clean.isEmpty
                    ? "Biometric verification failed"
                    : "Biometric verification failed: \(clean)"
                throw HubTransportError.httpError(status: 403, body: message)
            }
        }

        struct Body: Encodable {
            let sessionId: String
            let decision: String
            let resolvedBy: String
            let reason: String?
        }
        struct OkRes: Decodable { let ok: Bool }
        let stableKey = idempotencyKey ?? UUID().uuidString

        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/approvals/\(urlEscape(approval.approvalId))/resolve",
                body: Body(
                    sessionId: approval.sessionId,
                    decision: effectiveDecision.rawValue,
                    resolvedBy: "ios:\(hub.deviceId)",
                    reason: reason
                ),
                idempotencyKey: stableKey,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    /// Resolves a Soft L2 approval directly by `approvalId` (used by lock-screen quick actions and offline outbox replay).
    /// Strictly refuses if the cached snapshot marks this approval as Hard L2, and always attaches `Idempotency-Key`.
    public func resolveSoftApprovalById(
        approvalId: String,
        sessionId: String? = nil,
        decision: ApprovalDecision,
        reason: String? = nil,
        idempotencyKey: String? = nil
    ) async throws {
        let existing = snapshot.inbox.pendingApprovals.first(where: { $0.approvalId == approvalId })
        if existing?.isHardL2 == true {
            throw HubTransportError.httpError(
                status: 403,
                body: "HARD_L2_BACKGROUND_FORBIDDEN: Hard L2 approvals require foreground inspection and Face ID."
            )
        }
        // Soft L2 background/outbox actions strictly use allow_once or reject
        let effectiveDecision: ApprovalDecision = (decision == .reject) ? .reject : .allowOnce
        let effectiveSessionId = (sessionId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? sessionId!.trimmingCharacters(in: .whitespacesAndNewlines)
            : (existing?.sessionId ?? "")
        let stableKey = idempotencyKey ?? UUID().uuidString

        struct Body: Encodable {
            let sessionId: String
            let decision: String
            let resolvedBy: String
            let reason: String?
        }
        struct OkRes: Decodable { let ok: Bool }

        try await withTransportRetry { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/approvals/\(urlEscape(approvalId))/resolve",
                body: Body(
                    sessionId: effectiveSessionId,
                    decision: effectiveDecision.rawValue,
                    resolvedBy: "ios:\(hub.deviceId)",
                    reason: reason
                ),
                idempotencyKey: stableKey,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func answerDecision(
        decisionId: String,
        selectedOptionIds: [String],
        customText: String?,
        idempotencyKey: String? = nil
    ) async throws {
        struct Body: Encodable {
            let selectedOptionIds: [String]?
            let customText: String?
            let answeredBy: String
        }
        struct OkRes: Decodable { let ok: Bool }
        let cleanedText = customText?.trimmingCharacters(in: .whitespacesAndNewlines)
        let stableKey = idempotencyKey ?? UUID().uuidString
        try await withTransportRetry { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/decisions/\(urlEscape(decisionId))/answer",
                body: Body(
                    selectedOptionIds: selectedOptionIds.isEmpty ? nil : selectedOptionIds,
                    customText: (cleanedText?.isEmpty == false) ? cleanedText : nil,
                    answeredBy: "ios:\(hub.deviceId)"
                ),
                idempotencyKey: stableKey,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    /// Replays a queued `OfflineQueuedMutation` through this engine's shared transport & revocation guard
    /// with its stable `Idempotency-Key` header so flaky networks never double-execute mutations.
    public func replayOfflineMutation(_ mutation: OfflineQueuedMutation) async throws {
        switch mutation.kind {
        case .sendTurn(let sessionId, let text):
            _ = try await submitTurn(
                sessionId: sessionId,
                prompt: text,
                artifacts: [],
                idempotencyKey: mutation.idempotencyKey
            )
            try? await refreshDelta()

        case .answerDecision(_, let decisionId, let selectedOptionIds, let customText):
            try await answerDecision(
                decisionId: decisionId,
                selectedOptionIds: selectedOptionIds,
                customText: customText,
                idempotencyKey: mutation.idempotencyKey
            )

        case .resolveSoftApproval(let approvalId, let sessionId, let decision):
            try await resolveSoftApprovalById(
                approvalId: approvalId,
                sessionId: sessionId,
                decision: decision,
                idempotencyKey: mutation.idempotencyKey
            )
        }
    }

    public func dismissDecision(decisionId: String, reason: String? = nil) async throws {
        struct Body: Encodable {
            let dismissedBy: String
            let reason: String?
        }
        struct OkRes: Decodable { let ok: Bool }
        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/decisions/\(urlEscape(decisionId))/dismiss",
                body: Body(dismissedBy: "ios:\(hub.deviceId)", reason: reason),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func reviewDraft(id: String, approve: Bool, scope: String? = nil) async throws {
        struct Body: Encodable {
            let approve: Bool
            let scope: String?
        }
        struct Res: Decodable { let status: String? }
        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/drafts/\(urlEscape(id))/review",
                body: Body(approve: approve, scope: scope),
                idempotencyKey: UUID().uuidString,
                as: Res.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func replyTerminalAttention(id: String, text: String, appendNewline: Bool = true) async throws {
        struct Body: Encodable {
            let text: String
            let appendNewline: Bool
        }
        struct OkRes: Decodable { let ok: Bool? }
        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/terminal-attention/\(urlEscape(id))/reply",
                body: Body(text: text, appendNewline: appendNewline),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func dismissTerminalAttention(id: String) async throws {
        struct EmptyBody: Encodable {}
        struct OkRes: Decodable { let ok: Bool? }
        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/terminal-attention/\(urlEscape(id))/dismiss",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func completeBrowserTakeover(id: String, note: String? = nil) async throws {
        struct Body: Encodable { let note: String? }
        struct OkRes: Decodable { let ok: Bool? }
        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/browser/takeovers/\(urlEscape(id))/complete",
                body: Body(note: note),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func cancelBrowserTakeover(id: String, reason: String? = nil) async throws {
        struct Body: Encodable { let reason: String? }
        struct OkRes: Decodable { let ok: Bool? }
        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/browser/takeovers/\(urlEscape(id))/cancel",
                body: Body(reason: reason),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func dismissOfflineNode(nodeId: String) async throws {
        struct EmptyBody: Encodable {}
        struct OkRes: Decodable { let ok: Bool? }
        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/nodes/\(urlEscape(nodeId))/dismiss-offline",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func retryFailedJob(jobId: String) async throws {
        struct EmptyBody: Encodable {}
        struct OkRes: Decodable { let ok: Bool }
        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/jobs/\(urlEscape(jobId))/retry",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func dismissFailedJob(jobId: String) async throws {
        struct EmptyBody: Encodable {}
        struct OkRes: Decodable { let ok: Bool }
        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/jobs/\(urlEscape(jobId))/dismiss",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func dismissAllFailedJobs(jobIds: [String]? = nil) async throws {
        struct Body: Encodable { let jobIds: [String]? }
        struct OkRes: Decodable { let ok: Bool? }
        try await executeWithRevocationGuard { transport in
            _ = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/jobs/dismiss-failed",
                body: Body(jobIds: jobIds),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
            try? await syncDeltaOrBootstrap(via: transport)
        }
    }

    public func fetchProviderModels() async throws -> [ProviderCatalogEntry] {
        let res = try await executeWithRevocationGuard { transport in
            try await transport.getJSON(path: "/api/v1/providers/models", as: ProviderModelsResponse.self)
        }
        return res.providers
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
        let normalizedEffort = effort?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveEffort = (normalizedEffort?.isEmpty == false) ? normalizedEffort : nil
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(urlEscape(sessionId))/switch-model",
                body: Body(provider: provider, model: model, effort: effectiveEffort),
                as: Res.self
            )
        }
        upsertSessionInSnapshot(res.session)
        await persistAndNotifySnapshot()
        return res.session
    }

    public func fetchWorkstreamDetail(workstreamId: String) async throws -> WorkstreamDetail {
        try await executeWithRevocationGuard { transport in
            try await transport.getJSON(
                path: "/api/v1/workstreams/\(urlEscape(workstreamId))",
                as: WorkstreamDetail.self
            )
        }
    }

    public func fetchWorkstreamDoc(workstreamId: String, slug: String) async throws -> WorkstreamDoc {
        let res = try await executeWithRevocationGuard { transport in
            try await transport.getJSON(
                path: "/api/v1/workstreams/\(urlEscape(workstreamId))/docs/\(urlEscape(slug))",
                as: WorkstreamDocResponse.self
            )
        }
        return res.doc
    }

    public func updateWorkstream(
        id: String,
        title: String? = nil,
        phase: String? = nil,
        briefMd: String? = nil
    ) async throws -> WorkstreamSummary {
        struct Body: Encodable {
            let title: String?
            let phase: String?
            let briefMd: String?
        }
        struct Res: Decodable { let workstream: WorkstreamSummary }
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "PATCH",
                path: "/api/v1/workstreams/\(urlEscape(id))",
                body: Body(title: title, phase: phase, briefMd: briefMd),
                idempotencyKey: nil,
                as: Res.self
            )
        }
        return res.workstream
    }

    public func archiveWorkstream(id: String) async throws {
        struct EmptyBody: Encodable {}
        struct Res: Decodable { let ok: Bool? }
        _ = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/workstreams/\(urlEscape(id))/archive",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: Res.self
            )
        }
    }

    public func reopenWorkstream(id: String, restoreSessions: Bool = false) async throws {
        struct Body: Encodable { let restoreSessions: Bool }
        struct Res: Decodable { let ok: Bool? }
        _ = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/workstreams/\(urlEscape(id))/reopen",
                body: Body(restoreSessions: restoreSessions),
                idempotencyKey: UUID().uuidString,
                as: Res.self
            )
        }
    }

    public func runNodeDoctor(nodeId: String) async throws -> JSONValue {
        struct EmptyBody: Encodable {}
        return try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/nodes/\(urlEscape(nodeId))/doctor",
                body: EmptyBody(),
                idempotencyKey: nil,
                as: JSONValue.self
            )
        }
    }

    public func fetchCronJobs() async throws -> [CronJobRecord] {
        let res = try await executeWithRevocationGuard { transport in
            try await transport.getJSON(path: "/api/v1/cron", as: CronJobsResponse.self)
        }
        return res.jobs
    }

    public func previewCron(expr: String, timezone: String? = nil, count: Int = 5) async throws -> CronPreviewResponse {
        var items = [
            URLQueryItem(name: "expr", value: expr),
            URLQueryItem(name: "count", value: "\(count)"),
        ]
        if let tz = timezone?.trimmingCharacters(in: .whitespacesAndNewlines), !tz.isEmpty {
            items.append(URLQueryItem(name: "timezone", value: tz))
        }
        let path = Self.buildPath("/api/v1/cron/preview", queryItems: items)
        return try await executeWithRevocationGuard { transport in
            try await transport.getJSON(path: path, as: CronPreviewResponse.self)
        }
    }

    public func fetchCronRuns(id: String, limit: Int = 20) async throws -> [CronRunHistoryItem] {
        let path = Self.buildPath(
            "/api/v1/cron/\(urlEscape(id))/runs",
            queryItems: [URLQueryItem(name: "limit", value: "\(limit)")]
        )
        let res = try await executeWithRevocationGuard { transport in
            try await transport.getJSON(path: path, as: CronRunsResponse.self)
        }
        return res.runs
    }

    public func createCronJob(_ input: CreateCronJobInput) async throws -> CronJobRecord {
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/cron",
                body: input,
                idempotencyKey: UUID().uuidString,
                as: CronJobMutationResponse.self
            )
        }
        return res.job
    }

    public func updateCronJob(id: String, patch: UpdateCronJobInput) async throws -> CronJobRecord {
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "PATCH",
                path: "/api/v1/cron/\(urlEscape(id))",
                body: patch,
                as: CronJobMutationResponse.self
            )
        }
        return res.job
    }

    public func runCronJob(id: String) async throws {
        struct EmptyBody: Encodable {}
        struct OkRes: Decodable { let ok: Bool? }
        _ = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/cron/\(urlEscape(id))/run",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: OkRes.self
            )
        }
    }

    public func deleteCronJob(id: String) async throws {
        try await executeWithRevocationGuard { transport in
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
        }
    }

    public func fetchDevices() async throws -> [ClientDeviceRecord] {
        let res = try await executeWithRevocationGuard { transport in
            try await transport.getJSON(path: "/api/v1/devices", as: DevicesListResponse.self)
        }
        return res.devices
    }

    public func updateDeviceLabel(deviceId: String, label: String) async throws -> ClientDeviceRecord {
        struct Body: Encodable { let label: String }
        struct PatchRes: Decodable { let device: ClientDeviceRecord }
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "PATCH",
                path: "/api/v1/devices/\(urlEscape(deviceId))",
                body: Body(label: label),
                as: PatchRes.self
            )
        }
        return res.device
    }

    public func rotateDeviceToken(deviceId: String) async throws -> RotateDeviceTokenResponse {
        struct EmptyBody: Encodable {}
        return try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/devices/\(urlEscape(deviceId))/rotate-token",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: RotateDeviceTokenResponse.self
            )
        }
    }

    public func revokeDevice(deviceId: String) async throws -> ClientDeviceRecord {
        struct EmptyBody: Encodable {}
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/devices/\(urlEscape(deviceId))/revoke",
                body: EmptyBody(),
                idempotencyKey: UUID().uuidString,
                as: RevokeDeviceResponse.self
            )
        }
        return res.device
    }

    /// Fetches raw artifact bytes via the active `HubTransport` so images and videos render reliably
    /// across BOTH Direct LAN/VPN and E2EE Relay tunnels.
    public func fetchArtifactData(
        artifactId: String,
        downloadUrl: String? = nil,
        timeoutSeconds: TimeInterval = 25
    ) async throws -> Data {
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
        return try await executeWithRevocationGuard { transport in
            let res = try await transport.request(
                method: "GET",
                path: path,
                headers: [:],
                body: nil,
                timeoutSeconds: timeoutSeconds
            )
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return res.body
        }
    }

    /// Requests a fresh short-lived signed artifact URL (`GET /api/v1/artifacts/:id/sign`) when
    /// connected over Direct LAN/VPN so `AVPlayer` can stream with HTTP byte-range support.
    /// Returns `nil` over E2EE Relay because `AVPlayer` cannot dial the encrypted relay tunnel directly.
    public func fetchSignedDirectArtifactUrl(artifactId: String) async throws -> URL? {
        try await executeWithRevocationGuard { transport in
            guard transport.transportKind != .e2eeRelay else {
                return nil
            }
            let signed = try await transport.getJSON(
                path: "/api/v1/artifacts/\(urlEscape(artifactId))/sign",
                as: ArtifactSignResponse.self,
                timeoutSeconds: 15
            )
            if let direct = transport as? DirectTransport,
               let rel = signed.relativeDownloadPath?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rel.isEmpty {
                let baseStr = direct.baseUrl.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                let normalizedRel = rel.hasPrefix("/") ? rel : "/\(rel)"
                if let resolved = URL(string: baseStr + normalizedRel) {
                    return resolved
                }
            }
            return URL(string: signed.downloadUrl)
        }
    }

    // MARK: - Universal File Preview & Workspace Tree APIs

    private nonisolated static func buildStrictQueryPath(_ basePath: String, queryItems: [URLQueryItem]) -> String {
        guard !queryItems.isEmpty else { return basePath }
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&=+#")
        let encodedQuery = queryItems.compactMap { item -> String? in
            guard let name = item.name.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
            let val = (item.value ?? "").addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
            return "\(name)=\(val)"
        }.joined(separator: "&")
        return encodedQuery.isEmpty ? basePath : "\(basePath)?\(encodedQuery)"
    }

    public nonisolated static func filePreviewPath(target: FilePreviewTarget, path: String) throws -> String {
        let base: String
        if let sid = target.sessionId {
            base = "/api/v1/sessions/\(escapePathSegment(sid))/files/preview"
        } else if let nid = target.nodeId {
            base = "/api/v1/nodes/\(escapePathSegment(nid))/files/preview"
        } else {
            throw FilePreviewError(
                code: .missingTarget,
                message: "A session or node context is required to preview files."
            )
        }
        var items = [URLQueryItem(name: "path", value: path)]
        if let cwd = target.cwd {
            items.append(URLQueryItem(name: "cwd", value: cwd))
        }
        return buildStrictQueryPath(base, queryItems: items)
    }

    public nonisolated static func fileRawPath(target: FilePreviewTarget, path: String) throws -> String {
        let base: String
        if let sid = target.sessionId {
            base = "/api/v1/sessions/\(escapePathSegment(sid))/files/raw"
        } else if let nid = target.nodeId {
            base = "/api/v1/nodes/\(escapePathSegment(nid))/files/raw"
        } else {
            throw FilePreviewError(
                code: .missingTarget,
                message: "A session or node context is required to load raw file data."
            )
        }
        var items = [URLQueryItem(name: "path", value: path)]
        if let cwd = target.cwd {
            items.append(URLQueryItem(name: "cwd", value: cwd))
        }
        return buildStrictQueryPath(base, queryItems: items)
    }

    public nonisolated static func fileOpenExternalPath(target: FilePreviewTarget) throws -> String {
        if let sid = target.sessionId {
            return "/api/v1/sessions/\(escapePathSegment(sid))/files/open"
        } else if let nid = target.nodeId {
            return "/api/v1/nodes/\(escapePathSegment(nid))/files/open"
        } else {
            throw FilePreviewError(
                code: .missingTarget,
                message: "A session or node context is required to open files externally."
            )
        }
    }

    public nonisolated static func workspaceFileTreePath(
        nodeId: String,
        cwd: String,
        relPath: String = "",
        maxEntries: Int = 200
    ) -> String {
        let base = "/api/v1/nodes/\(escapePathSegment(nodeId))/files/tree"
        let clampedMax = max(1, min(1000, maxEntries))
        let items = [
            URLQueryItem(name: "cwd", value: cwd),
            URLQueryItem(name: "path", value: relPath),
            URLQueryItem(name: "maxEntries", value: "\(clampedMax)"),
        ]
        return buildStrictQueryPath(base, queryItems: items)
    }

    public func fetchFilePreview(
        target: FilePreviewTarget,
        path: String
    ) async throws -> FilePreviewResponse {
        let requestPath = try Self.filePreviewPath(target: target, path: path)
        return try await withTransportRetry { transport in
            let res = try await transport.request(
                method: "GET",
                path: requestPath,
                headers: [:],
                body: nil,
                timeoutSeconds: 20
            )
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            guard (200..<300).contains(res.status) else {
                throw FilePreviewError.fromHttpResponse(status: res.status, body: res.text)
            }
            return try res.decode(FilePreviewResponse.self)
        }
    }

    public nonisolated static let fileMediaChunkSizeBytes = 2 * 1024 * 1024

    public nonisolated static func resolveDirectUrl(baseUrl: URL, relativeOrAbsolute: String) -> URL? {
        let trimmed = relativeOrAbsolute.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            return URL(string: trimmed)
        }
        if !trimmed.hasPrefix("/") {
            let prefixEnd = trimmed.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? trimmed.endIndex
            if trimmed[..<prefixEnd].contains(":") {
                return nil
            }
        }
        let baseStr = baseUrl.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !baseStr.isEmpty else { return nil }
        let relNoLeadingSlash = trimmed.drop(while: { $0 == "/" })
        return URL(string: "\(baseStr)/\(relNoLeadingSlash)")
    }

    public func resolveDirectFileStreamUrl(preview: FilePreviewResponse) async -> URL? {
        guard let streamUrl = preview.streamUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
              !streamUrl.isEmpty else {
            return nil
        }
        guard let transport = await router.currentTransport() else {
            return nil
        }
        guard transport.transportKind != .e2eeRelay else {
            return nil
        }
        if let direct = transport as? DirectTransport {
            return Self.resolveDirectUrl(baseUrl: direct.baseUrl, relativeOrAbsolute: streamUrl)
        }
        let lower = streamUrl.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            return URL(string: streamUrl)
        }
        return nil
    }

    public func fetchFileRawData(
        target: FilePreviewTarget,
        path: String
    ) async throws -> Data {
        let requestPath = try Self.fileRawPath(target: target, path: path)
        return try await withTransportRetry { transport in
            let res = try await transport.request(
                method: "GET",
                path: requestPath,
                headers: [:],
                body: nil,
                timeoutSeconds: 30
            )
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            guard (200..<300).contains(res.status) else {
                throw FilePreviewError.fromHttpResponse(status: res.status, body: res.text)
            }
            return res.body
        }
    }

    public func downloadFileChunkedToURL(
        target: FilePreviewTarget,
        path: String,
        expectedByteSize: Int? = nil,
        destinationURL: URL,
        chunkSizeBytes: Int = SyncEngine.fileMediaChunkSizeBytes,
        onProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> URL {
        let requestPath = try Self.fileRawPath(target: target, path: path)
        let clampedChunkSize = max(64 * 1024, min(chunkSizeBytes, 4 * 1024 * 1024))
        let fm = FileManager.default
        let parentDir = destinationURL.deletingLastPathComponent()
        try fm.createDirectory(at: parentDir, withIntermediateDirectories: true)
        if fm.fileExists(atPath: destinationURL.path) {
            try fm.removeItem(at: destinationURL)
        }
        guard fm.createFile(atPath: destinationURL.path, contents: nil) else {
            throw FilePreviewError(
                code: .unknown,
                message: "Unable to create temporary file for media download."
            )
        }

        let handle: FileHandle
        do {
            handle = try FileHandle(forWritingTo: destinationURL)
        } catch {
            try? fm.removeItem(at: destinationURL)
            throw error
        }

        var handleClosed = false
        do {
            var offset = 0
            var totalBytes: Int? = (expectedByteSize ?? 0) > 0 ? expectedByteSize : nil
            let maxChunks = 16_384
            var chunkIndex = 0

            while chunkIndex < maxChunks {
                try Task.checkCancellation()
                chunkIndex += 1

                let endByte: Int
                if let totalBytes, totalBytes > 0 {
                    endByte = min(offset + clampedChunkSize - 1, totalBytes - 1)
                } else {
                    endByte = offset + clampedChunkSize - 1
                }
                if endByte < offset {
                    break
                }

                let requestedLen = endByte - offset + 1
                let currentOffset = offset
                let rangeHeader = "bytes=\(currentOffset)-\(endByte)"
                let res = try await withTransportRetry { transport in
                    let response = try await transport.request(
                        method: "GET",
                        path: requestPath,
                        headers: ["range": rangeHeader],
                        body: nil,
                        timeoutSeconds: 30
                    )
                    if response.status == 401 {
                        throw HubTransportError.unauthorized
                    }
                    if response.status == 416 && currentOffset > 0 {
                        return response
                    }
                    guard response.status == 200 || response.status == 206 else {
                        throw FilePreviewError.fromHttpResponse(status: response.status, body: response.text)
                    }
                    return response
                }

                if res.status == 416 && offset > 0 {
                    onProgress?(1.0)
                    break
                }

                let contentRangeHeader = res.headers.first { $0.key.lowercased() == "content-range" }?.value
                if let parsedTotal = FilePreviewResponse.parseContentRangeTotalBytes(contentRangeHeader) {
                    totalBytes = parsedTotal
                }

                if res.status == 200 {
                    if offset > 0 {
                        try handle.truncate(atOffset: 0)
                        try handle.seek(toOffset: 0)
                    }
                    if !res.body.isEmpty {
                        try handle.write(contentsOf: res.body)
                    }
                    offset = res.body.count
                    onProgress?(1.0)
                    break
                }

                if res.body.isEmpty {
                    onProgress?(1.0)
                    break
                }

                try handle.write(contentsOf: res.body)
                offset += res.body.count

                if let totalBytes, totalBytes > 0 {
                    let progress = min(1.0, max(0.0, Double(offset) / Double(totalBytes)))
                    onProgress?(progress)
                    if offset >= totalBytes {
                        break
                    }
                } else if res.body.count < requestedLen {
                    onProgress?(1.0)
                    break
                }
            }

            try handle.close()
            handleClosed = true
            return destinationURL
        } catch {
            if !handleClosed {
                try? handle.close()
            }
            try? fm.removeItem(at: destinationURL)
            throw error
        }
    }

    public func openFileExternally(
        target: FilePreviewTarget,
        path: String,
        app: String = "vscode",
        line: Int? = nil,
        column: Int? = nil
    ) async throws -> FilePreviewOpenExternalResponse {
        struct Body: Encodable {
            let path: String
            let cwd: String?
            let app: String
            let line: Int?
            let column: Int?
        }
        let requestPath = try Self.fileOpenExternalPath(target: target)
        let encoded = try JSONEncoder().encode(
            Body(path: path, cwd: target.cwd, app: app, line: line, column: column)
        )
        return try await executeWithRevocationGuard { transport in
            let res = try await transport.request(
                method: "POST",
                path: requestPath,
                headers: ["content-type": "application/json"],
                body: encoded,
                timeoutSeconds: 15
            )
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            guard (200..<300).contains(res.status) else {
                throw FilePreviewError.fromHttpResponse(status: res.status, body: res.text)
            }
            return try res.decode(FilePreviewOpenExternalResponse.self)
        }
    }

    public func fetchWorkspaceFileTree(
        nodeId: String,
        cwd: String,
        relPath: String = "",
        maxEntries: Int = 200
    ) async throws -> WorkspaceTreeResponse {
        let requestPath = Self.workspaceFileTreePath(
            nodeId: nodeId,
            cwd: cwd,
            relPath: relPath,
            maxEntries: maxEntries
        )
        return try await withTransportRetry { transport in
            let res = try await transport.request(
                method: "GET",
                path: requestPath,
                headers: [:],
                body: nil,
                timeoutSeconds: 20
            )
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            guard (200..<300).contains(res.status) else {
                throw FilePreviewError.fromHttpResponse(status: res.status, body: res.text)
            }
            return try res.decode(WorkspaceTreeResponse.self)
        }
    }

    public func searchSessions(query: String, limit: Int = 20) async throws -> [SessionSearchHit] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let path = Self.buildPath(
            "/api/v1/sessions/search",
            queryItems: [
                URLQueryItem(name: "q", value: trimmed),
                URLQueryItem(name: "limit", value: "\(limit)"),
            ]
        )
        let res = try await executeWithRevocationGuard { transport in
            try await transport.getJSON(path: path, as: SessionSearchResponse.self)
        }
        return res.hits
    }

    public func uploadAttachment(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.uploadArtifact(
                data: data,
                mimeType: mimeType,
                sessionId: sessionId,
                filename: filename
            )
        }
    }

    public func fetchPushChannel() async throws -> DevicePushGetResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.getJSON(
                path: "/api/v1/devices/\(urlEscape(hub.deviceId))/push",
                as: DevicePushGetResponse.self
            )
        }
    }

    public func savePushChannel(_ config: DevicePushChannelConfig) async throws -> DevicePushChannelSummary {
        struct PutRes: Decodable {
            let ok: Bool
            let channel: DevicePushChannelSummary
        }
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "PUT",
                path: "/api/v1/devices/\(urlEscape(hub.deviceId))/push",
                body: config,
                as: PutRes.self
            )
        }
        return res.channel
    }

    public func muteSessionPush(sessionId: String, muted: Bool) async throws -> DevicePushChannelSummary {
        struct Body: Encodable {
            let sessionId: String
            let muted: Bool
        }
        struct Res: Decodable {
            let ok: Bool?
            let channel: DevicePushChannelSummary
        }
        let res = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/devices/\(urlEscape(hub.deviceId))/push/mute-session",
                body: Body(sessionId: sessionId, muted: muted),
                as: Res.self
            )
        }
        return res.channel
    }

    public func testPushNotification() async throws -> DevicePushTestResponse {
        struct EmptyBody: Encodable {}
        return try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/devices/\(urlEscape(hub.deviceId))/push/test",
                body: EmptyBody(),
                as: DevicePushTestResponse.self
            )
        }
    }

    // MARK: - Internal Sync & Realtime Mechanics

    /// Verifies HTTP 401 against `GET /api/v1/devices/me` before wiping credentials so transient
    /// or endpoint-specific 401 responses never irreversibly self-destruct a paired device.
    private func handlePotentialRevocation(_ err: HubTransportError, via transport: (any HubTransport)? = nil) async {
        switch err {
        case .deviceRevoked:
            await triggerSelfDestruct(reason: err.localizedDescription)
        case .unauthorized:
            let probeTransport: (any HubTransport)?
            if let transport {
                probeTransport = transport
            } else {
                probeTransport = await router.currentTransport()
            }
            guard let probeTransport else { return }
            do {
                let res = try await probeTransport.request(
                    method: "GET",
                    path: "/api/v1/devices/me",
                    headers: [:],
                    body: nil,
                    timeoutSeconds: 8
                )
                if res.status == 401 || res.status == 404 {
                    await triggerSelfDestruct(reason: "DEVICE_REVOKED_HTTP_\(res.status)")
                }
            } catch let probeErr as HubTransportError where probeErr.triggersSelfDestruct {
                await triggerSelfDestruct(reason: probeErr.localizedDescription)
            } catch {
                // Transient network error while confirming revocation -> keep credentials intact
            }
        default:
            break
        }
    }

    private func resolveWithRevocationGuard(forceReconnect: Bool = false) async throws -> any HubTransport {
        do {
            return try await router.resolveTransport(forceReconnect: forceReconnect)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await handlePotentialRevocation(err)
            throw err
        }
    }

    internal func executeWithRevocationGuard<T: Sendable>(
        _ operation: (any HubTransport) async throws -> T
    ) async throws -> T {
        let transport = try await resolveWithRevocationGuard()
        do {
            return try await operation(transport)
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await handlePotentialRevocation(err, via: transport)
            throw err
        }
    }

    internal func withTransportRetry<T: Sendable>(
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
            await handlePotentialRevocation(err, via: first)
            throw err
        } catch HubTransportError.disconnected {
            // Transparently retry once if the underlying transport was replaced mid-request
            let fresh = try await resolveWithRevocationGuard()
            do {
                return try await operation(fresh)
            } catch let retryErr as HubTransportError where retryErr.triggersSelfDestruct {
                await handlePotentialRevocation(retryErr, via: fresh)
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
            // Backfill Hub metadata when Hub supplies friendly displayName / instanceId / fingerprint
            if boot.hubName != nil || boot.profileName != nil || boot.hubInstanceId != nil || boot.hubFingerprint != nil {
                let meta = HubBootstrapMetadata(
                    hubName: boot.hubName,
                    profileName: boot.profileName,
                    hubInstanceId: boot.hubInstanceId,
                    hubFingerprint: boot.hubFingerprint
                )
                let del = delegate
                await MainActor.run { del?.syncEngineDidReceiveHubMetadata(meta) }
            }
            // Preserve existing non-nil `latestPlan` across mobile-trimmed bootstrap payloads
            // and exclude sidechat sessions so they never enter the main sessions list.
            let existingById = Dictionary(
                snapshot.sessions
                    .filter { !$0.isSidechatSession }
                    .map { ($0.id, $0) },
                uniquingKeysWith: { _, newer in newer }
            )
            let mergedSessions = boot.sessions
                .filter { !$0.isSidechatSession }
                .map { incoming in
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

            var sessionsById = Dictionary(
                snapshot.sessions
                    .filter { !$0.isSidechatSession }
                    .map { ($0.id, $0) },
                uniquingKeysWith: { _, newer in newer }
            )
            for s in upserts.sessions where !s.isSidechatSession {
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

    private func teardownWsPipeline() {
        wsFrameContinuation?.finish()
        wsFrameContinuation = nil
        wsConsumerTask?.cancel()
        wsConsumerTask = nil
    }

    private func openRealtimeStream(via transport: any HubTransport) async throws {
        wsEpoch &+= 1
        let myEpoch = wsEpoch
        teardownWsPipeline()
        if let existing = wsHandle {
            wsHandle = nil
            await existing.close()
        }

        // Strict FIFO AsyncStream pipeline prevents per-frame Task reordering (no scrambled text_delta or ghost bubbles)
        let (stream, continuation) = AsyncStream<UiWsFrame>.makeStream(bufferingPolicy: .unbounded)
        self.wsFrameContinuation = continuation
        self.wsConsumerTask = Task { [weak self] in
            for await frame in stream {
                guard !Task.isCancelled, let self else { break }
                await self.handleWsFrame(frame, epoch: myEpoch)
            }
            await self?.flushBufferedDeltas()
        }

        do {
            let handle = try await transport.openUiEventStream(
                activeSessionId: activeSessionId,
                ephemeralMode: .activeOnly,
                onFrame: { frame in
                    continuation.yield(frame)
                },
                onClose: { [weak self] code, reason in
                    continuation.finish()
                    Task { await self?.handleWsClose(epoch: myEpoch, code: code, reason: reason) }
                }
            )
            wsHandle = handle
        } catch {
            teardownWsPipeline()
            throw error
        }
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
            await handlePotentialRevocation(err, via: newTransport)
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

    private func enqueueEphemeralDelta(_ delta: LiveStreamDelta) async {
        if deltaCoalesceMs == 0 {
            let del = delegate
            await MainActor.run { del?.syncEngineDidReceiveEphemeralDelta(delta) }
            return
        }

        if bufferedDeltasBySession[delta.sessionId] == nil {
            bufferedDeltaOrder.append(delta.sessionId)
        }
        var entry = bufferedDeltasBySession[delta.sessionId] ?? BufferedDelta()
        if let text = delta.textDelta { entry.text += text }
        if let thinking = delta.thinkingDelta { entry.thinking += thinking }
        entry.stepCountDelta += delta.stepCountDelta
        if let ctx = delta.currentContextTokens { entry.currentContextTokens = ctx }
        bufferedDeltasBySession[delta.sessionId] = entry

        if deltaFlushTask == nil {
            let delayNs = deltaCoalesceMs * 1_000_000
            deltaFlushTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: delayNs)
                guard !Task.isCancelled, let self else { return }
                await self.flushBufferedDeltas()
            }
        }
    }

    private func flushBufferedDeltas() async {
        deltaFlushTask?.cancel()
        deltaFlushTask = nil
        guard !bufferedDeltaOrder.isEmpty else { return }
        let order = bufferedDeltaOrder
        let map = bufferedDeltasBySession
        bufferedDeltaOrder.removeAll()
        bufferedDeltasBySession.removeAll()

        let del = delegate
        let toDeliver: [LiveStreamDelta] = order.compactMap { sid in
            guard let buf = map[sid] else { return nil }
            return LiveStreamDelta(
                sessionId: sid,
                textDelta: buf.text.isEmpty ? nil : buf.text,
                thinkingDelta: buf.thinking.isEmpty ? nil : buf.thinking,
                stepCountDelta: buf.stepCountDelta,
                currentContextTokens: buf.currentContextTokens
            )
        }
        guard !toDeliver.isEmpty else { return }
        await MainActor.run {
            for item in toDeliver {
                del?.syncEngineDidReceiveEphemeralDelta(item)
            }
        }
    }

    private func handleWsFrame(_ frame: UiWsFrame, epoch: Int) async {
        guard epoch == wsEpoch, !isStopped else { return }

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
                await enqueueEphemeralDelta(delta)
            }
            return
        }

        if frame.isDurable, let evt = frame.event {
            // Flush any buffered ephemeral deltas strictly BEFORE delivering a durable event
            // so `assistant_final` / `error` never clears buffers before a stale delta flushes.
            await flushBufferedDeltas()

            if let kind = evt["kind"]?.stringValue {
                if kind == "cron_updated" {
                    let del = delegate
                    await MainActor.run { del?.syncEngineDidReceiveCronUpdated() }
                }

                if kind == "race_updated" {
                    let del = delegate
                    await MainActor.run { del?.syncEngineDidReceiveRaceUpdated() }
                }

                if kind == "collab_room_event" {
                    if let eventVal = evt["event"],
                       let eventData = try? JSONEncoder().encode(eventVal),
                       let parsedEvent = try? JSONDecoder().decode(CollabRoomEvent.self, from: eventData) {
                        let roomId = evt["roomId"]?.stringValue ?? parsedEvent.eventRoomId ?? ""
                        if !roomId.isEmpty {
                            let notification = CollabRoomWsNotification(
                                roomId: roomId,
                                event: parsedEvent,
                                createdAt: evt["createdAt"]?.int64Value ?? Int64(Date().timeIntervalSince1970 * 1000)
                            )
                            let del = delegate
                            await MainActor.run { del?.syncEngineDidReceiveCollabRoomEvent(notification) }
                        }
                    }
                    if let seq = frame.syncSeq, seq > snapshot.latestSyncSeq {
                        if seq == snapshot.latestSyncSeq + 1 {
                            snapshot.latestSyncSeq = seq
                        } else {
                            scheduleDebouncedDeltaRefresh()
                        }
                    }
                    return
                }

                if kind == "plugins_updated" {
                    let parsed = PluginsUpdatedEvent.parse(from: evt["payload"])
                    if let seq = frame.syncSeq, seq > snapshot.latestSyncSeq {
                        if seq == snapshot.latestSyncSeq + 1 {
                            snapshot.latestSyncSeq = seq
                        } else {
                            scheduleDebouncedDeltaRefresh()
                        }
                    }
                    let del = delegate
                    await MainActor.run { del?.syncEngineDidReceivePluginsUpdated(parsed) }
                    return
                }

                if kind == "plugin_snapshot_updated" {
                    if let parsed = PluginSnapshotUpdatedEvent.parse(from: evt["payload"]) {
                        if let seq = frame.syncSeq, seq > snapshot.latestSyncSeq {
                            if seq == snapshot.latestSyncSeq + 1 {
                                snapshot.latestSyncSeq = seq
                            } else {
                                scheduleDebouncedDeltaRefresh()
                            }
                        }
                        let del = delegate
                        await MainActor.run { del?.syncEngineDidReceivePluginSnapshotUpdated(parsed) }
                    }
                    return
                }

                if kind == "session_queue_updated",
                   let queueVal = evt["queue"] ?? evt["payload"]?["queue"],
                   let queueData = try? JSONEncoder().encode(queueVal),
                   let parsedQueue = try? JSONDecoder().decode(SessionQueueState.self, from: queueData) {
                    if let seq = frame.syncSeq, seq > snapshot.latestSyncSeq {
                        if seq == snapshot.latestSyncSeq + 1 {
                            snapshot.latestSyncSeq = seq
                        } else {
                            scheduleDebouncedDeltaRefresh()
                        }
                    }
                    let del = delegate
                    await MainActor.run { del?.syncEngineDidReceiveSessionQueueUpdated(parsedQueue) }
                    return
                }

                if kind == "session_native_meta",
                   let payload = evt["payload"],
                   let snapVal = payload["snapshot"],
                   let snapData = try? JSONEncoder().encode(snapVal),
                   let parsedSnap = try? JSONDecoder().decode(ProviderNativeCapabilitiesSnapshot.self, from: snapData) {
                    let nodeId = payload["nodeId"]?.stringValue
                    let targetSid = evt["sessionId"]?.stringValue ?? payload["sessionId"]?.stringValue
                    let providerName = payload["provider"]?.stringValue ?? parsedSnap.provider
                    let update = SessionNativeMetaUpdate(
                        nodeId: nodeId,
                        sessionId: targetSid,
                        provider: providerName,
                        snapshot: parsedSnap
                    )
                    if let targetSid,
                       let modeId = parsedSnap.currentModeId,
                       let idx = snapshot.sessions.firstIndex(where: { $0.id == targetSid }) {
                        snapshot.sessions[idx].currentModeId = modeId
                    }
                    if let seq = frame.syncSeq, seq > snapshot.latestSyncSeq {
                        if seq == snapshot.latestSyncSeq + 1 {
                            snapshot.latestSyncSeq = seq
                        } else {
                            scheduleDebouncedDeltaRefresh()
                        }
                    }
                    let del = delegate
                    await MainActor.run { del?.syncEngineDidReceiveNativeMeta(update) }
                    return
                }

                if let sid = evt["sessionId"]?.stringValue {
                    let sessionEvt = SessionEvent(
                        seq: evt["seq"]?.intValue ?? 0,
                        eventId: evt["eventId"]?.stringValue,
                        sessionId: sid,
                        turnIndex: evt["turnIndex"]?.intValue ?? 0,
                        generation: evt["generation"]?.intValue ?? 1,
                        kind: kind,
                        payload: evt["payload"] ?? .null,
                        createdAt: evt["createdAt"]?.int64Value ?? Int64(Date().timeIntervalSince1970 * 1000)
                    )

                    if kind == "plan_update" {
                        if let idx = snapshot.sessions.firstIndex(where: { $0.id == sid }) {
                            if Self.isPlanClearEvent(sessionEvt) {
                                if snapshot.sessions[idx].latestPlan != nil {
                                    snapshot.sessions[idx].latestPlan = nil
                                    await persistAndNotifySnapshot()
                                }
                            } else if let parsedPlan = Self.extractPlanSnapshot(from: sessionEvt) {
                                snapshot.sessions[idx].latestPlan = parsedPlan
                                await persistAndNotifySnapshot()
                            }
                        }
                    }

                    if kind == "rollback" {
                        try? await cacheStore.removeSessionEvents(sessionId: sid, hubId: hub.id, policy: hub.storagePolicy)
                    }

                    let del = delegate
                    await MainActor.run { del?.syncEngineDidReceiveDurableEvent(sessionEvt) }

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
            }
            if let seq = frame.syncSeq, seq > snapshot.latestSyncSeq {
                scheduleDebouncedDeltaRefresh()
            }
        }
    }

    private static func isPlanClearEvent(_ event: SessionEvent) -> Bool {
        let payload = event.payload
        if payload["removed"]?.boolValue == true {
            return true
        }
        if case .null = payload["snapshot"] {
            return true
        }
        let candidate = payload["snapshot"] ?? payload["plan"] ?? payload
        if case .array(let entries) = candidate["entries"], entries.isEmpty {
            let md = candidate["markdown"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if md.isEmpty {
                return true
            }
        }
        return false
    }

    private static func extractPlanSnapshot(from event: SessionEvent) -> SessionPlanSnapshot? {
        let candidate: JSONValue
        if let snap = event.payload["snapshot"], snap != .null {
            candidate = snap
        } else {
            candidate = event.payload["plan"] ?? event.payload
        }
        guard let encoded = try? JSONEncoder().encode(candidate) else { return nil }
        if let full = try? JSONDecoder().decode(SessionPlanSnapshot.self, from: encoded) {
            return full
        }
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
        guard epoch == wsEpoch, !isStopped else { return }
        wsHandle = nil
        teardownWsPipeline()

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
                await handlePotentialRevocation(err)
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
        deltaFlushTask?.cancel()
        deltaFlushTask = nil
        bufferedDeltasBySession.removeAll()
        bufferedDeltaOrder.removeAll()
        teardownWsPipeline()
        if let ws = wsHandle {
            wsHandle = nil
            await ws.close()
        }
        await router.setOnTransportChanged(nil)
        await router.setOnRevoked(nil)
        await router.stop()
        try? await cacheStore.selfDestruct(hubId: hub.id)
        try? await offlineOutbox?.wipe(hubId: hub.id)
        let del = delegate
        let hubId = hub.id
        await MainActor.run {
            del?.syncEngineDidSelfDestruct(hubId: hubId, reason: reason)
        }
    }

    private func upsertSessionInSnapshot(_ session: SessionSummary) {
        guard !session.isSidechatSession else { return }
        var map = Dictionary(
            snapshot.sessions
                .filter { !$0.isSidechatSession }
                .map { ($0.id, $0) },
            uniquingKeysWith: { _, newer in newer }
        )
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

    internal func removeCachedSessionEvents(sessionId: String) async {
        try? await cacheStore.removeSessionEvents(sessionId: sessionId, hubId: hub.id, policy: hub.storagePolicy)
    }

    private func urlEscape(_ value: String) -> String {
        Self.escapePathSegment(value)
    }
}
