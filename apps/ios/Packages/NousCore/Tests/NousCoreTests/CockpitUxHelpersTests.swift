import Foundation
import XCTest
@testable import NousCore

final class CockpitUxHelpersTests: XCTestCase {
    // MARK: - 1. Composer Voice Button State Machine (Tap-to-Dictate vs Press-and-Hold)

    func testShortTapStartsTapDictationAndSecondTapOrDoneFinishes() {
        var machine = ComposerVoiceInteractionStateMachine()
        XCTAssertEqual(machine.mode, .idle)
        XCTAssertFalse(machine.isActive)

        // Touch down schedules 150ms hold delay
        XCTAssertEqual(machine.handleTouchChanged(translationHeight: 0), .scheduleHoldDelay)
        XCTAssertTrue(machine.isPendingTouch)
        XCTAssertFalse(machine.isActive)

        // Release before 150ms (< maxTapMovementDistancePt) enters hands-free tap dictation
        XCTAssertEqual(
            machine.handleTouchEnded(translationWidth: 3, translationHeight: -4),
            .startCapture(isTapMode: true)
        )
        XCTAssertEqual(machine.mode, .tapDictating(stopArmed: false))
        XCTAssertTrue(machine.isActive)
        XCTAssertTrue(machine.isTapDictating)
        XCTAssertFalse(machine.isHolding)

        // Stale hold timer firing after tap release is safely ignored
        XCTAssertEqual(machine.handleHoldTimerFired(currentTranslationHeight: 0), .none)
        XCTAssertEqual(machine.mode, .tapDictating(stopArmed: false))

        // Duplicate onEnded without fresh touch-down does not accidentally finish capture
        XCTAssertEqual(machine.handleTouchEnded(), .none)
        XCTAssertEqual(machine.mode, .tapDictating(stopArmed: false))

        // Second tap on mic button (down -> up) finishes capture cleanly
        XCTAssertEqual(machine.handleTouchChanged(translationHeight: 0), .none)
        XCTAssertEqual(machine.mode, .tapDictating(stopArmed: true))
        XCTAssertEqual(machine.handleTouchEnded(), .finishCapture)
        XCTAssertEqual(machine.mode, .idle)
        XCTAssertFalse(machine.isActive)
    }

    func testTapDictationInlineDoneAndCancelControls() {
        // Inline Done finishes tap dictation
        var machine = ComposerVoiceInteractionStateMachine()
        _ = machine.handleTouchChanged(translationHeight: 0)
        XCTAssertEqual(machine.handleTouchEnded(), .startCapture(isTapMode: true))
        XCTAssertEqual(machine.finishFromControl(), .finishCapture)
        XCTAssertEqual(machine.mode, .idle)
        XCTAssertEqual(machine.finishFromControl(), .none)

        // Inline Cancel aborts tap dictation
        _ = machine.handleTouchChanged(translationHeight: 0)
        XCTAssertEqual(machine.handleTouchEnded(), .startCapture(isTapMode: true))
        XCTAssertEqual(machine.cancelFromControl(), .cancelCapture)
        XCTAssertEqual(machine.mode, .idle)
        XCTAssertEqual(machine.cancelFromControl(), .none)
    }

    func testLargeDragDuringPendingTouchDoesNotTriggerTapDictation() {
        // E.g. user drags downward (> 36pt) across the mic button to dismiss keyboard
        var machine = ComposerVoiceInteractionStateMachine()
        XCTAssertEqual(machine.handleTouchChanged(translationHeight: 0), .scheduleHoldDelay)
        XCTAssertEqual(
            machine.handleTouchEnded(translationWidth: 4, translationHeight: 42),
            .none
        )
        XCTAssertEqual(machine.mode, .idle)
        XCTAssertFalse(machine.isActive)
    }

    func testPressAndHoldThresholdSlideUpCancelAndReleaseFinish() {
        var machine = ComposerVoiceInteractionStateMachine()

        // Touch down -> hold >= 150ms -> enters hold-to-speak mode
        XCTAssertEqual(machine.handleTouchChanged(translationHeight: 0), .scheduleHoldDelay)
        XCTAssertEqual(
            machine.handleHoldTimerFired(currentTranslationHeight: -10),
            .startCapture(isTapMode: false)
        )
        XCTAssertEqual(machine.mode, .holding(cancelling: false))
        XCTAssertTrue(machine.isActive)
        XCTAssertTrue(machine.isHolding)
        XCTAssertFalse(machine.isCancellingHoldDrag)

        // Slide up past -60pt -> cancel highlight ON
        XCTAssertEqual(
            machine.handleTouchChanged(translationHeight: -65),
            .updateCancelHighlight(true)
        )
        XCTAssertTrue(machine.isCancellingHoldDrag)

        // Continued drag above -60pt emits no duplicate haptic action
        XCTAssertEqual(machine.handleTouchChanged(translationHeight: -80), .none)

        // Slide back down -> cancel highlight OFF
        XCTAssertEqual(
            machine.handleTouchChanged(translationHeight: -25),
            .updateCancelHighlight(false)
        )
        XCTAssertFalse(machine.isCancellingHoldDrag)

        // Release while not cancelling -> finishes capture
        XCTAssertEqual(machine.handleTouchEnded(translationHeight: -25), .finishCapture)
        XCTAssertEqual(machine.mode, .idle)

        // Hold + slide up + release -> cancels capture
        _ = machine.handleTouchChanged(translationHeight: 0)
        XCTAssertEqual(
            machine.handleHoldTimerFired(currentTranslationHeight: -75),
            .startCapture(isTapMode: false)
        )
        XCTAssertTrue(machine.isCancellingHoldDrag)
        XCTAssertEqual(machine.handleTouchEnded(translationHeight: -75), .cancelCapture)
        XCTAssertEqual(machine.mode, .idle)
    }

    func testVoiceOverToggleAndCaptureStartFailureRecovery() {
        var machine = ComposerVoiceInteractionStateMachine()

        // VoiceOver toggle ON -> tapDictating
        XCTAssertEqual(machine.toggleForAccessibility(), .startCapture(isTapMode: true))
        XCTAssertTrue(machine.isTapDictating)

        // Permission denied / audio startup failure resets cleanly back to idle
        machine.handleCaptureStartFailed()
        XCTAssertEqual(machine.mode, .idle)
        XCTAssertFalse(machine.isActive)

        // VoiceOver toggle ON then OFF -> finishCapture
        XCTAssertEqual(machine.toggleForAccessibility(), .startCapture(isTapMode: true))
        XCTAssertEqual(machine.toggleForAccessibility(), .finishCapture)
        XCTAssertEqual(machine.mode, .idle)
    }

    // MARK: - 2. iPad Split-View Column Visibility Collapse / Expand Toggle

    func testIPadSplitVisibilityCollapseExpandAndToolbarHubSwitcherRules() {
        // Default initial visibility folds the leftmost workspace sidebar for a clean 2-column layout
        XCTAssertEqual(IPadSplitVisibilityMode.defaultInitial, .doubleColumn)
        XCTAssertTrue(IPadSplitVisibilityMode.defaultInitial.showsDetailToolbarHubSwitcher)
        XCTAssertFalse(IPadSplitVisibilityMode.defaultInitial.isDetailFullWidth)
        XCTAssertEqual(IPadSplitVisibilityMode.defaultInitial.toggledFullWidth(), .detailOnly)

        // From .all (3-column) -> .detailOnly (full-width) -> .doubleColumn (split) -> .detailOnly
        XCTAssertEqual(IPadSplitVisibilityMode.all.toggledFullWidth(), .detailOnly)
        XCTAssertEqual(IPadSplitVisibilityMode.doubleColumn.toggledFullWidth(), .detailOnly)
        XCTAssertEqual(IPadSplitVisibilityMode.automatic.toggledFullWidth(), .detailOnly)
        XCTAssertEqual(IPadSplitVisibilityMode.detailOnly.toggledFullWidth(), .doubleColumn)

        // Round-trip cycle: .all -> .detailOnly -> .doubleColumn -> .detailOnly
        var mode: IPadSplitVisibilityMode = .all
        XCTAssertFalse(mode.isDetailFullWidth)
        XCTAssertFalse(mode.showsDetailToolbarHubSwitcher)

        mode = mode.toggledFullWidth()
        XCTAssertEqual(mode, .detailOnly)
        XCTAssertTrue(mode.isDetailFullWidth)
        XCTAssertTrue(mode.showsDetailToolbarHubSwitcher)

        mode = mode.toggledFullWidth()
        XCTAssertEqual(mode, .doubleColumn)
        XCTAssertFalse(mode.isDetailFullWidth)
        XCTAssertTrue(mode.showsDetailToolbarHubSwitcher)

        mode = mode.toggledFullWidth()
        XCTAssertEqual(mode, .detailOnly)
        XCTAssertTrue(mode.isDetailFullWidth)
        XCTAssertTrue(mode.showsDetailToolbarHubSwitcher)
    }

    // MARK: - 3. Hub Switcher Ordering, Subtitle Formatting & Direct Switch Actions

    func testHubSwitcherOrderingDirectSwitchAndSubtitleFormatting() {
        let hubHome = HubProfile(
            id: "hub_home",
            name: "Home Studio",
            profileName: "home",
            networkBoundary: .lanWithRelay,
            directUrls: ["http://127.0.0.1:8788"],
            relay: nil,
            deviceId: "dev_home",
            deviceFingerprint: String(repeating: "a", count: 64),
            hubFingerprint: nil,
            storagePolicy: .ephemeralEncrypted
        )
        let hubWork = HubProfile(
            id: "hub_work",
            name: "Work Cluster",
            profileName: "work",
            networkBoundary: .intranetOnly,
            directUrls: ["http://127.0.0.1:8787"],
            relay: nil,
            deviceId: "dev_work",
            deviceFingerprint: String(repeating: "b", count: 64),
            hubFingerprint: nil,
            storagePolicy: .memoryOnly
        )
        let hubLab = HubProfile(
            id: "hub_lab",
            name: "Lab Box",
            profileName: "lab",
            networkBoundary: .lan,
            directUrls: ["http://127.0.0.1:8789"],
            relay: nil,
            deviceId: "dev_lab",
            deviceFingerprint: String(repeating: "c", count: 64),
            hubFingerprint: nil,
            storagePolicy: .ephemeralEncrypted
        )

        // Inline menu gate
        XCTAssertFalse(HubSwitcherHelper.shouldUseInlineMenu(hubCount: 0))
        XCTAssertFalse(HubSwitcherHelper.shouldUseInlineMenu(hubCount: 1))
        XCTAssertTrue(HubSwitcherHelper.shouldUseInlineMenu(hubCount: 2))

        // Active Hub promoted first, duplicates removed, relative order preserved for remaining Hubs
        let ordered = HubSwitcherHelper.orderedHubs(
            [hubHome, hubWork, hubLab, hubWork],
            activeHubId: "hub_work"
        )
        XCTAssertEqual(ordered.map(\.id), ["hub_work", "hub_home", "hub_lab"])

        // When active hub is already first or nil/unknown, order stays stable
        XCTAssertEqual(
            HubSwitcherHelper.orderedHubs([hubHome, hubWork], activeHubId: "hub_home").map(\.id),
            ["hub_home", "hub_work"]
        )
        XCTAssertEqual(
            HubSwitcherHelper.orderedHubs([hubHome, hubWork], activeHubId: nil).map(\.id),
            ["hub_home", "hub_work"]
        )

        // Direct switch action resolution
        XCTAssertEqual(
            HubSwitcherHelper.resolveHubSelection(
                targetHubId: "hub_home",
                activeHubId: "hub_home",
                availableHubs: [hubHome, hubWork]
            ),
            .noopAlreadyActive
        )
        XCTAssertEqual(
            HubSwitcherHelper.resolveHubSelection(
                targetHubId: "hub_work",
                activeHubId: "hub_home",
                availableHubs: [hubHome, hubWork]
            ),
            .switchToHub(hubId: "hub_work")
        )
        XCTAssertEqual(
            HubSwitcherHelper.resolveHubSelection(
                targetHubId: "hub_missing",
                activeHubId: "hub_home",
                availableHubs: [hubHome, hubWork]
            ),
            .noopAlreadyActive
        )

        // Compact subtitle formatting
        XCTAssertEqual(
            HubSwitcherHelper.subtitle(for: hubHome, boundaryLabel: "LAN + Relay"),
            "home · LAN + Relay"
        )
        XCTAssertEqual(
            HubSwitcherHelper.subtitle(for: hubHome, boundaryLabel: ""),
            "home"
        )
    }
}
