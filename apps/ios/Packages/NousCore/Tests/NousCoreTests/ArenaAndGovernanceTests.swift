import Foundation
import XCTest
@testable import NousCore

private final class MockArenaTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String = "http://127.0.0.1:8787"

    private let lock = NSLock()
    private var _requests: [(method: String, path: String, bodyText: String)] = []
    private var _handler: @Sendable (String, String, Data?) throws -> HubHttpResponse

    var recordedRequests: [(method: String, path: String, bodyText: String)] {
        lock.withLock { _requests }
    }

    init(handler: @escaping @Sendable (String, String, Data?) throws -> HubHttpResponse) {
        self._handler = handler
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let bodyText = body.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        lock.withLock { _requests.append((method, path, bodyText)) }
        let handler = lock.withLock { _handler }
        return try handler(method, path, body)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        UiEventStreamHandle(updateSubscription: { _, _ in }, close: {})
    }

    func uploadArtifact(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("unused")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 3 }
    func close() async {}
}

final class ArenaAndGovernanceTests: XCTestCase {
    // MARK: - 1. Exact Hub JSON Decoding for Races & Blind-Mode Masking Helper

    func testDecodeRacesFixtureBlindModeMaskingAndUnknownEnumForwardCompatibility() throws {
        let json = """
        {
          "races": [
            {
              "id": "race_01",
              "title": "Compare Scheduler Implementations",
              "initialPrompt": "Optimize FIFO framing",
              "sourceSessionId": "sess_root",
              "sourceTurnIndex": 2,
              "parentSessionId": "sess_root",
              "workstreamId": "ws_1",
              "projectId": "proj_1",
              "isolationMode": "new_worktree",
              "blindMode": true,
              "blindRevealedAt": null,
              "status": "running",
              "winnerLaneId": null,
              "winnerSessionId": null,
              "createdAt": 1798350000000,
              "updatedAt": 1798350050000,
              "pendingApprovalsCount": 1,
              "lanes": [
                {
                  "raceId": "race_01",
                  "laneId": "lane_1",
                  "laneIndex": 0,
                  "label": "Architect (gpt-5.4)",
                  "blindAlias": "Lane A",
                  "botId": "bot_arch",
                  "botName": "Architect",
                  "nodeId": "node_mac",
                  "sessionId": "sess_lane_1",
                  "provider": "codex-acp",
                  "model": "gpt-5.4",
                  "effort": "high",
                  "worktreeId": "wt_1",
                  "worktreePath": "/workspace/wt1",
                  "branchName": "race/codex-gpt54",
                  "status": "active",
                  "eliminatedAt": null,
                  "eliminatedReason": null,
                  "createdAt": 1798350000000,
                  "sessionStatus": "idle",
                  "derivedState": "idle",
                  "turnCount": 2,
                  "stepCount": 7,
                  "elapsedMs": 42500,
                  "totalInputTokens": 30000,
                  "totalCachedTokens": 12000,
                  "totalOutputTokens": 4500,
                  "weightedCostUnits": 11,
                  "pendingApprovalsCount": 0,
                  "errorCount": 0,
                  "filesChanged": 3,
                  "additions": 92,
                  "deletions": 14,
                  "latestStepPreview": "Ran tests",
                  "finalResponsePreview": "All 64 FIFO ordering tests passed.",
                  "lastMessagePreview": "Done."
                },
                {
                  "raceId": "race_01",
                  "laneId": "lane_2",
                  "laneIndex": 1,
                  "label": "Verifier (claude-sonnet)",
                  "blindAlias": "",
                  "botId": "bot_qa",
                  "nodeId": "node_linux",
                  "sessionId": "sess_lane_2",
                  "provider": "claude-acp",
                  "model": "claude-sonnet-4-5",
                  "effort": "default",
                  "worktreeId": null,
                  "worktreePath": null,
                  "branchName": null,
                  "status": "future_lane_status",
                  "eliminatedAt": null,
                  "eliminatedReason": null,
                  "createdAt": 1798350000000,
                  "sessionStatus": "running"
                }
              ]
            },
            {
              "id": "race_future",
              "title": "Forward Compat Race",
              "isolationMode": "overlay_fs_v2",
              "blindMode": false,
              "status": "paused_by_hub",
              "lanes": []
            }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(SessionRacesListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.races.count, 2)

        let blindRace = decoded.races[0]
        XCTAssertEqual(blindRace.id, "race_01")
        XCTAssertEqual(blindRace.status, .running)
        XCTAssertEqual(blindRace.isolationMode, .newWorktree)
        XCTAssertTrue(blindRace.isBlindMasked)
        XCTAssertTrue(blindRace.canPickWinner)
        XCTAssertTrue(blindRace.canCancelRace)

        let laneA = blindRace.lanes[0]
        let laneB = blindRace.lanes[1]

        // STRICT BLIND-MODE INVARIANT: model, provider, bot name, and branch MUST be hidden until revealed!
        XCTAssertEqual(blindRace.displayLaneLabel(for: laneA), "Lane A")
        XCTAssertEqual(blindRace.displayLaneLabel(for: laneB), "Lane B")
        XCTAssertNil(blindRace.displayLaneModelSummary(for: laneA))
        XCTAssertNil(blindRace.displayLaneBranch(for: laneA))
        XCTAssertFalse(blindRace.displayLaneLabel(for: laneA).contains("gpt"))
        XCTAssertFalse(blindRace.displayLaneLabel(for: laneB).contains("claude"))

        // Telemetry & formatting helpers
        XCTAssertEqual(laneA.totalTokens, 34_500)
        XCTAssertEqual(laneA.formattedElapsedDuration, "42.5s")
        XCTAssertEqual(laneA.bestOutputPreview, "All 64 FIFO ordering tests passed.")
        XCTAssertEqual(laneB.status, .unknown("future_lane_status"))
        XCTAssertTrue(laneB.isLaneSessionRunning)

        // Once blindRevealedAt is populated, real labels & model summaries become visible
        let revealedRace = SessionRaceRecord(
            id: blindRace.id,
            title: blindRace.title,
            blindMode: true,
            blindRevealedAt: 1798350099000,
            status: .running,
            lanes: blindRace.lanes
        )
        XCTAssertFalse(revealedRace.isBlindMasked)
        XCTAssertEqual(revealedRace.displayLaneLabel(for: laneA), "Architect (gpt-5.4)")
        XCTAssertEqual(revealedRace.displayLaneModelSummary(for: laneA), "codex-acp · gpt-5.4 · high")
        XCTAssertEqual(revealedRace.displayLaneBranch(for: laneA), "race/codex-gpt54")

        // Forward-compatible unknown enums decode cleanly without throwing
        let futureRace = decoded.races[1]
        XCTAssertEqual(futureRace.isolationMode, .unknown("overlay_fs_v2"))
        XCTAssertEqual(futureRace.status, .unknown("paused_by_hub"))
    }

    // MARK: - 2. Exact Hub JSON Decoding for Active L2 Approval Grants

    func testDecodeApprovalGrantsFixtureWithUnknownScopeAndTTL() throws {
        let nowMs: Int64 = 1_800_000_000_000
        let json = """
        {
          "grants": [
            {
              "id": "grant_1",
              "scopeKind": "lane",
              "scopeId": "sess_abc",
              "botId": "bot_1",
              "matchedRule": "git_push_feature",
              "targetScope": "feat/ios-*",
              "grantedBy": "owner",
              "createdAt": 1799999000000,
              "expiresAt": 1800003600000,
              "usageCount": 4
            },
            {
              "id": "grant_2",
              "scopeKind": "tree",
              "scopeId": "root_sess_1",
              "matchedRule": "pnpm_build",
              "targetScope": "*",
              "grantedBy": "owner",
              "createdAt": 1799999000000,
              "expiresAt": null
            },
            {
              "id": "grant_3",
              "scopeKind": "workspace_future",
              "scopeId": "ws_99",
              "matchedRule": "custom_tool",
              "createdAt": 1799990000000,
              "expiresAt": 1799995000000,
              "hitCount": 2
            }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(ApprovalGrantsListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.grants.count, 3)

        let g1 = decoded.grants[0]
        XCTAssertEqual(g1.scopeKind, .lane)
        XCTAssertEqual(g1.matchedRule, "git_push_feature")
        XCTAssertEqual(g1.targetScope, "feat/ios-*")
        XCTAssertEqual(g1.usageCount, 4)
        XCTAssertFalse(g1.isExpired(nowMs: nowMs))
        XCTAssertEqual(g1.remainingSeconds(nowMs: nowMs), 3600)

        let g2 = decoded.grants[1]
        XCTAssertEqual(g2.scopeKind, .tree)
        XCTAssertFalse(g2.isExpired(nowMs: nowMs))
        XCTAssertNil(g2.remainingSeconds(nowMs: nowMs))

        let g3 = decoded.grants[2]
        XCTAssertEqual(g3.scopeKind, .unknown("workspace_future"))
        XCTAssertEqual(g3.targetScope, "*")
        XCTAssertEqual(g3.usageCount, 2)
        XCTAssertTrue(g3.isExpired(nowMs: nowMs))
        XCTAssertEqual(g3.remainingSeconds(nowMs: nowMs), 0)
    }

    // MARK: - 3. Exact Hub JSON Decoding for Drain/Lifecycle & HTTP 409 ACTIVE_SESSIONS_RUNNING

    func testDecodeDrainLifecycleStatusAnd409ActiveSessionsError() throws {
        let drainJson = """
        {
          "ok": true,
          "draining": true,
          "drained": false,
          "reason": "upgrade_to_0.9.5",
          "startedAt": 1798350000000,
          "autoUndrainAt": 1798350600000,
          "activeJobs": [
            {
              "jobId": "job_1",
              "runId": "run_1",
              "sessionId": "sess_a",
              "botId": "bot_1",
              "nodeId": "node_1",
              "state": "running",
              "sessionTitle": "Build Release"
            },
            {
              "jobId": "job_2",
              "runId": "run_2",
              "sessionId": "sess_a",
              "botId": "bot_1",
              "nodeId": "node_1",
              "state": "waiting_approval",
              "sessionTitle": "Build Release"
            },
            {
              "jobId": "job_3",
              "runId": "run_3",
              "sessionId": "sess_b",
              "botId": "bot_2",
              "nodeId": "node_2",
              "state": "running",
              "sessionTitle": null
            }
          ],
          "queuedTurns": 3,
          "waitedMs": 120
        }
        """

        let drain = try JSONDecoder().decode(HubDrainStatus.self, from: Data(drainJson.utf8))
        XCTAssertTrue(drain.draining)
        XCTAssertFalse(drain.drained)
        XCTAssertEqual(drain.reason, "upgrade_to_0.9.5")
        XCTAssertEqual(drain.activeJobs.count, 3)
        XCTAssertEqual(drain.activeSessionCount, 2) // distinct sessions: sess_a + sess_b
        XCTAssertEqual(drain.queuedTurns, 3)

        let lifecycleJson = """
        {
          "ok": true,
          "profile": "oss",
          "currentVersion": "0.9.4",
          "nodes": { "total": 2, "online": 2, "onlineIds": ["n1", "n2"] },
          "operations": [
            {
              "operationId": "lcr_abc123",
              "report": {
                "id": "lcr_abc123",
                "action": "restart",
                "status": "succeeded",
                "fromVersion": "0.9.4",
                "targetRef": "0.9.4",
                "createdAt": 1798340000000,
                "completedAt": 1798340015000
              },
              "statusFile": {
                "operationId": "lcr_abc123",
                "action": "restart",
                "phase": "succeeded",
                "startedAt": 1798340000000,
                "updatedAt": 1798340015000
              }
            }
          ]
        }
        """

        let lifecycle = try JSONDecoder().decode(HubLifecycleStatusResponse.self, from: Data(lifecycleJson.utf8))
        XCTAssertEqual(lifecycle.profile, "oss")
        XCTAssertEqual(lifecycle.currentVersion, "0.9.4")
        XCTAssertEqual(lifecycle.nodes?.online, 2)
        XCTAssertEqual(lifecycle.operations.first?.operationId, "lcr_abc123")

        // HTTP 409 ACTIVE_SESSIONS_RUNNING structured parsing
        let conflictBody = """
        {
          "error": "ACTIVE_SESSIONS_RUNNING",
          "message": "ACTIVE_SESSIONS_RUNNING: Refusing lifecycle restart while 2 active sibling session(s) are running",
          "activeSessions": [
            { "id": "sess_1", "botId": "bot_1", "title": "Deploy", "status": "running" },
            { "id": "sess_2", "botId": "bot_2", "title": null, "status": "awaiting_approval" }
          ]
        }
        """
        let parsedErr = HubMaintenanceError.parseHttpFailure(status: 409, body: Data(conflictBody.utf8))
        guard case .activeSessionsRunning(_, let sessions) = parsedErr else {
            return XCTFail("Expected activeSessionsRunning error, got \(parsedErr)")
        }
        XCTAssertEqual(sessions.count, 2)
        XCTAssertEqual(sessions[0].id, "sess_1")
        XCTAssertEqual(sessions[0].title, "Deploy")
        XCTAssertEqual(sessions[1].status, "awaiting_approval")
    }

    // MARK: - 4. Shared SyncEngine Transport Reuse (0 Throwaway SmartRouters) & Graceful 404 Fallback

    func testSharedSyncEngineTransportReuseGraceful404AndRestart409() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-arena-sync-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let hub = HubProfile(
            id: "hub_arena_test",
            name: "Arena Test Hub",
            profileName: "oss",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8787"],
            relay: nil,
            deviceId: "dev_arena_1",
            deviceFingerprint: String(repeating: "b", count: 64),
            hubFingerprint: nil,
            storagePolicy: .memoryOnly
        )
        try keychain.saveDeviceToken("tok_arena", hubId: hub.id)

        final class Counter: @unchecked Sendable {
            private let lock = NSLock()
            var factoryCalls = 0
            var return404 = false
            func incFactory() { lock.withLock { factoryCalls += 1 } }
            func getFactoryCalls() -> Int { lock.withLock { factoryCalls } }
            func set404(_ v: Bool) { lock.withLock { return404 = v } }
            func is404() -> Bool { lock.withLock { return404 } }
        }
        let counter = Counter()

        let mockTransport = MockArenaTransport { method, path, _ in
            if path.hasPrefix("/api/v1/bootstrap") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"authenticated":true,"latestSyncSeq":1,"networkBoundary":"lan","nodes":[],"bots":[],"sessions":[],"projects":[],"workstreams":[],"inbox":{"generatedAt":1,"pendingApprovals":[],"pendingDecisions":[],"pendingDrafts":[],"pendingTakeovers":[],"pendingTerminalAttention":[],"offlineNodes":[],"failedJobs":[],"actionableCount":0,"totalCount":0}}"#.utf8)
                )
            }
            if counter.is404() {
                return HubHttpResponse(status: 404, headers: [:], body: Data(#"{"error":"NOT_FOUND"}"#.utf8))
            }
            if method == "GET" && path.hasPrefix("/api/v1/races") && !path.contains("/races/") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"races":[{"id":"race_1","title":"Bench","blindMode":true,"status":"running","lanes":[{"laneId":"lane_a","laneIndex":0,"label":"Alpha","blindAlias":"Lane A","botId":"b1","sessionId":"s1","status":"active"}]}]}"#.utf8)
                )
            }
            if method == "GET" && path == "/api/v1/races/race_1" {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"race":{"id":"race_1","title":"Bench","blindMode":true,"status":"running","lanes":[{"laneId":"lane_a","laneIndex":0,"label":"Alpha","blindAlias":"Lane A","botId":"b1","sessionId":"s1","status":"active"}]}}"#.utf8)
                )
            }
            if method == "POST" && path == "/api/v1/races/race_1/reveal" {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"race":{"id":"race_1","title":"Bench","blindMode":true,"blindRevealedAt":1798350100000,"status":"running","lanes":[{"laneId":"lane_a","laneIndex":0,"label":"Alpha","blindAlias":"Lane A","botId":"b1","sessionId":"s1","status":"active"}]}}"#.utf8)
                )
            }
            if method == "POST" && path == "/api/v1/races/race_1/winner" {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"race":{"id":"race_1","title":"Bench","blindMode":true,"blindRevealedAt":1798350100000,"status":"decided","winnerLaneId":"lane_a","lanes":[{"laneId":"lane_a","laneIndex":0,"label":"Alpha","blindAlias":"Lane A","botId":"b1","sessionId":"s1","status":"winner"}]},"archivedSessionIds":[],"cleanedWorktreeIds":[]}"#.utf8)
                )
            }
            if method == "POST" && path == "/api/v1/races/race_1/lanes/lane_a/eliminate" {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"race":{"id":"race_1","title":"Bench","blindMode":true,"status":"completed","lanes":[{"laneId":"lane_a","laneIndex":0,"label":"Alpha","blindAlias":"Lane A","botId":"b1","sessionId":"s1","status":"eliminated"}]},"cancelledActiveRun":true,"cleanedWorktree":false}"#.utf8)
                )
            }
            if method == "GET" && path.hasPrefix("/api/v1/approval-grants") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"grants":[{"id":"g_1","scopeKind":"lane","scopeId":"s1","matchedRule":"git_push","targetScope":"*","grantedBy":"owner","createdAt":1798350000000}]}"#.utf8)
                )
            }
            if method == "DELETE" && path == "/api/v1/approval-grants/g_1" {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"id":"g_1","revoked":true}"#.utf8)
                )
            }
            if method == "GET" && path.hasPrefix("/api/v1/lifecycle/drain") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"draining":false,"drained":true,"reason":null,"startedAt":null,"autoUndrainAt":null,"activeJobs":[],"queuedTurns":0}"#.utf8)
                )
            }
            if method == "POST" && path == "/api/v1/lifecycle/drain" {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"draining":true,"drained":true,"reason":"maint","startedAt":1798350000000,"autoUndrainAt":1798350600000,"activeJobs":[],"queuedTurns":0}"#.utf8)
                )
            }
            if method == "POST" && path == "/api/v1/lifecycle/undrain" {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"draining":false,"resumedQueuedTurns":2}"#.utf8)
                )
            }
            if method == "POST" && path == "/api/v1/lifecycle/restart" {
                return HubHttpResponse(
                    status: 409,
                    headers: [:],
                    body: Data(#"{"error":"ACTIVE_SESSIONS_RUNNING","message":"1 active session","activeSessions":[{"id":"s1","botId":"b1","title":"Work","status":"running"}]}"#.utf8)
                )
            }
            if method == "GET" && path.hasPrefix("/api/v1/lifecycle/status") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"profile":"oss","currentVersion":"0.9.4","operations":[]}"#.utf8)
                )
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data(#"{"ok":true}"#.utf8))
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok_arena",
            identity: nil,
            enablePathMonitor: false,
            directFactory: { _, _, _ in
                counter.incFactory()
                return mockTransport
            }
        )
        let engine = SyncEngine(hub: hub, router: router, cacheStore: cache)
        try await engine.start()

        // 1. All Race / Grants / Lifecycle operations flow through the SINGLE shared transport!
        let races = try await engine.fetchRaces()
        XCTAssertEqual(races.count, 1)
        let revealed = try await engine.revealRace(raceId: "race_1")
        XCTAssertFalse(revealed.isBlindMasked)
        let won = try await engine.pickRaceWinner(raceId: "race_1", laneId: "lane_a", notes: "Cleanest diff")
        XCTAssertEqual(won.race.status, .decided)
        let cancelled = try await engine.cancelRace(raceId: "race_1")
        XCTAssertEqual(cancelled.lanes.first?.status, .eliminated)

        let grants = try await engine.fetchApprovalGrants(sessionId: "s1")
        XCTAssertEqual(grants.count, 1)
        let revokeRes = try await engine.revokeApprovalGrant(grantId: "g_1")
        XCTAssertTrue(revokeRes.revoked)

        let drainStatus = try await engine.fetchHubDrainStatus()
        XCTAssertEqual(drainStatus?.draining, false)
        let entered = try await engine.enterHubDrainMode(reason: "maint")
        XCTAssertTrue(entered.draining)
        let exited = try await engine.exitHubDrainMode()
        XCTAssertEqual(exited.resumedQueuedTurns, 2)
        let lifecycle = try await engine.fetchLifecycleStatus()
        XCTAssertEqual(lifecycle?.currentVersion, "0.9.4")

        // 2. Restart 409 throws structured HubMaintenanceError.activeSessionsRunning
        do {
            _ = try await engine.triggerHubRestart(force: false)
            XCTFail("Expected 409 ACTIVE_SESSIONS_RUNNING")
        } catch HubMaintenanceError.activeSessionsRunning(_, let sessions) {
            XCTAssertEqual(sessions.count, 1)
            XCTAssertEqual(sessions[0].id, "s1")
        }

        // 3. Graceful HTTP 404 degradation for older Hubs (returns [] / nil cleanly without throwing)
        counter.set404(true)
        let oldRaces = try await engine.fetchRaces()
        XCTAssertTrue(oldRaces.isEmpty)
        let oldGrants = try await engine.fetchApprovalGrants()
        XCTAssertTrue(oldGrants.isEmpty)
        let oldDrain = try await engine.fetchHubDrainStatus()
        XCTAssertNil(oldDrain)
        let oldLifecycle = try await engine.fetchLifecycleStatus()
        XCTAssertNil(oldLifecycle)

        // 4. Verify ZERO throwaway SmartRouter / transport instances were created!
        XCTAssertEqual(counter.getFactoryCalls(), 1, "All requests MUST reuse SyncEngine's single shared transport")
        XCTAssertTrue(mockTransport.recordedRequests.contains(where: { $0.method == "POST" && $0.path == "/api/v1/races/race_1/lanes/lane_a/eliminate" }))
        XCTAssertTrue(mockTransport.recordedRequests.contains(where: { $0.method == "DELETE" && $0.path == "/api/v1/approval-grants/g_1" }))

        await engine.stop()
    }

    // MARK: - 5. BiometricGuard Strictly Gates Destructive Hub Maintenance Actions

    @MainActor
    func testBiometricGuardBlocksDrainAndRestartWhenCancelled() async {
        let rejectingGuard = BiometricGuard { _ in .cancelled }
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: EncryptedCacheStore(keychain: keychain),
            biometricGuard: rejectingGuard,
            userDefaults: UserDefaults(suiteName: "org.nous.ios.test.bio.\(UUID().uuidString)") ?? .standard
        )
        store.loadShowcaseState(
            hubs: [],
            activeHubId: nil,
            connectionStatus: ConnectionStatus(badge: .directLan),
            snapshot: CachedHubSnapshot(),
            eventsBySessionId: [:]
        )

        do {
            _ = try await store.enterHubDrainMode(reason: "test")
            XCTFail("Drain Mode MUST abort when BiometricGuard cancels")
        } catch HubMaintenanceError.biometricRejected {
            // expected
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        do {
            _ = try await store.triggerHubRestart(force: false)
            XCTFail("Safe Restart MUST abort when BiometricGuard cancels")
        } catch HubMaintenanceError.biometricRejected {
            // expected
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    // MARK: - 6. Canonical 4-Mode SessionPermissionMode & ApprovalDecision Coercion

    func testCanonicalSessionPermissionModeAndLegacyBackCompatDecoding() throws {
        XCTAssertEqual(SessionPermissionMode.defaultOwnerMode, .fullAccess)
        XCTAssertEqual(
            SessionPermissionMode.allCases,
            [.fullAccess, .autoEdit, .ask, .readOnly]
        )

        // Legacy Bot JSON without explicit permissionMode
        let botL0Json = """
        {"id":"b_l0","name":"GuestBot","slug":"guest","permissionPolicy":"L0"}
        """
        let botL0 = try JSONDecoder().decode(BotSummary.self, from: Data(botL0Json.utf8))
        XCTAssertEqual(botL0.permissionMode, "read_only")
        XCTAssertEqual(botL0.effectivePermissionMode, .readOnly)

        let botStrictJson = """
        {"id":"b_ask","name":"AskBot","slug":"ask","permissionPolicy":"L1","acpPermissionPolicy":"strict_ask"}
        """
        let botStrict = try JSONDecoder().decode(BotSummary.self, from: Data(botStrictJson.utf8))
        XCTAssertEqual(botStrict.permissionMode, "ask")
        XCTAssertEqual(botStrict.effectivePermissionMode, .ask)

        let botDefaultJson = """
        {"id":"b_def","name":"OwnerBot","slug":"owner","permissionPolicy":"L1"}
        """
        let botDefault = try JSONDecoder().decode(BotSummary.self, from: Data(botDefaultJson.utf8))
        XCTAssertEqual(botDefault.permissionMode, "full_access")
        XCTAssertEqual(botDefault.effectivePermissionMode, .fullAccess)

        let botExplicitJson = """
        {"id":"b_ae","name":"EditBot","slug":"edit","permissionMode":"auto_edit","permissionPolicy":"L1"}
        """
        let botExplicit = try JSONDecoder().decode(BotSummary.self, from: Data(botExplicitJson.utf8))
        XCTAssertEqual(botExplicit.permissionMode, "auto_edit")
        XCTAssertEqual(botExplicit.effectivePermissionMode, .autoEdit)

        // SessionSummary decoding: explicit mode, legacy fallback, bot inheritance, and ownerLockedReadonly clamp
        let sessInheritJson = """
        {"id":"s1","botId":"b_ae","nodeId":"n1","provider":"codex-acp","model":"gpt-5.4"}
        """
        let sessInherit = try JSONDecoder().decode(SessionSummary.self, from: Data(sessInheritJson.utf8))
        XCTAssertNil(sessInherit.permissionMode)
        XCTAssertEqual(sessInherit.effectivePermissionMode(bot: botExplicit), .autoEdit)
        XCTAssertEqual(sessInherit.effectivePermissionMode(bot: nil), .fullAccess)

        let sessLegacyAskJson = """
        {"id":"s2","botId":"b_def","nodeId":"n1","provider":"codex-acp","model":"gpt-5.4","acpPermissionPolicy":"strict_ask"}
        """
        let sessLegacyAsk = try JSONDecoder().decode(SessionSummary.self, from: Data(sessLegacyAskJson.utf8))
        XCTAssertEqual(sessLegacyAsk.permissionMode, "ask")
        XCTAssertEqual(sessLegacyAsk.effectivePermissionMode(bot: botDefault), .ask)

        let sessLockedJson = """
        {"id":"s3","botId":"b_def","nodeId":"n1","provider":"codex-acp","model":"gpt-5.4","permissionMode":"full_access","ownerLockedReadonly":true}
        """
        let sessLocked = try JSONDecoder().decode(SessionSummary.self, from: Data(sessLockedJson.utf8))
        XCTAssertEqual(sessLocked.permissionMode, "read_only")
        XCTAssertEqual(sessLocked.effectivePermissionMode(bot: botDefault), .readOnly)

        // ApprovalDecision: canonical 3 cases + backward-compatible decoding of legacy "allow_tree" -> .allowSession
        XCTAssertEqual(ApprovalDecision.allCases, [.allowOnce, .allowSession, .reject])
        let decodedTree = try JSONDecoder().decode(ApprovalDecision.self, from: Data(#""allow_tree""#.utf8))
        XCTAssertEqual(decodedTree, .allowSession)
        let decodedOnce = try JSONDecoder().decode(ApprovalDecision.self, from: Data(#""allow_once""#.utf8))
        XCTAssertEqual(decodedOnce, .allowOnce)
        let decodedReject = try JSONDecoder().decode(ApprovalDecision.self, from: Data(#""reject""#.utf8))
        XCTAssertEqual(decodedReject, .reject)
    }

    func testSyncEngineUpdateSessionPermissionModeSendsCanonicalPatch() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-perm-sync-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let hub = HubProfile(
            id: "hub_perm_patch",
            name: "Perm Hub",
            profileName: "oss",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_perm",
            deviceFingerprint: String(repeating: "e", count: 64),
            hubFingerprint: nil,
            storagePolicy: .memoryOnly
        )
        try keychain.saveDeviceToken("tok_perm", hubId: hub.id)

        let mockTransport = MockArenaTransport { method, path, _ in
            if path.hasPrefix("/api/v1/bootstrap") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"authenticated":true,"latestSyncSeq":1,"networkBoundary":"lan","nodes":[],"bots":[],"sessions":[{"id":"s1","botId":"b1","nodeId":"n1","provider":"codex-acp","model":"gpt-5.4","permissionMode":"full_access","archived":false,"pinned":false,"createdAt":1,"updatedAt":1}],"projects":[],"workstreams":[],"inbox":{"generatedAt":1,"pendingApprovals":[],"pendingDecisions":[],"pendingDrafts":[],"pendingTakeovers":[],"pendingTerminalAttention":[],"offlineNodes":[],"failedJobs":[],"actionableCount":0,"totalCount":0}}"#.utf8)
                )
            }
            if method == "PATCH" && path == "/api/v1/sessions/s1" {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"session":{"id":"s1","botId":"b1","nodeId":"n1","provider":"codex-acp","model":"gpt-5.4","permissionMode":"auto_edit","archived":false,"pinned":false,"createdAt":1,"updatedAt":2}}"#.utf8)
                )
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data(#"{"ok":true}"#.utf8))
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok_perm",
            identity: nil,
            enablePathMonitor: false,
            directFactory: { _, _, _ in mockTransport }
        )
        let engine = SyncEngine(hub: hub, router: router, cacheStore: cache)
        try await engine.start()

        let updated = try await engine.updateSession(sessionId: "s1", permissionMode: SessionPermissionMode.autoEdit.rawValue)
        XCTAssertEqual(updated.permissionMode, "auto_edit")
        XCTAssertEqual(updated.effectivePermissionMode(), SessionPermissionMode.autoEdit)
        let patchReq = mockTransport.recordedRequests.first(where: { $0.method == "PATCH" && $0.path == "/api/v1/sessions/s1" })
        XCTAssertNotNil(patchReq)
        if let bodyData = patchReq?.bodyText.data(using: .utf8),
           let jsonObj = try JSONSerialization.jsonObject(with: bodyData) as? [String: Any] {
            XCTAssertEqual(jsonObj["permissionMode"] as? String, "auto_edit")
        } else {
            XCTFail("Expected JSON body containing permissionMode")
        }

        await engine.stop()
    }
}
