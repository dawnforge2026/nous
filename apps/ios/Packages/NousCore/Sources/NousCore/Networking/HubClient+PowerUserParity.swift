import Foundation

private struct CliUpdateHttpErrorBody: Decodable {
    let error: String?
    let message: String?
}

// MARK: - HubTransport CLI Update & Device Scopes REST Extensions

public extension HubTransport {
    /// `GET /api/v1/devices/me`
    func fetchDeviceMe() async throws -> DeviceMeResponse? {
        let res = try await request(
            method: "GET",
            path: "/api/v1/devices/me",
            headers: [:],
            body: nil,
            timeoutSeconds: 15
        )
        if res.status == 401 {
            throw HubTransportError.unauthorized
        }
        if res.status == 400 || res.status == 404 {
            return nil
        }
        guard (200..<300).contains(res.status) else {
            throw HubTransportError.httpError(status: res.status, body: res.text)
        }
        return try res.decode(DeviceMeResponse.self)
    }

    /// `POST /api/v1/nodes/:nodeId/cli-versions/update`
    /// Returns `CliUpdateResult` on both HTTP 200 (`ok == true`) and HTTP 422 (`ok == false`).
    /// Maps HTTP 403 (`FORBIDDEN_SCOPE`), 409 (`PROVIDER_BUSY` / `CLI_UPDATE_IN_PROGRESS`), and 503 (`NODE_OFFLINE`)
    /// into typed `CliUpdateError` cases.
    func updateNodeCli(
        nodeId: String,
        cli: String,
        forceIfBusy: Bool = false
    ) async throws -> CliUpdateResult {
        let escapedNode = SyncEngine.escapePathSegment(nodeId)
        let encoded = try JSONEncoder().encode(CliUpdateRequest(cli: cli, forceIfBusy: forceIfBusy))
        let res = try await request(
            method: "POST",
            path: "/api/v1/nodes/\(escapedNode)/cli-versions/update",
            headers: [
                "content-type": "application/json",
                "idempotency-key": UUID().uuidString,
            ],
            body: encoded,
            timeoutSeconds: 200
        )
        if res.status == 401 {
            throw HubTransportError.unauthorized
        }
        if (200..<300).contains(res.status) {
            return try res.decode(CliUpdateResult.self)
        }
        if res.status == 422 {
            if let decoded = try? res.decode(CliUpdateResult.self) {
                return decoded
            }
            let errBody = try? res.decode(CliUpdateHttpErrorBody.self)
            throw CliUpdateError.failed(errBody?.message ?? errBody?.error ?? "CLI update failed (HTTP 422)")
        }
        let errBody = try? res.decode(CliUpdateHttpErrorBody.self)
        let errorCode = errBody?.error?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let errorMsg = errBody?.message?.trimmingCharacters(in: .whitespacesAndNewlines)

        switch res.status {
        case 403:
            throw CliUpdateError.forbiddenScope(
                errorMsg?.isEmpty == false
                    ? errorMsg!
                    : "Admin scope is required for CLI updates"
            )
        case 409:
            if errorCode == "CLI_UPDATE_IN_PROGRESS" {
                throw CliUpdateError.inProgress(
                    errorMsg?.isEmpty == false
                        ? errorMsg!
                        : "CLI update for \"\(cli)\" is already in progress"
                )
            }
            throw CliUpdateError.providerBusy(
                errorMsg?.isEmpty == false
                    ? errorMsg!
                    : "An active session is using \"\(cli)\" on this node"
            )
        case 503:
            throw CliUpdateError.nodeOffline(
                errorMsg?.isEmpty == false
                    ? errorMsg!
                    : "Node \"\(nodeId)\" is offline"
            )
        default:
            let fallback = errorMsg?.isEmpty == false
                ? errorMsg!
                : (errorCode?.isEmpty == false ? errorCode! : "HTTP \(res.status): \(res.text.prefix(200))")
            throw CliUpdateError.failed(fallback)
        }
    }

    /// Sequentially updates one or more CLI IDs on a node via `POST /api/v1/nodes/:nodeId/cli-versions/update`.
    /// Stops early on `403 FORBIDDEN_SCOPE` or `503 NODE_OFFLINE`, and continues remaining CLIs on per-CLI
    /// `409 PROVIDER_BUSY`, `409 CLI_UPDATE_IN_PROGRESS`, or `422` failures so batch updates report per-CLI outcomes cleanly.
    func updateNodeCliVersions(
        nodeId: String,
        providers: [String],
        forceIfBusy: Bool = false
    ) async throws -> CliUpdateResponse {
        var uniqueProviders: [String] = []
        var seen: Set<String> = []
        for raw in providers {
            let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleaned.isEmpty, seen.insert(cleaned).inserted else { continue }
            uniqueProviders.append(cleaned)
        }

        var items: [CliUpdateItemStatus] = []
        items.reserveCapacity(uniqueProviders.count)

        for cli in uniqueProviders {
            do {
                let result = try await updateNodeCli(nodeId: nodeId, cli: cli, forceIfBusy: forceIfBusy)
                if result.ok {
                    items.append(.updated(result))
                } else {
                    let stderrTrimmed = result.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                    let msg = (result.error?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
                        ?? (stderrTrimmed.isEmpty ? nil : stderrTrimmed)
                        ?? "Failed to update \(cli)"
                    items.append(.failed(cli: cli, message: msg, result: result))
                }
            } catch let err as HubTransportError where err.triggersSelfDestruct {
                throw err
            } catch let err as CliUpdateError {
                switch err {
                case .forbiddenScope(let msg):
                    items.append(.forbiddenScope(cli: cli, message: msg))
                    return CliUpdateResponse(nodeId: nodeId, items: items)
                case .nodeOffline(let msg):
                    items.append(.nodeOffline(cli: cli, message: msg))
                    return CliUpdateResponse(nodeId: nodeId, items: items)
                case .providerBusy(let msg):
                    items.append(.busy(cli: cli, message: msg))
                case .inProgress(let msg):
                    items.append(.inProgress(cli: cli, message: msg))
                case .biometricCancelled(let msg):
                    throw CliUpdateError.biometricCancelled(msg)
                case .failed(let msg):
                    items.append(.failed(cli: cli, message: msg, result: nil))
                }
            } catch {
                items.append(.failed(cli: cli, message: error.localizedDescription, result: nil))
            }
        }

        return CliUpdateResponse(nodeId: nodeId, items: items)
    }
}

// MARK: - SyncEngine Power-User Parity REST Extensions
//
// CRITICAL: Every request below strictly reuses `SyncEngine`'s shared `withTransportRetry`
// (for idempotent reads) or `executeWithRevocationGuard` (for mutations) — NEVER creates
// a throwaway `SmartRouter`. HTTP 404 responses on older Hubs degrade gracefully to `nil`
// or empty collections without alarming error toasts.

public extension SyncEngine {
    // MARK: 1. Session Diff & Checkpoints

    func fetchSessionDiff(
        sessionId: String,
        mode: SessionDiffMode = .workingTree,
        worktreePath: String? = nil,
        baseRef: String? = nil
    ) async throws -> SessionDiffResponse? {
        let escapedId = Self.escapePathSegment(sessionId)
        var queryItems = [
            URLQueryItem(name: "mode", value: mode == .unknown ? SessionDiffMode.workingTree.rawValue : mode.rawValue),
        ]
        if let wt = worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines), !wt.isEmpty {
            queryItems.append(URLQueryItem(name: "worktreePath", value: wt))
        }
        if let base = baseRef?.trimmingCharacters(in: .whitespacesAndNewlines), !base.isEmpty {
            queryItems.append(URLQueryItem(name: "base", value: base))
        }
        let path = Self.buildPath("/api/v1/sessions/\(escapedId)/diff", queryItems: queryItems)
        return try await withTransportRetry { transport in
            let res = try await transport.request(method: "GET", path: path, headers: [:], body: nil, timeoutSeconds: 20)
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            if res.status == 404 {
                return nil
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return try res.decode(SessionDiffResponse.self)
        }
    }

    func fetchSessionCheckpoints(
        sessionId: String,
        worktreePath: String? = nil
    ) async throws -> [SessionCheckpointRecord] {
        let escapedId = Self.escapePathSegment(sessionId)
        var queryItems: [URLQueryItem] = []
        if let wt = worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines), !wt.isEmpty {
            queryItems.append(URLQueryItem(name: "worktreePath", value: wt))
        }
        let path = Self.buildPath("/api/v1/sessions/\(escapedId)/checkpoints", queryItems: queryItems)
        return try await withTransportRetry { transport in
            let res = try await transport.request(method: "GET", path: path, headers: [:], body: nil, timeoutSeconds: 15)
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            if res.status == 404 {
                return []
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return try res.decode(SessionCheckpointsResponse.self).checkpoints
        }
    }

    func restoreSessionCheckpoint(
        sessionId: String,
        targetTurnIndex: Int,
        refName: String,
        worktreePath: String? = nil
    ) async throws -> SessionRollbackResult {
        struct Body: Encodable {
            let targetTurnIndex: Int
            let refName: String
            let worktreePath: String?
            let chatOnly: Bool
        }
        let escapedId = Self.escapePathSegment(sessionId)
        let result = try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(escapedId)/rollback",
                body: Body(
                    targetTurnIndex: targetTurnIndex,
                    refName: refName,
                    worktreePath: worktreePath,
                    chatOnly: false
                ),
                idempotencyKey: UUID().uuidString,
                as: SessionRollbackResult.self,
                timeoutSeconds: 20
            )
        }
        await removeCachedSessionEvents(sessionId: sessionId)
        return result
    }

    /// Commits changes in a Git worktree on the specified node (non-force, respects Git hooks).
    func commitWorktree(
        nodeId: String,
        worktreePath: String,
        message: String,
        stageAll: Bool = true
    ) async throws -> WorktreeCommitResult {
        let trimmedMsg = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedMsg.isEmpty else {
            throw WorktreeShipError.emptyCommitMessage
        }
        let escapedNode = Self.escapePathSegment(nodeId)
        return try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/nodes/\(escapedNode)/worktrees/commit",
                body: WorktreeCommitRequest(
                    worktreePath: worktreePath,
                    message: trimmedMsg,
                    stageAll: stageAll
                ),
                idempotencyKey: UUID().uuidString,
                as: WorktreeCommitResult.self,
                timeoutSeconds: 60
            )
        }
    }

    /// Pushes commits from a Git worktree to remote (strictly non-force).
    func pushWorktree(
        nodeId: String,
        worktreePath: String,
        remote: String = "origin",
        branch: String? = nil,
        setUpstream: Bool = true
    ) async throws -> WorktreePushResult {
        if let branch = branch?.trimmingCharacters(in: .whitespacesAndNewlines), branch.hasPrefix("+") {
            throw WorktreeShipError.forcePushForbidden
        }
        let escapedNode = Self.escapePathSegment(nodeId)
        let cleanBranch = branch?.trimmingCharacters(in: .whitespacesAndNewlines)
        return try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/nodes/\(escapedNode)/worktrees/push",
                body: WorktreePushRequest(
                    worktreePath: worktreePath,
                    remote: remote,
                    branch: (cleanBranch?.isEmpty == false ? cleanBranch : nil),
                    setUpstream: setUpstream
                ),
                idempotencyKey: UUID().uuidString,
                as: WorktreePushResult.self,
                timeoutSeconds: 60
            )
        }
    }

    // MARK: 2. Fleet Provider Quota, Cost Budgets & CLI Versions

    func fetchProviderQuota(
        nodeId: String? = nil,
        provider: String? = nil
    ) async throws -> ProviderQuotaResponse? {
        var queryItems: [URLQueryItem] = []
        if let nodeId, !nodeId.isEmpty {
            queryItems.append(URLQueryItem(name: "nodeId", value: nodeId))
        }
        if let provider, !provider.isEmpty {
            queryItems.append(URLQueryItem(name: "provider", value: provider))
        }
        let path = Self.buildPath("/api/v1/providers/quota", queryItems: queryItems)
        return try await withTransportRetry { transport in
            let res = try await transport.request(method: "GET", path: path, headers: [:], body: nil, timeoutSeconds: 15)
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            if res.status == 404 {
                return nil
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return try res.decode(ProviderQuotaResponse.self)
        }
    }

    func refreshProviderQuota(
        nodeId: String? = nil,
        provider: String? = nil,
        force: Bool = true
    ) async throws -> ProviderQuotaResponse? {
        struct Body: Encodable {
            let nodeId: String?
            let provider: String?
            let force: Bool
        }
        return try await executeWithRevocationGuard { transport in
            let encoded = try JSONEncoder().encode(Body(nodeId: nodeId, provider: provider, force: force))
            let res = try await transport.request(
                method: "POST",
                path: "/api/v1/providers/quota/refresh",
                headers: ["content-type": "application/json"],
                body: encoded,
                timeoutSeconds: 20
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
            return try res.decode(ProviderQuotaResponse.self)
        }
    }

    func fetchCostBudgetsStatus() async throws -> CostBudgetStatusResponse? {
        return try await withTransportRetry { transport in
            let res = try await transport.request(
                method: "GET",
                path: "/api/v1/budgets/status",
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
            return try res.decode(CostBudgetStatusResponse.self)
        }
    }

    func fetchFleetCliVersions(
        refresh: Bool = false,
        nodeId: String? = nil
    ) async throws -> FleetCliVersionsResponse? {
        var queryItems: [URLQueryItem] = []
        if refresh {
            queryItems.append(URLQueryItem(name: "refresh", value: "1"))
        }
        if let nodeId, !nodeId.isEmpty {
            queryItems.append(URLQueryItem(name: "nodeId", value: nodeId))
        }
        let path = Self.buildPath("/api/v1/fleet/cli-versions", queryItems: queryItems)
        return try await withTransportRetry { transport in
            let res = try await transport.request(method: "GET", path: path, headers: [:], body: nil, timeoutSeconds: 20)
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            if res.status == 404 {
                return nil
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return try res.decode(FleetCliVersionsResponse.self)
        }
    }

    func fetchDeviceMe() async throws -> DeviceMeResponse? {
        let me = try await withTransportRetry { transport in
            try await transport.fetchDeviceMe()
        }
        if let me {
            setActiveDeviceScopes(me.effectiveScopes)
        }
        return me
    }

    func refreshActiveDeviceScopes() async -> [String]? {
        _ = try? await fetchDeviceMe()
        return activeDeviceScopes
    }

    func updateNodeCli(
        nodeId: String,
        cli: String,
        forceIfBusy: Bool = false
    ) async throws -> CliUpdateResult {
        try await executeWithRevocationGuard { transport in
            try await transport.updateNodeCli(nodeId: nodeId, cli: cli, forceIfBusy: forceIfBusy)
        }
    }

    func updateNodeCliVersions(
        nodeId: String,
        providers: [String],
        forceIfBusy: Bool = false
    ) async throws -> CliUpdateResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.updateNodeCliVersions(
                nodeId: nodeId,
                providers: providers,
                forceIfBusy: forceIfBusy
            )
        }
    }

    // MARK: 3. Contextual Side Chats

    func fetchSidechats(parentSessionId: String) async throws -> [SidechatSummary] {
        let escapedId = Self.escapePathSegment(parentSessionId)
        let path = "/api/v1/sessions/\(escapedId)/sidechats"
        return try await withTransportRetry { transport in
            let res = try await transport.request(method: "GET", path: path, headers: [:], body: nil, timeoutSeconds: 15)
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            if res.status == 404 {
                return []
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return try res.decode(SidechatListResponse.self).sidechats
        }
    }

    func createSidechat(
        parentSessionId: String,
        input: SidechatCreateInput
    ) async throws -> SidechatDetailResponse {
        let escapedId = Self.escapePathSegment(parentSessionId)
        return try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(escapedId)/sidechats",
                body: input,
                idempotencyKey: UUID().uuidString,
                as: SidechatDetailResponse.self
            )
        }
    }

    func updateSidechat(
        sidechatId: String,
        input: SidechatUpdateInput
    ) async throws -> SidechatDetailResponse {
        let escapedId = Self.escapePathSegment(sidechatId)
        return try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "PATCH",
                path: "/api/v1/sessions/\(escapedId)/sidechat",
                body: input,
                as: SidechatDetailResponse.self
            )
        }
    }

    func fetchSidechatEvents(
        sidechatId: String,
        beforeSeq: Int? = nil,
        afterSeq: Int? = nil,
        tail: Int? = nil,
        turnsLimit: Int? = 10,
        maxEvents: Int? = 600
    ) async throws -> SessionEventsResponse {
        let escapedId = Self.escapePathSegment(sidechatId)
        var queryItems: [URLQueryItem] = []
        if let beforeSeq, beforeSeq > 0 {
            queryItems.append(URLQueryItem(name: "beforeSeq", value: "\(beforeSeq)"))
            if let turnsLimit, turnsLimit > 0 {
                queryItems.append(URLQueryItem(name: "turnsLimit", value: "\(turnsLimit)"))
            } else {
                queryItems.append(URLQueryItem(name: "limit", value: "\(max(20, tail ?? 250))"))
            }
            if let maxEvents, maxEvents > 0 {
                queryItems.append(URLQueryItem(name: "maxEvents", value: "\(maxEvents)"))
            }
        } else if let afterSeq, afterSeq > 0 {
            queryItems.append(URLQueryItem(name: "afterSeq", value: "\(afterSeq)"))
        } else {
            if let turnsLimit, turnsLimit > 0 {
                queryItems.append(URLQueryItem(name: "turnsLimit", value: "\(turnsLimit)"))
                if let maxEvents, maxEvents > 0 {
                    queryItems.append(URLQueryItem(name: "maxEvents", value: "\(maxEvents)"))
                }
            }
            if let tail, tail > 0 {
                queryItems.append(URLQueryItem(name: "tail", value: "\(max(20, tail))"))
            } else if turnsLimit == nil {
                queryItems.append(URLQueryItem(name: "tail", value: "250"))
            }
        }
        let path = Self.buildPath(
            "/api/v1/sessions/\(escapedId)/events",
            queryItems: queryItems
        )
        return try await withTransportRetry { transport in
            try await transport.getJSON(path: path, as: SessionEventsResponse.self)
        }
    }

    func sendSidechatTurn(
        sidechatId: String,
        prompt: String,
        artifacts: [ArtifactRef] = []
    ) async throws -> SubmitTurnResponse {
        struct Body: Encodable {
            let userPrompt: String
            let artifacts: [ArtifactRef]?
        }
        let escapedId = Self.escapePathSegment(sidechatId)
        return try await executeWithRevocationGuard { transport in
            try await transport.requestJSON(
                method: "POST",
                path: "/api/v1/sessions/\(escapedId)/turns",
                body: Body(
                    userPrompt: prompt,
                    artifacts: artifacts.isEmpty ? nil : artifacts
                ),
                idempotencyKey: UUID().uuidString,
                as: SubmitTurnResponse.self
            )
        }
    }

    // MARK: 4. Unified Global Search (with graceful 404 fallback to /api/v1/sessions/search)

    func searchGlobal(
        query: String,
        limit: Int = 30,
        types: [GlobalSearchHitKind]? = nil
    ) async throws -> [GlobalSearchHit] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }

        var queryItems = [
            URLQueryItem(name: "q", value: trimmed),
            URLQueryItem(name: "limit", value: "\(max(1, min(100, limit)))"),
        ]
        if let types, !types.isEmpty {
            let mapped = types.compactMap { kind -> String? in
                switch kind {
                case .session: return "sessions"
                case .message: return "messages"
                case .workstream: return "workstreams"
                case .doc: return "docs"
                case .unknown: return nil
                }
            }
            if !mapped.isEmpty {
                queryItems.append(URLQueryItem(name: "types", value: mapped.joined(separator: ",")))
            }
        }

        let path = Self.buildPath("/api/v1/search/global", queryItems: queryItems)
        let globalResult: [GlobalSearchHit]? = try await withTransportRetry { transport in
            let res = try await transport.request(method: "GET", path: path, headers: [:], body: nil, timeoutSeconds: 15)
            if res.status == 401 {
                throw HubTransportError.unauthorized
            }
            if res.status == 404 {
                return nil
            }
            guard (200..<300).contains(res.status) else {
                throw HubTransportError.httpError(status: res.status, body: res.text)
            }
            return try res.decode(GlobalSearchResponse.self).hits
        }

        if let hits = globalResult {
            return hits
        }

        // Older Hub fallback: /api/v1/sessions/search
        let legacyHits = try await searchSessions(query: trimmed, limit: limit)
        return legacyHits.enumerated().map { idx, hit in
            GlobalSearchHit.fromLegacySessionHit(hit, index: idx)
        }
    }
}

// MARK: - MultiHubStore Power-User Parity Convenience Wrappers

public extension MultiHubStore {
    // MARK: 1. Diff & Checkpoints

    func fetchSessionDiff(
        sessionId: String,
        mode: SessionDiffMode = .workingTree,
        worktreePath: String? = nil,
        baseRef: String? = nil
    ) async throws -> SessionDiffResponse? {
        #if DEBUG
        if isShowcaseMode {
            return Self.showcaseDiff(mode: mode, worktreePath: worktreePath)
        }
        #endif
        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }
        return try await engine.fetchSessionDiff(
            sessionId: sessionId,
            mode: mode,
            worktreePath: worktreePath,
            baseRef: baseRef
        )
    }

    func fetchSessionCheckpoints(
        sessionId: String,
        worktreePath: String? = nil
    ) async throws -> [SessionCheckpointRecord] {
        #if DEBUG
        if isShowcaseMode {
            return Self.showcaseCheckpoints(sessionId: sessionId)
        }
        #endif
        guard let engine = sharedEngine else {
            return []
        }
        return try await engine.fetchSessionCheckpoints(
            sessionId: sessionId,
            worktreePath: worktreePath
        )
    }

    func restoreSessionCheckpoint(
        sessionId: String,
        checkpoint: SessionCheckpointRecord,
        worktreePath: String? = nil
    ) async -> Bool {
        if requireFaceIdForHardL2 {
            let auth = await sharedBiometricGuard.authorizeHardL2Approval(
                reason: "Authorize restoring workspace checkpoint for Turn \(checkpoint.turnIndex)"
            )
            guard auth.isAuthorized else {
                return false
            }
        }
        #if DEBUG
        if isShowcaseMode {
            return true
        }
        #endif
        guard let engine = sharedEngine else { return false }
        do {
            _ = try await engine.restoreSessionCheckpoint(
                sessionId: sessionId,
                targetTurnIndex: checkpoint.turnIndex,
                refName: checkpoint.refName,
                worktreePath: worktreePath
            )
            await openSession(sessionId, forceFullReload: true)
            return true
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return false
        }
    }

    /// Face-ID-gated (when biometric guard enabled) 1-tap Commit & Non-Force Push from mobile Diff view.
    func commitAndPushWorktree(
        nodeId: String,
        worktreePath: String,
        message: String,
        branch: String? = nil,
        remote: String = "origin"
    ) async throws -> WorktreeCommitAndPushResult {
        let trimmedPath = worktreePath.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedNode = nodeId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedNode.isEmpty, !trimmedPath.isEmpty else {
            throw WorktreeShipError.missingNodeOrWorktree
        }
        let trimmedMsg = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedMsg.isEmpty else {
            throw WorktreeShipError.emptyCommitMessage
        }
        if let b = branch?.trimmingCharacters(in: .whitespacesAndNewlines), b.hasPrefix("+") {
            throw WorktreeShipError.forcePushForbidden
        }

        if requireFaceIdForHardL2 {
            let auth = await sharedBiometricGuard.authorizeHardL2Approval(
                reason: "Authorize committing and pushing changes on \(branch ?? "current branch")"
            )
            switch auth {
            case .authenticated, .unavailableFallbackAllowed:
                break
            case .cancelled:
                throw WorktreeShipError.biometricCancelled("Biometric authentication cancelled.")
            case .failed(let detail):
                throw WorktreeShipError.biometricCancelled(detail)
            }
        }

        #if DEBUG
        if isShowcaseMode {
            let targetBranch = (branch?.isEmpty == false ? branch! : "feat/ios-wave3b2-overhaul")
            return WorktreeCommitAndPushResult(
                commit: WorktreeCommitResult(
                    commitSha: "a1b2c3d4e5f678901234567890abcdef12345678",
                    shortSha: "a1b2c3d",
                    branch: targetBranch,
                    summary: "[\(targetBranch) a1b2c3d] \(trimmedMsg)"
                ),
                push: WorktreePushResult(
                    remote: remote,
                    branch: targetBranch,
                    summary: "Pushed \(targetBranch) to \(remote)"
                )
            )
        }
        #endif

        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }
        let commitRes = try await engine.commitWorktree(
            nodeId: trimmedNode,
            worktreePath: trimmedPath,
            message: trimmedMsg,
            stageAll: true
        )
        let pushBranch = (branch?.isEmpty == false ? branch : (commitRes.branch.isEmpty ? nil : commitRes.branch))
        let pushRes = try await engine.pushWorktree(
            nodeId: trimmedNode,
            worktreePath: trimmedPath,
            remote: remote,
            branch: pushBranch,
            setUpstream: true
        )
        return WorktreeCommitAndPushResult(commit: commitRes, push: pushRes)
    }

    // MARK: 2. Fleet Provider Quota, Cost Budgets & CLI Versions

    func fetchFleetQuotaGlance(refreshCli: Bool = false) async -> FleetQuotaGlanceSnapshot {
        #if DEBUG
        if isShowcaseMode {
            return Self.showcaseFleetQuotaGlance()
        }
        #endif
        guard let engine = sharedEngine else {
            return FleetQuotaGlanceSnapshot()
        }
        async let quotaTask: ProviderQuotaResponse? = try? await engine.fetchProviderQuota()
        async let budgetsTask: CostBudgetStatusResponse? = try? await engine.fetchCostBudgetsStatus()
        async let cliTask: FleetCliVersionsResponse? = try? await engine.fetchFleetCliVersions(refresh: refreshCli)
        return await FleetQuotaGlanceSnapshot(
            quota: quotaTask,
            budgets: budgetsTask,
            cliVersions: cliTask
        )
    }

    func refreshFleetProviderQuota() async -> ProviderQuotaResponse? {
        #if DEBUG
        if isShowcaseMode {
            return Self.showcaseFleetQuotaGlance().quota
        }
        #endif
        guard let engine = sharedEngine else { return nil }
        return try? await engine.refreshProviderQuota(force: true)
    }

    @discardableResult
    func refreshActiveDeviceScopes() async -> [String]? {
        #if DEBUG
        if isShowcaseMode {
            if activeDeviceScopes == nil {
                activeDeviceScopes = ["full", "admin"]
            }
            return activeDeviceScopes
        }
        #endif
        if let engine = sharedEngine, let me = try? await engine.fetchDeviceMe() {
            let scopes = me.effectiveScopes
            self.activeDeviceScopes = scopes
            return scopes
        }
        if activeDeviceScopes == nil,
           let deviceId = activeHub?.deviceId,
           let cached = pairedDevices.first(where: { $0.deviceId == deviceId }) {
            self.activeDeviceScopes = cached.scopes
        }
        return activeDeviceScopes
    }

    /// Biometric-gated (when Face ID guard is enabled) remote CLI update for one or more CLIs on a single node.
    func updateNodeCliVersions(
        nodeId: String,
        providers: [String],
        forceIfBusy: Bool = false
    ) async throws -> CliUpdateResponse {
        let trimmedNode = nodeId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedNode.isEmpty else {
            throw CliUpdateError.failed("Missing target node ID")
        }
        let cleanedProviders = providers
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !cleanedProviders.isEmpty else {
            return CliUpdateResponse(nodeId: trimmedNode, items: [])
        }

        if requireFaceIdForHardL2 {
            let label = cleanedProviders.count == 1
                ? cleanedProviders[0]
                : "\(cleanedProviders.count) CLI tools"
            let auth = await sharedBiometricGuard.authorizeHubMaintenance(
                reason: "Authenticate to update \(label) on \(trimmedNode)"
            )
            switch auth {
            case .authenticated, .unavailableFallbackAllowed:
                break
            case .cancelled:
                throw CliUpdateError.biometricCancelled("Biometric authentication cancelled.")
            case .failed(let detail):
                throw CliUpdateError.biometricCancelled(detail)
            }
        }

        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let items: [CliUpdateItemStatus] = cleanedProviders.map { cli in
                .updated(CliUpdateResult(
                    ok: true,
                    nodeId: trimmedNode,
                    cli: cli,
                    previousVersion: "0.42.0",
                    newVersion: "0.44.1",
                    verified: true,
                    command: "npm install -g @openai/\(cli)@latest",
                    stdout: "Updated \(cli)",
                    stderr: "",
                    exitCode: 0,
                    error: nil,
                    updatedAt: nowMs
                ))
            }
            return CliUpdateResponse(nodeId: trimmedNode, items: items)
        }
        #endif

        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }
        let response = try await engine.updateNodeCliVersions(
            nodeId: trimmedNode,
            providers: cleanedProviders,
            forceIfBusy: forceIfBusy
        )
        if response.hasForbiddenScope {
            _ = await refreshActiveDeviceScopes()
        }
        return response
    }

    /// Single biometric prompt for batch updating CLIs across one or more Fleet nodes.
    func updateFleetCliVersions(
        targets: [(nodeId: String, providers: [String])],
        forceIfBusy: Bool = false
    ) async throws -> [CliUpdateResponse] {
        let normalizedTargets: [(nodeId: String, providers: [String])] = targets.compactMap { target in
            let nodeId = target.nodeId.trimmingCharacters(in: .whitespacesAndNewlines)
            let providers = target.providers
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            guard !nodeId.isEmpty, !providers.isEmpty else { return nil }
            return (nodeId: nodeId, providers: providers)
        }
        guard !normalizedTargets.isEmpty else { return [] }

        let totalClis = normalizedTargets.reduce(0) { $0 + $1.providers.count }
        if requireFaceIdForHardL2 {
            let auth = await sharedBiometricGuard.authorizeHubMaintenance(
                reason: "Authenticate to update \(totalClis) CLI tool(s) across \(normalizedTargets.count) node(s)"
            )
            switch auth {
            case .authenticated, .unavailableFallbackAllowed:
                break
            case .cancelled:
                throw CliUpdateError.biometricCancelled("Biometric authentication cancelled.")
            case .failed(let detail):
                throw CliUpdateError.biometricCancelled(detail)
            }
        }

        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            return normalizedTargets.map { target in
                CliUpdateResponse(
                    nodeId: target.nodeId,
                    items: target.providers.map { cli in
                        .updated(CliUpdateResult(
                            ok: true,
                            nodeId: target.nodeId,
                            cli: cli,
                            previousVersion: "0.42.0",
                            newVersion: "0.44.1",
                            verified: true,
                            command: "npm install -g @openai/\(cli)@latest",
                            stdout: "Updated \(cli)",
                            stderr: "",
                            exitCode: 0,
                            error: nil,
                            updatedAt: nowMs
                        ))
                    }
                )
            }
        }
        #endif

        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }

        var responses: [CliUpdateResponse] = []
        responses.reserveCapacity(normalizedTargets.count)

        for target in normalizedTargets {
            let response = try await engine.updateNodeCliVersions(
                nodeId: target.nodeId,
                providers: target.providers,
                forceIfBusy: forceIfBusy
            )
            responses.append(response)
            if response.hasForbiddenScope {
                _ = await refreshActiveDeviceScopes()
                break
            }
        }
        return responses
    }

    // MARK: 3. Contextual Side Chats

    func fetchSidechats(parentSessionId: String) async throws -> [SidechatSummary] {
        #if DEBUG
        if isShowcaseMode {
            return Self.showcaseSidechats(parentSessionId: parentSessionId)
        }
        #endif
        guard let engine = sharedEngine else { return [] }
        return try await engine.fetchSidechats(parentSessionId: parentSessionId)
    }

    func createSidechat(
        parentSessionId: String,
        firstQuestion: String,
        title: String? = nil,
        provider: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        canRun: Bool? = nil,
        permissionMode: String? = nil
    ) async throws -> SidechatDetailResponse {
        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let effectiveMode = permissionMode ?? (canRun == false ? "read_only" : "full_access")
            let created = SidechatSummary(
                id: "sidechat_demo_\(UUID().uuidString.prefix(6))",
                parentSessionId: parentSessionId,
                botId: "bot_dev",
                nodeId: "node_mac_studio",
                title: title ?? String(firstQuestion.prefix(44)),
                provider: provider ?? "claude",
                model: model ?? "claude-sonnet-4-5",
                effort: effort ?? "medium",
                canRun: effectiveMode != "read_only",
                permissionMode: permissionMode,
                effectivePermissionMode: effectiveMode,
                sharesParentWorkspace: true,
                closed: false,
                status: "idle",
                turnCount: 1,
                firstUserPreview: firstQuestion,
                lastMessagePreview: "Analyzed the question without interrupting the main session.",
                createdAt: nowMs,
                updatedAt: nowMs
            )
            return SidechatDetailResponse(sidechat: created, session: nil)
        }
        #endif
        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }
        return try await engine.createSidechat(
            parentSessionId: parentSessionId,
            input: SidechatCreateInput(
                title: title,
                firstQuestion: firstQuestion,
                provider: provider,
                model: model,
                effort: effort,
                canRun: canRun,
                permissionMode: permissionMode
            )
        )
    }

    func updateSidechatPermissionMode(
        sidechatId: String,
        permissionMode: String?
    ) async throws -> SidechatDetailResponse {
        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let effective = permissionMode ?? "full_access"
            return SidechatDetailResponse(
                sidechat: SidechatSummary(
                    id: sidechatId,
                    parentSessionId: selectedSessionId ?? "",
                    botId: "bot_dev",
                    nodeId: "node_mac_studio",
                    canRun: effective != "read_only",
                    permissionMode: permissionMode,
                    effectivePermissionMode: effective,
                    sharesParentWorkspace: true,
                    closed: false,
                    status: "idle",
                    createdAt: nowMs,
                    updatedAt: nowMs
                )
            )
        }
        #endif
        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }
        return try await engine.updateSidechat(
            sidechatId: sidechatId,
            input: SidechatUpdateInput(
                permissionMode: permissionMode,
                includePermissionModeNull: permissionMode == nil
            )
        )
    }

    func fetchSidechatEvents(
        sidechatId: String,
        beforeSeq: Int? = nil,
        afterSeq: Int? = nil,
        tail: Int? = nil,
        turnsLimit: Int? = 10,
        maxEvents: Int? = 600
    ) async throws -> SessionEventsResponse {
        #if DEBUG
        if isShowcaseMode {
            if let beforeSeq, beforeSeq > 0 {
                return SessionEventsResponse(session: nil, events: [], hasMore: false)
            }
            return Self.showcaseSidechatEvents(sidechatId: sidechatId)
        }
        #endif
        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }
        return try await engine.fetchSidechatEvents(
            sidechatId: sidechatId,
            beforeSeq: beforeSeq,
            afterSeq: afterSeq,
            tail: tail,
            turnsLimit: turnsLimit,
            maxEvents: maxEvents
        )
    }

    func sendSidechatTurn(
        sidechatId: String,
        prompt: String,
        artifacts: [ArtifactRef] = []
    ) async throws -> SubmitTurnResponse {
        #if DEBUG
        if isShowcaseMode {
            return SubmitTurnResponse(
                deduplicated: false,
                sessionId: sidechatId,
                rolledOverFrom: nil,
                runId: "run_showcase_sidechat",
                jobId: "job_showcase_sidechat",
                turnIndex: 2,
                generation: 1
            )
        }
        #endif
        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }
        return try await engine.sendSidechatTurn(sidechatId: sidechatId, prompt: prompt, artifacts: artifacts)
    }

    func closeSidechat(sidechatId: String) async throws -> SidechatDetailResponse {
        try await setSidechatClosed(sidechatId: sidechatId, closed: true)
    }

    func reopenSidechat(sidechatId: String) async throws -> SidechatDetailResponse {
        try await setSidechatClosed(sidechatId: sidechatId, closed: false)
    }

    private func setSidechatClosed(sidechatId: String, closed: Bool) async throws -> SidechatDetailResponse {
        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            return SidechatDetailResponse(
                sidechat: SidechatSummary(
                    id: sidechatId,
                    parentSessionId: selectedSessionId ?? "",
                    botId: "bot_dev",
                    nodeId: "node_mac_studio",
                    title: closed ? "Closed Side Chat" : "Reopened Side Chat",
                    closed: closed,
                    status: "idle",
                    createdAt: nowMs,
                    updatedAt: nowMs
                )
            )
        }
        #endif
        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }
        return try await engine.updateSidechat(
            sidechatId: sidechatId,
            input: SidechatUpdateInput(closed: closed)
        )
    }

    func deleteSidechat(sidechatId: String) async throws {
        #if DEBUG
        if isShowcaseMode { return }
        #endif
        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }
        try await engine.deleteSession(sessionId: sidechatId)
    }

    func switchSidechatModel(
        sidechatId: String,
        provider: String?,
        model: String,
        effort: String?
    ) async throws {
        #if DEBUG
        if isShowcaseMode { return }
        #endif
        guard let engine = sharedEngine else {
            throw HubTransportError.disconnected("Hub is not connected")
        }
        _ = try await engine.switchSessionModel(
            sessionId: sidechatId,
            provider: provider,
            model: model,
            effort: effort
        )
    }

    // MARK: 4. Unified Global Search

    func searchGlobal(query: String, limit: Int = 30) async -> [GlobalSearchHit] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return [] }
        #if DEBUG
        if isShowcaseMode {
            return showcaseGlobalSearch(query: q)
        }
        #endif
        guard let engine = sharedEngine else { return [] }
        do {
            return try await engine.searchGlobal(query: q, limit: limit)
        } catch {
            // Gracefully return empty instead of popping an alarming toast during incremental typing
            return []
        }
    }

    #if DEBUG
    // MARK: - Deterministic Showcase Fixtures (100% Generic)

    private static func showcaseDiff(mode: SessionDiffMode, worktreePath: String?) -> SessionDiffResponse {
        let rawDiff: String
        if mode == .vsBase {
            rawDiff = """
            diff --git a/Sources/NousCore/Sync/SyncEngine.swift b/Sources/NousCore/Sync/SyncEngine.swift
            index 1a2b3c4..5d6e7f8 100644
            --- a/Sources/NousCore/Sync/SyncEngine.swift
            +++ b/Sources/NousCore/Sync/SyncEngine.swift
            @@ -1410,6 +1410,12 @@ public actor SyncEngine {
            -    private func withTransportRetry<T: Sendable>(
            +    internal func withTransportRetry<T: Sendable>(
                     initialTransport: (any HubTransport)? = nil,
                     _ operation: (any HubTransport) async throws -> T
                 ) async throws -> T {
            +        // Shared retry + revocation guard across all REST extensions
            diff --git a/Sources/NousCore/Protocol/PowerUserParityModels.swift b/Sources/NousCore/Protocol/PowerUserParityModels.swift
            new file mode 100644
            --- /dev/null
            +++ b/Sources/NousCore/Protocol/PowerUserParityModels.swift
            @@ -0,0 +1,5 @@
            +import Foundation
            +
            +public enum SessionDiffMode: String, Codable, Sendable {
            +    case workingTree = "working_tree"
            +    case vsBase = "vs_base"
            +}
            """
        } else {
            rawDiff = """
            diff --git a/apps/ios/NousApp/Views/FleetView.swift b/apps/ios/NousApp/Views/FleetView.swift
            index 9f8e7d6..3c2b1a0 100644
            --- a/apps/ios/NousApp/Views/FleetView.swift
            +++ b/apps/ios/NousApp/Views/FleetView.swift
            @@ -44,6 +44,8 @@ struct FleetView: View {
                 var body: some View {
                     List {
            +            // Provider Quota, Cost Budgets & CLI Versions Glance
            +            FleetQuotaSectionView(store: store)
                         // 1. Bots Section
                         Section {
            """
        }
        return SessionDiffResponse(
            diff: rawDiff,
            mode: mode,
            baseRef: mode == .vsBase ? "origin/main" : nil,
            mergeBaseOid: mode == .vsBase ? "68a2f6d9a1b2" : nil,
            truncated: false,
            worktreePath: worktreePath ?? "/workspace/nous/.worktrees/feat-power-user-parity",
            nodeId: "node_mac_studio"
        )
    }

    private static func showcaseCheckpoints(sessionId: String) -> [SessionCheckpointRecord] {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        return [
            SessionCheckpointRecord(
                turnIndex: 1,
                refName: "refs/agentos/checkpoints/\(sessionId)/turn/1",
                commitOid: "a1b2c3d4e5f60123",
                createdAt: nowMs - 1_800_000,
                summary: "Add forward-compatible DTOs and UnifiedDiffParser"
            ),
            SessionCheckpointRecord(
                turnIndex: 2,
                refName: "refs/agentos/checkpoints/\(sessionId)/turn/2",
                commitOid: "f6e5d4c3b2a19876",
                createdAt: nowMs - 600_000,
                summary: "Wire Fleet Quota glance and Side Chat toolbar entry"
            ),
        ]
    }

    private static func showcaseFleetQuotaGlance() -> FleetQuotaGlanceSnapshot {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let quota = ProviderQuotaResponse(
            generatedAt: nowMs,
            policy: ProviderQuotaPolicy(claudeOAuthManualCheckEnabled: false),
            readings: [
                ProviderQuotaReading(
                    nodeId: "node_mac_studio",
                    nodeName: "Mac Studio",
                    scope: "node",
                    provider: "codex",
                    displayName: "Codex CLI",
                    status: .ok,
                    source: .officialCli,
                    planType: "Pro",
                    windows: [
                        ProviderQuotaWindow(
                            id: "5h",
                            label: "5h Rolling",
                            windowMinutes: 300,
                            usedPercent: 42,
                            remainingPercent: 58,
                            resetsAtMs: nowMs + 7_200_000
                        ),
                        ProviderQuotaWindow(
                            id: "weekly",
                            label: "Weekly",
                            windowMinutes: 10080,
                            usedPercent: 78,
                            remainingPercent: 22,
                            resetsAtMs: nowMs + 259_200_000
                        ),
                    ],
                    fetchedAt: nowMs
                ),
                ProviderQuotaReading(
                    nodeId: "hub",
                    nodeName: "Hub",
                    scope: "hub",
                    provider: "openrouter-team",
                    displayName: "OpenRouter Credits",
                    status: .ok,
                    source: .customApi,
                    planType: "Custom API",
                    windows: [
                        ProviderQuotaWindow(
                            id: "monthly",
                            label: "Monthly Pool",
                            usedPercent: 92,
                            remainingPercent: 8,
                            remainingAmount: 8.0,
                            limitAmount: 100.0,
                            unit: "USD",
                            resetsAtMs: nowMs + 432_000_000
                        ),
                    ],
                    fetchedAt: nowMs
                ),
            ]
        )
        let budgets = CostBudgetStatusResponse(
            generatedAt: nowMs,
            totalDailySpendUsd: 6.42,
            totalMonthlySpendUsd: 84.15,
            budgets: [
                CostBudgetStatusItem(
                    id: "budget_global_daily",
                    scopeType: .global,
                    scopeLabel: "Global",
                    window: .daily,
                    softWarnUsd: 8.0,
                    hardLimitUsd: 12.0,
                    action: .warn,
                    enabled: true,
                    currentSpendUsd: 6.42,
                    softWarnReached: false,
                    hardLimitReached: false,
                    utilizationPct: 53.5
                ),
                CostBudgetStatusItem(
                    id: "budget_bot_monthly",
                    scopeType: .bot,
                    scopeId: "bot_dev",
                    scopeLabel: "Coder Bot",
                    window: .monthly,
                    softWarnUsd: 80.0,
                    hardLimitUsd: 100.0,
                    action: .escalateL2,
                    enabled: true,
                    currentSpendUsd: 84.15,
                    softWarnReached: true,
                    hardLimitReached: false,
                    utilizationPct: 84.15
                ),
            ]
        )
        let cli = FleetCliVersionsResponse(
            generatedAt: nowMs,
            totalOutdated: 1,
            nodes: [
                NodeCliVersionsReport(
                    nodeId: "node_mac_studio",
                    nodeName: "Mac Studio",
                    platform: "darwin",
                    arch: "arm64",
                    status: "ok",
                    checkedAt: nowMs,
                    entries: [
                        CliVersionEntry(
                            id: "codex",
                            displayName: "Codex CLI",
                            category: "agent_cli",
                            installed: true,
                            installedVersion: "0.42.0",
                            latestVersion: "0.44.1",
                            status: .outdated,
                            writable: true,
                            updatePlan: CliUpdatePlan(
                                runnable: true,
                                command: "npm install -g @openai/codex@latest"
                            )
                        ),
                    ],
                    outdatedCount: 1
                ),
            ]
        )
        return FleetQuotaGlanceSnapshot(quota: quota, budgets: budgets, cliVersions: cli)
    }

    private static func showcaseSidechats(parentSessionId: String) -> [SidechatSummary] {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        return [
            SidechatSummary(
                id: "sidechat_demo_1",
                parentSessionId: parentSessionId,
                botId: "bot_dev",
                nodeId: "node_mac_studio",
                title: "Verify 404 fallback behavior",
                provider: "claude",
                model: "claude-sonnet-4-5",
                effort: "medium",
                canRun: false,
                closed: false,
                status: "idle",
                turnCount: 1,
                firstUserPreview: "How should older Hubs behave when /api/v1/search/global returns 404?",
                lastMessagePreview: "Fall back automatically to /api/v1/sessions/search without showing an error banner.",
                createdAt: nowMs - 300_000,
                updatedAt: nowMs - 120_000
            ),
            SidechatSummary(
                id: "sidechat_demo_closed_1",
                parentSessionId: parentSessionId,
                botId: "bot_dev",
                nodeId: "node_mac_studio",
                title: "Archived APNs signing checklist",
                provider: "codex",
                model: "gpt-5.4",
                effort: "high",
                canRun: true,
                closed: true,
                status: "idle",
                turnCount: 2,
                firstUserPreview: "Confirm Base.xcconfig stays free of Team IDs and entitlements.",
                lastMessagePreview: "Base.xcconfig keeps zero entitlements; Local.xcconfig opts in.",
                createdAt: nowMs - 1_800_000,
                updatedAt: nowMs - 900_000
            ),
        ]
    }

    private static func showcaseSidechatEvents(sidechatId: String) -> SessionEventsResponse {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        return SessionEventsResponse(
            events: [
                SessionEvent(
                    seq: 1,
                    sessionId: sidechatId,
                    turnIndex: 1,
                    generation: 1,
                    kind: "user_msg",
                    payload: .object(["text": .string("How should older Hubs behave when /api/v1/search/global returns 404?")]),
                    createdAt: nowMs - 300_000
                ),
                SessionEvent(
                    seq: 2,
                    sessionId: sidechatId,
                    turnIndex: 1,
                    generation: 1,
                    kind: "assistant_msg",
                    payload: .object([
                        "text": .string("When `/api/v1/search/global` returns HTTP 404, `SyncEngine.searchGlobal` transparently falls back to `/api/v1/sessions/search` and maps legacy hits into the Messages section with zero error banners."),
                    ]),
                    createdAt: nowMs - 240_000
                ),
            ]
        )
    }

    private func showcaseGlobalSearch(query: String) -> [GlobalSearchHit] {
        var hits: [GlobalSearchHit] = []
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        for s in snapshot.sessions {
            let preview = s.lastMessagePreview ?? s.firstUserPreview ?? ""
            if s.displayTitle.localizedCaseInsensitiveContains(query) || preview.localizedCaseInsensitiveContains(query) {
                hits.append(GlobalSearchHit(
                    type: .session,
                    rawId: s.id,
                    title: s.displayTitle,
                    snippet: preview.isEmpty ? s.displayTitle : preview,
                    score: 10,
                    updatedAt: s.updatedAt,
                    sessionId: s.id,
                    botId: s.botId
                ))
                hits.append(GlobalSearchHit(
                    type: .message,
                    rawId: "\(s.id)-t\(max(1, s.turnCount))",
                    title: s.displayTitle,
                    snippet: preview.isEmpty ? s.displayTitle : preview,
                    score: 8,
                    updatedAt: s.updatedAt,
                    sessionId: s.id,
                    botId: s.botId,
                    turnIndex: max(1, s.turnCount),
                    role: "assistant"
                ))
            }
        }
        for ws in snapshot.workstreams {
            if ws.title.localizedCaseInsensitiveContains(query) || ws.briefMd.localizedCaseInsensitiveContains(query) {
                hits.append(GlobalSearchHit(
                    type: .workstream,
                    rawId: ws.id,
                    title: ws.title,
                    snippet: ws.briefMd,
                    score: 9,
                    updatedAt: ws.updatedAt,
                    workstreamId: ws.id
                ))
                hits.append(GlobalSearchHit(
                    type: .doc,
                    rawId: "\(ws.id):design.md",
                    title: "design.md",
                    snippet: "\(ws.title) — Architecture & verification spec",
                    score: 7,
                    updatedAt: nowMs,
                    workstreamId: ws.id,
                    slug: "design"
                ))
            }
        }
        return hits
    }
    #endif
}
