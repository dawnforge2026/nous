import Foundation

// MARK: - SyncEngine Session Follow-Up Prompt Queue REST Client

public extension SyncEngine {
    func fetchSessionQueue(sessionId: String) async throws -> SessionQueueState? {
        let escapedId = Self.escapePathSegment(sessionId)
        return try await withTransportRetry { transport in
            let res = try await transport.request(
                method: "GET",
                path: "/api/v1/sessions/\(escapedId)/queue",
                headers: [:],
                body: nil,
                timeoutSeconds: 15
            )
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            if res.status == 404 {
                return nil
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return try res.decode(SessionQueueResponse.self).queue
        }
    }

    func enqueueSessionTurn(
        sessionId: String,
        userPrompt: String,
        artifacts: [ArtifactRef] = [],
        cwd: String? = nil,
        dispatchIfIdle: Bool = true
    ) async throws -> EnqueueSessionTurnResponse {
        struct Body: Encodable {
            let userPrompt: String
            let artifacts: [ArtifactRef]?
            let cwd: String?
            let dispatchIfIdle: Bool
        }
        let escapedId = Self.escapePathSegment(sessionId)
        return try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(escapedId)/queue",
                body: Body(
                    userPrompt: userPrompt,
                    artifacts: artifacts.isEmpty ? nil : artifacts,
                    cwd: cwd,
                    dispatchIfIdle: dispatchIfIdle
                ),
                idempotencyKey: UUID().uuidString,
                as: EnqueueSessionTurnResponse.self,
                timeoutSeconds: 15
            )
        }
    }

    func deleteQueuedTurn(
        sessionId: String,
        itemId: String
    ) async throws -> RemoveQueuedTurnResponse {
        let escapedSid = Self.escapePathSegment(sessionId)
        let escapedItem = Self.escapePathSegment(itemId)
        return try await executeWithRevocationGuard { transport in
            let res = try await transport.request(
                method: "DELETE",
                path: "/api/v1/sessions/\(escapedSid)/queue/\(escapedItem)",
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
            return try res.decode(RemoveQueuedTurnResponse.self)
        }
    }

    func clearSessionQueue(sessionId: String) async throws -> ClearSessionQueueResponse {
        let escapedSid = Self.escapePathSegment(sessionId)
        return try await executeWithRevocationGuard { transport in
            let res = try await transport.request(
                method: "DELETE",
                path: "/api/v1/sessions/\(escapedSid)/queue",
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
            return try res.decode(ClearSessionQueueResponse.self)
        }
    }

    func promoteQueuedTurnToSteer(
        sessionId: String,
        itemId: String
    ) async throws -> PromoteQueuedTurnToSteerResponse {
        let escapedSid = Self.escapePathSegment(sessionId)
        let escapedItem = Self.escapePathSegment(itemId)
        return try await executeWithRevocationGuard { transport in
            let res = try await transport.request(
                method: "POST",
                path: "/api/v1/sessions/\(escapedSid)/queue/\(escapedItem)/promote-steer",
                headers: ["content-type": "application/json"],
                body: Data("{}".utf8),
                timeoutSeconds: 15
            )
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return try res.decode(PromoteQueuedTurnToSteerResponse.self)
        }
    }

    func resumeSessionQueue(
        sessionId: String,
        cwd: String? = nil
    ) async throws -> ResumeSessionQueueResponse {
        struct Body: Encodable {
            let cwd: String?
        }
        let escapedSid = Self.escapePathSegment(sessionId)
        return try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(escapedSid)/queue/resume",
                body: Body(cwd: cwd),
                idempotencyKey: UUID().uuidString,
                as: ResumeSessionQueueResponse.self,
                timeoutSeconds: 15
            )
        }
    }
}

// MARK: - MultiHubStore Follow-Up Queue & Batch Soft L2 Approval Extensions

@MainActor
public extension MultiHubStore {
    func sessionQueue(for sessionId: String) -> SessionQueueState {
        sessionQueuesBySessionId[sessionId] ?? .empty(sessionId: sessionId)
    }

    @discardableResult
    func fetchSessionQueue(sessionId: String) async -> SessionQueueState? {
        #if DEBUG
        if isShowcaseMode {
            return sessionQueue(for: sessionId)
        }
        #endif
        guard let engine = activeEngine else { return nil }
        do {
            let queue = try await engine.fetchSessionQueue(sessionId: sessionId)
            if let queue {
                sessionQueuesBySessionId[sessionId] = queue
            }
            return queue
        } catch {
            return sessionQueuesBySessionId[sessionId]
        }
    }

    @discardableResult
    func enqueueSessionTurn(
        sessionId: String,
        userPrompt: String,
        artifacts: [ArtifactRef] = [],
        cwd: String? = nil,
        dispatchIfIdle: Bool = true
    ) async -> Bool {
        let trimmed = userPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            var current = sessionQueue(for: sessionId)
            let newItem = QueuedTurnItem(
                id: "qitem_\(UUID().uuidString.prefix(8))",
                sessionId: sessionId,
                position: current.items.count,
                userPrompt: trimmed,
                artifacts: artifacts,
                cwd: cwd,
                status: .queued,
                createdAt: nowMs,
                updatedAt: nowMs
            )
            current = SessionQueueState(
                sessionId: sessionId,
                paused: current.paused,
                pauseReason: current.pauseReason,
                items: current.items + [newItem]
            )
            sessionQueuesBySessionId[sessionId] = current
            return true
        }
        #endif

        guard let engine = activeEngine else { return false }
        do {
            let res = try await engine.enqueueSessionTurn(
                sessionId: sessionId,
                userPrompt: trimmed,
                artifacts: artifacts,
                cwd: cwd,
                dispatchIfIdle: dispatchIfIdle
            )
            sessionQueuesBySessionId[sessionId] = res.queue
            lastErrorMessage = nil
            return true
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    func deleteQueuedTurn(sessionId: String, itemId: String) async -> Bool {
        #if DEBUG
        if isShowcaseMode {
            let current = sessionQueue(for: sessionId)
            let remaining = current.items
                .filter { $0.id != itemId }
                .enumerated()
                .map { idx, item in
                    QueuedTurnItem(
                        id: item.id,
                        sessionId: item.sessionId,
                        position: idx,
                        userPrompt: item.userPrompt,
                        artifacts: item.artifacts,
                        cwd: item.cwd,
                        status: item.status,
                        createdAt: item.createdAt,
                        updatedAt: item.updatedAt
                    )
                }
            sessionQueuesBySessionId[sessionId] = SessionQueueState(
                sessionId: sessionId,
                paused: current.paused,
                pauseReason: current.pauseReason,
                items: remaining
            )
            return true
        }
        #endif

        guard let engine = activeEngine else { return false }
        do {
            let res = try await engine.deleteQueuedTurn(sessionId: sessionId, itemId: itemId)
            sessionQueuesBySessionId[sessionId] = res.queue
            lastErrorMessage = nil
            return true
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    func clearSessionQueue(sessionId: String) async -> Bool {
        #if DEBUG
        if isShowcaseMode {
            sessionQueuesBySessionId[sessionId] = .empty(sessionId: sessionId)
            return true
        }
        #endif
        guard let engine = activeEngine else { return false }
        do {
            let res = try await engine.clearSessionQueue(sessionId: sessionId)
            sessionQueuesBySessionId[sessionId] = res.queue
            lastErrorMessage = nil
            return true
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    func promoteQueuedTurnToSteer(sessionId: String, itemId: String) async -> Bool {
        #if DEBUG
        if isShowcaseMode {
            let current = sessionQueue(for: sessionId)
            guard let target = current.items.first(where: { $0.id == itemId }) else {
                return false
            }
            let remaining = current.items
                .filter { $0.id != itemId }
                .enumerated()
                .map { idx, item in
                    QueuedTurnItem(
                        id: item.id,
                        sessionId: item.sessionId,
                        position: idx,
                        userPrompt: item.userPrompt,
                        artifacts: item.artifacts,
                        cwd: item.cwd,
                        status: item.status,
                        createdAt: item.createdAt,
                        updatedAt: item.updatedAt
                    )
                }
            sessionQueuesBySessionId[sessionId] = SessionQueueState(
                sessionId: sessionId,
                paused: current.paused,
                pauseReason: current.pauseReason,
                items: remaining
            )
            _ = await sendTurnOrSteer(sessionId: sessionId, text: target.userPrompt, artifacts: target.artifacts)
            return true
        }
        #endif

        guard let engine = activeEngine else { return false }
        do {
            let res = try await engine.promoteQueuedTurnToSteer(sessionId: sessionId, itemId: itemId)
            sessionQueuesBySessionId[sessionId] = res.queue
            if res.delivered {
                try? await engine.refreshDelta()
                lastErrorMessage = nil
            }
            return res.delivered
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    func resumeSessionQueue(sessionId: String, cwd: String? = nil) async -> Bool {
        #if DEBUG
        if isShowcaseMode {
            let current = sessionQueue(for: sessionId)
            sessionQueuesBySessionId[sessionId] = SessionQueueState(
                sessionId: sessionId,
                paused: false,
                pauseReason: nil,
                items: current.items
            )
            return true
        }
        #endif

        guard let engine = activeEngine else { return false }
        do {
            let res = try await engine.resumeSessionQueue(sessionId: sessionId, cwd: cwd)
            sessionQueuesBySessionId[sessionId] = res.queue
            lastErrorMessage = nil
            return res.ok
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }

    /// Batch-approves ONLY eligible routine Soft L2 approvals (`allowOnce`).
    /// Hard L2 approvals are defensively filtered out and NEVER approved in batch.
    @discardableResult
    func batchApproveRoutineApprovals(_ approvals: [ApprovalRequest]) async -> Int {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let eligible = ApprovalBatchTriageHelper.eligibleRoutineApprovals(from: approvals, nowMs: nowMs)
        var approvedCount = 0
        for approval in eligible {
            await resolveApproval(approval, decision: .allowOnce)
            if lastErrorMessage == nil {
                approvedCount += 1
            }
        }
        return approvedCount
    }
}
