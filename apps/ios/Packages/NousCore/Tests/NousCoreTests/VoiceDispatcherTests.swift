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
}
