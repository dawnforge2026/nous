import Foundation
import XCTest
@testable import NousCore

private final class DelayedEventsMockTransport: HubTransport, @unchecked Sendable {
    let transportKind: ConnectionBadge = .directLan
    let endpointDescription: String = "http://127.0.0.1:8788"

    private let delayMs: UInt64
    private let eventsJson: Data

    init(delayMs: UInt64 = 120, eventsJson: Data) {
        self.delayMs = delayMs
        self.eventsJson = eventsJson
    }

    func request(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutSeconds: TimeInterval
    ) async throws -> HubHttpResponse {
        if path.contains("/events") {
            if delayMs > 0 {
                try await Task.sleep(nanoseconds: delayMs * 1_000_000)
            }
            return HubHttpResponse(status: 200, headers: ["content-type": "application/json"], body: eventsJson)
        }
        if path.contains("/rollover-chain") {
            return HubHttpResponse(status: 404, headers: [:], body: Data())
        }
        let emptyBootstrap = #"{"sessions":[],"bots":[],"nodes":[],"projects":[],"workstreams":[],"inbox":{"pendingApprovals":[],"pendingDecisions":[],"failedJobs":[],"actionableCount":0},"latestSyncSeq":1}"#.data(using: .utf8)!
        return HubHttpResponse(status: 200, headers: ["content-type": "application/json"], body: emptyBootstrap)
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
}
