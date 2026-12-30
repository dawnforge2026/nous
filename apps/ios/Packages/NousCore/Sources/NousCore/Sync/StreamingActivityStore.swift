import Foundation
import Observation

/// Fine-grained `@MainActor @Observable` store dedicated exclusively to high-frequency (20Hz+)
/// ephemeral streaming deltas (`text_delta`, `thinking_delta`, `stepCountDelta`, `currentContextTokens`)
/// and live session event notifications.
///
/// Keeping these hot-path mutations isolated from `MultiHubStore.snapshot` guarantees that 20Hz live
/// deltas NEVER invalidate `RootCockpitView`, `SessionsListView`, `NeedsYouView`, `FleetView`,
/// `iPadCockpitView`, or historical timeline rows in `ConversationDetailView`.
@MainActor
@Observable
public final class StreamingActivityStore {
    /// Active selected session's live streamed assistant markdown text.
    public private(set) var streamingText: String = ""
    /// Active selected session's live streamed thinking/reasoning text.
    public private(set) var streamingThinking: String = ""

    /// Live streamed assistant text indexed by `sessionId` (used by active session & Side Chat).
    public private(set) var streamingTextBySession: [String: String] = [:]
    /// Live streamed thinking text indexed by `sessionId`.
    public private(set) var streamingThinkingBySession: [String: String] = [:]

    /// Accumulated ephemeral step count deltas per `sessionId` since the last authoritative snapshot.
    public private(set) var activeStepDeltasBySession: [String: Int] = [:]
    /// Latest ephemeral context token usage per `sessionId`.
    public private(set) var liveContextTokensBySession: [String: Int] = [:]
    /// Peak ephemeral context token usage per `sessionId`.
    public private(set) var peakContextTokensBySession: [String: Int] = [:]

    /// Monotonic counter incremented per `sessionId` whenever a durable event arrives over `/ws/ui`.
    /// Lets auxiliary views (such as `SideChatSheetView`) react immediately without polling caps.
    public private(set) var durableEventVersionBySession: [String: Int] = [:]
    /// Most recently received durable event per `sessionId`.
    public private(set) var latestDurableEventBySession: [String: SessionEvent] = [:]

    public init() {}

    /// Applies an ephemeral `LiveStreamDelta` without ever touching `MultiHubStore.snapshot`.
    public func applyDelta(_ delta: LiveStreamDelta, selectedSessionId: String?) {
        let sid = delta.sessionId
        if delta.stepCountDelta > 0 {
            activeStepDeltasBySession[sid, default: 0] += delta.stepCountDelta
        }
        if let ctxTokens = delta.currentContextTokens, ctxTokens > 0 {
            liveContextTokensBySession[sid] = ctxTokens
            peakContextTokensBySession[sid] = max(peakContextTokensBySession[sid] ?? 0, ctxTokens)
        }
        if let text = delta.textDelta, !text.isEmpty {
            streamingTextBySession[sid, default: ""] += text
            if sid == selectedSessionId {
                streamingText += text
            }
        }
        if let thinking = delta.thinkingDelta, !thinking.isEmpty {
            streamingThinkingBySession[sid, default: ""] += thinking
            if sid == selectedSessionId {
                streamingThinking += thinking
            }
        }
    }

    /// Sets live text/thinking for the currently selected session (e.g., from initial events fetch or showcase hydration).
    public func setActiveStream(sessionId: String?, text: String, thinking: String) {
        streamingText = text
        streamingThinking = thinking
        guard let sessionId else { return }
        if text.isEmpty {
            streamingTextBySession.removeValue(forKey: sessionId)
        } else {
            streamingTextBySession[sessionId] = text
        }
        if thinking.isEmpty {
            streamingThinkingBySession.removeValue(forKey: sessionId)
        } else {
            streamingThinkingBySession[sessionId] = thinking
        }
    }

    /// Clears live text & thinking buffers for a specific session (and active buffers if selected).
    public func clearStream(for sessionId: String?, selectedSessionId: String?) {
        if let sessionId {
            streamingTextBySession.removeValue(forKey: sessionId)
            streamingThinkingBySession.removeValue(forKey: sessionId)
        }
        if sessionId == nil || sessionId == selectedSessionId {
            if !streamingText.isEmpty { streamingText = "" }
            if !streamingThinking.isEmpty { streamingThinking = "" }
        }
    }

    /// Records a durable event arriving over `/ws/ui` and clears ephemeral buffers on terminal turn events.
    public func recordDurableEvent(_ event: SessionEvent, selectedSessionId: String?) {
        let sid = event.sessionId
        latestDurableEventBySession[sid] = event
        durableEventVersionBySession[sid, default: 0] &+= 1

        if Self.isTerminalTurnEvent(event) {
            clearStream(for: sid, selectedSessionId: selectedSessionId)
        }
    }

    /// Reconciles accumulated ephemeral deltas whenever an authoritative `CachedHubSnapshot` arrives.
    public func reconcileWithAuthoritativeSnapshot(_ snapshot: CachedHubSnapshot) {
        guard !activeStepDeltasBySession.isEmpty || !liveContextTokensBySession.isEmpty || !peakContextTokensBySession.isEmpty else {
            return
        }
        let sessionById = Dictionary(snapshot.sessions.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
        for sid in Array(activeStepDeltasBySession.keys) {
            if sessionById[sid] != nil {
                activeStepDeltasBySession.removeValue(forKey: sid)
            }
        }
        for sid in Array(liveContextTokensBySession.keys) {
            if let sess = sessionById[sid] {
                if !sess.isActiveTurn {
                    liveContextTokensBySession.removeValue(forKey: sid)
                } else if let authTokens = sess.lastTurnContextTokens,
                          let liveTokens = liveContextTokensBySession[sid],
                          authTokens >= liveTokens {
                    liveContextTokensBySession.removeValue(forKey: sid)
                }
            }
        }
        for sid in Array(peakContextTokensBySession.keys) {
            if let sess = sessionById[sid] {
                if !sess.isActiveTurn {
                    peakContextTokensBySession.removeValue(forKey: sid)
                } else if let authPeak = sess.peakContextTokens,
                          let livePeak = peakContextTokensBySession[sid],
                          authPeak >= livePeak {
                    peakContextTokensBySession.removeValue(forKey: sid)
                }
            }
        }
    }

    /// Resets all ephemeral streaming buffers (e.g., on Hub switch or self-destruct).
    public func resetAll() {
        streamingText = ""
        streamingThinking = ""
        streamingTextBySession = [:]
        streamingThinkingBySession = [:]
        activeStepDeltasBySession = [:]
        liveContextTokensBySession = [:]
        peakContextTokensBySession = [:]
        durableEventVersionBySession = [:]
        latestDurableEventBySession = [:]
    }

    /// Effective step count combining authoritative `SessionSummary.stepCount` with live ephemeral deltas.
    public func effectiveStepCount(for session: SessionSummary) -> Int {
        session.stepCount + (activeStepDeltasBySession[session.id] ?? 0)
    }

    /// Effective current context token count incorporating live ephemeral readings.
    public func effectiveContextTokens(for session: SessionSummary) -> Int? {
        if let live = liveContextTokensBySession[session.id], live > 0 {
            return live
        }
        return session.lastTurnContextTokens
    }

    /// Effective peak context token count incorporating live ephemeral readings.
    public func effectivePeakContextTokens(for session: SessionSummary) -> Int? {
        let base = session.peakContextTokens ?? 0
        let live = peakContextTokensBySession[session.id] ?? 0
        let combined = max(base, live)
        return combined > 0 ? combined : nil
    }

    public static func isTerminalTurnEvent(_ event: SessionEvent) -> Bool {
        event.kind == "assistant_final"
            || event.kind == "assistant_msg"
            || event.kind == "error"
            || event.kind == "cancelled"
            || event.isInterruptedUnknownJobState
            || event.kind == "rollback"
    }
}
