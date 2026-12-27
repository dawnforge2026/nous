import Foundation
import XCTest
@testable import NousCore

private final class MockHubTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge
    let endpointDescription: String
    let pingDelayNs: UInt64
    let shouldFailPing: Bool
    let rttMs: Int

    init(
        kind: ConnectionBadge,
        endpoint: String,
        pingDelayMs: UInt64 = 10,
        shouldFailPing: Bool = false,
        rttMs: Int = 12
    ) {
        self.transportKind = kind
        self.endpointDescription = endpoint
        self.pingDelayNs = pingDelayMs * 1_000_000
        self.shouldFailPing = shouldFailPing
        self.rttMs = rttMs
    }

    func request(method: String, path: String, headers: [String: String], body: Data?, timeoutSeconds: TimeInterval) async throws -> HubHttpResponse {
        HubHttpResponse(status: 200, headers: [:], body: Data())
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
        if pingDelayNs > 0 {
            try await Task.sleep(nanoseconds: pingDelayNs)
        }
        if shouldFailPing {
            throw HubTransportError.disconnected("mock ping failure")
        }
        return rttMs
    }

    func close() async {}
}

private final class AtomicCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = 0
    func increment() {
        lock.lock()
        _value += 1
        lock.unlock()
    }
    var value: Int {
        lock.lock()
        defer { lock.unlock() }
        return _value
    }
}

final class SmartRouterAndProtocolTests: XCTestCase {
    private func makeHub(boundary: NetworkBoundary, withRelay: Bool = true) -> (HubProfile, NousIdentity) {
        let hubId = NousIdentity()
        let peerId = NousIdentity()
        let relay = withRelay
            ? PairingQrRelayInfo(
                url: "wss://relay.example.org/ws",
                roomId: hubId.fingerprint,
                hubFingerprint: hubId.fingerprint,
                hubPublicKeyPem: hubId.publicKeyPem
            )
            : nil
        let profile = HubProfile(
            id: "hub_router_test",
            name: "Test Hub",
            profileName: boundary == .intranetOnly ? "work" : "home",
            networkBoundary: boundary,
            directUrls: ["http://127.0.0.1:8790"],
            relay: relay,
            deviceId: "dev_1",
            deviceFingerprint: peerId.fingerprint,
            hubFingerprint: hubId.fingerprint
        )
        return (profile, peerId)
    }

    func testLayer5IntranetOnlyHardBlocksRelayTransport() async throws {
        let (hub, peerIdentity) = makeHub(boundary: .intranetOnly, withRelay: true)
        let relayFactoryCalls = AtomicCounter()

        let router = SmartRouter(
            hub: hub,
            deviceToken: "dev_token",
            identity: peerIdentity,
            directHeadStartMs: 20,
            enablePathMonitor: false,
            directFactory: { url, _, _ in
                MockHubTransport(kind: .directLan, endpoint: url.absoluteString, pingDelayMs: 5, shouldFailPing: true)
            },
            relayFactory: { _, _, _, _ in
                relayFactoryCalls.increment()
                return MockHubTransport(kind: .e2eeRelay, endpoint: "wss://relay.example.org/ws", pingDelayMs: 5)
            }
        )

        let permitted = await router.isRelayPermitted
        XCTAssertFalse(permitted, "intranet_only MUST never permit relay")

        do {
            _ = try await router.resolveTransport()
            XCTFail("Expected direct failure without falling back to Relay on intranet_only")
        } catch {
            // Expected failure
        }
        XCTAssertEqual(relayFactoryCalls.value, 0, "Layer 5 Hard Guard MUST NEVER instantiate RelayTransport on intranet_only")

        do {
            _ = try await router.openRelayTransportExplicitly()
            XCTFail("Expected relayForbiddenByBoundary")
        } catch let err as HubTransportError {
            XCTAssertEqual(err, .relayForbiddenByBoundary)
        }
    }

    func testHappyEyeballsPrefersDirectAndFallsBackToRelayWhenUnreachable() async throws {
        let (hub, peerIdentity) = makeHub(boundary: .lanWithRelay, withRelay: true)
        let relayCallsWhenDirectWins = AtomicCounter()

        // Case 1: Direct responds within 300ms head-start -> Direct wins, Relay never called
        let fastDirectRouter = SmartRouter(
            hub: hub,
            deviceToken: "dev_token",
            identity: peerIdentity,
            directHeadStartMs: 250,
            enablePathMonitor: false,
            directFactory: { url, _, _ in
                MockHubTransport(kind: .directLan, endpoint: url.absoluteString, pingDelayMs: 15, shouldFailPing: false, rttMs: 14)
            },
            relayFactory: { _, _, _, _ in
                relayCallsWhenDirectWins.increment()
                return MockHubTransport(kind: .e2eeRelay, endpoint: "wss://relay.example.org/ws", pingDelayMs: 10, rttMs: 80)
            }
        )
        let fastTransport = try await fastDirectRouter.resolveTransport()
        XCTAssertEqual(fastTransport.transportKind, .directLan)
        let fastStatus = await fastDirectRouter.status
        XCTAssertEqual(fastStatus.badge, .directLan)
        XCTAssertEqual(fastStatus.rttMs, 14)
        XCTAssertEqual(relayCallsWhenDirectWins.value, 0)
        await fastDirectRouter.stop()

        // Case 2: Direct fails -> Happy Eyeballs automatically falls back to E2EE Relay
        let fallbackRouter = SmartRouter(
            hub: hub,
            deviceToken: "dev_token",
            identity: peerIdentity,
            directHeadStartMs: 30,
            enablePathMonitor: false,
            directFactory: { url, _, _ in
                MockHubTransport(kind: .directLan, endpoint: url.absoluteString, pingDelayMs: 5, shouldFailPing: true)
            },
            relayFactory: { _, _, _, _ in
                MockHubTransport(kind: .e2eeRelay, endpoint: "wss://relay.example.org/ws", pingDelayMs: 10, rttMs: 65)
            }
        )
        let relayTransport = try await fallbackRouter.resolveTransport()
        XCTAssertEqual(relayTransport.transportKind, .e2eeRelay)
        let relayStatus = await fallbackRouter.status
        XCTAssertEqual(relayStatus.badge, .e2eeRelay)
        XCTAssertEqual(relayStatus.rttMs, 65)
        await fallbackRouter.stop()
    }

    func testDeepLinkParsingAndActiveTurnTimer() throws {
        let approvalUrl = try XCTUnwrap(URL(string: "nous://open?hub=hub_home&session=sess_42&kind=approval_req"))
        let route = try XCTUnwrap(DeepLinkRoute.parse(approvalUrl))
        XCTAssertEqual(route.hubId, "hub_home")
        XCTAssertEqual(route.sessionId, "sess_42")
        XCTAssertEqual(route.kind, "approval_req")
        XCTAssertTrue(route.prefersNeedsYouTab)

        let turnUrl = try XCTUnwrap(URL(string: "nous://open?hub=hub_home&session=sess_99&kind=turn_completed"))
        let turnRoute = try XCTUnwrap(DeepLinkRoute.parse(turnUrl))
        XCTAssertFalse(turnRoute.prefersNeedsYouTab)
        XCTAssertEqual(turnRoute.sessionId, "sess_99")

        XCTAssertNil(DeepLinkRoute.parse(try XCTUnwrap(URL(string: "https://example.org/open?hub=h1"))))
        XCTAssertNil(DeepLinkRoute.parse(try XCTUnwrap(URL(string: "nous://unknown?hub=h1"))))
        XCTAssertNil(DeepLinkRoute.parse(try XCTUnwrap(URL(string: "nous://open"))))

        // Server-anchored ActiveTurnTimer never resets to 0s
        let timer = ActiveTurnTimer(startedAtMs: 1_700_000_000_000)
        XCTAssertEqual(timer.formattedElapsed(nowMs: 1_700_000_042_000), "42s")
        XCTAssertEqual(timer.formattedElapsed(nowMs: 1_700_000_135_000), "2m 15s")
        XCTAssertEqual(timer.formattedElapsed(nowMs: 1_700_003_840_000), "1h 04m")
    }
}
