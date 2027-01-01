import Foundation
import XCTest
@testable import NousCore

private final class LockedStringList: @unchecked Sendable {
    private let lock = NSLock()
    private var _items: [String] = []

    func append(_ s: String) {
        lock.withLock { _items.append(s) }
    }

    var items: [String] {
        lock.withLock { _items }
    }
}

private final class LockedBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: T?

    var value: T? {
        get { lock.withLock { _value } }
        set { lock.withLock { _value = newValue } }
    }
}

private final class MockPairingTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge
    let endpointDescription: String

    private let lock = NSLock()
    private var _requests: [(method: String, path: String, body: Data?, timeout: TimeInterval)] = []
    private var _closeCount = 0
    private let handler: @Sendable (String, String, Data?, TimeInterval) async throws -> HubHttpResponse

    init(
        kind: ConnectionBadge,
        endpoint: String,
        handler: @escaping @Sendable (String, String, Data?, TimeInterval) async throws -> HubHttpResponse
    ) {
        self.transportKind = kind
        self.endpointDescription = endpoint
        self.handler = handler
    }

    var requests: [(method: String, path: String, body: Data?, timeout: TimeInterval)] {
        lock.withLock { _requests }
    }

    var closeCount: Int {
        lock.withLock { _closeCount }
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        lock.withLock {
            _requests.append((method, path, body, timeoutSeconds))
        }
        return try await handler(method, path, body, timeoutSeconds)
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

    func ping(timeoutSeconds: TimeInterval) async throws -> Int {
        10
    }

    func close() async {
        lock.withLock { _closeCount += 1 }
    }
}

final class RelayBootstrapPairingTests: XCTestCase {
    private static func makeMockPairResponseData(
        identity: NousIdentity,
        hubFingerprint: String,
        hubName: String = "Relay Studio Hub"
    ) throws -> Data {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let res = PairDeviceResponse(
            device: ClientDeviceRecord(
                deviceId: "dev_relay_bootstrap_1",
                label: "Test iPad",
                platform: "ios",
                publicKeyPem: identity.publicKeyPem,
                fingerprint: identity.fingerprint,
                scopes: ["full"],
                status: "active",
                pairedAt: nowMs,
                lastSeenAt: nil,
                revokedAt: nil
            ),
            deviceToken: "nous_dev_test_token_1234567890",
            hubFingerprint: hubFingerprint,
            hubName: hubName,
            profileName: "home",
            hubInstanceId: "inst_relay_1",
            latestSyncSeq: 42
        )
        return try JSONEncoder().encode(res)
    }

    func testRelayTransportPairingModeSerializesPairingHelloAndVerifiesPinnedHubKey() async throws {
        let peerIdentity = NousIdentity()
        let hubIdentity = NousIdentity()
        let wrongHubIdentity = NousIdentity()

        // 1. pairingMode == true emits `pairing: true` and self-presented `publicKeyPem`
        let pairingTransport = try RelayTransport(
            relayUrl: "wss://relay.example.org/ws",
            roomId: hubIdentity.fingerprint,
            peerIdentity: peerIdentity,
            hubPublicKeyPem: hubIdentity.publicKeyPem,
            keepaliveIntervalSeconds: 0,
            pairingMode: true
        )
        let sentPairingFrames = LockedStringList()
        await pairingTransport.installTestRawRelayTextSender { text in
            sentPairingFrames.append(text)
        }
        await pairingTransport.injectRawRelayTextForTesting(#"{"type":"registered"}"#)

        let pendingHello = await pairingTransport.pendingHandshakeHelloForTesting
        XCTAssertEqual(pendingHello?.pairing, true)
        XCTAssertEqual(pendingHello?.publicKeyPem, peerIdentity.publicKeyPem)
        XCTAssertEqual(pendingHello?.fingerprint, peerIdentity.fingerprint)

        // Verify wire JSON actually includes `pairing: true` and `publicKeyPem`
        let rawWire = try XCTUnwrap(sentPairingFrames.items.last)
        let wireObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(rawWire.utf8)) as? [String: Any]
        )
        let helloObj = try XCTUnwrap(wireObj["data"] as? [String: Any])
        XCTAssertEqual(helloObj["pairing"] as? Bool, true)
        XCTAssertEqual(helloObj["publicKeyPem"] as? String, peerIdentity.publicKeyPem)

        // 2. Hub reply signed by an UNPINNED attacker key MUST be rejected (no cipher established)
        let rogueHubHs = try E2eeHandshake.createSignedHandshakeHello(
            identity: wrongHubIdentity,
            role: .hub,
            roomId: hubIdentity.fingerprint,
            expectedPeerFingerprint: peerIdentity.fingerprint
        )
        let rogueHelloObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(rogueHubHs.hello))
        let rogueForwardData = try JSONSerialization.data(withJSONObject: [
            "type": "forward",
            "from": wrongHubIdentity.fingerprint,
            "data": rogueHelloObj,
        ])
        await pairingTransport.injectRawRelayTextForTesting(String(decoding: rogueForwardData, as: UTF8.self))
        let establishedAfterRogue = await pairingTransport.isEstablishedForTesting
        XCTAssertFalse(establishedAfterRogue, "Rogue unpinned Hub key must NEVER establish a pairing cipher")

        // 3. Hub reply signed by the QR-PINNED Hub key establishes the ephemeral pairing cipher
        let validHubHs = try E2eeHandshake.createSignedHandshakeHello(
            identity: hubIdentity,
            role: .hub,
            roomId: hubIdentity.fingerprint,
            expectedPeerFingerprint: peerIdentity.fingerprint
        )
        let validHelloObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(validHubHs.hello))
        let validForwardData = try JSONSerialization.data(withJSONObject: [
            "type": "forward",
            "from": hubIdentity.fingerprint,
            "data": validHelloObj,
        ])
        await pairingTransport.injectRawRelayTextForTesting(String(decoding: validForwardData, as: UTF8.self))
        let establishedAfterValid = await pairingTransport.isEstablishedForTesting
        XCTAssertTrue(establishedAfterValid, "Pinned Hub key handshake must establish ephemeral pairing cipher")

        // 4. In pairingMode == true, HTTP 401 returns HubHttpResponse(status: 401) with body instead of `.unauthorized`
        await pairingTransport.installTestEnvelopeSender { env in
            guard let reqId = env.id else { return }
            Task {
                let errBody = Data(#"{"error":"INVALID_OR_EXPIRED_TICKET"}"#.utf8).base64EncodedString()
                await pairingTransport.injectDecryptedEnvelopeForTesting(
                    CloudPortEnvelope(
                        type: "http_res",
                        id: reqId,
                        payload: .object([
                            "status": .number(401),
                            "headers": .object(["content-type": .string("application/json")]),
                            "bodyB64": .string(errBody),
                            "chunked": .bool(false),
                        ])
                    )
                )
            }
        }
        let pair401 = try await pairingTransport.request(method: "POST", path: "/api/v1/devices/pair", body: Data("{}".utf8))
        XCTAssertEqual(pair401.status, 401)
        XCTAssertTrue(pair401.text.contains("INVALID_OR_EXPIRED_TICKET"))

        // 5. Normal pairingMode == false omits `pairing` and `publicKeyPem` completely for backward compatibility
        let normalTransport = try RelayTransport(
            relayUrl: "wss://relay.example.org/ws",
            roomId: hubIdentity.fingerprint,
            peerIdentity: peerIdentity,
            hubPublicKeyPem: hubIdentity.publicKeyPem,
            keepaliveIntervalSeconds: 0
        )
        let sentNormalFrames = LockedStringList()
        await normalTransport.installTestRawRelayTextSender { text in
            sentNormalFrames.append(text)
        }
        await normalTransport.injectRawRelayTextForTesting(#"{"type":"registered"}"#)
        let normalRaw = try XCTUnwrap(sentNormalFrames.items.last)
        let normalWireObj = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: Data(normalRaw.utf8)) as? [String: Any]
        )
        let normalHelloObj = try XCTUnwrap(normalWireObj["data"] as? [String: Any])
        XCTAssertNil(normalHelloObj["pairing"])
        XCTAssertNil(normalHelloObj["publicKeyPem"])
    }

    @MainActor
    func testMultiHubStorePairHubFallsBackFromUnreachableDirectToRelay() async throws {
        let suiteName = "nous.test.relay-pair-fallback.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-pair-fallback-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let hubIdentity = NousIdentity()
        let relayInfo = PairingQrRelayInfo(
            url: "wss://relay.example.org/ws",
            roomId: hubIdentity.fingerprint,
            hubFingerprint: hubIdentity.fingerprint,
            hubPublicKeyPem: hubIdentity.publicKeyPem
        )

        let directTransport = MockPairingTransport(kind: .directLan, endpoint: "http://192.168.1.99:8788") { _, _, _, _ in
            throw HubTransportError.timeout("Direct LAN unreachable")
        }
        let capturedRelayTransport = LockedBox<MockPairingTransport>()

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain),
            offlineOutbox: EncryptedOfflineOutbox(baseDirectory: tmpDir, keychain: keychain),
            userDefaults: defaults,
            syncEngineFactory: { hub, token, identity, delegate in
                let router = SmartRouter(
                    hub: hub,
                    deviceToken: token,
                    identity: identity,
                    enablePathMonitor: false,
                    directFactory: { _, _, _ in
                        MockPairingTransport(kind: .directLan, endpoint: "http://unused") { _, _, _, _ in
                            throw HubTransportError.disconnected("offline")
                        }
                    },
                    relayFactory: { _, _, _, _ in
                        MockPairingTransport(kind: .e2eeRelay, endpoint: relayInfo.url) { _, _, _, _ in
                            HubHttpResponse(status: 200, headers: [:], body: Data("{}".utf8))
                        }
                    }
                )
                return SyncEngine(
                    hub: hub,
                    router: router,
                    cacheStore: EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain),
                    delegate: delegate
                )
            }
        )
        store.pairingDirectTransportFactory = { _ in directTransport }
        store.pairingRelayTransportFactory = { info, identity, _ in
            let mock = MockPairingTransport(kind: .e2eeRelay, endpoint: info.url) { method, path, body, timeout in
                XCTAssertEqual(method, "POST")
                XCTAssertEqual(path, "/api/v1/devices/pair")
                XCTAssertEqual(timeout, 10, accuracy: 0.1)
                let decoded = try JSONDecoder().decode(PairDeviceInput.self, from: try XCTUnwrap(body))
                XCTAssertEqual(decoded.publicKeyPem, identity.publicKeyPem)
                let resData = try Self.makeMockPairResponseData(identity: identity, hubFingerprint: info.hubFingerprint)
                return HubHttpResponse(status: 201, headers: ["content-type": "application/json"], body: resData)
            }
            capturedRelayTransport.value = mock
            return mock
        }

        let payload = PairingQrPayload(
            hubName: "Home Hub",
            profile: "home",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://192.168.1.99:8788"],
            relay: relayInfo,
            ticket: String(repeating: "a", count: 64),
            exp: Int64(Date().timeIntervalSince1970 * 1000) + 60_000
        )

        let profile = try await store.pairHub(payload: payload, deviceLabel: "Test iPad")
        await store.disconnectActiveHub()

        XCTAssertEqual(directTransport.requests.count, 1)
        XCTAssertEqual(directTransport.requests.first?.timeout ?? 0, 2.5, accuracy: 0.1)
        XCTAssertEqual(directTransport.closeCount, 1)
        XCTAssertEqual(capturedRelayTransport.value?.requests.count, 1)
        XCTAssertEqual(capturedRelayTransport.value?.closeCount, 1)
        XCTAssertEqual(profile.name, "Relay Studio Hub")
        XCTAssertEqual(profile.hubFingerprint, hubIdentity.fingerprint)
        XCTAssertEqual(store.activeHubId, profile.id)
    }

    @MainActor
    func testMultiHubStorePairHubSucceedsWithEmptyDirectUrlsWhenRelayPresent() async throws {
        let suiteName = "nous.test.relay-pair-empty-direct.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-pair-empty-direct-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let hubIdentity = NousIdentity()
        let relayInfo = PairingQrRelayInfo(
            url: "wss://relay.example.org/ws",
            roomId: hubIdentity.fingerprint,
            hubFingerprint: hubIdentity.fingerprint,
            hubPublicKeyPem: hubIdentity.publicKeyPem
        )

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain),
            offlineOutbox: EncryptedOfflineOutbox(baseDirectory: tmpDir, keychain: keychain),
            userDefaults: defaults,
            syncEngineFactory: { hub, token, identity, delegate in
                let router = SmartRouter(
                    hub: hub,
                    deviceToken: token,
                    identity: identity,
                    enablePathMonitor: false,
                    relayFactory: { _, _, _, _ in
                        MockPairingTransport(kind: .e2eeRelay, endpoint: relayInfo.url) { _, _, _, _ in
                            HubHttpResponse(status: 200, headers: [:], body: Data("{}".utf8))
                        }
                    }
                )
                return SyncEngine(
                    hub: hub,
                    router: router,
                    cacheStore: EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain),
                    delegate: delegate
                )
            }
        )
        store.pairingRelayTransportFactory = { info, identity, _ in
            MockPairingTransport(kind: .e2eeRelay, endpoint: info.url) { _, _, _, _ in
                let resData = try Self.makeMockPairResponseData(identity: identity, hubFingerprint: info.hubFingerprint)
                return HubHttpResponse(status: 201, headers: ["content-type": "application/json"], body: resData)
            }
        }

        let payload = PairingQrPayload(
            hubName: "Relay Only Hub",
            profile: "home",
            networkBoundary: .lanWithRelay,
            directUrls: [],
            relay: relayInfo,
            ticket: String(repeating: "b", count: 64),
            exp: Int64(Date().timeIntervalSince1970 * 1000) + 60_000
        )

        let profile = try await store.pairHub(payload: payload, deviceLabel: "Test iPad")
        await store.disconnectActiveHub()

        XCTAssertTrue(profile.directUrls.isEmpty)
        XCTAssertEqual(profile.relay?.url, relayInfo.url)
    }

    @MainActor
    func testMultiHubStorePairHubShortCircuitsDirect401WithoutRelayFallback() async throws {
        let suiteName = "nous.test.relay-pair-401.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let hubIdentity = NousIdentity()
        let relayInfo = PairingQrRelayInfo(
            url: "wss://relay.example.org/ws",
            roomId: hubIdentity.fingerprint,
            hubFingerprint: hubIdentity.fingerprint,
            hubPublicKeyPem: hubIdentity.publicKeyPem
        )

        let relayCalled = LockedStringList()
        let store = MultiHubStore(keychain: keychain, userDefaults: defaults)
        store.pairingDirectTransportFactory = { _ in
            MockPairingTransport(kind: .directLan, endpoint: "http://192.168.1.42:8788") { _, _, _, _ in
                HubHttpResponse(
                    status: 401,
                    headers: ["content-type": "application/json"],
                    body: Data(#"{"error":"INVALID_OR_EXPIRED_TICKET"}"#.utf8)
                )
            }
        }
        store.pairingRelayTransportFactory = { info, _, _ in
            relayCalled.append(info.url)
            return MockPairingTransport(kind: .e2eeRelay, endpoint: info.url) { _, _, _, _ in
                XCTFail("Relay fallback MUST NOT be called after direct HTTP 401 ticket rejection")
                return HubHttpResponse(status: 500, headers: [:], body: Data())
            }
        }

        let payload = PairingQrPayload(
            hubName: "Home Hub",
            profile: "home",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://192.168.1.42:8788"],
            relay: relayInfo,
            ticket: String(repeating: "c", count: 64),
            exp: Int64(Date().timeIntervalSince1970 * 1000) + 60_000
        )

        do {
            _ = try await store.pairHub(payload: payload, deviceLabel: "Test iPad")
            XCTFail("Expected HTTP 401 error")
        } catch let err as HubTransportError {
            guard case .httpError(let status, _) = err else {
                XCTFail("Expected .httpError(401), got \(err)")
                return
            }
            XCTAssertEqual(status, 401)
        }
        XCTAssertTrue(relayCalled.items.isEmpty, "Relay MUST NOT be dialed after direct 401 rejection")
    }

    @MainActor
    func testMultiHubStorePairHubRefusesRelayOnIntranetOnlyAndCombinesDiagnosticsWhenBothFail() async throws {
        let suiteName = "nous.test.relay-pair-errors.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let hubIdentity = NousIdentity()
        let relayInfo = PairingQrRelayInfo(
            url: "wss://relay.example.org/ws",
            roomId: hubIdentity.fingerprint,
            hubFingerprint: hubIdentity.fingerprint,
            hubPublicKeyPem: hubIdentity.publicKeyPem
        )

        // 1. intranet_only MUST NEVER call relay even if QR payload somehow contains relay metadata
        let relayCalled = LockedStringList()
        let store = MultiHubStore(keychain: keychain, userDefaults: defaults)
        store.pairingDirectTransportFactory = { _ in
            MockPairingTransport(kind: .directLan, endpoint: "http://10.0.0.10:8788") { _, _, _, _ in
                throw HubTransportError.timeout("LAN unreachable")
            }
        }
        store.pairingRelayTransportFactory = { info, _, _ in
            relayCalled.append(info.url)
            return MockPairingTransport(kind: .e2eeRelay, endpoint: info.url) { _, _, _, _ in
                throw HubTransportError.handshakeFailed("HANDSHAKE_REJECTED:PAIRING_UNAVAILABLE")
            }
        }

        let intranetPayload = PairingQrPayload(
            hubName: "Work Hub",
            profile: "work",
            networkBoundary: .intranetOnly,
            directUrls: ["http://10.0.0.10:8788"],
            relay: relayInfo,
            ticket: String(repeating: "d", count: 64),
            exp: Int64(Date().timeIntervalSince1970 * 1000) + 60_000
        )

        do {
            _ = try await store.pairHub(payload: intranetPayload, deviceLabel: "Test iPad")
            XCTFail("Expected intranet_only failure")
        } catch let err as HubTransportError {
            XCTAssertTrue(relayCalled.items.isEmpty, "intranet_only must never attempt relay pairing")
            XCTAssertTrue(err.localizedDescription.contains("10.0.0.10:8788"))
        }

        // 2. When both direct and relay fail on lan_with_relay, diagnostics mention both attempts
        let lanWithRelayPayload = PairingQrPayload(
            hubName: "Home Hub",
            profile: "home",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://10.0.0.10:8788"],
            relay: relayInfo,
            ticket: String(repeating: "e", count: 64),
            exp: Int64(Date().timeIntervalSince1970 * 1000) + 60_000
        )

        do {
            _ = try await store.pairHub(payload: lanWithRelayPayload, deviceLabel: "Test iPad")
            XCTFail("Expected combined failure")
        } catch let err as HubTransportError {
            XCTAssertEqual(relayCalled.items.count, 1)
            let desc = err.localizedDescription
            XCTAssertTrue(desc.contains("10.0.0.10:8788"), "Missing direct diagnostic: \(desc)")
            XCTAssertTrue(desc.contains("relay \(relayInfo.url)"), "Missing relay diagnostic: \(desc)")
        }
    }
}
