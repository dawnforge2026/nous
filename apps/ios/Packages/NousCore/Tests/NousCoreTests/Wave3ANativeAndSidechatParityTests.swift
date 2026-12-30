import Foundation
import XCTest
@testable import NousCore

private final class Wave3AMockTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String = "http://127.0.0.1:8787"

    private let lock = NSLock()
    private var _requests: [(method: String, path: String, body: String?)] = []
    private let handler: @Sendable (String, String, Data?) throws -> HubHttpResponse

    var requests: [(method: String, path: String, body: String?)] {
        lock.withLock { _requests }
    }

    init(handler: @escaping @Sendable (String, String, Data?) throws -> HubHttpResponse) {
        self.handler = handler
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let bodyText = body.flatMap { String(data: $0, encoding: .utf8) }
        lock.withLock {
            _requests.append((method, path, bodyText))
        }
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

    func uploadArtifact(data: Data, mimeType: String, sessionId: String?, filename: String?) async throws -> ArtifactUploadResponse {
        throw HubTransportError.uploadFailed("Unused in mock")
    }

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 5 }
    func close() async {}
}

final class Wave3ANativeAndSidechatParityTests: XCTestCase {
    private func makeTestHub() -> HubProfile {
        HubProfile(
            id: "hub_wave3a_test",
            name: "Wave3A Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8787"],
            relay: nil,
            deviceId: "dev_wave3a_01",
            deviceFingerprint: "dev_fp_3a",
            hubFingerprint: "hub_fp_3a",
            storagePolicy: .memoryOnly
        )
    }

    private func makeSyncEngine(transport: any HubTransport) -> SyncEngine {
        let hub = makeTestHub()
        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok_wave3a_test",
            identity: nil,
            enablePathMonitor: false,
            directFactory: { _, _, _ in transport }
        )
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-wave3a-tests-\(UUID().uuidString)", isDirectory: true)
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        return SyncEngine(hub: hub, router: router, cacheStore: cache)
    }

    // MARK: - 1. APNs Token Formatting & Device Push Payload Serialization

    func testApnsTokenHexFormattingValidationAndPayloadSerialization() throws {
        let bytes = Data([0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF])
        let hex = ApnsTokenFormatter.hexString(from: bytes)
        XCTAssertEqual(hex, "deadbeef0123456789abcdef")
        XCTAssertTrue(ApnsTokenFormatter.isValidHexToken(hex))
        XCTAssertFalse(ApnsTokenFormatter.isValidHexToken("not-hex!"))
        XCTAssertFalse(ApnsTokenFormatter.isValidHexToken("abc"))
        XCTAssertEqual(ApnsTokenFormatter.maskedHint(for: hex), "deadbe…cdef")

        let quiet = MobileQuietHours(
            enabled: true,
            startHour: 22,
            startMinute: 30,
            endHour: 7,
            endMinute: 15,
            timezone: "UTC",
            bypassHardL2: true
        )
        let existingSummary = DevicePushChannelSummary(
            deviceId: "dev_wave3a_01",
            provider: .apns,
            hasDeviceKeyOrToken: true,
            events: [.approvalReq, .decisionRequested, .turnFailed],
            deepLinkScheme: "nous",
            enabled: true,
            quietHours: quiet
        )

        let config = ApnsDevicePushPayloadBuilder.makeConfig(
            deviceTokenHex: "  DEADBEEF0123456789ABCDEF  ",
            existingSummary: existingSummary
        )
        XCTAssertEqual(config.provider, .apns)
        XCTAssertEqual(config.deviceKeyOrToken, "deadbeef0123456789abcdef")
        XCTAssertEqual(config.events, [.approvalReq, .decisionRequested, .turnFailed])
        XCTAssertEqual(config.quietHours, quiet)
        XCTAssertTrue(config.enabled)

        // Verify JSON wire format matches Hub PUT /api/v1/devices/:deviceId/push contract
        let encoded = try JSONEncoder().encode(config)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(json["provider"] as? String, "apns")
        XCTAssertEqual(json["deviceKeyOrToken"] as? String, "deadbeef0123456789abcdef")
        XCTAssertEqual(json["deepLinkScheme"] as? String, "nous")
        XCTAssertEqual(json["enabled"] as? Bool, true)

        // Auto-sync guard must NOT overwrite an explicitly configured Bark channel unless forced
        let barkResponse = DevicePushGetResponse(
            configured: true,
            channel: DevicePushChannelSummary(deviceId: "dev_wave3a_01", provider: .bark)
        )
        XCTAssertFalse(ApnsDevicePushPayloadBuilder.shouldAutoSync(existingResponse: barkResponse, forceOverride: false))
        XCTAssertTrue(ApnsDevicePushPayloadBuilder.shouldAutoSync(existingResponse: barkResponse, forceOverride: true))
        XCTAssertTrue(ApnsDevicePushPayloadBuilder.shouldAutoSync(existingResponse: DevicePushGetResponse(configured: false, channel: nil)))

        // Non-alarming capability hint on Simulator / missing entitlement
        let simHint = ApnsCapabilityHintFormatter.friendlyFallbackHint(for: "remote notifications are not supported in the simulator")
        XCTAssertTrue(simHint.lowercased().contains("simulator"))
        let entHint = ApnsCapabilityHintFormatter.friendlyFallbackHint(for: "no valid \"aps-environment\" entitlement string found")
        XCTAssertTrue(entHint.lowercased().contains("local/relay"))
    }

    // MARK: - 2. Live Activity State Transitions, Throttling & Deep Link Routing

    func testLiveActivityStateMachineTransitionsThrottlingAndDeepLinks() {
        let baseDate = Date(timeIntervalSince1970: 1_770_000_000)

        let runningInput = NousTurnActivityStateMachine.SnapshotInput(
            hubId: "hub_alpha",
            sessionId: "sess_42",
            sessionTitle: "Refactor transport layer",
            botName: "Architect",
            sessionStatus: "running",
            isLiveStreaming: true,
            activeToolSummary: "Tool: read_file",
            pendingApprovalsCount: 0,
            startedAt: baseDate
        )
        let runningState = NousTurnActivityStateMachine.deriveContentState(from: runningInput, now: baseDate)
        XCTAssertEqual(runningState.status, .running)
        XCTAssertEqual(runningState.pendingApprovalsCount, 0)
        XCTAssertTrue(NousTurnActivityStateMachine.shouldStartOrKeepAlive(for: runningState.status))
        XCTAssertEqual(
            runningState.deepLinkURL(hubId: "hub_alpha", sessionId: "sess_42").absoluteString,
            "nous://session/sess_42?hub=hub_alpha"
        )

        // Rapid tool summary change within < 2s should throttle; status change must NOT throttle
        let rapidToolChange = NousTurnActivityContentState(
            status: .running,
            activeToolSummary: "Tool: grep",
            pendingApprovalsCount: 0,
            updatedAt: baseDate.addingTimeInterval(0.5)
        )
        XCTAssertTrue(NousTurnActivityStateMachine.shouldThrottleUpdate(previous: runningState, next: rapidToolChange))

        let approvalInput = NousTurnActivityStateMachine.SnapshotInput(
            hubId: "hub_alpha",
            sessionId: "sess_42",
            sessionTitle: "Refactor transport layer",
            botName: "Architect",
            sessionStatus: "awaiting_approval",
            activeToolSummary: "rm -rf build/",
            pendingApprovalsCount: 1,
            startedAt: baseDate
        )
        let approvalState = NousTurnActivityStateMachine.deriveContentState(
            from: approvalInput,
            now: baseDate.addingTimeInterval(0.3)
        )
        XCTAssertEqual(approvalState.status, .awaitingApproval)
        XCTAssertFalse(
            NousTurnActivityStateMachine.shouldThrottleUpdate(previous: runningState, next: approvalState),
            "Status transitions to awaiting_approval must flush immediately without throttling"
        )
        XCTAssertEqual(
            approvalState.deepLinkURL(hubId: "hub_alpha", sessionId: "sess_42").absoluteString,
            "nous://needs-you?hub=hub_alpha"
        )

        // Terminal states (completed / failed) end the Live Activity
        let completedStatus = NousTurnActivityStateMachine.deriveStatus(
            sessionStatus: "idle",
            isLiveStreaming: false,
            pendingApprovalsCount: 0
        )
        XCTAssertEqual(completedStatus, .completed)
        XCTAssertFalse(NousTurnActivityStateMachine.shouldStartOrKeepAlive(for: completedStatus))

        let failedStatus = NousTurnActivityStateMachine.deriveStatus(
            sessionStatus: "error",
            isLiveStreaming: false,
            pendingApprovalsCount: 0
        )
        XCTAssertEqual(failedStatus, .failed)
        XCTAssertTrue(failedStatus.isTerminal)
    }

    func testDeepLinkParsingForVoiceNeedsYouSessionAndShare() throws {
        // nous://voice
        let voiceUrl = NousDeepLink.voiceURL(bot: "ops", hubId: "hub_1")
        XCTAssertEqual(
            NousDeepLink.parse(voiceUrl),
            .voice(VoiceDeepLinkRoute(botQuery: "ops", hubId: "hub_1"))
        )

        // nous://needs-you
        let needsYouUrl = NousDeepLink.needsYouURL(hubId: "hub_1")
        XCTAssertEqual(
            NousDeepLink.parse(needsYouUrl),
            .needsYou(NeedsYouDeepLinkRoute(hubId: "hub_1"))
        )

        // nous://session/<sid>?hub=<id>
        let sessionUrl = NousDeepLink.sessionURL(sessionId: "sess_99", hubId: "hub_1")
        XCTAssertEqual(
            NousDeepLink.parse(sessionUrl),
            .open(DeepLinkRoute(hubId: "hub_1", sessionId: "sess_99", kind: nil))
        )

        // nous://share?text=...&url=...&note=...&handoffId=...
        let shareUrl = NousDeepLink.shareURL(
            text: "Release notes snippet",
            url: "https://example.org/pr/42",
            note: "Review this PR",
            handoffId: "hoff_123",
            hubId: "hub_1"
        )
        guard case .share(let shareRoute) = NousDeepLink.parse(shareUrl) else {
            return XCTFail("Expected .share deep link route for \(shareUrl)")
        }
        XCTAssertEqual(shareRoute.url, "https://example.org/pr/42")
        XCTAssertEqual(shareRoute.note, "Review this PR")
        XCTAssertEqual(shareRoute.handoffId, "hoff_123")
        XCTAssertEqual(shareRoute.hubId, "hub_1")
        XCTAssertTrue(shareRoute.composedDraftText.contains("Review this PR"))
        XCTAssertTrue(shareRoute.composedDraftText.contains("https://example.org/pr/42"))
    }

    func testSharedContainerStoreWidgetSnapshotAndShareInboxQueueRoundTrip() throws {
        let suiteName = "Wave3ASharedContainerTest.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-wave3a-shared-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let snap = NousWidgetFleetSnapshot(
            hubName: "Studio Hub",
            hubId: "hub_studio",
            connectionLabel: "LAN",
            isConnected: true,
            runningSessionsCount: 3,
            pendingApprovalsCount: 2,
            hardL2Count: 1,
            pendingDecisionsCount: 1,
            failedJobsCount: 0,
            activeBotSummary: "Architect · Shipping Wave 3A"
        )
        XCTAssertTrue(NousSharedContainerStore.saveWidgetSnapshot(snap, defaults: defaults))
        let loadedSnap = NousSharedContainerStore.loadWidgetSnapshot(defaults: defaults)
        XCTAssertEqual(loadedSnap?.hubName, "Studio Hub")
        XCTAssertEqual(loadedSnap?.actionableCount, 3)
        XCTAssertEqual(loadedSnap?.hardL2Count, 1)

        let fakeImage = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
        let item = NousSharedInboxItem(
            id: "share_001",
            text: "Stack trace from Safari",
            url: "https://example.org/issue/7",
            note: "Debug this crash",
            imageMimeType: "image/jpeg"
        )
        XCTAssertTrue(
            NousSharedContainerStore.enqueueSharedItem(
                item,
                imageData: fakeImage,
                defaults: defaults,
                containerURL: tmpDir
            )
        )

        let consumed = NousSharedContainerStore.consumeSharedItem(
            id: "share_001",
            defaults: defaults,
            containerURL: tmpDir
        )
        XCTAssertEqual(consumed?.item.id, "share_001")
        XCTAssertEqual(consumed?.item.note, "Debug this crash")
        XCTAssertEqual(consumed?.imageData, fakeImage)
        XCTAssertTrue(NousSharedContainerStore.loadQueuedSharedItems(defaults: defaults).isEmpty)
    }

    @MainActor
    func testMultiHubStoreHandlesNeedsYouVoiceAndShareDeepLinks() async {
        let suiteName = "Wave3AStoreDeepLink.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            userDefaults: defaults
        )

        await store.handleDeepLink(NousDeepLink.needsYouURL())
        XCTAssertEqual(store.selectedTab, .needsYou)

        await store.handleDeepLink(NousDeepLink.voiceURL(bot: "architect"))
        XCTAssertEqual(store.pendingVoiceSheetRequest?.botQuery, "architect")

        await store.handleDeepLink(NousDeepLink.shareURL(url: "https://example.org/spec", note: "Summarize"))
        XCTAssertNotNil(store.pendingShareHandoff)
        XCTAssertEqual(store.pendingShareHandoff?.urlString, "https://example.org/spec")
        XCTAssertTrue(store.pendingShareHandoff?.draftText.contains("Summarize") == true)
    }

    // MARK: - 3. SideChat Artifacts, Model/Effort Overrides & Reopen Closed SideChat

    func testSidechatCreateWithModelOverridesSendTurnWithArtifactsAndReopenClosed() async throws {
        let transport = Wave3AMockTransport { method, path, _ in
            if method == "POST" && path == "/api/v1/sessions/sess_parent/sidechats" {
                let json = """
                {
                  "sidechat": {
                    "id": "sc_cross_model",
                    "parentSessionId": "sess_parent",
                    "botId": "bot_dev",
                    "nodeId": "node_1",
                    "title": "Compare approach",
                    "provider": "codex",
                    "model": "gpt-5.4",
                    "effort": "high",
                    "canRun": true,
                    "closed": false,
                    "status": "idle",
                    "turnCount": 0,
                    "createdAt": 1770000000000,
                    "updatedAt": 1770000000000
                  }
                }
                """
                return HubHttpResponse(status: 201, headers: [:], body: Data(json.utf8))
            }
            if method == "POST" && path == "/api/v1/sessions/sc_cross_model/turns" {
                let json = """
                {
                  "deduplicated": false,
                  "sessionId": "sc_cross_model",
                  "runId": "run_sc_1",
                  "jobId": "job_sc_1",
                  "turnIndex": 1,
                  "generation": 1
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }
            if method == "PATCH" && path == "/api/v1/sessions/sc_cross_model/sidechat" {
                let json = """
                {
                  "sidechat": {
                    "id": "sc_cross_model",
                    "parentSessionId": "sess_parent",
                    "botId": "bot_dev",
                    "nodeId": "node_1",
                    "title": "Compare approach",
                    "provider": "codex",
                    "model": "gpt-5.4",
                    "effort": "high",
                    "canRun": true,
                    "closed": false,
                    "status": "idle",
                    "turnCount": 1,
                    "createdAt": 1770000000000,
                    "updatedAt": 1770000010000
                  }
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }
            return HubHttpResponse(status: 404, headers: [:], body: Data())
        }

        let engine = makeSyncEngine(transport: transport)

        // 1. Create cross-model sidechat with provider/model/effort overrides
        let created = try await engine.createSidechat(
            parentSessionId: "sess_parent",
            input: SidechatCreateInput(
                title: "Compare approach",
                firstQuestion: "Check this screenshot",
                provider: "codex",
                model: "gpt-5.4",
                effort: "high",
                canRun: true
            )
        )
        XCTAssertEqual(created.sidechat.provider, "codex")
        XCTAssertEqual(created.sidechat.model, "gpt-5.4")
        XCTAssertEqual(created.sidechat.effort, "high")

        // 2. Send sidechat turn with image + file artifacts
        let artifacts = [
            ArtifactRef(artifactId: "art_img_1", mime: "image/jpeg", byteSize: 42_000, sha256: "abc123", filename: "screen.jpg"),
            ArtifactRef(artifactId: "art_doc_1", mime: "text/plain", byteSize: 1_200, sha256: "def456", filename: "crash.log"),
        ]
        let turnRes = try await engine.sendSidechatTurn(
            sidechatId: "sc_cross_model",
            prompt: "Inspect these attachments",
            artifacts: artifacts
        )
        XCTAssertEqual(turnRes.sessionId, "sc_cross_model")

        // 3. Reopen closed sidechat via PATCH /api/v1/sessions/:id/sidechat { closed: false }
        let reopened = try await engine.updateSidechat(
            sidechatId: "sc_cross_model",
            input: SidechatUpdateInput(closed: false)
        )
        XCTAssertFalse(reopened.sidechat.closed)

        // Verify wire request bodies
        let recorded = transport.requests
        let createReq = try XCTUnwrap(recorded.first(where: { $0.path.hasSuffix("/sidechats") }))
        XCTAssertTrue(createReq.body?.contains("\"provider\":\"codex\"") == true)
        XCTAssertTrue(createReq.body?.contains("\"model\":\"gpt-5.4\"") == true)
        XCTAssertTrue(createReq.body?.contains("\"effort\":\"high\"") == true)

        let turnReq = try XCTUnwrap(recorded.first(where: { $0.path.hasSuffix("/turns") }))
        XCTAssertTrue(turnReq.body?.contains("\"artifactId\":\"art_img_1\"") == true)
        XCTAssertTrue(turnReq.body?.contains("\"artifactId\":\"art_doc_1\"") == true)

        let reopenReq = try XCTUnwrap(recorded.first(where: { $0.method == "PATCH" && $0.path.hasSuffix("/sidechat") }))
        XCTAssertTrue(reopenReq.body?.contains("\"closed\":false") == true)
    }

    // MARK: - 4. SideChat Turn-Aligned Pagination (`turnsLimit` / `beforeSeq`) & Non-Destructive Merge

    func testFetchSidechatEventsSendsTurnsLimitMaxEventsAndBeforeSeq() async throws {
        let transport = Wave3AMockTransport { method, path, _ in
            guard method == "GET", path.hasPrefix("/api/v1/sessions/sc_paginated/events") else {
                return HubHttpResponse(status: 404, headers: [:], body: Data())
            }
            if path.contains("beforeSeq=101") {
                let json = """
                {
                  "events": [
                    { "seq": 1, "eventId": "ev_1", "sessionId": "sc_paginated", "turnIndex": 1, "generation": 1, "kind": "user_msg", "payload": { "text": "Turn 1" }, "createdAt": 1770000000100 },
                    { "seq": 2, "eventId": "ev_2", "sessionId": "sc_paginated", "turnIndex": 1, "generation": 1, "kind": "assistant_final", "payload": { "finalText": "Reply 1" }, "createdAt": 1770000000200 }
                  ],
                  "hasMore": false
                }
                """
                return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
            }
            let json = """
            {
              "events": [
                { "seq": 101, "eventId": "ev_101", "sessionId": "sc_paginated", "turnIndex": 5, "generation": 1, "kind": "user_msg", "payload": { "text": "Turn 5" }, "createdAt": 1770000010100 },
                { "seq": 102, "eventId": "ev_102", "sessionId": "sc_paginated", "turnIndex": 5, "generation": 1, "kind": "assistant_final", "payload": { "finalText": "Reply 5" }, "createdAt": 1770000010200 }
              ],
              "hasMore": true
            }
            """
            return HubHttpResponse(status: 200, headers: [:], body: Data(json.utf8))
        }

        let engine = makeSyncEngine(transport: transport)

        // Initial load defaults to turn-aligned turnsLimit=10 & maxEvents=600 (never hardcoded tail=120)
        let initialRes = try await engine.fetchSidechatEvents(sidechatId: "sc_paginated")
        XCTAssertEqual(initialRes.events.map(\.seq), [101, 102])
        XCTAssertTrue(initialRes.hasMore)

        // Upward pagination sends beforeSeq + turnsLimit + maxEvents
        let olderRes = try await engine.fetchSidechatEvents(
            sidechatId: "sc_paginated",
            beforeSeq: 101,
            turnsLimit: 10,
            maxEvents: 600
        )
        XCTAssertEqual(olderRes.events.map(\.seq), [1, 2])
        XCTAssertFalse(olderRes.hasMore)

        let paths = transport.requests.map(\.path)
        XCTAssertTrue(paths.contains(where: {
            $0.contains("/api/v1/sessions/sc_paginated/events?")
                && $0.contains("turnsLimit=10")
                && $0.contains("maxEvents=600")
                && !$0.contains("tail=120")
        }))
        XCTAssertTrue(paths.contains(where: {
            $0.contains("/api/v1/sessions/sc_paginated/events?")
                && $0.contains("beforeSeq=101")
                && $0.contains("turnsLimit=10")
                && $0.contains("maxEvents=600")
        }))
    }

    func testSessionEventPaginationStatePreservesOlderPagesAcrossRefreshesAndHandlesRollback() {
        func ev(_ seq: Int, turn: Int, kind: String, text: String) -> SessionEvent {
            SessionEvent(
                seq: seq,
                eventId: "ev_\(seq)",
                sessionId: "sc_state",
                turnIndex: turn,
                generation: 1,
                kind: kind,
                payload: .object(["text": .string(text)]),
                createdAt: Int64(1_770_000_000_000 + seq * 100)
            )
        }

        var state = SessionEventPaginationState()

        // 1. Initial load: turns 4..5, hasMore=true
        let initResult = state.applyInitialOrRefresh(
            incoming: [ev(101, turn: 4, kind: "user_msg", text: "Q4"), ev(102, turn: 4, kind: "assistant_final", text: "A4")],
            hasMore: true
        )
        XCTAssertTrue(initResult.didAppendNewerTail)
        XCTAssertTrue(state.hasMoreEarlier)
        XCTAssertFalse(state.hasLoadedEarlier)
        XCTAssertEqual(state.earliestLoadedSeq, 101)

        // 2. Paginate upward to Turn 1 -> reaches start of history (`hasMoreEarlier == false`)
        let prependResult = state.applyOlderPage(
            older: [ev(1, turn: 1, kind: "user_msg", text: "Q1"), ev(2, turn: 1, kind: "assistant_final", text: "A1")],
            hasMore: false
        )
        XCTAssertTrue(prependResult.didPrepend)
        XCTAssertEqual(prependResult.addedCount, 2)
        XCTAssertTrue(prependResult.earliestSeqChanged)
        XCTAssertEqual(state.events.map(\.seq), [1, 2, 101, 102])
        XCTAssertFalse(state.hasMoreEarlier)
        XCTAssertTrue(state.hasLoadedEarlier)
        XCTAssertEqual(state.earliestLoadedSeq, 1)

        // 3. Live polling / WS refresh returns recent tail only [101..104] with server hasMore=true
        let refreshResult = state.applyInitialOrRefresh(
            incoming: [
                ev(101, turn: 4, kind: "user_msg", text: "Q4"),
                ev(102, turn: 4, kind: "assistant_final", text: "A4"),
                ev(103, turn: 5, kind: "user_msg", text: "Q5"),
                ev(104, turn: 5, kind: "tool_call", text: "read_file"),
            ],
            hasMore: true
        )
        XCTAssertTrue(refreshResult.didAppendNewerTail)
        XCTAssertFalse(refreshResult.resetLoadedEarlier)
        // Must NOT wipe Turn 1 and must NOT clobber hasMoreEarlier back to true!
        XCTAssertEqual(state.events.map(\.seq), [1, 2, 101, 102, 103, 104])
        XCTAssertFalse(state.hasMoreEarlier)
        XCTAssertEqual(state.earliestLoadedSeq, 1)

        // 4. Subsequent rollback event resets loadedEarlier cleanly
        let rollbackResult = state.applyInitialOrRefresh(
            incoming: [ev(105, turn: 4, kind: "rollback", text: "rb"), ev(106, turn: 4, kind: "user_msg", text: "Q4-v2")],
            hasMore: true
        )
        XCTAssertTrue(rollbackResult.resetLoadedEarlier)
        XCTAssertEqual(state.events.map(\.seq), [105, 106])
        XCTAssertTrue(state.hasMoreEarlier)
        XCTAssertFalse(state.hasLoadedEarlier)
    }
}
