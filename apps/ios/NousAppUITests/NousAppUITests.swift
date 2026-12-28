import XCTest

/// Automated UI verification suite for Nous iOS driven by the `#if DEBUG -nous-showcase` harness.
/// Runs 100% headlessly on iOS Simulator with zero signing requirements and zero external network calls.
@MainActor
final class NousAppUITests: XCTestCase {
    override func setUp() async throws {
        continueAfterFailure = false
    }

    private func launchShowcase(route: String, theme: String = "light", locale: String = "en") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-nous-showcase",
            "-nous-route", route,
            "-nous-theme", theme,
            "-nous-locale", locale,
        ]
        app.launch()
        return app
    }

    // MARK: - 1. First-Run Onboarding & Pairing Sheet

    func testOnboardingScreenDisplaysPrimaryPairingCTAs() {
        let app = launchShowcase(route: "onboarding")

        let scanQrButton = app.buttons["onboarding-scan-qr-button"]
        XCTAssertTrue(scanQrButton.waitForExistence(timeout: 8), "Primary Scan Hub QR CTA should appear on onboarding")

        let manualButton = app.buttons["onboarding-manual-connect-button"]
        XCTAssertTrue(manualButton.exists, "Secondary Paste Link / Manual Connect CTA should appear on onboarding")

        let brandMark = app.descendants(matching: .any)["onboarding-brand-mark"]
        XCTAssertTrue(brandMark.exists || app.staticTexts["Nous"].exists, "PrismFacetMark / Nous branding should appear")

        // Tapping Manual Connect opens QR / Manual Pairing sheet
        manualButton.tap()
        let pairingEditor = app.descendants(matching: .any)["pairing-payload-editor"]
        let pasteButton = app.buttons["pairing-paste-clipboard-button"]
        XCTAssertTrue(
            pairingEditor.waitForExistence(timeout: 6) || pasteButton.waitForExistence(timeout: 2),
            "Tapping Paste Link / Manual Connect should present the Pairing sheet"
        )
    }

    // MARK: - 2. Hard L2 Strict Biometric Guard (Zero allow_session / allow_tree Escape Hatch)

    func testNeedsYouHardL2StrictBiometricGuard() {
        let app = launchShowcase(route: "needsYou")

        let needsYouList = app.descendants(matching: .any)["needs-you-list"]
        XCTAssertTrue(needsYouList.waitForExistence(timeout: 8), "Needs You list should load")

        // Verify Hard L2 card displays command preview, Jump-to-Session, Reject, and Face ID Allow Once
        let rejectButton = app.buttons["approval-reject-appr_hard_01"]
        XCTAssertTrue(rejectButton.waitForExistence(timeout: 6), "Hard L2 card must render Reject button")

        let allowOnceButton = app.buttons["approval-allow-once-appr_hard_01"]
        XCTAssertTrue(allowOnceButton.exists, "Hard L2 card must render Face ID · Allow Once button")

        let viewSessionButton = app.buttons["approval-view-session-appr_hard_01"]
        XCTAssertTrue(viewSessionButton.exists, "Hard L2 card must render Jump-to-Session button")

        let commandPreview = app.descendants(matching: .any)["approval-command-preview-appr_hard_01"]
        XCTAssertTrue(
            commandPreview.exists || app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "rm -rf")).firstMatch.exists,
            "Hard L2 card must render the command preview box"
        )

        // STRICT SECURITY INVARIANT: Hard L2 MUST NEVER expose allow_session or allow_tree buttons
        XCTAssertFalse(
            app.buttons["approval-allow-session-appr_hard_01"].exists,
            "Hard L2 approval MUST NEVER display an Allow Session button"
        )
        XCTAssertFalse(
            app.buttons["approval-allow-tree-appr_hard_01"].exists,
            "Hard L2 approval MUST NEVER display an Allow Task Tree button"
        )
    }

    // MARK: - 3. Sessions Filter Chips & Opening Conversation Detail

    func testSessionsFilterSearchAndOpenConversation() {
        let app = launchShowcase(route: "sessions")

        let sessionsList = app.descendants(matching: .any)["sessions-list"]
        XCTAssertTrue(sessionsList.waitForExistence(timeout: 8), "Sessions list should load")

        let pinnedRunningRow = app.buttons["session-row-sess_showcase_main"]
        XCTAssertTrue(pinnedRunningRow.waitForExistence(timeout: 6), "Pinned running showcase session should be visible")

        // Exercise filter chips (Active -> Bot filter -> All)
        let activeChip = app.buttons["sessions-filter-active"]
        XCTAssertTrue(activeChip.exists, "Active filter chip should exist")
        activeChip.tap()
        XCTAssertTrue(pinnedRunningRow.waitForExistence(timeout: 4), "Running session should remain under Active filter")

        let architectChip = app.buttons["sessions-filter-bot-architect"]
        if architectChip.exists && architectChip.isHittable {
            architectChip.tap()
            XCTAssertTrue(pinnedRunningRow.waitForExistence(timeout: 4), "Architect session should appear under Architect filter")
        }

        let allChip = app.buttons["sessions-filter-all"]
        XCTAssertTrue(allChip.exists, "All filter chip should exist")
        allChip.tap()

        // Open conversation and verify PlanBar, Action Dock, and Composer
        XCTAssertTrue(pinnedRunningRow.waitForExistence(timeout: 5))
        pinnedRunningRow.tap()

        let composerInput = app.descendants(matching: .any)["conversation-composer-input"]
        XCTAssertTrue(composerInput.waitForExistence(timeout: 6), "Conversation composer should appear")

        let planBar = app.descendants(matching: .any)["conversation-plan-bar"]
        XCTAssertTrue(planBar.waitForExistence(timeout: 4), "SessionPlanBar should appear above composer")

        let actionDock = app.descendants(matching: .any)["conversation-action-dock"]
        XCTAssertTrue(actionDock.waitForExistence(timeout: 4), "In-session Action Dock should appear for pending items")
    }

    // MARK: - 4. Conversation Markdown, Grouped Tool Timeline, Thinking & Decision Card

    func testConversationMarkdownToolsAndDecisionCard() {
        // Part A: Conversation top — Thinking Disclosure & Grouped Tool Timeline
        let conversationApp = launchShowcase(route: "conversationTop")

        let scrollView = conversationApp.descendants(matching: .any)["conversation-scroll-view"]
        XCTAssertTrue(scrollView.waitForExistence(timeout: 8), "Conversation scroll view should load")

        let thinkingCard = conversationApp.descendants(matching: .any)["conversation-thinking-card"]
        XCTAssertTrue(thinkingCard.waitForExistence(timeout: 6), "Thinking Disclosure card should render")

        let toolGroup = conversationApp.descendants(matching: .any)["conversation-tool-group"]
        XCTAssertTrue(toolGroup.waitForExistence(timeout: 6), "Grouped Tool Timeline card should render")

        conversationApp.terminate()

        // Part B: Decision Card — Options, Dismiss & Submit
        let decisionApp = launchShowcase(route: "needsYouDecision")

        let optionButton = decisionApp.buttons["decision-option-opt_after_first_unlock"]
        XCTAssertTrue(optionButton.waitForExistence(timeout: 8), "Decision option card should render")

        let dismissButton = decisionApp.buttons["decision-dismiss-dec_cache_policy"]
        XCTAssertTrue(dismissButton.exists, "Decision Dismiss button should exist")

        let submitButton = decisionApp.buttons["decision-submit-dec_cache_policy"]
        XCTAssertTrue(submitButton.exists, "Decision Submit button should exist")
        XCTAssertFalse(submitButton.isEnabled, "Submit button should stay disabled until an option or custom note is chosen")

        optionButton.tap()
        XCTAssertTrue(submitButton.isEnabled, "Selecting a decision option should enable Submit Decision")
    }

    // MARK: - 5. Fleet Overview & Settings (Appearance Picker + Bark E2EE Reveal/Copy)

    func testFleetAndSettingsBarkKeyCopyAndAppearance() {
        let app = launchShowcase(route: "fleet")

        let fleetList = app.descendants(matching: .any)["fleet-list"]
        XCTAssertTrue(fleetList.waitForExistence(timeout: 8), "Fleet list should load")

        XCTAssertTrue(
            app.staticTexts["Architect"].waitForExistence(timeout: 5),
            "Bot card (Architect) should be visible in Fleet"
        )
        XCTAssertTrue(
            app.staticTexts["Verifier"].exists,
            "Bot card (Verifier) should be visible in Fleet"
        )

        // Scroll down to verify Workstreams, Nodes & Settings entry
        var foundSettingsButton = app.buttons["fleet-open-settings-button"].exists
        for _ in 0..<5 where !foundSettingsButton {
            app.swipeUp()
            foundSettingsButton = app.buttons["fleet-open-settings-button"].exists
        }
        XCTAssertTrue(
            app.staticTexts["Mac Studio M4"].exists || app.staticTexts["iOS Calm Precision Overhaul"].exists || foundSettingsButton,
            "Fleet should surface Workstreams, Execution Nodes, and Settings link"
        )
        XCTAssertTrue(foundSettingsButton, "Settings entry button should exist in Fleet")

        // Open Settings sheet
        app.buttons["fleet-open-settings-button"].tap()

        let appearancePicker = app.descendants(matching: .any)["settings-appearance-picker"]
        XCTAssertTrue(appearancePicker.waitForExistence(timeout: 6), "Appearance segmented picker should appear in Settings")

        // Scroll to Bark E2EE section, generate key, verify Reveal & Copy controls
        let generateKeyButton = app.buttons["settings-generate-bark-key-button"]
        for _ in 0..<6 where !generateKeyButton.isHittable {
            app.swipeUp()
        }
        XCTAssertTrue(generateKeyButton.waitForExistence(timeout: 5), "Generate Bark E2EE Key button should exist")
        generateKeyButton.tap()

        let revealKeyButton = app.buttons["settings-reveal-bark-key-button"]
        XCTAssertTrue(revealKeyButton.exists, "Bark E2EE Reveal/Hide key button should exist")

        let copyKeyButton = app.buttons["settings-copy-bark-key-button"]
        XCTAssertTrue(copyKeyButton.waitForExistence(timeout: 4), "Bark E2EE Copy Key button should appear after generating key")
    }

    // MARK: - 6. Session Inspector (Context/Cache Meter & ShareLink) & In-Conversation Search

    func testSessionInspectorAndInConversationSearch() {
        let app = launchShowcase(route: "conversation")

        let scrollView = app.descendants(matching: .any)["conversation-scroll-view"]
        XCTAssertTrue(scrollView.waitForExistence(timeout: 8), "Conversation view should load")

        // Open Session Inspector sheet from top-bar info button
        let inspectorButton = app.buttons["conversation-inspector-button"]
        XCTAssertTrue(inspectorButton.waitForExistence(timeout: 6), "Session Inspector button should appear in top bar")
        inspectorButton.tap()

        let contextMeter = app.descendants(matching: .any)["inspector-context-meter"]
        XCTAssertTrue(contextMeter.waitForExistence(timeout: 6), "Context Window & Token Meter card should render in Session Inspector")

        let usageText = app.staticTexts["inspector-context-usage-text"]
        XCTAssertTrue(usageText.waitForExistence(timeout: 4), "Context usage text should be visible")
        XCTAssertTrue(usageText.label.contains("32%"), "Expected 32% context usage in showcase fixture, got: \(usageText.label)")

        let cachePill = app.descendants(matching: .any)["inspector-cache-hit-pill"]
        XCTAssertTrue(cachePill.exists, "Prompt Cache Hit % pill should appear")

        let shareButton = app.buttons["inspector-share-markdown-button"]
        for _ in 0..<4 where !shareButton.isHittable {
            app.swipeUp()
        }
        XCTAssertTrue(shareButton.waitForExistence(timeout: 4), "Share Transcript as Markdown ShareLink button should exist in Session Inspector")

        let doneButton = app.buttons["inspector-done-button"]
        XCTAssertTrue(doneButton.exists, "Done button should dismiss Session Inspector")
        doneButton.tap()

        // Open In-Conversation Search Bar and step through matches
        let findButton = app.buttons["conversation-find-button"]
        XCTAssertTrue(findButton.waitForExistence(timeout: 6), "In-Conversation Find button should appear in top bar")
        findButton.tap()

        let findBar = app.descendants(matching: .any)["conversation-find-bar"]
        XCTAssertTrue(findBar.waitForExistence(timeout: 5), "Inline Find Bar should appear")

        let findInput = app.textFields["conversation-find-input"]
        XCTAssertTrue(findInput.waitForExistence(timeout: 4), "Find input field should appear")
        findInput.tap()
        findInput.typeText("NousCore")

        let findCount = app.staticTexts["conversation-find-count"]
        XCTAssertTrue(findCount.waitForExistence(timeout: 4), "Match count should appear for matching query")
        XCTAssertEqual(findCount.label, "1 / 2", "Query 'NousCore' should match both user prompt and assistant reply")

        let nextButton = app.buttons["conversation-find-next"]
        XCTAssertTrue(nextButton.isEnabled, "Next match button should be enabled")
        nextButton.tap()
        XCTAssertEqual(findCount.label, "2 / 2", "Tapping Next should advance to match 2 / 2")

        let prevButton = app.buttons["conversation-find-prev"]
        XCTAssertTrue(prevButton.isEnabled, "Previous match button should be enabled")
        prevButton.tap()
        XCTAssertEqual(findCount.label, "1 / 2", "Tapping Previous should step back to match 1 / 2")

        let closeButton = app.buttons["conversation-find-close"]
        XCTAssertTrue(closeButton.exists, "Find bar Done button should exist")
        closeButton.tap()
        XCTAssertFalse(findBar.waitForExistence(timeout: 2), "Tapping Done should dismiss Find Bar")
    }

    // MARK: - 7. Failed-Turn One-Tap Retry & Offline Reconnect Banner

    func testFailedTurnRetryAndOfflineReconnectBanner() {
        // Part A: Failed-turn error row displays Retry Last Turn button
        let errorApp = launchShowcase(route: "conversationError")

        let retryButton = errorApp.buttons["retry-failed-turn-button"]
        XCTAssertTrue(retryButton.waitForExistence(timeout: 8), "Error event row must display Retry Last Turn button")
        XCTAssertTrue(retryButton.isEnabled, "Retry Last Turn button should be enabled when turn is not active")
        retryButton.tap()
        errorApp.terminate()

        // Part B: Offline paired Hub displays non-intrusive Reconnect pill strip below top bar
        let offlineApp = launchShowcase(route: "offline")

        let banner = offlineApp.descendants(matching: .any)["offline-reconnect-banner"]
        XCTAssertTrue(banner.waitForExistence(timeout: 8), "Offline reconnect banner should appear when paired Hub is offline")

        let reconnectButton = offlineApp.buttons["offline-reconnect-button"]
        XCTAssertTrue(reconnectButton.exists, "Reconnect CTA button should appear in offline banner")
        reconnectButton.tap()
        XCTAssertFalse(banner.waitForExistence(timeout: 4), "Tapping Reconnect should dismiss offline banner once connected")
    }
}
