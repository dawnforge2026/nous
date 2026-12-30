import Foundation
import XCTest
@testable import NousCore

// MARK: - Programmable Mock Transport for SyncEngine & Hot-Switch Tests

private final class ProgrammableHubTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge
    let endpointDescription: String

    private let lock = NSLock()
    private var _requestHandler: @Sendable (String, String, Data?) async throws -> HubHttpResponse
    private var _wsOpenCount = 0
    private var _closeCount = 0
    private var _onFrame: (@Sendable (UiWsFrame) -> Void)?
    private var _onClose: (@Sendable (Int, String) -> Void)?
    private var _shouldFailPing = false

    init(
        kind: ConnectionBadge,
        endpoint: String,
        shouldFailPing: Bool = false,
        requestHandler: @escaping @Sendable (String, String, Data?) async throws -> HubHttpResponse
    ) {
        self.transportKind = kind
        self.endpointDescription = endpoint
        self._shouldFailPing = shouldFailPing
        self._requestHandler = requestHandler
    }

    var wsOpenCount: Int {
        lock.lock(); defer { lock.unlock() }
        return _wsOpenCount
    }

    var closeCount: Int {
        lock.lock(); defer { lock.unlock() }
        return _closeCount
    }

    func setShouldFailPing(_ value: Bool) {
        lock.lock(); _shouldFailPing = value; lock.unlock()
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let handler = lock.withLock { _requestHandler }
        return try await handler(method, path, body)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        lock.withLock {
            _wsOpenCount += 1
            _onFrame = onFrame
            _onClose = onClose
        }
        return UiEventStreamHandle(
            updateSubscription: { _, _ in },
            close: {}
        )
    }

    func emitFrame(_ frame: UiWsFrame) {
        lock.lock()
        let cb = _onFrame
        lock.unlock()
        cb?(frame)
    }

    func simulateWsDrop(code: Int = 1006, reason: String = "NETWORK_LOST") {
        lock.lock()
        let cb = _onClose
        lock.unlock()
        cb?(code, reason)
    }

    func uploadArtifact(data: Data, mimeType: String, sessionId: String?, filename: String?) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("mock")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int {
        let fail = lock.withLock { _shouldFailPing }
        if fail {
            throw HubTransportError.disconnected("ping failed")
        }
        return 11
    }

    func close() async {
        lock.withLock {
            _closeCount += 1
        }
    }
}

private final class ThreadSafeArray<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []
    func append(_ value: T) {
        lock.lock(); items.append(value); lock.unlock()
    }
    var values: [T] {
        lock.lock(); defer { lock.unlock() }
        return items
    }
}

private final class AtomicInt: @unchecked Sendable {
    private let lock = NSLock()
    private var val = 0
    @discardableResult
    func increment() -> Int {
        lock.lock(); defer { lock.unlock() }
        val += 1
        return val
    }
    @discardableResult
    func decrement() -> Int {
        lock.lock(); defer { lock.unlock() }
        val -= 1
        return val
    }
    var value: Int {
        lock.lock(); defer { lock.unlock() }
        return val
    }
}

final class ReliabilityAndMarkdownTests: XCTestCase {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-ios-rel-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    private func makeHub(id: String = "hub_rel") -> (HubProfile, NousIdentity) {
        let hubIdentity = NousIdentity()
        let peerIdentity = NousIdentity()
        let relay = PairingQrRelayInfo(
            url: "wss://relay.example.org/ws",
            roomId: hubIdentity.fingerprint,
            hubFingerprint: hubIdentity.fingerprint,
            hubPublicKeyPem: hubIdentity.publicKeyPem
        )
        let profile = HubProfile(
            id: id,
            name: "Test Hub",
            profileName: "home",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://192.168.1.42:8788"],
            relay: relay,
            deviceId: "dev_test",
            deviceFingerprint: peerIdentity.fingerprint,
            hubFingerprint: hubIdentity.fingerprint
        )
        return (profile, peerIdentity)
    }

    // MARK: - 1. WS Auto-Reconnect Backoff & Relay -> Direct Hot-Switch Migration

    func testReconnectBackoffScheduleAndAutomaticWsReconnect() async throws {
        // Verify exact capped schedule: 1 -> 2 -> 4 -> 8 -> 15 -> 30 -> 30
        XCTAssertEqual(SyncEngine.reconnectDelaySeconds(attempt: 0), 1)
        XCTAssertEqual(SyncEngine.reconnectDelaySeconds(attempt: 1), 2)
        XCTAssertEqual(SyncEngine.reconnectDelaySeconds(attempt: 2), 4)
        XCTAssertEqual(SyncEngine.reconnectDelaySeconds(attempt: 3), 8)
        XCTAssertEqual(SyncEngine.reconnectDelaySeconds(attempt: 4), 15)
        XCTAssertEqual(SyncEngine.reconnectDelaySeconds(attempt: 5), 30)
        XCTAssertEqual(SyncEngine.reconnectDelaySeconds(attempt: 12), 30)

        let tmpDir = try makeTempDir()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let (hub, peerId) = makeHub(id: "hub_reconnect")

        let bootPayload = """
        {"authenticated":true,"latestSyncSeq":10,"nodes":[],"bots":[],"sessions":[],"projects":[],"workstreams":[],"inbox":{"generatedAt":1,"pendingApprovals":[],"pendingDecisions":[],"pendingDrafts":[],"pendingTakeovers":[],"pendingTerminalAttention":[],"offlineNodes":[],"failedJobs":[],"totalCount":0}}
        """.data(using: .utf8)!
        let deltaPayload = """
        {"reset":false,"latestSyncSeq":11,"hasMore":false,"upserts":{"bots":[],"nodes":[],"sessions":[],"workstreams":[]},"deletes":[],"inbox":null}
        """.data(using: .utf8)!

        let transport = ProgrammableHubTransport(kind: .directLan, endpoint: "http://192.168.1.42:8788") { _, path, _ in
            if path.contains("/bootstrap") {
                return HubHttpResponse(status: 200, headers: [:], body: bootPayload)
            }
            return HubHttpResponse(status: 200, headers: [:], body: deltaPayload)
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerId,
            directHeadStartMs: 20,
            enablePathMonitor: false,
            directFactory: { _, _, _ in transport },
            relayFactory: { _, _, _, _ in transport }
        )

        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: cache,
            reconnectBackoffSeconds: [0.02, 0.04, 0.08],
            deltaDebounceMs: 10
        )

        try await engine.start()
        XCTAssertEqual(transport.wsOpenCount, 1)

        // Simulate abrupt WS disconnect -> SyncEngine MUST automatically reconnect & reopen /ws/ui
        transport.simulateWsDrop(code: 1006, reason: "ECONNRESET")
        try await Task.sleep(nanoseconds: 180_000_000)

        XCTAssertGreaterThanOrEqual(transport.wsOpenCount, 2, "SyncEngine must automatically reopen /ws/ui after disconnect")
        let snap = await engine.currentSnapshot()
        XCTAssertEqual(snap.latestSyncSeq, 11, "Reconnect must trigger delta catch-up")
        await engine.stop()
    }

    func testRelayToDirectHotSwitchMigratesRealtimeStream() async throws {
        let tmpDir = try makeTempDir()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let (hub, peerId) = makeHub(id: "hub_hotswitch")

        let bootPayload = """
        {"authenticated":true,"latestSyncSeq":5,"nodes":[],"bots":[],"sessions":[],"projects":[],"workstreams":[],"inbox":{"generatedAt":1,"pendingApprovals":[],"pendingDecisions":[],"pendingDrafts":[],"pendingTakeovers":[],"pendingTerminalAttention":[],"offlineNodes":[],"failedJobs":[],"totalCount":0}}
        """.data(using: .utf8)!
        let deltaPayload = """
        {"reset":false,"latestSyncSeq":6,"hasMore":false,"upserts":{"bots":[],"nodes":[],"sessions":[],"workstreams":[]},"deletes":[],"inbox":null}
        """.data(using: .utf8)!

        let directTransport = ProgrammableHubTransport(kind: .directLan, endpoint: "http://192.168.1.42:8788", shouldFailPing: true) { _, path, _ in
            HubHttpResponse(status: 200, headers: [:], body: path.contains("/bootstrap") ? bootPayload : deltaPayload)
        }
        let relayTransport = ProgrammableHubTransport(kind: .e2eeRelay, endpoint: "wss://relay.example.org/ws", shouldFailPing: false) { _, path, _ in
            HubHttpResponse(status: 200, headers: [:], body: path.contains("/bootstrap") ? bootPayload : deltaPayload)
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerId,
            directHeadStartMs: 20,
            enablePathMonitor: false,
            directFactory: { _, _, _ in directTransport },
            relayFactory: { _, _, _, _ in relayTransport }
        )

        let engine = SyncEngine(hub: hub, router: router, cacheStore: cache, deltaDebounceMs: 10)
        try await engine.start()

        // Initially connected via Relay
        let statusBefore = await router.status
        XCTAssertEqual(statusBefore.badge, .e2eeRelay)
        XCTAssertEqual(relayTransport.wsOpenCount, 1)
        XCTAssertEqual(directTransport.wsOpenCount, 0)

        // Direct LAN comes back online -> handleNetworkTransition() hot-switches to Direct & migrates /ws/ui
        directTransport.setShouldFailPing(false)
        await router.handleNetworkTransition()
        try await Task.sleep(nanoseconds: 120_000_000)

        let statusAfter = await router.status
        XCTAssertEqual(statusAfter.badge, .directLan)
        XCTAssertEqual(directTransport.wsOpenCount, 1, "Hot-switch MUST open /ws/ui on new Direct transport")
        XCTAssertEqual(relayTransport.closeCount, 1, "Old Relay transport MUST be cleanly closed")

        let snap = await engine.currentSnapshot()
        XCTAssertEqual(snap.latestSyncSeq, 6, "Hot-switch MUST run delta catch-up on Direct transport")
        await engine.stop()
    }

    // MARK: - 2. RelayTransport Ordered Send Queue & Coalesced connect()

    func testRelayOutboundSendQueueStrictFifoWithoutConcurrencyOverlap() async {
        let queue = OutboundTextSendQueue()
        let delivered = ThreadSafeArray<String>()
        let inFlight = AtomicInt()
        let maxOverlap = AtomicInt()

        for i in 0..<48 {
            queue.enqueue(
                "frame-\(i)",
                sender: { text in
                    let active = inFlight.increment()
                    if active > 1 {
                        maxOverlap.increment()
                    }
                    // Deliberately jitter early frames slower than later frames to catch any reordering bug
                    let delayNs: UInt64 = (i % 5 == 0) ? 2_000_000 : 200_000
                    try await Task.sleep(nanoseconds: delayNs)
                    delivered.append(text)
                    inFlight.decrement()
                },
                onFailure: { _ in }
            )
        }

        await queue.waitUntilIdle()

        XCTAssertEqual(maxOverlap.value, 0, "Outbound queue MUST never send two frames concurrently")
        XCTAssertEqual(delivered.values, (0..<48).map { "frame-\($0)" }, "E2EE frames MUST preserve strict FIFO seq ordering")
    }

    func testRelayTransportCoalescesConcurrentConnectCalls() async throws {
        let hubId = NousIdentity()
        let peerId = NousIdentity()
        // Point to closed loopback port with short timeout; concurrent connect() callers must share a single in-flight connectTask
        let relay = try RelayTransport(
            relayUrl: "ws://127.0.0.1:1/ws",
            roomId: hubId.fingerprint,
            peerIdentity: peerId,
            hubPublicKeyPem: hubId.publicKeyPem,
            allowLocalInsecureWs: true
        )

        let errorCount = AtomicInt()
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<5 {
                group.addTask {
                    do {
                        _ = try await relay.connect(timeoutSeconds: 0.4)
                    } catch {
                        errorCount.increment()
                    }
                }
            }
        }
        // All 5 concurrent callers MUST resume cleanly (zero leaked/overwritten continuations)
        XCTAssertEqual(errorCount.value, 5)
        await relay.close()
    }

    // MARK: - 3. Plan Preservation Across Mobile Delta Sync & Multi-Page hasMore Loop

    func testLatestPlanPreservedAcrossMobileDeltaSyncAndLivePlanUpdate() async throws {
        let tmpDir = try makeTempDir()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let (hub, peerId) = makeHub(id: "hub_plan")

        let initialPlan = SessionPlanSnapshot(
            planId: "p1",
            entries: [
                PlanEntry(content: "Step 1", status: "completed"),
                PlanEntry(content: "Step 2", status: "in_progress"),
            ],
            turnIndex: 1,
            updatedAt: 100
        )

        let existingSession = SessionSummary(
            id: "sess_1",
            botId: "b1",
            nodeId: "n1",
            title: "Original",
            latestPlan: initialPlan,
            updatedAt: 100
        )
        let trimmedIncoming = SessionSummary(
            id: "sess_1",
            botId: "b1",
            nodeId: "n1",
            title: "Updated Title",
            latestPlan: nil, // Stripped by view=mobile
            updatedAt: 200
        )

        let merged = SyncEngine.mergeSessionPreservingPlan(incoming: trimmedIncoming, existing: existingSession)
        XCTAssertEqual(merged.title, "Updated Title")
        XCTAssertEqual(merged.latestPlan, initialPlan, "view=mobile nil latestPlan MUST preserve cached plan")

        // Seed cache with latestSyncSeq=1 and session holding initialPlan
        try await cache.saveSnapshot(
            CachedHubSnapshot(latestSyncSeq: 1, sessions: [existingSession]),
            hubId: hub.id,
            policy: .ephemeralEncrypted
        )

        // Serve 2 paginated delta pages (hasMore=true -> hasMore=false) with mobile-trimmed session (latestPlan: null)
        let pageCalls = AtomicInt()
        let encoder = JSONEncoder()
        let page1 = try encoder.encode(SyncDeltaResponse(
            reset: false,
            latestSyncSeq: 2,
            hasMore: true,
            upserts: SyncUpserts(bots: [], nodes: [], sessions: [trimmedIncoming]),
            deletes: [],
            inbox: nil
        ))
        var updatedAgain = trimmedIncoming
        updatedAgain.title = "Page 2 Title"
        let page2 = try encoder.encode(SyncDeltaResponse(
            reset: false,
            latestSyncSeq: 3,
            hasMore: false,
            upserts: SyncUpserts(bots: [], nodes: [], sessions: [updatedAgain]),
            deletes: [],
            inbox: nil
        ))

        let transport = ProgrammableHubTransport(kind: .directLan, endpoint: "http://192.168.1.42:8788") { _, path, _ in
            if path.contains("afterSyncSeq=1") {
                pageCalls.increment()
                return HubHttpResponse(status: 200, headers: [:], body: page1)
            }
            if path.contains("afterSyncSeq=2") {
                pageCalls.increment()
                return HubHttpResponse(status: 200, headers: [:], body: page2)
            }
            return HubHttpResponse(status: 200, headers: [:], body: page2)
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerId,
            directHeadStartMs: 20,
            enablePathMonitor: false,
            directFactory: { _, _, _ in transport },
            relayFactory: { _, _, _, _ in transport }
        )

        let engine = SyncEngine(hub: hub, router: router, cacheStore: cache, deltaDebounceMs: 10)
        try await engine.start()

        XCTAssertEqual(pageCalls.value, 2, "SyncEngine MUST follow while delta.hasMore pagination")
        var snap = await engine.currentSnapshot()
        XCTAssertEqual(snap.latestSyncSeq, 3)
        XCTAssertEqual(snap.sessions.first?.title, "Page 2 Title")
        XCTAssertEqual(snap.sessions.first?.latestPlan, initialPlan)

        // Emit live durable `plan_update` WS frame -> must immediately update latestPlan
        let planFrame = UiWsFrame(
            scope: "durable",
            event: .object([
                "kind": .string("plan_update"),
                "sessionId": .string("sess_1"),
                "seq": .number(12),
                "turnIndex": .number(2),
                "payload": .object([
                    "entries": .array([
                        .object(["content": .string("Step 1"), "status": .string("completed")]),
                        .object(["content": .string("Step 2"), "status": .string("completed")]),
                    ]),
                ]),
            ]),
            syncSeq: 3,
            type: "event"
        )
        transport.emitFrame(planFrame)
        try await Task.sleep(nanoseconds: 80_000_000)

        snap = await engine.currentSnapshot()
        XCTAssertEqual(snap.sessions.first?.latestPlan?.entries.filter { $0.status == "completed" }.count, 2)

        // Emit live durable `plan_update` WS frame with `removed: true` -> must immediately clear latestPlan to nil
        let clearFrame = UiWsFrame(
            scope: "durable",
            event: .object([
                "kind": .string("plan_update"),
                "sessionId": .string("sess_1"),
                "seq": .number(13),
                "turnIndex": .number(3),
                "payload": .object([
                    "type": .string("plan_update"),
                    "entries": .array([]),
                    "removed": .bool(true),
                    "source": .string("system"),
                    "snapshot": .null,
                ]),
            ]),
            syncSeq: 3,
            type: "event"
        )
        transport.emitFrame(clearFrame)
        try await Task.sleep(nanoseconds: 80_000_000)

        snap = await engine.currentSnapshot()
        XCTAssertNil(snap.sessions.first?.latestPlan, "Live plan_update with removed: true MUST clear cached latestPlan immediately")
        await engine.stop()
    }

    // MARK: - 4. Rollback Cache Invalidation & Transacted SQLite Persistence

    func testRollbackInvalidatesCachedSessionEvents() async throws {
        let tmpDir = try makeTempDir()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let (hub, peerId) = makeHub(id: "hub_rollback")

        let staleEvents = [
            SessionEvent(seq: 1, sessionId: "sess_rb", turnIndex: 1, generation: 1, kind: "user_msg", payload: .object(["text": .string("turn 1")]), createdAt: 100),
            SessionEvent(seq: 2, sessionId: "sess_rb", turnIndex: 2, generation: 1, kind: "assistant_final", payload: .object(["finalText": .string("ghost message")]), createdAt: 200),
        ]
        try await cache.saveSessionEvents(staleEvents, sessionId: "sess_rb", hubId: hub.id, policy: .ephemeralEncrypted)
        let before = try await cache.loadSessionEvents(sessionId: "sess_rb", hubId: hub.id, policy: .ephemeralEncrypted)
        XCTAssertEqual(before.count, 2)

        let transport = ProgrammableHubTransport(kind: .directLan, endpoint: "http://192.168.1.42:8788") { _, path, _ in
            if path.contains("/rollback") {
                return HubHttpResponse(status: 200, headers: [:], body: Data("{\"ok\":true}".utf8))
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data("{}".utf8))
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerId,
            directHeadStartMs: 20,
            enablePathMonitor: false,
            directFactory: { _, _, _ in transport },
            relayFactory: { _, _, _, _ in transport }
        )

        let engine = SyncEngine(hub: hub, router: router, cacheStore: cache)
        try await engine.rollbackSession(sessionId: "sess_rb", targetTurnIndex: 1, chatOnly: true)

        let after = try await cache.loadSessionEvents(sessionId: "sess_rb", hubId: hub.id, policy: .ephemeralEncrypted)
        XCTAssertTrue(after.isEmpty, "Rollback MUST invalidate cached session events so superseded messages never linger as ghosts")
        await engine.stop()
    }

    func testPersistentSqliteTransactionPreservesWorkstreamsAcrossWrites() async throws {
        let tmpDir = try makeTempDir()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let hubId = "hub_tx"

        let ws = WorkstreamSummary(
            id: "ws_1",
            title: "Calm Precision",
            status: "active",
            phase: "verifying",
            briefMd: "Brief text",
            activeSessionCount: 2,
            totalSessionCount: 3,
            activeWorktreeCount: 1,
            docCount: 2,
            createdAt: 1000,
            updatedAt: 2000
        )
        let snap = CachedHubSnapshot(latestSyncSeq: 19, workstreams: [ws])
        try await cache.saveSnapshot(snap, hubId: hubId, policy: .ephemeralEncrypted, nowMs: 2000)
        // Second save reuses persistent actor-owned SQLite connection
        var snap2 = snap
        snap2.latestSyncSeq = 20
        try await cache.saveSnapshot(snap2, hubId: hubId, policy: .ephemeralEncrypted, nowMs: 3000)

        await cache.clearMemoryCache(hubId: hubId)
        let loadedOpt = try await cache.loadSnapshot(hubId: hubId, policy: .ephemeralEncrypted, nowMs: 4000)
        let loaded = try XCTUnwrap(loadedOpt)
        XCTAssertEqual(loaded.latestSyncSeq, 20)
        XCTAssertEqual(loaded.workstreams, [ws])
    }

    // MARK: - 5. PairingQrPayload Expiry Pre-Validation

    func testPairingQrPayloadExpiryValidationRejectsBeforeDialing() async throws {
        let expiredPayload = PairingQrPayload(
            v: 1,
            hubName: "Expired Hub",
            profile: "home",
            networkBoundary: .lan,
            directUrls: ["http://192.0.2.1:8788"], // Unreachable TEST-NET IP: must fail BEFORE dialing
            relay: nil,
            ticket: String(repeating: "f", count: 64),
            exp: 1_000_000 // Long expired
        )

        XCTAssertTrue(expiredPayload.isExpired(nowMs: 2_000_000))
        XCTAssertEqual(expiredPayload.remainingSeconds(nowMs: 2_000_000), 0)
        XCTAssertThrowsError(try expiredPayload.validateNotExpired(nowMs: 2_000_000)) { err in
            XCTAssertEqual(err as? PairingPayloadError, .expired(expiredAtMs: 1_000_000))
        }

        let futurePayload = PairingQrPayload(
            v: 1,
            hubName: "Fresh Hub",
            profile: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            ticket: String(repeating: "a", count: 64),
            exp: 5_000_000
        )
        XCTAssertFalse(futurePayload.isExpired(nowMs: 4_940_000))
        XCTAssertEqual(futurePayload.remainingSeconds(nowMs: 4_940_000), 60)
        XCTAssertNoThrow(try futurePayload.validateNotExpired(nowMs: 4_940_000))

        // Verify MultiHubStore.pairHub rejects expired payload immediately without waiting for network timeout
        let store = await MainActor.run {
            MultiHubStore(
                keychain: KeychainStore(backing: InMemoryKeychainBacking()),
                userDefaults: UserDefaults(suiteName: "nous.test.expiry.\(UUID().uuidString)")!
            )
        }
        let start = Date()
        do {
            _ = try await store.pairHub(payload: expiredPayload)
            XCTFail("Expected expired QR error")
        } catch let err as PairingPayloadError {
            XCTAssertEqual(err, .expired(expiredAtMs: 1_000_000))
        }
        XCTAssertLessThan(Date().timeIntervalSince(start), 0.5, "Expired QR MUST fail immediately before dialing network")
    }

    // MARK: - 6. VoiceDispatcher Format, Level & Race Guards

    @MainActor
    func testVoiceDispatcherFormatGuardLevelMeteringAndGenerationToken() {
        // Simulator / zero-device audio format guard
        XCTAssertFalse(VoiceDispatcher.isValidAudioInputFormat(channelCount: 0, sampleRate: 48_000))
        XCTAssertFalse(VoiceDispatcher.isValidAudioInputFormat(channelCount: 1, sampleRate: 0))
        XCTAssertFalse(VoiceDispatcher.isValidAudioInputFormat(channelCount: 0, sampleRate: 0))
        XCTAssertFalse(VoiceDispatcher.isValidAudioInputFormat(channelCount: 1, sampleRate: .nan))
        XCTAssertTrue(VoiceDispatcher.isValidAudioInputFormat(channelCount: 1, sampleRate: 48_000))

        // Audio level metering bounds [0, 1]
        let silence: [Float] = [0, 0, 0, 0]
        let silenceLevel = silence.withUnsafeBufferPointer { VoiceDispatcher.computeNormalizedLevel(from: $0) }
        XCTAssertEqual(silenceLevel, 0)

        let loud: [Float] = [0.5, -0.5, 0.5, -0.5]
        let loudLevel = loud.withUnsafeBufferPointer { VoiceDispatcher.computeNormalizedLevel(from: $0) }
        XCTAssertGreaterThan(loudLevel, 0.7)
        XCTAssertLessThanOrEqual(loudLevel, 1.0)

        // Generation token advances on stopListening & cancel to prevent quick-release races
        let dispatcher = VoiceDispatcher()
        let g0 = dispatcher.listenGeneration
        _ = dispatcher.stopListening(finalizationGraceMs: 0)
        XCTAssertGreaterThan(dispatcher.listenGeneration, g0)
        let g1 = dispatcher.listenGeneration
        dispatcher.cancel()
        XCTAssertGreaterThan(dispatcher.listenGeneration, g1)
    }

    // MARK: - 7. Block-Level Markdown & Syntax Tokenizer

    func testMarkdownBlockParserHandlesHeadingsListsTablesQuotesAndCodeFences() {
        let md = """
        # Architecture Overview

        Intro paragraph with `inlineCode` and **bold**.

        ## Subsystem Status

        | Module | Coverage | Status |
        | :--- | :---: | ---: |
        | Relay | 98% | Pass |
        | Cache | 95% | Pass |

        > Always serialize encrypted frames.

        - [x] Fix FIFO send queue
        - [ ] Run final E2E
        1. Build simulator
        2. Capture screenshots

        ---

        ```swift
        // Sample Swift code
        actor Relay {
            let count = 42
            func send(_ msg: String) -> Bool { true }
        }
        ```
        """

        let blocks = MarkdownBlockParser.parse(md)
        XCTAssertEqual(blocks.count, 8)

        guard case .heading(let lvl1, let h1) = blocks[0].kind else { return XCTFail("Expected H1") }
        XCTAssertEqual(lvl1, 1)
        XCTAssertEqual(h1, "Architecture Overview")

        guard case .paragraph(let p) = blocks[1].kind else { return XCTFail("Expected paragraph") }
        XCTAssertTrue(p.contains("`inlineCode`"))

        guard case .heading(let lvl2, let h2) = blocks[2].kind else { return XCTFail("Expected H2") }
        XCTAssertEqual(lvl2, 2)
        XCTAssertEqual(h2, "Subsystem Status")

        guard case .table(let headers, let alignments, let rows) = blocks[3].kind else { return XCTFail("Expected table") }
        XCTAssertEqual(headers, ["Module", "Coverage", "Status"])
        XCTAssertEqual(alignments, [.leading, .center, .trailing])
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows[0], ["Relay", "98%", "Pass"])

        guard case .blockquote(let quote) = blocks[4].kind else { return XCTFail("Expected blockquote") }
        XCTAssertEqual(quote, "Always serialize encrypted frames.")

        guard case .list(let items) = blocks[5].kind else { return XCTFail("Expected list") }
        XCTAssertEqual(items.count, 4)
        XCTAssertEqual(items[0].isChecked, true)
        XCTAssertEqual(items[1].isChecked, false)
        XCTAssertTrue(items[2].isOrdered)
        XCTAssertEqual(items[2].marker, "1.")

        guard case .thematicBreak = blocks[6].kind else { return XCTFail("Expected thematicBreak") }

        guard case .codeBlock(let lang, let code) = blocks[7].kind else { return XCTFail("Expected codeBlock") }
        XCTAssertEqual(lang, "swift")
        XCTAssertTrue(code.contains("actor Relay"))

        // Syntax tokenizer verification across Swift & JSON
        let swiftTokens = CodeSyntaxTokenizer.tokenize(code: code, language: "swift")
        XCTAssertTrue(swiftTokens.contains(where: { $0.kind == .comment && $0.text.contains("Sample Swift") }))
        XCTAssertTrue(swiftTokens.contains(where: { $0.kind == .keyword && $0.text == "actor" }))
        XCTAssertTrue(swiftTokens.contains(where: { $0.kind == .number && $0.text == "42" }))
        XCTAssertTrue(swiftTokens.contains(where: { $0.kind == .typeName && $0.text == "String" }))

        let jsonTokens = CodeSyntaxTokenizer.tokenize(code: #"{"ok": true, "count": 7, "msg": "hi"}"#, language: "json")
        XCTAssertTrue(jsonTokens.contains(where: { $0.kind == .property && $0.text == "\"ok\"" }))
        XCTAssertTrue(jsonTokens.contains(where: { $0.kind == .keyword && $0.text == "true" }))
        XCTAssertTrue(jsonTokens.contains(where: { $0.kind == .string && $0.text == "\"hi\"" }))
    }

    func testMarkdownParserHandlesStreamingUnclosedCodeFence() {
        let partial = "Before\n```ts\nconst x = 1;"
        let blocks = MarkdownBlockParser.parse(partial)
        XCTAssertEqual(blocks.count, 2)
        if case .codeBlock(let lang, let code) = blocks[1].kind {
            XCTAssertEqual(lang, "ts")
            XCTAssertEqual(code, "const x = 1;")
        } else {
            XCTFail("Expected streaming unclosed codeBlock")
        }
    }
}
