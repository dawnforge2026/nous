import Foundation
import XCTest
@testable import NousCore

final class VoiceDispatcherTests: XCTestCase {
    private let bots: [BotSummary] = [
        BotSummary(id: "b1", name: "Builder", slug: "builder"),
        BotSummary(id: "b2", name: "QA Guard", slug: "qa"),
        BotSummary(id: "b3", name: "小助手", slug: "assistant"),
    ]

    private let projects: [ProjectSummary] = [
        ProjectSummary(id: "p1", name: "Nous"),
        ProjectSummary(id: "p2", name: "CloudRelay"),
    ]

    func testContextualHotwordsIncludeBotsSlugsAndProjectsDeduplicated() {
        let hotwords = VoiceHotwordRouter.buildContextualHotwords(bots: bots, projects: projects)
        XCTAssertTrue(hotwords.contains("Builder"))
        XCTAssertTrue(hotwords.contains("QA Guard"))
        XCTAssertTrue(hotwords.contains("qa"))
        XCTAssertTrue(hotwords.contains("小助手"))
        XCTAssertTrue(hotwords.contains("CloudRelay"))
        // Case-insensitive deduplication ("Builder" vs "builder", "Nous" vs extraDomainTerms "Nous")
        let lowerSet = Set(hotwords.map { $0.lowercased() })
        XCTAssertEqual(lowerSet.count, hotwords.count)
    }

    func testBotPrefixRoutingEnglishSlugAndCJK() {
        // 1. English Bot name with comma
        let r1 = VoiceHotwordRouter.route(transcript: "Builder, run the unit tests", bots: bots, defaultBot: bots[2])
        XCTAssertTrue(r1.matchedPrefix)
        XCTAssertEqual(r1.targetBot?.id, "b1")
        XCTAssertEqual(r1.prompt, "run the unit tests")

        // 2. @slug prefix
        let r2 = VoiceHotwordRouter.route(transcript: "@qa verify the E2EE handshake", bots: bots, defaultBot: bots[0])
        XCTAssertTrue(r2.matchedPrefix)
        XCTAssertEqual(r2.targetBot?.id, "b2")
        XCTAssertEqual(r2.prompt, "verify the E2EE handshake")

        // 3. CJK Bot name directly followed by CJK utterance
        let r3 = VoiceHotwordRouter.route(transcript: "小助手帮我总结一下刚才的报错", bots: bots, defaultBot: bots[0])
        XCTAssertTrue(r3.matchedPrefix)
        XCTAssertEqual(r3.targetBot?.id, "b3")
        XCTAssertEqual(r3.prompt, "帮我总结一下刚才的报错")

        // 4. No prefix -> falls back to defaultBot and preserves full transcript
        let r4 = VoiceHotwordRouter.route(transcript: "Check CI status on main", bots: bots, defaultBot: bots[1])
        XCTAssertFalse(r4.matchedPrefix)
        XCTAssertEqual(r4.targetBot?.id, "b2")
        XCTAssertEqual(r4.prompt, "Check CI status on main")

        // 5. ASCII word boundary check ("BuilderBot" must not falsely match "Builder")
        let r5 = VoiceHotwordRouter.route(transcript: "BuilderBot check logs", bots: bots, defaultBot: bots[1])
        XCTAssertFalse(r5.matchedPrefix)
        XCTAssertEqual(r5.targetBot?.id, "b2")
    }

    @MainActor
    func testRecognitionCallbackFencedByListenGeneration() {
        let dispatcher = VoiceDispatcher()
        let gen1 = dispatcher.beginSimulatedListeningForTesting(bots: bots, preferredBot: bots[0])
        XCTAssertTrue(dispatcher.isListening)

        // Active generation updates transcript and routes target Bot
        dispatcher.handleRecognitionUpdate(
            generation: gen1,
            transcript: "Builder, check staging logs",
            error: nil,
            taskMatchesCurrent: true
        )
        XCTAssertEqual(dispatcher.partialTranscript, "Builder, check staging logs")
        XCTAssertEqual(dispatcher.routedResult?.targetBot?.id, "b1")
        XCTAssertEqual(dispatcher.routedResult?.prompt, "check staging logs")

        // Simulate toggling 中文/EN or restarting voice input -> generation advances to gen2
        let gen2 = dispatcher.beginSimulatedListeningForTesting(bots: bots, preferredBot: bots[1])
        XCTAssertNotEqual(gen1, gen2)
        XCTAssertTrue(dispatcher.isListening)
        XCTAssertEqual(dispatcher.partialTranscript, "")

        // Live gen2 receives fresh partial transcript
        dispatcher.handleRecognitionUpdate(
            generation: gen2,
            transcript: "@qa run smoke suite",
            error: nil,
            taskMatchesCurrent: true
        )
        XCTAssertEqual(dispatcher.partialTranscript, "@qa run smoke suite")
        XCTAssertEqual(dispatcher.routedResult?.targetBot?.id, "b2")

        // Delayed stale callback from cancelled gen1 (both transcript AND error) MUST be ignored
        let staleErr = NSError(domain: "kAFAssistantErrorDomain", code: 216, userInfo: [NSLocalizedDescriptionKey: "Request was canceled"])
        dispatcher.handleRecognitionUpdate(
            generation: gen1,
            transcript: "stale text from previous locale",
            error: staleErr,
            taskMatchesCurrent: true
        )
        XCTAssertTrue(dispatcher.isListening, "Stale generation error must NEVER terminate the active session")
        XCTAssertNil(dispatcher.errorMessage, "Stale generation error must NEVER surface as errorMessage")
        XCTAssertEqual(dispatcher.partialTranscript, "@qa run smoke suite", "Stale transcript must NEVER overwrite active transcript")
        XCTAssertEqual(dispatcher.routedResult?.targetBot?.id, "b2")

        // Mismatched task identity on current generation must also be ignored
        dispatcher.handleRecognitionUpdate(
            generation: gen2,
            transcript: "wrong task transcript",
            error: staleErr,
            taskMatchesCurrent: false
        )
        XCTAssertTrue(dispatcher.isListening)
        XCTAssertEqual(dispatcher.partialTranscript, "@qa run smoke suite")
    }

    @MainActor
    func testStopListeningAndFinalizeAcceptsTrailingWordsOnlyForFinalizingGeneration() async {
        let dispatcher = VoiceDispatcher()
        let gen1 = dispatcher.beginSimulatedListeningForTesting(bots: bots, preferredBot: bots[0])
        dispatcher.handleRecognitionUpdate(
            generation: gen1,
            transcript: "Builder, check",
            error: nil,
            taskMatchesCurrent: true
        )

        // Start async finalization grace window (120ms) and feed trailing words mid-window
        let finalizeTask = Task { @MainActor in
            await dispatcher.stopListeningAndFinalize(finalizationGraceMs: 120)
        }
        try? await Task.sleep(nanoseconds: 25_000_000)

        // Stale older generation must be rejected during finalization
        dispatcher.handleRecognitionUpdate(
            generation: gen1 &- 1,
            transcript: "stale prior gen",
            error: nil,
            taskMatchesCurrent: true
        )
        XCTAssertEqual(dispatcher.partialTranscript, "Builder, check")

        // Trailing words from finalizing gen1 ARE accepted, and cancellation errors during grace are ignored
        let cancelErr = NSError(domain: "kAFAssistantErrorDomain", code: 216, userInfo: [NSLocalizedDescriptionKey: "Cancelled"])
        dispatcher.handleRecognitionUpdate(
            generation: gen1,
            transcript: "Builder, check release build",
            error: cancelErr,
            taskMatchesCurrent: true
        )

        let finalized = await finalizeTask.value
        XCTAssertEqual(finalized?.targetBot?.id, "b1")
        XCTAssertEqual(finalized?.prompt, "check release build")
        XCTAssertNil(dispatcher.errorMessage)

        // Once finalization ends, late callbacks for gen1 are ignored
        dispatcher.handleRecognitionUpdate(
            generation: gen1,
            transcript: "too late",
            error: nil,
            taskMatchesCurrent: true
        )
        XCTAssertEqual(dispatcher.partialTranscript, "Builder, check release build")
    }
}
