import Foundation
import NousCore
import Observation
#if canImport(ActivityKit) && os(iOS)
import ActivityKit
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Coordinates iOS Live Activities (Lock Screen + Dynamic Island) and optional App Group
/// WidgetKit snapshots from `MultiHubStore` and `StreamingActivityStore`.
///
/// Strictly degrades to a clean no-op when `areActivitiesEnabled == false`, in Showcase mode,
/// or when no App Group container is configured in `Local.xcconfig`.
@MainActor
@Observable
final class LiveActivityCoordinator {
    private(set) var activeSessionId: String? = nil
    private var lastContentState: NousTurnActivityContentState? = nil
    private var lastWidgetReloadAt: Date = .distantPast
    private var lastWidgetSnapshot: NousWidgetFleetSnapshot? = nil

    #if canImport(ActivityKit) && os(iOS)
    private var currentActivityId: String? = nil
    #endif

    /// Synchronizes both Live Activities and WidgetKit fleet snapshot from current store state.
    func sync(from store: MultiHubStore) {
        updateWidgetSnapshotIfNeeded(from: store)

        guard !store.isShowcaseMode else { return }
        #if canImport(ActivityKit) && os(iOS)
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }

        guard let targetInput = selectTargetTurnInput(from: store) else {
            endActiveActivityIfNeeded(finalStatus: .completed)
            return
        }

        let nextState = NousTurnActivityStateMachine.deriveContentState(from: targetInput)
        if !NousTurnActivityStateMachine.shouldStartOrKeepAlive(for: nextState.status) {
            endActiveActivityIfNeeded(finalStatus: nextState.status)
            return
        }

        if let existingId = currentActivityId, activeSessionId == targetInput.sessionId {
            guard !NousTurnActivityStateMachine.shouldThrottleUpdate(previous: lastContentState, next: nextState) else {
                return
            }
            lastContentState = nextState
            let content = ActivityContent(state: nextState, staleDate: Date().addingTimeInterval(120))
            Task.detached {
                if let activity = Activity<NousTurnActivityAttributes>.activities.first(where: { $0.id == existingId }) {
                    await activity.update(content)
                }
            }
        } else {
            endActiveActivityIfNeeded(finalStatus: .completed, immediate: true)
            startActivity(input: targetInput, initialState: nextState)
        }
        #endif
    }

    func endAllActivities() {
        #if canImport(ActivityKit) && os(iOS)
        endActiveActivityIfNeeded(finalStatus: .completed, immediate: true)
        #endif
    }

    // MARK: - WidgetKit Fleet Snapshot Bridge

    static func buildWidgetSnapshot(from store: MultiHubStore) -> NousWidgetFleetSnapshot? {
        guard let hub = store.activeHub else { return nil }
        let runningSessions = store.snapshot.sessions.filter(\.isActiveTurn)
        let pendingApprovals = store.snapshot.inbox.pendingApprovals
        let hardL2Count = pendingApprovals.filter(\.isHardL2).count
        let activeBotSummary: String? = runningSessions.first.flatMap { sess in
            let botName = store.snapshot.bots.first(where: { $0.id == sess.botId })?.name ?? "Agent"
            return "\(botName) · \(sess.displayTitle)"
        }
        let connectionLabel = store.connectionStatus.badge.label
        let isConnected = store.connectionStatus.badge == .directLan
            || store.connectionStatus.badge == .directVpn
            || store.connectionStatus.badge == .e2eeRelay
        return NousWidgetFleetSnapshot(
            hubName: hub.cleanDisplayName,
            hubId: hub.id,
            connectionLabel: connectionLabel,
            isConnected: isConnected,
            runningSessionsCount: runningSessions.count,
            pendingApprovalsCount: pendingApprovals.count,
            hardL2Count: hardL2Count,
            pendingDecisionsCount: store.snapshot.inbox.pendingDecisions.count,
            failedJobsCount: store.snapshot.inbox.failedJobs.count,
            activeBotSummary: activeBotSummary,
            updatedAt: Date()
        )
    }

    private func updateWidgetSnapshotIfNeeded(from store: MultiHubStore) {
        guard !store.isShowcaseMode else { return }
        guard let snapshot = Self.buildWidgetSnapshot(from: store) else { return }
        let changed = lastWidgetSnapshot?.runningSessionsCount != snapshot.runningSessionsCount
            || lastWidgetSnapshot?.pendingApprovalsCount != snapshot.pendingApprovalsCount
            || lastWidgetSnapshot?.pendingDecisionsCount != snapshot.pendingDecisionsCount
            || lastWidgetSnapshot?.failedJobsCount != snapshot.failedJobsCount
            || lastWidgetSnapshot?.isConnected != snapshot.isConnected
            || lastWidgetSnapshot?.hubName != snapshot.hubName

        let now = Date()
        guard changed || now.timeIntervalSince(lastWidgetReloadAt) > 60 else { return }
        lastWidgetSnapshot = snapshot
        if NousSharedContainerStore.saveWidgetSnapshot(snapshot) {
            lastWidgetReloadAt = now
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadTimelines(ofKind: "NousCommanderWidget")
            #endif
        }
    }

    // MARK: - ActivityKit Helpers

    #if canImport(ActivityKit) && os(iOS)
    private func selectTargetTurnInput(from store: MultiHubStore) -> NousTurnActivityStateMachine.SnapshotInput? {
        let pendingApprovals = store.snapshot.inbox.pendingApprovals
        let activeSessions = store.snapshot.sessions.filter(\.isActiveTurn)

        // Prioritize currently selected active session, then any session awaiting approval, then first running session.
        let chosenSession: SessionSummary?
        if let selectedId = store.selectedSessionId,
           let selected = activeSessions.first(where: { $0.id == selectedId }) {
            chosenSession = selected
        } else if let approvalSession = activeSessions.first(where: { $0.status == "awaiting_approval" }) {
            chosenSession = approvalSession
        } else if let firstActive = activeSessions.first {
            chosenSession = firstActive
        } else if let firstApproval = pendingApprovals.first,
                  let linked = store.snapshot.sessions.first(where: { $0.id == firstApproval.sessionId }) {
            chosenSession = linked
        } else {
            chosenSession = nil
        }

        guard let session = chosenSession else { return nil }
        let botName = store.snapshot.bots.first(where: { $0.id == session.botId })?.name ?? "Nous Agent"
        let isLiveStreaming = !(store.liveStream.streamingTextBySession[session.id]?.isEmpty ?? true)
            || !(store.liveStream.streamingThinkingBySession[session.id]?.isEmpty ?? true)
        let toolSummary = deriveActiveToolSummary(for: session, store: store)
        let startedAt: Date
        if session.id == store.selectedSessionId, let ms = store.activeTurnStartedAtMs, ms > 0 {
            startedAt = Date(timeIntervalSince1970: Double(ms) / 1000.0)
        } else if session.updatedAt > 0 {
            startedAt = Date(timeIntervalSince1970: Double(session.updatedAt) / 1000.0)
        } else {
            startedAt = Date()
        }

        return NousTurnActivityStateMachine.SnapshotInput(
            hubId: store.activeHub?.id,
            sessionId: session.id,
            sessionTitle: session.displayTitle,
            botName: botName,
            sessionStatus: session.status,
            isLiveStreaming: isLiveStreaming,
            activeToolSummary: toolSummary,
            pendingApprovalsCount: pendingApprovals.count,
            startedAt: startedAt
        )
    }

    private func deriveActiveToolSummary(for session: SessionSummary, store: MultiHubStore) -> String? {
        if let approval = store.snapshot.inbox.pendingApprovals.first(where: { $0.sessionId == session.id })
            ?? store.snapshot.inbox.pendingApprovals.first {
            return approval.summary.isEmpty ? approval.toolName : approval.summary
        }
        if let latest = store.liveStream.latestDurableEventBySession[session.id],
           latest.kind == "tool_call",
           let name = latest.payload["toolName"]?.stringValue ?? latest.payload["name"]?.stringValue,
           !name.isEmpty {
            return "Tool: \(name)"
        }
        if !(store.liveStream.streamingTextBySession[session.id]?.isEmpty ?? true) {
            return "Streaming response…"
        }
        if !(store.liveStream.streamingThinkingBySession[session.id]?.isEmpty ?? true) {
            return "Reasoning…"
        }
        return nil
    }

    private func startActivity(
        input: NousTurnActivityStateMachine.SnapshotInput,
        initialState: NousTurnActivityContentState
    ) {
        let deepLink = NousTurnActivityStateMachine.makeDeepLinkString(
            hubId: input.hubId,
            sessionId: input.sessionId,
            status: initialState.status,
            pendingApprovalsCount: initialState.pendingApprovalsCount
        )
        let attributes = NousTurnActivityAttributes(
            sessionId: input.sessionId,
            hubId: input.hubId,
            sessionTitle: input.sessionTitle,
            botName: input.botName,
            startedAt: input.startedAt,
            deepLinkUrl: deepLink
        )
        let content = ActivityContent(state: initialState, staleDate: Date().addingTimeInterval(120))
        do {
            let activity = try Activity<NousTurnActivityAttributes>.request(
                attributes: attributes,
                content: content,
                pushType: nil
            )
            currentActivityId = activity.id
            activeSessionId = input.sessionId
            lastContentState = initialState
        } catch {
            // Live Activities may be disabled in Simulator or system settings; degrade silently.
            currentActivityId = nil
            activeSessionId = nil
            lastContentState = nil
        }
    }

    private func endActiveActivityIfNeeded(finalStatus: NousTurnActivityStatus, immediate: Bool = false) {
        guard let existingId = currentActivityId else { return }
        let finalState = NousTurnActivityContentState(
            status: finalStatus,
            activeToolSummary: nil,
            pendingApprovalsCount: 0,
            updatedAt: Date()
        )
        let content = ActivityContent(state: finalState, staleDate: nil)
        let policy: ActivityUIDismissalPolicy = immediate ? .immediate : .after(Date().addingTimeInterval(15))
        currentActivityId = nil
        activeSessionId = nil
        lastContentState = nil
        Task.detached {
            if let activity = Activity<NousTurnActivityAttributes>.activities.first(where: { $0.id == existingId }) {
                await activity.end(content, dismissalPolicy: policy)
            }
        }
    }
    #endif
}
