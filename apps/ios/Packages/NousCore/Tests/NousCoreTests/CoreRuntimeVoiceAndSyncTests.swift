import Foundation
import XCTest
@testable import NousCore

private final class MockTrack1Transport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge
    let endpointDescription: String = "http://127.0.0.1:8787"

    private let lock = NSLock()
    private var _recordedPaths: [String] = []
    private var _handler: (@Sendable (String, String, Data?) throws -> HubHttpResponse)?
    private var _wsOnFrame: (@Sendable (UiWsFrame) -> Void)?
    private var _wsOnClose: (@Sendable (Int, String) -> Void)?

    var recordedPaths: [String] {
        lock.withLock { _recordedPaths }
    }

    init(
        transportKind: ConnectionBadge = .directLan,
        handler: @escaping @Sendable (String, String, Data?) throws -> HubHttpResponse
    ) {
        self.transportKind = transportKind
        self._handler = handler
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        lock.withLock { _recordedPaths.append("\(method) \(path)") }
        let handler = lock.withLock { _handler }
        guard let handler else {
            throw HubTransportError.disconnected("No handler")
        }
        return try handler(method, path, body)
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        lock.withLock {
            _wsOnFrame = onFrame
            _wsOnClose = onClose
        }
        return UiEventStreamHandle(
            updateSubscription: { _, _ in },
            close: {}
        )
    }

    func emitFrame(_ frame: UiWsFrame) {
        let cb = lock.withLock { _wsOnFrame }
        cb?(frame)
    }

    func uploadArtifact(data: Data, mimeType: String, sessionId: String?, filename: String?) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("Not implemented in mock")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int {
        5
    }

    func close() async {}
}

@MainActor
private final class RecordingSyncDelegate: SyncEngineDelegate {
    var receivedDeltas: [LiveStreamDelta] = []
    var receivedDurableKinds: [String] = []
    var receivedOrderLog: [String] = []
    var selfDestructReasons: [String] = []
    var receivedMetadata: [HubBootstrapMetadata] = []
    var cronUpdatedCount: Int = 0
    var latestSnapshot: CachedHubSnapshot?
    var receivedSnapshots: [CachedHubSnapshot] = []

    func syncEngineDidUpdateSnapshot(_ snapshot: CachedHubSnapshot) {
        latestSnapshot = snapshot
        receivedSnapshots.append(snapshot)
    }

    func syncEngineDidUpdateConnection(_ status: ConnectionStatus) {}

    func syncEngineDidReceiveEphemeralDelta(_ delta: LiveStreamDelta) {
        receivedDeltas.append(delta)
        if let text = delta.textDelta {
            receivedOrderLog.append("delta:\(text)")
        }
    }

    func syncEngineDidReceiveDurableEvent(_ event: SessionEvent) {
        receivedDurableKinds.append(event.kind)
        receivedOrderLog.append("durable:\(event.kind)")
    }

    func syncEngineDidFollowRollover(from oldSessionId: String, to newSessionId: String) {}

    func syncEngineDidSelfDestruct(hubId: String, reason: String) {
        selfDestructReasons.append(reason)
    }

    func syncEngineDidReceiveHubMetadata(_ metadata: HubBootstrapMetadata) {
        receivedMetadata.append(metadata)
    }

    func syncEngineDidReceiveCronUpdated() {
        cronUpdatedCount += 1
    }
}

final class CoreRuntimeVoiceAndSyncTests: XCTestCase {

    // MARK: - 1. VoiceHotwordRouter Unicode Edge Cases & VoiceDispatcher Lifecycle Guards

    @MainActor
    func testVoiceHotwordRouterUnicodeSafetyAndVoiceDispatcherLifecycleGuards() {
        let bots = [
            BotSummary(id: "b1", name: "İstanbul", slug: "istanbul"),
            BotSummary(id: "b2", name: "Cafe\u{0301}", slug: "cafe"),
            BotSummary(id: "b3", name: "Builder", slug: "builder"),
        ]

        // Turkish dotted capital I ("İ" -> U+0130) must NEVER trap with String.index out-of-bounds
        let r1 = VoiceHotwordRouter.route(transcript: "İstanbul, deploy release", bots: bots, defaultBot: bots[2])
        XCTAssertTrue(r1.matchedPrefix)
        XCTAssertEqual(r1.targetBot?.id, "b1")
        XCTAssertEqual(r1.prompt, "deploy release")

        // Case-insensitive match with combining marks (NFC vs NFD)
        let r2 = VoiceHotwordRouter.route(transcript: "Café: summarize logs", bots: bots, defaultBot: bots[2])
        XCTAssertTrue(r2.matchedPrefix)
        XCTAssertEqual(r2.targetBot?.id, "b2")
        XCTAssertEqual(r2.prompt, "summarize logs")

        // Short Unicode string that previously could cause index advance past endIndex
        let r3 = VoiceHotwordRouter.route(transcript: "İ", bots: bots, defaultBot: bots[2])
        XCTAssertFalse(r3.matchedPrefix)
        XCTAssertEqual(r3.targetBot?.id, "b3")

        // VoiceDispatcher lifecycle generation monotonicity and safe repeated teardown
        let dispatcher = VoiceDispatcher()
        let gen0 = dispatcher.listenGeneration
        _ = dispatcher.stopListening(finalizationGraceMs: 0)
        XCTAssertGreaterThan(dispatcher.listenGeneration, gen0)
        XCTAssertFalse(dispatcher.isListening)
        XCTAssertEqual(dispatcher.audioLevel, 0)

        let gen1 = dispatcher.listenGeneration
        dispatcher.cancel()
        XCTAssertGreaterThan(dispatcher.listenGeneration, gen1)
        XCTAssertNil(dispatcher.errorMessage)
        XCTAssertEqual(dispatcher.partialTranscript, "")
    }

    // MARK: - 2. BarkUrlParser (curl, quotes, CJK, subpath, /push?device_key) & Bark 32-char Key Interop

    func testBarkUrlParserHandlesCurlQuotesCjkSubpathAndQueryDeviceKey() throws {
        // 1. Full copied curl command with single quotes
        let curl1 = "curl -X GET 'https://push.example.org/SAMPLEKEY123456789012/title/body?group=example&ttl=600'"
        let parsedCurl = try XCTUnwrap(BarkUrlParser.parse(curl1))
        XCTAssertEqual(parsedCurl.endpointUrl, "https://push.example.org")
        XCTAssertEqual(parsedCurl.deviceKey, "SAMPLEKEY123456789012")

        // 2. Double-quoted curl with unencoded spaces & CJK
        let curl2 = #"curl "https://push.example.org/KEY9876543210/构建 完成/测试通知?group=工作""#
        let parsedCjkCurl = try XCTUnwrap(BarkUrlParser.parse(curl2))
        XCTAssertEqual(parsedCjkCurl.endpointUrl, "https://push.example.org")
        XCTAssertEqual(parsedCjkCurl.deviceKey, "KEY9876543210")

        // 3. Curly quotes, backticks, angle brackets
        let quoted = "“https://api.day.app/AbCdEfGhIj123456/Hello World/你好世界”"
        let parsedQuoted = try XCTUnwrap(BarkUrlParser.parse(quoted))
        XCTAssertEqual(parsedQuoted.endpointUrl, "https://api.day.app")
        XCTAssertEqual(parsedQuoted.deviceKey, "AbCdEfGhIj123456")

        let bracketed = "<https://push.example.org/BracketKey12345>"
        let parsedBracket = try XCTUnwrap(BarkUrlParser.parse(bracketed))
        XCTAssertEqual(parsedBracket.endpointUrl, "https://push.example.org")
        XCTAssertEqual(parsedBracket.deviceKey, "BracketKey12345")

        // 4. Subpath reverse proxy preserves `/bark` in endpointUrl
        let subpath = "https://example.org/bark/MYPROXYKEY12345678/Title/Body"
        let parsedSubpath = try XCTUnwrap(BarkUrlParser.parse(subpath))
        XCTAssertEqual(parsedSubpath.endpointUrl, "https://example.org/bark")
        XCTAssertEqual(parsedSubpath.deviceKey, "MYPROXYKEY12345678")

        // 5. `/push?device_key=<KEY>` (root & subpath)
        let pushQuery = "https://example.org/bark/push?device_key=QUERYKEY12345678&group=nous"
        let parsedQuery = try XCTUnwrap(BarkUrlParser.parse(pushQuery))
        XCTAssertEqual(parsedQuery.endpointUrl, "https://example.org/bark")
        XCTAssertEqual(parsedQuery.deviceKey, "QUERYKEY12345678")
    }

    func testBarkCryptoAscii32AndBase64KeyInterop() throws {
        let asciiKey = BarkCrypto.generateRandomBarkAsciiKey32()
        XCTAssertEqual(asciiKey.count, 32)
        XCTAssertEqual(Data(asciiKey.utf8).count, 32)

        let payload = Data(#"{"title":"Nous","body":"Hello Bark E2EE"}"#.utf8)
        let encAscii = try BarkCrypto.encrypt(
            plaintext: payload,
            encryptionKeyB64: asciiKey,
            fixedIvAscii16: "1234567890abcdef"
        )
        let decAscii = try BarkCrypto.decrypt(
            ciphertextB64: encAscii.ciphertextB64,
            ivAscii16: encAscii.ivAscii16,
            encryptionKeyB64: asciiKey
        )
        XCTAssertEqual(decAscii, payload)

        // Same 32 raw bytes encoded as 44-char Base64 MUST produce identical ciphertext & decrypt interchangeably
        let b64OfAscii = Data(asciiKey.utf8).base64EncodedString()
        XCTAssertEqual(b64OfAscii.count, 44)
        let encB64 = try BarkCrypto.encrypt(
            plaintext: payload,
            encryptionKeyB64: b64OfAscii,
            fixedIvAscii16: "1234567890abcdef"
        )
        XCTAssertEqual(encB64.ciphertextB64, encAscii.ciphertextB64)

        let crossDec = try BarkCrypto.decrypt(
            ciphertextB64: encAscii.ciphertextB64,
            ivAscii16: encAscii.ivAscii16,
            encryptionKeyB64: b64OfAscii
        )
        XCTAssertEqual(crossDec, payload)

        // Invalid key length throws cleanly
        XCTAssertThrowsError(try BarkCrypto.encrypt(plaintext: payload, encryptionKeyB64: "too-short"))
    }

    // MARK: - 3. JSONValue Overflow Safety, HubProfile.cleanDisplayName, DeepLink, Inbox & Keychain

    func testJsonValueOverflowAndModelHelpers() throws {
        XCTAssertNil(JSONValue.number(.nan).intValue)
        XCTAssertNil(JSONValue.number(.infinity).intValue)
        XCTAssertNil(JSONValue.number(-.infinity).intValue)
        XCTAssertNil(JSONValue.number(1e30).intValue)
        XCTAssertNil(JSONValue.number(-1e30).intValue)
        XCTAssertNil(JSONValue.number(Double(Int.max)).intValue) // 2^63 overflows Int
        XCTAssertEqual(JSONValue.number(42).intValue, 42)
        XCTAssertEqual(JSONValue.number(1_700_000_000_000).int64Value, 1_700_000_000_000)

        let rawIpProfile = HubProfile(
            id: "h1",
            name: "192.168.1.55:8787",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://192.168.1.55:8787"],
            relay: nil,
            deviceId: "dev_1",
            deviceFingerprint: "f",
            hubFingerprint: nil
        )
        XCTAssertEqual(rawIpProfile.cleanDisplayName, "Nous (home)")

        let friendlyProfile = HubProfile(
            id: "h2",
            name: "Studio Mac",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://192.168.1.55:8787"],
            relay: nil,
            deviceId: "dev_2",
            deviceFingerprint: "f",
            hubFingerprint: nil
        )
        XCTAssertEqual(friendlyProfile.cleanDisplayName, "Studio Mac")

        // DeepLinkRoute.prefersNeedsYouTab includes browser_takeover_req & terminal_attention_opened
        XCTAssertTrue(DeepLinkRoute(hubId: "h1", sessionId: "s1", kind: "browser_takeover_req").prefersNeedsYouTab)
        XCTAssertTrue(DeepLinkRoute(hubId: "h1", sessionId: nil, kind: "terminal_attention_opened").prefersNeedsYouTab)
        XCTAssertFalse(DeepLinkRoute(hubId: "h1", sessionId: "s1", kind: "turn_completed").prefersNeedsYouTab)

        // URL path escaping must encode `/`, `?`, `#`, `&`, `=`
        let escaped = SyncEngine.escapePathSegment("a/b?c=1&d#2")
        XCTAssertFalse(escaped.contains("/"))
        XCTAssertFalse(escaped.contains("?"))
        XCTAssertFalse(escaped.contains("#"))
        XCTAssertFalse(escaped.contains("&"))
        XCTAssertFalse(escaped.contains("="))

        // SavedBarkTemplate Keychain roundtrip
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let tpl = SavedBarkTemplate(endpointUrl: "https://push.example.org", deviceKey: "KEY123456", encryptionKey: "12345678901234567890123456789012")
        try keychain.saveBarkTemplate(tpl)
        XCTAssertEqual(try keychain.loadBarkTemplate(), tpl)
        try keychain.deleteBarkTemplate()
        XCTAssertNil(try keychain.loadBarkTemplate())
    }

    // MARK: - 4. SyncEngine FIFO WS Ordering, turnsLimit Wiring, Safe HTTP 401 & Cron Refresh

    func testSyncEngineFifoWsOrderingTurnsLimitAndSafeHttp401() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-sync-track1-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let hub = HubProfile(
            id: "hub_fifo",
            name: "192.168.1.9:8787",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8787"],
            relay: nil,
            deviceId: "dev_fifo",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: nil,
            storagePolicy: .memoryOnly
        )
        try keychain.saveDeviceToken("tok_valid", hubId: hub.id)

        final class AuthMockFlags: @unchecked Sendable {
            private let lock = NSLock()
            private var _failDevicesMe = false
            private var _failNextRequest = false

            var failDevicesMe: Bool {
                get { lock.withLock { _failDevicesMe } }
                set { lock.withLock { _failDevicesMe = newValue } }
            }

            func setFailNext(_ value: Bool) {
                lock.withLock { _failNextRequest = value }
            }

            func consumeFailNext() -> Bool {
                lock.withLock {
                    let v = _failNextRequest
                    _failNextRequest = false
                    return v
                }
            }
        }
        let flags = AuthMockFlags()

        let mockTransport = MockTrack1Transport { method, path, _ in
            if path == "/api/v1/devices/me" {
                if flags.failDevicesMe {
                    throw HubTransportError.unauthorized
                }
                return HubHttpResponse(status: 200, headers: [:], body: Data(#"{"kind":"device"}"#.utf8))
            }
            if flags.consumeFailNext() {
                throw HubTransportError.unauthorized
            }
            if path.hasPrefix("/api/v1/bootstrap") {
                let json = """
                {
                  "authenticated": true,
                  "hubName": "Home Studio",
                  "profileName": "home",
                  "hubInstanceId": "hub_1122334455667788",
                  "latestSyncSeq": 5,
                  "networkBoundary": "lan",
                  "nodes": [],
                  "bots": [],
                  "sessions": [],
                  "projects": [],
                  "workstreams": [],
                  "inbox": { "generatedAt": 1, "pendingApprovals": [], "pendingDecisions": [], "pendingDrafts": [], "pendingTakeovers": [], "pendingTerminalAttention": [], "offlineNodes": [], "failedJobs": [], "actionableCount": 0, "totalCount": 0 }
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }
            if path.contains("/events") {
                let json = #"{"events":[],"hasMore":false}"#
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data(#"{"ok":true}"#.utf8))
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok_valid",
            identity: nil,
            enablePathMonitor: false,
            directFactory: { _, _, _ in mockTransport }
        )
        let delegate = await MainActor.run { RecordingSyncDelegate() }
        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: cache,
            deltaCoalesceMs: 30,
            delegate: delegate
        )

        try await engine.start()

        // Bootstrap metadata backfilled
        let metaCount = await MainActor.run { delegate.receivedMetadata.count }
        XCTAssertEqual(metaCount, 1)
        let firstHubName = await MainActor.run { delegate.receivedMetadata.first?.hubName }
        XCTAssertEqual(firstHubName, "Home Studio")

        // Verify turnsLimit & tail=250 / limit=250 query params on fetchSessionEvents
        _ = try await engine.fetchSessionEvents(sessionId: "sess_1")
        _ = try await engine.fetchSessionEvents(sessionId: "sess_1", beforeSeq: 500, limit: 250, turnsLimit: 10)
        let paths = mockTransport.recordedPaths
        XCTAssertTrue(paths.contains(where: { $0.contains("/api/v1/sessions/sess_1/events?") && $0.contains("tail=250") && $0.contains("turnsLimit=10") }))
        XCTAssertTrue(paths.contains(where: { $0.contains("/api/v1/sessions/sess_1/events?") && $0.contains("beforeSeq=500") && $0.contains("limit=250") && $0.contains("turnsLimit=10") }))

        // Strict FIFO WS ordering: rapid text_delta frames MUST coalesce in order AND flush strictly BEFORE assistant_final!
        for i in 1...10 {
            mockTransport.emitFrame(UiWsFrame(
                scope: "ephemeral",
                event: .object([
                    "sessionId": .string("sess_1"),
                    "delta": .object([
                        "type": .string("text_delta"),
                        "text": .string("\(i)-"),
                    ]),
                ]),
                syncSeq: nil,
                type: nil
            ))
        }
        mockTransport.emitFrame(UiWsFrame(
            scope: "durable",
            event: .object([
                "kind": .string("assistant_final"),
                "sessionId": .string("sess_1"),
                "seq": .number(20),
                "turnIndex": .number(1),
                "generation": .number(1),
                "payload": .object(["finalText": .string("1-2-3-4-5-6-7-8-9-10-")]),
                "createdAt": .number(1_700_000_000_100),
            ]),
            syncSeq: nil,
            type: nil
        ))
        mockTransport.emitFrame(UiWsFrame(
            scope: "durable",
            event: .object([
                "kind": .string("cron_updated"),
                "payload": .object(["action": .string("created")]),
                "createdAt": .number(1_700_000_000_200),
            ]),
            syncSeq: nil,
            type: nil
        ))

        try await Task.sleep(nanoseconds: 120_000_000)
        let (orderLog, cronCount) = await MainActor.run { (delegate.receivedOrderLog, delegate.cronUpdatedCount) }
        XCTAssertEqual(orderLog.first, "delta:1-2-3-4-5-6-7-8-9-10-")
        XCTAssertEqual(orderLog.last, "durable:assistant_final")
        XCTAssertEqual(cronCount, 1)

        // Transient HTTP 401 when `/api/v1/devices/me` returns 200 MUST NOT trigger self-destruct!
        flags.setFailNext(true)
        do {
            _ = try await engine.fetchSessionEvents(sessionId: "sess_1")
            XCTFail("Expected unauthorized error")
        } catch HubTransportError.unauthorized {
            // expected
        }
        let selfDestructAfterTransient = await MainActor.run { delegate.selfDestructReasons }
        XCTAssertTrue(selfDestructAfterTransient.isEmpty, "Transient 401 must NOT wipe device credentials")
        XCTAssertNotNil(try keychain.loadDeviceToken(hubId: hub.id))

        // Confirmed HTTP 401 when `/api/v1/devices/me` ALSO returns 401 MUST trigger self-destruct!
        flags.setFailNext(true)
        flags.failDevicesMe = true
        do {
            _ = try await engine.fetchSessionEvents(sessionId: "sess_1")
            XCTFail("Expected unauthorized error")
        } catch HubTransportError.unauthorized {
            // expected
        }
        let selfDestructAfterConfirmed = await MainActor.run { delegate.selfDestructReasons }
        XCTAssertEqual(selfDestructAfterConfirmed.count, 1)
        XCTAssertNil(try keychain.loadDeviceToken(hubId: hub.id))
    }

    // MARK: - 5. MultiHubStore switchHub Isolation, ScenePhase (.inactive vs .background), Optimistic Dedupe & Alerts

    @MainActor
    func testMultiHubStoreSwitchHubIsolationAndScenePhaseInactiveVsBackground() async throws {
        let suiteName = "nous.test.track1.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let store = MultiHubStore(keychain: keychain, userDefaults: defaults)

        let hubA = HubProfile(
            id: "hub_a",
            name: "Home Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8787"],
            relay: nil,
            deviceId: "dev_a",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: nil,
            storagePolicy: .memoryOnly
        )
        let hubB = HubProfile(
            id: "hub_b",
            name: "Work Hub",
            profileName: "work",
            networkBoundary: .intranetOnly,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_b",
            deviceFingerprint: String(repeating: "b", count: 64),
            hubFingerprint: nil,
            storagePolicy: .memoryOnly
        )

        store.loadShowcaseState(
            hubs: [hubA, hubB],
            activeHubId: hubA.id,
            connectionStatus: ConnectionStatus(badge: .directLan, rttMs: 5),
            snapshot: CachedHubSnapshot(
                latestSyncSeq: 10,
                bots: [BotSummary(id: "bot_a", name: "Alpha", slug: "alpha")],
                sessions: [SessionSummary(id: "sess_a", botId: "bot_a", nodeId: "n1", title: "Alpha Session")]
            ),
            eventsBySessionId: [:],
            cronJobs: [CronJobRecord(id: "cron_a", name: "Daily Check")],
            providerCatalog: [ProviderCatalogEntry(id: "codex-acp", label: "Codex", defaultModel: "gpt-5.4", models: [])],
            pairedDevices: [ClientDeviceRecord(deviceId: "dev_a", label: "iPhone", platform: "ios")]
        )

        XCTAssertEqual(store.cronJobs.count, 1)
        XCTAssertEqual(store.providerCatalog.count, 1)
        XCTAssertEqual(store.pairedDevices.count, 1)
        XCTAssertEqual(store.snapshot.sessions.count, 1)

        // Switching hubs MUST clear cronJobs, providerCatalog, pairedDevices, and stale snapshot
        await store.switchHub(to: hubB.id)
        XCTAssertEqual(store.activeHubId, hubB.id)
        XCTAssertTrue(store.cronJobs.isEmpty)
        XCTAssertTrue(store.providerCatalog.isEmpty)
        XCTAssertTrue(store.pairedDevices.isEmpty)
        XCTAssertTrue(store.snapshot.sessions.isEmpty)
        XCTAssertTrue(store.snapshot.bots.isEmpty)

        // Rename hub works cleanly
        store.renameHub(hubB.id, to: "Work Primary")
        XCTAssertEqual(store.hubs.first(where: { $0.id == hubB.id })?.name, "Work Primary")

        // Scene phase `.inactive` (Face ID / alert) vs `.background`
        store.handleScenePhaseChanged(.inactive)
        XCTAssertFalse(store.isAppActive)
        store.handleScenePhaseChanged(.active)
        XCTAssertTrue(store.isAppActive)

        // Optimistic user bubble dedupe MUST NOT swallow a new repeated short prompt ("continue")
        let oldDurable = SessionEvent(
            seq: 2,
            eventId: "ev_old_2",
            sessionId: "sess_1",
            turnIndex: 1,
            generation: 1,
            kind: "user_msg",
            payload: .object(["text": .string("continue")]),
            createdAt: 1_700_000_000_000
        )
        let newOptimistic = SessionEvent(
            seq: 15,
            eventId: "optimistic-new-turn",
            sessionId: "sess_1",
            turnIndex: 5,
            generation: 1,
            kind: "user_msg",
            payload: .object(["text": .string("continue")]),
            createdAt: 1_700_001_000_000 // 1000s later, turn 5 vs turn 1
        )
        let merged = MultiHubStore.mergeSessionEvents(existing: [oldDurable], incoming: [newOptimistic])
        XCTAssertEqual(merged.count, 2, "New turn optimistic 'continue' must not be deduplicated against turn 1")

        // MobileAlertTracker handles browser_takeover_req, terminal_attention_opened, and failedJobs
        var tracker = MobileAlertTracker()
        _ = tracker.ingestSnapshot(CachedHubSnapshot(), hubId: "hub_a")
        let nextSnap = CachedHubSnapshot(
            inbox: InboxPayload(
                generatedAt: 1_700_000_000_500,
                pendingApprovals: [],
                pendingDecisions: [],
                pendingTakeovers: [
                    BrowserTakeover(
                        id: "tk_1",
                        sessionId: "sess_1",
                        botId: "bot_a",
                        botName: "Alpha",
                        nodeId: "n1",
                        profileId: "default",
                        reason: "SSO login expired"
                    )
                ],
                pendingTerminalAttention: [
                    TerminalAttention(
                        id: "ta_1",
                        nodeId: "n1",
                        nodeName: "Mac Mini",
                        terminalAddress: "term-1",
                        terminalName: "Deploy Shell",
                        state: "waiting_input",
                        snippet: "Confirm production deploy? [y/N]",
                        lastSeenAt: 1_700_000_000_500
                    )
                ],
                failedJobs: [
                    FailedJob(
                        jobId: "job_fail_1",
                        runId: "run_1",
                        sessionId: "sess_1",
                        botId: "bot_a",
                        nodeId: "n1",
                        sessionTitle: "Build",
                        errorText: "Process exited 1",
                        createdAt: 1_700_000_000_500
                    )
                ]
            )
        )
        let alerts = tracker.ingestSnapshot(nextSnap, hubId: "hub_a")
        XCTAssertEqual(alerts.count, 3)
        XCTAssertTrue(alerts.contains(where: { $0.kind == .browserTakeoverReq && $0.prefersNeedsYouTab }))
        XCTAssertTrue(alerts.contains(where: { $0.kind == .terminalAttentionOpened && $0.prefersNeedsYouTab }))
        XCTAssertTrue(alerts.contains(where: { $0.kind == .turnFailed }))
    }

    // MARK: - 6. SessionSummary activeSidechatsCount Decoding & SyncEngine SideChat Isolation

    func testSessionSummaryDecodesActiveSidechatsCountAndPreservesHasActiveSidechats() throws {
        let withActiveJson = """
        {
          "id": "sess_parent_1",
          "botId": "bot_1",
          "nodeId": "node_1",
          "provider": "codex-acp",
          "model": "gpt-5.4",
          "status": "idle",
          "activeSidechatsCount": 2,
          "updatedAt": 1700000000100
        }
        """
        let decodedActive = try JSONDecoder().decode(SessionSummary.self, from: Data(withActiveJson.utf8))
        XCTAssertEqual(decodedActive.activeSidechatsCount, 2)
        XCTAssertTrue(decodedActive.hasActiveSidechats)

        // Encode & re-decode roundtrip preserves activeSidechatsCount
        let reEncoded = try JSONEncoder().encode(decodedActive)
        let roundTripped = try JSONDecoder().decode(SessionSummary.self, from: reEncoded)
        XCTAssertEqual(roundTripped.activeSidechatsCount, 2)
        XCTAssertTrue(roundTripped.hasActiveSidechats)

        // Zero active sidechats decodes as 0 and hasActiveSidechats == false
        let withZeroJson = """
        {
          "id": "sess_parent_zero",
          "botId": "bot_1",
          "nodeId": "node_1",
          "provider": "codex-acp",
          "model": "gpt-5.4",
          "status": "idle",
          "activeSidechatsCount": 0
        }
        """
        let decodedZero = try JSONDecoder().decode(SessionSummary.self, from: Data(withZeroJson.utf8))
        XCTAssertEqual(decodedZero.activeSidechatsCount, 0)
        XCTAssertFalse(decodedZero.hasActiveSidechats)

        // Omitted field decodes as nil and hasActiveSidechats == false
        let omittedJson = """
        {
          "id": "sess_parent_omitted",
          "botId": "bot_1",
          "nodeId": "node_1",
          "provider": "codex-acp",
          "model": "gpt-5.4",
          "status": "idle"
        }
        """
        let decodedOmitted = try JSONDecoder().decode(SessionSummary.self, from: Data(omittedJson.utf8))
        XCTAssertNil(decodedOmitted.activeSidechatsCount)
        XCTAssertFalse(decodedOmitted.hasActiveSidechats)

        // Backward-compatible memberwise init defaults activeSidechatsCount to nil
        let defaultInit = SessionSummary(id: "sess_init_default", botId: "bot_1", nodeId: "node_1")
        XCTAssertNil(defaultInit.activeSidechatsCount)
        XCTAssertFalse(defaultInit.hasActiveSidechats)

        let explicitInit = SessionSummary(
            id: "sess_init_active",
            botId: "bot_1",
            nodeId: "node_1",
            activeSidechatsCount: 1
        )
        XCTAssertEqual(explicitInit.activeSidechatsCount, 1)
        XCTAssertTrue(explicitInit.hasActiveSidechats)
    }

    func testSyncEngineExcludesSidechatSessionsAcrossBootstrapDeltaAndCacheHydration() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-sync-sidechat-filter-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let hub = HubProfile(
            id: "hub_sidechat_filter",
            name: "Filter Test Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8787"],
            relay: nil,
            deviceId: "dev_filter",
            deviceFingerprint: String(repeating: "c", count: 64),
            hubFingerprint: nil,
            storagePolicy: .memoryOnly
        )
        try keychain.saveDeviceToken("tok_filter", hubId: hub.id)

        // Pre-seed cache with a stray sidechat session to verify cache hydration strips it immediately
        let cachedWithStray = CachedHubSnapshot(
            latestSyncSeq: 0,
            sessions: [
                SessionSummary(id: "sess_cached_parent", botId: "bot_1", nodeId: "node_1", updatedAt: 100),
                SessionSummary(id: "side_cached_leak", botId: "bot_1", nodeId: "node_1", edgeKind: "sidechat", updatedAt: 101),
            ]
        )
        try await cache.saveSnapshot(cachedWithStray, hubId: hub.id, policy: hub.storagePolicy)

        let mockTransport = MockTrack1Transport { _, path, _ in
            if path.hasPrefix("/api/v1/bootstrap") {
                let json = """
                {
                  "authenticated": true,
                  "latestSyncSeq": 10,
                  "nodes": [],
                  "bots": [],
                  "projects": [],
                  "workstreams": [],
                  "sessions": [
                    {
                      "id": "sess_parent_1",
                      "botId": "bot_1",
                      "nodeId": "node_1",
                      "edgeKind": "root",
                      "provider": "codex-acp",
                      "model": "gpt-5.4",
                      "status": "idle",
                      "activeSidechatsCount": 1,
                      "updatedAt": 1700000001000
                    },
                    {
                      "id": "side_boot_prefix",
                      "botId": "bot_1",
                      "nodeId": "node_1",
                      "edgeKind": "root",
                      "provider": "codex-acp",
                      "model": "gpt-5.4",
                      "status": "running",
                      "updatedAt": 1700000001500
                    },
                    {
                      "id": "sess_boot_edge_sidechat",
                      "botId": "bot_1",
                      "nodeId": "node_1",
                      "edgeKind": "sidechat",
                      "provider": "codex-acp",
                      "model": "gpt-5.4",
                      "status": "running",
                      "updatedAt": 1700000001600
                    }
                  ],
                  "inbox": { "generatedAt": 1, "pendingApprovals": [], "pendingDecisions": [], "pendingDrafts": [], "pendingTakeovers": [], "pendingTerminalAttention": [], "offlineNodes": [], "failedJobs": [], "actionableCount": 0, "totalCount": 0 }
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }

            if path.hasPrefix("/api/v1/sync/delta") {
                let json = """
                {
                  "reset": false,
                  "latestSyncSeq": 11,
                  "hasMore": false,
                  "upserts": {
                    "bots": [],
                    "nodes": [],
                    "workstreams": [],
                    "sessions": [
                      {
                        "id": "sess_parent_1",
                        "botId": "bot_1",
                        "nodeId": "node_1",
                        "edgeKind": "root",
                        "provider": "codex-acp",
                        "model": "gpt-5.4",
                        "status": "idle",
                        "activeSidechatsCount": 2,
                        "updatedAt": 1700000002000
                      },
                      {
                        "id": "side_delta_prefix",
                        "botId": "bot_1",
                        "nodeId": "node_1",
                        "edgeKind": "root",
                        "provider": "codex-acp",
                        "model": "gpt-5.4",
                        "status": "running",
                        "updatedAt": 1700000002500
                      },
                      {
                        "id": "sess_delta_edge_sidechat",
                        "botId": "bot_1",
                        "nodeId": "node_1",
                        "edgeKind": "sidechat",
                        "provider": "codex-acp",
                        "model": "gpt-5.4",
                        "status": "running",
                        "updatedAt": 1700000002600
                      },
                      {
                        "id": "sess_normal_2",
                        "botId": "bot_1",
                        "nodeId": "node_1",
                        "edgeKind": "root",
                        "provider": "codex-acp",
                        "model": "gpt-5.4",
                        "status": "idle",
                        "updatedAt": 1700000001800
                      }
                    ]
                  },
                  "deletes": []
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }

            if path.contains("/sessions/side_delta_prefix/events") {
                let json = """
                {
                  "events": [],
                  "hasMore": false,
                  "session": {
                    "id": "side_delta_prefix",
                    "botId": "bot_1",
                    "nodeId": "node_1",
                    "edgeKind": "sidechat",
                    "provider": "codex-acp",
                    "model": "gpt-5.4",
                    "status": "running",
                    "updatedAt": 1700000003000
                  }
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }

            return HubHttpResponse(status: 200, headers: [:], body: Data(#"{"ok":true}"#.utf8))
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok_filter",
            identity: nil,
            enablePathMonitor: false,
            directFactory: { _, _, _ in mockTransport }
        )
        let delegate = await MainActor.run { RecordingSyncDelegate() }
        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: cache,
            deltaCoalesceMs: 0,
            delegate: delegate
        )

        // 1. Cache hydration + bootstrap merge must exclude both prefix and edgeKind sidechats while keeping parent with activeSidechatsCount
        try await engine.start()
        let hydratedAndBootSnapshots = await MainActor.run { delegate.receivedSnapshots }
        XCTAssertGreaterThanOrEqual(hydratedAndBootSnapshots.count, 2)
        XCTAssertEqual(hydratedAndBootSnapshots.first?.sessions.map(\.id), ["sess_cached_parent"])
        XCTAssertTrue(hydratedAndBootSnapshots.allSatisfy { !$0.sessions.contains(where: \.isSidechatSession) })
        let bootSnap = await engine.currentSnapshot()
        XCTAssertEqual(bootSnap.sessions.map(\.id), ["sess_parent_1"])
        XCTAssertEqual(bootSnap.sessions.first?.activeSidechatsCount, 1)
        XCTAssertEqual(bootSnap.sessions.first?.hasActiveSidechats, true)

        // 2. Delta applyDelta must exclude sidechat upserts while updating parent's activeSidechatsCount and keeping normal sessions
        try await engine.refreshDelta()
        let deltaSnap = await engine.currentSnapshot()
        XCTAssertEqual(deltaSnap.sessions.map(\.id), ["sess_parent_1", "sess_normal_2"])
        XCTAssertEqual(deltaSnap.sessions.first(where: { $0.id == "sess_parent_1" })?.activeSidechatsCount, 2)
        XCTAssertNil(deltaSnap.sessions.first(where: { $0.id == "sess_normal_2" })?.activeSidechatsCount)

        // 3. Fetching events for a sidechat session whose payload includes `session` must NOT leak it into snapshot.sessions
        _ = try await engine.fetchSessionEvents(sessionId: "side_delta_prefix")
        let postEventsSnap = await engine.currentSnapshot()
        XCTAssertEqual(postEventsSnap.sessions.map(\.id), ["sess_parent_1", "sess_normal_2"])
        XCTAssertFalse(postEventsSnap.sessions.contains(where: \.isSidechatSession))

        await engine.stop()
    }
}
