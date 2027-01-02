import Foundation

/// Shared, pure session event pagination & non-destructive merge state machine
/// used by SideChat (and reusable across any paginated conversation timeline).
///
/// Guarantees:
/// - Initial load & live WS/poll refreshes merge non-destructively without wiping
///   previously loaded older history pages.
/// - Reaching the beginning of history (`hasMoreEarlier == false`) is preserved
///   across subsequent tail refreshes unless a newer `rollback` event resets history.
/// - Upward `beforeSeq` pagination deduplicates by `seq`, sorts ascending, and
///   flips `hasMoreEarlier = false` when empty or when `earliestLoadedSeq` does not decrease.
public struct SessionEventPaginationState: Equatable, Sendable {
    public var events: [SessionEvent]
    public var hasMoreEarlier: Bool
    public var hasLoadedEarlier: Bool
    public var earliestLoadedSeq: Int?
    public var latestLoadedSeq: Int

    public init(
        events: [SessionEvent] = [],
        hasMoreEarlier: Bool = false,
        hasLoadedEarlier: Bool = false
    ) {
        self.events = events
        self.hasMoreEarlier = hasMoreEarlier
        self.hasLoadedEarlier = hasLoadedEarlier
        self.earliestLoadedSeq = events.filter { $0.seq > 0 }.map(\.seq).min()
        self.latestLoadedSeq = events.filter { $0.seq > 0 }.map(\.seq).max() ?? 0
    }

    public struct TailMergeResult: Equatable, Sendable {
        public let didAppendNewerTail: Bool
        public let resetLoadedEarlier: Bool
    }

    public struct PrependMergeResult: Equatable, Sendable {
        public let didPrepend: Bool
        public let addedCount: Int
        public let earliestSeqChanged: Bool
    }

    /// Merges an initial load or live WS / polling tail refresh response into the current state.
    @discardableResult
    public mutating func applyInitialOrRefresh(
        incoming: [SessionEvent],
        hasMore: Bool
    ) -> TailMergeResult {
        let prevLatestSeq = latestLoadedSeq

        if !hasLoadedEarlier || events.isEmpty {
            let merged = MultiHubStore.mergeSessionEvents(existing: [], incoming: incoming)
            events = merged
            hasMoreEarlier = hasMore
            hasLoadedEarlier = false
            earliestLoadedSeq = merged.filter { $0.seq > 0 }.map(\.seq).min()
            latestLoadedSeq = merged.filter { $0.seq > 0 }.map(\.seq).max() ?? 0
            return TailMergeResult(
                didAppendNewerTail: latestLoadedSeq > prevLatestSeq,
                resetLoadedEarlier: false
            )
        }

        if incoming.isEmpty {
            // Preserve previously loaded events on an empty transient refresh unless caller explicitly cleared.
            return TailMergeResult(didAppendNewerTail: false, resetLoadedEarlier: false)
        }

        let prevMaxRollbackSeq = events
            .filter { $0.kind == "rollback" }
            .map(\.seq)
            .max() ?? -1
        let incomingMaxRollbackSeq = incoming
            .filter { $0.kind == "rollback" }
            .map(\.seq)
            .max() ?? -1

        if incomingMaxRollbackSeq > prevMaxRollbackSeq {
            let merged = MultiHubStore.mergeSessionEvents(existing: [], incoming: incoming)
            events = merged
            hasMoreEarlier = hasMore
            hasLoadedEarlier = false
            earliestLoadedSeq = merged.filter { $0.seq > 0 }.map(\.seq).min()
            latestLoadedSeq = merged.filter { $0.seq > 0 }.map(\.seq).max() ?? 0
            return TailMergeResult(
                didAppendNewerTail: latestLoadedSeq > prevLatestSeq,
                resetLoadedEarlier: true
            )
        }

        // Non-destructive merge: keep older loaded pages whose seq < incomingMinSeq and preserve `hasMoreEarlier`.
        let merged = MultiHubStore.mergeSessionEvents(existing: events, incoming: incoming)
        events = merged
        earliestLoadedSeq = merged.filter { $0.seq > 0 }.map(\.seq).min()
        latestLoadedSeq = merged.filter { $0.seq > 0 }.map(\.seq).max() ?? 0
        return TailMergeResult(
            didAppendNewerTail: latestLoadedSeq > prevLatestSeq,
            resetLoadedEarlier: false
        )
    }

    /// Prepends an older page fetched via `beforeSeq` into `events`.
    @discardableResult
    public mutating func applyOlderPage(
        older: [SessionEvent],
        hasMore: Bool
    ) -> PrependMergeResult {
        if older.isEmpty {
            hasLoadedEarlier = true
            hasMoreEarlier = false
            return PrependMergeResult(didPrepend: false, addedCount: 0, earliestSeqChanged: false)
        }

        let prevCount = events.count
        let prevEarliest = earliestLoadedSeq
        let merged = MultiHubStore.mergeSessionEvents(existing: events, incoming: older)
        events = merged
        hasLoadedEarlier = true
        earliestLoadedSeq = merged.filter { $0.seq > 0 }.map(\.seq).min()
        latestLoadedSeq = merged.filter { $0.seq > 0 }.map(\.seq).max() ?? 0

        let addedCount = max(0, merged.count - prevCount)
        let earliestChanged: Bool = {
            guard let nextEarliest = earliestLoadedSeq else { return false }
            guard let prevEarliest else { return true }
            return nextEarliest < prevEarliest
        }()

        hasMoreEarlier = hasMore && earliestChanged
        return PrependMergeResult(
            didPrepend: addedCount > 0 || earliestChanged,
            addedCount: addedCount,
            earliestSeqChanged: earliestChanged
        )
    }

    /// Appends an optimistic local event (seq == 0) while preserving loaded history.
    public mutating func appendOptimistic(_ event: SessionEvent) {
        events.append(event)
    }
}

// MARK: - Pure Scroll Geometry & Hysteresis Bottom-Pin Policy

/// Pure, unit-testable scroll metrics snapshot fed from `List` (`UICollectionView`) scroll geometry.
public struct ConversationScrollMetrics: Equatable, Sendable {
    public let offsetY: Double
    public let contentHeight: Double
    public let containerHeight: Double
    public let topInset: Double
    public let bottomInset: Double

    public init(
        offsetY: Double,
        contentHeight: Double,
        containerHeight: Double,
        topInset: Double,
        bottomInset: Double
    ) {
        self.offsetY = offsetY
        self.contentHeight = contentHeight
        self.containerHeight = containerHeight
        self.topInset = topInset
        self.bottomInset = bottomInset
    }

    public var viewportHeight: Double {
        max(0, containerHeight - topInset)
    }

    public var scrollableHeight: Double {
        contentHeight + bottomInset
    }

    public var maxOffsetY: Double {
        max(0, scrollableHeight - viewportHeight)
    }

    public var distanceFromBottom: Double {
        maxOffsetY - offsetY
    }
}

/// Deterministic decision produced by `ConversationScrollPolicy.evaluate`.
public struct ConversationScrollDecision: Equatable, Sendable {
    public let isViewportShort: Bool
    public let distanceFromBottom: Double
    public let isUserUpwardScroll: Bool
    public let isUserDownwardScroll: Bool
    public let nextPinnedToBottom: Bool
    public let shouldCancelPrepend: Bool
    public let shouldTriggerLoadMore: Bool
}

/// Pure scroll hysteresis & top-pagination evaluator shared by `ConversationDetailView` and `SideChatSheetView`.
public enum ConversationScrollPolicy {
    public static func evaluate(
        old: ConversationScrollMetrics,
        new: ConversationScrollMetrics,
        isUserScrolling: Bool,
        wasPinnedToBottom: Bool,
        hasSettledInitialScroll: Bool,
        isStreamingActive: Bool,
        secondsSinceLastExplicitScrollToBottom: Double,
        canLoadMore: Bool,
        isLoadingMore: Bool,
        secondsSinceLastPaginationTrigger: Double
    ) -> ConversationScrollDecision {
        let shortNow = new.containerHeight > 0 && new.containerHeight < 240
        let viewportHeight = new.viewportHeight
        let scrollableHeight = new.scrollableHeight
        let distanceFromBottom = new.distanceFromBottom

        let isUserUpwardScroll = isUserScrolling && (new.offsetY < old.offsetY - 0.5)
        // Only treat positive-offset downward travel as downward scrolling so rubber-band
        // snap-back from negative overscroll at the top never falsely cancels top pagination.
        let isUserDownwardScroll = isUserScrolling && (new.offsetY > old.offsetY + 1) && (new.offsetY > 0)

        var nextPinned = wasPinnedToBottom
        if scrollableHeight <= viewportHeight + 1 {
            nextPinned = true
        } else if wasPinnedToBottom {
            let contentExpandedSignificantly = (new.contentHeight - old.contentHeight) > 80
            let containerStable = abs(new.containerHeight - old.containerHeight) < 2
            let notRecentScrollCommand = secondsSinceLastExplicitScrollToBottom > 0.45
            let expandedCardPushedBottomDown =
                hasSettledInitialScroll
                && !isUserScrolling
                && !isStreamingActive
                && contentExpandedSignificantly
                && containerStable
                && notRecentScrollCommand
                && distanceFromBottom > 120

            if (isUserUpwardScroll && distanceFromBottom > 80) || expandedCardPushedBottomDown {
                nextPinned = false
            }
        } else {
            if distanceFromBottom < 40 && distanceFromBottom > -40 {
                nextPinned = true
            }
        }

        let shouldCancelPrepend = isUserDownwardScroll || nextPinned

        let isPullingOrScrollingUpNearTop = (new.offsetY < old.offsetY) || (new.offsetY < -10)
        let shouldTriggerLoadMore =
            hasSettledInitialScroll
            && canLoadMore
            && !isLoadingMore
            && !isUserDownwardScroll
            && new.offsetY < 240
            && isPullingOrScrollingUpNearTop
            && secondsSinceLastPaginationTrigger >= 0.8

        return ConversationScrollDecision(
            isViewportShort: shortNow,
            distanceFromBottom: distanceFromBottom,
            isUserUpwardScroll: isUserUpwardScroll,
            isUserDownwardScroll: isUserDownwardScroll,
            nextPinnedToBottom: nextPinned,
            shouldCancelPrepend: shouldCancelPrepend,
            shouldTriggerLoadMore: shouldTriggerLoadMore
        )
    }
}

// MARK: - Pure Deferred Scroll Attachment & Generation Guard

/// Pure, unit-testable attachment & generation guard for deferred UIKit `List` (`UICollectionView`)
/// `ScrollViewProxy.scrollTo(...)` execution.
///
/// Structurally prevents `UICollectionView._validateScrollingTargetIndexPath:` `NSInternalInconsistencyException`
/// crashes on Hub switch / session teardown by ensuring:
/// - Only an attached container can issue or execute deferred scroll tickets.
/// - Every `attach(sessionKey:)`, `detach()`, and `invalidatePending()` monotonically increments `generation`.
/// - Every newly issued scroll ticket increments `requestToken`, superseding older pending deferred scrolls or settles.
/// - A container that has transitioned to `.detached` (`onDisappear`) never queues or executes late scroll requests.
public struct ConversationScrollDispatchGuard: Equatable, Sendable {
    public enum LifecycleState: Equatable, Sendable {
        case unattached
        case attached(sessionKey: String)
        case detached
    }

    public struct Ticket: Equatable, Sendable {
        public let sessionKey: String
        public let generation: UInt64
        public let requestToken: UInt64

        public init(sessionKey: String, generation: UInt64, requestToken: UInt64) {
            self.sessionKey = sessionKey
            self.generation = generation
            self.requestToken = requestToken
        }
    }

    public private(set) var state: LifecycleState = .unattached
    public private(set) var generation: UInt64 = 0
    public private(set) var requestToken: UInt64 = 0

    public init() {}

    public var isAttached: Bool {
        if case .attached = state { return true }
        return false
    }

    public var isDetached: Bool {
        state == .detached
    }

    public var activeSessionKey: String? {
        if case .attached(let key) = state { return key }
        return nil
    }

    /// True only before the container's first `attach` (so an early initial-hydration request
    /// arriving before `onAppear` can be replayed once mounted, while a `.detached` disappearing
    /// container always drops late scroll requests).
    public var shouldDeferUntilInitialAttach: Bool {
        state == .unattached
    }

    /// Marks the scroll container as attached for `sessionKey` and invalidates prior generation tickets.
    @discardableResult
    public mutating func attach(sessionKey: String) -> UInt64 {
        state = .attached(sessionKey: sessionKey)
        generation &+= 1
        return generation
    }

    /// Marks the scroll container as detached (e.g. `onDisappear`) and invalidates all pending tickets.
    @discardableResult
    public mutating func detach() -> UInt64 {
        state = .detached
        generation &+= 1
        return generation
    }

    /// Invalidates all pending tickets (e.g. `resetForSession` or Hub switch) while preserving
    /// current attachment state so a mounted container can accept fresh requests after reset.
    @discardableResult
    public mutating func invalidatePending() -> UInt64 {
        generation &+= 1
        return generation
    }

    /// Issues a new coalesced scroll ticket when attached (and optionally matching `expectedSessionKey`).
    /// Calling `issueTicket` invalidates any earlier in-flight scroll ticket via `requestToken`.
    public mutating func issueTicket(expectedSessionKey: String? = nil) -> Ticket? {
        guard case .attached(let currentKey) = state else { return nil }
        if let expectedSessionKey, expectedSessionKey != currentKey {
            return nil
        }
        requestToken &+= 1
        return Ticket(
            sessionKey: currentKey,
            generation: generation,
            requestToken: requestToken
        )
    }

    /// Validates whether a previously issued ticket is still safe to execute after `await Task.yield()`
    /// or a settle delay.
    public func canExecute(_ ticket: Ticket, expectedSessionKey: String? = nil) -> Bool {
        guard case .attached(let currentKey) = state,
              currentKey == ticket.sessionKey,
              generation == ticket.generation,
              requestToken == ticket.requestToken else {
            return false
        }
        if let expectedSessionKey, expectedSessionKey != currentKey {
            return false
        }
        return true
    }

    /// Validates whether a generation-scoped non-bottom scroll (e.g. prepend anchor restore,
    /// highlight jump, or find match) is still safe to execute after yielding.
    public func canExecuteInGeneration(_ expectedGeneration: UInt64, expectedSessionKey: String? = nil) -> Bool {
        guard case .attached(let currentKey) = state,
              generation == expectedGeneration else {
            return false
        }
        if let expectedSessionKey, expectedSessionKey != currentKey {
            return false
        }
        return true
    }
}
