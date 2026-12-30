import Foundation
import XCTest
@testable import NousCore

private final class MutableMockTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge
    let endpointDescription: String

    private let lock = NSLock()
    private var _shouldFailPing: Bool
    private var _pingDelayMs: UInt64
    private var _pingCount: Int = 0
    private var _closeCount: Int = 0
    private let onPingEntered: (@Sendable () async -> Void)?

    init(
        kind: ConnectionBadge,
        endpoint: String,
        shouldFailPing: Bool = false,
        pingDelayMs: UInt64 = 0,
        onPingEntered: (@Sendable () async -> Void)? = nil
    ) {
        self.transportKind = kind
        self.endpointDescription = endpoint
        self._shouldFailPing = shouldFailPing
        self._pingDelayMs = pingDelayMs
        self.onPingEntered = onPingEntered
    }

    var pingCount: Int { lock.withLock { _pingCount } }
    var closeCount: Int { lock.withLock { _closeCount } }

    func setShouldFailPing(_ value: Bool) {
        lock.withLock { _shouldFailPing = value }
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        HubHttpResponse(status: 200, headers: [:], body: Data("{}".utf8))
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
        let (delayMs, shouldFail) = lock.withLock { () -> (UInt64, Bool) in
            _pingCount += 1
            return (_pingDelayMs, _shouldFailPing)
        }
        if let onPingEntered {
            await onPingEntered()
        }
        if delayMs > 0 {
            try await Task.sleep(nanoseconds: delayMs * 1_000_000)
        }
        if shouldFail {
            throw HubTransportError.disconnected("mock ping failed")
        }
        return 10
    }

    func close() async {
        lock.withLock { _closeCount += 1 }
    }
}

private actor AsyncGate {
    private var isOpen = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func open() {
        isOpen = true
        let pending = waiters
        waiters.removeAll()
        for waiter in pending {
            waiter.resume()
        }
    }

    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { continuation in
            if isOpen {
                continuation.resume()
            } else {
                waiters.append(continuation)
            }
        }
    }
}

private final class LockedBool: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Bool
    init(_ initial: Bool) { _value = initial }
    var value: Bool {
        get { lock.withLock { _value } }
        set { lock.withLock { _value = newValue } }
    }
}

private final class LockedInt: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Int
    init(_ initial: Int = 0) { _value = initial }
    var value: Int { lock.withLock { _value } }
    @discardableResult
    func increment() -> Int {
        lock.withLock {
            _value += 1
            return _value
        }
    }
}

private final class LockedBadges: @unchecked Sendable {
    private let lock = NSLock()
    private var _items: [ConnectionBadge] = []
    func append(_ badge: ConnectionBadge) { lock.withLock { _items.append(badge) } }
    var items: [ConnectionBadge] { lock.withLock { _items } }
}

final class SmartRouterTransitionAndColdStartTests: XCTestCase {
    private func makeRouterHub(
        id: String = "hub_transition_test",
        boundary: NetworkBoundary = .lanWithRelay,
        withRelay: Bool = true
    ) -> (HubProfile, NousIdentity) {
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
        let hub = HubProfile(
            id: id,
            name: "Transition Hub",
            profileName: "oss",
            networkBoundary: boundary,
            directUrls: ["http://192.168.10.5:8790"],
            relay: relay,
            deviceId: "dev_trans",
            deviceFingerprint: peerIdentity.fingerprint,
            hubFingerprint: hubIdentity.fingerprint
        )
        return (hub, peerIdentity)
    }

    private func makeSession(
        id: String,
        title: String,
        archived: Bool = false,
        rolledOverTo: String? = nil,
        updatedAt: Int64 = 1_750_000_000_000
    ) -> SessionSummary {
        SessionSummary(
            id: id,
            botId: "bot_1",
            nodeId: "node_1",
            title: title,
            provider: "codex-acp",
            model: "gpt-5.4",
            status: "idle",
            derivedState: .idle,
            rolledOverTo: rolledOverTo,
            archived: archived,
            pinned: false,
            createdAt: updatedAt - 1_000,
            updatedAt: updatedAt
        )
    }

    @MainActor
    private func makeIsolatedDefaults() -> (UserDefaults, String) {
        let suiteName = "org.nous.ios.tests.coldstart.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        addTeardownBlock {
            UserDefaults(suiteName: suiteName)?.removePersistentDomain(forName: suiteName)
        }
        return (defaults, suiteName)
    }

    private func seedPersistedHubs(_ hubs: [HubProfile], activeHubId: String, in defaults: UserDefaults) throws {
        let encoded = try JSONEncoder().encode(hubs)
        defaults.set(encoded, forKey: "nous.ios.hubs.v1")
        defaults.set(activeHubId, forKey: "nous.ios.activeHubId.v1")
    }

    // MARK: - SmartRouter: Wi-Fi -> Different Wi-Fi Reprobe

    func testSmartRouterWifiToWifiReprobesAndFailsOverToRelayWhenDirectSocketDies() async throws {
        let (hub, peerIdentity) = makeRouterHub(boundary: .lanWithRelay, withRelay: true)
        let directReachable = LockedBool(true)
        let relayFactoryCalls = LockedInt()
        let hotSwitchedBadges = LockedBadges()
        let initialDirect = MutableMockTransport(kind: .directLan, endpoint: "http://192.168.10.5:8790", shouldFailPing: false, pingDelayMs: 0)
        let directFactoryCalls = LockedInt()

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            directHeadStartMs: 250,
            enablePathMonitor: false,
            directFactory: { url, _, _ in
                let call = directFactoryCalls.increment()
                if call == 1 {
                    return initialDirect
                }
                return MutableMockTransport(
                    kind: .directLan,
                    endpoint: url.absoluteString,
                    shouldFailPing: !directReachable.value,
                    pingDelayMs: 0
                )
            },
            relayFactory: { _, _, _, _ in
                relayFactoryCalls.increment()
                return MutableMockTransport(kind: .e2eeRelay, endpoint: "wss://relay.example.org/ws", shouldFailPing: false, pingDelayMs: 0)
            },
            onTransportChanged: { _, status in
                hotSwitchedBadges.append(status.badge)
            }
        )

        // 1. Connect on Office Wi-Fi over Direct LAN
        let resolved = try await router.resolveTransport()
        XCTAssertEqual(resolved.transportKind, .directLan)

        // 2. Staying on Office Wi-Fi: lightweight ping succeeds -> keep active Direct transport with zero Relay calls
        await router.handleNetworkTransition(interfaceKind: .wifi, pathSignature: "gw=192.168.10.1")
        var status = await router.status
        XCTAssertEqual(status.badge, .directLan)
        XCTAssertEqual(relayFactoryCalls.value, 0)

        // 3. Move to Cafe Wi-Fi (still `.wifi -> .wifi`!): Office LAN IP is now unreachable
        initialDirect.setShouldFailPing(true)
        directReachable.value = false
        await router.handleNetworkTransition(interfaceKind: .wifi, pathSignature: "gw=10.0.0.1")

        status = await router.status
        XCTAssertEqual(status.badge, .e2eeRelay, "Wi-Fi -> different Wi-Fi MUST reprobe and fail over to E2EE Relay instead of staying wedged on a dead LAN socket")
        XCTAssertEqual(relayFactoryCalls.value, 1)
        XCTAssertEqual(hotSwitchedBadges.items, [.e2eeRelay])
        await router.stop()
    }

    func testSmartRouterWifiToWifiRespectsLayer5IntranetOnlyHardGuard() async throws {
        let (hub, peerIdentity) = makeRouterHub(boundary: .intranetOnly, withRelay: true)
        let directReachable = LockedBool(true)
        let relayFactoryCalls = LockedInt()
        let initialDirect = MutableMockTransport(kind: .directLan, endpoint: "http://192.168.10.5:8790", shouldFailPing: false, pingDelayMs: 5)
        let directFactoryCalls = LockedInt()

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            directHeadStartMs: 20,
            enablePathMonitor: false,
            directFactory: { url, _, _ in
                let call = directFactoryCalls.increment()
                if call == 1 { return initialDirect }
                return MutableMockTransport(
                    kind: .directLan,
                    endpoint: url.absoluteString,
                    shouldFailPing: !directReachable.value,
                    pingDelayMs: 5
                )
            },
            relayFactory: { _, _, _, _ in
                relayFactoryCalls.increment()
                return MutableMockTransport(kind: .e2eeRelay, endpoint: "wss://relay.example.org/ws", shouldFailPing: false, pingDelayMs: 5)
            }
        )

        _ = try await router.resolveTransport()
        await router.handleNetworkTransition(interfaceKind: .wifi)

        // Switch to another Wi-Fi with identical/nil pathSignature where Direct is dead
        initialDirect.setShouldFailPing(true)
        directReachable.value = false
        await router.handleNetworkTransition(interfaceKind: .wifi)

        let status = await router.status
        XCTAssertEqual(status.badge, .offline, "intranet_only must mark offline when Direct dies on a different Wi-Fi")
        XCTAssertEqual(relayFactoryCalls.value, 0, "Layer 5 intranet_only guard MUST NEVER dial Relay on Wi-Fi -> Wi-Fi reprobe")
        await router.stop()
    }

    // MARK: - SmartRouter: Coalesced Burst Transitions (`needsReprobe`)

    func testSmartRouterCoalescesBurstTransitionsIntoSingleFollowUpReprobe() async throws {
        let (hub, peerIdentity) = makeRouterHub(boundary: .lanWithRelay, withRelay: true)
        let directReachable = LockedBool(false)
        let directProbes = LockedInt()
        let hotSwitchedBadges = LockedBadges()
        let probe2Entered = AsyncGate()
        let releaseProbe2 = AsyncGate()

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: peerIdentity,
            directHeadStartMs: 15,
            enablePathMonitor: false,
            directFactory: { url, _, _ in
                let attempt = directProbes.increment()
                if attempt == 2 {
                    // Hold probe #2 deterministically until all burst transitions have been queued
                    return MutableMockTransport(
                        kind: .directLan,
                        endpoint: url.absoluteString,
                        shouldFailPing: true,
                        pingDelayMs: 0,
                        onPingEntered: {
                            await probe2Entered.open()
                            await releaseProbe2.wait()
                        }
                    )
                }
                return MutableMockTransport(
                    kind: .directLan,
                    endpoint: url.absoluteString,
                    shouldFailPing: !directReachable.value,
                    pingDelayMs: 0
                )
            },
            relayFactory: { _, _, _, _ in
                MutableMockTransport(kind: .e2eeRelay, endpoint: "wss://relay.example.org/ws", shouldFailPing: false, pingDelayMs: 0)
            },
            onTransportChanged: { _, status in
                hotSwitchedBadges.append(status.badge)
            }
        )

        // 1. Initial resolve falls back to Relay (probe #1 fails Direct)
        let initial = try await router.resolveTransport()
        XCTAssertEqual(initial.transportKind, .e2eeRelay)
        XCTAssertEqual(directProbes.value, 1)

        // 2. Start Transition #1 (probe #2 blocks on `releaseProbe2` while `isTransitionProbing == true`)
        let firstTransition = Task {
            await router.handleNetworkTransition(interfaceKind: .wifi, pathSignature: "wifi-1")
        }

        // Wait deterministically until Transition #1 is actively inside probe #2, then flip Direct reachable & fire 3 burst transitions
        await probe2Entered.wait()
        directReachable.value = true

        await router.handleNetworkTransition(interfaceKind: .cellular, pathSignature: "cell-1")
        await router.handleNetworkTransition(interfaceKind: .wifi, pathSignature: "wifi-2")
        await router.handleNetworkTransition(interfaceKind: .wifi, pathSignature: "wifi-3")

        // Release probe #2 so Transition #1 finishes and runs its single coalesced follow-up probe
        await releaseProbe2.open()
        await firstTransition.value

        let status = await router.status
        XCTAssertEqual(status.badge, .directLan, "Coalesced needsReprobe follow-up MUST run after in-flight probe and upgrade to Direct LAN")
        XCTAssertEqual(directProbes.value, 3, "Expected 1 initial + 1 in-flight transition + 1 coalesced follow-up probe (not dropped and not 4 separate probes)")
        XCTAssertEqual(hotSwitchedBadges.items, [.directLan])
        await router.stop()
    }

    // MARK: - MultiHubStore: Cold-Start Session & Tab Restore + `.memoryOnly` Zero-Disk Guard

    @MainActor
    func testColdStartPersistsAndRestoresSelectedTabAndSessionPerHub() async throws {
        let (defaults, _) = makeIsolatedDefaults()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())

        let hubA = HubProfile(
            id: "hub_alpha",
            name: "Alpha Hub",
            profileName: "oss",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://127.0.0.1:8790"],
            relay: nil,
            deviceId: "dev_a",
            deviceFingerprint: "fp_a",
            hubFingerprint: nil,
            storagePolicy: .ephemeralEncrypted
        )
        let hubB = HubProfile(
            id: "hub_beta",
            name: "Beta Hub",
            profileName: "oss",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://127.0.0.1:8791"],
            relay: nil,
            deviceId: "dev_b",
            deviceFingerprint: "fp_b",
            hubFingerprint: nil,
            storagePolicy: .ephemeralEncrypted
        )
        try seedPersistedHubs([hubA, hubB], activeHubId: hubA.id, in: defaults)

        // Session 1: User picks tab & session on hubA, then switches to hubB and picks a different tab & session
        let store1 = MultiHubStore(keychain: keychain, userDefaults: defaults)
        store1.selectedTab = .needsYou
        store1.selectedSessionId = "sess_a_active"

        await store1.switchHub(to: hubB.id)
        store1.selectedTab = .fleet
        store1.selectedSessionId = "sess_b_active"

        // Cold start #1: boots on hubB (last active hub)
        let coldStoreB = MultiHubStore(keychain: keychain, userDefaults: defaults)
        XCTAssertEqual(coldStoreB.activeHubId, hubB.id)
        XCTAssertEqual(coldStoreB.selectedTab, .fleet, "Cold start MUST immediately restore last selectedTab for active hub")
        XCTAssertNil(coldStoreB.selectedSessionId, "selectedSessionId should wait for snapshot validation before restoring")

        coldStoreB.syncEngineDidUpdateSnapshot(
            CachedHubSnapshot(
                latestSyncSeq: 10,
                sessions: [
                    makeSession(id: "sess_b_other", title: "Other"),
                    makeSession(id: "sess_b_active", title: "Active B"),
                ],
                savedAtMs: 1_750_000_000_000
            )
        )
        XCTAssertEqual(coldStoreB.selectedSessionId, "sess_b_active", "Cache hydration MUST restore last active session when it exists and is not archived")

        // Switch back to hubA -> hubA's tab & session must still be preserved independently
        await coldStoreB.switchHub(to: hubA.id)
        XCTAssertEqual(coldStoreB.selectedTab, .needsYou)
        coldStoreB.syncEngineDidUpdateSnapshot(
            CachedHubSnapshot(
                latestSyncSeq: 11,
                sessions: [
                    makeSession(id: "sess_a_active", title: "Active A"),
                ],
                savedAtMs: 1_750_000_000_100
            )
        )
        XCTAssertEqual(coldStoreB.selectedSessionId, "sess_a_active")
    }

    @MainActor
    func testColdStartDoesNotRestoreArchivedOrDeletedSessionAndFollowsRollover() throws {
        let (defaults, _) = makeIsolatedDefaults()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())

        let hub = HubProfile(
            id: "hub_filter",
            name: "Filter Hub",
            profileName: "oss",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://127.0.0.1:8790"],
            relay: nil,
            deviceId: "dev_f",
            deviceFingerprint: "fp_f",
            hubFingerprint: nil,
            storagePolicy: .ephemeralEncrypted
        )
        try seedPersistedHubs([hub], activeHubId: hub.id, in: defaults)

        // Case 1: Archived session must NOT be restored
        let writer1 = MultiHubStore(keychain: keychain, userDefaults: defaults)
        writer1.selectedSessionId = "sess_archived"

        let readerArchived = MultiHubStore(keychain: keychain, userDefaults: defaults)
        readerArchived.syncEngineDidUpdateSnapshot(
            CachedHubSnapshot(
                latestSyncSeq: 20,
                sessions: [
                    makeSession(id: "sess_archived", title: "Old Archived", archived: true),
                    makeSession(id: "sess_live", title: "Live"),
                ],
                savedAtMs: 1_750_000_000_000
            )
        )
        XCTAssertNil(readerArchived.selectedSessionId, "Archived session MUST NOT be restored on cold start")

        // Case 2: Deleted/missing session must NOT be restored
        let writer2 = MultiHubStore(keychain: keychain, userDefaults: defaults)
        writer2.selectedSessionId = "sess_deleted"

        let readerDeleted = MultiHubStore(keychain: keychain, userDefaults: defaults)
        readerDeleted.syncEngineDidUpdateSnapshot(
            CachedHubSnapshot(
                latestSyncSeq: 21,
                sessions: [
                    makeSession(id: "sess_live", title: "Live"),
                ],
                savedAtMs: 1_750_000_000_000
            )
        )
        XCTAssertNil(readerDeleted.selectedSessionId, "Missing/deleted session MUST NOT be restored on cold start")

        // Case 3: Rolled-over session follows successor when successor is active
        let writer3 = MultiHubStore(keychain: keychain, userDefaults: defaults)
        writer3.selectedSessionId = "sess_gen1"

        let readerRollover = MultiHubStore(keychain: keychain, userDefaults: defaults)
        readerRollover.syncEngineDidUpdateSnapshot(
            CachedHubSnapshot(
                latestSyncSeq: 22,
                sessions: [
                    makeSession(id: "sess_gen1", title: "Gen 1", rolledOverTo: "sess_gen2"),
                    makeSession(id: "sess_gen2", title: "Gen 2"),
                ],
                savedAtMs: 1_750_000_000_000
            )
        )
        XCTAssertEqual(readerRollover.selectedSessionId, "sess_gen2", "Cold start should follow active rollover successor")
    }

    @MainActor
    func testMemoryOnlyPrivacyPolicyWritesZeroSessionIdsToUserDefaultsAndPurgesOnDowngrade() async throws {
        let (defaults, _) = makeIsolatedDefaults()
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())

        let memoryHub = HubProfile(
            id: "hub_mem_only",
            name: "Memory Only Hub",
            profileName: "work",
            networkBoundary: .intranetOnly,
            directUrls: ["http://127.0.0.1:8790"],
            relay: nil,
            deviceId: "dev_m",
            deviceFingerprint: "fp_m",
            hubFingerprint: nil,
            storagePolicy: .memoryOnly
        )
        try seedPersistedHubs([memoryHub], activeHubId: memoryHub.id, in: defaults)

        let secretSessionId = "sess_zero_disk_canary_999"
        let memStore = MultiHubStore(keychain: keychain, userDefaults: defaults)
        memStore.selectedTab = .fleet
        memStore.selectedSessionId = secretSessionId

        // Verify ZERO navigation data or session IDs written to UserDefaults
        XCTAssertNil(defaults.data(forKey: "nous.ios.navigationStateByHub.v1"))
        for (_, val) in defaults.dictionaryRepresentation() {
            if let str = val as? String {
                XCTAssertFalse(str.contains(secretSessionId), "memoryOnly policy leaked session ID into UserDefaults string")
            } else if let data = val as? Data, let text = String(data: data, encoding: .utf8) {
                XCTAssertFalse(text.contains(secretSessionId), "memoryOnly policy leaked session ID into UserDefaults data")
            }
        }

        // Cold start on memoryOnly hub MUST NOT restore previous session or tab
        let coldMemStore = MultiHubStore(keychain: keychain, userDefaults: defaults)
        XCTAssertEqual(coldMemStore.selectedTab, .sessions)
        coldMemStore.syncEngineDidUpdateSnapshot(
            CachedHubSnapshot(
                latestSyncSeq: 30,
                sessions: [makeSession(id: secretSessionId, title: "Top Secret")],
                savedAtMs: 1_750_000_000_000
            )
        )
        XCTAssertNil(coldMemStore.selectedSessionId, "memoryOnly hub MUST NOT restore session IDs across cold start")

        // Verify switching an existing ephemeralEncrypted hub -> memoryOnly immediately purges saved session IDs
        let downgradeHub = HubProfile(
            id: "hub_downgrade",
            name: "Downgrade Hub",
            profileName: "oss",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://127.0.0.1:8792"],
            relay: nil,
            deviceId: "dev_d",
            deviceFingerprint: "fp_d",
            hubFingerprint: nil,
            storagePolicy: .ephemeralEncrypted
        )
        try seedPersistedHubs([downgradeHub], activeHubId: downgradeHub.id, in: defaults)
        let downgradeStore = MultiHubStore(keychain: keychain, userDefaults: defaults)
        downgradeStore.selectedSessionId = "sess_before_downgrade"
        XCTAssertNotNil(defaults.data(forKey: "nous.ios.navigationStateByHub.v1"))

        await downgradeStore.updateStoragePolicy(.memoryOnly, for: downgradeHub.id)
        XCTAssertNil(defaults.data(forKey: "nous.ios.navigationStateByHub.v1"), "Switching hub to memoryOnly MUST purge previously persisted session IDs immediately")
    }
}
