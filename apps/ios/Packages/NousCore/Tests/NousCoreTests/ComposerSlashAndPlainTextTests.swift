import XCTest
@testable import NousCore

final class ComposerSlashAndPlainTextTests: XCTestCase {
    func testMarkdownPlainTextFormatterStripsSyntaxWhilePreservingStructure() {
        let md = """
        ## Summary of **Core** Changes

        Check [the plan](https://example.com/plan) and `ScrollPosition` with <mark>highlighted</mark> text.

        > [!NOTE]
        > Keep **zero** blank screens during `LazyVStack` jumps.

        - [x] Fix initial anchor
        - [ ] Verify *partial* selection

        | Area | Result |
        | :--- | :---: |
        | Scroll | **Pass** |

        ```swift
        scrollPosition.scrollTo(edge: .bottom)
        ```
        """

        let formatted = MarkdownPlainTextFormatter.format(md)
        XCTAssertTrue(formatted.contains("Summary of Core Changes"))
        XCTAssertFalse(formatted.contains("## "))
        XCTAssertFalse(formatted.contains("**Core**"))
        XCTAssertTrue(formatted.contains("Check the plan and ScrollPosition with highlighted text."))
        XCTAssertTrue(formatted.contains("[NOTE]"))
        XCTAssertTrue(formatted.contains("[✓] Fix initial anchor"))
        XCTAssertTrue(formatted.contains("[ ] Verify partial selection"))
        XCTAssertTrue(formatted.contains("Area  |  Result"))
        XCTAssertTrue(formatted.contains("Scroll  |  Pass"))
        XCTAssertTrue(formatted.contains("scrollPosition.scrollTo(edge: .bottom)"))
        XCTAssertFalse(formatted.contains("```swift"))
    }

    func testUnifiedSlashHubInlineSuggestionsIncludePlanCommandsTemplatesAndSkills() {
        let caps = ProviderNativeCapabilitiesSnapshot(
            provider: "codex-acp",
            source: "live",
            availableCommands: [
                ProviderSlashCommand(name: "plan", description: "Plan mode", tier: .workflow, action: .modeToggle, semanticTags: ["plan"], targetModeId: "plan"),
                ProviderSlashCommand(name: "compact", description: "Compact context", tier: .workflow, action: .immediate, semanticTags: ["compact"]),
                ProviderSlashCommand(name: "audit-security", description: "Security audit", tier: .skill, action: .promptPrefix, semanticTags: ["security"]),
            ],
            availableModes: [
                ProviderMode(id: "default", name: "Default", semantic: .default),
                ProviderMode(id: "plan", name: "Plan", semantic: .plan),
            ],
            currentModeId: "default"
        )

        let templates = [
            PromptTemplateSummary(slug: "code-review", title: "Structured Code Review", description: "Audit branch", category: .review),
            PromptTemplateSummary(slug: "incident-triage", title: "Incident Triage", description: "Inspect errors", category: .ops),
        ]

        // Bare `/` includes /plan once (deduplicated from native commands), native primary commands, and prompt templates
        let bare = UnifiedSlashHubHelper.inlineSuggestions(
            composerText: "/",
            hasActiveNativeCommand: false,
            capabilities: caps,
            templates: templates
        )
        XCTAssertEqual(bare.first, .planMode(isPlanMode: false))
        XCTAssertEqual(bare.filter { if case .planMode = $0 { return true }; return false }.count, 1)
        XCTAssertFalse(bare.contains(where: {
            if case .nativeCommand(let cmd) = $0 { return cmd.name == "plan" }
            return false
        }))
        XCTAssertTrue(bare.contains(.nativeCommand(caps.availableCommands[1])))
        XCTAssertTrue(bare.contains(.promptTemplate(templates[0])))

        // `/pla` matches `/plan`
        let planOnly = UnifiedSlashHubHelper.inlineSuggestions(
            composerText: "/pla",
            hasActiveNativeCommand: false,
            capabilities: caps,
            templates: templates
        )
        XCTAssertEqual(planOnly, [.planMode(isPlanMode: false)])

        // `/review` matches template
        let tplMatch = UnifiedSlashHubHelper.inlineSuggestions(
            composerText: "/review",
            hasActiveNativeCommand: false,
            capabilities: caps,
            templates: templates
        )
        XCTAssertEqual(tplMatch, [.promptTemplate(templates[0])])

        // `/sec` matches CLI skill
        let skillMatch = UnifiedSlashHubHelper.inlineSuggestions(
            composerText: "/sec",
            hasActiveNativeCommand: false,
            capabilities: caps,
            templates: templates
        )
        XCTAssertEqual(skillMatch, [.nativeCommand(caps.availableCommands[2])])

        // Nil capabilities still surfaces matching prompt templates
        let fallbackTemplates = UnifiedSlashHubHelper.inlineSuggestions(
            composerText: "/triage",
            hasActiveNativeCommand: false,
            capabilities: nil,
            templates: templates
        )
        XCTAssertEqual(fallbackTemplates, [.promptTemplate(templates[1])])

        // Space or active native command disables inline suggestions
        XCTAssertTrue(UnifiedSlashHubHelper.inlineSuggestions(
            composerText: "/plan now",
            hasActiveNativeCommand: false,
            capabilities: caps,
            templates: templates
        ).isEmpty)
        XCTAssertTrue(UnifiedSlashHubHelper.inlineSuggestions(
            composerText: "/plan",
            hasActiveNativeCommand: true,
            capabilities: caps,
            templates: templates
        ).isEmpty)

        // includeSkillsWhenEmpty surfaces CLI skills in Slash Hub sheet without breaking default filteredCommands
        XCTAssertTrue(caps.filteredCommands(query: "").skills.isEmpty)
        XCTAssertEqual(
            caps.filteredCommands(query: "", includeSkillsWhenEmpty: true).skills.map(\.name),
            ["audit-security"]
        )
    }
}
