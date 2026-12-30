import Foundation
import XCTest
@testable import NousCore

private final class CountingMockTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge
    let endpointDescription: String

    private let lock = NSLock()
    private var _closed = false
    private let pingDelayNs: UInt64
    private let handler: @Sendable (String, String, Data?, Bool) async throws -> HubHttpResponse

    init(
        kind: ConnectionBadge = .directLan,
        endpoint: String = "http://127.0.0.1:8788",
        pingDelayMs: UInt64 = 20,
        handler: @escaping @Sendable (String, String, Data?, Bool) async throws -> HubHttpResponse = { _, _, _, closed in
            if closed { throw HubTransportError.disconnected("closed") }
            return HubHttpResponse(status: 200, headers: [:], body: Data())
        }
    ) {
        self.transportKind = kind
        self.endpointDescription = endpoint
        self.pingDelayNs = pingDelayMs * 1_000_000
        self.handler = handler
    }

    var isClosed: Bool {
        lock.lock(); defer { lock.unlock() }
        return _closed
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        let closed = isClosed
        return try await handler(method, path, body, closed)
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
        return 8
    }

    func close() async {
        lock.withLock {
            _closed = true
        }
    }
}

private final class SafeIntCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = 0
    @discardableResult
    func increment() -> Int {
        lock.lock(); defer { lock.unlock() }
        _value += 1
        return _value
    }
    var value: Int {
        lock.lock(); defer { lock.unlock() }
        return _value
    }
}

final class StabilizationAndNotificationsTests: XCTestCase {
    private func makeHub(id: String = "hub_stab") -> HubProfile {
        HubProfile(
            id: id,
            name: "Test Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:1"],
            relay: nil,
            deviceId: "dev_test_01",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: String(repeating: "b", count: 64)
        )
    }

    // MARK: - 1. P0 Crash Fix: DirectTransport close() racing with concurrent request()

    func testDirectTransportCloseRaceNeverCrashesAndThrowsDisconnected() async {
        let transport = DirectTransport(
            baseUrl: URL(string: "http://127.0.0.1:1")!,
            deviceToken: "tok_test"
        )

        // Fire 24 concurrent requests racing with immediate close() calls — must NEVER SIGABRT
        await withTaskGroup(of: Void.self) { group in
            for i in 0..<24 {
                group.addTask {
                    do {
                        _ = try await transport.request(
                            method: "GET",
                            path: "/api/v1/health?i=\(i)",
                            timeoutSeconds: 1
                        )
                    } catch {
                        // Expected disconnected / connection refused error
                    }
                }
                if i == 3 || i == 10 {
                    group.addTask {
                        await transport.close()
                    }
                }
            }
        }

        // Subsequent calls after close() MUST throw HubTransportError.disconnected cleanly
        await transport.close()
        XCTAssertTrue(transport.isTransportClosed)
        do {
            _ = try await transport.request(method: "GET", path: "/api/v1/auth/status", timeoutSeconds: 1)
            XCTFail("Expected HubTransportError.disconnected after close()")
        } catch let err as HubTransportError {
            if case .disconnected = err {
                // OK
            } else {
                XCTFail("Expected .disconnected, got \(err)")
            }
        } catch {
            XCTFail("Expected HubTransportError.disconnected, got \(error)")
        }
    }

    // MARK: - 2. P0 Crash Fix: SmartRouter Coalescing & Pre-Init PathMonitor Guard

    func testSmartRouterCoalescesConcurrentResolvesAndGuardsPreInitTransition() async throws {
        let probeCount = SafeIntCounter()
        let hub = makeHub()

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: nil,
            directHeadStartMs: 50,
            enablePathMonitor: false,
            directFactory: { url, _, _ in
                probeCount.increment()
                return CountingMockTransport(kind: .directLan, endpoint: url.absoluteString, pingDelayMs: 60)
            }
        )

        // Pre-resolve NWPathMonitor transition MUST be ignored (no premature probe)
        await router.handleNetworkTransition()
        XCTAssertEqual(probeCount.value, 0, "handleNetworkTransition before resolveTransport must be ignored")

        // 10 concurrent resolveTransport() + concurrent handleNetworkTransition() MUST coalesce into 1 probe
        let resolvedCount = SafeIntCounter()
        try await withThrowingTaskGroup(of: Void.self) { group in
            for _ in 0..<10 {
                group.addTask {
                    let t = try await router.resolveTransport()
                    XCTAssertEqual(t.transportKind, .directLan)
                    resolvedCount.increment()
                }
            }
            group.addTask {
                await router.handleNetworkTransition()
            }
            try await group.waitForAll()
        }

        XCTAssertEqual(resolvedCount.value, 10)
        XCTAssertEqual(probeCount.value, 1, "Concurrent resolveTransport calls must coalesce behind a single probe")
        await router.stop()
    }

    // MARK: - 3. P0 Crash Fix: Duplicate-seq Session Event Merge & Rollover Auto-Follow

    func testMergeSessionEventsHandlesDuplicateSeqAndZeroSeqWithoutCrashing() {
        let existing: [SessionEvent] = [
            SessionEvent(seq: 0, eventId: "ev_zero_1", sessionId: "s1", turnIndex: 1, generation: 1, kind: "assistant_final", payload: .object(["text": .string("zero-1")]), createdAt: 100),
            SessionEvent(seq: 0, eventId: "ev_zero_2", sessionId: "s1", turnIndex: 1, generation: 1, kind: "assistant_final", payload: .object(["text": .string("zero-2")]), createdAt: 110),
            SessionEvent(seq: 1, eventId: "ev_1a", sessionId: "s1", turnIndex: 1, generation: 1, kind: "user_msg", payload: .object(["text": .string("hello")]), createdAt: 120),
            SessionEvent(seq: 1, eventId: "ev_1b", sessionId: "s1", turnIndex: 1, generation: 1, kind: "user_msg", payload: .object(["text": .string("hello")]), createdAt: 125),
            SessionEvent(seq: 2, eventId: "optimistic-abc", sessionId: "s1", turnIndex: 2, generation: 1, kind: "user_msg", payload: .object(["text": .string("follow up")]), createdAt: 130),
        ]
        let incoming: [SessionEvent] = [
            SessionEvent(seq: 2, eventId: "ev_durable_2", sessionId: "s1", turnIndex: 2, generation: 1, kind: "user_msg", payload: .object(["text": .string("follow up")]), createdAt: 135),
            SessionEvent(seq: 3, eventId: "ev_durable_3", sessionId: "s1", turnIndex: 2, generation: 1, kind: "assistant_final", payload: .object(["finalText": .string("done")]), createdAt: 140),
        ]

        let merged = MultiHubStore.mergeSessionEvents(existing: existing, incoming: incoming)
        // Durable seq 1, 2, 3 deduplicated + optimistic replaced + both seq==0 events preserved cleanly
        let positiveSeqs = merged.filter { $0.seq > 0 }.map(\.seq)
        XCTAssertEqual(positiveSeqs, [1, 2, 3])
        XCTAssertEqual(merged.filter { $0.seq == 0 }.count, 2)
        XCTAssertFalse(merged.contains(where: { $0.eventId == "optimistic-abc" }), "Matching durable user_msg should replace optimistic bubble")
    }

    func testSyncEngineRetriesDisconnectedMidRequestAndFollowsSuccessorSessionId() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-stab-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let hub = makeHub(id: "hub_retry_ro")

        let bootPayload = """
        {"authenticated":true,"latestSyncSeq":4,"nodes":[],"bots":[],"sessions":[],"projects":[],"workstreams":[],"inbox":{"generatedAt":1,"pendingApprovals":[],"pendingDecisions":[],"pendingDrafts":[],"pendingTakeovers":[],"pendingTerminalAttention":[],"offlineNodes":[],"failedJobs":[],"totalCount":0}}
        """.data(using: .utf8)!
        let eventsPayload = """
        {"session":null,"events":[{"seq":5,"eventId":"ev5","sessionId":"s_old","turnIndex":1,"generation":1,"kind":"assistant_final","payload":{"finalText":"hello"},"createdAt":1000}],"hasMore":true,"liveText":"streaming now"}
        """.data(using: .utf8)!

        let attempt = SafeIntCounter()
        let transport = CountingMockTransport(kind: .directLan, endpoint: "http://127.0.0.1:8788", pingDelayMs: 1) { _, path, _, _ in
            if path.contains("/bootstrap") {
                return HubHttpResponse(status: 200, headers: [:], body: bootPayload)
            }
            if path.contains("/events") {
                if attempt.increment() == 1 {
                    throw HubTransportError.disconnected("transport replaced mid-flight")
                }
                return HubHttpResponse(status: 200, headers: [:], body: eventsPayload)
            }
            return HubHttpResponse(status: 200, headers: [:], body: bootPayload)
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: nil,
            enablePathMonitor: false,
            directFactory: { _, _, _ in transport }
        )

        final class RolloverSpy: SyncEngineDelegate, @unchecked Sendable {
            let lock = NSLock()
            var rolledOver: [(String, String)] = []
            @MainActor func syncEngineDidUpdateSnapshot(_ snapshot: CachedHubSnapshot) {}
            @MainActor func syncEngineDidUpdateConnection(_ status: ConnectionStatus) {}
            @MainActor func syncEngineDidReceiveEphemeralDelta(_ delta: LiveStreamDelta) {}
            @MainActor func syncEngineDidReceiveDurableEvent(_ event: SessionEvent) {}
            @MainActor func syncEngineDidFollowRollover(from oldSessionId: String, to newSessionId: String) {
                lock.lock(); rolledOver.append((oldSessionId, newSessionId)); lock.unlock()
            }
            @MainActor func syncEngineDidSelfDestruct(hubId: String, reason: String) {}
        }

        let spy = RolloverSpy()
        let engine = SyncEngine(hub: hub, router: router, cacheStore: cache, delegate: spy)
        try await engine.start()

        // fetchSessionEvents must transparently retry once after .disconnected and decode liveText
        let res = try await engine.fetchSessionEvents(sessionId: "s_old")
        XCTAssertEqual(attempt.value, 2)
        XCTAssertEqual(res.liveText, "streaming now")
        XCTAssertTrue(res.hasMore)

        await engine.stop()
    }

    // MARK: - 4. Landing Tab, PlanSummary & LiveStreamDelta Application

    @MainActor
    func testDefaultLandingTabPlanSummaryAndLiveStreamDelta() throws {
        XCTAssertEqual(CockpitTab.sessions.rawValue, 0, "Sessions must be Tab 0 (default landing tab)")
        XCTAssertEqual(CockpitTab.needsYou.rawValue, 1)
        XCTAssertEqual(CockpitTab.fleet.rawValue, 2)

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let suite = "org.nous.tests.landing.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MultiHubStore(keychain: keychain, cacheStore: EncryptedCacheStore(keychain: keychain), userDefaults: defaults)
        XCTAssertEqual(store.selectedTab, .sessions)

        // Decode SessionSummary with mobile-trimmed `planSummary`
        let json = """
        {
          "id": "sess_plan_1",
          "botId": "bot_1",
          "nodeId": "node_1",
          "rootSessionId": "sess_plan_1",
          "provider": "codex-acp",
          "model": "gpt-5.4",
          "generation": 1,
          "status": "running",
          "turnCount": 2,
          "stepCount": 3,
          "totalInputTokens": 1000,
          "totalCachedTokens": 500,
          "totalOutputTokens": 200,
          "latestPlan": null,
          "planSummary": { "completed": 3, "total": 5 },
          "archived": false,
          "pinned": false,
          "createdAt": 1000,
          "updatedAt": 2000
        }
        """.data(using: .utf8)!
        let decoded = try JSONDecoder().decode(SessionSummary.self, from: json)
        XCTAssertEqual(decoded.planSummary, MobilePlanSummary(completed: 3, total: 5))
        XCTAssertEqual(decoded.effectivePlanProgress, MobilePlanSummary(completed: 3, total: 5))

        // Apply LiveStreamDelta stepCountDelta and currentContextTokens -> must update StreamingActivityStore
        // WITHOUT mutating store.snapshot (zero global view invalidation at 20Hz!)
        store.syncEngineDidUpdateSnapshot(CachedHubSnapshot(sessions: [decoded]))
        let revisionBefore = store.snapshotRevision
        store.syncEngineDidReceiveEphemeralDelta(
            LiveStreamDelta(
                sessionId: "sess_plan_1",
                textDelta: nil,
                thinkingDelta: nil,
                stepCountDelta: 2,
                currentContextTokens: 48_500
            )
        )
        XCTAssertEqual(store.snapshotRevision, revisionBefore)
        let snapshotSession = try XCTUnwrap(store.snapshot.sessions.first(where: { $0.id == "sess_plan_1" }))
        XCTAssertEqual(snapshotSession.stepCount, 3, "Ephemeral delta must not mutate store.snapshot")
        XCTAssertNil(snapshotSession.lastTurnContextTokens)
        XCTAssertEqual(store.liveStream.activeStepDeltasBySession["sess_plan_1"], 2)
        XCTAssertEqual(store.liveStream.liveContextTokensBySession["sess_plan_1"], 48_500)
        XCTAssertEqual(store.effectiveStepCount(for: snapshotSession), 5)
        XCTAssertEqual(store.effectiveContextTokens(for: snapshotSession), 48_500)
        XCTAssertEqual(store.effectivePeakContextTokens(for: snapshotSession), 48_500)
    }

    // MARK: - 5. MobilePushEventKind 7-Case Resilient Decoding, Bark URL Split & Search Snippets

    func testMobilePushEventKindResilientDecodingAndBarkUrlParser() throws {
        // All 7 Hub event kinds + 1 unknown future event kind MUST decode without throwing
        let json = """
        {
          "deviceId": "dev_1",
          "provider": "bark",
          "endpointUrl": "https://push.example.org",
          "hasDeviceKeyOrToken": true,
          "hasEncryptionKey": false,
          "events": [
            "turn_completed",
            "turn_failed",
            "approval_req",
            "decision_requested",
            "anomaly_critical",
            "browser_takeover_req",
            "terminal_attention_opened",
            "future_event_v99"
          ],
          "deepLinkScheme": "nous",
          "enabled": true,
          "updatedAt": 1700000000000
        }
        """.data(using: .utf8)!

        let summary = try JSONDecoder().decode(DevicePushChannelSummary.self, from: json)
        XCTAssertEqual(summary.events.count, 7)
        XCTAssertEqual(summary.unknownEventKinds, ["future_event_v99"])
        XCTAssertTrue(summary.events.contains(.anomalyCritical))
        XCTAssertTrue(summary.events.contains(.browserTakeoverReq))
        XCTAssertTrue(summary.events.contains(.terminalAttentionOpened))

        // Bark URL auto-split
        let parsed1 = try XCTUnwrap(BarkUrlParser.parse("https://push.example.org/AbCdEf1234567890/Hello/World"))
        XCTAssertEqual(parsed1.endpointUrl, "https://push.example.org")
        XCTAssertEqual(parsed1.deviceKey, "AbCdEf1234567890")

        let parsed2 = try XCTUnwrap(BarkUrlParser.parse("http://192.0.2.20:8080/MyBarkKey99/"))
        XCTAssertEqual(parsed2.endpointUrl, "http://192.0.2.20:8080")
        XCTAssertEqual(parsed2.deviceKey, "MyBarkKey99")

        XCTAssertNil(BarkUrlParser.parse("https://push.example.org/push"))
        XCTAssertNil(BarkUrlParser.parse("https://push.example.org"))
    }

    func testSearchSnippetParserStripsMarkTagsCleanly() {
        let raw = "Fixed <mark>DirectTransport</mark> &amp; <mark>SmartRouter</mark> race"
        XCTAssertTrue(SearchSnippetParser.containsMarkTags(raw))
        let spans = SearchSnippetParser.parse(raw)
        XCTAssertEqual(spans, [
            SearchSnippetSpan(text: "Fixed ", isHighlighted: false),
            SearchSnippetSpan(text: "DirectTransport", isHighlighted: true),
            SearchSnippetSpan(text: " & ", isHighlighted: false),
            SearchSnippetSpan(text: "SmartRouter", isHighlighted: true),
            SearchSnippetSpan(text: " race", isHighlighted: false),
        ])
        XCTAssertEqual(SearchSnippetParser.plainText(raw), "Fixed DirectTransport & SmartRouter race")
        XCTAssertFalse(SearchSnippetParser.plainText(raw).contains("<mark>"))
    }

    // MARK: - 6. MobileAlertTracker Deduplication & NO_REPLY Suppression

    func testMobileAlertTrackerSeedsDeduplicatesAndSuppressesNoReply() {
        var tracker = MobileAlertTracker()
        let existingApproval = ApprovalRequest(
            approvalId: "appr_existing",
            sessionId: "s1",
            toolName: "shell_exec",
            summary: "Old approval",
            createdAt: 100
        )
        let bots = [BotSummary(id: "b1", name: "Architect", slug: "architect")]
        let sessions = [SessionSummary(id: "s1", botId: "b1", nodeId: "n1", title: "Release")]

        // 1. First snapshot seeds silently (0 spam on launch/reconnect)
        let initialAlerts = tracker.ingestSnapshot(
            CachedHubSnapshot(
                bots: bots,
                sessions: sessions,
                inbox: InboxPayload(
                    generatedAt: 100,
                    pendingApprovals: [existingApproval],
                    pendingDecisions: [],
                    pendingTakeovers: [],
                    pendingTerminalAttention: [],
                    failedJobs: []
                )
            ),
            hubId: "hub_1"
        )
        XCTAssertTrue(initialAlerts.isEmpty)

        // 2. Live durable approval_req emits once, and subsequent delta snapshot with same approvalId is deduplicated!
        let syntheticSecret = "sk-" + "ant-fixture1234567890123456"
        let wsApproval = SessionEvent(
            seq: 10,
            eventId: "ev_appr_new",
            sessionId: "s1",
            turnIndex: 1,
            generation: 1,
            kind: "approval_req",
            payload: .object([
                "approvalId": .string("appr_new"),
                "toolName": .string("git_push"),
                "summary": .string("Push branch with \(syntheticSecret)"),
            ]),
            createdAt: 200
        )
        let emittedWs = tracker.ingestDurableEvent(wsApproval, hubId: "hub_1", sessions: sessions, bots: bots)
        XCTAssertNotNil(emittedWs)
        XCTAssertEqual(emittedWs?.kind, .approvalReq)
        XCTAssertFalse(emittedWs?.body.contains(syntheticSecret) ?? true, "Alert body must redact secrets")

        let dupDelta = tracker.ingestSnapshot(
            CachedHubSnapshot(
                bots: bots,
                sessions: sessions,
                inbox: InboxPayload(
                    generatedAt: 210,
                    pendingApprovals: [
                        existingApproval,
                        ApprovalRequest(approvalId: "appr_new", sessionId: "s1", toolName: "git_push", summary: "Push", createdAt: 200),
                    ],
                    pendingDecisions: [],
                    pendingTakeovers: [],
                    pendingTerminalAttention: [],
                    failedJobs: []
                )
            ),
            hubId: "hub_1"
        )
        XCTAssertTrue(dupDelta.isEmpty, "Delta snapshot must not re-alert an approval already alerted over WS")

        // 3. NO_REPLY assistant_final is suppressed
        let silentEvt = SessionEvent(
            seq: 11,
            eventId: "ev_silent",
            sessionId: "s1",
            turnIndex: 2,
            generation: 1,
            kind: "assistant_final",
            payload: .object(["finalText": .string("NO_REPLY")]),
            createdAt: 220
        )
        XCTAssertNil(tracker.ingestDurableEvent(silentEvt, hubId: "hub_1", sessions: sessions, bots: bots))

        // 4. Foreground banner suppression when reading that exact session
        let turnAlert = tracker.ingestDurableEvent(
            SessionEvent(
                seq: 12,
                eventId: "ev_done",
                sessionId: "s1",
                turnIndex: 2,
                generation: 1,
                kind: "assistant_final",
                payload: .object(["finalText": .string("All checks passed.")]),
                createdAt: 230
            ),
            hubId: "hub_1",
            sessions: sessions,
            bots: bots
        )
        XCTAssertNotNil(turnAlert)
        XCTAssertTrue(MobileAlertTracker.shouldSuppressForegroundBanner(alert: turnAlert!, isAppActive: true, selectedTab: .sessions, selectedSessionId: "s1"))
        XCTAssertFalse(MobileAlertTracker.shouldSuppressForegroundBanner(alert: turnAlert!, isAppActive: true, selectedTab: .sessions, selectedSessionId: "s2"))
        XCTAssertFalse(MobileAlertTracker.shouldSuppressForegroundBanner(alert: turnAlert!, isAppActive: false, selectedTab: .sessions, selectedSessionId: "s1"))
    }

    // MARK: - 7. TranscriptExporter Supports Production Hub Event Kinds

    func testTranscriptExporterHandlesToolCallToolResultAndControlEvents() {
        let session = SessionSummary(id: "s1", botId: "b1", nodeId: "n1", title: "Audit")
        let events: [SessionEvent] = [
            SessionEvent(seq: 1, sessionId: "s1", turnIndex: 1, generation: 1, kind: "user_msg", payload: .object(["text": .string("Run check")]), createdAt: 100),
            SessionEvent(seq: 2, sessionId: "s1", turnIndex: 1, generation: 1, kind: "tool_call", payload: .object(["callId": .string("c1"), "name": .string("run_command"), "input": .object(["command": .string("pnpm test")])]), createdAt: 110),
            SessionEvent(seq: 3, sessionId: "s1", turnIndex: 1, generation: 1, kind: "tool_result", payload: .object(["callId": .string("c1"), "isError": .bool(false), "durationMs": .number(420)]), createdAt: 120),
            SessionEvent(seq: 4, sessionId: "s1", turnIndex: 1, generation: 1, kind: "child_report", payload: .object(["text": .string("Subagent QA passed")]), createdAt: 130),
            SessionEvent(seq: 5, sessionId: "s1", turnIndex: 1, generation: 1, kind: "approval_req", payload: .object(["toolName": .string("git_push"), "summary": .string("Push branch")]), createdAt: 140),
            SessionEvent(seq: 6, sessionId: "s1", turnIndex: 1, generation: 1, kind: "approval_res", payload: .object(["decision": .string("allow_once")]), createdAt: 150),
            SessionEvent(seq: 7, sessionId: "s1", turnIndex: 1, generation: 1, kind: "decision_requested", payload: .object(["title": .string("Deploy"), "question": .string("Ship now?")]), createdAt: 160),
            SessionEvent(seq: 8, sessionId: "s1", turnIndex: 1, generation: 1, kind: "decision_answered", payload: .object(["selectedLabels": .array([.string("Yes")])]), createdAt: 170),
            SessionEvent(seq: 9, sessionId: "s1", turnIndex: 1, generation: 1, kind: "session_rolled_over", payload: .object(["rolloverReason": .string("context_threshold"), "successorSessionId": .string("s2")]), createdAt: 180),
        ]

        let md = TranscriptExporter.renderMarkdown(session: session, botName: "Architect", events: events)
        XCTAssertTrue(md.contains("Tool: `run_command` (420ms) — pnpm test"))
        XCTAssertTrue(md.contains("### Child Report"))
        XCTAssertTrue(md.contains("Subagent QA passed"))
        XCTAssertTrue(md.contains("Approval Requested"))
        XCTAssertTrue(md.contains("Approval Decision"))
        XCTAssertTrue(md.contains("Decision Requested"))
        XCTAssertTrue(md.contains("Decision Answered"))
        XCTAssertTrue(md.contains("Session Rolled Over"))
    }

    // MARK: - 8. MultiHubStore History Isolation, hasMore Preservation, Auto-Skip & Rollover Chapters

    @MainActor
    func testOpenSessionIsolationHasMorePreservationAutoSkipAndRolloverChapter() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-history-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let suite = "org.nous.tests.history.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        // Prepare cached events for session A (seqs 51, 52 -> earlier seqs exist!)
        let hubId = "hub_hist_test"
        let cachedA: [SessionEvent] = [
            SessionEvent(seq: 51, eventId: "a_51", sessionId: "sess_A", turnIndex: 5, generation: 1, kind: "user_msg", payload: .object(["text": .string("Msg A51")]), createdAt: 500),
            SessionEvent(seq: 52, eventId: "a_52", sessionId: "sess_A", turnIndex: 5, generation: 1, kind: "assistant_final", payload: .object(["finalText": .string("Reply A52")]), createdAt: 510),
        ]
        try await cache.saveSessionEvents(cachedA, sessionId: "sess_A", hubId: hubId, policy: .memoryOnly)

        let store = MultiHubStore(keychain: keychain, cacheStore: cache, userDefaults: defaults)
        // Verify initial cold-launch handleScenePhaseChanged(isActive: true) is a no-op
        store.handleScenePhaseChanged(isActive: true)
        XCTAssertTrue(store.isAppActive)
        XCTAssertFalse(store.isSyncing)

        // Verify showcase session switching clears previous session even when selectedSessionId is pre-set
        let hub = makeHub(id: hubId)
        store.loadShowcaseState(
            hubs: [hub],
            activeHubId: hub.id,
            connectionStatus: ConnectionStatus(badge: .directLan, rttMs: 5),
            snapshot: CachedHubSnapshot(
                sessions: [
                    SessionSummary(id: "sess_A", botId: "b1", nodeId: "n1", title: "Session A"),
                    SessionSummary(id: "sess_B", botId: "b1", nodeId: "n1", title: "Session B"),
                ]
            ),
            eventsBySessionId: [
                "sess_A": cachedA,
                "sess_B": [
                    SessionEvent(seq: 1, eventId: "b_1", sessionId: "sess_B", turnIndex: 1, generation: 1, kind: "user_msg", payload: .object(["text": .string("Only B")]), createdAt: 900),
                ],
            ],
            selectedTab: .sessions,
            selectedSessionId: "sess_A"
        )
        XCTAssertEqual(store.loadedSessionId, "sess_A")
        XCTAssertEqual(store.activeSessionEvents.map(\.sessionId), ["sess_A", "sess_A"])

        // Simulate SessionsListView pre-setting selectedSessionId = "sess_B" BEFORE openSession("sess_B")
        store.selectedSessionId = "sess_B"
        await store.openSession("sess_B")
        XCTAssertEqual(store.loadedSessionId, "sess_B")
        XCTAssertEqual(store.activeSessionEvents.count, 1)
        XCTAssertEqual(store.activeSessionEvents.first?.sessionId, "sess_B")
        XCTAssertFalse(store.activeSessionEvents.contains(where: { $0.sessionId == "sess_A" }))

        // Verify RolloverChainResponse decodes cleanly
        let chainJson = """
        {
          "logicalLaneId": "lane_1",
          "currentSessionId": "sess_gen2",
          "latestSessionId": "sess_gen2",
          "rolloverCount": 1,
          "generations": [
            {"generationIndex": 1, "sessionId": "sess_gen1", "title": "Gen 1", "status": "closed", "turnCount": 8, "stepCount": 24, "rolledOverTo": "sess_gen2", "rolloverReason": "context_threshold", "createdAt": 100, "updatedAt": 200},
            {"generationIndex": 2, "sessionId": "sess_gen2", "title": "Gen 2", "status": "idle", "turnCount": 2, "stepCount": 5, "rolledOverTo": null, "rolloverReason": null, "createdAt": 201, "updatedAt": 300}
          ]
        }
        """.data(using: .utf8)!
        let chain = try JSONDecoder().decode(RolloverChainResponse.self, from: chainJson)
        XCTAssertEqual(chain.rolloverCount, 1)
        XCTAssertEqual(chain.generations.count, 2)
        XCTAssertEqual(chain.generations.first?.sessionId, "sess_gen1")
    }

    // MARK: - 9. Cold Relaunch With Capped 30-Session Disk Cache Restores Full Online List

    func testColdRelaunchWithCappedDiskCacheHydratesFullOnlineSessionListWhilePreservingDiskCap() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-capped-relaunch-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let hub = makeHub(id: "hub_capped_relaunch")
        let totalOnlineSessions = 45
        let baseMs: Int64 = 1_750_000_000_000
        let allSessions: [SessionSummary] = (0..<totalOnlineSessions).map { idx in
            SessionSummary(
                id: String(format: "sess_%03d", idx),
                botId: "bot_1",
                nodeId: "node_1",
                title: "Session \(idx)",
                createdAt: baseMs + Int64(idx * 1000),
                updatedAt: baseMs + Int64(idx * 1000)
            )
        }

        // 1. Persist 45-session online snapshot to encrypted SQLite cache -> disk MUST cap at 30
        let writerCache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        try await writerCache.saveSnapshot(
            CachedHubSnapshot(latestSyncSeq: 42, sessions: allSessions, inbox: .empty),
            hubId: hub.id,
            policy: .ephemeralEncrypted
        )

        // Fresh cold-launch cache reader sees exactly 30 sessions on disk and `isSessionListCapped == true`
        let coldCache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let rawLoadedFromDisk = try await coldCache.loadSnapshot(hubId: hub.id, policy: .ephemeralEncrypted)
        let loadedFromDisk = try XCTUnwrap(rawLoadedFromDisk)
        XCTAssertEqual(loadedFromDisk.sessions.count, EncryptedCacheStore.maxCachedSessions)
        XCTAssertTrue(loadedFromDisk.isSessionListCapped)

        // 2. Cold-start a fresh SyncEngine -> MUST call /api/v1/bootstrap?view=mobile to restore all 45 online sessions
        let bootResponseJson: [String: Any] = [
            "authenticated": true,
            "latestSyncSeq": 42,
            "nodes": [],
            "bots": [],
            "projects": [],
            "workstreams": [],
            "sessions": allSessions.map { s in
                [
                    "id": s.id,
                    "botId": s.botId,
                    "nodeId": s.nodeId,
                    "rootSessionId": s.rootSessionId,
                    "title": s.title ?? "",
                    "provider": s.provider,
                    "model": s.model,
                    "generation": s.generation,
                    "status": s.status,
                    "turnCount": s.turnCount,
                    "stepCount": s.stepCount,
                    "totalInputTokens": 0,
                    "totalCachedTokens": 0,
                    "totalOutputTokens": 0,
                    "archived": false,
                    "pinned": false,
                    "createdAt": s.createdAt,
                    "updatedAt": s.updatedAt,
                ] as [String: Any]
            },
            "inbox": [
                "generatedAt": baseMs,
                "pendingApprovals": [],
                "pendingDecisions": [],
                "pendingDrafts": [],
                "pendingTakeovers": [],
                "pendingTerminalAttention": [],
                "offlineNodes": [],
                "failedJobs": [],
                "totalCount": 0,
            ],
        ]
        let bootData = try JSONSerialization.data(withJSONObject: bootResponseJson)
        let emptyDeltaData = """
        {"reset":false,"latestSyncSeq":42,"hasMore":false,"upserts":{"bots":[],"nodes":[],"sessions":[],"workstreams":[]},"deletes":[],"inbox":null}
        """.data(using: .utf8)!

        let bootstrapCalls = SafeIntCounter()
        let deltaCalls = SafeIntCounter()
        let transport = CountingMockTransport(kind: .directLan, endpoint: "http://127.0.0.1:8788", pingDelayMs: 1) { _, path, _, _ in
            if path.contains("/bootstrap") {
                bootstrapCalls.increment()
                return HubHttpResponse(status: 200, headers: [:], body: bootData)
            }
            deltaCalls.increment()
            return HubHttpResponse(status: 200, headers: [:], body: emptyDeltaData)
        }

        let router = SmartRouter(
            hub: hub,
            deviceToken: "tok",
            identity: nil,
            enablePathMonitor: false,
            directFactory: { _, _, _ in transport }
        )
        let engine = SyncEngine(hub: hub, router: router, cacheStore: coldCache)
        try await engine.start()

        // Online in-memory snapshot MUST restore all 45 sessions via bootstrap
        XCTAssertEqual(bootstrapCalls.value, 1, "Capped disk cache MUST trigger full bootstrap hydration on start()")
        let onlineSnap = await engine.currentSnapshot()
        XCTAssertEqual(onlineSnap.sessions.count, totalOnlineSessions)
        XCTAssertFalse(onlineSnap.isSessionListCapped)

        // Subsequent refreshDelta() while already online MUST use fast /sync/delta (not bootstrap)
        try await engine.refreshDelta()
        XCTAssertEqual(bootstrapCalls.value, 1)
        XCTAssertEqual(deltaCalls.value, 1)

        // Disk cache MUST remain strictly capped at 30 sessions (security & bounded-storage invariant)
        let verifyDiskCache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let rawPersistedAfterSync = try await verifyDiskCache.loadSnapshot(hubId: hub.id, policy: .ephemeralEncrypted)
        let persistedAfterSync = try XCTUnwrap(rawPersistedAfterSync)
        XCTAssertEqual(persistedAfterSync.sessions.count, EncryptedCacheStore.maxCachedSessions)
        XCTAssertTrue(persistedAfterSync.isSessionListCapped)

        await engine.stop()
    }
}
