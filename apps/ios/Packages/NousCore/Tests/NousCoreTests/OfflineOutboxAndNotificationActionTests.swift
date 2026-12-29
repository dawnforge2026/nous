import Foundation
import XCTest
@testable import NousCore

private struct CapturedOutboxRequest: Sendable, Equatable {
    let method: String
    let path: String
    let idempotencyKey: String?
    let bodyText: String
}

private final class OutboxMockTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge
    let endpointDescription: String

    private let lock = NSLock()
    private var _captured: [CapturedOutboxRequest] = []
    private var _failMutations = false
    private let handler: (@Sendable (String, String, [String: String], Data?) async throws -> HubHttpResponse)?

    init(
        kind: ConnectionBadge = .directLan,
        endpoint: String = "http://127.0.0.1:8799",
        handler: (@Sendable (String, String, [String: String], Data?) async throws -> HubHttpResponse)? = nil
    ) {
        self.transportKind = kind
        self.endpointDescription = endpoint
        self.handler = handler
    }

    var capturedRequests: [CapturedOutboxRequest] {
        lock.lock()
        defer { lock.unlock() }
        return _captured
    }

    var failMutations: Bool {
        get {
            lock.lock()
            defer { lock.unlock() }
            return _failMutations
        }
        set {
            lock.lock()
            defer { lock.unlock() }
            _failMutations = newValue
        }
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let lowerHeaders = Dictionary(
            headers.map { ($0.key.lowercased(), $0.value) },
            uniquingKeysWith: { _, newer in newer }
        )
        let bodyText = body.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        if method != "GET" {
            let shouldFail: Bool = lock.withLock {
                _captured.append(CapturedOutboxRequest(
                    method: method,
                    path: path,
                    idempotencyKey: lowerHeaders["idempotency-key"],
                    bodyText: bodyText
                ))
                return _failMutations
            }
            if shouldFail {
                throw HubTransportError.disconnected("simulated transient drop")
            }
        }

        if let handler {
            return try await handler(method, path, lowerHeaders, body)
        }

        if path.contains("/bootstrap") {
            let boot = """
            {"authenticated":true,"latestSyncSeq":10,"nodes":[],"bots":[],"sessions":[],"projects":[],"workstreams":[],"inbox":{"generatedAt":1,"pendingApprovals":[],"pendingDecisions":[],"pendingDrafts":[],"pendingTakeovers":[],"pendingTerminalAttention":[],"offlineNodes":[],"failedJobs":[],"totalCount":0}}
            """.data(using: .utf8)!
            return HubHttpResponse(status: 200, headers: [:], body: boot)
        }
        if path.contains("/sync/delta") {
            let delta = """
            {"reset":false,"latestSyncSeq":10,"hasMore":false,"upserts":{"bots":[],"nodes":[],"sessions":[],"workstreams":[]},"deletes":[],"inbox":null}
            """.data(using: .utf8)!
            return HubHttpResponse(status: 200, headers: [:], body: delta)
        }
        if path.contains("/turns") {
            let res = """
            {"deduplicated":false,"sessionId":"sess_1","rolledOverFrom":null,"runId":"run_1","jobId":"job_1","turnIndex":1,"generation":1}
            """.data(using: .utf8)!
            return HubHttpResponse(status: 200, headers: [:], body: res)
        }
        return HubHttpResponse(status: 200, headers: [:], body: #"{"ok":true}"#.data(using: .utf8)!)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        UiEventStreamHandle(updateSubscription: { _, _ in }, close: {})
    }

    func uploadArtifact(data: Data, mimeType: String, sessionId: String?, filename: String?) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("mock")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int {
        5
    }

    func close() async {}
}

final class OfflineOutboxAndNotificationActionTests: XCTestCase {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-outbox-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: dir)
        }
        return dir
    }

    private func makeHub(id: String = "hub_outbox_1", policy: StoragePolicy = .ephemeralEncrypted) -> HubProfile {
        HubProfile(
            id: id,
            name: "Outbox Test Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8799"],
            relay: nil,
            deviceId: "dev_outbox_01",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: String(repeating: "b", count: 64),
            storagePolicy: policy
        )
    }

    // MARK: - 1. Lock-Screen Interactive Notification Category & Security Invariants

    func testHardL2CategoryNeverRegistersBackgroundApproveAction() throws {
        let hardSpec = try XCTUnwrap(
            NousNotificationProtocol.categorySpec(for: NousNotificationCategoryID.approvalHardL2)
        )
        XCTAssertEqual(hardSpec.actions.count, 1, "NOUS_APPROVAL_HARD_L2 must expose ONLY REVIEW_IN_APP")
        let onlyAction = try XCTUnwrap(hardSpec.actions.first)
        XCTAssertEqual(onlyAction.identifier, NousNotificationActionID.reviewInApp)
        XCTAssertTrue(onlyAction.options.contains(.authenticationRequired))
        XCTAssertTrue(onlyAction.options.contains(.foreground))
        XCTAssertFalse(hardSpec.actions.contains(where: { $0.identifier == NousNotificationActionID.allowOnce }))
        XCTAssertFalse(hardSpec.actions.contains(where: { $0.identifier == NousNotificationActionID.deny }))
        XCTAssertTrue(
            hardSpec.actions.allSatisfy { $0.options.contains(.foreground) && $0.options.contains(.authenticationRequired) },
            "Every action on NOUS_APPROVAL_HARD_L2 MUST require authentication + foreground!"
        )
    }

    func testSoftL2AndDecisionPromptCategorySpecsAndActionParsing() throws {
        // Soft L2 spec
        let softSpec = try XCTUnwrap(
            NousNotificationProtocol.categorySpec(for: NousNotificationCategoryID.approvalSoftL2)
        )
        XCTAssertEqual(softSpec.actions.map(\.identifier), [
            NousNotificationActionID.allowOnce,
            NousNotificationActionID.deny,
        ])
        XCTAssertEqual(softSpec.actions[0].options, [.authenticationRequired])
        XCTAssertFalse(softSpec.actions[0].options.contains(.foreground))
        XCTAssertEqual(softSpec.actions[1].options, [.destructive, .authenticationRequired])
        XCTAssertFalse(softSpec.actions[1].options.contains(.foreground))

        // Decision Prompt spec
        let decSpec = try XCTUnwrap(
            NousNotificationProtocol.categorySpec(for: NousNotificationCategoryID.decisionPrompt)
        )
        XCTAssertEqual(decSpec.actions.map(\.identifier), [
            NousNotificationActionID.quickReply,
            NousNotificationActionID.openOptions,
        ])
        XCTAssertTrue(decSpec.actions[0].isTextInput)
        XCTAssertEqual(decSpec.actions[0].options, [.authenticationRequired])
        XCTAssertFalse(decSpec.actions[1].isTextInput)
        XCTAssertEqual(decSpec.actions[1].options, [.foreground])

        // APNs nested `userInfo["nous"]` payload for Soft L2 ALLOW_ONCE & DENY
        let apnsSoftUserInfo: [AnyHashable: Any] = [
            "aps": ["category": NousNotificationCategoryID.approvalSoftL2],
            "nous": [
                "hub": "hub_1",
                "sessionId": "sess_soft",
                "kind": "approval_req",
                "entityId": "appr_soft_1",
                "approvalId": "appr_soft_1",
                "riskTier": "soft_l2",
                "deepLink": "nous://open?hub=hub_1&session=sess_soft&kind=approval_req&entityId=appr_soft_1",
            ],
        ]
        XCTAssertEqual(
            NousNotificationProtocol.parseAction(
                actionIdentifier: NousNotificationActionID.allowOnce,
                categoryIdentifier: NousNotificationCategoryID.approvalSoftL2,
                userInfo: apnsSoftUserInfo
            ),
            .resolveSoftApproval(
                hubId: "hub_1",
                sessionId: "sess_soft",
                approvalId: "appr_soft_1",
                decision: .allowOnce
            )
        )
        XCTAssertEqual(
            NousNotificationProtocol.parseAction(
                actionIdentifier: NousNotificationActionID.deny,
                categoryIdentifier: NousNotificationCategoryID.approvalSoftL2,
                userInfo: apnsSoftUserInfo
            ),
            .resolveSoftApproval(
                hubId: "hub_1",
                sessionId: "sess_soft",
                approvalId: "appr_soft_1",
                decision: .reject
            )
        )

        // Defensive Hard L2 rejection: even if ALLOW_ONCE is forged with riskTier == "hard_l2"
        // OR missing riskTier OR NOUS_APPROVAL_HARD_L2, it MUST escalate to foreground review!
        let forgedHardUserInfo: [AnyHashable: Any] = [
            "nous": [
                "hub": "hub_1",
                "sessionId": "sess_hard",
                "kind": "approval_req",
                "approvalId": "appr_hard_1",
                "riskTier": "hard_l2",
            ],
        ]
        let forgedAction = NousNotificationProtocol.parseAction(
            actionIdentifier: NousNotificationActionID.allowOnce,
            categoryIdentifier: NousNotificationCategoryID.approvalSoftL2,
            userInfo: forgedHardUserInfo
        )
        if case .openForeground(let hubId, let sid, _, let prefersNeedsYou) = forgedAction {
            XCTAssertEqual(hubId, "hub_1")
            XCTAssertEqual(sid, "sess_hard")
            XCTAssertTrue(prefersNeedsYou)
        } else {
            XCTFail("Hard L2 approval MUST NEVER resolve in background, got \(forgedAction)")
        }

        let missingTierUserInfo: [AnyHashable: Any] = [
            "nous": [
                "hub": "hub_1",
                "sessionId": "sess_unknown",
                "kind": "approval_req",
                "approvalId": "appr_unknown",
            ],
        ]
        let missingTierAction = NousNotificationProtocol.parseAction(
            actionIdentifier: NousNotificationActionID.allowOnce,
            categoryIdentifier: NousNotificationCategoryID.approvalSoftL2,
            userInfo: missingTierUserInfo
        )
        if case .resolveSoftApproval = missingTierAction {
            XCTFail("Missing riskTier MUST fail-safe and refuse background approve")
        }

        // Decision QUICK_REPLY with non-empty text
        let decisionUserInfo: [AnyHashable: Any] = [
            "nous": [
                "hub": "hub_1",
                "sessionId": "sess_dec",
                "kind": "decision_requested",
                "decisionId": "dec_99",
                "deepLink": "nous://open?hub=hub_1&session=sess_dec&kind=decision_requested&entityId=dec_99",
            ],
        ]
        XCTAssertEqual(
            NousNotificationProtocol.parseAction(
                actionIdentifier: NousNotificationActionID.quickReply,
                categoryIdentifier: NousNotificationCategoryID.decisionPrompt,
                userInfo: decisionUserInfo,
                userText: "  Deploy to staging first  "
            ),
            .quickReplyDecision(
                hubId: "hub_1",
                sessionId: "sess_dec",
                decisionId: "dec_99",
                text: "Deploy to staging first"
            )
        )

        // Decision QUICK_REPLY with empty text falls back to opening foreground options
        let emptyReplyAction = NousNotificationProtocol.parseAction(
            actionIdentifier: NousNotificationActionID.quickReply,
            categoryIdentifier: NousNotificationCategoryID.decisionPrompt,
            userInfo: decisionUserInfo,
            userText: "   "
        )
        if case .openForeground(_, let sid, _, let prefersNeedsYou) = emptyReplyAction {
            XCTAssertEqual(sid, "sess_dec")
            XCTAssertTrue(prefersNeedsYou)
        } else {
            XCTFail("Empty quick reply must open foreground options")
        }

        // Dismiss is ignored cleanly
        XCTAssertEqual(
            NousNotificationProtocol.parseAction(
                actionIdentifier: NousNotificationActionID.dismiss,
                categoryIdentifier: NousNotificationCategoryID.decisionPrompt,
                userInfo: decisionUserInfo
            ),
            .ignored
        )
    }

    // MARK: - 2. EncryptedOfflineOutbox AES-GCM Persistence, Cap, MemoryOnly & Wipe

    func testEncryptedOutboxAesGcmPersistenceDeduplicationCapAndWipe() async throws {
        let tmpDir = try makeTempDir()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let outbox = EncryptedOfflineOutbox(baseDirectory: tmpDir, keychain: keychain)
        let hubId = "hub_enc_outbox"

        let canaryPrompt = "TOP_SECRET_OFFLINE_OUTBOX_CANARY_778899"
        let m1 = OfflineQueuedMutation(
            hubId: hubId,
            kind: .sendTurn(sessionId: "sess_1", text: canaryPrompt),
            idempotencyKey: "idem_key_001",
            createdAtMs: 1_000
        )
        let m2 = OfflineQueuedMutation(
            hubId: hubId,
            kind: .answerDecision(sessionId: "sess_1", decisionId: "dec_1", selectedOptionIds: ["opt_a"], customText: "Proceed"),
            idempotencyKey: "idem_key_002",
            createdAtMs: 2_000
        )
        let m3 = OfflineQueuedMutation(
            hubId: hubId,
            kind: .resolveSoftApproval(approvalId: "appr_1", sessionId: "sess_1", decision: .allowOnce),
            idempotencyKey: "idem_key_003",
            createdAtMs: 3_000
        )

        try await outbox.enqueue(m2, policy: .ephemeralEncrypted)
        try await outbox.enqueue(m1, policy: .ephemeralEncrypted)
        try await outbox.enqueue(m3, policy: .ephemeralEncrypted)

        // Duplicate idempotencyKey MUST be ignored
        let dup = OfflineQueuedMutation(
            hubId: hubId,
            kind: .sendTurn(sessionId: "sess_1", text: "Duplicate attempt"),
            idempotencyKey: "idem_key_001",
            createdAtMs: 4_000
        )
        try await outbox.enqueue(dup, policy: .ephemeralEncrypted)

        // Verify AES-GCM encryption at rest & iCloud backup exclusion
        let fileURL = outbox.outboxFileURL(for: hubId)
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path))
        let resVals = try fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(resVals.isExcludedFromBackup, true)

        let rawDisk = try Data(contentsOf: fileURL)
        let rawStr = String(data: rawDisk, encoding: .isoLatin1) ?? ""
        XCTAssertFalse(rawStr.contains(canaryPrompt), "Plaintext prompt MUST NEVER appear in encrypted outbox file")
        XCTAssertFalse(rawStr.contains("idem_key_001"), "Plaintext idempotencyKey MUST NEVER appear in encrypted outbox file")

        // Reload from fresh instance (simulating cold app relaunch) -> exact FIFO order preserved
        let coldOutbox = EncryptedOfflineOutbox(baseDirectory: tmpDir, keychain: keychain)
        let reloaded = try await coldOutbox.list(hubId: hubId, policy: .ephemeralEncrypted)
        XCTAssertEqual(reloaded.map(\.idempotencyKey), ["idem_key_001", "idem_key_002", "idem_key_003"])
        XCTAssertEqual(reloaded[0].kind, m1.kind)
        XCTAssertEqual(reloaded[1].kind, m2.kind)
        XCTAssertEqual(reloaded[2].kind, m3.kind)

        // Cap enforcement at 50 pending items per Hub
        for idx in 4...60 {
            let item = OfflineQueuedMutation(
                hubId: hubId,
                kind: .sendTurn(sessionId: "sess_1", text: "Msg \(idx)"),
                idempotencyKey: "idem_\(idx)",
                createdAtMs: Int64(idx * 1000)
            )
            try await coldOutbox.enqueue(item, policy: .ephemeralEncrypted)
        }
        let capped = try await coldOutbox.list(hubId: hubId, policy: .ephemeralEncrypted)
        XCTAssertEqual(capped.count, EncryptedOfflineOutbox.maxPendingPerHub)
        XCTAssertEqual(capped.last?.idempotencyKey, "idem_60")

        // Wipe permanently erases both RAM and disk file
        try await coldOutbox.wipe(hubId: hubId)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
        let afterWipe = try await coldOutbox.list(hubId: hubId, policy: .ephemeralEncrypted)
        XCTAssertTrue(afterWipe.isEmpty)
    }

    func testMemoryOnlyPolicyGuaranteesZeroDiskWrites() async throws {
        let tmpDir = try makeTempDir()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let outbox = EncryptedOfflineOutbox(baseDirectory: tmpDir, keychain: keychain)
        let hubId = "hub_zero_disk"

        let mutation = OfflineQueuedMutation(
            hubId: hubId,
            kind: .sendTurn(sessionId: "sess_mem", text: "RAM only message"),
            idempotencyKey: "idem_ram_1",
            createdAtMs: 1_000
        )
        try await outbox.enqueue(mutation, policy: .memoryOnly)

        // Zero disk files created
        let fileURL = outbox.outboxFileURL(for: hubId)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: tmpDir.appendingPathComponent("outbox").path))

        // Readable from RAM
        let inRam = try await outbox.list(hubId: hubId, policy: .memoryOnly)
        XCTAssertEqual(inRam.count, 1)
        XCTAssertEqual(inRam.first?.idempotencyKey, "idem_ram_1")

        // Fresh instance sees 0 items (nothing persisted)
        let freshOutbox = EncryptedOfflineOutbox(baseDirectory: tmpDir, keychain: keychain)
        let afterRestart = try await freshOutbox.list(hubId: hubId, policy: .memoryOnly)
        XCTAssertTrue(afterRestart.isEmpty)

        // Switching from ephemeralEncrypted -> memoryOnly deletes prior disk file
        try await outbox.enqueue(mutation, policy: .ephemeralEncrypted)
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path))
        try await outbox.enforceMemoryOnly(hubId: hubId)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
    }

    // MARK: - 3. MultiHubStore Offline Enqueue, FIFO Auto-Flush on Reconnect, Idempotency-Key & Revocation Wipe

    @MainActor
    func testMultiHubStoreQueuesOfflineAutoFlushesFifoWithStableIdempotencyKeyAndWipesOnRevocation() async throws {
        let tmpDir = try makeTempDir()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let outbox = EncryptedOfflineOutbox(baseDirectory: tmpDir, keychain: keychain)
        let suite = "org.nous.tests.outbox.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }

        let hub = makeHub(id: "hub_e2e_outbox", policy: .ephemeralEncrypted)
        let encodedHubs = try JSONEncoder().encode([hub])
        defaults.set(encodedHubs, forKey: "nous.ios.hubs.v1")
        defaults.set(hub.id, forKey: "nous.ios.activeHubId.v1")

        let transport = OutboxMockTransport(kind: .directLan)

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: cache,
            offlineOutbox: outbox,
            userDefaults: defaults,
            syncEngineFactory: { hubProfile, token, identity, delegate in
                let router = SmartRouter(
                    hub: hubProfile,
                    deviceToken: token,
                    identity: identity,
                    enablePathMonitor: false,
                    directFactory: { _, _, _ in transport }
                )
                return SyncEngine(
                    hub: hubProfile,
                    router: router,
                    cacheStore: cache,
                    offlineOutbox: outbox,
                    delegate: delegate
                )
            }
        )

        // Seed snapshot with 1 Soft L2 approval, 1 Hard L2 approval, and 1 Decision
        store.syncEngineDidUpdateSnapshot(CachedHubSnapshot(
            inbox: InboxPayload(
                generatedAt: 1000,
                pendingApprovals: [
                    ApprovalRequest(
                        approvalId: "appr_soft_q",
                        sessionId: "sess_1",
                        toolName: "file_edit",
                        summary: "Edit README",
                        denyAllowSession: false,
                        riskTier: .softL2,
                        createdAt: 1000
                    ),
                    ApprovalRequest(
                        approvalId: "appr_hard_q",
                        sessionId: "sess_1",
                        toolName: "git_push_force",
                        summary: "Force push",
                        denyAllowSession: true,
                        riskTier: .hardL2,
                        createdAt: 1001
                    ),
                ],
                pendingDecisions: [
                    DecisionRequest(
                        id: "dec_q",
                        sessionId: "sess_1",
                        botId: "bot_1",
                        title: "Release",
                        question: "Ship now?",
                        options: [],
                        createdAt: 1002
                    ),
                ],
                pendingTakeovers: [],
                pendingTerminalAttention: [],
                failedJobs: []
            )
        ))

        // While offline (`connectionStatus.badge == .offline`):
        XCTAssertEqual(store.connectionStatus.badge, .offline)

        // 1. Hard L2 MUST BE REFUSED by resolveApprovalById (even offline!)
        let hardRefused = await store.resolveApprovalById(
            approvalId: "appr_hard_q",
            sessionId: "sess_1",
            decision: .allowOnce,
            riskTier: "hard_l2"
        )
        XCTAssertFalse(hardRefused, "Hard L2 MUST NEVER be accepted by resolveApprovalById")
        let spoofedSoftRefused = await store.resolveApprovalById(
            approvalId: "appr_hard_q",
            sessionId: "sess_1",
            decision: .allowOnce,
            riskTier: "soft_l2"
        )
        XCTAssertFalse(spoofedSoftRefused, "Cached Hard L2 approval MUST refuse even if riskTier claims soft_l2")

        // 2. Enqueue 3 offline mutations: turn -> decision quick-reply -> soft L2 approval
        let queuedTurn = await store.sendTurnOrSteer(sessionId: "sess_1", text: "Offline message #1")
        XCTAssertTrue(queuedTurn)
        let queuedDecision = await store.answerDecisionById(
            decisionId: "dec_q",
            sessionId: "sess_1",
            customText: "Ship staging"
        )
        XCTAssertTrue(queuedDecision)
        let queuedSoftApproval = await store.resolveApprovalById(
            approvalId: "appr_soft_q",
            sessionId: "sess_1",
            decision: .allowOnce,
            riskTier: "soft_l2"
        )
        XCTAssertTrue(queuedSoftApproval)

        // Verify all 3 are queued FIFO with unique Idempotency-Keys
        XCTAssertEqual(store.pendingOfflineMutations.count, 3)
        let expectedKeys = store.pendingOfflineMutations.map(\.idempotencyKey)
        XCTAssertEqual(Set(expectedKeys).count, 3)

        // 3. Connect while transport drops mutations -> verifies failure tracking & Idempotency-Key stability on retry!
        transport.failMutations = true
        await store.connectActiveHub(force: true)
        XCTAssertEqual(store.connectionStatus.badge, .directLan)
        // First mutation attempted once (with 1 internal withTransportRetry on .disconnected) and failed;
        // FIFO stopped without attempting #2 or #3!
        XCTAssertEqual(store.pendingOfflineMutations.count, 3)
        XCTAssertEqual(store.pendingOfflineMutations[0].attempts, 1)
        XCTAssertNotNil(store.pendingOfflineMutations[0].lastError)
        let failedAttemptsCount = transport.capturedRequests.count
        XCTAssertGreaterThanOrEqual(failedAttemptsCount, 1)
        XCTAssertTrue(
            transport.capturedRequests.allSatisfy { $0.idempotencyKey == expectedKeys[0] },
            "All retries of mutation #1 MUST reuse the exact same Idempotency-Key"
        )

        // 4. Simulate reconnect transition `.offline -> .directLan` with healthy transport -> auto-flushes FIFO!
        transport.failMutations = false
        store.syncEngineDidUpdateConnection(ConnectionStatus(badge: .offline))
        store.syncEngineDidUpdateConnection(ConnectionStatus(badge: .directLan, rttMs: 6))

        // Wait briefly for the MainActor auto-flush Task triggered by `.offline -> .directLan`
        for _ in 0..<50 {
            if store.pendingOfflineMutations.isEmpty { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        XCTAssertTrue(store.pendingOfflineMutations.isEmpty, "Auto-flush on .offline -> .directLan must drain all 3 mutations")
        let captured = transport.capturedRequests
        let replayed = Array(captured.dropFirst(failedAttemptsCount))
        XCTAssertEqual(replayed.count, 3)
        XCTAssertEqual(replayed[0].path, "/api/v1/sessions/sess_1/turns")
        XCTAssertEqual(replayed[0].idempotencyKey, expectedKeys[0], "Retry MUST reuse the exact same Idempotency-Key!")
        XCTAssertEqual(replayed[1].path, "/api/v1/decisions/dec_q/answer")
        XCTAssertEqual(replayed[1].idempotencyKey, expectedKeys[1])
        XCTAssertEqual(replayed[2].path, "/api/v1/approvals/appr_soft_q/resolve")
        XCTAssertEqual(replayed[2].idempotencyKey, expectedKeys[2])

        // 5. Enqueue while offline again, test cancelOfflineMutation + revocation self-destruct wipe!
        store.syncEngineDidUpdateConnection(ConnectionStatus(badge: .offline))
        _ = await store.sendTurnOrSteer(sessionId: "sess_1", text: "To be cancelled")
        _ = await store.sendTurnOrSteer(sessionId: "sess_1", text: "To be wiped on revoke")
        XCTAssertEqual(store.pendingOfflineMutations.count, 2)

        let cancelId = store.pendingOfflineMutations[0].id
        await store.cancelOfflineMutation(id: cancelId)
        XCTAssertEqual(store.pendingOfflineMutations.count, 1)
        let outboxFile = outbox.outboxFileURL(for: hub.id)
        XCTAssertTrue(FileManager.default.fileExists(atPath: outboxFile.path))

        // Trigger revocation self-destruct -> wipes outbox disk file AND clears RAM state!
        store.syncEngineDidSelfDestruct(hubId: hub.id, reason: "DEVICE_REVOKED")
        for _ in 0..<30 {
            if !FileManager.default.fileExists(atPath: outboxFile.path) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertTrue(store.pendingOfflineMutations.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: outboxFile.path), "Revocation self-destruct MUST wipe encrypted outbox file")

        await store.disconnectActiveHub()
    }
}
