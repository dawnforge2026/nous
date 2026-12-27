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

/// Coordinates 0ms encrypted cache hydration, monotonic `/api/v1/sync/delta`,
/// `/api/v1/bootstrap?view=mobile` reset fallback, `/api/v1/sessions/:id/events?afterSeq=M`,
/// selective `/ws/ui` `active_only` subscriptions, idempotent writes, and `401`/`4001` self-destruct.
public actor SyncEngine {
    public let hub: HubProfile
    private let router: SmartRouter
    private let cacheStore: EncryptedCacheStore
    private let biometricGuard: BiometricGuard
    private weak var delegate: (any SyncEngineDelegate)?

    private var snapshot: CachedHubSnapshot = CachedHubSnapshot()
    private var activeSessionId: String?
    private var wsHandle: UiEventStreamHandle?
    private var revokedTriggered = false

    public init(
        hub: HubProfile,
        router: SmartRouter,
        cacheStore: EncryptedCacheStore,
        biometricGuard: BiometricGuard = BiometricGuard(),
        delegate: (any SyncEngineDelegate)? = nil
    ) {
        self.hub = hub
        self.router = router
        self.cacheStore = cacheStore
        self.biometricGuard = biometricGuard
        self.delegate = delegate
    }

    public func setDelegate(_ delegate: (any SyncEngineDelegate)?) {
        self.delegate = delegate
    }

    public func currentSnapshot() -> CachedHubSnapshot {
        snapshot
    }

    /// 0ms cache hydrate -> delta sync (or bootstrap fallback) -> open selective `/ws/ui`.
    public func start() async throws {
        // 1. 0ms instant hydration from per-Hub encrypted cache (or memory)
        if let cached = try? await cacheStore.loadSnapshot(
            hubId: hub.id,
            policy: hub.storagePolicy,
            ttlDays: hub.cacheTtlDays
        ) {
            self.snapshot = cached
            await notifySnapshot()
        }

        // 2. Resolve best transport via Happy Eyeballs & Layer 5 guard
        let transport = try await router.resolveTransport()
        let connStatus = await router.status
        await notifyConnection(connStatus)

        // 3. Synchronize state
        try await syncDeltaOrBootstrap(via: transport)

        // 4. Open `/ws/ui` with `active_only` ephemeral filtering
        try await openRealtimeStream(via: transport)
    }

    public func stop() async {
        if let ws = wsHandle {
            wsHandle = nil
            await ws.close()
        }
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

    public func fetchSessionEvents(
        sessionId: String,
        afterSeq: Int? = nil,
        tail: Int = 100
    ) async throws -> SessionEventsResponse {
        let transport = try await resolveWithRevocationGuard()
        var path = "/api/v1/sessions/\(urlEscape(sessionId))/events"
        if let afterSeq, afterSeq > 0 {
            path += "?afterSeq=\(afterSeq)"
        } else {
            path += "?tail=\(tail)"
        }
        do {
            let res = try await transport.getJSON(path: path, as: SessionEventsResponse.self)
            // Merge into cache (bounded to 3 recent sessions x 100 events)
            let existing = (try? await cacheStore.loadSessionEvents(
                sessionId: sessionId,
                hubId: hub.id,
                policy: hub.storagePolicy,
                ttlDays: hub.cacheTtlDays
            )) ?? []
            var bySeq: [Int: SessionEvent] = [:]
            for e in existing { bySeq[e.seq] = e }
            for e in res.events { bySeq[e.seq] = e }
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
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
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

    public func createSession(botId: String, title: String? = nil) async throws -> SessionSummary {
        struct Body: Encodable {
            let botId: String
            let title: String?
            let source: String
        }
        let transport = try await resolveWithRevocationGuard()
        do {
            let res = try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions",
                body: Body(botId: botId, title: title, source: "ios"),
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

    private func resolveWithRevocationGuard() async throws -> any HubTransport {
        do {
            return try await router.resolveTransport()
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    private func syncDeltaOrBootstrap(via transport: any HubTransport) async throws {
        do {
            if snapshot.latestSyncSeq > 0 {
                let delta = try await transport.getJSON(
                    path: "/api/v1/sync/delta?afterSyncSeq=\(snapshot.latestSyncSeq)&view=mobile&limit=200",
                    as: SyncDeltaResponse.self
                )
                if !delta.reset {
                    applyDelta(delta)
                    await persistAndNotifySnapshot()
                    return
                }
            }

            let boot = try await transport.getJSON(
                path: "/api/v1/bootstrap?view=mobile",
                as: MobileBootstrapResponse.self
            )
            snapshot = CachedHubSnapshot(
                latestSyncSeq: boot.latestSyncSeq,
                bots: boot.bots,
                nodes: boot.nodes,
                projects: boot.projects,
                sessions: boot.sessions,
                inbox: boot.inbox
            )
            await persistAndNotifySnapshot()
        } catch let err as HubTransportError where err.triggersSelfDestruct {
            await triggerSelfDestruct(reason: err.localizedDescription)
            throw err
        }
    }

    private func applyDelta(_ delta: SyncDeltaResponse) {
        snapshot.latestSyncSeq = max(snapshot.latestSyncSeq, delta.latestSyncSeq)

        if let upserts = delta.upserts {
            var botsById = Dictionary(uniqueKeysWithValues: snapshot.bots.map { ($0.id, $0) })
            for b in upserts.bots { botsById[b.id] = b }
            snapshot.bots = botsById.values.sorted(by: { $0.name < $1.name })

            var nodesById = Dictionary(uniqueKeysWithValues: snapshot.nodes.map { ($0.id, $0) })
            for n in upserts.nodes { nodesById[n.id] = n }
            snapshot.nodes = nodesById.values.sorted(by: { $0.name < $1.name })

            var sessionsById = Dictionary(uniqueKeysWithValues: snapshot.sessions.map { ($0.id, $0) })
            for s in upserts.sessions { sessionsById[s.id] = s }
            snapshot.sessions = sessionsById.values.sorted(by: { $0.updatedAt > $1.updatedAt })
        }

        if let deletes = delta.deletes {
            for item in deletes {
                switch item.entityType {
                case "bot": snapshot.bots.removeAll(where: { $0.id == item.entityId })
                case "node": snapshot.nodes.removeAll(where: { $0.id == item.entityId })
                case "session": snapshot.sessions.removeAll(where: { $0.id == item.entityId })
                default: break
                }
            }
        }

        if let inbox = delta.inbox {
            snapshot.inbox = inbox
        }
    }

    private func openRealtimeStream(via transport: any HubTransport) async throws {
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
                Task { await self?.handleWsClose(code: code, reason: reason) }
            }
        )
        wsHandle = handle
    }

    private func handleWsFrame(_ frame: UiWsFrame) async {
        if frame.isPong || frame.isSystemSubscribed {
            return
        }
        if frame.isSystemHello {
            if let remoteSeq = frame.event?["latestSyncSeq"]?.intValue, remoteSeq > snapshot.latestSyncSeq {
                try? await refreshDelta()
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
                let del = delegate
                await MainActor.run { del?.syncEngineDidReceiveDurableEvent(sessionEvt) }

                // Automatic rollover chain following
                if kind == "session_rolled_over",
                   let nextSid = sessionEvt.payload["newSessionId"]?.stringValue ?? sessionEvt.payload["rolledOverTo"]?.stringValue,
                   !nextSid.isEmpty,
                   activeSessionId == sid {
                    activeSessionId = nextSid
                    await wsHandle?.updateSubscription(activeSessionId: nextSid, ephemeralMode: .activeOnly)
                    await notifyRollover(from: sid, to: nextSid)
                }
            }
            if let seq = frame.syncSeq, seq > snapshot.latestSyncSeq {
                try? await refreshDelta()
            }
        }
    }

    private func handleWsClose(code: Int, reason: String) async {
        if code == 4001 || reason == "DEVICE_REVOKED" || reason == "PEER_REVOKED" {
            await triggerSelfDestruct(reason: reason.isEmpty ? "DEVICE_REVOKED" : reason)
            return
        }
        await notifyConnection(ConnectionStatus(badge: .offline))
    }

    public func triggerSelfDestruct(reason: String) async {
        guard !revokedTriggered else { return }
        revokedTriggered = true
        if let ws = wsHandle {
            wsHandle = nil
            await ws.close()
        }
        await router.stop()
        try? await cacheStore.selfDestruct(hubId: hub.id)
        let del = delegate
        let hubId = hub.id
        await MainActor.run {
            del?.syncEngineDidSelfDestruct(hubId: hubId, reason: reason)
        }
    }

    private func upsertSessionInSnapshot(_ session: SessionSummary) {
        var map = Dictionary(uniqueKeysWithValues: snapshot.sessions.map { ($0.id, $0) })
        map[session.id] = session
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
