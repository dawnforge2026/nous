import Foundation
import XCTest
@testable import NousCore

private final class DelayedEventsMockTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String = "http://127.0.0.1:8788"

    private let delayMs: UInt64
    private let eventsJson: Data
    private let bootstrapJson: Data
    private let latestSyncSeq: Int
    private let lock = NSLock()
    private var _eventsRequestCount: Int = 0

    var eventsRequestCount: Int {
        lock.withLock { _eventsRequestCount }
    }

    private func recordEventsRequest() {
        lock.withLock { _eventsRequestCount += 1 }
    }

    init(
        delayMs: UInt64 = 120,
        eventsJson: Data,
        bootstrapJson: Data = #"{"sessions":[],"bots":[],"nodes":[],"projects":[],"workstreams":[],"inbox":{"pendingApprovals":[],"pendingDecisions":[],"failedJobs":[],"actionableCount":0},"latestSyncSeq":1}"#.data(using: .utf8)!,
        latestSyncSeq: Int = 1
    ) {
        self.delayMs = delayMs
        self.eventsJson = eventsJson
        self.bootstrapJson = bootstrapJson
        self.latestSyncSeq = latestSyncSeq
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        if path.contains("/events") {
            recordEventsRequest()
            if delayMs > 0 {
                try await Task.sleep(nanoseconds: delayMs * 1_000_000)
            }
            return HubHttpResponse(status: 200, headers: ["content-type": "application/json"], body: eventsJson)
        }
        if path.contains("/rollover-chain") {
            return HubHttpResponse(status: 404, headers: [:], body: Data())
        }
        if path.contains("/sync/delta") {
            let deltaJson = #"{"reset":false,"latestSyncSeq":\#(latestSyncSeq),"hasMore":false}"#.data(using: .utf8)!
            return HubHttpResponse(status: 200, headers: ["content-type": "application/json"], body: deltaJson)
        }
        return HubHttpResponse(status: 200, headers: ["content-type": "application/json"], body: bootstrapJson)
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

    func ping(timeoutSeconds: TimeInterval) async throws -> Int { 5 }
    func close() async {}
}

final class ConversationStabilityAndRenderingTests: XCTestCase {
    // MARK: - 1. Delegation Session Human Follow-Up Classification

    func testChannelMessageParserTreatsHumanFollowUpInDelegationSessionAsHuman() {
        // Explicit interactive UI source inside a delegated session stays `.human`
        let iosFollowUp = ChannelMessageParser.parse(
            "Please double check the error handling in this file.",
            sessionSource: "ios",
            isDelegationSession: true
        )
        XCTAssertEqual(iosFollowUp.source, .human)
        XCTAssertEqual(iosFollowUp.body, "Please double check the error handling in this file.")

        let webFollowUp = ChannelMessageParser.parse(
            "Run targeted tests too.",
            sessionSource: "web",
            isDelegationSession: true
        )
        XCTAssertEqual(webFollowUp.source, .human)

        // Subsequent user turn in a delegated session without delegation flag or prefix stays `.human`
        let laterTurnFollowUp = ChannelMessageParser.parse(
            "Looks great, let's ship it.",
            sessionSource: nil,
            isDelegationSession: false
        )
        XCTAssertEqual(laterTurnFollowUp.source, .human)

        // Initial delegation turn (turn 1) still renders as `.delegation`
        let initialDelegation = ChannelMessageParser.parse(
            "Audit scroll stability across iOS views.",
            sessionSource: nil,
            isDelegationSession: true
        )
        XCTAssertEqual(initialDelegation.source, .delegation(fromBot: "主控 Bot"))

        // Explicit `[DELEGATED from ...]` envelope always renders as `.delegation` regardless of turn
        let explicitDelegation = ChannelMessageParser.parse(
            "[DELEGATED from Coordinator] Verify simulator screenshot parity.",
            sessionSource: "ios",
            isDelegationSession: false
        )
        XCTAssertEqual(explicitDelegation.source, .delegation(fromBot: "Coordinator"))
        XCTAssertEqual(explicitDelegation.body, "Verify simulator screenshot parity.")
    }

    // MARK: - 2. Per-Session Composer Draft Isolation

    @MainActor
    func testMultiHubStoreIsolatesComposerDraftsPerSession() {
        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let suite = "org.nous.tests.drafts.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = MultiHubStore(keychain: keychain, userDefaults: defaults)
        XCTAssertEqual(store.composerDraft(for: "sess_1"), "")

        store.setComposerDraft("Draft for session one", for: "sess_1")
        store.setComposerDraft("Different draft for session two", for: "sess_2")

        XCTAssertEqual(store.composerDraft(for: "sess_1"), "Draft for session one")
        XCTAssertEqual(store.composerDraft(for: "sess_2"), "Different draft for session two")
        XCTAssertEqual(store.composerDraft(for: "sess_3"), "")

        // Clearing one session draft leaves other sessions untouched
        store.clearComposerDraft(for: "sess_1")
        XCTAssertEqual(store.composerDraft(for: "sess_1"), "")
        XCTAssertEqual(store.composerDraft(for: "sess_2"), "Different draft for session two")

        // Setting empty string removes the draft cleanly
        store.setComposerDraft("", for: "sess_2")
        XCTAssertEqual(store.composerDraft(for: "sess_2"), "")
    }

    // MARK: - 3. SyntaxCodeBlockCard Tab Normalization & Inline Code Pill Policy

    func testCodeBlockDisplayHelperNormalizesTabsWithoutMutatingRaw() {
        let rawGo = "func main() {\n\tif ok {\n\t\tfmt.Println(\"hi\")\n\t}\n}"
        let displayed = CodeBlockDisplayHelper.normalizeTabsForDisplay(rawGo)

        XCTAssertFalse(displayed.contains("\t"))
        XCTAssertEqual(
            displayed,
            "func main() {\n  if ok {\n    fmt.Println(\"hi\")\n  }\n}"
        )
        // Raw source stays untouched for copy
        XCTAssertTrue(rawGo.contains("\t"))
    }

    func testMarkdownInlineCodeStylePolicyPreventsCrossLineTrailingBars() {
        XCTAssertTrue(MarkdownInlineCodeStylePolicy.shouldUseBackgroundPill("isPinned"))
        XCTAssertTrue(MarkdownInlineCodeStylePolicy.shouldUseBackgroundPill("SQLite"))
        XCTAssertFalse(MarkdownInlineCodeStylePolicy.shouldUseBackgroundPill(""))
        // Multi-word inline code must omit background pill
        XCTAssertFalse(MarkdownInlineCodeStylePolicy.shouldUseBackgroundPill("pnpm --filter @nous/web test"))
        // Long file path > 22 chars must omit background pill
        XCTAssertFalse(
            MarkdownInlineCodeStylePolicy.shouldUseBackgroundPill(
                "apps/ios/NousApp/Views/ConversationScrollController.swift"
            )
        )
    }

    // MARK: - 4. Block-Level Search Matching Inside Markdown

    func testConversationSearchMatcherFindsFirstMatchingMarkdownBlockId() {
        let markdown = """
        # Architecture Overview

        Introductory paragraph without the needle.

        - First bullet
        - Second bullet mentioning ScrollViewProxy settle logic

        | Component | Status |
        | --- | --- |
        | TableCell | Verified |

        ```swift
        let targetToken = "find_me_in_code"
        ```
        """
        let blocks = MarkdownBlockParser.parse(markdown)
        XCTAssertGreaterThanOrEqual(blocks.count, 5)

        let listMatchId = ConversationSearchMatcher.firstMatchingBlockId(
            query: "scrollviewproxy",
            inMarkdown: markdown
        )
        XCTAssertEqual(listMatchId, blocks[2].id)

        let tableMatchId = ConversationSearchMatcher.firstMatchingBlockId(
            query: "TableCell",
            inMarkdown: markdown
        )
        XCTAssertEqual(tableMatchId, blocks[3].id)

        let codeMatchId = ConversationSearchMatcher.firstMatchingBlockId(
            query: "find_me_in_code",
            inMarkdown: markdown
        )
        XCTAssertEqual(codeMatchId, blocks[4].id)

        XCTAssertNil(ConversationSearchMatcher.firstMatchingBlockId(query: "nonexistent", inMarkdown: markdown))
        XCTAssertNil(ConversationSearchMatcher.firstMatchingBlockId(query: "   ", inMarkdown: markdown))
    }

    // MARK: - 5. Tool Call Duration Formatting & File Basename Presentation

    func testToolCallDisplayHelperFormatsDurationAndFilePaths() {
        XCTAssertEqual(ToolCallDisplayHelper.formatDuration(ms: 0), "")
        XCTAssertEqual(ToolCallDisplayHelper.formatDuration(ms: 420), "420ms")
        XCTAssertEqual(ToolCallDisplayHelper.formatDuration(ms: 999), "999ms")
        XCTAssertEqual(ToolCallDisplayHelper.formatDuration(ms: 1000), "1.0s")
        XCTAssertEqual(ToolCallDisplayHelper.formatDuration(ms: 45_475), "45.5s")
        XCTAssertEqual(ToolCallDisplayHelper.formatDuration(ms: 121_910), "121.9s")

        let fileRow = ToolCallDisplayHelper.formatRow(
            name: "read_file",
            summary: "../../../../../../apps/ios/NousApp/Views/ConversationDetailView.swift:120-180"
        )
        XCTAssertTrue(fileRow.isFilePath)
        XCTAssertEqual(fileRow.primaryTitle, "ConversationDetailView.swift")
        XCTAssertEqual(fileRow.subtitle, "read_file · ../../../../../../apps/ios/NousApp/Views")

        let shellRow = ToolCallDisplayHelper.formatRow(
            name: "run_command",
            summary: "swift test --filter NousCoreTests"
        )
        XCTAssertFalse(shellRow.isFilePath)
        XCTAssertEqual(shellRow.primaryTitle, "run_command")
        XCTAssertEqual(shellRow.subtitle, "swift test --filter NousCoreTests")
    }

    // MARK: - 6. Uncached Session Opening Tracks `isLoadingSessionId` Without Empty Flash

    @MainActor
    func testOpenUncachedSessionSetsAndClearsIsLoadingSessionId() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-loading-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let suite = "org.nous.tests.loading.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let eventsPayload = """
        {
          "events": [
            {"seq": 1, "eventId": "ev_1", "sessionId": "sess_uncached", "turnIndex": 1, "generation": 1, "kind": "user_msg", "payload": {"text": "Hello"}, "createdAt": 1000},
            {"seq": 2, "eventId": "ev_2", "sessionId": "sess_uncached", "turnIndex": 1, "generation": 1, "kind": "assistant_final", "payload": {"finalText": "World"}, "createdAt": 1010}
          ],
          "hasMore": false
        }
        """.data(using: .utf8)!

        let mockTransport = DelayedEventsMockTransport(delayMs: 140, eventsJson: eventsPayload)
        let hub = HubProfile(
            id: "hub_loading",
            name: "Test Hub",
            profileName: "test",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_1",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: String(repeating: "b", count: 64),
            storagePolicy: .memoryOnly
        )

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: cache,
            userDefaults: defaults,
            syncEngineFactory: { hub, token, identity, delegate in
                let router = SmartRouter(
                    hub: hub,
                    deviceToken: token,
                    identity: identity,
                    enablePathMonitor: false,
                    directFactory: { _, _, _ in mockTransport }
                )
                return SyncEngine(hub: hub, router: router, cacheStore: cache, delegate: delegate)
            }
        )
        let engine = SyncEngine(
            hub: hub,
            router: SmartRouter(
                hub: hub,
                deviceToken: "tok",
                identity: nil,
                enablePathMonitor: false,
                directFactory: { _, _, _ in mockTransport }
            ),
            cacheStore: cache,
            delegate: store
        )
        store.activeEngine = engine

        let openTask = Task { @MainActor in
            await store.openSession("sess_uncached")
        }

        // Wait briefly while network fetch is still in flight
        try await Task.sleep(nanoseconds: 35_000_000)
        XCTAssertEqual(store.isLoadingSessionId, "sess_uncached")
        XCTAssertTrue(store.activeSessionEvents.isEmpty)

        await openTask.value
        XCTAssertNil(store.isLoadingSessionId)
        XCTAssertEqual(store.loadedSessionId, "sess_uncached")
        XCTAssertEqual(store.activeSessionEvents.count, 2)
    }

    // MARK: - 7. Session List Filtering (`side_`), Preview Sanitization & Idle Completed Plan Hiding

    func testSessionSummaryFiltersSidechatSanitizesPreviewAndHidesIdleCompletedPlan() {
        let sideById = SessionSummary(id: "side_abc123", botId: "b1", nodeId: "n1")
        let sideByEdge = SessionSummary(id: "sess_xyz", botId: "b1", nodeId: "n1", edgeKind: "sidechat")
        let normal = SessionSummary(
            id: "sess_main",
            botId: "b1",
            nodeId: "n1",
            lastMessagePreview: "[EXTERNAL_DELEGATION_UPDATE] Child finished verification on PR #189"
        )

        XCTAssertTrue(sideById.isSidechatSession)
        XCTAssertTrue(sideByEdge.isSidechatSession)
        XCTAssertFalse(normal.isSidechatSession)
        XCTAssertEqual(normal.displayPreview, "Child finished verification on PR #189")

        // Completed plan on an idle session must be hidden from bottom tray
        let completedPlan = SessionPlanSnapshot(
            planId: "p1",
            entries: [
                PlanEntry(content: "Step 1", status: "completed"),
                PlanEntry(content: "Step 2", status: "completed"),
            ],
            turnIndex: 1,
            updatedAt: 100
        )
        let idleDoneSession = SessionSummary(
            id: "sess_done",
            botId: "b1",
            nodeId: "n1",
            status: "idle",
            derivedState: .idle,
            turnCount: 1,
            latestPlan: completedPlan
        )
        XCTAssertNil(idleDoneSession.activeTrayPlan)

        // Running session with in-progress plan stays visible
        let activePlan = SessionPlanSnapshot(
            planId: "p2",
            entries: [
                PlanEntry(content: "Step 1", status: "completed"),
                PlanEntry(content: "Step 2", status: "in_progress"),
            ],
            turnIndex: 2,
            updatedAt: 200
        )
        let runningSession = SessionSummary(
            id: "sess_running",
            botId: "b1",
            nodeId: "n1",
            status: "running",
            derivedState: .running,
            turnCount: 2,
            latestPlan: activePlan
        )
        XCTAssertEqual(runningSession.activeTrayPlan?.planId, "p2")
    }

    // MARK: - 8. ConversationScrollPolicy Hysteresis, Prepend Cancellation & Top Pagination

    func testConversationScrollPolicyHysteresisAndPagination() {
        // 1. Composer growth shrinking container height while pinned MUST keep bottom pin
        let beforeComposerGrow = ConversationScrollMetrics(
            offsetY: 3200,
            contentHeight: 3800,
            containerHeight: 600,
            topInset: 0,
            bottomInset: 25
        )
        let afterComposerGrow = ConversationScrollMetrics(
            offsetY: 3200,
            contentHeight: 3800,
            containerHeight: 500,
            topInset: 0,
            bottomInset: 25
        )
        let composerDecision = ConversationScrollPolicy.evaluate(
            old: beforeComposerGrow,
            new: afterComposerGrow,
            isUserScrolling: false,
            wasPinnedToBottom: true,
            hasSettledInitialScroll: true,
            isStreamingActive: false,
            secondsSinceLastExplicitScrollToBottom: 2.0,
            canLoadMore: true,
            isLoadingMore: false,
            secondsSinceLastPaginationTrigger: 5.0
        )
        XCTAssertTrue(composerDecision.nextPinnedToBottom)
        XCTAssertFalse(composerDecision.shouldTriggerLoadMore)

        // 2. Genuine user upward scroll > 80pt unpins bottom
        let scrolledUp = ConversationScrollMetrics(
            offsetY: 3000,
            contentHeight: 3800,
            containerHeight: 600,
            topInset: 0,
            bottomInset: 25
        )
        let unpinDecision = ConversationScrollPolicy.evaluate(
            old: beforeComposerGrow,
            new: scrolledUp,
            isUserScrolling: true,
            wasPinnedToBottom: true,
            hasSettledInitialScroll: true,
            isStreamingActive: false,
            secondsSinceLastExplicitScrollToBottom: 2.0,
            canLoadMore: true,
            isLoadingMore: false,
            secondsSinceLastPaginationTrigger: 5.0
        )
        XCTAssertFalse(unpinDecision.nextPinnedToBottom)
        XCTAssertTrue(unpinDecision.isUserUpwardScroll)
        XCTAssertFalse(unpinDecision.shouldCancelPrepend)

        // 3. Scrolling back within 40pt of bottom re-pins
        let nearBottom = ConversationScrollMetrics(
            offsetY: 3205,
            contentHeight: 3800,
            containerHeight: 600,
            topInset: 0,
            bottomInset: 25
        )
        let repinDecision = ConversationScrollPolicy.evaluate(
            old: scrolledUp,
            new: nearBottom,
            isUserScrolling: true,
            wasPinnedToBottom: false,
            hasSettledInitialScroll: true,
            isStreamingActive: false,
            secondsSinceLastExplicitScrollToBottom: 2.0,
            canLoadMore: true,
            isLoadingMore: false,
            secondsSinceLastPaginationTrigger: 5.0
        )
        XCTAssertTrue(repinDecision.nextPinnedToBottom)
        XCTAssertTrue(repinDecision.shouldCancelPrepend)

        // 4. Scrolling upward into top 240pt band triggers top pagination when cooldown elapsed
        let oldNearTop = ConversationScrollMetrics(
            offsetY: 280,
            contentHeight: 3800,
            containerHeight: 600,
            topInset: 0,
            bottomInset: 25
        )
        let newNearTop = ConversationScrollMetrics(
            offsetY: 180,
            contentHeight: 3800,
            containerHeight: 600,
            topInset: 0,
            bottomInset: 25
        )
        let loadMoreDecision = ConversationScrollPolicy.evaluate(
            old: oldNearTop,
            new: newNearTop,
            isUserScrolling: true,
            wasPinnedToBottom: false,
            hasSettledInitialScroll: true,
            isStreamingActive: false,
            secondsSinceLastExplicitScrollToBottom: 5.0,
            canLoadMore: true,
            isLoadingMore: false,
            secondsSinceLastPaginationTrigger: 1.0
        )
        XCTAssertTrue(loadMoreDecision.shouldTriggerLoadMore)

        // Cooldown (< 0.8s) suppresses duplicate pagination triggers
        let throttledDecision = ConversationScrollPolicy.evaluate(
            old: oldNearTop,
            new: newNearTop,
            isUserScrolling: true,
            wasPinnedToBottom: false,
            hasSettledInitialScroll: true,
            isStreamingActive: false,
            secondsSinceLastExplicitScrollToBottom: 5.0,
            canLoadMore: true,
            isLoadingMore: false,
            secondsSinceLastPaginationTrigger: 0.3
        )
        XCTAssertFalse(throttledDecision.shouldTriggerLoadMore)

        // 5. Rubber-band snap-back from negative overscroll at top does NOT count as downward scroll
        let overscrolledTop = ConversationScrollMetrics(
            offsetY: -35,
            contentHeight: 3800,
            containerHeight: 600,
            topInset: 0,
            bottomInset: 25
        )
        let rubberBandBack = ConversationScrollMetrics(
            offsetY: -12,
            contentHeight: 3800,
            containerHeight: 600,
            topInset: 0,
            bottomInset: 25
        )
        let rubberBandDecision = ConversationScrollPolicy.evaluate(
            old: overscrolledTop,
            new: rubberBandBack,
            isUserScrolling: true,
            wasPinnedToBottom: false,
            hasSettledInitialScroll: true,
            isStreamingActive: false,
            secondsSinceLastExplicitScrollToBottom: 5.0,
            canLoadMore: true,
            isLoadingMore: false,
            secondsSinceLastPaginationTrigger: 1.2
        )
        XCTAssertFalse(rubberBandDecision.isUserDownwardScroll)
        XCTAssertTrue(rubberBandDecision.shouldTriggerLoadMore)

        // 6. Positive-offset downward fling cancels prepend capture cleanly
        let downwardFling = ConversationScrollPolicy.evaluate(
            old: newNearTop,
            new: oldNearTop,
            isUserScrolling: true,
            wasPinnedToBottom: false,
            hasSettledInitialScroll: true,
            isStreamingActive: false,
            secondsSinceLastExplicitScrollToBottom: 5.0,
            canLoadMore: true,
            isLoadingMore: false,
            secondsSinceLastPaginationTrigger: 5.0
        )
        XCTAssertTrue(downwardFling.isUserDownwardScroll)
        XCTAssertTrue(downwardFling.shouldCancelPrepend)
        XCTAssertFalse(downwardFling.shouldTriggerLoadMore)
    }

    // MARK: - 9. Deferred Scroll Dispatch Guard (Attachment, Coalescing, Reset & Detach Policy)

    func testConversationScrollDispatchGuardDeferralCancellationAndDetachmentPolicy() {
        var guardState = ConversationScrollDispatchGuard()

        // 1. Initial unattached state allows deferring an early initial-hydration request, never issuing live tickets
        XCTAssertFalse(guardState.isAttached)
        XCTAssertFalse(guardState.isDetached)
        XCTAssertTrue(guardState.shouldDeferUntilInitialAttach)
        XCTAssertNil(guardState.issueTicket())

        // 2. Attach for Hub A session
        let gen1 = guardState.attach(sessionKey: "hub_a:sess_1")
        XCTAssertTrue(guardState.isAttached)
        XCTAssertFalse(guardState.isDetached)
        XCTAssertFalse(guardState.shouldDeferUntilInitialAttach)
        XCTAssertEqual(guardState.activeSessionKey, "hub_a:sess_1")
        XCTAssertEqual(gen1, 1)

        // Mismatched expectedSessionKey is rejected
        XCTAssertNil(guardState.issueTicket(expectedSessionKey: "hub_b:sess_1"))

        // 3. Coalescing: issuing a newer ticket invalidates earlier deferred/settle tickets
        guard let ticket1 = guardState.issueTicket(expectedSessionKey: "hub_a:sess_1") else {
            return XCTFail("Expected ticket1 when attached")
        }
        XCTAssertTrue(guardState.canExecute(ticket1, expectedSessionKey: "hub_a:sess_1"))
        XCTAssertFalse(guardState.canExecute(ticket1, expectedSessionKey: "hub_b:sess_1"))

        guard let ticket2 = guardState.issueTicket(expectedSessionKey: "hub_a:sess_1") else {
            return XCTFail("Expected ticket2 when attached")
        }
        XCTAssertFalse(guardState.canExecute(ticket1), "Newer ticket MUST supersede older pending deferred scroll")
        XCTAssertTrue(guardState.canExecute(ticket2))

        // 4. invalidatePending() (e.g. resetForSession) fences prior tickets while keeping mounted container attachable
        let gen2 = guardState.invalidatePending()
        XCTAssertEqual(gen2, gen1 + 1)
        XCTAssertTrue(guardState.isAttached)
        XCTAssertFalse(guardState.canExecute(ticket2))
        XCTAssertFalse(guardState.canExecuteInGeneration(gen1, expectedSessionKey: "hub_a:sess_1"))
        XCTAssertTrue(guardState.canExecuteInGeneration(gen2, expectedSessionKey: "hub_a:sess_1"))

        guard let ticket3 = guardState.issueTicket(expectedSessionKey: "hub_a:sess_1") else {
            return XCTFail("Expected ticket3 after invalidatePending")
        }
        XCTAssertTrue(guardState.canExecute(ticket3))

        // 5. Re-attaching for Hub B fences Hub A tickets immediately
        let gen3 = guardState.attach(sessionKey: "hub_b:sess_2")
        XCTAssertGreaterThan(gen3, gen2)
        XCTAssertFalse(guardState.canExecute(ticket3))
        XCTAssertFalse(guardState.canExecuteInGeneration(gen2, expectedSessionKey: "hub_a:sess_1"))
        XCTAssertTrue(guardState.canExecuteInGeneration(gen3, expectedSessionKey: "hub_b:sess_2"))

        // 6. Detach (onDisappear) permanently fences all tickets AND blocks queueing late scrolls
        let gen4 = guardState.detach()
        XCTAssertGreaterThan(gen4, gen3)
        XCTAssertFalse(guardState.isAttached)
        XCTAssertTrue(guardState.isDetached)
        XCTAssertFalse(guardState.shouldDeferUntilInitialAttach, "Detached disappearing view must NEVER queue late scroll requests")
        XCTAssertNil(guardState.activeSessionKey)
        XCTAssertNil(guardState.issueTicket())
        XCTAssertFalse(guardState.canExecuteInGeneration(gen3, expectedSessionKey: "hub_b:sess_2"))
        XCTAssertFalse(guardState.canExecuteInGeneration(gen4))
    }

    // MARK: - 10. Hub Switch Fences Stale `openSession` From Previous Hub (`openSessionEpoch`)

    @MainActor
    func testResetActiveHubRuntimeStateFencesStaleOpenSessionFromPreviousHub() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-hub-fence-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let suite = "org.nous.tests.hubfence.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let hubA = HubProfile(
            id: "hub_a_fence",
            name: "Hub A",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_a",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: String(repeating: "1", count: 64),
            storagePolicy: .memoryOnly
        )
        let hubB = HubProfile(
            id: "hub_b_fence",
            name: "Hub B",
            profileName: "work",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8789"],
            relay: nil,
            deviceId: "dev_b",
            deviceFingerprint: String(repeating: "b", count: 64),
            hubFingerprint: String(repeating: "2", count: 64),
            storagePolicy: .memoryOnly
        )

        let hubsData = try JSONEncoder().encode([hubA, hubB])
        defaults.set(hubsData, forKey: "nous.ios.hubs.v1")
        defaults.set(hubA.id, forKey: "nous.ios.activeHubId.v1")

        let hubAEvents = """
        {
          "events": [
            {"seq": 1, "eventId": "ev_hub_a_stale", "sessionId": "sess_shared", "turnIndex": 1, "generation": 1, "kind": "assistant_final", "payload": {"finalText": "STALE FROM HUB A"}, "createdAt": 1000}
          ],
          "hasMore": false
        }
        """.data(using: .utf8)!

        let hubBEvents = """
        {
          "events": [
            {"seq": 1, "eventId": "ev_hub_b_fresh", "sessionId": "sess_shared", "turnIndex": 1, "generation": 1, "kind": "assistant_final", "payload": {"finalText": "FRESH FROM HUB B"}, "createdAt": 2000}
          ],
          "hasMore": false
        }
        """.data(using: .utf8)!

        let hubABootstrap = #"{"sessions":[{"id":"sess_shared","botId":"bot_a","nodeId":"n1","title":"Hub A Shared"}],"bots":[],"nodes":[],"projects":[],"workstreams":[],"inbox":{"pendingApprovals":[],"pendingDecisions":[],"failedJobs":[],"actionableCount":0},"latestSyncSeq":1}"#.data(using: .utf8)!
        let hubBBootstrap = #"{"sessions":[{"id":"sess_shared","botId":"bot_b","nodeId":"n2","title":"Hub B Shared"}],"bots":[],"nodes":[],"projects":[],"workstreams":[],"inbox":{"pendingApprovals":[],"pendingDecisions":[],"failedJobs":[],"actionableCount":0},"latestSyncSeq":2}"#.data(using: .utf8)!

        let slowTransportA = DelayedEventsMockTransport(delayMs: 180, eventsJson: hubAEvents, bootstrapJson: hubABootstrap)
        let fastTransportB = DelayedEventsMockTransport(delayMs: 10, eventsJson: hubBEvents, bootstrapJson: hubBBootstrap)

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: cache,
            userDefaults: defaults,
            syncEngineFactory: { hub, token, identity, delegate in
                let transport = (hub.id == hubA.id) ? slowTransportA : fastTransportB
                let router = SmartRouter(
                    hub: hub,
                    deviceToken: token,
                    identity: identity,
                    enablePathMonitor: false,
                    directFactory: { _, _, _ in transport }
                )
                return SyncEngine(hub: hub, router: router, cacheStore: cache, delegate: delegate)
            }
        )

        await store.connectActiveHub(force: true)

        // Start a slow openSession("sess_shared") on Hub A
        let staleHubAOpen = Task { @MainActor in
            await store.openSession("sess_shared")
        }
        try await Task.sleep(nanoseconds: 35_000_000)

        // Switch to Hub B while Hub A's fetch is still in flight
        await store.switchHub(to: hubB.id)
        await store.openSession("sess_shared")

        // Wait for Hub A's delayed response to finish — epoch fence MUST drop it completely
        await staleHubAOpen.value
        try await Task.sleep(nanoseconds: 180_000_000)

        XCTAssertEqual(store.activeHubId, hubB.id)
        XCTAssertEqual(store.selectedSessionId, "sess_shared")
        XCTAssertEqual(store.loadedSessionId, "sess_shared")
        XCTAssertEqual(store.activeSessionEvents.map(\.eventId), ["ev_hub_b_fresh"])
        XCTAssertFalse(
            store.activeSessionEvents.contains(where: { $0.eventId == "ev_hub_a_stale" }),
            "Stale in-flight openSession from Hub A MUST NEVER overwrite Hub B state after switchHub"
        )
    }

    // MARK: - 11. Rapid A -> B -> A Hub Switching With Cached Snapshots & Coalesced `openSession`

    @MainActor
    func testRapidHubSwitchABAWithCachedSnapshotsAndCoalescedOpenSession() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("nous-hub-aba-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let keychain = KeychainStore(backing: InMemoryKeychainBacking())
        let cache = EncryptedCacheStore(baseDirectory: tmpDir, keychain: keychain)
        let suite = "org.nous.tests.hubaba.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let hubA = HubProfile(
            id: "hub_alpha_aba",
            name: "Alpha Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8790"],
            relay: nil,
            deviceId: "dev_a",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: String(repeating: "3", count: 64),
            storagePolicy: .ephemeralEncrypted
        )
        let hubB = HubProfile(
            id: "hub_beta_aba",
            name: "Beta Hub",
            profileName: "work",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8791"],
            relay: nil,
            deviceId: "dev_b",
            deviceFingerprint: String(repeating: "b", count: 64),
            hubFingerprint: String(repeating: "4", count: 64),
            storagePolicy: .ephemeralEncrypted
        )

        let hubsData = try JSONEncoder().encode([hubA, hubB])
        defaults.set(hubsData, forKey: "nous.ios.hubs.v1")
        defaults.set(hubA.id, forKey: "nous.ios.activeHubId.v1")

        // Pre-seed encrypted caches for BOTH Hubs so engine.start() hydrates in 0ms
        let snapA = CachedHubSnapshot(
            latestSyncSeq: 10,
            sessions: [SessionSummary(id: "sess_a", botId: "bot_a", nodeId: "n1", title: "Alpha Session")],
            savedAtMs: 1_750_000_000_000
        )
        let snapB = CachedHubSnapshot(
            latestSyncSeq: 20,
            sessions: [SessionSummary(id: "sess_b", botId: "bot_b", nodeId: "n2", title: "Beta Session")],
            savedAtMs: 1_750_000_000_100
        )
        try await cache.saveSnapshot(snapA, hubId: hubA.id, policy: .ephemeralEncrypted)
        try await cache.saveSnapshot(snapB, hubId: hubB.id, policy: .ephemeralEncrypted)

        let cachedEventA = SessionEvent(
            seq: 1,
            eventId: "ev_a_1",
            sessionId: "sess_a",
            turnIndex: 1,
            generation: 1,
            kind: "assistant_final",
            payload: .object(["finalText": .string("Alpha reply")]),
            createdAt: 1000
        )
        let cachedEventB = SessionEvent(
            seq: 1,
            eventId: "ev_b_1",
            sessionId: "sess_b",
            turnIndex: 1,
            generation: 1,
            kind: "assistant_final",
            payload: .object(["finalText": .string("Beta reply")]),
            createdAt: 2000
        )
        try await cache.saveSessionEvents([cachedEventA], sessionId: "sess_a", hubId: hubA.id, policy: .ephemeralEncrypted)
        try await cache.saveSessionEvents([cachedEventB], sessionId: "sess_b", hubId: hubB.id, policy: .ephemeralEncrypted)

        let hubAEvents = """
        {
          "events": [
            {"seq": 1, "eventId": "ev_a_1", "sessionId": "sess_a", "turnIndex": 1, "generation": 1, "kind": "assistant_final", "payload": {"finalText": "Alpha reply"}, "createdAt": 1000}
          ],
          "hasMore": false
        }
        """.data(using: .utf8)!
        let hubBEvents = """
        {
          "events": [
            {"seq": 1, "eventId": "ev_b_1", "sessionId": "sess_b", "turnIndex": 1, "generation": 1, "kind": "assistant_final", "payload": {"finalText": "Beta reply"}, "createdAt": 2000}
          ],
          "hasMore": false
        }
        """.data(using: .utf8)!

        let hubABootstrap = #"{"sessions":[{"id":"sess_a","botId":"bot_a","nodeId":"n1","title":"Alpha Session"}],"bots":[],"nodes":[],"projects":[],"workstreams":[],"inbox":{"pendingApprovals":[],"pendingDecisions":[],"failedJobs":[],"actionableCount":0},"latestSyncSeq":10}"#.data(using: .utf8)!
        let hubBBootstrap = #"{"sessions":[{"id":"sess_b","botId":"bot_b","nodeId":"n2","title":"Beta Session"}],"bots":[],"nodes":[],"projects":[],"workstreams":[],"inbox":{"pendingApprovals":[],"pendingDecisions":[],"failedJobs":[],"actionableCount":0},"latestSyncSeq":20}"#.data(using: .utf8)!

        let transportA = DelayedEventsMockTransport(delayMs: 50, eventsJson: hubAEvents, bootstrapJson: hubABootstrap, latestSyncSeq: 10)
        let transportB = DelayedEventsMockTransport(delayMs: 50, eventsJson: hubBEvents, bootstrapJson: hubBBootstrap, latestSyncSeq: 20)

        let store = MultiHubStore(
            keychain: keychain,
            cacheStore: cache,
            userDefaults: defaults,
            syncEngineFactory: { hub, token, identity, delegate in
                let transport = (hub.id == hubA.id) ? transportA : transportB
                let router = SmartRouter(
                    hub: hub,
                    deviceToken: token,
                    identity: identity,
                    enablePathMonitor: false,
                    directFactory: { _, _, _ in transport }
                )
                return SyncEngine(hub: hub, router: router, cacheStore: cache, delegate: delegate)
            }
        )

        // 1. Connect Hub A, open sess_a with TWO concurrent overlapping openSession calls (must coalesce to 1 fetch)
        await store.connectActiveHub(force: true)
        async let call1: Void = store.openSession("sess_a")
        async let call2: Void = store.openSession("sess_a")
        _ = await (call1, call2)

        XCTAssertEqual(transportA.eventsRequestCount, 1, "Concurrent overlapping openSession calls for the same (hubId, sessionId) MUST coalesce into a single fetch")
        XCTAssertEqual(store.selectedSessionId, "sess_a")
        XCTAssertEqual(store.activeSessionEvents.map(\.eventId), ["ev_a_1"])

        // 2. Switch to Hub B, select sess_b so BOTH Hubs have persisted selectedSessionId
        await store.switchHub(to: hubB.id)
        await store.openSession("sess_b")
        XCTAssertEqual(store.selectedSessionId, "sess_b")
        XCTAssertEqual(store.activeSessionEvents.map(\.eventId), ["ev_b_1"])

        // 3. Rapid A -> B -> A switching with 0ms cache hydration & persisted session auto-restore
        await store.switchHub(to: hubA.id)
        await store.switchHub(to: hubB.id)
        await store.switchHub(to: hubA.id)

        // Allow auto-restore openSession to settle
        try await Task.sleep(nanoseconds: 200_000_000)

        XCTAssertEqual(store.activeHubId, hubA.id)
        XCTAssertEqual(store.selectedSessionId, "sess_a", "Rapid A -> B -> A switch MUST cleanly restore Hub A's persisted session")
        XCTAssertEqual(store.loadedSessionId, "sess_a")
        XCTAssertEqual(store.activeSessionEvents.map(\.eventId), ["ev_a_1"])
        XCTAssertFalse(
            store.activeSessionEvents.contains(where: { $0.sessionId == "sess_b" }),
            "Hub B events must never leak into Hub A after rapid A -> B -> A switching"
        )
    }
}
