import Foundation
import XCTest
@testable import NousCore

private actor QueueMockHubTransport: HubTransport {
    struct RecordedRequest: Sendable, Equatable {
        let method: String
        let path: String
        let bodyText: String?
    }

    nonisolated let transportKind: ConnectionBadge = .directLan
    nonisolated let endpointDescription: String = "http://127.0.0.1:8788"
    private(set) var requests: [RecordedRequest] = []
    private var handler: @Sendable (String, String, Data?) async throws -> HubHttpResponse

    init(handler: @escaping @Sendable (String, String, Data?) async throws -> HubHttpResponse) {
        self.handler = handler
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int {
        2
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        requests.append(RecordedRequest(
            method: method,
            path: path,
            bodyText: body.flatMap { String(data: $0, encoding: .utf8) }
        ))
        return try await handler(method, path, body)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        UiEventStreamHandle(
            updateSubscription: { _, _ in },
            close: {}
        )
    }

    func uploadArtifact(
        data: Data,
        mimeType: String,
        sessionId: String?,
        filename: String?
    ) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("unused in test")
    }

    func recordedRequests() -> [RecordedRequest] {
        requests
    }

    func close() async {}
}

final class SessionQueueAndBatchTriageTests: XCTestCase {
    private func makeTestHub() -> HubProfile {
        HubProfile(
            id: "hub_queue_test",
            name: "Queue Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_queue",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: String(repeating: "b", count: 64)
        )
    }

    // MARK: - 1. Follow-Up Prompt Queue REST Client Tests

    func testSessionQueueClientFetchEnqueueDeletePromoteAndResume() async throws {
        let sessionId = "sess_queue_01"
        let item1 = QueuedTurnItem(
            id: "q_1",
            sessionId: sessionId,
            position: 0,
            userPrompt: "Run swift test after refactor",
            status: .queued,
            createdAt: 1_750_000_000_000,
            updatedAt: 1_750_000_000_000
        )
        let item2 = QueuedTurnItem(
            id: "q_2",
            sessionId: sessionId,
            position: 1,
            userPrompt: "Verify Dark Mode contrast",
            status: .queued,
            createdAt: 1_750_000_001_000,
            updatedAt: 1_750_000_001_000
        )

        let transport = QueueMockHubTransport { method, path, _ in
            let encoder = JSONEncoder()
            switch (method, path) {
            case ("GET", "/api/v1/sessions/\(sessionId)/queue"):
                let state = SessionQueueState(sessionId: sessionId, paused: false, pauseReason: nil, items: [item1])
                let data = try encoder.encode(SessionQueueResponse(queue: state))
                return HubHttpResponse(status: 200, headers: [:], body: data)

            case ("POST", "/api/v1/sessions/\(sessionId)/queue"):
                let state = SessionQueueState(sessionId: sessionId, paused: false, pauseReason: nil, items: [item1, item2])
                let data = try encoder.encode(EnqueueSessionTurnResponse(item: item2, queue: state, dispatched: false))
                return HubHttpResponse(status: 201, headers: [:], body: data)

            case ("DELETE", "/api/v1/sessions/\(sessionId)/queue/q_1"):
                let state = SessionQueueState(sessionId: sessionId, paused: false, pauseReason: nil, items: [item2])
                let data = try encoder.encode(RemoveQueuedTurnResponse(ok: true, removed: true, queue: state))
                return HubHttpResponse(status: 200, headers: [:], body: data)

            case ("POST", "/api/v1/sessions/\(sessionId)/queue/q_2/promote-steer"):
                let state = SessionQueueState(sessionId: sessionId, paused: false, pauseReason: nil, items: [])
                let res = PromoteQueuedTurnToSteerResponse(
                    ok: true,
                    delivered: true,
                    runId: "run_99",
                    steerId: "str_123",
                    mode: "live_steer",
                    promotedItem: item2,
                    queue: state
                )
                let data = try encoder.encode(res)
                return HubHttpResponse(status: 200, headers: [:], body: data)

            case ("POST", "/api/v1/sessions/\(sessionId)/queue/resume"):
                let state = SessionQueueState(sessionId: sessionId, paused: false, pauseReason: nil, items: [])
                let data = try encoder.encode(ResumeSessionQueueResponse(ok: true, dispatched: true, queue: state))
                return HubHttpResponse(status: 200, headers: [:], body: data)

            default:
                return HubHttpResponse(status: 404, headers: [:], body: Data("{\"error\":\"NOT_FOUND\"}".utf8))
            }
        }

        let hub = makeTestHub()
        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: NousIdentity(),
            enablePathMonitor: false,
            directFactory: { _, _, _ in transport }
        )
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: EncryptedCacheStore(keychain: keychain)
        )

        // 1. Fetch
        let fetched = try await engine.fetchSessionQueue(sessionId: sessionId)
        XCTAssertEqual(fetched?.items.map(\.id), ["q_1"])
        XCTAssertEqual(fetched?.paused, false)

        // 2. Enqueue
        let enqueued = try await engine.enqueueSessionTurn(
            sessionId: sessionId,
            userPrompt: "Verify Dark Mode contrast",
            dispatchIfIdle: true
        )
        XCTAssertEqual(enqueued.item.id, "q_2")
        XCTAssertEqual(enqueued.queue.items.count, 2)
        XCTAssertFalse(enqueued.dispatched)

        // 3. Delete
        let deleted = try await engine.deleteQueuedTurn(sessionId: sessionId, itemId: "q_1")
        XCTAssertTrue(deleted.removed)
        XCTAssertEqual(deleted.queue.items.map(\.id), ["q_2"])

        // 4. Promote to steer
        let promoted = try await engine.promoteQueuedTurnToSteer(sessionId: sessionId, itemId: "q_2")
        XCTAssertTrue(promoted.ok)
        XCTAssertTrue(promoted.delivered)
        XCTAssertEqual(promoted.promotedItem?.id, "q_2")
        XCTAssertTrue(promoted.queue.items.isEmpty)

        // 5. Resume
        let resumed = try await engine.resumeSessionQueue(sessionId: sessionId)
        XCTAssertTrue(resumed.ok)
        XCTAssertTrue(resumed.dispatched)

        // 6. Graceful 404 on older Hubs
        let missing = try await engine.fetchSessionQueue(sessionId: "sess_legacy_404")
        XCTAssertNil(missing)

        let recorded = await transport.recordedRequests()
        XCTAssertEqual(recorded.map(\.method), ["GET", "POST", "DELETE", "POST", "POST", "GET"])
    }

    @MainActor
    func testMultiHubStoreFollowUpQueueShowcaseLifecycleAndWsUpdate() async {
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let suite = "org.nous.tests.queue.store.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: EncryptedCacheStore(keychain: keychain),
            userDefaults: defaults
        )
        let hub = makeTestHub()
        let session = SessionSummary(
            id: "sess_run_1",
            botId: "bot_1",
            nodeId: "node_1",
            title: "Active Session",
            provider: "codex-acp",
            model: "gpt-5.4",
            status: "running"
        )
        store.loadShowcaseState(
            hubs: [hub],
            activeHubId: hub.id,
            connectionStatus: ConnectionStatus(badge: .directLan, rttMs: 3),
            snapshot: CachedHubSnapshot(sessions: [session], inbox: .empty),
            eventsBySessionId: ["sess_run_1": []],
            selectedSessionId: "sess_run_1"
        )

        // Enqueue 2 prompts
        let ok1 = await store.enqueueSessionTurn(sessionId: "sess_run_1", userPrompt: "First follow-up")
        let ok2 = await store.enqueueSessionTurn(sessionId: "sess_run_1", userPrompt: "Second follow-up")
        XCTAssertTrue(ok1)
        XCTAssertTrue(ok2)
        XCTAssertEqual(store.sessionQueue(for: "sess_run_1").items.count, 2)

        // Delete first item
        let firstId = store.sessionQueue(for: "sess_run_1").items[0].id
        let delOk = await store.deleteQueuedTurn(sessionId: "sess_run_1", itemId: firstId)
        XCTAssertTrue(delOk)
        XCTAssertEqual(store.sessionQueue(for: "sess_run_1").items.map(\.userPrompt), ["Second follow-up"])

        // Promote remaining item to live steer
        let secondId = store.sessionQueue(for: "sess_run_1").items[0].id
        let promoteOk = await store.promoteQueuedTurnToSteer(sessionId: "sess_run_1", itemId: secondId)
        XCTAssertTrue(promoteOk)
        XCTAssertTrue(store.sessionQueue(for: "sess_run_1").items.isEmpty)
        XCTAssertEqual(store.activeSessionEvents.last?.kind, "user_steer")
        XCTAssertEqual(store.activeSessionEvents.last?.textContent, "Second follow-up")

        // Live WS session_queue_updated replaces queue state cleanly
        let pushedQueue = SessionQueueState(
            sessionId: "sess_run_1",
            paused: true,
            pauseReason: "turn_cancelled",
            items: [
                QueuedTurnItem(id: "ws_1", sessionId: "sess_run_1", position: 0, userPrompt: "From WS"),
            ]
        )
        store.syncEngineDidReceiveSessionQueueUpdated(pushedQueue)
        XCTAssertEqual(store.sessionQueue(for: "sess_run_1"), pushedQueue)
    }

    // MARK: - 2. Soft L2 Batch Approval Strictly Excludes Hard L2

    func testBatchTriageHelperStrictlyExcludesHardL2AndDenyAllowSession() {
        let nowMs: Int64 = 1_750_000_000_000
        let hardL2 = ApprovalRequest(
            approvalId: "appr_hard",
            sessionId: "sess_1",
            toolName: "shell_exec",
            summary: "rm -rf /var/tmp/x",
            denyAllowSession: true,
            riskTier: .hardL2,
            createdAt: nowMs - 1_000,
            expiresAt: nowMs + 60_000
        )
        let hardViaFlagOnly = ApprovalRequest(
            approvalId: "appr_deny_flag",
            sessionId: "sess_1",
            toolName: "shell_exec",
            summary: "Sensitive secret write",
            denyAllowSession: true,
            riskTier: .softL2,
            createdAt: nowMs - 1_000,
            expiresAt: nowMs + 60_000
        )
        let expiredSoft = ApprovalRequest(
            approvalId: "appr_soft_expired",
            sessionId: "sess_1",
            toolName: "git_push",
            summary: "Expired routine push",
            denyAllowSession: false,
            riskTier: .softL2,
            createdAt: nowMs - 120_000,
            expiresAt: nowMs - 1_000
        )
        let soft1 = ApprovalRequest(
            approvalId: "appr_soft_1",
            sessionId: "sess_1",
            toolName: "git_push",
            summary: "Push branch",
            denyAllowSession: false,
            riskTier: .softL2,
            createdAt: nowMs - 5_000,
            expiresAt: nowMs + 60_000
        )
        let soft2 = ApprovalRequest(
            approvalId: "appr_soft_2",
            sessionId: "sess_1",
            toolName: "gh_pr_comment",
            summary: "Post PR comment",
            denyAllowSession: false,
            riskTier: .softL2,
            createdAt: nowMs - 3_000,
            expiresAt: nowMs + 60_000
        )

        // 1 Hard L2 + 1 Soft L2 -> NOT eligible for batch approve (need >= 2 routine Soft L2)
        XCTAssertFalse(ApprovalBatchTriageHelper.canShowBatchApprove(approvals: [hardL2, soft1], nowMs: nowMs))

        // Mixed list -> strictly returns ONLY the 2 non-expired routine Soft L2 items
        let eligible = ApprovalBatchTriageHelper.eligibleRoutineApprovals(
            from: [hardL2, hardViaFlagOnly, expiredSoft, soft1, soft2],
            nowMs: nowMs
        )
        XCTAssertEqual(eligible.map(\.approvalId), ["appr_soft_1", "appr_soft_2"])
        XCTAssertTrue(ApprovalBatchTriageHelper.canShowBatchApprove(
            approvals: [hardL2, hardViaFlagOnly, expiredSoft, soft1, soft2],
            nowMs: nowMs
        ))
    }

    @MainActor
    func testMultiHubStoreBatchApproveLeavesHardL2Untouched() async {
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let suite = "org.nous.tests.batch.approve.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: EncryptedCacheStore(keychain: keychain),
            userDefaults: defaults
        )
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let hard = ApprovalRequest(
            approvalId: "appr_hard_keep",
            sessionId: "sess_1",
            toolName: "shell_exec",
            summary: "Dangerous production command",
            denyAllowSession: true,
            riskTier: .hardL2,
            createdAt: nowMs,
            expiresAt: nowMs + 120_000
        )
        let softA = ApprovalRequest(
            approvalId: "appr_soft_a",
            sessionId: "sess_1",
            toolName: "git_push",
            summary: "Push feature branch",
            denyAllowSession: false,
            riskTier: .softL2,
            createdAt: nowMs,
            expiresAt: nowMs + 120_000
        )
        let softB = ApprovalRequest(
            approvalId: "appr_soft_b",
            sessionId: "sess_1",
            toolName: "gh_pr_comment",
            summary: "Comment on PR",
            denyAllowSession: false,
            riskTier: .softL2,
            createdAt: nowMs,
            expiresAt: nowMs + 120_000
        )

        let hub = makeTestHub()
        store.loadShowcaseState(
            hubs: [hub],
            activeHubId: hub.id,
            connectionStatus: ConnectionStatus(badge: .directLan, rttMs: 4),
            snapshot: CachedHubSnapshot(
                inbox: InboxPayload(
                    generatedAt: nowMs,
                    pendingApprovals: [hard, softA, softB],
                    pendingDecisions: [],
                    pendingDrafts: [],
                    pendingTakeovers: [],
                    pendingTerminalAttention: [],
                    offlineNodes: [],
                    failedJobs: []
                )
            ),
            eventsBySessionId: [:]
        )

        // Even if caller passes ALL pending approvals (including Hard L2), ONLY the 2 Soft L2 items are approved
        let approvedCount = await store.batchApproveRoutineApprovals(store.snapshot.inbox.pendingApprovals)
        XCTAssertEqual(approvedCount, 2)
        XCTAssertEqual(store.snapshot.inbox.pendingApprovals.map(\.approvalId), ["appr_hard_keep"])
    }
}
