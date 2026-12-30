import Foundation
import Observation
import XCTest
@testable import NousCore

final class Wave1CReactivityAndPerformanceTests: XCTestCase {
    // MARK: - 1. Ephemeral Delta Isolation (StreamingActivityStore vs MultiHubStore.snapshot)

    @MainActor
    func testEphemeralDeltasUpdateStreamingActivityStoreWithoutMutatingSnapshot() throws {
        let suiteName = "nous.test.wave1c.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = MultiHubStore(userDefaults: defaults)
        let sessionJson = """
        {
          "id": "sess_live_1",
          "botId": "bot_1",
          "nodeId": "node_1",
          "rootSessionId": "sess_live_1",
          "provider": "claude",
          "model": "claude-sonnet-4-5",
          "generation": 1,
          "status": "running",
          "turnCount": 2,
          "stepCount": 4,
          "totalInputTokens": 10000,
          "totalCachedTokens": 6000,
          "totalOutputTokens": 1200,
          "contextWindowTokens": 200000,
          "archived": false,
          "pinned": false,
          "createdAt": 1000,
          "updatedAt": 2000
        }
        """.data(using: .utf8)!
        let baseSession = try JSONDecoder().decode(SessionSummary.self, from: sessionJson)

        store.syncEngineDidUpdateSnapshot(CachedHubSnapshot(sessions: [baseSession]))
        store.selectedSessionId = "sess_live_1"

        let initialRevision = store.snapshotRevision
        let initialSnapshot = store.snapshot

        // Observe `store.snapshot` via Swift Observation to guarantee 0 invalidations across 50 ephemeral deltas
        final class LockedCounter: @unchecked Sendable {
            private let lock = NSLock()
            private var value = 0
            func increment() {
                lock.lock()
                value += 1
                lock.unlock()
            }
            var count: Int {
                lock.lock()
                defer { lock.unlock() }
                return value
            }
        }
        let snapshotInvalidations = LockedCounter()
        withObservationTracking {
            _ = store.snapshot
        } onChange: {
            snapshotInvalidations.increment()
        }

        for i in 1...50 {
            store.syncEngineDidReceiveEphemeralDelta(
                LiveStreamDelta(
                    sessionId: "sess_live_1",
                    textDelta: "tok\(i) ",
                    thinkingDelta: i <= 5 ? "think\(i) " : nil,
                    stepCountDelta: i % 10 == 0 ? 1 : 0,
                    currentContextTokens: 20_000 + i * 500
                )
            )
        }

        // Also send ephemeral deltas for a parallel Side Chat session
        store.syncEngineDidReceiveEphemeralDelta(
            LiveStreamDelta(
                sessionId: "sidechat_99",
                textDelta: "Side chat **streaming** answer",
                thinkingDelta: "Checking context",
                stepCountDelta: 1,
                currentContextTokens: 12_345
            )
        )

        // INVARIANT: MultiHubStore.snapshot must NOT be mutated or invalidated!
        XCTAssertEqual(snapshotInvalidations.count, 0, "20Hz ephemeral deltas must NEVER invalidate store.snapshot observers")
        XCTAssertEqual(store.snapshotRevision, initialRevision)
        XCTAssertEqual(store.snapshot, initialSnapshot)
        XCTAssertEqual(store.snapshot.sessions.first?.stepCount, 4)
        XCTAssertNil(store.snapshot.sessions.first?.lastTurnContextTokens)

        // StreamingActivityStore & effective helpers reflect all live updates accurately
        XCTAssertTrue(store.liveStream.streamingText.hasPrefix("tok1 tok2 "))
        XCTAssertTrue(store.streamingText.hasSuffix("tok50 "))
        XCTAssertEqual(store.liveStream.streamingThinking, "think1 think2 think3 think4 think5 ")
        XCTAssertEqual(store.liveStream.activeStepDeltasBySession["sess_live_1"], 5)
        XCTAssertEqual(store.liveStream.liveContextTokensBySession["sess_live_1"], 45_000)
        XCTAssertEqual(store.liveStream.peakContextTokensBySession["sess_live_1"], 45_000)
        XCTAssertEqual(store.effectiveStepCount(for: baseSession), 9)
        XCTAssertEqual(store.effectiveContextTokens(for: baseSession), 45_000)
        XCTAssertEqual(store.effectivePeakContextTokens(for: baseSession), 45_000)

        let metrics = store.effectiveSessionMetrics(for: baseSession)
        XCTAssertEqual(metrics.currentContextTokens, 45_000)
        XCTAssertEqual(metrics.peakContextTokens, 45_000)

        // Side Chat live stream stays isolated from main session streamingText
        XCTAssertEqual(store.liveStream.streamingTextBySession["sidechat_99"], "Side chat **streaming** answer")
        XCTAssertEqual(store.liveStream.streamingThinkingBySession["sidechat_99"], "Checking context")
        XCTAssertFalse(store.streamingText.contains("Side chat"))

        // Durable terminal event clears stream buffers & increments durableEventVersionBySession
        let sidechatDone = SessionEvent(
            seq: 2,
            sessionId: "sidechat_99",
            turnIndex: 1,
            generation: 1,
            kind: "assistant_final",
            payload: .object(["text": .string("Side chat final")]),
            createdAt: 5000
        )
        store.syncEngineDidReceiveDurableEvent(sidechatDone)
        XCTAssertNil(store.liveStream.streamingTextBySession["sidechat_99"])
        XCTAssertEqual(store.liveStream.durableEventVersionBySession["sidechat_99"], 1)

        // Authoritative snapshot sync reconciles step deltas without double-counting
        var updatedSession = baseSession
        updatedSession.stepCount = 9
        updatedSession.status = "idle"
        updatedSession.lastTurnContextTokens = 45_000
        updatedSession.peakContextTokens = 45_000
        store.syncEngineDidUpdateSnapshot(CachedHubSnapshot(sessions: [updatedSession]))

        XCTAssertEqual(store.snapshotRevision, initialRevision + 1)
        XCTAssertNil(store.liveStream.activeStepDeltasBySession["sess_live_1"])
        XCTAssertEqual(store.effectiveStepCount(for: updatedSession), 9)
    }

    // MARK: - 2. Whole-Block Code Highlighting (Multi-line Comments & Strings, >256 Lines)

    func testWholeBlockTokenizeLinesHandlesMultiLineCommentsStringsAndLargeFiles() {
        // Multi-line C-style block comment in Swift
        let swiftCode = """
        let a = 1
        /*
         * multi-line block comment
         * containing keywords like func and struct
         */
        func done() -> Int { return a }
        """
        let swiftLines = CodeSyntaxTokenizer.tokenizeLines(code: swiftCode, language: "swift")
        XCTAssertEqual(swiftLines.count, 6)
        // Lines 2, 3, 4, 5 (indices 1...4) MUST ALL be tokenized as `.comment`
        for lineIdx in 1...4 {
            XCTAssertFalse(swiftLines[lineIdx].isEmpty, "Line \(lineIdx + 1) should have tokens")
            XCTAssertTrue(
                swiftLines[lineIdx].allSatisfy { $0.kind == .comment },
                "Every token on line \(lineIdx + 1) inside /* ... */ must be .comment, got: \(swiftLines[lineIdx])"
            )
        }
        // Line 6 resumes normal keyword tokenization (`func`, `return`)
        XCTAssertTrue(swiftLines[5].contains(where: { $0.kind == .keyword && $0.text == "func" }))

        // Multi-line TypeScript template literal
        let tsCode = """
        const msg = `hello
        const fakeKeyword = 123
        world`
        export const ok = true
        """
        let tsLines = CodeSyntaxTokenizer.tokenizeLines(code: tsCode, language: "typescript")
        XCTAssertEqual(tsLines.count, 4)
        XCTAssertTrue(
            tsLines[1].allSatisfy { $0.kind == .string },
            "Interior line of multi-line template literal must remain .string, got: \(tsLines[1])"
        )
        XCTAssertTrue(tsLines[2].allSatisfy { $0.kind == .string })
        XCTAssertTrue(tsLines[3].contains(where: { $0.kind == .keyword && $0.text == "export" }))

        // Multi-line HTML/XML comment
        let htmlCode = """
        <div>
        <!--
          <span class="inside-comment">ignored</span>
        -->
        </div>
        """
        let htmlLines = CodeSyntaxTokenizer.tokenizeLines(code: htmlCode, language: "html")
        XCTAssertEqual(htmlLines.count, 5)
        for lineIdx in 1...3 {
            XCTAssertTrue(
                htmlLines[lineIdx].allSatisfy { $0.kind == .comment },
                "HTML line \(lineIdx + 1) inside <!-- ... --> must be .comment"
            )
        }

        // Large 400-line file (>256 lines) preserves exact line count & final line tokenization
        var bigLines: [String] = []
        bigLines.reserveCapacity(400)
        for i in 1...400 {
            bigLines.append("let value\(i) = \(i) // comment \(i)")
        }
        let bigCode = bigLines.joined(separator: "\n")
        let tokenizedBig = CodeSyntaxTokenizer.tokenizeLines(code: bigCode, language: "swift")
        XCTAssertEqual(tokenizedBig.count, 400)
        XCTAssertTrue(tokenizedBig[399].contains(where: { $0.kind == .keyword && $0.text == "let" }))
        XCTAssertTrue(tokenizedBig[399].contains(where: { $0.kind == .comment }))
    }

    // MARK: - 3. Streaming Markdown Block-Prefix Memoization

    func testStreamingMarkdownPrefixParserMatchesFullParseAndAvoidsReparsingCompletedBlocks() {
        let fullMarkdown = """
        # Architecture Overview

        First paragraph explaining the reactivity split across `NousCore` and `NousApp`.

        ```swift
        /* block comment
           inside fenced code */
        let fps = 120
        ```

        > [!NOTE]
        > Callout paragraph inside a note.

        | Metric | Before | After |
        | --- | ---: | ---: |
        | Body Re-evals | 20Hz | 0Hz |

        <details>
        <summary>Deep Dive</summary>

        Hidden details paragraph.

        </details>

        Final streaming paragraph that grows token by token as the assistant completes its explanation.
        """

        let parser = StreamingMarkdownPrefixParser()
        var current = ""
        let stepSize = 19
        var idx = fullMarkdown.startIndex

        while idx < fullMarkdown.endIndex {
            let nextIdx = fullMarkdown.index(idx, offsetBy: stepSize, limitedBy: fullMarkdown.endIndex) ?? fullMarkdown.endIndex
            current += String(fullMarkdown[idx..<nextIdx])
            idx = nextIdx

            let incrementalBlocks = parser.parse(current)
            let referenceBlocks = MarkdownBlockParser.parse(current)
            XCTAssertEqual(
                incrementalBlocks,
                referenceBlocks,
                "Incremental streaming AST must match full MarkdownBlockParser.parse(current) at length \(current.count)"
            )
        }

        // Verify completed prefix blocks were frozen and reused instead of full re-parsing every step!
        XCTAssertEqual(parser.fullParseCount, 1, "Initial full parse should happen only once for a monotonic stream")
        XCTAssertGreaterThan(parser.incrementalTailParseCount, 15, "Subsequent deltas must use incremental tail parsing")
        XCTAssertGreaterThanOrEqual(parser.frozenBlocks.count, 5, "Completed heading, paragraph, code, callout, table & details should be frozen")

        // Exact repeat hit should be O(1)
        let repeatBlocks = parser.parse(fullMarkdown)
        XCTAssertEqual(repeatBlocks, MarkdownBlockParser.parse(fullMarkdown))
        XCTAssertEqual(parser.exactHitCount, 1)
    }

    @MainActor
    func testStreamingMarkdownBlockCacheHandlesUnclosedFencesLooseListsAndBoundsStreams() {
        let cache = StreamingMarkdownBlockCache(maxStreams: 3)

        // Loose list across blank lines must never split mid-list
        let looseList = """
        - Item one

        - Item two

        - Item three
        """
        XCTAssertEqual(cache.blocks(for: looseList), MarkdownBlockParser.parse(looseList))

        // Unclosed code fence containing blank lines must never split inside the fence
        let unclosedFence = """
        Intro paragraph.

        ```python
        def foo():
            x = 1

            return x
        """
        XCTAssertEqual(cache.blocks(for: unclosedFence), MarkdownBlockParser.parse(unclosedFence))

        // Rotating > maxStreams distinct streams stays bounded and accurate
        for i in 1...6 {
            let doc = "# Stream \(i)\n\nParagraph for stream \(i)."
            XCTAssertEqual(cache.blocks(for: doc), MarkdownBlockParser.parse(doc))
        }
    }
}
