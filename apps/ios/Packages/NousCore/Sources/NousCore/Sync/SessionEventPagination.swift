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
