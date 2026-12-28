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

    func testPairingQrPayloadParserUriRawJsonOrderingAndDeepLink() throws {
        // Construct a payload whose JSON base64url contains `-`, `_`, and is unpadded (length % 4 != 0)
        let original = PairingQrPayload(
            v: 1,
            hubName: "Workstation Hub ??>>",
            profile: "home",
            networkBoundary: .lanWithRelay,
            directUrls: [
                "http://127.0.0.1:8788",
                "http://192.168.1.42:8788",
                "http://localhost:8788",
                "https://hub.example.org",
            ],
            relay: PairingQrRelayInfo(
                url: "wss://relay.example.org/ws",
                roomId: String(repeating: "a", count: 64),
                hubFingerprint: String(repeating: "a", count: 64),
                hubPublicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n-----END PUBLIC KEY-----\n"
            ),
            ticket: String(repeating: "b", count: 64),
            exp: 1_800_000_000_000
        )

        let jsonData = try JSONEncoder().encode(original)
        let rawJson = try XCTUnwrap(String(data: jsonData, encoding: .utf8))
        let b64UrlUnpadded = jsonData
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        XCTAssertTrue(b64UrlUnpadded.contains("-") || b64UrlUnpadded.contains("_") || b64UrlUnpadded.count % 4 != 0)

        let pairingUri = "nous://pair?v=1&data=\(b64UrlUnpadded)"

        // 1. Parse `nous://pair?v=1&data=<base64url>` (with leading/trailing whitespace)
        let parsedFromUri = try PairingQrPayload.parse(from: "  \n\(pairingUri)\n  ")
        XCTAssertEqual(parsedFromUri, original)

        // 2. Parse raw JSON (backwards compatible)
        let parsedFromJson = try PairingQrPayload.parse(from: rawJson)
        XCTAssertEqual(parsedFromJson, original)

        // 3. Verify explicit `-` and `_` unpadded base64url decoding directly
        let sampleBytes = Data([0xfb, 0xff, 0xfe, 0xfd, 0xfc]) // produces "+//+/fw=" -> "-//-_fw"
        let encodedUrlSafe = sampleBytes
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        XCTAssertTrue(encodedUrlSafe.contains("-"))
        XCTAssertTrue(encodedUrlSafe.contains("_"))
        XCTAssertEqual(try PairingQrPayload.decodeBase64Url(encodedUrlSafe), sampleBytes)

        // 4. Verify non-loopback LAN/VPN URLs are ordered strictly before loopback URLs
        XCTAssertEqual(original.orderedDirectUrls, [
            "http://192.168.1.42:8788",
            "https://hub.example.org",
            "http://127.0.0.1:8788",
            "http://localhost:8788",
        ])

        // 5. Verify `NousDeepLink.parse` handles both `nous://pair?...` and `nous://open?...`
        let pairDeepLink = try XCTUnwrap(NousDeepLink.parse(try XCTUnwrap(URL(string: pairingUri))))
        XCTAssertEqual(pairDeepLink, .pair(uri: pairingUri, payload: original))

        let openUrl = try XCTUnwrap(URL(string: "nous://open?hub=h1&session=s1&kind=turn_completed"))
        let openDeepLink = try XCTUnwrap(NousDeepLink.parse(openUrl))
        XCTAssertEqual(openDeepLink, .open(DeepLinkRoute(hubId: "h1", sessionId: "s1", kind: "turn_completed")))

        // 6. Negative cases: empty, invalid URI, missing data, bad base64url, unsupported v=2, bad JSON
        XCTAssertThrowsError(try PairingQrPayload.parse(from: "   ")) { err in
            XCTAssertEqual(err as? PairingPayloadError, .emptyInput)
        }
        XCTAssertThrowsError(try PairingQrPayload.parse(from: "nous://open?hub=h1")) { err in
            XCTAssertEqual(err as? PairingPayloadError, .invalidPairingUri)
        }
        XCTAssertThrowsError(try PairingQrPayload.parse(from: "nous://pair?v=1")) { err in
            XCTAssertEqual(err as? PairingPayloadError, .missingDataParameter)
        }
        XCTAssertThrowsError(try PairingQrPayload.parse(from: "nous://pair?v=2&data=abc")) { err in
            XCTAssertEqual(err as? PairingPayloadError, .unsupportedVersion(2))
        }
        XCTAssertThrowsError(try PairingQrPayload.parse(from: "nous://pair?v=1&data=%%%")) { err in
            XCTAssertEqual(err as? PairingPayloadError, .invalidBase64Url)
        }
        XCTAssertThrowsError(try PairingQrPayload.parse(from: "{not-json}")) { err in
            guard case .invalidJson = err as? PairingPayloadError else {
                return XCTFail("Expected invalidJson, got \(err)")
            }
        }
    }

    func testVoiceAndDispatchDeepLinksAndUrlBuilders() throws {
        // 1. Bare nous://voice
        let voiceUrl = NousDeepLink.voiceURL()
        XCTAssertEqual(voiceUrl.absoluteString, "nous://voice")
        XCTAssertEqual(NousDeepLink.parse(voiceUrl), .voice(VoiceDeepLinkRoute(botQuery: nil, hubId: nil)))

        // 2. nous://voice with bot & hub
        let targetedVoiceUrl = NousDeepLink.voiceURL(bot: "architect", hubId: "hub_studio")
        XCTAssertEqual(
            NousDeepLink.parse(targetedVoiceUrl),
            .voice(VoiceDeepLinkRoute(botQuery: "architect", hubId: "hub_studio"))
        )

        // 3. nous://dispatch with bot + encoded prompt round-trip
        let dispatchUrl = try XCTUnwrap(
            NousDeepLink.dispatchURL(prompt: "Run unit tests & check CI status", bot: "verifier", hubId: "hub_studio")
        )
        XCTAssertEqual(
            NousDeepLink.parse(dispatchUrl),
            .dispatch(DispatchDeepLinkRoute(
                prompt: "Run unit tests & check CI status",
                botQuery: "verifier",
                hubId: "hub_studio"
            ))
        )

        // 4. nous://dispatch without bot still parses cleanly
        let promptOnlyUrl = try XCTUnwrap(URL(string: "nous://dispatch?prompt=Summarize%20open%20PRs"))
        XCTAssertEqual(
            NousDeepLink.parse(promptOnlyUrl),
            .dispatch(DispatchDeepLinkRoute(prompt: "Summarize open PRs", botQuery: nil, hubId: nil))
        )

        // 5. Invalid/empty dispatch links rejected
        XCTAssertNil(NousDeepLink.dispatchURL(prompt: "   "))
        XCTAssertNil(NousDeepLink.parse(try XCTUnwrap(URL(string: "nous://dispatch?bot=architect"))))
        XCTAssertNil(NousDeepLink.parse(try XCTUnwrap(URL(string: "https://example.org/voice"))))
    }

    func testIntentBotResolverAndPrivacySafeInboxSummary() throws {
        let bots = [
            BotSummary(id: "b1", name: "Architect", slug: "architect"),
            BotSummary(id: "b2", name: "Ops Pilot", slug: "ops"),
            BotSummary(id: "b3", name: "Verifier", slug: "verifier"),
        ]

        // Explicit bot slug (case-insensitive, optional @)
        let explicitSlug = NousIntentBotResolver.resolve(botName: "@OPS", prompt: "Restart staging node", bots: bots)
        XCTAssertEqual(explicitSlug.targetBot?.id, "b2")
        XCTAssertEqual(explicitSlug.effectivePrompt, "Restart staging node")
        XCTAssertTrue(explicitSlug.matchedExplicitBot)

        // Explicit partial bot name
        let partialName = NousIntentBotResolver.resolve(botName: "Ops", prompt: "Check logs", bots: bots)
        XCTAssertEqual(partialName.targetBot?.id, "b2")

        // Hotword prefix extraction when botName is nil
        let hotword = NousIntentBotResolver.resolve(botName: nil, prompt: "Verifier, run E2E suite", bots: bots)
        XCTAssertEqual(hotword.targetBot?.id, "b3")
        XCTAssertEqual(hotword.effectivePrompt, "run E2E suite")
        XCTAssertTrue(hotword.matchedExplicitBot)

        // Default bot fallback when neither explicit nor prefix matches
        let fallback = NousIntentBotResolver.resolve(botName: nil, prompt: "Review today's changelog", bots: bots)
        XCTAssertEqual(fallback.targetBot?.id, "b1")
        XCTAssertEqual(fallback.effectivePrompt, "Review today's changelog")
        XCTAssertFalse(fallback.matchedExplicitBot)

        // Privacy-safe inbox summary MUST report counts only and NEVER leak command previews or secrets
        let nowMs: Int64 = 1_750_000_000_000
        let inbox = InboxPayload(
            generatedAt: nowMs,
            pendingApprovals: [
                ApprovalRequest(
                    approvalId: "a1",
                    sessionId: "s1",
                    toolName: "shell_exec",
                    summary: "Rotate secret token",
                    commandPreview: "rm -rf /var/secret-token-xyz && curl -H 'Bearer topsecret'",
                    matchedRule: "destructive_rm_rf",
                    matchedSnippet: "rm -rf /var/secret-token-xyz",
                    denyAllowSession: true,
                    riskTier: .hardL2,
                    createdAt: nowMs
                ),
                ApprovalRequest(
                    approvalId: "a2",
                    sessionId: "s2",
                    toolName: "git_push",
                    summary: "Push branch",
                    commandPreview: "git push origin main",
                    riskTier: .softL2,
                    createdAt: nowMs
                ),
            ],
            pendingDecisions: [
                DecisionRequest(
                    id: "d1",
                    sessionId: "s1",
                    botId: "b1",
                    title: "Secret DB Choice",
                    question: "Pick private endpoint?",
                    options: [],
                    createdAt: nowMs
                ),
            ],
            pendingDrafts: [],
            pendingTakeovers: [],
            pendingTerminalAttention: [],
            offlineNodes: [],
            failedJobs: [
                FailedJob(
                    jobId: "j1",
                    runId: "r1",
                    sessionId: "s2",
                    botId: "b2",
                    nodeId: "n1",
                    errorText: "PRIVATE_HOST_10_0_0_99_FAILED",
                    createdAt: nowMs
                ),
            ]
        )

        let enSummary = NousInboxSummaryFormatter.format(hubName: "Studio Hub", inbox: inbox, isChinese: false, fromCache: false)
        XCTAssertEqual(
            enSummary,
            "You have 2 pending approvals (1 Hard L2), 1 decision card, and 1 failed job on Studio Hub."
        )
        XCTAssertFalse(enSummary.contains("rm -rf"))
        XCTAssertFalse(enSummary.contains("topsecret"))
        XCTAssertFalse(enSummary.contains("PRIVATE_HOST"))

        let zhCachedSummary = NousInboxSummaryFormatter.format(hubName: "Studio Hub", inbox: inbox, isChinese: true, fromCache: true)
        XCTAssertTrue(zhCachedSummary.contains("2 项待审批（含 1 项高危 L2）"))
        XCTAssertTrue(zhCachedSummary.contains("1 张决策卡片"))
        XCTAssertTrue(zhCachedSummary.contains("1 个失败任务"))
        XCTAssertTrue(zhCachedSummary.contains("离线缓存"))
        XCTAssertFalse(zhCachedSummary.contains("topsecret"))

        let clearSummary = NousInboxSummaryFormatter.format(hubName: "Studio Hub", inbox: .empty, isChinese: false, fromCache: false)
        XCTAssertTrue(clearSummary.contains("All clear on Studio Hub"))
    }

    @MainActor
    func testMultiHubStoreVoiceAndDispatchDeepLinks() async throws {
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let suite = "org.nous.tests.intent.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: EncryptedCacheStore(keychain: keychain),
            userDefaults: defaults
        )

        // Unpaired store returns graceful noHubPaired
        let unpairedDispatch = await store.dispatchFromIntent(prompt: "Check CI", botName: nil)
        XCTAssertEqual(unpairedDispatch, .noHubPaired)
        let unpairedInbox = await store.fetchInboxForIntent()
        XCTAssertEqual(unpairedInbox, .noHubPaired)

        // Hydrate showcase state to verify voice & dispatch deep link routing
        let hub = HubProfile(
            id: "hub_studio",
            name: "Studio Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_1",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: String(repeating: "b", count: 64)
        )
        let bots = [
            BotSummary(id: "bot_arch", name: "Architect", slug: "architect"),
            BotSummary(id: "bot_qa", name: "Verifier", slug: "verifier"),
        ]
        store.loadShowcaseState(
            hubs: [hub],
            activeHubId: hub.id,
            connectionStatus: ConnectionStatus(badge: .directLan, rttMs: 5),
            snapshot: CachedHubSnapshot(bots: bots, inbox: .empty),
            eventsBySessionId: [:]
        )

        // Voice deep link queues VoiceSheetRequest with target bot query
        await store.handleDeepLink(NousDeepLink.voiceURL(bot: "verifier"))
        XCTAssertEqual(store.pendingVoiceSheetRequest?.botQuery, "verifier")
        XCTAssertEqual(store.resolveBot(matching: store.pendingVoiceSheetRequest?.botQuery)?.id, "bot_qa")

        // Dispatch deep link creates session for matched bot & selects Sessions tab
        let dispatchUrl = try XCTUnwrap(NousDeepLink.dispatchURL(prompt: "Run smoke tests", bot: "verifier"))
        await store.handleDeepLink(dispatchUrl)
        XCTAssertEqual(store.selectedTab, .sessions)
        XCTAssertNotNil(store.selectedSessionId)
        XCTAssertEqual(store.snapshot.sessions.first?.botId, "bot_qa")
        XCTAssertEqual(store.snapshot.sessions.first?.firstUserPreview, "Run smoke tests")

        // Inbox fetch on paired showcase store succeeds
        let inboxOutcome = await store.fetchInboxForIntent()
        XCTAssertEqual(inboxOutcome, .ready(hubName: "Studio Hub", inbox: .empty, fromCache: false))
    }
}
