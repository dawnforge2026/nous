import NousCore
import SwiftUI

struct SessionsListView: View {
    @Bindable var store: MultiHubStore
    @State private var searchText: String = ""
    @State private var searchHits: [SessionSearchHit] = []
    @State private var isSearching = false

    /// Fold rolled-over predecessors so only the latest active head of each rollover chain appears.
    private var visibleSessions: [SessionSummary] {
        store.snapshot.sessions
            .filter { !$0.archived && ($0.rolledOverTo == nil || $0.rolledOverTo?.isEmpty == true) }
            .sorted(by: { $0.updatedAt > $1.updatedAt })
    }

    private var runningSessions: [SessionSummary] {
        visibleSessions.filter { $0.effectiveDerivedState == .running }
    }

    private var needsYouSessions: [SessionSummary] {
        visibleSessions.filter { $0.effectiveDerivedState == .needsYou }
    }

    private var waitingSessions: [SessionSummary] {
        visibleSessions.filter {
            $0.effectiveDerivedState == .waitingWakeup || $0.effectiveDerivedState == .waitingDelegation
        }
    }

    private var recentSessions: [SessionSummary] {
        visibleSessions.filter {
            let s = $0.effectiveDerivedState
            return s != .running && s != .needsYou && s != .waitingWakeup && s != .waitingDelegation
        }
    }

    var body: some View {
        List {
            if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Section("Search Results (\(searchHits.count))") {
                    if isSearching {
                        ProgressView("Searching…")
                    } else if searchHits.isEmpty {
                        Text("No matching sessions")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(searchHits) { hit in
                            Button {
                                store.selectedSessionId = hit.sessionId
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(hit.sessionTitle ?? "Session \(hit.sessionId.prefix(8))")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(.primary)
                                    Text(hit.snippet)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }
                            }
                        }
                    }
                }
            } else {
                if !runningSessions.isEmpty {
                    Section("Running (\(runningSessions.count))") {
                        ForEach(runningSessions) { sessionRow($0) }
                    }
                }
                if !needsYouSessions.isEmpty {
                    Section("Needs You (\(needsYouSessions.count))") {
                        ForEach(needsYouSessions) { sessionRow($0) }
                    }
                }
                if !waitingSessions.isEmpty {
                    Section("Waiting Wakeup (\(waitingSessions.count))") {
                        ForEach(waitingSessions) { sessionRow($0) }
                    }
                }
                if !recentSessions.isEmpty {
                    Section("Recent (\(recentSessions.count))") {
                        ForEach(recentSessions) { sessionRow($0) }
                    }
                }
                if visibleSessions.isEmpty {
                    ContentUnavailableView(
                        "No Sessions Yet",
                        systemImage: "bubble.left.and.bubble.right",
                        description: Text("Tap a Bot in 军团 or use Voice Dispatch to start a session.")
                    )
                }
            }
        }
        .navigationTitle("会话")
        .searchable(text: $searchText, prompt: "Search sessions & transcripts")
        .onChange(of: searchText) { _, newValue in
            let q = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !q.isEmpty else {
                searchHits = []
                return
            }
            Task {
                isSearching = true
                searchHits = await store.searchSessions(query: q)
                isSearching = false
            }
        }
        .navigationDestination(item: $store.selectedSessionId) { sessionId in
            ConversationDetailView(store: store, sessionId: sessionId)
        }
        .refreshable {
            await store.refreshActiveHub()
        }
    }

    @ViewBuilder
    private func sessionRow(_ session: SessionSummary) -> some View {
        let botName = store.snapshot.bots.first(where: { $0.id == session.botId })?.name ?? session.botId
        Button {
            store.selectedSessionId = session.id
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(session.displayTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer()
                    SessionStateBadge(state: session.effectiveDerivedState)
                }

                if let preview = session.lastMessagePreview ?? session.firstUserPreview, !preview.isEmpty {
                    Text(preview)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }

                HStack(spacing: 8) {
                    Text(botName)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                    if let branch = session.branchName, !branch.isEmpty {
                        Label(branch, systemImage: "arrow.triangle.branch")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    if let started = session.activeTurnStartedAt, session.isActiveTurn {
                        TimelineView(.periodic(from: .now, by: 1)) { ctx in
                            let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
                            Text(ActiveTurnTimer(startedAtMs: started).formattedElapsed(nowMs: nowMs))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.blue)
                        }
                    } else {
                        Text("\(session.turnCount) turns")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                }
            }
            .padding(.vertical, 2)
        }
    }
}
