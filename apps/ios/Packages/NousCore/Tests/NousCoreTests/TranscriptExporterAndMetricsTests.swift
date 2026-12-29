import Foundation
import XCTest
@testable import NousCore

final class TranscriptExporterAndMetricsTests: XCTestCase {
    // MARK: - 1. Context Window & Cache-Hit Metrics

    func testContextUsageSeverityThresholdsAndClamping() {
        // Healthy: < 65%
        let healthy = SessionUsageMetrics(
            currentContextTokens: 64_000,
            peakContextTokens: 78_500,
            contextWindowTokens: 200_000,
            totalInputTokens: 12_400,
            totalCachedTokens: 9_800,
            totalOutputTokens: 2_100
        )
        XCTAssertEqual(healthy.contextUsagePercent, 32)
        XCTAssertEqual(healthy.contextSeverity, .healthy)
        XCTAssertEqual(healthy.cacheHitPercent, 79)
        XCTAssertEqual(healthy.tokenBreakdownSummary, "12.4K in · 9.8K cached (79%) · 2.1K out")
        XCTAssertEqual(healthy.contextWindowSummary, "64K / 200K (32%)")

        // Warning lower boundary: 65%
        let warnLow = SessionUsageMetrics(
            currentContextTokens: 130_000,
            peakContextTokens: 130_000,
            contextWindowTokens: 200_000,
            totalInputTokens: 130_000,
            totalCachedTokens: 0,
            totalOutputTokens: 4_000
        )
        XCTAssertEqual(warnLow.contextUsagePercent, 65)
        XCTAssertEqual(warnLow.contextSeverity, .warning)
        XCTAssertEqual(warnLow.tokenBreakdownSummary, "130K in · 4K out")

        // Warning upper boundary: 85%
        let warnHigh = SessionUsageMetrics(
            currentContextTokens: 170_000,
            peakContextTokens: 170_000,
            contextWindowTokens: 200_000,
            totalInputTokens: 170_000,
            totalCachedTokens: 100_000,
            totalOutputTokens: 5_000
        )
        XCTAssertEqual(warnHigh.contextUsagePercent, 85)
        XCTAssertEqual(warnHigh.contextSeverity, .warning)

        // Critical: > 85% and clamping above 100%
        let critical = SessionUsageMetrics(
            currentContextTokens: 210_000,
            peakContextTokens: 210_000,
            contextWindowTokens: 200_000,
            totalInputTokens: 210_000,
            totalCachedTokens: 250_000,
            totalOutputTokens: 10_000
        )
        XCTAssertEqual(critical.contextSeverity, .critical)
        XCTAssertEqual(critical.clampedContextUsageRatio, 1.0)
        XCTAssertEqual(critical.cacheHitPercent, 100)
    }

    func testSessionUsageMetricsCatalogFallbackAndFormatting() {
        let session = SessionSummary(
            id: "sess_metrics",
            botId: "bot_1",
            nodeId: "node_1",
            model: "gpt-5.4",
            contextWindowTokens: nil,
            lastTurnContextTokens: 150_000,
            peakContextTokens: 160_000,
            totalInputTokens: 0,
            totalCachedTokens: 0,
            totalOutputTokens: 0
        )
        let metrics = SessionUsageMetrics(session: session, catalogContextWindowTokens: 200_000)
        XCTAssertEqual(metrics.contextWindowTokens, 200_000)
        XCTAssertEqual(metrics.contextUsagePercent, 75)
        XCTAssertEqual(metrics.contextSeverity, .warning)
        XCTAssertNil(metrics.cacheHitPercent)

        XCTAssertEqual(SessionUsageMetrics.formattedTokenCount(0), "0")
        XCTAssertEqual(SessionUsageMetrics.formattedTokenCount(850), "850")
        XCTAssertEqual(SessionUsageMetrics.formattedTokenCount(1_000), "1K")
        XCTAssertEqual(SessionUsageMetrics.formattedTokenCount(2_100), "2.1K")
        XCTAssertEqual(SessionUsageMetrics.formattedTokenCount(12_400), "12.4K")
        XCTAssertEqual(SessionUsageMetrics.formattedTokenCount(200_000), "200K")
        XCTAssertEqual(SessionUsageMetrics.formattedTokenCount(1_200_000), "1.2M")
        XCTAssertEqual(SessionUsageMetrics.formattedTokenCount(1_000_000), "1M")
    }

    // MARK: - 2. TranscriptExporter Markdown & Secret Redaction

    func testTranscriptExporterFormatsHeaderMessagesToolsAndRedactsSecrets() {
        let session = SessionSummary(
            id: "sess_export_1",
            botId: "bot_architect",
            nodeId: "node_mac",
            title: "Audit Relay Auth",
            worktreePath: "/workspace/nous/.worktrees/audit",
            branchName: "feat/audit-relay",
            model: "gpt-5.4",
            effort: "high",
            contextWindowTokens: 200_000,
            lastTurnContextTokens: 64_200,
            peakContextTokens: 78_500,
            generation: 2,
            turnCount: 3,
            stepCount: 9,
            totalInputTokens: 12_400,
            totalCachedTokens: 9_800,
            totalOutputTokens: 2_100
        )

        let fakeOpenAiKey = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWxYz123456"].joined(separator: "-")
        let fakeGithubToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].joined(separator: "_")
        let fakeBearer = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "payload", "sig"].joined(separator: ".")
        let fakeTelegram = ["123456789", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi"].joined(separator: ":")

        let events: [SessionEvent] = [
            SessionEvent(
                seq: 1,
                sessionId: session.id,
                turnIndex: 1,
                generation: 2,
                kind: "user_msg",
                payload: .object(["text": .string("Inspect auth header Bearer \(fakeBearer) and check env FEISHU_APP_SECRET=supersecretvalue99")]),
                createdAt: 1_000
            ),
            SessionEvent(
                seq: 2,
                sessionId: session.id,
                turnIndex: 1,
                generation: 2,
                kind: "tool_start",
                payload: .object(["toolCallId": .string("tc_1"), "name": .string("read_file"), "summary": .string("auth.ts with \(fakeOpenAiKey)")]),
                createdAt: 2_000
            ),
            SessionEvent(
                seq: 3,
                sessionId: session.id,
                turnIndex: 1,
                generation: 2,
                kind: "tool_end",
                payload: .object(["toolCallId": .string("tc_1"), "name": .string("read_file"), "durationMs": .number(42), "ok": .bool(true)]),
                createdAt: 2_050
            ),
            SessionEvent(
                seq: 4,
                sessionId: session.id,
                turnIndex: 1,
                generation: 2,
                kind: "assistant_final",
                payload: .object(["finalText": .string("Verified clean. Never commit \(fakeGithubToken) or \(fakeTelegram).")]),
                createdAt: 3_000
            ),
            SessionEvent(
                seq: 5,
                sessionId: session.id,
                turnIndex: 2,
                generation: 2,
                kind: "error",
                payload: .object(["message": .string("Upstream timeout while refreshing token")]),
                createdAt: 4_000
            ),
        ]

        let md = TranscriptExporter.renderMarkdown(
            session: session,
            botName: "Architect",
            events: events,
            nodeName: "Mac Studio M4"
        )

        XCTAssertTrue(md.contains("# Audit Relay Auth"))
        XCTAssertTrue(md.contains("- **Bot**: Architect"))
        XCTAssertTrue(md.contains("- **Model**: `gpt-5.4` · high"))
        XCTAssertTrue(md.contains("- **Node**: Mac Studio M4"))
        XCTAssertTrue(md.contains("- **Branch**: `feat/audit-relay`"))
        XCTAssertTrue(md.contains("12.4K in · 9.8K cached (79%) · 2.1K out"))
        XCTAssertTrue(md.contains("Context 64.2K / 200K (32%)"))
        XCTAssertTrue(md.contains("### User"))
        XCTAssertTrue(md.contains("### Architect"))
        XCTAssertTrue(md.contains("> Tool: `read_file` (42ms) — auth.ts with [REDACTED_API_KEY]"))
        XCTAssertTrue(md.contains("> **Error**: Upstream timeout while refreshing token"))

        // Strict redaction assertions: ZERO raw secret substrings may survive export
        XCTAssertFalse(md.contains(fakeOpenAiKey))
        XCTAssertFalse(md.contains(fakeGithubToken))
        XCTAssertFalse(md.contains(fakeBearer))
        XCTAssertFalse(md.contains(fakeTelegram))
        XCTAssertFalse(md.contains("supersecretvalue99"))
        XCTAssertTrue(md.contains("[REDACTED]"))
        XCTAssertTrue(md.contains("[REDACTED_TOKEN]"))
    }

    func testSanitizeSecretsRedactsPemBlocksAndPreservesNormalMarkdown() {
        let pemBegin = ["-----BEGIN", "PRIVATE", "KEY-----"].joined(separator: " ")
        let pemEnd = ["-----END", "PRIVATE", "KEY-----"].joined(separator: " ")
        let pem = """
        Here is a test key:
        \(pemBegin)
        MC4CAQAwBQYDK2VwBCIEINotARealKeyMaterialAtAll1234567890
        \(pemEnd)
        Keep normal code: `let tokenCount = 42` and **bold text**.
        """
        let sanitized = TranscriptExporter.sanitizeSecrets(pem)
        XCTAssertTrue(sanitized.contains("[REDACTED_PRIVATE_KEY]"))
        XCTAssertFalse(sanitized.contains("MC4CAQAwBQYDK2Vw"))
        XCTAssertTrue(sanitized.contains("`let tokenCount = 42`"))
        XCTAssertTrue(sanitized.contains("**bold text**"))
    }

    // MARK: - 3. In-Conversation Search Matcher

    func testConversationSearchMatcherFindsUserAssistantAndErrorOnly() {
        let events: [SessionEvent] = [
            SessionEvent(seq: 1, sessionId: "s1", turnIndex: 1, generation: 1, kind: "user_msg", payload: .object(["text": .string("Check RelayTransport queue")]), createdAt: 1),
            SessionEvent(seq: 2, sessionId: "s1", turnIndex: 1, generation: 1, kind: "thinking", payload: .object(["text": .string("Thinking about RelayTransport")]), createdAt: 2),
            SessionEvent(seq: 3, sessionId: "s1", turnIndex: 1, generation: 1, kind: "tool_start", payload: .object(["name": .string("read_file"), "summary": .string("RelayTransport.swift")]), createdAt: 3),
            SessionEvent(seq: 4, sessionId: "s1", turnIndex: 1, generation: 1, kind: "assistant_final", payload: .object(["finalText": .string("Fixed relaytransport FIFO ordering.")]), createdAt: 4),
            SessionEvent(seq: 5, sessionId: "s1", turnIndex: 2, generation: 1, kind: "error", payload: .object(["message": .string("RelayTransport disconnected")]), createdAt: 5),
        ]

        let matches = ConversationSearchMatcher.matchingEventIds(query: "relaytransport", in: events)
        XCTAssertEqual(matches, ["s1-1", "s1-4", "s1-5"])
        XCTAssertTrue(ConversationSearchMatcher.matchingEventIds(query: "   ", in: events).isEmpty)
    }

    // MARK: - 4. Failed-Turn Retry & Offline Reconnect Store Logic

    @MainActor
    func testRetryFailedTurnPrefersFailedJobThenFallsBackToLastUserPrompt() async {
        let store = MultiHubStore(
            keychain: KeychainStore(backing: InMemoryKeychainBacking()),
            userDefaults: UserDefaults(suiteName: "nous.test.retry.\(UUID().uuidString)")!
        )
        let hub = HubProfile(
            id: "hub_1",
            name: "Test Hub",
            profileName: "home",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_1",
            deviceFingerprint: "fp1",
            hubFingerprint: "fp2"
        )
        let sess = SessionSummary(id: "sess_err", botId: "b1", nodeId: "n1", status: "idle", derivedState: .error)
        let failedJob = FailedJob(
            jobId: "job_1",
            runId: "run_1",
            sessionId: "sess_err",
            botId: "b1",
            nodeId: "n1",
            errorText: "Timeout",
            createdAt: 100
        )
        let events = [
            SessionEvent(seq: 1, sessionId: "sess_err", turnIndex: 1, generation: 1, kind: "user_msg", payload: .object(["text": .string("Run verification suite")]), createdAt: 100),
            SessionEvent(seq: 2, sessionId: "sess_err", turnIndex: 1, generation: 1, kind: "error", payload: .object(["message": .string("Timeout")]), createdAt: 200),
        ]
        let snap = CachedHubSnapshot(
            sessions: [sess],
            inbox: InboxPayload(
                generatedAt: 200,
                pendingApprovals: [],
                pendingDecisions: [],
                pendingTakeovers: [],
                pendingTerminalAttention: [],
                failedJobs: [failedJob]
            )
        )
        store.loadShowcaseState(
            hubs: [hub],
            activeHubId: hub.id,
            connectionStatus: ConnectionStatus(badge: .offline),
            snapshot: snap,
            eventsBySessionId: ["sess_err": events],
            selectedTab: .sessions,
            selectedSessionId: "sess_err"
        )

        // Reconnect transitions offline showcase Hub back to online
        await store.reconnectActiveHub()
        XCTAssertEqual(store.connectionStatus.badge, .directLan)

        // First retry consumes matching FailedJob
        let retriedJob = await store.retryFailedTurn(sessionId: "sess_err", errorTurnIndex: 1)
        XCTAssertTrue(retriedJob)
        XCTAssertTrue(store.snapshot.inbox.failedJobs.isEmpty)

        // Second retry (with no FailedJob left) falls back to re-submitting last user prompt
        let countBefore = store.activeSessionEvents.count
        let retriedPrompt = await store.retryFailedTurn(sessionId: "sess_err", errorTurnIndex: 1)
        XCTAssertTrue(retriedPrompt)
        XCTAssertEqual(store.activeSessionEvents.count, countBefore + 1)
        XCTAssertEqual(store.activeSessionEvents.last?.textContent, "Run verification suite")
    }

    func testSessionEventPartialTextDecodingAndTranscriptExport() {
        let errWithPartial = SessionEvent(
            seq: 2,
            sessionId: "sess_partial",
            turnIndex: 1,
            generation: 1,
            kind: "error",
            payload: .object([
                "code": .string("ACP_TURN_FAILED"),
                "message": .string("ACP turn inactivity timeout (300000ms)"),
                "partialText": .string("Partial report before timeout."),
            ]),
            createdAt: 200
        )
        XCTAssertEqual(errWithPartial.partialText, "Partial report before timeout.")
        XCTAssertEqual(errWithPartial.textContent, "ACP turn inactivity timeout (300000ms)")

        let errBlankPartial = SessionEvent(
            seq: 3,
            sessionId: "sess_partial",
            turnIndex: 2,
            generation: 1,
            kind: "error",
            payload: .object([
                "code": .string("ACP_TURN_FAILED"),
                "message": .string("Crashed"),
                "partialText": .string("   \n  "),
            ]),
            createdAt: 300
        )
        XCTAssertNil(errBlankPartial.partialText)

        let errWithoutPartial = SessionEvent(
            seq: 4,
            sessionId: "sess_partial",
            turnIndex: 3,
            generation: 1,
            kind: "error",
            payload: .object([
                "code": .string("ACP_TURN_FAILED"),
                "message": .string("No partial"),
            ]),
            createdAt: 400
        )
        XCTAssertNil(errWithoutPartial.partialText)

        let sess = SessionSummary(
            id: "sess_partial",
            botId: "b1",
            nodeId: "n1",
            title: "Partial Error Export",
            provider: "agy-acp",
            model: "gemini-2.5-pro",
            effort: "medium",
            generation: 1,
            status: "idle",
            turnCount: 1,
            createdAt: 100,
            updatedAt: 200
        )
        let exported = TranscriptExporter.renderMarkdown(
            session: sess,
            botName: "DevBot",
            events: [errWithPartial]
        )
        XCTAssertTrue(exported.contains("Partial report before timeout."))
        XCTAssertTrue(exported.contains("> **Error**: ACP turn inactivity timeout (300000ms)"))
    }

    func testJobStateInterruptedUnknownPartialTextDecodingAndExport() {
        let interruptedWithPartial = SessionEvent(
            seq: 2,
            eventId: "evt_js_int_1",
            sessionId: "sess_reconcile",
            turnIndex: 1,
            generation: 2,
            kind: "job_state",
            payload: .object([
                "runId": .string("run_1"),
                "state": .string("interrupted_unknown"),
                "reason": .string("node_reconcile_missing"),
                "message": .string("Node reconnected without active run; retired without blind replay"),
                "partialText": .string("Streamed diagnostics before node dropped."),
            ]),
            createdAt: 200
        )
        XCTAssertTrue(interruptedWithPartial.isInterruptedUnknownJobState)
        XCTAssertTrue(interruptedWithPartial.isConversationalVisible)
        XCTAssertEqual(interruptedWithPartial.partialText, "Streamed diagnostics before node dropped.")
        XCTAssertEqual(
            interruptedWithPartial.textContent,
            "Node reconnected without active run; retired without blind replay"
        )

        let legacyInterrupted = SessionEvent(
            seq: 3,
            eventId: "evt_js_legacy_1",
            sessionId: "sess_reconcile",
            turnIndex: 2,
            generation: 2,
            kind: "job_state",
            payload: .object([
                "runId": .string("run_2"),
                "state": .string("interrupted_unknown"),
                "reason": .string("node_reconcile_missing"),
            ]),
            createdAt: 300
        )
        XCTAssertTrue(legacyInterrupted.isInterruptedUnknownJobState)
        XCTAssertTrue(legacyInterrupted.isConversationalVisible)
        XCTAssertNil(legacyInterrupted.partialText)
        XCTAssertEqual(
            legacyInterrupted.textContent,
            "Node reconnected without active run; retired without blind replay"
        )

        let nonInterruptedJobState = SessionEvent(
            seq: 4,
            eventId: "evt_js_running_1",
            sessionId: "sess_reconcile",
            turnIndex: 3,
            generation: 1,
            kind: "job_state",
            payload: .object([
                "runId": .string("run_3"),
                "state": .string("running"),
            ]),
            createdAt: 400
        )
        XCTAssertFalse(nonInterruptedJobState.isInterruptedUnknownJobState)
        XCTAssertFalse(nonInterruptedJobState.isConversationalVisible)

        let sess = SessionSummary(
            id: "sess_reconcile",
            botId: "b1",
            nodeId: "n1",
            title: "Reconnect Partial Export",
            provider: "codex-acp",
            model: "gpt-5.4",
            effort: "medium",
            generation: 2,
            status: "interrupted_unknown",
            turnCount: 2,
            createdAt: 100,
            updatedAt: 300
        )

        // Export with partialText + legacy without partialText
        let exported = TranscriptExporter.renderMarkdown(
            session: sess,
            botName: "DevBot",
            events: [interruptedWithPartial, legacyInterrupted, nonInterruptedJobState]
        )
        XCTAssertTrue(exported.contains("### Assistant (Partial Output Before Error)"))
        XCTAssertTrue(exported.contains("Streamed diagnostics before node dropped."))
        XCTAssertTrue(
            exported.contains(
                "> **Error**: Node reconnected without active run; retired without blind replay"
            )
        )

        // Search matches both partialText and fallback message on interrupted_unknown job_state
        let partialMatches = ConversationSearchMatcher.matchingEventIds(
            query: "diagnostics before node",
            in: [interruptedWithPartial, legacyInterrupted, nonInterruptedJobState]
        )
        XCTAssertEqual(partialMatches, ["evt_js_int_1"])

        // When assistant_final already exists for the same turn, partialText is NOT duplicated
        let finalEvt = SessionEvent(
            seq: 1,
            eventId: "evt_final_1",
            sessionId: "sess_reconcile",
            turnIndex: 1,
            generation: 1,
            kind: "assistant_final",
            payload: .object(["finalText": .string("Complete final answer.")]),
            createdAt: 150
        )
        let exportedWithFinal = TranscriptExporter.renderMarkdown(
            session: sess,
            botName: "DevBot",
            events: [finalEvt, interruptedWithPartial]
        )
        XCTAssertTrue(exportedWithFinal.contains("Complete final answer."))
        XCTAssertFalse(exportedWithFinal.contains("Streamed diagnostics before node dropped."))
    }
}
