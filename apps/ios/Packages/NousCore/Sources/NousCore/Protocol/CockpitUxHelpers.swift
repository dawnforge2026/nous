import Foundation

// MARK: - 1. Hub Switcher Ordering & Direct Switch Helpers

public enum HubSwitcherHelper {
    public enum SelectionAction: Equatable, Sendable {
        case noopAlreadyActive
        case switchToHub(hubId: String)
    }

    /// Returns `true` when inline 1-tap menu switching should replace opening a full modal sheet first.
    public static func shouldUseInlineMenu(hubCount: Int) -> Bool {
        hubCount > 1
    }

    /// Deduplicates paired Hubs by ID and promotes the currently active Hub to the top
    /// while preserving the relative order of all remaining Hubs.
    public static func orderedHubs(_ hubs: [HubProfile], activeHubId: String?) -> [HubProfile] {
        var seen = Set<String>()
        var unique: [HubProfile] = []
        unique.reserveCapacity(hubs.count)
        for hub in hubs {
            if seen.insert(hub.id).inserted {
                unique.append(hub)
            }
        }

        guard let activeId = activeHubId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !activeId.isEmpty,
              let idx = unique.firstIndex(where: { $0.id == activeId }),
              idx > 0 else {
            return unique
        }

        let active = unique.remove(at: idx)
        unique.insert(active, at: 0)
        return unique
    }

    /// Resolves whether tapping a Hub item should trigger a direct Hub switch or no-op.
    public static func resolveHubSelection(
        targetHubId: String,
        activeHubId: String?,
        availableHubs: [HubProfile]
    ) -> SelectionAction {
        let trimmedTarget = targetHubId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTarget.isEmpty else { return .noopAlreadyActive }
        guard trimmedTarget != activeHubId else { return .noopAlreadyActive }
        guard availableHubs.contains(where: { $0.id == trimmedTarget }) else {
            return .noopAlreadyActive
        }
        return .switchToHub(hubId: trimmedTarget)
    }

    /// Formats the compact secondary subtitle for Hub Switcher Menu rows (e.g. `"home · LAN + Relay"`).
    public static func subtitle(for hub: HubProfile, boundaryLabel: String) -> String {
        let profile = hub.profileName.trimmingCharacters(in: .whitespacesAndNewlines)
        let boundary = boundaryLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if profile.isEmpty {
            return boundary
        }
        if boundary.isEmpty {
            return profile
        }
        return "\(profile) · \(boundary)"
    }
}

// MARK: - 2. iPad Split-View Full-Width Collapse / Expand State Helper

/// Platform-agnostic mirror of SwiftUI `NavigationSplitViewVisibility` so iPad collapse/expand
/// transitions and toolbar visibility rules are deterministically unit-testable in `NousCore`.
public enum IPadSplitVisibilityMode: Equatable, Sendable {
    /// Default initial iPad split-view layout: folds the leftmost workspace sidebar so the
    /// Sessions list and Conversation detail show side-by-side immediately, while the detail
    /// toolbar surfaces the Hub Switcher Menu and Voice trigger.
    public static let defaultInitial: IPadSplitVisibilityMode = .doubleColumn

    case automatic
    case all
    case doubleColumn
    case detailOnly

    /// `true` when both sidebar and middle content list are collapsed for full-width detail reading.
    public var isDetailFullWidth: Bool {
        self == .detailOnly
    }

    /// Detail toolbar shows the compact Hub Switcher Menu whenever the persistent 3-column sidebar
    /// is not pinned open (`.doubleColumn`, `.detailOnly`, or `.automatic`).
    public var showsDetailToolbarHubSwitcher: Bool {
        self != .all
    }

    /// 1-tap toggle between full-width `.detailOnly` and side-by-side `.doubleColumn`.
    /// Collapses from `.all` / `.doubleColumn` / `.automatic` -> `.detailOnly`,
    /// and expands from `.detailOnly` -> `.doubleColumn`.
    public func toggledFullWidth() -> IPadSplitVisibilityMode {
        switch self {
        case .detailOnly:
            return .doubleColumn
        case .all, .doubleColumn, .automatic:
            return .detailOnly
        }
    }
}

// MARK: - 3. Composer Voice Button State Machine (Tap-to-Dictate + Press-and-Hold)

public enum ComposerVoiceCaptureMode: Equatable, Sendable {
    case idle
    /// Initial touch down on the mic button; waiting up to `holdThresholdNanoseconds` (150ms)
    /// to disambiguate a short tap (hands-free dictation) from a press-and-hold gesture.
    case pendingTouch
    /// User held >= 150ms: hold-to-speak mode (slide up > 60pt to cancel, release to finish).
    case holding(cancelling: Bool)
    /// User short-tapped (< 150ms) or activated via VoiceOver: hands-free toggle dictation mode.
    /// `stopArmed` becomes `true` on a fresh touch-down on the mic button so releasing finishes capture.
    case tapDictating(stopArmed: Bool)
}

public enum ComposerVoiceTransitionAction: Equatable, Sendable {
    case none
    /// Schedule the 150ms hold timer.
    case scheduleHoldDelay
    /// Cancel any pending hold timer and begin live speech capture.
    case startCapture(isTapMode: Bool)
    /// Update the slide-up cancel indicator during press-and-hold (with haptic selection feedback).
    case updateCancelHighlight(Bool)
    /// Stop listening, finalize transcript, and send or open the voice confirm bar.
    case finishCapture
    /// Abort listening immediately and discard any partial transcript.
    case cancelCapture
}

/// Deterministic state machine unifying Tap-to-Dictate (< 150ms) and Hold-to-Speak (>= 150ms)
/// on the conversation composer microphone button without race conditions or dead taps.
public struct ComposerVoiceInteractionStateMachine: Equatable, Sendable {
    public static let holdThresholdNanoseconds: UInt64 = 150_000_000
    public static let cancelDragUpThresholdPt: Double = -60.0
    public static let maxTapMovementDistancePt: Double = 36.0

    public private(set) var mode: ComposerVoiceCaptureMode

    public init(mode: ComposerVoiceCaptureMode = .idle) {
        self.mode = mode
    }

    public var isActive: Bool {
        switch mode {
        case .holding, .tapDictating:
            return true
        case .idle, .pendingTouch:
            return false
        }
    }

    public var isHolding: Bool {
        if case .holding = mode { return true }
        return false
    }

    public var isTapDictating: Bool {
        if case .tapDictating = mode { return true }
        return false
    }

    public var isCancellingHoldDrag: Bool {
        if case .holding(let cancelling) = mode { return cancelling }
        return false
    }

    public var isPendingTouch: Bool {
        mode == .pendingTouch
    }

    /// Invoked on `DragGesture(minimumDistance: 0).onChanged`.
    public mutating func handleTouchChanged(translationHeight: Double) -> ComposerVoiceTransitionAction {
        switch mode {
        case .idle:
            mode = .pendingTouch
            return .scheduleHoldDelay

        case .pendingTouch:
            return .none

        case .holding(let wasCancelling):
            let nextCancelling = translationHeight < Self.cancelDragUpThresholdPt
            if nextCancelling != wasCancelling {
                mode = .holding(cancelling: nextCancelling)
                return .updateCancelHighlight(nextCancelling)
            }
            return .none

        case .tapDictating(let stopArmed):
            if !stopArmed {
                mode = .tapDictating(stopArmed: true)
            }
            return .none
        }
    }

    /// Invoked when the 150ms hold timer fires while the touch is still active.
    public mutating func handleHoldTimerFired(currentTranslationHeight: Double) -> ComposerVoiceTransitionAction {
        guard mode == .pendingTouch else { return .none }
        let cancelling = currentTranslationHeight < Self.cancelDragUpThresholdPt
        mode = .holding(cancelling: cancelling)
        return .startCapture(isTapMode: false)
    }

    /// Invoked on `DragGesture(minimumDistance: 0).onEnded`.
    public mutating func handleTouchEnded(
        translationWidth: Double = 0,
        translationHeight: Double = 0
    ) -> ComposerVoiceTransitionAction {
        switch mode {
        case .idle:
            return .none

        case .pendingTouch:
            let distance = hypot(translationWidth, translationHeight)
            if distance > Self.maxTapMovementDistancePt {
                // Swipe/scroll (e.g. downward keyboard dismiss drag) — do not start dictation.
                mode = .idle
                return .none
            }
            mode = .tapDictating(stopArmed: false)
            return .startCapture(isTapMode: true)

        case .holding(let cancelling):
            mode = .idle
            return cancelling ? .cancelCapture : .finishCapture

        case .tapDictating(let stopArmed):
            guard stopArmed else { return .none }
            mode = .idle
            return .finishCapture
        }
    }

    /// Invoked when the user taps the inline "Done / 完成" button in the dictation HUD.
    public mutating func finishFromControl() -> ComposerVoiceTransitionAction {
        switch mode {
        case .holding, .tapDictating:
            mode = .idle
            return .finishCapture
        case .pendingTouch:
            mode = .idle
            return .none
        case .idle:
            return .none
        }
    }

    /// Invoked when the user taps the inline "Cancel / 取消" button, leaves the view, or backgrounds the app.
    public mutating func cancelFromControl() -> ComposerVoiceTransitionAction {
        switch mode {
        case .holding, .tapDictating:
            mode = .idle
            return .cancelCapture
        case .pendingTouch:
            mode = .idle
            return .none
        case .idle:
            return .none
        }
    }

    /// Invoked when VoiceOver activates the microphone button directly.
    public mutating func toggleForAccessibility() -> ComposerVoiceTransitionAction {
        switch mode {
        case .idle, .pendingTouch:
            mode = .tapDictating(stopArmed: false)
            return .startCapture(isTapMode: true)
        case .holding, .tapDictating:
            mode = .idle
            return .finishCapture
        }
    }

    /// Resets back to `.idle` if speech capture fails to start (e.g. permission denied or no audio input).
    public mutating func handleCaptureStartFailed() {
        mode = .idle
    }
}
