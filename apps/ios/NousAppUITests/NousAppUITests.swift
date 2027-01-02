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
            "-nous-disable-animations",
            "-nous-route", route,
            "-nous-theme", theme,
            "-nous-locale", locale,
        ]
        app.launch()
        return app
    }

    /// Fast-paths elements already present in the accessibility hierarchy to avoid Xcode's ~1s `waitForExistence` polling delay.
    private func ensureExists(_ element: XCUIElement, timeout: TimeInterval = 5) -> Bool {
        element.exists || element.waitForExistence(timeout: timeout)
    }

    /// Performs a crisp vertical drag covering ~60% of the viewport without overshooting SwiftUI Forms.
    private func scrollDown(_ app: XCUIApplication) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.78))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.22))
        start.press(forDuration: 0.01, thenDragTo: end)
    }

    // MARK: - 1. First-Run Onboarding & Pairing Sheet

    func testOnboardingScreenDisplaysPrimaryPairingCTAs() {
        let app = launchShowcase(route: "onboarding")

        let scanQrButton = app.buttons["onboarding-scan-qr-button"]
        XCTAssertTrue(ensureExists(scanQrButton, timeout: 8), "Primary Scan Hub QR CTA should appear on onboarding")

        let manualButton = app.buttons["onboarding-manual-connect-button"]
        XCTAssertTrue(manualButton.exists, "Secondary Paste Link / Manual Connect CTA should appear on onboarding")

        let brandMark = app.descendants(matching: .any)["onboarding-brand-mark"]
        XCTAssertTrue(brandMark.exists || app.staticTexts["Nous"].exists, "PrismFacetMark / Nous branding should appear")

        manualButton.tap()
        let pairingEditor = app.descendants(matching: .any)["pairing-payload-editor"]
        let pasteButton = app.buttons["pairing-paste-clipboard-button"]
        XCTAssertTrue(
            ensureExists(pairingEditor, timeout: 5) || ensureExists(pasteButton, timeout: 2),
            "Tapping Paste Link / Manual Connect should present the Pairing sheet"
        )
    }

    // MARK: - 2. Hard L2 Strict Biometric Guard & Decision Card

    func testNeedsYouHardL2GuardAndDecisionCard() {
        let app = launchShowcase(route: "needsYou")

        let needsYouList = app.descendants(matching: .any)["needs-you-list"]
        XCTAssertTrue(ensureExists(needsYouList, timeout: 8), "Needs You list should load")

        // Verify Hard L2 card displays command preview, Jump-to-Session, Reject, and Face ID Allow Once
        let rejectButton = app.buttons["approval-reject-appr_hard_01"]
        XCTAssertTrue(ensureExists(rejectButton, timeout: 5), "Hard L2 card must render Reject button")

        let allowOnceButton = app.buttons["approval-allow-once-appr_hard_01"]
        XCTAssertTrue(allowOnceButton.exists, "Hard L2 card must render Face ID · Allow Once button")

        let viewSessionButton = app.buttons["approval-view-session-appr_hard_01"]
        XCTAssertTrue(viewSessionButton.exists, "Hard L2 card must render Jump-to-Session button")

        let commandPreview = app.descendants(matching: .any)["approval-command-preview-appr_hard_01"]
        XCTAssertTrue(
            commandPreview.exists || app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "rm -rf")).firstMatch.exists,
            "Hard L2 card must render the command preview box"
        )

        // STRICT SECURITY INVARIANT: Non-cacheable redline MUST NEVER expose allow_session or allow_tree buttons
        XCTAssertFalse(
            app.buttons["approval-allow-session-appr_hard_01"].exists,
            "Non-cacheable redline confirmation MUST NEVER display an Allow This Session button"
        )
        XCTAssertFalse(
            app.buttons["approval-allow-tree-appr_hard_01"].exists,
            "Non-cacheable redline confirmation MUST NEVER display an Allow Task Tree button"
        )
        XCTAssertFalse(
            app.buttons["approval-allow-tree-appr_soft_02"].exists,
            "Simplified approval card MUST NEVER display an obsolete Allow Task Tree button"
        )

        // Scroll down to Decision Card on the same Needs You list
        let optionButton = app.buttons["decision-option-opt_after_first_unlock"]
        for _ in 0..<7 where !optionButton.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(optionButton, timeout: 4), "Decision option card should render")

        let dismissButton = app.buttons["decision-dismiss-dec_cache_policy"]
        for _ in 0..<2 where !dismissButton.exists {
            scrollDown(app)
        }
        XCTAssertTrue(dismissButton.exists, "Decision Dismiss button should exist")

        let submitButton = app.buttons["decision-submit-dec_cache_policy"]
        XCTAssertTrue(submitButton.exists, "Decision Submit button should exist")
        XCTAssertFalse(submitButton.isEnabled, "Submit button should stay disabled until an option or custom note is chosen")

        optionButton.tap()
        XCTAssertTrue(submitButton.isEnabled, "Selecting a decision option should enable Submit Decision")
    }

    // MARK: - 3. Conversation Top: Thinking Disclosure & Grouped Tool Timeline

    func testConversationThinkingAndGroupedToolTimeline() {
        let app = launchShowcase(route: "conversationTop")

        let scrollView = app.descendants(matching: .any)["conversation-scroll-view"]
        XCTAssertTrue(ensureExists(scrollView, timeout: 8), "Conversation scroll view should load")

        let thinkingCard = app.descendants(matching: .any)["conversation-thinking-card"]
        XCTAssertTrue(ensureExists(thinkingCard, timeout: 4), "Thinking Disclosure card should render")

        let toolGroup = app.descendants(matching: .any)["conversation-tool-group"]
        XCTAssertTrue(ensureExists(toolGroup, timeout: 4), "Grouped Tool Timeline card should render")
    }

    // MARK: - 4. Sessions Filters, Conversation Detail, Session Inspector & In-Chat Search

    func testSessionsConversationInspectorAndSearch() {
        let app = launchShowcase(route: "sessions")

        let sessionsList = app.descendants(matching: .any)["sessions-list"]
        XCTAssertTrue(ensureExists(sessionsList, timeout: 8), "Sessions list should load")

        let pinnedRunningRow = app.buttons["session-row-sess_showcase_main"]
        XCTAssertTrue(ensureExists(pinnedRunningRow, timeout: 5), "Pinned running showcase session should be visible")

        let activeChip = app.buttons["sessions-filter-active"]
        XCTAssertTrue(activeChip.exists, "Active filter chip should exist")
        activeChip.tap()
        XCTAssertTrue(ensureExists(pinnedRunningRow, timeout: 4), "Running session should remain under Active filter")

        pinnedRunningRow.tap()

        let composerInput = app.descendants(matching: .any)["conversation-composer-input"]
        XCTAssertTrue(ensureExists(composerInput, timeout: 5), "Conversation composer should appear")

        let planBar = app.descendants(matching: .any)["conversation-plan-bar"]
        XCTAssertTrue(ensureExists(planBar, timeout: 3), "SessionPlanBar should appear above composer")

        let actionDock = app.descendants(matching: .any)["conversation-action-dock"]
        XCTAssertTrue(ensureExists(actionDock, timeout: 3), "In-session Action Dock should appear for pending items")

        // Open Session Inspector sheet from top-bar info button
        let inspectorButton = app.buttons["conversation-inspector-button"]
        XCTAssertTrue(ensureExists(inspectorButton, timeout: 4), "Session Inspector button should appear in top bar")
        inspectorButton.tap()

        let contextMeter = app.descendants(matching: .any)["inspector-context-meter"]
        XCTAssertTrue(ensureExists(contextMeter, timeout: 4), "Context Window & Token Meter card should render in Session Inspector")

        let usageText = app.staticTexts["inspector-context-usage-text"]
        XCTAssertTrue(ensureExists(usageText, timeout: 3), "Context usage text should be visible")
        XCTAssertTrue(usageText.label.contains("32%"), "Expected 32% context usage in showcase fixture, got: \(usageText.label)")

        let cachePill = app.descendants(matching: .any)["inspector-cache-hit-pill"]
        XCTAssertTrue(cachePill.exists, "Prompt Cache Hit % pill should appear")

        let shareButton = app.buttons["inspector-share-markdown-button"]
        for _ in 0..<3 where !shareButton.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(shareButton, timeout: 3), "Share Transcript as Markdown ShareLink button should exist")

        let doneButton = app.buttons["inspector-done-button"]
        XCTAssertTrue(doneButton.exists, "Done button should dismiss Session Inspector")
        doneButton.tap()

        // Open In-Conversation Search Bar and step through matches
        let findButton = app.buttons["conversation-find-button"]
        XCTAssertTrue(ensureExists(findButton, timeout: 4), "In-Conversation Find button should appear in top bar")
        findButton.tap()

        let findBar = app.descendants(matching: .any)["conversation-find-bar"]
        XCTAssertTrue(ensureExists(findBar, timeout: 4), "Inline Find Bar should appear")

        let findInput = app.textFields["conversation-find-input"]
        XCTAssertTrue(ensureExists(findInput, timeout: 3), "Find input field should appear")
        findInput.tap()
        findInput.typeText("Nous")

        let findCount = app.staticTexts["conversation-find-count"]
        XCTAssertTrue(ensureExists(findCount, timeout: 3), "Match count should appear for matching query")
        XCTAssertEqual(findCount.label, "1 / 2", "Query 'Nous' should match both user prompt and assistant reply")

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
        XCTAssertFalse(findBar.exists, "Tapping Done should dismiss Find Bar")
    }

    // MARK: - 5. Failed-Turn One-Tap Retry & Offline Reconnect Banner

    func testFailedTurnRetryAndOfflineReconnectBanner() {
        let errorApp = launchShowcase(route: "conversationError")

        let retryButton = errorApp.buttons["retry-failed-turn-button"]
        XCTAssertTrue(ensureExists(retryButton, timeout: 8), "Error event row must display Retry Last Turn button")
        XCTAssertTrue(retryButton.isEnabled, "Retry Last Turn button should be enabled when turn is not active")
        retryButton.tap()
        errorApp.terminate()

        let offlineApp = launchShowcase(route: "offline")

        let banner = offlineApp.descendants(matching: .any)["offline-reconnect-banner"]
        XCTAssertTrue(ensureExists(banner, timeout: 8), "Offline reconnect banner should appear when paired Hub is offline")

        let reconnectButton = offlineApp.buttons["offline-reconnect-button"]
        XCTAssertTrue(reconnectButton.exists, "Reconnect CTA button should appear in offline banner")
        reconnectButton.tap()
        XCTAssertFalse(banner.exists, "Tapping Reconnect should dismiss offline banner once connected")
    }

    // MARK: - 6. Workstream Detail Docs Reader, Cron Creator & Settings (Bark, Quiet Hours, Device Revoke)

    func testWorkstreamDocsCronCreatorAndSettingsQuietHoursRevoke() {
        // Part A: Workstream Detail — Brief/Docs switching, ShareLink & Linked Sessions
        let app = launchShowcase(route: "workstreamDetail")

        let detailView = app.descendants(matching: .any)["workstream-detail-view"]
        XCTAssertTrue(ensureExists(detailView, timeout: 8), "WorkstreamDetailView should appear for workstreamDetail route")

        let briefPill = app.buttons["workstream-doc-pill-brief"]
        XCTAssertTrue(ensureExists(briefPill, timeout: 4), "Brief pill should appear")

        let shareButton = app.buttons["workstream-share-doc-button"]
        XCTAssertTrue(shareButton.exists, "Native ShareLink button should appear in doc reader")

        let prdPill = app.buttons["workstream-doc-pill-prd"]
        XCTAssertTrue(ensureExists(prdPill, timeout: 3), "prd.md doc pill should appear")
        prdPill.tap()

        let activeDocTitle = app.staticTexts["workstream-active-doc-title"]
        XCTAssertTrue(ensureExists(activeDocTitle, timeout: 3), "Active doc title should exist")
        XCTAssertEqual(activeDocTitle.label, "Product Requirements", "Tapping prd.md should display Product Requirements doc")

        let designPill = app.buttons["workstream-doc-pill-design"]
        XCTAssertTrue(designPill.exists, "design.md doc pill should appear")
        designPill.tap()
        XCTAssertEqual(activeDocTitle.label, "Transport & UI Architecture", "Tapping design.md should display Architecture doc")

        let segmentPicker = app.segmentedControls["workstream-segment-picker"]
        XCTAssertTrue(segmentPicker.exists, "Workstream Brief/Sessions segmented control should exist")
        segmentPicker.buttons.element(boundBy: 1).tap()

        let linkedSessionRow = app.buttons["workstream-session-row-sess_showcase_main"]
        XCTAssertTrue(ensureExists(linkedSessionRow, timeout: 3), "Linked showcase session should appear in Workstream Sessions tab")

        // Part B: Navigate back to Fleet, verify Bots & open CronEditorSheetView via '+' button
        app.navigationBars.buttons.element(boundBy: 0).tap()

        XCTAssertTrue(ensureExists(app.staticTexts["Architect"], timeout: 4), "Bot card (Architect) should be visible in Fleet")

        let addCronButton = app.buttons["fleet-add-cron-button"]
        for _ in 0..<4 where !addCronButton.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(addCronButton, timeout: 3), "Add Cron/Wakeup + button should appear in Fleet")
        addCronButton.tap()

        let cronSheet = app.descendants(matching: .any)["cron-editor-sheet"]
        XCTAssertTrue(ensureExists(cronSheet, timeout: 4), "CronEditorSheetView should present when tapping +")

        let preset1h = app.buttons["cron-preset-1h"]
        XCTAssertTrue(ensureExists(preset1h, timeout: 3), "+1h wakeup preset should appear in One-Shot mode")
        preset1h.tap()

        let modePicker = app.segmentedControls["cron-editor-mode-picker"]
        XCTAssertTrue(modePicker.exists, "Mode segmented picker should appear")
        modePicker.buttons.element(boundBy: 1).tap()

        let dailyPreset = app.buttons["cron-preset-daily"]
        XCTAssertTrue(ensureExists(dailyPreset, timeout: 3), "Daily 09:00 preset should appear in Recurring mode")
        dailyPreset.tap()

        // Expand Advanced Cron disclosure to verify raw expression field
        let advancedDisclosure = app.buttons["cron-advanced-disclosure"]
        let advancedText = app.staticTexts["Advanced Cron"]
        if !app.textFields["cron-editor-expr-field"].exists {
            if advancedDisclosure.exists && advancedDisclosure.isHittable {
                advancedDisclosure.tap()
            } else if advancedText.exists {
                advancedText.tap()
            }
        }

        let exprField = app.textFields["cron-editor-expr-field"]
        XCTAssertTrue(ensureExists(exprField, timeout: 3), "Cron expression field should exist inside Advanced Cron disclosure")
        XCTAssertEqual(exprField.value as? String, "0 9 * * *", "Selecting Daily 09:00 preset should fill '0 9 * * *'")

        let titleField = app.textFields["cron-editor-title-field"]
        for _ in 0..<3 where !titleField.exists {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(titleField, timeout: 3), "Schedule title field should appear")

        let promptField = app.textFields["cron-editor-prompt-field"].exists
            ? app.textFields["cron-editor-prompt-field"]
            : app.textViews["cron-editor-prompt-field"]
        for _ in 0..<3 where !promptField.exists {
            scrollDown(app)
        }
        XCTAssertTrue(
            app.textFields["cron-editor-prompt-field"].exists || app.textViews["cron-editor-prompt-field"].exists,
            "Prompt field should appear"
        )
        XCTAssertFalse(app.buttons["cron-editor-submit-button"].isEnabled, "Create button should stay disabled until title & prompt are filled")

        app.buttons["cron-editor-cancel-button"].tap()

        // Part C: Open Settings from Fleet toolbar (duplicate bottom Hub & Security row removed) & verify Appearance, Bark E2EE, Quiet Hours & Paired Device Revoke
        let settingsButton = app.buttons["fleet-toolbar-settings-button"]
        XCTAssertTrue(ensureExists(settingsButton, timeout: 4), "Toolbar Settings entry button should exist in Fleet")
        settingsButton.tap()

        let appearancePicker = app.descendants(matching: .any)["settings-appearance-picker"]
        XCTAssertTrue(ensureExists(appearancePicker, timeout: 4), "Appearance segmented picker should appear in Settings")

        // Drill into Notifications -> Self-Hosted Bark Push sub-view
        let notificationsRow = app.buttons["settings-notifications-row"]
        XCTAssertTrue(ensureExists(notificationsRow, timeout: 4), "Notifications drill-down row should appear in Settings")
        notificationsRow.tap()

        let barkRow = app.buttons["settings-bark-status-row"]
        XCTAssertTrue(ensureExists(barkRow, timeout: 4), "Self-Hosted Bark Push NavigationLink row should appear in Notifications")
        barkRow.tap()

        // Expand AES-256-CBC Encryption DisclosureGroup and verify 32-char Key Generation, Reveal, Copy & Clear
        let encryptionToggle = app.buttons["settings-bark-encryption-disclosure"]
        let encryptionLabel = app.staticTexts["End-to-End Encryption (AES-256-CBC)"]
        for _ in 0..<4 where !encryptionToggle.isHittable && !encryptionLabel.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(
            ensureExists(encryptionToggle, timeout: 4) || ensureExists(encryptionLabel, timeout: 2),
            "Bark E2EE DisclosureGroup should appear"
        )
        if !app.buttons["settings-generate-bark-key-button"].exists {
            if encryptionToggle.exists && encryptionToggle.isHittable {
                encryptionToggle.tap()
            } else {
                encryptionLabel.tap()
            }
        }

        let generateKeyButton = app.buttons["settings-generate-bark-key-button"]
        for _ in 0..<3 where !generateKeyButton.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(generateKeyButton, timeout: 3), "Generate Bark E2EE Key button should exist")
        generateKeyButton.tap()

        XCTAssertTrue(app.buttons["settings-reveal-bark-key-button"].exists, "Bark E2EE Reveal/Hide key button should exist")
        XCTAssertTrue(ensureExists(app.buttons["settings-copy-bark-key-button"], timeout: 3), "Bark E2EE Copy Key button should appear")
        XCTAssertTrue(app.buttons["settings-clear-bark-key-button"].exists, "Bark E2EE Clear Key button should appear")

        let quietHoursToggle = app.switches["settings-quiet-hours-toggle"]
        for _ in 0..<5 where !quietHoursToggle.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(quietHoursToggle, timeout: 3), "Quiet Hours DND toggle should appear in Settings Push section")
        if quietHoursToggle.switches.firstMatch.exists {
            quietHoursToggle.switches.firstMatch.tap()
        } else {
            quietHoursToggle.tap()
        }

        let bypassToggle = app.switches["settings-quiet-hours-bypass-l2"]
        for _ in 0..<3 where !bypassToggle.exists {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(bypassToggle, timeout: 3), "Hard L2 bypass DND toggle should appear when Quiet Hours is enabled")

        // Navigate back from Bark (triggering unsaved-changes guard -> Discard) -> Notifications -> Settings -> Security & Approvals
        let unsavedBack = app.buttons["settings-bark-unsaved-back-button"]
        if unsavedBack.exists {
            unsavedBack.tap()
            let discardBtn = app.buttons["Discard Changes"]
            XCTAssertTrue(ensureExists(discardBtn, timeout: 4), "Unsaved changes guard should prompt Discard Changes")
            discardBtn.tap()
        } else {
            app.navigationBars.buttons.element(boundBy: 0).tap()
        }
        // Back from Notifications to root Settings
        app.navigationBars.buttons.element(boundBy: 0).tap()

        let securityRow = app.buttons["settings-security-approvals-row"]
        XCTAssertTrue(ensureExists(securityRow, timeout: 4), "Security & Approvals drill-down row should appear in Settings")
        securityRow.tap()

        let revokeOtherButton = app.buttons["settings-revoke-device-dev_ipad_studio"]
        for _ in 0..<4 where !revokeOtherButton.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(revokeOtherButton, timeout: 3), "Other paired device should display Revoke button")
        XCTAssertFalse(
            app.buttons["settings-revoke-device-dev_ios_studio_01"].exists,
            "Current device ('This Device') must NOT display a Revoke button"
        )
    }

    // MARK: - 7. Hub Switcher 1-Tap Menu & Sheet Chaining (iOS 26/27 Dismissal -> Next Sheet)

    func testHubSwitcherChainsToSettingsAndPairSheets() {
        let app = launchShowcase(route: "sessions")

        let hubCapsule = app.buttons["hub-switcher-capsule"]
        XCTAssertTrue(ensureExists(hubCapsule, timeout: 8), "Top Hub Switcher capsule should appear")
        hubCapsule.tap()

        // Multi-Hub showcase opens native 1-tap Hub Switcher Menu: open Manage Hubs… -> HubSwitcherSheet
        let manageHubsMenuBtn = app.buttons["hub-switcher-manage-hubs"].waitForExistence(timeout: 2)
            ? app.buttons["hub-switcher-manage-hubs"]
            : app.buttons["Manage Hubs…"]
        if manageHubsMenuBtn.exists {
            manageHubsMenuBtn.tap()
        }

        let settingsRow = app.buttons["hub-switcher-settings"]
        XCTAssertTrue(ensureExists(settingsRow, timeout: 5), "Hub & Security Settings row should appear in HubSwitcherSheet")
        settingsRow.tap()

        let appearancePicker = app.descendants(matching: .any)["settings-appearance-picker"]
        XCTAssertTrue(
            ensureExists(appearancePicker, timeout: 6),
            "Chaining from HubSwitcherSheet -> Settings must reliably present SettingsSheetView on iOS 26/27"
        )

        let doneButton = app.navigationBars.buttons["Done"]
        XCTAssertTrue(ensureExists(doneButton, timeout: 4), "Settings Done button should exist")
        doneButton.tap()

        XCTAssertTrue(ensureExists(hubCapsule, timeout: 5), "Hub Switcher capsule should be reachable after dismissing Settings")
        hubCapsule.tap()

        let manageHubsMenuBtn2 = app.buttons["hub-switcher-manage-hubs"].waitForExistence(timeout: 2)
            ? app.buttons["hub-switcher-manage-hubs"]
            : app.buttons["Manage Hubs…"]
        if manageHubsMenuBtn2.exists {
            manageHubsMenuBtn2.tap()
        }

        let pairRow = app.buttons["hub-switcher-pair-new"]
        XCTAssertTrue(ensureExists(pairRow, timeout: 5), "Pair New Hub row should appear in HubSwitcherSheet")
        pairRow.tap()

        let pairingEditor = app.descendants(matching: .any)["pairing-payload-editor"]
        let pasteButton = app.buttons["pairing-paste-clipboard-button"]
        XCTAssertTrue(
            ensureExists(pairingEditor, timeout: 6) || ensureExists(pasteButton, timeout: 3),
            "Chaining from HubSwitcherSheet -> Pair New Hub must reliably present QRScannerSheetView on iOS 26/27"
        )
    }

    // MARK: - 8. Mobile File & Markdown Previewer (Link Tap, Callouts, TOC Outline, Raw/Rendered Toggle & Workspace Browser)

    func testFilePreviewMarkdownReaderTocRawToggleAndWorkspaceBrowser() {
        let app = launchShowcase(route: "conversation")

        let scrollView = app.descendants(matching: .any)["conversation-scroll-view"]
        XCTAssertTrue(ensureExists(scrollView, timeout: 8), "Conversation scroll view should load")

        // Tap the clickable Markdown file link `[reader_plan.md](file:///workspace/nous/docs/reader_plan.md)`
        let docLink = app.links["reader_plan.md"]
        for _ in 0..<4 where !docLink.exists || !docLink.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(docLink, timeout: 5), "Clickable reader_plan.md link should appear in conversation Markdown")
        docLink.tap()

        // Verify FilePreviewSheetView presents and renders Markdown Reader + GitHub Callout
        let previewSheet = app.descendants(matching: .any)["file-preview-sheet"]
        XCTAssertTrue(ensureExists(previewSheet, timeout: 5), "Tapping .md link should present FilePreviewSheetView")

        let markdownReader = app.descendants(matching: .any)["file-preview-markdown-reader"]
        XCTAssertTrue(ensureExists(markdownReader, timeout: 4), "Rendered Markdown reader surface should appear")

        let titleText = app.staticTexts["file-preview-title"]
        XCTAssertTrue(ensureExists(titleText, timeout: 3), "Nav bar should display document filename")
        XCTAssertEqual(titleText.label, "reader_plan.md")

        let noteCallout = app.descendants(matching: .any)["markdown-callout-note"]
        XCTAssertTrue(ensureExists(noteCallout, timeout: 4), "GitHub Alert [!NOTE] callout card should render")

        // Open Document Outline (TOC) sheet and tap a heading
        let tocButton = app.buttons["file-preview-toc-button"]
        XCTAssertTrue(ensureExists(tocButton, timeout: 4), "Outline / TOC button should appear for multi-heading Markdown docs")
        tocButton.tap()

        let tocSheet = app.descendants(matching: .any)["file-preview-toc-sheet"]
        XCTAssertTrue(ensureExists(tocSheet, timeout: 4), "Document Outline sheet should present")

        let tocHeading = app.buttons.matching(
            NSPredicate(
                format: "identifier BEGINSWITH 'file-preview-toc-item-' AND label CONTAINS %@",
                "Code & Security Invariants"
            )
        ).firstMatch
        XCTAssertTrue(ensureExists(tocHeading, timeout: 4), "Outline sheet should list Markdown headings")
        tocHeading.tap()
        XCTAssertTrue(
            tocSheet.waitForNonExistence(timeout: 4),
            "Tapping a heading in TOC should dismiss outline and scroll to section"
        )

        // Toggle Raw Source via More menu -> verify virtualized line-numbered code viewer
        let moreMenu = app.buttons["file-preview-more-menu"]
        XCTAssertTrue(ensureExists(moreMenu, timeout: 4), "More actions menu should appear in FilePreviewSheetView")
        moreMenu.tap()

        let toggleRawById = app.buttons["file-preview-toggle-raw-button"]
        let toggleRawByLabel = app.buttons["Raw Source"]
        let toggleRawButton = toggleRawById.waitForExistence(timeout: 2) ? toggleRawById : toggleRawByLabel
        XCTAssertTrue(ensureExists(toggleRawButton, timeout: 3), "Raw Source toggle should appear in More menu")
        toggleRawButton.tap()

        let codeReader = app.descendants(matching: .any)["file-preview-code-reader"]
        XCTAssertTrue(ensureExists(codeReader, timeout: 4), "Switching to Raw Source should show line-numbered code viewer")

        // Switch back to Rendered Markdown view
        let backToRendered = app.buttons["file-preview-back-to-rendered-button"]
        XCTAssertTrue(ensureExists(backToRendered, timeout: 3), "Rendered quick pill should appear in Markdown raw view")
        backToRendered.tap()
        XCTAssertTrue(ensureExists(markdownReader, timeout: 4), "Tapping Rendered should return to Markdown reading surface")

        // Dismiss FilePreviewSheetView
        let doneButton = app.buttons["file-preview-done-button"]
        XCTAssertTrue(doneButton.exists, "Done button should dismiss FilePreviewSheetView")
        doneButton.tap()

        // Bonus: Verify Session Inspector -> Browse Workspace Files -> .md Docs Only filter -> open file
        let inspectorButton = app.buttons["conversation-inspector-button"]
        XCTAssertTrue(ensureExists(inspectorButton, timeout: 4), "Session Inspector button should be visible")
        inspectorButton.tap()

        let browseFilesButton = app.buttons["inspector-browse-files-button"]
        for _ in 0..<3 where !browseFilesButton.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(browseFilesButton, timeout: 4), "Browse Workspace Files row should appear in Session Inspector")
        browseFilesButton.tap()

        let browserView = app.descendants(matching: .any)["workspace-files-browser-view"]
        XCTAssertTrue(ensureExists(browserView, timeout: 4), "WorkspaceFilesBrowserView should push cleanly")

        let mdFilter = app.buttons["workspace-files-md-filter"]
        XCTAssertTrue(ensureExists(mdFilter, timeout: 3), ".md Docs Only quick filter chip should appear")
        mdFilter.tap()

        let readmeRow = app.buttons["workspace-file-row-README.md"]
        XCTAssertTrue(ensureExists(readmeRow, timeout: 4), "README.md should remain visible under .md filter")
        XCTAssertFalse(app.buttons["workspace-file-row-package.json"].exists, "Non-markdown package.json should be hidden under .md filter")

        readmeRow.tap()
        XCTAssertTrue(ensureExists(markdownReader, timeout: 5), "Tapping README.md in Workspace Browser should open FilePreviewSheetView")
    }

    // MARK: - 9. Offline Mermaid Diagram Rendering, Source Toggle, Fallback & Lightbox

    func testMermaidDiagramRenderingToggleAndLightbox() {
        let app = launchShowcase(route: "mermaidShowcase", theme: "light", locale: "zh-Hans")

        let scrollView = app.descendants(matching: .any)["conversation-scroll-view"]
        XCTAssertTrue(ensureExists(scrollView, timeout: 8), "Conversation scroll view should load")

        // Wait for offline WKWebView Mermaid renderer to produce a verified non-blank UIImage
        let renderedImage = app.descendants(matching: .any)["mermaid-diagram-image"].firstMatch
        XCTAssertTrue(
            ensureExists(renderedImage, timeout: 15),
            "Mermaid diagram should render into a verified non-blank image on Simulator"
        )

        // Toggle Diagram -> Source -> Diagram
        let sourceTab = app.buttons["mermaid-tab-source"].firstMatch
        XCTAssertTrue(ensureExists(sourceTab, timeout: 4), "Source toggle tab should appear on rendered Mermaid card")
        sourceTab.tap()

        let sourceView = app.descendants(matching: .any)["mermaid-source-view"].firstMatch
        XCTAssertTrue(ensureExists(sourceView, timeout: 4), "Tapping Source tab should display Mermaid source code")

        let diagramTab = app.buttons["mermaid-tab-diagram"].firstMatch
        XCTAssertTrue(ensureExists(diagramTab, timeout: 4), "Diagram toggle tab should remain visible")
        diagramTab.tap()
        XCTAssertTrue(ensureExists(renderedImage, timeout: 4), "Tapping Diagram tab should restore rendered diagram image")

        // Open Fullscreen Lightbox and verify Done dismissal
        let fullscreenBtn = app.buttons["mermaid-btn-fullscreen"].firstMatch
        XCTAssertTrue(ensureExists(fullscreenBtn, timeout: 4), "Fullscreen Lightbox button should appear")
        fullscreenBtn.tap()

        let lightboxDone = app.buttons["mermaid-lightbox-done"]
        XCTAssertTrue(ensureExists(lightboxDone, timeout: 6), "MermaidDiagramLightboxSheet should present with Done button")
        lightboxDone.tap()
        XCTAssertTrue(lightboxDone.waitForNonExistence(timeout: 4), "Tapping Done should dismiss Lightbox")
    }

    // MARK: - 10. Plan A: Inline SVG, Workspace .svg File Preview & Sandboxed Inline Visual Parity

    func testSvgAndInlineVisualParityOnIos() {
        let app = launchShowcase(route: "visualsShowcase", theme: "light", locale: "zh-Hans")

        let scrollView = app.descendants(matching: .any)["conversation-scroll-view"]
        XCTAssertTrue(ensureExists(scrollView, timeout: 8), "Conversation scroll view should load")

        // 1. Verify inline SVG renders cleanly into verified Retina image
        let svgImage = app.descendants(matching: .any)["svg-diagram-image"].firstMatch
        XCTAssertTrue(ensureExists(svgImage, timeout: 15), "Inline SVG should rasterize into a non-blank image")

        // Toggle Source -> Preview
        let svgSourceTab = app.buttons["svg-tab-source"].firstMatch
        XCTAssertTrue(ensureExists(svgSourceTab, timeout: 4), "SVG Source tab should appear")
        svgSourceTab.tap()
        XCTAssertTrue(ensureExists(app.descendants(matching: .any)["svg-source-view"].firstMatch, timeout: 4), "SVG source view should display")

        let svgPreviewTab = app.buttons["svg-tab-preview"].firstMatch
        svgPreviewTab.tap()
        XCTAssertTrue(ensureExists(svgImage, timeout: 4), "SVG preview image should return")

        // Open SVG Fullscreen Lightbox and dismiss
        let svgFullscreen = app.buttons["svg-btn-fullscreen"].firstMatch
        svgFullscreen.tap()
        let svgLightboxDone = app.buttons["svg-lightbox-done"]
        XCTAssertTrue(ensureExists(svgLightboxDone, timeout: 5), "SVG Lightbox should present")
        svgLightboxDone.tap()
        XCTAssertTrue(svgLightboxDone.waitForNonExistence(timeout: 4), "SVG Lightbox should dismiss")

        // 2. Verify Sandboxed Inline Visual card + Fullscreen sheet
        let visualCard = app.descendants(matching: .any)["inline-visual-card"].firstMatch
        for _ in 0..<3 where !visualCard.exists {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(visualCard, timeout: 6), "Sandboxed InlineVisualCardView should render")

        let visualFullscreen = app.buttons["inline-visual-btn-fullscreen"].firstMatch
        for _ in 0..<2 where !visualFullscreen.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(visualFullscreen, timeout: 4), "Inline Visual fullscreen button should appear")
        visualFullscreen.tap()
        let visualLightboxDone = app.buttons["inline-visual-lightbox-done"]
        XCTAssertTrue(ensureExists(visualLightboxDone, timeout: 5), "Inline Visual fullscreen sheet should present")
        visualLightboxDone.tap()
        XCTAssertTrue(visualLightboxDone.waitForNonExistence(timeout: 4), "Inline Visual fullscreen sheet should dismiss")

        // 3. Scroll back up and open workspace `.svg` file preview (`diagram.svg`)
        let svgLink = app.links["diagram.svg"]
        for _ in 0..<3 where !svgLink.exists || !svgLink.isHittable {
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.80))
            start.press(forDuration: 0.01, thenDragTo: end)
        }
        XCTAssertTrue(ensureExists(svgLink, timeout: 5), "Clickable diagram.svg link should appear")
        svgLink.tap()

        let fileSvgImage = app.descendants(matching: .any)["file-preview-svg-image"]
        XCTAssertTrue(ensureExists(fileSvgImage, timeout: 12), "Workspace .svg file should render cleanly in FilePreviewSheetView (not Unable to load image)")

        let previewDone = app.buttons["file-preview-done-button"]
        XCTAssertTrue(ensureExists(previewDone, timeout: 4), "Done button should appear in FilePreviewSheetView")
        previewDone.tap()
    }

    // MARK: - 11. iOS Power-User Parity Pack (Diff, Checkpoints, Side Chat & Fleet Quota)

    func testPowerUserParityDiffSideChatAndFleetQuota() {
        // 1. Conversation -> Side Chat Sheet & Session Inspector -> Changes / Diff & Checkpoints
        let app = launchShowcase(route: "conversation")

        let sideChatButton = app.buttons["conversation-sidechat-button"]
        XCTAssertTrue(ensureExists(sideChatButton, timeout: 8), "Side Chat toolbar button should appear")
        sideChatButton.tap()

        let sideChatSheet = app.descendants(matching: .any)["sidechat-sheet"]
        XCTAssertTrue(ensureExists(sideChatSheet, timeout: 5), "SideChatSheetView should present")
        XCTAssertTrue(ensureExists(app.buttons["sidechat-new-tab"], timeout: 3), "New Side Chat tab should appear")

        let insertBtn = app.buttons["sidechat-insert-main-button"].firstMatch
        if ensureExists(insertBtn, timeout: 4) {
            insertBtn.tap()
        } else {
            app.buttons["sidechat-done-button"].tap()
        }
        XCTAssertTrue(sideChatSheet.waitForNonExistence(timeout: 4), "SideChatSheetView should dismiss cleanly")

        // Open Session Inspector -> Changes / Diff
        let inspectorButton = app.buttons["conversation-inspector-button"]
        XCTAssertTrue(ensureExists(inspectorButton, timeout: 4), "Session Inspector button should appear")
        inspectorButton.tap()

        let diffRowButton = app.buttons["inspector-changes-diff-button"]
        for _ in 0..<4 where !diffRowButton.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(diffRowButton, timeout: 4), "Changes / Diff row should appear in Session Inspector")
        diffRowButton.tap()

        let diffSheet = app.descendants(matching: .any)["session-diff-sheet"]
        XCTAssertTrue(ensureExists(diffSheet, timeout: 5), "SessionDiffSheetView should present")

        let diffPicker = app.segmentedControls["session-diff-mode-picker"]
        XCTAssertTrue(ensureExists(diffPicker, timeout: 4), "Diff mode segmented picker should appear")
        diffPicker.buttons.element(boundBy: 1).tap() // vs Base
        XCTAssertTrue(ensureExists(app.descendants(matching: .any)["session-diff-summary-header"], timeout: 4), "vs Base diff summary should render")
        diffPicker.buttons.element(boundBy: 2).tap() // Checkpoints
        XCTAssertTrue(ensureExists(app.descendants(matching: .any)["session-diff-checkpoints-list"], timeout: 4), "Checkpoints timeline should render")

        app.buttons["session-diff-done-button"].tap()
        XCTAssertTrue(diffSheet.waitForNonExistence(timeout: 4), "SessionDiffSheetView should dismiss")

        // 2. Fleet -> Observatory & Spend drill-down (Provider Plan Quota, Cost Budgets & Outdated CLI Glance)
        let fleetApp = launchShowcase(route: "fleet")
        let fleetList = fleetApp.descendants(matching: .any)["fleet-list"]
        XCTAssertTrue(ensureExists(fleetList, timeout: 8), "Fleet list should load")

        let spendDrilldown = fleetApp.buttons["fleet-observatory-spend-row"]
        XCTAssertTrue(ensureExists(spendDrilldown, timeout: 5), "Observatory & Spend drill-down row should appear in Fleet Overview Strip")
        spendDrilldown.tap()

        let codexCard = fleetApp.descendants(matching: .any)["fleet-quota-card-codex"]
        for _ in 0..<3 where !codexCard.exists {
            scrollDown(fleetApp)
        }
        XCTAssertTrue(ensureExists(codexCard, timeout: 5), "Built-in Codex provider quota card should appear in Observatory & Spend")

        let customCard = fleetApp.descendants(matching: .any)["fleet-quota-card-openrouter-team"]
        for _ in 0..<2 where !customCard.exists {
            scrollDown(fleetApp)
        }
        XCTAssertTrue(ensureExists(customCard, timeout: 4), "Custom quota provider card should appear in Observatory & Spend")

        let budgetRow = fleetApp.descendants(matching: .any)["fleet-budget-row-budget_global_daily"]
        for _ in 0..<3 where !budgetRow.exists {
            scrollDown(fleetApp)
        }
        XCTAssertTrue(ensureExists(budgetRow, timeout: 4), "Cost budget row should appear in Observatory & Spend")
    }

    // MARK: - 12. Multi-Lane Race (Arena) Viewer, Blind-Mode Reveal & Winner Picker

    func testRaceArenaBlindModeRevealAndWinnerPicker() {
        let app = launchShowcase(route: "raceArena", theme: "light", locale: "zh-Hans")

        let sheet = app.descendants(matching: .any)["race-arena-sheet"]
        XCTAssertTrue(ensureExists(sheet, timeout: 8), "RaceArenaSheetView should present on raceArena showcase route")

        // Blind Mode MUST anonymize lane titles as Lane A / Lane B before Reveal
        let laneATitle = app.staticTexts["race-arena-lane-title-lane_a"]
        XCTAssertTrue(ensureExists(laneATitle, timeout: 4), "Lane A title should appear")
        XCTAssertEqual(laneATitle.label, "Lane A", "Blind Mode must display anonymized 'Lane A' before reveal")
        XCTAssertFalse(
            app.staticTexts["race-arena-lane-model-lane_a"].exists,
            "Provider/model identity MUST remain hidden while Blind Mode is unrevealed"
        )

        // Open trailing `...` Race Actions menu -> tap Reveal Models -> real model & label should appear
        let moreMenu = app.buttons["race-arena-more-menu"]
        XCTAssertTrue(ensureExists(moreMenu, timeout: 4), "Trailing Race Actions menu should appear")
        moreMenu.tap()

        let revealButton = app.buttons["race-arena-reveal-button"].waitForExistence(timeout: 2)
            ? app.buttons["race-arena-reveal-button"]
            : app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Reveal")).firstMatch
        XCTAssertTrue(ensureExists(revealButton, timeout: 4), "Reveal Models button should appear in Race Actions menu when blind & unrevealed")
        revealButton.tap()

        let revealedModel = app.staticTexts["race-arena-lane-model-lane_a"]
        XCTAssertTrue(ensureExists(revealedModel, timeout: 4), "Revealing Blind Mode should display model/provider summary")

        // Verify Cancel Race remains available inside Race Actions menu while race is running
        moreMenu.tap()
        let cancelButton = app.buttons["race-arena-cancel-button"].waitForExistence(timeout: 2)
            ? app.buttons["race-arena-cancel-button"]
            : app.buttons["取消竞赛"]
        XCTAssertTrue(ensureExists(cancelButton, timeout: 3), "Cancel Race button should be visible inside Race Actions menu while race is running")
        // Dismiss menu by tapping the sheet title area
        app.navigationBars.firstMatch.tap()

        let pickWinnerButton = app.buttons["race-arena-pick-winner-button"]
        XCTAssertTrue(ensureExists(pickWinnerButton, timeout: 4), "Single crisp Pick Winner CTA should be visible for active lane")
        pickWinnerButton.tap()

        let confirmPick = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "选定")).firstMatch
        XCTAssertTrue(ensureExists(confirmPick, timeout: 4), "Pick Winner confirmation dialog should appear")
        confirmPick.tap()

        let statusBanner = app.descendants(matching: .any)["race-arena-status-banner"]
        XCTAssertTrue(ensureExists(statusBanner, timeout: 4), "Winner selected confirmation banner should appear")
    }

    // MARK: - 13. Security Redlines Settings, Permission Mode Inspector & Hub Drain Maintenance Controls

    func testSecurityRedlinesSettingsAndHubDrainMaintenanceControls() {
        // Part A: Hub Drain Ribbon on Root Cockpit -> Settings Hub Maintenance + 409 Active Sessions Blocking Card
        let app = launchShowcase(route: "hubMaintenance", theme: "dark", locale: "zh-Hans")

        let drainRibbon = app.buttons["hub-drain-mode-ribbon"]
        XCTAssertTrue(ensureExists(drainRibbon, timeout: 8), "Global amber Hub Drain Mode Ribbon should appear when Hub is draining")
        drainRibbon.tap()

        let stateLabel = app.staticTexts["hub-maintenance-state-label"]
        for _ in 0..<6 where !stateLabel.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(stateLabel, timeout: 4), "Hub Maintenance section should appear in Settings")

        // Trigger Safe Restart while active job is running -> verify HTTP 409 blocking card appears
        let safeRestartButton = app.buttons["hub-maintenance-safe-restart-button"]
        for _ in 0..<3 where !safeRestartButton.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(safeRestartButton, timeout: 4), "Safe Restart Hub button should appear")
        safeRestartButton.tap()

        let confirmRestart = app.buttons["验证并安全重启"]
        XCTAssertTrue(ensureExists(confirmRestart, timeout: 4), "Safe Restart confirmation dialog should appear")
        confirmRestart.tap()

        let blockingCard = app.descendants(matching: .any)["hub-maintenance-409-blocking-card"]
        for _ in 0..<2 where !blockingCard.exists {
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.30))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.72))
            start.press(forDuration: 0.01, thenDragTo: end)
        }
        XCTAssertTrue(ensureExists(blockingCard, timeout: 4), "409 ACTIVE_SESSIONS_RUNNING blocking sessions card should render")

        // Part B: Verify Security & Redlines Settings shows Biometric Guard + 3 Hub Redlines and NO Approval Grants link
        app.terminate()
        let settingsApp = launchShowcase(route: "settings", theme: "light", locale: "en")
        let securityRow = settingsApp.buttons["settings-security-approvals-row"]
        XCTAssertTrue(ensureExists(securityRow, timeout: 6), "Security & Redlines row should appear in Settings")
        securityRow.tap()

        let faceIdToggle = settingsApp.switches["settings-faceid-redlines-toggle"]
        XCTAssertTrue(ensureExists(faceIdToggle, timeout: 4), "Face ID biometric toggle should appear in Security & Redlines")
        let redlinesSection = settingsApp.descendants(matching: .any)["settings-security-redlines-section"]
        XCTAssertTrue(ensureExists(redlinesSection, timeout: 4), "Hub Security Redlines summary section should appear")
        XCTAssertFalse(
            settingsApp.buttons["settings-approval-grants-row"].exists,
            "Obsolete Approval Grants link must be removed from Settings"
        )

        // Part C: Verify Session Inspector shows Permission Mode badge and NO Approval Grants section
        settingsApp.terminate()
        let inspectorApp = launchShowcase(route: "sessionInspector", theme: "light", locale: "en")
        let permBadge = inspectorApp.descendants(matching: .any)["inspector-permission-mode-badge"]
        for _ in 0..<4 where !permBadge.exists {
            scrollDown(inspectorApp)
        }
        XCTAssertTrue(ensureExists(permBadge, timeout: 4), "Session Inspector should display canonical Permission Mode badge")
        XCTAssertFalse(
            inspectorApp.descendants(matching: .any)["inspector-approval-grants-header"].exists,
            "Obsolete Approval Grants section must be removed from Session Inspector"
        )
    }

    // MARK: - 14. Observatory & Anomaly Triage Sheet (Range, Scan, Filters, Triage, Jump to Session)

    func testObservatoryAndAnomalyTriageFlow() {
        let app = launchShowcase(route: "fleet", theme: "light", locale: "en")

        let observatoryCard = app.buttons["fleet-observatory-card"]
        XCTAssertTrue(ensureExists(observatoryCard, timeout: 8), "Observatory & Anomalies card should appear in FleetView")
        observatoryCard.tap()

        let sheet = app.descendants(matching: .any)["observatory-anomalies-sheet"]
        XCTAssertTrue(ensureExists(sheet, timeout: 5), "ObservatoryAnomaliesSheetView should present")

        let costKpi = app.descendants(matching: .any)["observatory-kpi-cost"]
        XCTAssertTrue(ensureExists(costKpi, timeout: 4), "Est. Cost KPI card should render")
        XCTAssertTrue(costKpi.label.contains("$1.48"), "24h cost KPI should show $1.48, got: \(costKpi.label)")

        // Switch range from 24h to 7d and confirm KPI updates
        let rangePicker = app.segmentedControls["observatory-range-picker"]
        XCTAssertTrue(rangePicker.exists, "24h / 7d range switcher should exist")
        rangePicker.buttons["7d"].tap()
        XCTAssertTrue(costKpi.label.contains("$9.82"), "7d cost KPI should update to $9.82, got: \(costKpi.label)")

        // Tap Scan Now and confirm scan banner appears
        let scanButton = app.buttons["observatory-scan-button"]
        XCTAssertTrue(scanButton.exists, "Scan Now button should appear")
        scanButton.tap()
        let scanBanner = app.descendants(matching: .any)["observatory-scan-banner"]
        XCTAssertTrue(ensureExists(scanBanner, timeout: 4), "Scan result banner should appear after Scan Now")

        // Filter to Critical via Severity menu, then reset to All and triage warning anomaly
        let severityMenu = app.buttons["observatory-severity-menu"]
        XCTAssertTrue(ensureExists(severityMenu, timeout: 4), "Trailing Severity filter menu should appear")
        severityMenu.tap()
        let criticalFilter = app.buttons["observatory-severity-filter-critical"].waitForExistence(timeout: 2)
            ? app.buttons["observatory-severity-filter-critical"]
            : app.buttons["Critical"]
        XCTAssertTrue(ensureExists(criticalFilter, timeout: 3), "Critical severity option should appear in menu")
        criticalFilter.tap()

        let criticalCard = app.descendants(matching: .any)["observatory-anomaly-card-anom_tool_loop_01"]
        XCTAssertTrue(ensureExists(criticalCard, timeout: 4), "Critical anomaly card should be visible")
        XCTAssertFalse(app.descendants(matching: .any)["observatory-anomaly-card-anom_cache_drop_02"].exists, "Warning anomaly should be filtered out under Critical filter")

        severityMenu.tap()
        let allSeverityFilter = app.buttons["observatory-severity-filter-all"].waitForExistence(timeout: 2)
            ? app.buttons["observatory-severity-filter-all"]
            : app.buttons["All"]
        allSeverityFilter.tap()

        let warningCard = app.descendants(matching: .any)["observatory-anomaly-card-anom_cache_drop_02"]
        for _ in 0..<2 where !warningCard.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(warningCard, timeout: 4), "Warning anomaly should reappear under All severity")

        // 1-tap Acknowledge then Resolve warning anomaly (moves out of Open segment into Resolved)
        let ackWarningBtn = app.buttons["observatory-ack-anom_cache_drop_02"]
        XCTAssertTrue(ensureExists(ackWarningBtn, timeout: 3), "Ack button should appear on open anomaly")
        ackWarningBtn.tap()

        let resolveWarningBtn = app.buttons["observatory-resolve-anom_cache_drop_02"]
        XCTAssertTrue(ensureExists(resolveWarningBtn, timeout: 3), "Resolve button should appear on acknowledged anomaly")
        resolveWarningBtn.tap()
        XCTAssertTrue(warningCard.waitForNonExistence(timeout: 3), "Resolved anomaly should leave Open segment")

        // Verify it appears under Resolved segment
        let statusPicker = app.segmentedControls["observatory-status-picker"]
        XCTAssertTrue(ensureExists(statusPicker, timeout: 3), "Segmented status picker (Open | Resolved | All) should appear")
        statusPicker.buttons.element(boundBy: 1).tap()
        XCTAssertTrue(ensureExists(warningCard, timeout: 4), "Resolved anomaly should appear under Resolved segment")

        // Return to Open segment and Jump to Session from critical anomaly
        statusPicker.buttons.element(boundBy: 0).tap()
        let jumpBtn = app.buttons["observatory-jump-session-anom_tool_loop_01"]
        XCTAssertTrue(ensureExists(jumpBtn, timeout: 4), "Jump to Session button should appear on critical anomaly")
        jumpBtn.tap()

        let composerInput = app.descendants(matching: .any)["conversation-composer-input"]
        XCTAssertTrue(ensureExists(composerInput, timeout: 6), "Jump to Session should navigate into the linked conversation")
    }

    // MARK: - 15. Unified `/` Slash Hub: Plan Mode, Native Commands, Prompt Templates ({{variable}} Fill-In) & CLI Skills

    func testPromptTemplatePickerVariableFillInAndComposerInsert() {
        let app = launchShowcase(route: "conversation", theme: "light", locale: "en")

        // Verify standalone template, plan, and `/` buttons were removed from composerBar and unified into `[+]`
        XCTAssertFalse(
            app.buttons["conversation-templates-button"].exists,
            "Standalone templates button should be removed from composer bar"
        )
        XCTAssertFalse(
            app.buttons["conversation-composer-plan-toggle"].exists,
            "Standalone Plan pill should be removed from composer bar"
        )
        XCTAssertFalse(
            app.buttons["conversation-slash-button"].exists,
            "Standalone / button should be removed from composer bar in Wave 3B-1"
        )

        let attachMenu = app.buttons["conversation-attach-button"]
        XCTAssertTrue(ensureExists(attachMenu, timeout: 8), "Unified [+] Composer Action Menu should appear in composer row 2")
        attachMenu.tap()

        let slashHubMenuItem = app.buttons["composer-menu-slash-hub"].waitForExistence(timeout: 3)
            ? app.buttons["composer-menu-slash-hub"]
            : app.buttons["Commands & Prompt Templates (/)"]
        XCTAssertTrue(ensureExists(slashHubMenuItem, timeout: 4), "Commands & Prompt Templates (/) action should appear inside [+] menu")
        slashHubMenuItem.tap()

        let sheet = app.descendants(matching: .any)["native-slash-commands-sheet"]
        XCTAssertTrue(ensureExists(sheet, timeout: 5), "Unified Slash Hub sheet should present")

        // Verify Plan Mode & Native Commands sections appear
        XCTAssertTrue(ensureExists(app.buttons["slash-hub-plan-toggle"], timeout: 4), "/plan toggle row should appear in Slash Hub")
        XCTAssertTrue(ensureExists(app.buttons["native-slash-row-compact"], timeout: 3), "Native command /compact should appear")

        // Verify CLI Skills section appears when scrolling down
        let slashList = app.collectionViews["slash-hub-list"].exists
            ? app.collectionViews["slash-hub-list"]
            : (app.tables["slash-hub-list"].exists ? app.tables["slash-hub-list"] : sheet)
        let skillRow = app.buttons["native-slash-row-audit-security"]
        for _ in 0..<4 where !skillRow.exists {
            slashList.swipeUp()
        }
        XCTAssertTrue(ensureExists(skillRow, timeout: 4), "CLI Skills section should surface /audit-security")

        // Scroll back to Prompt Templates and filter by Review category
        let reviewCategory = app.buttons["prompt-templates-category-review"]
        for _ in 0..<4 where !reviewCategory.isHittable {
            slashList.swipeDown()
        }
        XCTAssertTrue(ensureExists(reviewCategory, timeout: 4), "Review category pill should exist in Slash Hub")
        reviewCategory.tap()

        let reviewRow = app.buttons["prompt-template-row-code-review"]
        XCTAssertTrue(ensureExists(reviewRow, timeout: 4), "Structured Code Review template should appear under Review category")
        XCTAssertFalse(app.buttons["prompt-template-row-incident-triage"].exists, "Ops template should be filtered out under Review")

        reviewRow.tap()

        // Verify {{variable}} form & live preview update
        let focusField = app.textFields["prompt-template-var-focus"]
        XCTAssertTrue(ensureExists(focusField, timeout: 4), "Variable fill-in field for {{focus}} should appear")
        focusField.tap()
        focusField.typeText(" & Dark Mode")

        let preview = app.staticTexts["prompt-template-preview"]
        XCTAssertTrue(ensureExists(preview, timeout: 4), "Live rendered preview should appear")
        XCTAssertTrue(preview.label.contains("feat/ios-ops"), "Preview should include default branch value, got: \(preview.label)")
        XCTAssertTrue(preview.label.contains("Dark Mode"), "Preview should live-update with typed variable value, got: \(preview.label)")

        let insertButton = app.buttons["prompt-template-insert-button"]
        XCTAssertTrue(insertButton.isEnabled, "Insert button should be enabled when required variables are populated")
        insertButton.tap()

        XCTAssertTrue(sheet.waitForNonExistence(timeout: 4), "Slash Hub sheet should dismiss on Insert")

        // Confirm rendered prompt is inserted into composer draft without sending
        let composer = app.descendants(matching: .any)["conversation-composer-input"]
        XCTAssertTrue(ensureExists(composer, timeout: 4), "Composer input should remain visible")
        let draftValue = (composer.value as? String) ?? ""
        XCTAssertTrue(draftValue.contains("Review branch feat/ios-ops"), "Inserted prompt should populate composer draft, got: \(draftValue)")
        XCTAssertTrue(draftValue.contains("Dark Mode"), "Inserted prompt should preserve filled variable text, got: \(draftValue)")
    }

    // MARK: - 17. Spacious 2-Row Composer, Running Voice Button, Plan Mode Banner & Inline `/` Suggestions

    func testSpaciousTwoRowComposerPlanToggleAndRunningVoice() {
        let app = launchShowcase(route: "conversation", theme: "light", locale: "en")

        let composerInput = app.descendants(matching: .any)["conversation-composer-input"]
        XCTAssertTrue(ensureExists(composerInput, timeout: 8), "Composer TextField should render")

        // Row 1 TextField must span nearly the full card width (>= 300pt on 393pt iPhone)
        XCTAssertGreaterThanOrEqual(
            composerInput.frame.width,
            300,
            "2-row composer TextField must span full card width, got \(composerInput.frame.width)pt"
        )

        // Row 2 Left: unified [+] action menu ONLY (standalone [/] removed)
        let attachBtn = app.buttons["conversation-attach-button"]
        XCTAssertTrue(ensureExists(attachBtn, timeout: 3), "Unified [+] menu button should exist in Row 2 left")
        XCTAssertFalse(app.buttons["conversation-slash-button"].exists, "Standalone [/] button should be removed")
        XCTAssertGreaterThan(attachBtn.frame.minY, composerInput.frame.minY + 10, "Row 2 actions must sit below Row 1 TextField")

        // Row 2 Right while session is running with empty draft: BOTH [Stop] AND [Voice Mic] must be visible!
        let stopBtn = app.buttons["conversation-cancel-button"]
        let voiceBtn = app.descendants(matching: .any)["conversation-voice-hold-button"]
        XCTAssertTrue(ensureExists(stopBtn, timeout: 3), "Stop button must be visible while session is running")
        XCTAssertTrue(ensureExists(voiceBtn, timeout: 3), "Voice hold-to-speak mic must remain usable beside Stop while running with empty draft")

        // Toggle Plan Mode via unified `[+]` menu -> verify plan banner appears with 1-click Exit Plan
        attachBtn.tap()
        let planMenuItem = app.buttons["composer-menu-plan-toggle"].waitForExistence(timeout: 3)
            ? app.buttons["composer-menu-plan-toggle"]
            : app.buttons["Toggle Plan Mode"]
        XCTAssertTrue(ensureExists(planMenuItem, timeout: 4), "Toggle Plan Mode should appear in unified [+] menu")
        planMenuItem.tap()

        let planBanner = app.descendants(matching: .any)["conversation-plan-mode-banner"]
        XCTAssertTrue(ensureExists(planBanner, timeout: 4), "Plan mode banner should appear above composer when active")

        let exitPlanBtn = app.buttons["conversation-exit-plan-button"]
        XCTAssertTrue(ensureExists(exitPlanBtn, timeout: 3), "1-click Exit Plan button should appear in banner")
        exitPlanBtn.tap()
        XCTAssertTrue(planBanner.waitForNonExistence(timeout: 4), "Tapping Exit Plan should dismiss Plan mode banner")

        // Typing `/` surfaces inline suggestions including `/plan` and "Browse All Commands & Templates…"
        composerInput.tap()
        composerInput.typeText("/plan")
        let inlinePlan = app.buttons["conversation-inline-slash-plan"]
        XCTAssertTrue(ensureExists(inlinePlan, timeout: 4), "Typing /plan should surface inline /plan suggestion")
        XCTAssertTrue(
            ensureExists(app.buttons["conversation-inline-slash-browse-all"], timeout: 2),
            "Inline slash card should include Browse All Commands & Templates row"
        )
        inlinePlan.tap()
        XCTAssertTrue(ensureExists(planBanner, timeout: 4), "Tapping inline /plan should activate Plan mode banner")

        // Queue a follow-up prompt while running and verify chip strip + promote/remove controls
        composerInput.tap()
        composerInput.typeText("Run smoke checks after this turn")
        let queueBtn = app.buttons["conversation-queue-turn-button"]
        XCTAssertTrue(ensureExists(queueBtn, timeout: 4), "Queue follow-up button should appear while running with draft text")
        queueBtn.tap()

        let queueStrip = app.descendants(matching: .any)["conversation-followup-queue-strip"]
        XCTAssertTrue(ensureExists(queueStrip, timeout: 4), "Queued follow-up chip strip should appear above composer")

        let removeQueueBtn = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'conversation-queue-remove-'")).firstMatch
        XCTAssertTrue(ensureExists(removeQueueBtn, timeout: 3), "Queued item should expose remove button")
        removeQueueBtn.tap()
        XCTAssertTrue(queueStrip.waitForNonExistence(timeout: 4), "Removing the only queued prompt should hide queue strip")
    }

    // MARK: - 18. Long Multi-Turn Markdown Conversation: Initial Bottom, Rapid Up-Down-Up Fling & Consecutive Top Pagination

    func testLongConversationInitialBottomAndScrollToBottomNoBlankScreen() {
        let app = launchShowcase(route: "conversationLong", theme: "dark", locale: "en")

        let scrollView = app.descendants(matching: .any)["conversation-scroll-view"]
        XCTAssertTrue(ensureExists(scrollView, timeout: 8), "Long conversation scroll view should load")

        // 1. Entering a long multi-turn conversation must deterministically land at the latest bottom turn
        let finalMarker = app.staticTexts.containing(
            NSPredicate(format: "label CONTAINS %@", "Final bottom message settled cleanly")
        ).firstMatch
        XCTAssertTrue(
            ensureExists(finalMarker, timeout: 6),
            "Entering a long conversation should land cleanly at the latest bottom message"
        )

        func flingUp() {
            let start = scrollView.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12))
            let end = scrollView.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.92))
            start.press(forDuration: 0.01, thenDragTo: end, withVelocity: XCUIGestureVelocity(3200), thenHoldForDuration: 0)
        }
        func flingDown() {
            let start = scrollView.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.88))
            let end = scrollView.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.10))
            start.press(forDuration: 0.01, thenDragTo: end, withVelocity: XCUIGestureVelocity(3200), thenHoldForDuration: 0)
        }

        // 2. Scroll up across multiple screens, then immediately fling down -> up -> down
        //    (reproduces prior LazyVStack 100% CPU hang & blank black screen)
        let scrollBottomBtn = app.buttons["conversation-scroll-bottom-button"]
        for _ in 0..<3 {
            flingUp()
        }
        XCTAssertTrue(
            ensureExists(scrollBottomBtn, timeout: 5),
            "Scrolling far up in a long conversation must reveal the floating Scroll-to-Bottom button"
        )

        for _ in 0..<2 {
            flingDown()
        }
        flingUp()
        flingUp()
        flingDown()

        // 3. Tap ↓ (if visible) or verify bottom -> ALL content must remain visibly rendered (ZERO blank/black screen)
        if scrollBottomBtn.exists && scrollBottomBtn.isHittable {
            scrollBottomBtn.tap()
        }
        XCTAssertTrue(
            ensureExists(finalMarker, timeout: 6),
            "After rapid up->down->up->down flings and Scroll-to-Bottom, latest bottom message must be visibly rendered with zero black screen"
        )
        XCTAssertTrue(
            finalMarker.isHittable || app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'assistant-action-select-'")).firstMatch.exists,
            "Latest bottom message & footer controls must be visibly rendered in viewport"
        )

        // 4. Scroll all the way to top repeatedly to verify consecutive history pagination never deadlocks
        let beginningCap = app.descendants(matching: .any)["conversation-beginning-cap"]
        let loadEarlierBtn = app.buttons["conversation-load-earlier-button"]
        let page2Marker = app.staticTexts.containing(
            NSPredicate(format: "label CONTAINS %@", "Earlier History Page 2 Loaded")
        ).firstMatch
        for step in 0..<14 {
            flingUp()
            if step >= 4 && step % 2 == 0 {
                if beginningCap.exists || page2Marker.exists { break }
                if loadEarlierBtn.exists && loadEarlierBtn.isHittable {
                    loadEarlierBtn.tap()
                }
            }
        }
        XCTAssertTrue(
            ensureExists(beginningCap, timeout: 5) || ensureExists(page2Marker, timeout: 3),
            "Consecutive upward scroll pagination should load all earlier pages cleanly without deadlocking"
        )

        // 5. After loading 2+ history pages, grow the composer across multiple lines (container height change)
        //    to verify 0 main-thread CPU hang, then tap ↓ to verify deterministic scroll-to-bottom with 0 blank screen.
        let composer = app.descendants(matching: .any)["conversation-composer-input"]
        XCTAssertTrue(ensureExists(composer, timeout: 4), "Composer input must remain interactive after loading history")
        composer.tap()
        composer.typeText("Line 1\nLine 2\nLine 3\nLine 4")
        XCTAssertTrue(
            ensureExists(scrollView, timeout: 4),
            "Multi-line composer growth after multi-page history must never hang the main thread"
        )
        if scrollBottomBtn.exists && scrollBottomBtn.isHittable {
            scrollBottomBtn.tap()
            XCTAssertTrue(
                ensureExists(finalMarker, timeout: 6),
                "Tapping ↓ after multi-page history + multi-line composer must show latest message with zero blank screen"
            )
        }
    }

    // MARK: - 19. Native Partial Text Selection Sheet (`UITextView`) & Compact Message Footer Action Row

    func testMessageFooterActionsAndSelectableTextSheet() {
        let app = launchShowcase(route: "conversation", theme: "light", locale: "en")

        let scrollView = app.descendants(matching: .any)["conversation-scroll-view"]
        XCTAssertTrue(ensureExists(scrollView, timeout: 8), "Conversation scroll view should load")

        let copyBtn = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'assistant-action-copy-'")).firstMatch
        for _ in 0..<4 where !copyBtn.isHittable {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(copyBtn, timeout: 5), "Compact Copy action button should appear below assistant reply")
        copyBtn.tap()

        // More (...) menu button should exist beside Copy & Select Text
        let moreBtn = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'assistant-action-more-'")).firstMatch
        XCTAssertTrue(ensureExists(moreBtn, timeout: 3), "Compact More (...) menu button should appear below assistant reply")

        // Tap Select Text -> opens UITextView-backed SelectableTextSheetView
        let selectBtn = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'assistant-action-select-'")).firstMatch
        XCTAssertTrue(ensureExists(selectBtn, timeout: 3), "Compact Select Text button should appear below assistant reply")
        selectBtn.tap()

        let selectableSheet = app.descendants(matching: .any)["selectable-text-sheet"]
        XCTAssertTrue(ensureExists(selectableSheet, timeout: 5), "SelectableTextSheetView should present")

        let textView = app.textViews["selectable-text-view"]
        XCTAssertTrue(ensureExists(textView, timeout: 4), "Native UITextView should render inside SelectableTextSheetView")

        let modePicker = app.segmentedControls["selectable-text-mode-picker"]
        XCTAssertTrue(ensureExists(modePicker, timeout: 3), "Readable / Markdown segmented switcher should appear")
        modePicker.buttons.element(boundBy: 1).tap()
        let rawText = (textView.value as? String) ?? ""
        XCTAssertTrue(rawText.contains("## Reliability Audit"), "Markdown mode should display raw Markdown source, got: \(rawText.prefix(80))")

        modePicker.buttons.element(boundBy: 0).tap()
        let readableText = (textView.value as? String) ?? ""
        XCTAssertFalse(readableText.contains("## Reliability Audit"), "Readable mode should strip raw Markdown heading syntax")
        XCTAssertTrue(readableText.contains("Reliability Audit"), "Readable mode should preserve readable text")

        // Copy All button works
        let copyAllBtn = app.buttons["selectable-text-copy-all-button"]
        XCTAssertTrue(ensureExists(copyAllBtn, timeout: 3), "Copy All toolbar button should exist")
        copyAllBtn.tap()

        // Quote to Composer inserts into composer and dismisses sheet
        let quoteBtn = app.buttons["selectable-text-quote-button"]
        XCTAssertTrue(ensureExists(quoteBtn, timeout: 3), "Quote to Composer toolbar button should exist")
        quoteBtn.tap()
        XCTAssertTrue(selectableSheet.waitForNonExistence(timeout: 4), "Quote to Composer should dismiss SelectableTextSheetView")

        let composerInput = app.descendants(matching: .any)["conversation-composer-input"]
        let draft = (composerInput.value as? String) ?? ""
        XCTAssertTrue(draft.contains("> "), "Quote to Composer should insert blockquoted text into composer, got: \(draft.prefix(80))")
    }

    // MARK: - 16. L4 Memory Cards Browser, Markdown Detail, Quick Capture & Confirmed Delete

    func testMemoryCardsBrowserCaptureAndConfirmedDelete() {
        let app = launchShowcase(route: "fleet", theme: "dark", locale: "en")

        let memoryRow = app.buttons["fleet-memory-cards-row"]
        XCTAssertTrue(ensureExists(memoryRow, timeout: 8), "L4 Memory Cards entry row should appear in FleetView")
        memoryRow.tap()

        let sheet = app.descendants(matching: .any)["memory-cards-sheet"]
        XCTAssertTrue(ensureExists(sheet, timeout: 5), "MemoryCardsSheetView should present")

        // Filter by Bot scope
        let botScope = app.buttons["memory-scope-bot"]
        XCTAssertTrue(ensureExists(botScope, timeout: 4), "Bot scope filter pill should exist")
        botScope.tap()

        let botCardRow = app.buttons["memory-card-row-ios.transport-pipeline"]
        XCTAssertTrue(ensureExists(botCardRow, timeout: 4), "Bot-scoped memory card should appear under Bot filter")
        XCTAssertFalse(app.buttons["memory-card-row-code.style-conventions"].exists, "Global card should be hidden under Bot filter")

        // Reset to All and search by keyword via native .searchable()
        app.buttons["memory-scope-all"].tap()
        let searchField = app.searchFields.firstMatch
        XCTAssertTrue(ensureExists(searchField, timeout: 4), "Native .searchable() search field should exist")
        searchField.tap()
        searchField.typeText("headless")

        let projectCardRow = app.buttons["memory-card-row-sim.headless-verify"]
        XCTAssertTrue(ensureExists(projectCardRow, timeout: 4), "Keyword search should match project card sim.headless-verify")

        // Open card detail & verify Markdown viewer + confirmed Delete
        projectCardRow.tap()
        let detailView = app.descendants(matching: .any)["memory-card-detail-view"]
        XCTAssertTrue(ensureExists(detailView, timeout: 4), "Memory card detail view should push")

        let deleteButton = app.buttons["memory-card-delete-button"]
        XCTAssertTrue(ensureExists(deleteButton, timeout: 4), "Delete button should appear in detail toolbar")
        deleteButton.tap()

        let confirmDelete = app.alerts.firstMatch.buttons["Delete"].firstMatch
        XCTAssertTrue(ensureExists(confirmDelete, timeout: 4), "Destructive delete must be gated behind SwiftUI confirmation alert")
        confirmDelete.tap()

        // Clear search & verify deleted card is gone
        XCTAssertTrue(ensureExists(searchField, timeout: 4), "Should return to memory cards list after deletion")
        if searchField.buttons["Clear text"].exists {
            searchField.buttons["Clear text"].tap()
        }
        let cancelSearchBtn = app.buttons["Cancel"]
        if cancelSearchBtn.exists && cancelSearchBtn.isHittable {
            cancelSearchBtn.tap()
        }
        XCTAssertFalse(app.buttons["memory-card-row-sim.headless-verify"].exists, "Deleted card should no longer appear in list")

        // Create a new card via + button with validation
        let addButton = app.buttons["memory-cards-add-button"]
        XCTAssertTrue(ensureExists(addButton, timeout: 4), "Add Memory Card + button should appear")
        addButton.tap()

        let editorSheet = app.descendants(matching: .any)["memory-card-editor-sheet"]
        XCTAssertTrue(ensureExists(editorSheet, timeout: 4), "New Memory Card editor sheet should present")

        let saveButton = app.buttons["memory-editor-save-button"]
        XCTAssertFalse(saveButton.isEnabled, "Save button must remain disabled when key & summary are empty")

        let keyField = app.textFields["memory-editor-key-field"]
        keyField.tap()
        keyField.typeText("qa.dark-mode")

        let summaryField = app.textFields["memory-editor-summary-field"]
        summaryField.tap()
        summaryField.typeText("Verify Dark Mode card contrast")

        let contentField = app.textViews["memory-editor-content-field"]
        contentField.tap()
        contentField.typeText("Check all sheets in Light and Dark mode.")

        XCTAssertTrue(saveButton.isEnabled, "Save button should enable once key, summary & content are valid")
        saveButton.tap()

        XCTAssertTrue(editorSheet.waitForNonExistence(timeout: 4), "Editor sheet should dismiss after saving")
        let createdRow = app.buttons["memory-card-row-qa.dark-mode"]
        for _ in 0..<3 where !createdRow.exists {
            scrollDown(app)
        }
        XCTAssertTrue(ensureExists(createdRow, timeout: 4), "Newly created memory card should appear in list")
    }

    // MARK: - 20. Wave 3B-1: Thumb-Zone Voice FAB & Needs You Batch Routine Approval (Excluding Hard L2)

    func testThumbZoneVoiceFabAndBatchRoutineApprovalExcludesHardL2() {
        // 1. Verify Option A on compact iPhone Sessions tab: bottom-right thumb capsule ONLY, no duplicate top buttons
        let sessionsApp = launchShowcase(route: "sessions", theme: "light", locale: "en")

        let thumbVoiceFab = sessionsApp.buttons["sessions-thumb-voice-fab"]
        XCTAssertTrue(ensureExists(thumbVoiceFab, timeout: 8), "Thumb-zone Voice Dispatch FAB should appear on SessionsListView")
        let thumbComposeFab = sessionsApp.buttons["sessions-thumb-compose-fab"]
        XCTAssertTrue(thumbComposeFab.exists, "Thumb-zone Quick Compose button should appear beside Voice FAB")
        XCTAssertTrue(sessionsApp.buttons["hub-switcher-capsule"].exists, "Centered Hub Switcher capsule must remain in top nav bar")
        // Option A: duplicate top-left New Session and top-right Voice buttons must be omitted on compact iPhone Sessions tab
        XCTAssertFalse(sessionsApp.buttons["sessions-new-button"].exists, "Duplicate top-left New Session button must be removed on compact iPhone Sessions tab")
        XCTAssertFalse(sessionsApp.buttons["global-voice-dispatch-button"].exists, "Duplicate top-right Voice Dispatch button must be omitted on compact iPhone Sessions tab")
        sessionsApp.terminate()

        // 2. Verify Batch "Allow All Routine (2)" on NeedsYouView strictly excludes Hard L2,
        //    and top-right Voice Dispatch button remains available on non-Sessions tabs
        let needsYouApp = launchShowcase(route: "needsYou", theme: "light", locale: "en")

        let hardAllowBtn = needsYouApp.buttons["approval-allow-once-appr_hard_01"]
        XCTAssertTrue(ensureExists(hardAllowBtn, timeout: 8), "Hard L2 approval should appear first")
        XCTAssertTrue(
            needsYouApp.buttons["global-voice-dispatch-button"].exists,
            "Top-right Voice Dispatch button must be preserved on Needs You tab"
        )

        let batchApproveBtn = needsYouApp.buttons["needs-you-batch-approve-routine-button"]
        for _ in 0..<4 where !batchApproveBtn.isHittable {
            scrollDown(needsYouApp)
        }
        XCTAssertTrue(ensureExists(batchApproveBtn, timeout: 4), "Allow All Routine (2) batch CTA should appear when >= 2 Soft L2 approvals are pending")
        batchApproveBtn.tap()

        XCTAssertTrue(
            batchApproveBtn.waitForNonExistence(timeout: 4),
            "Batch CTA should disappear after approving all routine Soft L2 items"
        )
        // Hard L2 MUST remain untouched after batch routine approval
        let start = needsYouApp.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        let end = needsYouApp.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85))
        for _ in 0..<3 where !hardAllowBtn.exists {
            start.press(forDuration: 0.01, thenDragTo: end)
        }
        XCTAssertTrue(
            ensureExists(hardAllowBtn, timeout: 4),
            "SECURITY INVARIANT: Batch routine approval MUST NEVER approve Hard L2 items"
        )
    }

    // MARK: - 21. Wave 3A: SideChat Full Parity (Attachments, Voice, Model Picker, Closed History) & APNs Settings

    func testWave3ASideChatParityAndApnsNotificationStatus() {
        // Part A: SideChat Composer Full Parity
        let app = launchShowcase(route: "conversation", theme: "light", locale: "en")

        let sideChatButton = app.buttons["conversation-sidechat-button"]
        XCTAssertTrue(ensureExists(sideChatButton, timeout: 8), "Side Chat toolbar button should appear")
        sideChatButton.tap()

        let sideChatSheet = app.descendants(matching: .any)["sidechat-sheet"]
        XCTAssertTrue(ensureExists(sideChatSheet, timeout: 5), "SideChatSheetView should present")

        // Verify unified '+' attachment menu, Voice dictation button, and single-tap Copy button
        let attachBtn = app.buttons["sidechat-attach-button"]
        XCTAssertTrue(ensureExists(attachBtn, timeout: 4), "SideChat unified '+' attachment menu button should exist")

        let voiceBtn = app.buttons["sidechat-voice-button"]
        XCTAssertTrue(ensureExists(voiceBtn, timeout: 4), "SideChat voice dictation button should exist")

        // Open Independent Model & Effort Switcher pill
        let modelPill = app.buttons["sidechat-model-picker-pill"]
        XCTAssertTrue(ensureExists(modelPill, timeout: 4), "SideChat independent model/effort selector pill should exist")
        modelPill.tap()

        let modelSheet = app.descendants(matching: .any)["sidechat-model-picker-sheet"]
        XCTAssertTrue(ensureExists(modelSheet, timeout: 4), "SideChat model picker sheet should present")
        let applyModelBtn = app.buttons["sidechat-model-apply-button"]
        XCTAssertTrue(ensureExists(applyModelBtn, timeout: 3), "Apply button should appear in SideChat model picker")
        applyModelBtn.tap()
        XCTAssertTrue(modelSheet.waitForNonExistence(timeout: 4), "Model picker sheet should dismiss after Apply")

        // Open Closed SideChat History & Reopen closed sidechat
        let historyBtn = app.buttons["sidechat-history-button"]
        XCTAssertTrue(ensureExists(historyBtn, timeout: 4), "SideChat History button should appear in tab strip")
        historyBtn.tap()

        let historySheet = app.descendants(matching: .any)["sidechat-history-sheet"]
        XCTAssertTrue(ensureExists(historySheet, timeout: 4), "Closed SideChat History sheet should present")

        let reopenBtn = app.buttons["sidechat-reopen-sidechat_demo_closed_1"]
        XCTAssertTrue(ensureExists(reopenBtn, timeout: 4), "Closed showcase sidechat should expose Reopen button")
        reopenBtn.tap()
        XCTAssertTrue(historySheet.waitForNonExistence(timeout: 4), "Reopening closed sidechat should dismiss history sheet")

        let reopenedTab = app.buttons["sidechat-tab-sidechat_demo_closed_1"]
        XCTAssertTrue(ensureExists(reopenedTab, timeout: 4), "Reopened sidechat should appear in open tab strip")

        // Switch to New draft tab & verify no hardcoded starter question chips appear and typing enables Send
        app.buttons["sidechat-new-tab"].tap()
        XCTAssertFalse(
            app.descendants(matching: .any)["sidechat-starter-chips"].waitForExistence(timeout: 1.5),
            "Hardcoded starter question chips grid should not appear on New sidechat tab"
        )
        XCTAssertFalse(
            app.buttons["sidechat-starter-chip-summarize"].exists,
            "Hardcoded starter question chip should not exist on New sidechat tab"
        )

        let composerField = app.descendants(matching: .any)["sidechat-composer-field"].firstMatch
        XCTAssertTrue(ensureExists(composerField, timeout: 4), "SideChat composer field should appear on New draft tab")
        composerField.tap()
        composerField.typeText("Check current test coverage")

        let sendBtn = app.buttons["sidechat-send-button"]
        XCTAssertTrue(sendBtn.isEnabled, "Typing text into the SideChat draft composer should enable Send")
        app.buttons["sidechat-done-button"].tap()
        app.terminate()

        // Part B: Single-line VPN badge in zh-Hans Settings + APNs Status & Lock-Screen Interactive Categories
        let settingsApp = launchShowcase(route: "settings", theme: "light", locale: "zh-Hans")
        let transportBadge = settingsApp.descendants(matching: .any)["transport-badge-pill"].firstMatch
        for _ in 0..<4 where !transportBadge.exists {
            scrollDown(settingsApp)
        }
        XCTAssertTrue(ensureExists(transportBadge, timeout: 6), "VPN transport badge pill should render in Settings Active Hub row")
        XCTAssertLessThanOrEqual(
            transportBadge.frame.height,
            30.0,
            "VPN 直连 transport badge pill must stay strictly single-line (height <= 30pt), got \(transportBadge.frame.height)pt"
        )

        let notificationsRow = settingsApp.buttons["settings-notifications-row"]
        for _ in 0..<3 where !notificationsRow.isHittable {
            let start = settingsApp.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
            let end = settingsApp.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.80))
            start.press(forDuration: 0.01, thenDragTo: end)
        }
        XCTAssertTrue(ensureExists(notificationsRow, timeout: 6), "Notifications drill-down row should appear in Settings")
        notificationsRow.tap()

        let apnsRow = settingsApp.descendants(matching: .any)["settings-apns-status-row"]
        XCTAssertTrue(ensureExists(apnsRow, timeout: 5), "APNs registration status row should appear in Notifications")

        let apnsBadge = settingsApp.staticTexts["settings-apns-status-badge"]
        XCTAssertTrue(ensureExists(apnsBadge, timeout: 4), "APNs status badge (Registered / Local Fallback) should appear")

        let lockScreenCategories = settingsApp.descendants(matching: .any)["settings-apns-lockscreen-categories"]
        XCTAssertTrue(ensureExists(lockScreenCategories, timeout: 4), "Lock-screen interactive categories summary should appear")
    }

    // MARK: - 22. Composer Keyboard Dismiss, Clipboard Image Paste, Draft Attachment Persistence & 1-Tap New Session

    func testComposerKeyboardDismissClipboardPasteDraftPersistenceAndOneTapNewSession() {
        let app = launchShowcase(route: "sessions", theme: "light", locale: "en")

        let sessionsList = app.descendants(matching: .any)["sessions-list"]
        XCTAssertTrue(ensureExists(sessionsList, timeout: 8), "Sessions list should load")

        // 1. Multi-bot Hub under All filter: tapping thumb-zone compose FAB opens lightweight 1-tap Bot menu + Custom
        let thumbComposeFab = app.buttons["sessions-thumb-compose-fab"]
        XCTAssertTrue(ensureExists(thumbComposeFab, timeout: 4), "Thumb-zone compose FAB should exist")
        thumbComposeFab.tap()

        let customOption = app.buttons["sessions-quick-new-custom"].waitForExistence(timeout: 2)
            ? app.buttons["sessions-quick-new-custom"]
            : app.buttons["Custom New Session…"]
        XCTAssertTrue(ensureExists(customOption, timeout: 4), "Multi-bot compose menu should expose Custom New Session…")
        // Dismiss menu by tapping Custom New Session -> verify NewSessionSheetView opens -> Cancel
        customOption.tap()
        let createBtn = app.buttons["new-session-create-button"]
        XCTAssertTrue(ensureExists(createBtn, timeout: 4), "Custom New Session… should open NewSessionSheetView")
        app.navigationBars.buttons["Cancel"].tap()
        XCTAssertTrue(createBtn.waitForNonExistence(timeout: 4), "NewSessionSheetView should dismiss on Cancel")

        // 2. Active Bot filter chip -> tapping compose FAB directly creates & enters a new empty session in 1 tap (ZERO modal sheet!)
        let verifierChip = app.buttons["sessions-filter-bot-verifier"]
        XCTAssertTrue(ensureExists(verifierChip, timeout: 4), "Bot filter chip for Verifier should exist")
        verifierChip.tap()

        thumbComposeFab.tap()
        let emptyState = app.descendants(matching: .any)["conversation-empty-state"]
        XCTAssertTrue(
            ensureExists(emptyState, timeout: 6),
            "Tapping compose FAB with active Bot filter must 1-tap create and enter an empty session with zero modal sheet"
        )
        XCTAssertFalse(
            app.buttons["new-session-create-button"].exists,
            "1-tap Bot-filtered compose must NOT open NewSessionSheetView"
        )

        // 3. Focus composer in empty session -> explicit keyboard dismiss button appears -> 1-tap dismiss works
        let composerInput = app.descendants(matching: .any)["conversation-composer-input"]
        XCTAssertTrue(ensureExists(composerInput, timeout: 4), "UIKit-backed composer input should exist")
        composerInput.tap()

        let dismissKeyboardBtn = app.buttons["conversation-dismiss-keyboard-button"]
        XCTAssertTrue(
            ensureExists(dismissKeyboardBtn, timeout: 4),
            "Explicit 1-tap dismiss-keyboard button must appear inside composer action row while focused"
        )
        dismissKeyboardBtn.tap()
        XCTAssertTrue(
            dismissKeyboardBtn.waitForNonExistence(timeout: 4),
            "Tapping dismiss-keyboard button must dismiss keyboard focus"
        )

        // 4. Focus again and tap empty conversation canvas -> keyboard dismisses cleanly
        composerInput.tap()
        XCTAssertTrue(ensureExists(dismissKeyboardBtn, timeout: 4), "Dismiss button should reappear on refocus")
        emptyState.tap()
        XCTAssertTrue(
            dismissKeyboardBtn.waitForNonExistence(timeout: 4),
            "Tapping empty conversation canvas must dismiss keyboard focus"
        )

        // 5. Clipboard image paste via [+] menu & draft attachment persistence across back-navigation
        //    Seed a valid 1x1 PNG onto the Simulator pasteboard, paste via [+] menu, navigate back, and re-enter!
        let attachMenu = app.buttons["conversation-attach-button"]
        XCTAssertTrue(ensureExists(attachMenu, timeout: 4), "Unified [+] menu should exist")

        // First verify empty-clipboard feedback gracefully when pasteboard has no image
        UIPasteboard.general.items = []
        attachMenu.tap()
        let pasteImageMenuBtn = app.buttons["composer-menu-paste-image"].waitForExistence(timeout: 2)
            ? app.buttons["composer-menu-paste-image"]
            : app.buttons["Paste Clipboard Image"]
        XCTAssertTrue(ensureExists(pasteImageMenuBtn, timeout: 4), "Paste Clipboard Image entry should appear in [+] menu")
        pasteImageMenuBtn.tap()

        let feedbackBanner = app.descendants(matching: .any)["conversation-composer-feedback-banner"]
        XCTAssertTrue(ensureExists(feedbackBanner, timeout: 4), "Empty clipboard paste should show clear feedback banner")

        // Now place a PNG image on clipboard, paste via [+] menu -> verify pending attachment chip renders
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24))
        let testImage = renderer.image { ctx in
            UIColor.systemBlue.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 24, height: 24))
        }
        UIPasteboard.general.image = testImage

        attachMenu.tap()
        let pasteImageMenuBtn2 = app.buttons["composer-menu-paste-image"].waitForExistence(timeout: 2)
            ? app.buttons["composer-menu-paste-image"]
            : app.buttons["Paste Clipboard Image"]
        XCTAssertTrue(ensureExists(pasteImageMenuBtn2, timeout: 4), "Paste Clipboard Image entry should appear in [+] menu")
        pasteImageMenuBtn2.tap()

        // On iOS 16+, reading a pasteboard populated by the XCUITest runner process may present a
        // SpringBoard paste-permission alert localized to the Simulator's OS language (independent of `-nous-locale`).
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let pasteAlert = springboard.alerts.firstMatch
        if pasteAlert.waitForExistence(timeout: 2.5) {
            let localizedAllowLabels = ["Allow Paste", "允许粘贴", "允許貼上"]
            if let matched = localizedAllowLabels
                .map({ pasteAlert.buttons[$0] })
                .first(where: { $0.exists && $0.isHittable }) {
                matched.tap()
            } else if pasteAlert.buttons.count >= 2 {
                // iOS paste alert layout: button 0 = "Don't Allow Paste", button 1 = "Allow Paste"
                pasteAlert.buttons.element(boundBy: 1).tap()
            } else if pasteAlert.buttons.firstMatch.exists {
                pasteAlert.buttons.firstMatch.tap()
            }
        }

        let attachmentsStrip = app.descendants(matching: .any)["conversation-pending-attachments-strip"]
        XCTAssertTrue(
            ensureExists(attachmentsStrip, timeout: 6),
            "Pasting a clipboard image must upload and render thumbnail preview chip in composer"
        )

        // Type draft text too, navigate back to Sessions, then re-enter the newly created session -> BOTH text & image must persist!
        composerInput.tap()
        composerInput.typeText("Keep draft image")
        dismissKeyboardBtn.tap()

        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(ensureExists(sessionsList, timeout: 5), "Should return to Sessions list")

        let createdRow = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'session-row-sess_demo_'")).firstMatch
        XCTAssertTrue(ensureExists(createdRow, timeout: 4), "Newly created session row should appear in Sessions list")
        createdRow.tap()

        XCTAssertTrue(
            ensureExists(attachmentsStrip, timeout: 5),
            "Uploaded draft image attachment MUST persist after leaving the session and returning"
        )
        let restoredDraft = (app.descendants(matching: .any)["conversation-composer-input"].value as? String) ?? ""
        XCTAssertTrue(restoredDraft.contains("Keep draft image"), "Draft text must also persist alongside draft attachment")
    }

    // MARK: - 23. 1-Tap Hub Menu Switching, Tap-to-Dictate Mic Feedback & iPad Full-Width Toggle

    func testOneTapHubMenuSwitchingVoiceMicTapResponseAndIPadFullWidthToggle() {
        let app = launchShowcase(route: "sessions", theme: "light", locale: "en")

        // 1. Direct 1-tap Hub switch via native Menu (zero modal HubSwitcherSheet)
        let isPadLayout = app.buttons["ipad-toggle-full-width-button"].waitForExistence(timeout: 3)
        if isPadLayout {
            let fullWidthBtn = app.buttons["ipad-toggle-full-width-button"]
            XCTAssertTrue(fullWidthBtn.exists, "iPad detail toolbar must expose 1-tap full-width collapse toggle")
            fullWidthBtn.tap()

            let collapsedHubMenu = app.buttons["ipad-collapsed-hub-switcher"]
            XCTAssertTrue(
                ensureExists(collapsedHubMenu, timeout: 5),
                "Collapsing iPad left panels to full-width must surface the 1-tap Hub switcher Menu in detail toolbar"
            )
            collapsedHubMenu.tap()

            let workHubItem = app.buttons["hub-switcher-menu-hub-hub_lab_intranet"].waitForExistence(timeout: 2)
                ? app.buttons["hub-switcher-menu-hub-hub_lab_intranet"]
                : app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Lab Intranet")).firstMatch
            XCTAssertTrue(ensureExists(workHubItem, timeout: 4), "1-tap Hub Menu should list secondary Lab Intranet Hub")
            workHubItem.tap()

            // Expand left panel back to split mode
            fullWidthBtn.tap()
        } else {
            let hubCapsule = app.buttons["hub-switcher-capsule"]
            XCTAssertTrue(ensureExists(hubCapsule, timeout: 8), "iPhone Hub switcher capsule Menu should exist")
            hubCapsule.tap()

            let workHubItem = app.buttons["hub-switcher-menu-hub-hub_lab_intranet"].waitForExistence(timeout: 2)
                ? app.buttons["hub-switcher-menu-hub-hub_lab_intranet"]
                : app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Lab Intranet")).firstMatch
            XCTAssertTrue(ensureExists(workHubItem, timeout: 4), "1-tap Hub Menu should list secondary Lab Intranet Hub")
            workHubItem.tap()

            // Verify HubSwitcherSheet still opens via Manage Hubs… and full right-side row tap works
            hubCapsule.tap()
            let manageHubsBtn = app.buttons["hub-switcher-manage-hubs"].waitForExistence(timeout: 2)
                ? app.buttons["hub-switcher-manage-hubs"]
                : app.buttons["Manage Hubs…"]
            XCTAssertTrue(ensureExists(manageHubsBtn, timeout: 4), "Hub Menu must expose Manage Hubs…")
            manageHubsBtn.tap()

            let homeRow = app.buttons["hub-switcher-sheet-row-hub_studio_main"]
            XCTAssertTrue(ensureExists(homeRow, timeout: 4), "HubSwitcherSheet must display Studio Hub row")
            // Tap the right side (85% across the row) to verify full-row hit target
            homeRow.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)).tap()
            XCTAssertTrue(
                homeRow.waitForNonExistence(timeout: 4),
                "Tapping the right side of a Hub row in HubSwitcherSheet must switch & dismiss the sheet"
            )
        }
        app.terminate()

        // 2. Short tap (< 150ms) on composer mic button must immediately respond (HUD or error banner — never silent!)
        let convApp = launchShowcase(route: "conversation", theme: "light", locale: "en")
        let voiceBtn = convApp.descendants(matching: .any)["conversation-voice-hold-button"]
        XCTAssertTrue(ensureExists(voiceBtn, timeout: 8), "Composer microphone button should exist")
        voiceBtn.tap()

        // Dismiss system Microphone / Speech permission prompt if presented by SpringBoard on Simulator
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for _ in 0..<2 {
            let permAlert = springboard.alerts.firstMatch
            if permAlert.waitForExistence(timeout: 1.5) {
                if permAlert.buttons.firstMatch.exists {
                    permAlert.buttons.firstMatch.tap()
                }
            } else {
                break
            }
        }

        let voiceHud = convApp.descendants(matching: .any)["conversation-voice-hud"]
        let voiceErr = convApp.descendants(matching: .any)["conversation-voice-error-banner"]
        let responded = voiceHud.waitForExistence(timeout: 4) || voiceErr.waitForExistence(timeout: 4)
        XCTAssertTrue(
            responded,
            "Short tap on composer microphone button must immediately show dictation HUD or a visible permission/audio error banner"
        )
    }

    // MARK: - Quick Forward Settings & Share Handoff Sheet

    func testQuickForwardSettingsAndShareHandoffSheet() {
        // 1. Verify Settings -> Quick Forward drill-down, controls & Zero-Switch guide
        let settingsApp = launchShowcase(route: "settings", theme: "light", locale: "en")
        let qfRow = settingsApp.buttons["settings-quick-forward-row"]
        XCTAssertTrue(ensureExists(qfRow, timeout: 8), "Settings must show Quick Forward row")
        qfRow.tap()

        XCTAssertTrue(
            ensureExists(settingsApp.descendants(matching: .any)["qf-default-hub-picker"], timeout: 5),
            "Quick Forward settings must display Default Hub picker"
        )
        XCTAssertTrue(
            ensureExists(settingsApp.descendants(matching: .any)["qf-default-action-picker"], timeout: 3),
            "Quick Forward settings must display Default Action picker"
        )
        XCTAssertTrue(
            ensureExists(settingsApp.switches["qf-autosend-toggle"], timeout: 3),
            "Quick Forward settings must display Auto-Send from Share Sheet toggle"
        )
        settingsApp.terminate()

        // 2. Verify upgraded ShareHandoffSheetView (Hub/Bot pickers, 4 action chips, Save as Default)
        let shareApp = launchShowcase(route: "shareHandoff", theme: "light", locale: "en")
        XCTAssertTrue(
            ensureExists(shareApp.descendants(matching: .any)["share-handoff-sheet"], timeout: 8),
            "Share Handoff sheet should present"
        )
        XCTAssertTrue(
            ensureExists(shareApp.buttons["share-handoff-action-quick_summary"], timeout: 4),
            "Quick Summary action chip must exist"
        )
        XCTAssertTrue(
            ensureExists(shareApp.buttons["share-handoff-action-deep_dive"], timeout: 3),
            "Deep Dive action chip must exist"
        )
        XCTAssertTrue(
            ensureExists(shareApp.buttons["share-handoff-action-devils_advocate"], timeout: 3),
            "Devil's Advocate action chip must exist"
        )
        XCTAssertTrue(
            ensureExists(shareApp.buttons["share-handoff-action-save_only"], timeout: 3),
            "Save Only action chip must exist"
        )
        XCTAssertTrue(
            ensureExists(shareApp.switches["share-handoff-save-default-toggle"], timeout: 3),
            "Save as Default toggle must exist"
        )
    }

    // MARK: - Swift 6 Non-MainActor Clipboard Detection Regression Test

    func testClipboardProbableURLDetectionDoesNotTrapUnderSwift6() {
        UIPasteboard.general.string = "https://example.com/swift6-clipboard-regression-check"
        defer { UIPasteboard.general.items = [] }

        let app = XCUIApplication()
        app.launchArguments = [
            "-nous-showcase",
            "-nous-disable-animations",
            "-nous-route", "sessions",
            "-nous-enable-clipboard-catch",
            "-nous-theme", "light",
            "-nous-locale", "en",
        ]
        app.launch()

        // Must stay alive (no SIGTRAP / _dispatch_assert_queue_fail on com.apple.UIKit.pasteboard.completion-queue)
        let catchPill = app.descendants(matching: .any)["clipboard-smart-catch-pill"]
        XCTAssertTrue(
            ensureExists(catchPill, timeout: 8),
            "UIPasteboard.detectPatterns completion must run off @MainActor without trapping and show the Clipboard Smart-Catch Pill"
        )
        XCTAssertEqual(app.state, .runningForeground, "App must remain running in foreground after clipboard pattern detection")

        let dismissButton = app.buttons["clipboard-smart-catch-dismiss-button"]
        XCTAssertTrue(ensureExists(dismissButton, timeout: 3), "Clipboard Smart-Catch Pill must expose Dismiss button")
        dismissButton.tap()
        XCTAssertTrue(
            catchPill.waitForNonExistence(timeout: 4),
            "Dismissing Clipboard Smart-Catch Pill must hide the floating pill"
        )
    }

    // MARK: - Rapid Repeated Hub Switching With Open Conversation (iPad 3-Column & iPhone Regression)

    func testRapidHubSwitchingWithOpenConversationDoesNotCrash() {
        let app = launchShowcase(route: "hubSwitchStress", theme: "light", locale: "en")

        let scrollView = app.descendants(matching: .any)["conversation-scroll-view"]
        XCTAssertTrue(
            ensureExists(scrollView, timeout: 8),
            "Initial conversation scroll view must mount cleanly on hubSwitchStress route"
        )

        let isPadLayout = app.buttons["ipad-toggle-full-width-button"].waitForExistence(timeout: 2)
        if isPadLayout {
            // iPad cockpit defaults to `.doubleColumn` where the detail toolbar exposes `ipad-collapsed-hub-switcher`
            // (and `.all` exposes `ipad-sidebar-hub-switcher`). Prefer the visible toolbar switcher and fall back to
            // the sidebar switcher if expanded, keeping `conversation-scroll-view` mounted across rapid Hub switches.
            let collapsedSwitcher = app.buttons["ipad-collapsed-hub-switcher"]
            let sidebarSwitcher = app.buttons["ipad-sidebar-hub-switcher"]
            let hubSwitcher: XCUIElement
            if ensureExists(collapsedSwitcher, timeout: 4) {
                hubSwitcher = collapsedSwitcher
            } else {
                XCTAssertTrue(
                    ensureExists(sidebarSwitcher, timeout: 4),
                    "iPad Hub switcher should be visible in detail toolbar or sidebar"
                )
                hubSwitcher = sidebarSwitcher
            }

            let switchSequence: [(hubId: String, label: String)] = [
                ("hub_lab_intranet", "Lab Intranet"),
                ("hub_studio_main", "Studio Hub"),
                ("hub_lab_intranet", "Lab Intranet"),
                ("hub_studio_main", "Studio Hub"),
                ("hub_lab_intranet", "Lab Intranet"),
                ("hub_studio_main", "Studio Hub"),
            ]

            for target in switchSequence {
                XCTAssertTrue(
                    ensureExists(hubSwitcher, timeout: 4),
                    "iPad Hub switcher should remain accessible before switching to \(target.label)"
                )
                hubSwitcher.tap()
                let menuItem = app.buttons["hub-switcher-menu-hub-\(target.hubId)"].waitForExistence(timeout: 2)
                    ? app.buttons["hub-switcher-menu-hub-\(target.hubId)"]
                    : app.buttons.containing(NSPredicate(format: "label CONTAINS %@", target.label)).firstMatch
                XCTAssertTrue(ensureExists(menuItem, timeout: 4), "Hub switcher menu should list \(target.label)")
                menuItem.tap()

                XCTAssertEqual(app.state, .runningForeground, "App must stay alive (zero SIGABRT List scroll crash) after switching to \(target.label)")
                XCTAssertTrue(
                    ensureExists(scrollView, timeout: 6),
                    "Conversation List should cleanly hydrate after switching to \(target.label)"
                )
            }
        } else {
            // iPhone NavigationStack: pop from open conversation -> switch Hub (auto-pushes target Hub conversation) -> repeat rapidly
            let switchSequence: [(hubId: String, label: String)] = [
                ("hub_lab_intranet", "Lab Intranet"),
                ("hub_studio_main", "Studio Hub"),
                ("hub_lab_intranet", "Lab Intranet"),
                ("hub_studio_main", "Studio Hub"),
            ]

            for target in switchSequence {
                // Pop back to SessionsListView where hub-switcher-capsule lives
                let backButton = app.navigationBars.buttons.element(boundBy: 0)
                if backButton.exists && backButton.isHittable {
                    backButton.tap()
                }

                let hubCapsule = app.buttons["hub-switcher-capsule"]
                XCTAssertTrue(ensureExists(hubCapsule, timeout: 5), "iPhone Hub switcher capsule should appear on SessionsListView")
                hubCapsule.tap()

                let menuItem = app.buttons["hub-switcher-menu-hub-\(target.hubId)"].waitForExistence(timeout: 2)
                    ? app.buttons["hub-switcher-menu-hub-\(target.hubId)"]
                    : app.buttons.containing(NSPredicate(format: "label CONTAINS %@", target.label)).firstMatch
                XCTAssertTrue(ensureExists(menuItem, timeout: 4), "Hub switcher menu should list \(target.label)")
                menuItem.tap()

                XCTAssertEqual(app.state, .runningForeground, "App must stay alive (zero SIGABRT List scroll crash) after switching to \(target.label)")
                XCTAssertTrue(
                    ensureExists(scrollView, timeout: 6),
                    "Target Hub conversation must cleanly auto-push and render after switching to \(target.label)"
                )
            }
        }
    }
}
