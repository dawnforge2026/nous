import Foundation
import Network
import XCTest
@testable import NousCore

private final class RecordingSharedTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge
    let endpointDescription: String

    private let lock = NSLock()
    private var _requests: [(method: String, path: String, body: String)] = []
    private var _closeCount: Int = 0
    private var _wsOpenCount: Int = 0
    private var _wsFrameHandler: (@Sendable (UiWsFrame) -> Void)?
    private var _shouldFailPing: Bool

    var requestHandler: (@Sendable (String, String, Data?) throws -> HubHttpResponse)?

    init(
        kind: ConnectionBadge = .e2eeRelay,
        endpoint: String = "wss://relay.example.org/ws",
        shouldFailPing: Bool = false
    ) {
        self.transportKind = kind
        self.endpointDescription = endpoint
        self._shouldFailPing = shouldFailPing
    }

    var requests: [(method: String, path: String, body: String)] {
        lock.withLock { _requests }
    }

    var closeCount: Int {
        lock.withLock { _closeCount }
    }

    var wsOpenCount: Int {
        lock.withLock { _wsOpenCount }
    }

    func setShouldFailPing(_ value: Bool) {
        lock.withLock { _shouldFailPing = value }
    }

    func emitWsFrame(_ frame: UiWsFrame) {
        let handler = lock.withLock { _wsFrameHandler }
        handler?(frame)
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let bodyStr = body.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        lock.withLock {
            _requests.append((method: method, path: path, body: bodyStr))
        }
        if let handler = requestHandler {
            return try handler(method, path, body)
        }
        return HubHttpResponse(status: 200, headers: [:], body: Data("{}".utf8))
    }

    func openUiEventStream(
        activeSessionId: String?,
        ephemeralMode: UiWsEphemeralMode,
        onFrame: @escaping @Sendable (UiWsFrame) -> Void,
        onClose: @escaping @Sendable (Int, String) -> Void
    ) async throws -> UiEventStreamHandle {
        lock.withLock {
            _wsOpenCount += 1
            _wsFrameHandler = onFrame
        }
        return UiEventStreamHandle(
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
        throw HubTransportError.uploadFailed("unused")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int {
        let fail = lock.withLock { _shouldFailPing }
        if fail {
            throw HubTransportError.disconnected("mock offline")
        }
        return 12
    }

    func close() async {
        lock.withLock { _closeCount += 1 }
    }
}

private final class LockedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Bool
    init(_ initial: Bool) { _value = initial }
    var value: Bool {
        get { lock.withLock { _value } }
        set { lock.withLock { _value = newValue } }
    }
}

private final class LockedCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = 0
    func increment() { lock.withLock { _value += 1 } }
    var value: Int { lock.withLock { _value } }
}

private final class LockedStrings: @unchecked Sendable {
    private let lock = NSLock()
    private var _values: [String] = []
    func append(_ s: String) { lock.withLock { _values.append(s) } }
    var values: [String] { lock.withLock { _values } }
}

@MainActor
private final class SpySyncDelegate: SyncEngineDelegate {
    var snapshots: [CachedHubSnapshot] = []
    var statuses: [ConnectionStatus] = []
    var nativeMetaUpdates: [SessionNativeMetaUpdate] = []

    func syncEngineDidUpdateSnapshot(_ snapshot: CachedHubSnapshot) {
        snapshots.append(snapshot)
    }

    func syncEngineDidUpdateConnection(_ status: ConnectionStatus) {
        statuses.append(status)
    }

    func syncEngineDidReceiveEphemeralDelta(_ delta: LiveStreamDelta) {}
    func syncEngineDidReceiveDurableEvent(_ event: SessionEvent) {}
    func syncEngineDidFollowRollover(from oldSessionId: String, to newSessionId: String) {}
    func syncEngineDidSelfDestruct(hubId: String, reason: String) {}

    func syncEngineDidReceiveNativeMeta(_ update: SessionNativeMetaUpdate) {
        nativeMetaUpdates.append(update)
    }
}

final class RelayReconnectHardeningTests: XCTestCase {
    private func makeTestHub(
        id: String = "hub_hardening",
        boundary: NetworkBoundary = .lanWithRelay,
        directUrls: [String] = ["http://127.0.0.1:8790"],
        withRelay: Bool = true
    ) -> (HubProfile, NousIdentity, NousIdentity) {
        let hubIdentity = NousIdentity()
        let peerIdentity = NousIdentity()
        let relay = withRelay
            ? PairingQrRelayInfo(
                url: "wss://relay.example.org/ws",
                roomId: hubIdentity.fingerprint,
                hubFingerprint: hubIdentity.fingerprint,
                hubPublicKeyPem: hubIdentity.publicKeyPem
            )
            : nil
        let profile = HubProfile(
            id: id,
            name: "Hardening Hub",
            profileName: "oss",
            networkBoundary: boundary,
            directUrls: directUrls,
            relay: relay,
            deviceId: "dev_hardening",
            deviceFingerprint: peerIdentity.fingerprint,
            hubFingerprint: hubIdentity.fingerprint,
            storagePolicy: .memoryOnly
        )
        return (profile, hubIdentity, peerIdentity)
    }

    private func makeEstablishedCipher(
        hubIdentity: NousIdentity,
        peerIdentity: NousIdentity,
        roomId: String
    ) throws -> E2eeTunnelCipher {
        let peerHs = try E2eeHandshake.createSignedHandshakeHello(
            identity: peerIdentity,
            role: .peer,
            roomId: roomId,
            expectedPeerFingerprint: hubIdentity.fingerprint
        )
        let hubHs = try E2eeHandshake.createSignedHandshakeHello(
            identity: hubIdentity,
            role: .hub,
            roomId: roomId,
            expectedPeerFingerprint: peerIdentity.fingerprint
        )
        let hubEphPub = try E2eeHandshake.verifySignedHandshakeHello(
            hello: hubHs.hello,
            expectedRole: .hub,
            expectedRoomId: roomId,
            expectedLocalFingerprint: peerIdentity.fingerprint,
            remoteIdentityPublicKeyPem: hubIdentity.publicKeyPem
        )
        let keys = try E2eeHandshake.deriveSessionKeys(
            localRole: .peer,
            roomId: roomId,
            hubHello: hubHs.hello,
            peerHello: peerHs.hello,
            localEphemeralPrivateKeyRaw: peerHs.ephemeralPrivateKeyRaw,
            remoteEphemeralPublicKey: hubEphPub
        )
        return E2eeTunnelCipher(keys: keys)
    }

    // MARK: - 1. Shared Transport Reuse (Zero Throwaway SmartRouters)

    @MainActor
    func testNativeCapabilitiesAndSubagentsReuseSharedTransportWithoutClosing() async throws {
        let (hub, _, peerIdentity) = makeTestHub(directUrls: [])
        let sharedTransport = RecordingSharedTransport(kind: .e2eeRelay, endpoint: "wss://relay.example.org/ws")
        let factoryCalls = LockedCounter()

        sharedTransport.requestHandler = { method, path, _ in
            if path.contains("/native-capabilities") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"provider":"claude-acp","availableCommands":[],"availableModes":[],"supportsCompact":true,"updatedAt":10}"#.utf8)
                )
            }
            if path.hasSuffix("/mode") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"sessionId":"sess_1","currentModeId":"plan"}"#.utf8)
                )
            }
            if path.hasSuffix("/config-option") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"sessionId":"sess_1","configId":"fast","value":"on"}"#.utf8)
                )
            }
            if path.hasSuffix("/compact") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"ok":true,"sessionId":"sess_1","accepted":true}"#.utf8)
                )
            }
            if path.contains("/subagents/sub_1/events") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"sessionId":"sess_1","subagentId":"sub_1","events":[],"hasMore":false,"totalCount":0,"errorCount":0}"#.utf8)
                )
            }
            if path.contains("/subagents") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"sessionId":"sess_1","subagents":[{"subagentId":"sub_1","sessionId":"sess_1","turnIndex":1,"role":"Researcher","status":"completed","startedAt":100}]}"#.utf8)
                )
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data("{}".utf8))
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            enablePathMonitor: false,
            relayFactory: { _, _, _, _ in
                factoryCalls.increment()
                return sharedTransport
            }
        )
        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: EncryptedCacheStore(keychain: KeychainStore(backing: InMemoryKeychainBacking()))
        )
        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            userDefaults: UserDefaults(suiteName: "org.nous.test.\(UUID().uuidString)") ?? .standard
        )
        store.activeEngine = engine

        let caps = try await engine.fetchSessionNativeCapabilities(sessionId: "sess_1")
        XCTAssertEqual(caps.provider, "claude-acp")
        let modeRes = try await engine.setSessionMode(sessionId: "sess_1", modeId: "plan")
        XCTAssertEqual(modeRes.currentModeId, "plan")
        let cfgRes = try await engine.setSessionConfigOption(sessionId: "sess_1", configId: "fast", value: "on")
        XCTAssertEqual(cfgRes.value, "on")
        let compactRes = try await engine.triggerSessionCompact(sessionId: "sess_1")
        XCTAssertEqual(compactRes.sessionId, "sess_1")

        let subRes = try await store.fetchSessionSubagents(sessionId: "sess_1", turnIndex: 1)
        XCTAssertEqual(subRes.subagents.map(\.subagentId), ["sub_1"])
        let subEvts = try await store.fetchSubagentEvents(sessionId: "sess_1", subagentId: "sub_1")
        XCTAssertEqual(subEvts.subagentId, "sub_1")

        XCTAssertEqual(factoryCalls.value, 1, "All native capability & subagent calls MUST reuse the single shared transport")
        XCTAssertEqual(sharedTransport.closeCount, 0, "Shared transport MUST NEVER be closed after a single RPC")
        XCTAssertEqual(sharedTransport.requests.count, 6)
        await engine.stop()
    }

    // MARK: - 2. RelayTransport Post-Handshake Disconnect & Concurrent Waiter Cancel

    func testRelayTransportPostHandshakeRejectAndUndeliverableTearDownTunnel() async throws {
        let (_, hubIdentity, peerIdentity) = makeTestHub()
        let revokedReasons = LockedStrings()
        let relay = try RelayTransport(
            relayUrl: "wss://relay.example.org/ws",
            roomId: hubIdentity.fingerprint,
            peerIdentity: peerIdentity,
            hubPublicKeyPem: hubIdentity.publicKeyPem,
            keepaliveIntervalSeconds: 0,
            onRevoked: { reason in
                revokedReasons.append(reason)
            }
        )

        // Case A: post-handshake `undeliverable` (TARGET_OFFLINE) tears down zombie tunnel
        let cipherA = try makeEstablishedCipher(hubIdentity: hubIdentity, peerIdentity: peerIdentity, roomId: hubIdentity.fingerprint)
        await relay.installCipherForTesting(cipherA)
        var established = await relay.isEstablishedForTesting
        XCTAssertTrue(established)

        await relay.injectRawRelayTextForTesting(#"{"type":"undeliverable","reason":"TARGET_OFFLINE"}"#)
        established = await relay.isEstablishedForTesting
        XCTAssertFalse(established, "Post-handshake undeliverable MUST tear down zombie E2EE tunnel")
        XCTAssertTrue(revokedReasons.values.isEmpty)

        // Case B: post-handshake `handshake_reject` (NO_ACTIVE_SESSION) tears down tunnel without revoking
        let cipherB = try makeEstablishedCipher(hubIdentity: hubIdentity, peerIdentity: peerIdentity, roomId: hubIdentity.fingerprint)
        await relay.installCipherForTesting(cipherB)
        await relay.injectRawRelayTextForTesting(#"{"type":"forward","data":{"type":"handshake_reject","reason":"NO_ACTIVE_SESSION"}}"#)
        established = await relay.isEstablishedForTesting
        XCTAssertFalse(established, "Post-handshake handshake_reject MUST tear down zombie E2EE tunnel")
        XCTAssertTrue(revokedReasons.values.isEmpty)

        // Case C: post-handshake `handshake_reject` (PEER_REVOKED) tears down tunnel AND notifies revocation
        let cipherC = try makeEstablishedCipher(hubIdentity: hubIdentity, peerIdentity: peerIdentity, roomId: hubIdentity.fingerprint)
        await relay.installCipherForTesting(cipherC)
        await relay.injectRawRelayTextForTesting(#"{"type":"forward","data":{"type":"handshake_reject","reason":"PEER_REVOKED"}}"#)
        established = await relay.isEstablishedForTesting
        XCTAssertFalse(established)
        XCTAssertEqual(revokedReasons.values, ["PEER_REVOKED"])
    }

    func testRelayTransportCancellingOneConnectWaiterDoesNotCancelOtherWaiters() async throws {
        // Spin up a local loopback TCP listener that accepts connections without completing WS handshake
        let listener = try NWListener(using: .tcp, on: .any)
        let readyExp = expectation(description: "listener ready")
        let queue = DispatchQueue(label: "org.nous.test.relay.waiter")
        listener.newConnectionHandler = { conn in
            conn.start(queue: queue)
        }
        listener.stateUpdateHandler = { state in
            if case .ready = state {
                readyExp.fulfill()
            }
        }
        listener.start(queue: queue)
        await fulfillment(of: [readyExp], timeout: 3.0)
        defer { listener.cancel() }

        guard let port = listener.port?.rawValue else {
            XCTFail("Failed to allocate loopback port")
            return
        }

        let (_, hubIdentity, peerIdentity) = makeTestHub()
        let relay = try RelayTransport(
            relayUrl: "ws://127.0.0.1:\(port)/ws",
            roomId: hubIdentity.fingerprint,
            peerIdentity: peerIdentity,
            hubPublicKeyPem: hubIdentity.publicKeyPem,
            allowLocalInsecureWs: true,
            keepaliveIntervalSeconds: 0
        )

        let waiter1 = Task { try await relay.connect(timeoutSeconds: 0.45) }
        let waiter2 = Task { try await relay.connect(timeoutSeconds: 0.45) }

        try? await Task.sleep(nanoseconds: 60_000_000)
        waiter1.cancel()

        do {
            _ = try await waiter1.value
            XCTFail("Expected cancelled waiter1 to throw")
        } catch is CancellationError {
            // Expected
        }

        // Waiter 2 MUST NOT receive CancellationError; it should keep waiting until handshake timeout
        do {
            _ = try await waiter2.value
            XCTFail("Expected waiter2 to time out against silent TCP listener")
        } catch is CancellationError {
            XCTFail("Cancelling waiter1 MUST NOT cancel in-flight connect for waiter2")
        } catch let err as HubTransportError {
            if case .timeout = err {
                // Expected
            } else {
                // Some OS stacks may close/disconnect; any non-CancellationError confirms shared connect survived waiter1 cancel
            }
        }
        await relay.close()
    }

    // MARK: - 3. Cold-Launch Reconnect, Foreground ensureRealtimeConnected & Cellular Offline Relay Recovery

    @MainActor
    func testColdLaunchFailureSchedulesReconnectAndEnsureRealtimeReopensWs() async throws {
        let (hub, _, peerIdentity) = makeTestHub(boundary: .intranetOnly, withRelay: false)
        let shouldFail = LockedFlag(true)
        let transport = RecordingSharedTransport(kind: .directLan, endpoint: "http://127.0.0.1:8790", shouldFailPing: true)
        transport.requestHandler = { _, path, _ in
            if path.contains("/api/v1/bootstrap") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"latestSyncSeq":5,"bots":[],"nodes":[],"projects":[],"workstreams":[],"sessions":[],"inbox":{"generatedAt":0,"pendingApprovals":[],"pendingDecisions":[],"pendingDrafts":[],"pendingTakeovers":[],"pendingTerminalAttention":[]}}"#.utf8)
                )
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data("{}".utf8))
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            enablePathMonitor: false,
            directFactory: { _, _, _ in
                transport.setShouldFailPing(shouldFail.value)
                return transport
            }
        )
        let delegate = SpySyncDelegate()
        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: EncryptedCacheStore(keychain: KeychainStore(backing: InMemoryKeychainBacking())),
            reconnectBackoffSeconds: [0.05, 0.05],
            delegate: delegate
        )

        do {
            try await engine.start()
            XCTFail("Expected cold-launch start() to throw while offline")
        } catch {
            // Expected initial offline error
        }

        // Bring network online — scheduled reconnect loop MUST recover automatically
        shouldFail.value = false
        transport.setShouldFailPing(false)

        for _ in 0..<30 {
            if delegate.statuses.last?.badge == .directLan && transport.wsOpenCount >= 1 {
                break
            }
            try? await Task.sleep(nanoseconds: 40_000_000)
        }

        XCTAssertEqual(delegate.statuses.last?.badge, .directLan, "Cold-launch offline MUST auto-recover via scheduleReconnect()")
        let initialWsOpens = transport.wsOpenCount
        XCTAssertGreaterThanOrEqual(initialWsOpens, 1)

        // Foreground resume check must reopen realtime WS cleanly
        await engine.ensureRealtimeConnected()
        XCTAssertEqual(transport.wsOpenCount, initialWsOpens + 1, "ensureRealtimeConnected() MUST reopen /ws/ui stream")
        await engine.stop()
    }

    func testSmartRouterOfflineCellularTransitionProbesRelayAndRespectsIntranetOnly() async throws {
        // Case A: lan_with_relay recovers via Relay when offline & Direct unreachable
        let (hub, _, peerIdentity) = makeTestHub(boundary: .lanWithRelay, directUrls: ["http://127.0.0.1:8790"], withRelay: true)
        let hotSwitchCount = LockedCounter()
        let relayTransport = RecordingSharedTransport(kind: .e2eeRelay, endpoint: "wss://relay.example.org/ws", shouldFailPing: false)
        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            directHeadStartMs: 20,
            enablePathMonitor: false,
            directFactory: { _, _, _ in
                RecordingSharedTransport(kind: .directLan, endpoint: "http://127.0.0.1:8790", shouldFailPing: true)
            },
            relayFactory: { _, _, _, _ in
                relayTransport
            },
            onTransportChanged: { _, status in
                if status.badge == .e2eeRelay {
                    hotSwitchCount.increment()
                }
            }
        )

        _ = try await router.resolveTransport()
        await router.markOfflineIfNeeded()
        var status = await router.status
        XCTAssertEqual(status.badge, .offline)

        await router.handleNetworkTransition(interfaceKind: .cellular)
        status = await router.status
        XCTAssertEqual(status.badge, .e2eeRelay, "Offline cellular transition MUST recover via E2EE Relay when Direct fails")
        XCTAssertEqual(hotSwitchCount.value, 1)
        await router.stop()

        // Case B: intranet_only NEVER dials Relay even when offline on cellular
        let (intranetHub, _, intranetPeer) = makeTestHub(boundary: .intranetOnly, directUrls: ["http://127.0.0.1:8790"], withRelay: true)
        let intranetRelayCalls = LockedCounter()
        let intranetRouter = SmartRouter(
            hub: intranetHub,
            deviceToken: "tok",
            identity: intranetPeer,
            enablePathMonitor: false,
            directFactory: { _, _, _ in
                RecordingSharedTransport(kind: .directLan, endpoint: "http://127.0.0.1:8790", shouldFailPing: true)
            },
            relayFactory: { _, _, _, _ in
                intranetRelayCalls.increment()
                return RecordingSharedTransport(kind: .e2eeRelay, endpoint: "wss://relay.example.org/ws", shouldFailPing: false)
            }
        )
        _ = try? await intranetRouter.resolveTransport()
        await intranetRouter.markOfflineIfNeeded()
        await intranetRouter.handleNetworkTransition(interfaceKind: .cellular)
        XCTAssertEqual(intranetRelayCalls.value, 0, "Layer 5 intranet_only guard MUST still block Relay on offline cellular recovery")
        await intranetRouter.stop()
    }

    // MARK: - 4. Resilient Forward-Compatible Codable Enums & SessionEventsResponse.subagentSummaries

    @MainActor
    func testResilientEnumDecodingAndSubagentSummariesMergeInStore() async throws {
        let decoder = JSONDecoder()

        let derived = try decoder.decode(SessionDerivedState.self, from: Data(#""future_quantum_state""#.utf8))
        XCTAssertEqual(derived, .idle)

        let risk = try decoder.decode(ApprovalRiskTier.self, from: Data(#""ultra_critical_l3""#.utf8))
        XCTAssertEqual(risk, .hardL2, "Unknown ApprovalRiskTier MUST fail-safe to .hardL2")

        let boundary = try decoder.decode(NetworkBoundary.self, from: Data(#""mesh_zero_trust""#.utf8))
        XCTAssertEqual(boundary, .localOnly)

        let pushProvider = try decoder.decode(DevicePushProvider.self, from: Data(#""ntfy_future""#.utf8))
        XCTAssertEqual(pushProvider, .webhook)

        // Decode SessionEventsResponse containing `subagentSummaries`
        let eventsJson = """
        {
          "events": [
            { "seq": 5, "sessionId": "sess_sub", "turnIndex": 2, "generation": 1, "kind": "assistant_final", "payload": {"text": "Done"}, "createdAt": 200 }
          ],
          "hasMore": true,
          "subagentSummaries": [
            { "subagentId": "sub_2", "sessionId": "sess_sub", "turnIndex": 2, "role": "Verifier", "status": "completed", "startedAt": 150 }
          ]
        }
        """
        let decodedRes = try decoder.decode(SessionEventsResponse.self, from: Data(eventsJson.utf8))
        XCTAssertEqual(decodedRes.subagentSummaries?.map(\.subagentId), ["sub_2"])

        // Verify MultiHubStore merges `subagentSummaries` across openSession & loadEarlierSessionEvents
        let (hub, _, peerIdentity) = makeTestHub(directUrls: [])
        let transport = RecordingSharedTransport(kind: .e2eeRelay)
        transport.requestHandler = { _, path, _ in
            if path.contains("beforeSeq=") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data("""
                    {
                      "events": [
                        { "seq": 1, "sessionId": "sess_sub", "turnIndex": 1, "generation": 1, "kind": "user_msg", "payload": {"text": "Hi"}, "createdAt": 100 }
                      ],
                      "hasMore": false,
                      "subagentSummaries": [
                        { "subagentId": "sub_1", "sessionId": "sess_sub", "turnIndex": 1, "role": "Planner", "status": "completed", "startedAt": 90 }
                      ]
                    }
                    """.utf8)
                )
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data(eventsJson.utf8))
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            enablePathMonitor: false,
            relayFactory: { _, _, _, _ in transport }
        )
        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: EncryptedCacheStore(keychain: KeychainStore(backing: InMemoryKeychainBacking()))
        )
        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            userDefaults: UserDefaults(suiteName: "org.nous.test.\(UUID().uuidString)") ?? .standard
        )
        store.activeEngine = engine

        await store.openSession("sess_sub")
        XCTAssertEqual(store.activeSessionSubagentSummaries.map(\.subagentId), ["sub_1", "sub_2"])
        await engine.stop()
    }

    // MARK: - 5. compactingSessionIds Reset, Self-Destruct/Hub Switch Wipe & session_native_meta syncSeq

    @MainActor
    func testCompactingSessionIdsResetAndSelfDestructWipesRuntimeState() async throws {
        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            userDefaults: UserDefaults(suiteName: "org.nous.test.\(UUID().uuidString)") ?? .standard
        )

        let runningSession = SessionSummary(
            id: "sess_c1",
            botId: "bot_1",
            nodeId: "node_1",
            status: "running",
            derivedState: .running
        )
        store.syncEngineDidUpdateSnapshot(CachedHubSnapshot(sessions: [runningSession]))

        // Trigger compacting via durable event
        let compactStart = SessionEvent(
            seq: 1,
            sessionId: "sess_c1",
            turnIndex: 1,
            generation: 1,
            kind: "acp_extension",
            payload: .object(["kind": .string("compaction_update"), "status": .string("in_progress")]),
            createdAt: 100
        )
        store.syncEngineDidReceiveDurableEvent(compactStart)
        XCTAssertTrue(store.compactingSessionIds.contains("sess_c1"))

        // Terminal durable event `assistant_final` clears compactingSessionIds
        store.syncEngineDidReceiveDurableEvent(
            SessionEvent(seq: 2, sessionId: "sess_c1", turnIndex: 1, generation: 1, kind: "assistant_final", payload: .object(["text": .string("ok")]), createdAt: 101)
        )
        XCTAssertFalse(store.compactingSessionIds.contains("sess_c1"))

        // Terminal events `error`, `cancelled`, `session_rolled_over` all clear compactingSessionIds
        for kind in ["error", "cancelled", "session_rolled_over"] {
            store.syncEngineDidReceiveDurableEvent(compactStart)
            XCTAssertTrue(store.compactingSessionIds.contains("sess_c1"))
            store.syncEngineDidReceiveDurableEvent(
                SessionEvent(seq: 3, sessionId: "sess_c1", turnIndex: 1, generation: 1, kind: kind, payload: .object([:]), createdAt: 102)
            )
            XCTAssertFalse(store.compactingSessionIds.contains("sess_c1"), "\(kind) MUST clear compactingSessionIds")
        }

        // Session transitioning out of `running` -> `idle` in snapshot clears compactingSessionIds
        store.syncEngineDidReceiveDurableEvent(compactStart)
        XCTAssertTrue(store.compactingSessionIds.contains("sess_c1"))
        let idleSession = SessionSummary(
            id: "sess_c1",
            botId: "bot_1",
            nodeId: "node_1",
            status: "idle",
            derivedState: .idle
        )
        store.syncEngineDidUpdateSnapshot(CachedHubSnapshot(sessions: [idleSession]))
        XCTAssertFalse(store.compactingSessionIds.contains("sess_c1"), "Transition out of running MUST clear compactingSessionIds")

        // Populate native capabilities & compacting state, then verify self-destruct wipes them
        store.activeHubId = "hub_doomed"
        store.syncEngineDidReceiveNativeMeta(
            SessionNativeMetaUpdate(
                nodeId: "node_1",
                sessionId: "sess_c1",
                provider: "claude-acp",
                snapshot: ProviderNativeCapabilitiesSnapshot(provider: "claude-acp", updatedAt: 10)
            )
        )
        store.syncEngineDidReceiveDurableEvent(compactStart)
        XCTAssertFalse(store.nativeCapabilitiesBySessionId.isEmpty)
        XCTAssertFalse(store.nativeCapabilitiesByProviderKey.isEmpty)
        XCTAssertFalse(store.compactingSessionIds.isEmpty)

        store.syncEngineDidSelfDestruct(hubId: "hub_doomed", reason: "PEER_REVOKED")
        XCTAssertTrue(store.nativeCapabilitiesBySessionId.isEmpty, "Self-destruct MUST wipe nativeCapabilitiesBySessionId")
        XCTAssertTrue(store.nativeCapabilitiesByProviderKey.isEmpty, "Self-destruct MUST wipe nativeCapabilitiesByProviderKey")
        XCTAssertTrue(store.compactingSessionIds.isEmpty, "Self-destruct MUST wipe compactingSessionIds")
        XCTAssertTrue(store.activeSessionSubagentSummaries.isEmpty)
    }

    @MainActor
    func testSessionNativeMetaFrameAdvancesLatestSyncSeq() async throws {
        let (hub, _, peerIdentity) = makeTestHub(boundary: .intranetOnly, withRelay: false)
        let transport = RecordingSharedTransport(kind: .directLan, endpoint: "http://127.0.0.1:8790")
        transport.requestHandler = { _, path, _ in
            if path.contains("/api/v1/bootstrap") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data(#"{"latestSyncSeq":10,"bots":[],"nodes":[],"projects":[],"workstreams":[],"sessions":[],"inbox":{"generatedAt":0,"pendingApprovals":[],"pendingDecisions":[],"pendingDrafts":[],"pendingTakeovers":[],"pendingTerminalAttention":[]}}"#.utf8)
                )
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data("{}".utf8))
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            enablePathMonitor: false,
            directFactory: { _, _, _ in transport }
        )
        let delegate = SpySyncDelegate()
        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: EncryptedCacheStore(keychain: KeychainStore(backing: InMemoryKeychainBacking())),
            delegate: delegate
        )
        try await engine.start()

        let frame = UiWsFrame(
            scope: "durable",
            event: .object([
                "kind": .string("session_native_meta"),
                "sessionId": .string("sess_1"),
                "payload": .object([
                    "nodeId": .string("node_1"),
                    "provider": .string("claude-acp"),
                    "snapshot": .object([
                        "provider": .string("claude-acp"),
                        "currentModeId": .string("plan"),
                        "updatedAt": .number(100),
                    ]),
                ]),
            ]),
            syncSeq: 11,
            type: "event"
        )
        transport.emitWsFrame(frame)

        for _ in 0..<25 {
            if !delegate.nativeMetaUpdates.isEmpty { break }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        let snap = await engine.currentSnapshot()
        XCTAssertEqual(snap.latestSyncSeq, 11, "session_native_meta MUST advance latestSyncSeq before returning")
        await engine.stop()
    }

    // MARK: - 6. Unique SessionSearchHit.id, supportsPlanToggle & Project Session Model Override

    @MainActor
    func testUniqueSessionSearchHitIdsSupportsPlanToggleAndProjectModelOverride() async throws {
        let hitA = SessionSearchHit(
            sessionId: "sess_1",
            botId: "bot_1",
            sessionTitle: "Fix",
            turnIndex: 2,
            role: "assistant",
            snippet: "first <mark>relay</mark> match",
            content: "first relay match",
            seq: 10
        )
        let hitB = SessionSearchHit(
            sessionId: "sess_1",
            botId: "bot_1",
            sessionTitle: "Fix",
            turnIndex: 2,
            role: "assistant",
            snippet: "second <mark>relay</mark> match",
            content: "second relay match",
            seq: 11
        )
        XCTAssertNotEqual(hitA.id, hitB.id, "Multiple hits in the same turn/role MUST have unique SwiftUI IDs")

        let capsWithPlan = ProviderNativeCapabilitiesSnapshot(
            provider: "claude-acp",
            availableModes: [
                ProviderMode(id: "default", name: "Default", semantic: .default),
                ProviderMode(id: "plan", name: "Plan", semantic: .plan),
            ],
            currentModeId: "default"
        )
        XCTAssertTrue(capsWithPlan.supportsPlanToggle)

        let capsWithoutPlan = ProviderNativeCapabilitiesSnapshot(
            provider: "codex-acp",
            availableModes: [ProviderMode(id: "default", name: "Default", semantic: .default)]
        )
        XCTAssertFalse(capsWithoutPlan.supportsPlanToggle)

        // Project session with model/effort override must follow up with switchSessionModel
        let (hub, _, peerIdentity) = makeTestHub(directUrls: [])
        let transport = RecordingSharedTransport(kind: .e2eeRelay)
        transport.requestHandler = { method, path, _ in
            if method == "POST" && path.contains("/projects/proj_1/sessions") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data("""
                    {
                      "session": {
                        "id": "sess_proj_1",
                        "botId": "bot_1",
                        "nodeId": "node_1",
                        "rootSessionId": "sess_proj_1",
                        "projectId": "proj_1",
                        "provider": "codex-acp",
                        "model": "gpt-5.4",
                        "generation": 1,
                        "status": "idle",
                        "turnCount": 0,
                        "stepCount": 0,
                        "totalInputTokens": 0,
                        "totalCachedTokens": 0,
                        "totalOutputTokens": 0,
                        "archived": false,
                        "pinned": false,
                        "createdAt": 1,
                        "updatedAt": 1
                      }
                    }
                    """.utf8)
                )
            }
            if method == "POST" && path.contains("/sessions/sess_proj_1/switch-model") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data("""
                    {
                      "session": {
                        "id": "sess_proj_1",
                        "botId": "bot_1",
                        "nodeId": "node_1",
                        "rootSessionId": "sess_proj_1",
                        "projectId": "proj_1",
                        "provider": "codex-acp",
                        "model": "gpt-5.4-pro",
                        "effort": "max",
                        "generation": 1,
                        "status": "idle",
                        "turnCount": 0,
                        "stepCount": 0,
                        "totalInputTokens": 0,
                        "totalCachedTokens": 0,
                        "totalOutputTokens": 0,
                        "archived": false,
                        "pinned": false,
                        "createdAt": 1,
                        "updatedAt": 2
                      }
                    }
                    """.utf8)
                )
            }
            if path.contains("/events") {
                return HubHttpResponse(status: 200, headers: [:], body: Data(#"{"events":[],"hasMore":false}"#.utf8))
            }
            if path.contains("/rollover-chain") {
                return HubHttpResponse(status: 200, headers: [:], body: Data(#"{"logicalLaneId":"sess_proj_1","currentSessionId":"sess_proj_1","latestSessionId":"sess_proj_1","rolloverCount":0,"generations":[]}"#.utf8))
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data("{}".utf8))
        }
        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            enablePathMonitor: false,
            relayFactory: { _, _, _, _ in transport }
        )
        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: EncryptedCacheStore(keychain: KeychainStore(backing: InMemoryKeychainBacking()))
        )
        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            userDefaults: UserDefaults(suiteName: "org.nous.test.\(UUID().uuidString)") ?? .standard
        )
        store.activeEngine = engine

        let ok = await store.startNewSession(
            botId: "bot_1",
            projectId: "proj_1",
            model: "gpt-5.4-pro",
            effort: "max"
        )
        XCTAssertTrue(ok)
        let modelCalls = transport.requests.filter { $0.method == "POST" && $0.path.contains("/sessions/sess_proj_1/switch-model") }
        XCTAssertEqual(modelCalls.count, 1, "Project session with model/effort override MUST follow up with switchSessionModel")
        if let firstModelCall = modelCalls.first {
            XCTAssertTrue(firstModelCall.body.contains("gpt-5.4-pro"))
            XCTAssertTrue(firstModelCall.body.contains("max"))
        }
        await engine.stop()
    }

    func testSwitchSessionModelOmitsEffortWhenNilOrEmpty() async throws {
        let (hub, _, peerIdentity) = makeTestHub(directUrls: [])
        let transport = RecordingSharedTransport(kind: .e2eeRelay)
        transport.requestHandler = { method, path, _ in
            if method == "POST" && path.contains("/sessions/sess_eff_1/switch-model") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data("""
                    {
                      "session": {
                        "id": "sess_eff_1",
                        "botId": "bot_1",
                        "nodeId": "node_1",
                        "rootSessionId": "sess_eff_1",
                        "provider": "claude-acp",
                        "model": "claude-opus-4-6",
                        "effort": "medium",
                        "generation": 2,
                        "status": "idle",
                        "turnCount": 0,
                        "stepCount": 0,
                        "totalInputTokens": 0,
                        "totalCachedTokens": 0,
                        "totalOutputTokens": 0,
                        "archived": false,
                        "pinned": false,
                        "createdAt": 1,
                        "updatedAt": 2
                      }
                    }
                    """.utf8)
                )
            }
            return HubHttpResponse(status: 200, headers: [:], body: Data("{}".utf8))
        }
        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            enablePathMonitor: false,
            relayFactory: { _, _, _, _ in transport }
        )
        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: EncryptedCacheStore(keychain: KeychainStore(backing: InMemoryKeychainBacking()))
        )

        // Default effort (nil or "") must be omitted from JSON body (never serialized as `"effort":""`)
        _ = try await engine.switchSessionModel(sessionId: "sess_eff_1", provider: "claude-acp", model: "claude-opus-4-6", effort: nil)
        _ = try await engine.switchSessionModel(sessionId: "sess_eff_1", provider: "claude-acp", model: "claude-opus-4-6", effort: "")
        _ = try await engine.switchSessionModel(sessionId: "sess_eff_1", provider: "claude-acp", model: "claude-opus-4-6", effort: "   ")
        _ = try await engine.switchSessionModel(sessionId: "sess_eff_1", provider: "claude-acp", model: "claude-opus-4-6", effort: "high")

        let calls = transport.requests.filter { $0.method == "POST" && $0.path.contains("/sessions/sess_eff_1/switch-model") }
        XCTAssertEqual(calls.count, 4)
        for idx in 0..<3 {
            XCTAssertFalse(calls[idx].body.contains("\"effort\""), "Expected effort key to be omitted for call \(idx), got: \(calls[idx].body)")
        }
        XCTAssertTrue(calls[3].body.contains("\"effort\":\"high\""), "Expected explicit effort to be serialized, got: \(calls[3].body)")
        await engine.stop()
    }

    // MARK: - 6. History Pagination Error Recovery & Consecutive Page Loads

    @MainActor
    func testHistoryPaginationSetsAndClearsLastHistoryLoadErrorAcrossRetriesAndSessionSwitch() async throws {
        final class AtomicCounter: @unchecked Sendable {
            private let lock = NSLock()
            private var value = 0
            func increment() -> Int {
                lock.lock()
                defer { lock.unlock() }
                value += 1
                return value
            }
        }

        let (hub, _, peerIdentity) = makeTestHub(directUrls: [])
        let transport = RecordingSharedTransport(kind: .e2eeRelay)
        let beforeSeqAttempts = AtomicCounter()

        transport.requestHandler = { _, path, _ in
            if path.contains("/sessions/sess_other/events") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data("""
                    {
                      "events": [
                        { "seq": 1, "sessionId": "sess_other", "turnIndex": 1, "generation": 1, "kind": "user_msg", "payload": {"text": "Other"}, "createdAt": 500 }
                      ],
                      "hasMore": false
                    }
                    """.utf8)
                )
            }
            if path.contains("beforeSeq=40") {
                let attempt = beforeSeqAttempts.increment()
                if attempt == 1 {
                    return HubHttpResponse(status: 503, headers: [:], body: Data("{\"error\":\"upstream timeout\"}".utf8))
                }
                // Return >= minLoadEarlierVisibleItems (12) visible events so pagination stops after 1 page
                var page1Events: [String] = []
                for idx in 0..<6 {
                    let turn = 3 + idx
                    let uSeq = 20 + idx * 2
                    let aSeq = uSeq + 1
                    page1Events.append(
                        "{ \"seq\": \(uSeq), \"sessionId\": \"sess_hist\", \"turnIndex\": \(turn), \"generation\": 1, \"kind\": \"user_msg\", \"payload\": {\"text\": \"Turn \(turn)\"}, \"createdAt\": \(130 + idx * 4) }"
                    )
                    page1Events.append(
                        "{ \"seq\": \(aSeq), \"sessionId\": \"sess_hist\", \"turnIndex\": \(turn), \"generation\": 1, \"kind\": \"assistant_final\", \"payload\": {\"text\": \"Reply \(turn)\"}, \"createdAt\": \(132 + idx * 4) }"
                    )
                }
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data("{ \"events\": [\(page1Events.joined(separator: ","))], \"hasMore\": true }".utf8)
                )
            }
            if path.contains("beforeSeq=20") {
                return HubHttpResponse(
                    status: 200,
                    headers: [:],
                    body: Data("""
                    {
                      "events": [
                        { "seq": 1, "sessionId": "sess_hist", "turnIndex": 1, "generation": 1, "kind": "user_msg", "payload": {"text": "Turn 1"}, "createdAt": 100 },
                        { "seq": 2, "sessionId": "sess_hist", "turnIndex": 1, "generation": 1, "kind": "assistant_final", "payload": {"text": "Reply 1"}, "createdAt": 105 },
                        { "seq": 3, "sessionId": "sess_hist", "turnIndex": 2, "generation": 1, "kind": "user_msg", "payload": {"text": "Turn 2"}, "createdAt": 110 },
                        { "seq": 4, "sessionId": "sess_hist", "turnIndex": 2, "generation": 1, "kind": "assistant_final", "payload": {"text": "Reply 2"}, "createdAt": 115 }
                      ],
                      "hasMore": false
                    }
                    """.utf8)
                )
            }
            // Initial openSession returns >= 8 visible turns starting at seq 40 so auto-backfill does not run
            var initialEvents: [String] = []
            for idx in 0..<8 {
                let turn = 9 + idx
                let uSeq = 40 + idx * 2
                let aSeq = uSeq + 1
                initialEvents.append(
                    "{ \"seq\": \(uSeq), \"sessionId\": \"sess_hist\", \"turnIndex\": \(turn), \"generation\": 1, \"kind\": \"user_msg\", \"payload\": {\"text\": \"Turn \(turn)\"}, \"createdAt\": \(200 + idx * 10) }"
                )
                initialEvents.append(
                    "{ \"seq\": \(aSeq), \"sessionId\": \"sess_hist\", \"turnIndex\": \(turn), \"generation\": 1, \"kind\": \"assistant_final\", \"payload\": {\"text\": \"Reply \(turn)\"}, \"createdAt\": \(205 + idx * 10) }"
                )
            }
            return HubHttpResponse(
                status: 200,
                headers: [:],
                body: Data("{ \"events\": [\(initialEvents.joined(separator: ","))], \"hasMore\": true }".utf8)
            )
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            enablePathMonitor: false,
            relayFactory: { _, _, _, _ in transport }
        )
        let engine = SyncEngine(
            hub: hub,
            router: router,
            cacheStore: EncryptedCacheStore(keychain: KeychainStore(backing: InMemoryKeychainBacking()))
        )
        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            userDefaults: UserDefaults(suiteName: "org.nous.test.\(UUID().uuidString)") ?? .standard
        )
        store.activeEngine = engine

        await store.openSession("sess_hist")
        XCTAssertTrue(store.hasMoreSessionEvents)
        XCTAssertEqual(store.earliestLoadedSeq, 40)
        XCTAssertNil(store.lastHistoryLoadError)

        // First pagination attempt fails -> sets lastHistoryLoadError while preserving hasMoreSessionEvents
        await store.loadEarlierSessionEvents(sessionId: "sess_hist")
        XCTAssertNotNil(store.lastHistoryLoadError, "Failed history load should populate lastHistoryLoadError for inline retry pill")
        XCTAssertTrue(store.hasMoreSessionEvents, "Failed history load must keep hasMoreSessionEvents = true so user can retry")
        XCTAssertEqual(store.earliestLoadedSeq, 40)

        // Second attempt succeeds -> clears lastHistoryLoadError and prepends page 1
        await store.loadEarlierSessionEvents(sessionId: "sess_hist")
        XCTAssertNil(store.lastHistoryLoadError, "Successful retry must clear lastHistoryLoadError")
        XCTAssertEqual(store.earliestLoadedSeq, 20)
        XCTAssertTrue(store.hasMoreSessionEvents)

        // Third consecutive attempt loads final page cleanly
        await store.loadEarlierSessionEvents(sessionId: "sess_hist")
        XCTAssertNil(store.lastHistoryLoadError)
        XCTAssertEqual(store.earliestLoadedSeq, 1)
        XCTAssertFalse(store.hasMoreSessionEvents)

        // Switching sessions clears any history error state
        await store.openSession("sess_other")
        XCTAssertNil(store.lastHistoryLoadError)
        await engine.stop()
    }
}
