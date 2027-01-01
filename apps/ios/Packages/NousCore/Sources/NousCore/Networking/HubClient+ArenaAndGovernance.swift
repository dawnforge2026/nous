import Foundation

// MARK: - BiometricGuard Extension for Destructive Hub Maintenance Actions

public extension BiometricGuard {
    /// Gates destructive Hub lifecycle operations (Drain Mode, Safe Restart) behind Face ID / Touch ID / passcode.
    func authorizeHubMaintenance(reason: String) async -> BiometricAuthResult {
        await authorizeHardL2Approval(reason: reason)
    }
}

// MARK: - Private Request Bodies

private struct EmptyJsonBody: Encodable, Sendable {}

private struct PickRaceWinnerBody: Encodable, Sendable {
    let laneId: String
    let archiveLosers: Bool
    let cleanupLoserWorktrees: Bool
    let revealBlind: Bool
    let notes: String?
}

private struct EliminateRaceLaneBody: Encodable, Sendable {
    let reason: String?
    let cleanupWorktree: Bool
}

private struct EnterHubDrainBody: Encodable, Sendable {
    let reason: String?
    let waitMs: Int
}

private struct TriggerHubRestartBody: Encodable, Sendable {
    let target: String
    let detached: Bool
    let force: Bool
}

// MARK: - Helper

private func isNotFoundTransportError(_ error: Error) -> Bool {
    if case HubTransportError.httpError(let status, _) = error, status == 404 {
        return true
    }
    return false
}

// MARK: - HubTransport REST Extensions (Races, Approval Grants, Lifecycle/Drain)

public extension HubTransport {
    // MARK: Multi-Lane Races

    /// `GET /api/v1/races`
    func fetchRaces(
        status: String? = nil,
        limit: Int? = 25,
        parentSessionId: String? = nil,
        workstreamId: String? = nil
    ) async throws -> [SessionRaceRecord] {
        var queryItems: [URLQueryItem] = []
        if let status, !status.isEmpty {
            queryItems.append(URLQueryItem(name: "status", value: status))
        }
        if let limit, limit > 0 {
            queryItems.append(URLQueryItem(name: "limit", value: "\(limit)"))
        }
        if let parentSessionId, !parentSessionId.isEmpty {
            queryItems.append(URLQueryItem(name: "parentSessionId", value: parentSessionId))
        }
        if let workstreamId, !workstreamId.isEmpty {
            queryItems.append(URLQueryItem(name: "workstreamId", value: workstreamId))
        }
        let path = SyncEngine.buildPath("/api/v1/races", queryItems: queryItems)
        let res = try await getJSON(path: path, as: SessionRacesListResponse.self)
        return res.races
    }

    /// `GET /api/v1/races/:id`
    func fetchRaceDetail(raceId: String) async throws -> SessionRaceRecord {
        let escaped = SyncEngine.escapePathSegment(raceId)
        let res = try await getJSON(path: "/api/v1/races/\(escaped)", as: SessionRaceDetailResponse.self)
        return res.race
    }

    /// `POST /api/v1/races/:id/reveal`
    func revealRace(raceId: String) async throws -> SessionRaceRecord {
        let escaped = SyncEngine.escapePathSegment(raceId)
        let res = try await requestJSON(
            method: "POST",
            path: "/api/v1/races/\(escaped)/reveal",
            body: EmptyJsonBody(),
            as: SessionRaceRevealResponse.self
        )
        return res.race
    }

    /// `POST /api/v1/races/:id/winner`
    func pickRaceWinner(
        raceId: String,
        laneId: String,
        notes: String? = nil,
        archiveLosers: Bool = true,
        cleanupLoserWorktrees: Bool = true,
        revealBlind: Bool = true
    ) async throws -> SessionRaceWinnerResponse {
        let escaped = SyncEngine.escapePathSegment(raceId)
        let trimmedNotes = notes?.trimmingCharacters(in: .whitespacesAndNewlines)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/races/\(escaped)/winner",
            body: PickRaceWinnerBody(
                laneId: laneId,
                archiveLosers: archiveLosers,
                cleanupLoserWorktrees: cleanupLoserWorktrees,
                revealBlind: revealBlind,
                notes: (trimmedNotes?.isEmpty == false ? trimmedNotes : nil)
            ),
            idempotencyKey: "ios_race_winner_\(UUID().uuidString.lowercased())",
            as: SessionRaceWinnerResponse.self
        )
    }

    /// `POST /api/v1/races/:id/lanes/:laneId/eliminate`
    func eliminateRaceLane(
        raceId: String,
        laneId: String,
        reason: String? = nil,
        cleanupWorktree: Bool = false
    ) async throws -> SessionRaceEliminateResponse {
        let escapedRace = SyncEngine.escapePathSegment(raceId)
        let escapedLane = SyncEngine.escapePathSegment(laneId)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/races/\(escapedRace)/lanes/\(escapedLane)/eliminate",
            body: EliminateRaceLaneBody(
                reason: reason?.trimmingCharacters(in: .whitespacesAndNewlines),
                cleanupWorktree: cleanupWorktree
            ),
            as: SessionRaceEliminateResponse.self
        )
    }

    // MARK: Active L2 Approval Grants

    /// `GET /api/v1/approval-grants`
    func fetchApprovalGrants(
        sessionId: String? = nil,
        botId: String? = nil,
        scopeKind: ApprovalGrantScopeKind? = nil,
        includeExpired: Bool = false
    ) async throws -> [ApprovalGrantRecord] {
        var queryItems: [URLQueryItem] = []
        if let sessionId, !sessionId.isEmpty {
            queryItems.append(URLQueryItem(name: "sessionId", value: sessionId))
        }
        if let botId, !botId.isEmpty {
            queryItems.append(URLQueryItem(name: "botId", value: botId))
        }
        if let scopeKind {
            queryItems.append(URLQueryItem(name: "scopeKind", value: scopeKind.rawValue))
        }
        if includeExpired {
            queryItems.append(URLQueryItem(name: "includeExpired", value: "true"))
        }
        let path = SyncEngine.buildPath("/api/v1/approval-grants", queryItems: queryItems)
        let res = try await getJSON(path: path, as: ApprovalGrantsListResponse.self)
        return res.grants
    }

    /// `DELETE /api/v1/approval-grants/:id`
    func revokeApprovalGrant(grantId: String) async throws -> RevokeApprovalGrantResponse {
        let escaped = SyncEngine.escapePathSegment(grantId)
        let res = try await request(
            method: "DELETE",
            path: "/api/v1/approval-grants/\(escaped)",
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
        return (try? res.decode(RevokeApprovalGrantResponse.self))
            ?? RevokeApprovalGrantResponse(ok: true, id: grantId, revoked: true)
    }

    // MARK: Hub Drain & Lifecycle Maintenance

    /// `GET /api/v1/lifecycle/drain`
    func fetchHubDrainStatus(excludeSessionId: String? = nil) async throws -> HubDrainStatus {
        var queryItems: [URLQueryItem] = []
        if let excludeSessionId, !excludeSessionId.isEmpty {
            queryItems.append(URLQueryItem(name: "excludeSessionId", value: excludeSessionId))
        }
        let path = SyncEngine.buildPath("/api/v1/lifecycle/drain", queryItems: queryItems)
        return try await getJSON(path: path, as: HubDrainStatus.self)
    }

    /// `POST /api/v1/lifecycle/drain`
    func enterHubDrainMode(reason: String? = nil, waitMs: Int = 0) async throws -> HubDrainStatus {
        let cleanReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        return try await requestJSON(
            method: "POST",
            path: "/api/v1/lifecycle/drain",
            body: EnterHubDrainBody(
                reason: (cleanReason?.isEmpty == false ? cleanReason : nil),
                waitMs: max(0, waitMs)
            ),
            as: HubDrainStatus.self
        )
    }

    /// `POST /api/v1/lifecycle/undrain`
    func exitHubDrainMode() async throws -> HubUndrainResponse {
        try await requestJSON(
            method: "POST",
            path: "/api/v1/lifecycle/undrain",
            body: EmptyJsonBody(),
            as: HubUndrainResponse.self
        )
    }

    /// `POST /api/v1/lifecycle/restart` (cleanly parses HTTP `409 ACTIVE_SESSIONS_RUNNING` into `HubMaintenanceError`)
    func triggerHubRestart(force: Bool = false, target: String = "all") async throws -> HubRestartReceipt {
        let encoded = try JSONEncoder().encode(
            TriggerHubRestartBody(target: target, detached: true, force: force)
        )
        let res = try await request(
            method: "POST",
            path: "/api/v1/lifecycle/restart",
            headers: [
                "content-type": "application/json",
                "idempotency-key": "ios_restart_\(UUID().uuidString.lowercased())",
            ],
            body: encoded,
            timeoutSeconds: 20
        )
        if res.status == 401 {
            throw HubTransportError.unauthorized
        }
        guard (200..<300).contains(res.status) else {
            throw HubMaintenanceError.parseHttpFailure(status: res.status, body: res.body)
        }
        return try res.decode(HubRestartReceipt.self)
    }

    /// `GET /api/v1/lifecycle/status`
    func fetchLifecycleStatus(limit: Int = 10) async throws -> HubLifecycleStatusResponse {
        let clamped = max(1, min(100, limit))
        let path = SyncEngine.buildPath(
            "/api/v1/lifecycle/status",
            queryItems: [URLQueryItem(name: "limit", value: "\(clamped)")]
        )
        return try await getJSON(path: path, as: HubLifecycleStatusResponse.self)
    }
}

// MARK: - SyncEngine Shared-Transport Extensions (Zero Throwaway SmartRouters!)

public extension SyncEngine {
    // MARK: Multi-Lane Races

    /// Fetches Races over the shared `SyncEngine` transport, degrading gracefully to `[]` on HTTP 404.
    func fetchRaces(
        status: String? = nil,
        limit: Int? = 25,
        parentSessionId: String? = nil,
        workstreamId: String? = nil
    ) async throws -> [SessionRaceRecord] {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchRaces(
                    status: status,
                    limit: limit,
                    parentSessionId: parentSessionId,
                    workstreamId: workstreamId
                )
            }
        } catch {
            if isNotFoundTransportError(error) {
                return []
            }
            throw error
        }
    }

    func fetchRaceDetail(raceId: String) async throws -> SessionRaceRecord {
        try await withTransportRetry { transport in
            try await transport.fetchRaceDetail(raceId: raceId)
        }
    }

    func revealRace(raceId: String) async throws -> SessionRaceRecord {
        try await executeWithRevocationGuard { transport in
            try await transport.revealRace(raceId: raceId)
        }
    }

    func pickRaceWinner(
        raceId: String,
        laneId: String,
        notes: String? = nil,
        archiveLosers: Bool = true,
        cleanupLoserWorktrees: Bool = true,
        revealBlind: Bool = true
    ) async throws -> SessionRaceWinnerResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.pickRaceWinner(
                raceId: raceId,
                laneId: laneId,
                notes: notes,
                archiveLosers: archiveLosers,
                cleanupLoserWorktrees: cleanupLoserWorktrees,
                revealBlind: revealBlind
            )
        }
    }

    func eliminateRaceLane(
        raceId: String,
        laneId: String,
        reason: String? = nil,
        cleanupWorktree: Bool = false
    ) async throws -> SessionRaceEliminateResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.eliminateRaceLane(
                raceId: raceId,
                laneId: laneId,
                reason: reason,
                cleanupWorktree: cleanupWorktree
            )
        }
    }

    /// Cancels a running Race by eliminating all remaining active lanes via `POST /api/v1/races/:id/lanes/:laneId/eliminate`,
    /// which cancels each active lane's session tree on the Hub and transitions the race cleanly out of `running`.
    func cancelRace(raceId: String, reason: String = "cancelled_by_owner") async throws -> SessionRaceRecord {
        try await executeWithRevocationGuard { transport in
            var latest = try await transport.fetchRaceDetail(raceId: raceId)
            let activeIds = latest.lanes.filter { $0.status == .active }.map(\.laneId)
            for laneId in activeIds {
                let elim = try await transport.eliminateRaceLane(
                    raceId: raceId,
                    laneId: laneId,
                    reason: reason,
                    cleanupWorktree: false
                )
                latest = elim.race
            }
            return latest
        }
    }

    // MARK: Active L2 Approval Grants

    /// Fetches standing L2 approval grants over the shared `SyncEngine` transport, degrading gracefully to `[]` on HTTP 404.
    func fetchApprovalGrants(
        sessionId: String? = nil,
        botId: String? = nil,
        scopeKind: ApprovalGrantScopeKind? = nil,
        includeExpired: Bool = false
    ) async throws -> [ApprovalGrantRecord] {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchApprovalGrants(
                    sessionId: sessionId,
                    botId: botId,
                    scopeKind: scopeKind,
                    includeExpired: includeExpired
                )
            }
        } catch {
            if isNotFoundTransportError(error) {
                return []
            }
            throw error
        }
    }

    func revokeApprovalGrant(grantId: String) async throws -> RevokeApprovalGrantResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.revokeApprovalGrant(grantId: grantId)
        }
    }

    // MARK: Hub Drain & Lifecycle Maintenance

    /// Fetches Hub drain status over the shared `SyncEngine` transport, returning `nil` cleanly on HTTP 404 (older Hubs).
    func fetchHubDrainStatus(excludeSessionId: String? = nil) async throws -> HubDrainStatus? {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchHubDrainStatus(excludeSessionId: excludeSessionId)
            }
        } catch {
            if isNotFoundTransportError(error) {
                return nil
            }
            throw error
        }
    }

    func enterHubDrainMode(reason: String? = nil, waitMs: Int = 0) async throws -> HubDrainStatus {
        try await executeWithRevocationGuard { transport in
            try await transport.enterHubDrainMode(reason: reason, waitMs: waitMs)
        }
    }

    func exitHubDrainMode() async throws -> HubUndrainResponse {
        try await executeWithRevocationGuard { transport in
            try await transport.exitHubDrainMode()
        }
    }

    func triggerHubRestart(force: Bool = false, target: String = "all") async throws -> HubRestartReceipt {
        try await executeWithRevocationGuard { transport in
            try await transport.triggerHubRestart(force: force, target: target)
        }
    }

    /// Fetches Hub lifecycle status over the shared `SyncEngine` transport, returning `nil` cleanly on HTTP 404 (older Hubs).
    func fetchLifecycleStatus(limit: Int = 10) async throws -> HubLifecycleStatusResponse? {
        do {
            return try await withTransportRetry { transport in
                try await transport.fetchLifecycleStatus(limit: limit)
            }
        } catch {
            if isNotFoundTransportError(error) {
                return nil
            }
            throw error
        }
    }
}

// MARK: - MultiHubStore Arena, Approval Grants & Hub Maintenance Extensions

public extension MultiHubStore {
    /// Hydrates Races and Hub Drain status on connect / pull-to-refresh, silently ignoring 404 on older Hubs.
    func refreshArenaAndGovernanceAuxiliary() async {
        #if DEBUG
        guard !isShowcaseMode else { return }
        #endif
        guard let engine = currentActiveEngine else { return }
        if let fetchedRaces = try? await engine.fetchRaces(limit: 25) {
            self.races = fetchedRaces
        }
        do {
            if let drain = try await engine.fetchHubDrainStatus() {
                self.hubDrainStatus = drain
                self.isLifecycleUnsupported = false
            } else {
                self.hubDrainStatus = nil
                self.isLifecycleUnsupported = true
            }
        } catch {
            // Non-fatal auxiliary refresh; keep previous status without alarming toast
        }
    }

    #if DEBUG
    /// Populates deterministic Arena & Hub Maintenance fixtures in `#if DEBUG` showcase mode.
    func loadArenaAndGovernanceShowcaseFixtures(
        races: [SessionRaceRecord],
        approvalGrants: [ApprovalGrantRecord] = [],
        hubDrainStatus: HubDrainStatus?,
        hubLifecycleStatus: HubLifecycleStatusResponse? = nil
    ) {
        self.races = races
        self.activeApprovalGrants = approvalGrants
        self.hubDrainStatus = hubDrainStatus
        self.hubLifecycleStatus = hubLifecycleStatus
        self.isLifecycleUnsupported = false
    }
    #endif

    // MARK: Multi-Lane Races

    @discardableResult
    func fetchRaces(
        status: String? = nil,
        limit: Int? = 25,
        parentSessionId: String? = nil,
        workstreamId: String? = nil
    ) async -> [SessionRaceRecord] {
        #if DEBUG
        if isShowcaseMode {
            return races
        }
        #endif
        guard let engine = currentActiveEngine else { return races }
        do {
            let list = try await engine.fetchRaces(
                status: status,
                limit: limit,
                parentSessionId: parentSessionId,
                workstreamId: workstreamId
            )
            self.races = list
            return list
        } catch {
            if !isNotFoundTransportError(error) {
                setLastErrorMessage(error.localizedDescription)
            }
            return races
        }
    }

    func fetchRaceDetail(raceId: String) async -> SessionRaceRecord? {
        #if DEBUG
        if isShowcaseMode {
            return races.first(where: { $0.id == raceId })
        }
        #endif
        guard let engine = currentActiveEngine else {
            return races.first(where: { $0.id == raceId })
        }
        do {
            let detail = try await engine.fetchRaceDetail(raceId: raceId)
            upsertRaceRecord(detail)
            return detail
        } catch {
            if !isNotFoundTransportError(error) {
                setLastErrorMessage(error.localizedDescription)
            }
            return races.first(where: { $0.id == raceId })
        }
    }

    @discardableResult
    func revealRace(raceId: String) async -> SessionRaceRecord? {
        #if DEBUG
        if isShowcaseMode {
            guard let idx = races.firstIndex(where: { $0.id == raceId }) else { return nil }
            let existing = races[idx]
            let revealed = SessionRaceRecord(
                id: existing.id,
                title: existing.title,
                initialPrompt: existing.initialPrompt,
                sourceSessionId: existing.sourceSessionId,
                sourceTurnIndex: existing.sourceTurnIndex,
                parentSessionId: existing.parentSessionId,
                workstreamId: existing.workstreamId,
                projectId: existing.projectId,
                isolationMode: existing.isolationMode,
                blindMode: existing.blindMode,
                blindRevealedAt: Int64(Date().timeIntervalSince1970 * 1000),
                status: existing.status,
                winnerLaneId: existing.winnerLaneId,
                winnerSessionId: existing.winnerSessionId,
                createdAt: existing.createdAt,
                updatedAt: Int64(Date().timeIntervalSince1970 * 1000),
                lanes: existing.lanes,
                pendingApprovalsCount: existing.pendingApprovalsCount
            )
            races[idx] = revealed
            return revealed
        }
        #endif
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let updated = try await engine.revealRace(raceId: raceId)
            upsertRaceRecord(updated)
            setLastErrorMessage(nil)
            return updated
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func pickRaceWinner(
        raceId: String,
        laneId: String,
        notes: String? = nil
    ) async -> SessionRaceRecord? {
        #if DEBUG
        if isShowcaseMode {
            guard let idx = races.firstIndex(where: { $0.id == raceId }) else { return nil }
            let existing = races[idx]
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let updatedLanes = existing.lanes.map { lane -> SessionRaceLaneRecord in
                SessionRaceLaneRecord(
                    raceId: lane.raceId,
                    laneId: lane.laneId,
                    laneIndex: lane.laneIndex,
                    label: lane.label,
                    blindAlias: lane.blindAlias,
                    botId: lane.botId,
                    botName: lane.botName,
                    nodeId: lane.nodeId,
                    sessionId: lane.sessionId,
                    provider: lane.provider,
                    model: lane.model,
                    effort: lane.effort,
                    worktreeId: lane.worktreeId,
                    worktreePath: lane.worktreePath,
                    branchName: lane.branchName,
                    status: lane.laneId == laneId ? .winner : .eliminated,
                    eliminatedAt: lane.laneId == laneId ? nil : nowMs,
                    eliminatedReason: lane.laneId == laneId ? nil : "loser_archived",
                    createdAt: lane.createdAt,
                    sessionStatus: "idle",
                    derivedState: "idle",
                    turnCount: lane.turnCount,
                    stepCount: lane.stepCount,
                    elapsedMs: lane.elapsedMs,
                    totalInputTokens: lane.totalInputTokens,
                    totalCachedTokens: lane.totalCachedTokens,
                    totalOutputTokens: lane.totalOutputTokens,
                    weightedCostUnits: lane.weightedCostUnits,
                    pendingApprovalsCount: 0,
                    errorCount: lane.errorCount,
                    filesChanged: lane.filesChanged,
                    additions: lane.additions,
                    deletions: lane.deletions,
                    latestStepPreview: lane.latestStepPreview,
                    finalResponsePreview: lane.finalResponsePreview,
                    lastMessagePreview: lane.lastMessagePreview
                )
            }
            let winnerSessionId = updatedLanes.first(where: { $0.laneId == laneId })?.sessionId
            let decided = SessionRaceRecord(
                id: existing.id,
                title: existing.title,
                initialPrompt: existing.initialPrompt,
                sourceSessionId: existing.sourceSessionId,
                sourceTurnIndex: existing.sourceTurnIndex,
                parentSessionId: existing.parentSessionId,
                workstreamId: existing.workstreamId,
                projectId: existing.projectId,
                isolationMode: existing.isolationMode,
                blindMode: existing.blindMode,
                blindRevealedAt: existing.blindRevealedAt ?? nowMs,
                status: .decided,
                winnerLaneId: laneId,
                winnerSessionId: winnerSessionId,
                createdAt: existing.createdAt,
                updatedAt: nowMs,
                lanes: updatedLanes,
                pendingApprovalsCount: 0
            )
            races[idx] = decided
            return decided
        }
        #endif
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let res = try await engine.pickRaceWinner(raceId: raceId, laneId: laneId, notes: notes)
            upsertRaceRecord(res.race)
            setLastErrorMessage(nil)
            return res.race
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    @discardableResult
    func cancelRace(raceId: String) async -> SessionRaceRecord? {
        #if DEBUG
        if isShowcaseMode {
            guard let idx = races.firstIndex(where: { $0.id == raceId }) else { return nil }
            let existing = races[idx]
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let updatedLanes = existing.lanes.map { lane -> SessionRaceLaneRecord in
                SessionRaceLaneRecord(
                    raceId: lane.raceId,
                    laneId: lane.laneId,
                    laneIndex: lane.laneIndex,
                    label: lane.label,
                    blindAlias: lane.blindAlias,
                    botId: lane.botId,
                    botName: lane.botName,
                    nodeId: lane.nodeId,
                    sessionId: lane.sessionId,
                    provider: lane.provider,
                    model: lane.model,
                    effort: lane.effort,
                    worktreeId: lane.worktreeId,
                    worktreePath: lane.worktreePath,
                    branchName: lane.branchName,
                    status: lane.status == .active ? .eliminated : lane.status,
                    eliminatedAt: lane.status == .active ? nowMs : lane.eliminatedAt,
                    eliminatedReason: lane.status == .active ? "cancelled_by_owner" : lane.eliminatedReason,
                    createdAt: lane.createdAt,
                    sessionStatus: "idle",
                    derivedState: "idle",
                    turnCount: lane.turnCount,
                    stepCount: lane.stepCount,
                    elapsedMs: lane.elapsedMs,
                    totalInputTokens: lane.totalInputTokens,
                    totalCachedTokens: lane.totalCachedTokens,
                    totalOutputTokens: lane.totalOutputTokens,
                    weightedCostUnits: lane.weightedCostUnits,
                    pendingApprovalsCount: 0,
                    errorCount: lane.errorCount,
                    filesChanged: lane.filesChanged,
                    additions: lane.additions,
                    deletions: lane.deletions,
                    latestStepPreview: lane.latestStepPreview,
                    finalResponsePreview: lane.finalResponsePreview,
                    lastMessagePreview: lane.lastMessagePreview
                )
            }
            let cancelled = SessionRaceRecord(
                id: existing.id,
                title: existing.title,
                initialPrompt: existing.initialPrompt,
                sourceSessionId: existing.sourceSessionId,
                sourceTurnIndex: existing.sourceTurnIndex,
                parentSessionId: existing.parentSessionId,
                workstreamId: existing.workstreamId,
                projectId: existing.projectId,
                isolationMode: existing.isolationMode,
                blindMode: existing.blindMode,
                blindRevealedAt: existing.blindRevealedAt,
                status: .completed,
                winnerLaneId: existing.winnerLaneId,
                winnerSessionId: existing.winnerSessionId,
                createdAt: existing.createdAt,
                updatedAt: nowMs,
                lanes: updatedLanes,
                pendingApprovalsCount: 0
            )
            races[idx] = cancelled
            return cancelled
        }
        #endif
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return nil
        }
        do {
            let updated = try await engine.cancelRace(raceId: raceId)
            upsertRaceRecord(updated)
            setLastErrorMessage(nil)
            return updated
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return nil
        }
    }

    private func upsertRaceRecord(_ race: SessionRaceRecord) {
        if let idx = races.firstIndex(where: { $0.id == race.id }) {
            races[idx] = race
        } else {
            races.insert(race, at: 0)
        }
        races.sort { $0.updatedAt > $1.updatedAt }
    }

    // MARK: Active L2 Approval Grants

    @discardableResult
    func fetchApprovalGrants(
        sessionId: String? = nil,
        botId: String? = nil
    ) async -> [ApprovalGrantRecord] {
        #if DEBUG
        if isShowcaseMode {
            return activeApprovalGrants.filter { grant in
                if let sessionId, !sessionId.isEmpty {
                    let matchesSession = grant.scopeId == sessionId
                        || (grant.scopeKind == .bot && (botId == nil || grant.botId == botId || grant.scopeId == botId))
                    return matchesSession
                }
                if let botId, !botId.isEmpty {
                    return grant.botId == botId || (grant.scopeKind == .bot && grant.scopeId == botId)
                }
                return true
            }
        }
        #endif
        guard let engine = currentActiveEngine else { return [] }
        do {
            let grants = try await engine.fetchApprovalGrants(sessionId: sessionId, botId: botId)
            if sessionId == nil && botId == nil {
                self.activeApprovalGrants = grants
            }
            return grants
        } catch {
            if !isNotFoundTransportError(error) {
                setLastErrorMessage(error.localizedDescription)
            }
            return []
        }
    }

    @discardableResult
    func revokeApprovalGrant(grantId: String) async -> Bool {
        #if DEBUG
        if isShowcaseMode {
            activeApprovalGrants.removeAll(where: { $0.id == grantId })
            return true
        }
        #endif
        guard let engine = currentActiveEngine else {
            setLastErrorMessage("Hub is offline")
            return false
        }
        do {
            let res = try await engine.revokeApprovalGrant(grantId: grantId)
            if res.revoked {
                activeApprovalGrants.removeAll(where: { $0.id == grantId })
            }
            setLastErrorMessage(nil)
            return res.revoked
        } catch {
            setLastErrorMessage(error.localizedDescription)
            return false
        }
    }

    // MARK: Hub Drain Mode & Face-ID-Gated Maintenance Controls

    @discardableResult
    func fetchHubDrainStatus() async -> HubDrainStatus? {
        #if DEBUG
        if isShowcaseMode {
            return hubDrainStatus
        }
        #endif
        guard let engine = currentActiveEngine else { return hubDrainStatus }
        do {
            let status = try await engine.fetchHubDrainStatus()
            self.hubDrainStatus = status
            self.isLifecycleUnsupported = (status == nil)
            return status
        } catch {
            if isNotFoundTransportError(error) {
                self.hubDrainStatus = nil
                self.isLifecycleUnsupported = true
            }
            return hubDrainStatus
        }
    }

    @discardableResult
    func fetchLifecycleStatus() async -> HubLifecycleStatusResponse? {
        #if DEBUG
        if isShowcaseMode {
            return hubLifecycleStatus
        }
        #endif
        guard let engine = currentActiveEngine else { return hubLifecycleStatus }
        do {
            let status = try await engine.fetchLifecycleStatus()
            self.hubLifecycleStatus = status
            if status == nil && hubDrainStatus == nil {
                self.isLifecycleUnsupported = true
            }
            return status
        } catch {
            return hubLifecycleStatus
        }
    }

    /// Biometric-gated (`BiometricGuard`) Drain Mode activation (`POST /api/v1/lifecycle/drain`).
    func enterHubDrainMode(reason: String? = nil) async throws -> HubDrainStatus {
        let auth = await sharedBiometricGuard.authorizeHubMaintenance(
            reason: "Authenticate to put Hub into Drain Mode and pause new turns"
        )
        guard auth.isAuthorized else {
            switch auth {
            case .cancelled:
                throw HubMaintenanceError.biometricRejected("Authentication cancelled.")
            case .failed(let msg):
                throw HubMaintenanceError.biometricRejected(msg)
            default:
                throw HubMaintenanceError.biometricRejected("Biometric authentication required.")
            }
        }

        #if DEBUG
        if isShowcaseMode {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let updated = HubDrainStatus(
                ok: true,
                draining: true,
                drained: (hubDrainStatus?.activeJobs.isEmpty ?? true),
                reason: reason?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                    ? reason
                    : "Maintenance from iOS",
                startedAt: nowMs,
                autoUndrainAt: nowMs + 600_000,
                activeJobs: hubDrainStatus?.activeJobs ?? [],
                queuedTurns: hubDrainStatus?.queuedTurns ?? 0
            )
            self.hubDrainStatus = updated
            return updated
        }
        #endif

        guard let engine = currentActiveEngine else {
            throw HubMaintenanceError.offline
        }
        do {
            let updated = try await engine.enterHubDrainMode(reason: reason)
            self.hubDrainStatus = updated
            self.isLifecycleUnsupported = false
            return updated
        } catch let err as HubMaintenanceError {
            throw err
        } catch {
            if isNotFoundTransportError(error) {
                self.isLifecycleUnsupported = true
                throw HubMaintenanceError.unsupportedByHub
            }
            throw HubMaintenanceError.httpError(status: 0, message: error.localizedDescription)
        }
    }

    /// Exits Hub Drain Mode (`POST /api/v1/lifecycle/undrain`) and resumes queued turns.
    func exitHubDrainMode() async throws -> HubUndrainResponse {
        #if DEBUG
        if isShowcaseMode {
            let resumed = hubDrainStatus?.queuedTurns ?? 0
            self.hubDrainStatus = HubDrainStatus(
                ok: true,
                draining: false,
                drained: true,
                reason: nil,
                startedAt: nil,
                autoUndrainAt: nil,
                activeJobs: [],
                queuedTurns: 0
            )
            return HubUndrainResponse(ok: true, draining: false, resumedQueuedTurns: resumed)
        }
        #endif

        guard let engine = currentActiveEngine else {
            throw HubMaintenanceError.offline
        }
        do {
            let res = try await engine.exitHubDrainMode()
            if let refreshed = try? await engine.fetchHubDrainStatus() {
                self.hubDrainStatus = refreshed
            } else {
                self.hubDrainStatus = HubDrainStatus(
                    ok: true,
                    draining: false,
                    drained: true,
                    activeJobs: [],
                    queuedTurns: 0
                )
            }
            return res
        } catch {
            if isNotFoundTransportError(error) {
                self.isLifecycleUnsupported = true
                throw HubMaintenanceError.unsupportedByHub
            }
            throw HubMaintenanceError.httpError(status: 0, message: error.localizedDescription)
        }
    }

    /// Biometric-gated (`BiometricGuard`) Safe Restart (`POST /api/v1/lifecycle/restart`).
    /// Cleanly surfaces HTTP `409 ACTIVE_SESSIONS_RUNNING` as `HubMaintenanceError.activeSessionsRunning`.
    func triggerHubRestart(force: Bool = false) async throws -> HubRestartReceipt {
        let auth = await sharedBiometricGuard.authorizeHubMaintenance(
            reason: force
                ? "Authenticate to force restart the Nous Hub"
                : "Authenticate to safely restart the Nous Hub"
        )
        guard auth.isAuthorized else {
            switch auth {
            case .cancelled:
                throw HubMaintenanceError.biometricRejected("Authentication cancelled.")
            case .failed(let msg):
                throw HubMaintenanceError.biometricRejected(msg)
            default:
                throw HubMaintenanceError.biometricRejected("Biometric authentication required.")
            }
        }

        #if DEBUG
        if isShowcaseMode {
            let activeJobs = hubDrainStatus?.activeJobs ?? []
            if !force && !activeJobs.isEmpty {
                let blocking = activeJobs.map {
                    HubBlockingActiveSession(
                        id: $0.sessionId,
                        botId: $0.botId,
                        title: $0.sessionTitle,
                        status: $0.state
                    )
                }
                throw HubMaintenanceError.activeSessionsRunning(
                    message: "Refusing restart while \(blocking.count) active session(s) are running.",
                    activeSessions: blocking
                )
            }
            return HubRestartReceipt(
                ok: true,
                mode: "async_handoff",
                operationId: "lcr_showcase_restart",
                action: "restart",
                profile: activeHub?.profileName,
                target: "all",
                status: "pending",
                detached: true
            )
        }
        #endif

        guard let engine = currentActiveEngine else {
            throw HubMaintenanceError.offline
        }
        do {
            return try await engine.triggerHubRestart(force: force)
        } catch let err as HubMaintenanceError {
            if case .unsupportedByHub = err {
                self.isLifecycleUnsupported = true
            }
            throw err
        } catch {
            if isNotFoundTransportError(error) {
                self.isLifecycleUnsupported = true
                throw HubMaintenanceError.unsupportedByHub
            }
            throw HubMaintenanceError.httpError(status: 0, message: error.localizedDescription)
        }
    }
}
