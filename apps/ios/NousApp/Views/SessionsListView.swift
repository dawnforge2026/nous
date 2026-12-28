import NousCore
import SwiftUI

private enum SessionFilter: Hashable {
    case all
    case active
    case archived
    case bot(String)
}

struct SessionsListView: View {
    @Bindable var store: MultiHubStore
    var startConversationAtTop: Bool = false
    var useInlineNavigationDestination: Bool = true
    @State private var selectedFilter: SessionFilter = .all
    @State private var searchText: String = ""
    @State private var searchHits: [SessionSearchHit] = []
    @State private var isSearching = false
    @State private var searchTask: Task<Void, Never>? = nil

    @State private var showNewSessionSheet = false
    @State private var renamingSession: SessionSummary? = nil
    @State private var renameDraft: String = ""
    @State private var deletingSession: SessionSummary? = nil
    @State private var archivingSession: SessionSummary? = nil
    @State private var archivePreview: ArchiveLeakGuardSummary? = nil

    private var baseSessions: [SessionSummary] {
        store.snapshot.sessions
            .filter { $0.rolledOverTo == nil || $0.rolledOverTo?.isEmpty == true }
            .sorted(by: { $0.updatedAt > $1.updatedAt })
    }

    private var filteredSessions: [SessionSummary] {
        switch selectedFilter {
        case .all:
            return baseSessions.filter { !$0.archived }
        case .active:
            return baseSessions.filter {
                !$0.archived && (
                    $0.effectiveDerivedState == .running
                        || $0.effectiveDerivedState == .needsYou
                        || $0.effectiveDerivedState == .waitingWakeup
                        || $0.effectiveDerivedState == .waitingDelegation
                )
            }
        case .archived:
            return baseSessions.filter { $0.archived }
        case .bot(let botId):
            return baseSessions.filter { !$0.archived && $0.botId == botId }
        }
    }

    private var pinnedSessions: [SessionSummary] {
        guard selectedFilter != .archived else { return [] }
        return filteredSessions.filter { $0.pinned }
    }

    private var unpinnedSessions: [SessionSummary] {
        let pinnedIds = Set(pinnedSessions.map(\.id))
        return filteredSessions.filter { !pinnedIds.contains($0.id) }
    }

    private var runningSessions: [SessionSummary] {
        unpinnedSessions.filter { $0.effectiveDerivedState == .running }
    }

    private var needsYouSessions: [SessionSummary] {
        unpinnedSessions.filter { $0.effectiveDerivedState == .needsYou }
    }

    private var waitingSessions: [SessionSummary] {
        unpinnedSessions.filter {
            $0.effectiveDerivedState == .waitingWakeup || $0.effectiveDerivedState == .waitingDelegation
        }
    }

    private var recentSessions: [SessionSummary] {
        unpinnedSessions.filter {
            let s = $0.effectiveDerivedState
            return s != .running && s != .needsYou && s != .waitingWakeup && s != .waitingDelegation
        }
    }

    private var allRunningCount: Int {
        baseSessions.filter { !$0.archived && $0.effectiveDerivedState == .running }.count
    }

    private var onlineNodesCount: Int {
        store.snapshot.nodes.filter { $0.status == "online" }.count
    }

    private var needsYouBreakdownText: String {
        let inbox = store.snapshot.inbox
        var parts: [String] = []
        if !inbox.pendingApprovals.isEmpty {
            parts.append(L10n.t("\(inbox.pendingApprovals.count) approval", "\(inbox.pendingApprovals.count) 项审批"))
        }
        if !inbox.pendingDecisions.isEmpty {
            parts.append(L10n.t("\(inbox.pendingDecisions.count) decision", "\(inbox.pendingDecisions.count) 项决策"))
        }
        if !inbox.failedJobs.isEmpty {
            parts.append(L10n.t("\(inbox.failedJobs.count) failed", "\(inbox.failedJobs.count) 个失败"))
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(spacing: 0) {
            // Horizontal Bot/Status Filter Chips
            if searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                filterChipStrip
            }

            List {
                if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    searchResultsSection
                } else {
                    liveOverviewSection

                    if !pinnedSessions.isEmpty {
                        Section {
                            ForEach(pinnedSessions) { sessionRow($0) }
                        } header: {
                            Label(L10n.t("Pinned (\(pinnedSessions.count))", "置顶 (\(pinnedSessions.count))"), systemImage: "pin.fill")
                                .font(.caption.weight(.semibold))
                        }
                    }

                    if !runningSessions.isEmpty {
                        Section(L10n.t("Running (\(runningSessions.count))", "运行中 (\(runningSessions.count))")) {
                            ForEach(runningSessions) { sessionRow($0) }
                        }
                    }

                    if !needsYouSessions.isEmpty {
                        Section(L10n.t("Needs You (\(needsYouSessions.count))", "待确认 (\(needsYouSessions.count))")) {
                            ForEach(needsYouSessions) { sessionRow($0) }
                        }
                    }

                    if !waitingSessions.isEmpty {
                        Section(L10n.t("Waiting (\(waitingSessions.count))", "等待唤醒/协作 (\(waitingSessions.count))")) {
                            ForEach(waitingSessions) { sessionRow($0) }
                        }
                    }

                    if !recentSessions.isEmpty {
                        Section(
                            selectedFilter == .archived
                                ? L10n.t("Archived (\(recentSessions.count))", "已归档 (\(recentSessions.count))")
                                : L10n.t("Recent (\(recentSessions.count))", "最近 (\(recentSessions.count))")
                        ) {
                            ForEach(recentSessions) { sessionRow($0) }
                        }
                    }

                    if filteredSessions.isEmpty {
                        Section {
                            VStack(spacing: 12) {
                                Image(systemName: "bubble.left.and.bubble.right")
                                    .font(.largeTitle)
                                    .foregroundStyle(NousTheme.inkTertiary)
                                Text(L10n.t("No Matching Sessions", "暂无会话"))
                                    .font(.headline)
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Text(L10n.t(
                                    "Tap + to start a new session with any Bot, or use Voice Dispatch.",
                                    "点击右上角 + 发起新会话，或使用语音派单快速启动任务。"
                                ))
                                .font(.footnote)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .multilineTextAlignment(.center)
                                Button {
                                    Haptics.medium()
                                    showNewSessionSheet = true
                                } label: {
                                    Label(L10n.t("New Session", "新建会话"), systemImage: "plus")
                                        .font(.subheadline.weight(.semibold))
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(NousTheme.primaryButtonBg)
                                .padding(.top, 4)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 32)
                            .listRowBackground(Color.clear)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(NousTheme.surface)
        }
        .background(NousTheme.surface)
        .navigationTitle(L10n.tabSessions())
        .accessibilityIdentifier("sessions-list")
        .toolbar {
            ToolbarItem(placement: useInlineNavigationDestination ? .topBarLeading : .topBarTrailing) {
                Button {
                    Haptics.light()
                    showNewSessionSheet = true
                } label: {
                    Image(systemName: "square.and.pencil")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                }
                .accessibilityLabel(L10n.t("New Session", "新建会话"))
                .accessibilityIdentifier("sessions-new-button")
            }
        }
        .searchable(text: $searchText, prompt: L10n.t("Search sessions & transcripts", "搜索会话与记录"))
        .onChange(of: searchText) { _, newValue in
            searchTask?.cancel()
            let q = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !q.isEmpty else {
                searchHits = []
                isSearching = false
                return
            }
            isSearching = true
            searchTask = Task {
                try? await Task.sleep(nanoseconds: 300_000_000)
                guard !Task.isCancelled else { return }
                let hits = await store.searchSessions(query: q)
                guard !Task.isCancelled else { return }
                searchHits = hits
                isSearching = false
            }
        }
        .modifier(ConditionalSessionNavigationDestination(
            enabled: useInlineNavigationDestination,
            selectedSessionId: $store.selectedSessionId,
            store: store,
            startConversationAtTop: startConversationAtTop
        ))
        .refreshable {
            await store.refreshActiveHub()
        }
        .sheet(isPresented: $showNewSessionSheet) {
            NewSessionSheetView(store: store)
        }
        .alert(L10n.t("Rename Session", "重命名会话"), isPresented: Binding(
            get: { renamingSession != nil },
            set: { if !$0 { renamingSession = nil } }
        )) {
            TextField(L10n.t("Session title", "会话标题"), text: $renameDraft)
            Button(L10n.t("Cancel", "取消"), role: .cancel) { renamingSession = nil }
            Button(L10n.t("Save", "保存")) {
                if let target = renamingSession {
                    let clean = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    Task { await store.updateSession(sessionId: target.id, title: clean) }
                }
                renamingSession = nil
            }
        }
        .confirmationDialog(
            L10n.t("Archive Session?", "归档会话？"),
            isPresented: Binding(
                get: { archivingSession != nil },
                set: { if !$0 { archivingSession = nil; archivePreview = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = archivingSession {
                Button(L10n.t("Archive Anyway", "确认归档"), role: .destructive) {
                    Task { await store.updateSession(sessionId: target.id, archived: true) }
                    archivingSession = nil
                    archivePreview = nil
                }
            }
            Button(L10n.t("Cancel", "取消"), role: .cancel) {
                archivingSession = nil
                archivePreview = nil
            }
        } message: {
            if let preview = archivePreview, preview.hasRisks {
                Text(L10n.t(
                    "This session still has \(preview.pendingWakeupsCount) wakeup(s), \(preview.activeDelegationsCount) active delegation(s), and \(preview.pendingDecisionsCount) pending decision(s).",
                    "该会话仍有 \(preview.pendingWakeupsCount) 个待唤醒任务、\(preview.activeDelegationsCount) 个活跃委派和 \(preview.pendingDecisionsCount) 个待决策项。"
                ))
            } else {
                Text(L10n.t("Archived sessions move out of your active inbox.", "归档后的会话将移出活跃列表，可随时在“已归档”筛选查看。"))
            }
        }
        .alert(
            L10n.t("Delete Session?", "删除会话？"),
            isPresented: Binding(
                get: { deletingSession != nil },
                set: { if !$0 { deletingSession = nil } }
            )
        ) {
            Button(L10n.t("Cancel", "取消"), role: .cancel) { deletingSession = nil }
            Button(L10n.t("Delete", "删除"), role: .destructive) {
                if let target = deletingSession {
                    Haptics.warning()
                    Task { await store.deleteSession(sessionId: target.id) }
                }
                deletingSession = nil
            }
        } message: {
            Text(L10n.t(
                "This permanently deletes the session transcript on the Hub.",
                "该操作将在 Hub 上永久删除此会话及其消息记录。"
            ))
        }
    }

    // MARK: - Live Overview Header (Actionable Needs You Banner + Fleet Pulse)

    @ViewBuilder
    private var liveOverviewSection: some View {
        let actionable = store.snapshot.inbox.actionableCount
        let hasHardL2 = store.snapshot.inbox.pendingApprovals.contains(where: { $0.isHardL2 })
        let totalNodes = store.snapshot.nodes.count

        Section {
            VStack(spacing: 10) {
                if actionable > 0 {
                    Button {
                        Haptics.medium()
                        store.selectedTab = .needsYou
                    } label: {
                        HStack(spacing: 10) {
                            ZStack {
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill((hasHardL2 ? NousTheme.danger : NousTheme.warn).opacity(0.15))
                                    .frame(width: 36, height: 36)
                                Image(systemName: hasHardL2 ? "exclamationmark.shield.fill" : "bell.badge.fill")
                                    .font(.subheadline.weight(.bold))
                                    .foregroundStyle(hasHardL2 ? NousTheme.danger : NousTheme.warn)
                            }

                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t(
                                    "\(actionable) item\(actionable == 1 ? "" : "s") need\(actionable == 1 ? "s" : "") your attention",
                                    "有 \(actionable) 项需要你处理"
                                ))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                                if !needsYouBreakdownText.isEmpty {
                                    Text(needsYouBreakdownText)
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .lineLimit(1)
                                }
                            }

                            Spacer(minLength: 4)

                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(hasHardL2 ? NousTheme.danger : NousTheme.warn)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .calmCard(
                            cornerRadius: 14,
                            fill: (hasHardL2 ? NousTheme.danger : NousTheme.warn).opacity(0.08),
                            border: (hasHardL2 ? NousTheme.danger : NousTheme.warn).opacity(0.28)
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("sessions-needs-you-banner")
                }

                HStack(spacing: 8) {
                    Button {
                        Haptics.selection()
                        selectedFilter = (selectedFilter == .active) ? .all : .active
                    } label: {
                        HStack(spacing: 5) {
                            PulsingStatusDot(
                                color: allRunningCount > 0 ? NousTheme.accent : NousTheme.inkTertiary,
                                isPulsing: allRunningCount > 0,
                                size: 6
                            )
                            Text(L10n.t("\(allRunningCount) running", "\(allRunningCount) 运行中"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(selectedFilter == .active ? NousTheme.accent : NousTheme.inkPrimary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .calmCard(
                            cornerRadius: 10,
                            fill: selectedFilter == .active ? NousTheme.accentSoft : NousTheme.cardBackground,
                            border: selectedFilter == .active ? NousTheme.accent.opacity(0.35) : NousTheme.hairline
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("sessions-pulse-running-pill")

                    Button {
                        Haptics.selection()
                        store.selectedTab = .fleet
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "server.rack")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(onlineNodesCount > 0 ? NousTheme.ok : NousTheme.inkTertiary)
                            Text(L10n.t("\(onlineNodesCount)/\(totalNodes) nodes", "\(onlineNodesCount)/\(totalNodes) 节点在线"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .calmCard(cornerRadius: 10, fill: NousTheme.cardBackground, border: NousTheme.hairline)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("sessions-pulse-nodes-pill")

                    if !store.snapshot.bots.isEmpty {
                        Button {
                            Haptics.selection()
                            store.selectedTab = .fleet
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "cpu")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(NousTheme.delegation)
                                Text(L10n.t("\(store.snapshot.bots.count) bots", "\(store.snapshot.bots.count) 助手"))
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .calmCard(cornerRadius: 10, fill: NousTheme.cardBackground, border: NousTheme.hairline)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("sessions-pulse-bots-pill")
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("sessions-live-pulse-header")
            }
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
    }

    // MARK: - Filter Chips

    private var filterChipStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                filterChip(L10n.t("All", "全部"), isSelected: selectedFilter == .all, id: "sessions-filter-all") {
                    selectedFilter = .all
                }
                filterChip(L10n.t("Active", "活跃"), isSelected: selectedFilter == .active, id: "sessions-filter-active") {
                    selectedFilter = .active
                }
                ForEach(store.snapshot.bots) { bot in
                    filterChip(bot.name, isSelected: selectedFilter == .bot(bot.id), id: "sessions-filter-bot-\(bot.slug)") {
                        selectedFilter = .bot(bot.id)
                    }
                }
                filterChip(L10n.t("Archived", "已归档"), isSelected: selectedFilter == .archived, id: "sessions-filter-archived") {
                    selectedFilter = .archived
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .background(NousTheme.surface)
    }

    private func filterChip(_ title: String, isSelected: Bool, id: String, action: @escaping () -> Void) -> some View {
        Button {
            Haptics.selection()
            action()
        } label: {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                    isSelected ? NousTheme.primaryButtonBg : NousTheme.cardBackground,
                    in: Capsule()
                )
                .overlay(
                    Capsule()
                        .strokeBorder(isSelected ? Color.clear : NousTheme.hairline, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }

    // MARK: - Search Results

    private var searchResultsSection: some View {
        Section(L10n.t("Search Results (\(searchHits.count))", "搜索结果 (\(searchHits.count))")) {
            if isSearching {
                HStack(spacing: 10) {
                    ProgressView()
                    Text(L10n.t("Searching…", "搜索中…"))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
            } else if searchHits.isEmpty {
                Text(L10n.t("No matching sessions", "未找到匹配的会话"))
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
            } else {
                ForEach(searchHits) { hit in
                    Button {
                        Haptics.light()
                        store.selectedSessionId = hit.sessionId
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(hit.sessionTitle ?? "Session \(hit.sessionId.prefix(8))")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                            highlightedSnippet(hit.snippet, query: searchText)
                                .font(.caption)
                                .lineLimit(2)
                        }
                        .padding(.vertical, 2)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func highlightedSnippet(_ snippet: String, query: String) -> Text {
        if SearchSnippetParser.containsMarkTags(snippet) {
            let spans = SearchSnippetParser.parse(snippet)
            var attr = AttributedString()
            for span in spans {
                var part = AttributedString(span.text)
                if span.isHighlighted {
                    part.foregroundColor = NousTheme.accent
                    part.font = .caption.weight(.bold)
                } else {
                    part.foregroundColor = NousTheme.inkSecondary
                }
                attr.append(part)
            }
            return Text(attr)
        }

        let clean = SearchSnippetParser.plainText(snippet)
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty, let range = clean.range(of: q, options: .caseInsensitive) else {
            return Text(clean).foregroundColor(NousTheme.inkSecondary)
        }
        var attr = AttributedString(clean)
        attr.foregroundColor = NousTheme.inkSecondary
        if let attrRange = Range(range, in: attr) {
            attr[attrRange].foregroundColor = NousTheme.accent
            attr[attrRange].font = .caption.weight(.bold)
        }
        return Text(attr)
    }

    // MARK: - Session Row

    @ViewBuilder
    private func sessionRow(_ session: SessionSummary) -> some View {
        let bot = store.snapshot.bots.first(where: { $0.id == session.botId })
        let botName = bot?.name ?? session.botId

        Button {
            Haptics.light()
            store.selectedSessionId = session.id
        } label: {
            HStack(alignment: .top, spacing: 11) {
                BotMonogramAvatar(name: botName, seed: bot?.slug ?? session.botId, size: 36)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .center, spacing: 6) {
                        if session.pinned {
                            Image(systemName: "pin.fill")
                                .font(.caption2)
                                .foregroundStyle(NousTheme.accent)
                        }
                        Text(session.displayTitle)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text(L10n.relativeTime(fromMs: session.updatedAt))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                    }

                    if let preview = session.lastMessagePreview ?? session.firstUserPreview, !preview.isEmpty {
                        Text(preview)
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(2)
                    }

                    HStack(spacing: 6) {
                        SessionStateBadge(state: session.effectiveDerivedState)
                            .fixedSize(horizontal: true, vertical: false)

                        if let attention = session.pendingAttentionCount, attention > 0 {
                            HStack(spacing: 3) {
                                Image(systemName: "bell.badge.fill")
                                    .font(.system(size: 10))
                                Text("\(attention)")
                                    .font(.caption2.monospacedDigit().weight(.bold))
                            }
                            .foregroundStyle(NousTheme.warn)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(NousTheme.warn.opacity(0.14), in: Capsule())
                            .fixedSize(horizontal: true, vertical: false)
                        }

                        if let progress = session.effectivePlanProgress {
                            HStack(spacing: 3) {
                                Image(systemName: "checklist")
                                    .font(.system(size: 10))
                                Text("\(progress.completed)/\(progress.total)")
                                    .font(.caption2.monospacedDigit().weight(.semibold))
                            }
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(NousTheme.surfaceSubtle, in: Capsule())
                            .fixedSize(horizontal: true, vertical: false)
                        }

                        Spacer(minLength: 4)

                        if let started = session.activeTurnStartedAt, session.isActiveTurn {
                            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                                let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
                                Text(ActiveTurnTimer(startedAtMs: started).formattedElapsed(nowMs: nowMs))
                                    .font(.caption2.monospacedDigit().weight(.semibold))
                                    .foregroundStyle(NousTheme.accent)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                        } else if let branch = session.branchName, !branch.isEmpty {
                            HStack(spacing: 3) {
                                Image(systemName: "arrow.triangle.branch")
                                    .font(.system(size: 10))
                                Text(branch)
                                    .font(.caption2)
                                    .lineLimit(1)
                            }
                            .foregroundStyle(NousTheme.inkTertiary)
                        }
                    }
                }
            }
            .padding(.vertical, 3)
        }
        .buttonStyle(.plain)
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                Haptics.selection()
                Task { await store.updateSession(sessionId: session.id, pinned: !session.pinned) }
            } label: {
                Label(
                    session.pinned ? L10n.t("Unpin", "取消置顶") : L10n.t("Pin", "置顶"),
                    systemImage: session.pinned ? "pin.slash" : "pin"
                )
            }
            .tint(NousTheme.accent)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                deletingSession = session
            } label: {
                Label(L10n.t("Delete", "删除"), systemImage: "trash")
            }

            Button {
                requestArchiveToggle(session)
            } label: {
                Label(
                    session.archived ? L10n.t("Unarchive", "恢复") : L10n.t("Archive", "归档"),
                    systemImage: session.archived ? "tray.and.arrow.up" : "archivebox"
                )
            }
            .tint(NousTheme.warn)
        }
        .contextMenu {
            Button {
                renameDraft = session.title ?? session.displayTitle
                renamingSession = session
            } label: {
                Label(L10n.t("Rename", "重命名"), systemImage: "pencil")
            }

            Button {
                Task { await store.updateSession(sessionId: session.id, pinned: !session.pinned) }
            } label: {
                Label(
                    session.pinned ? L10n.t("Unpin", "取消置顶") : L10n.t("Pin", "置顶"),
                    systemImage: session.pinned ? "pin.slash" : "pin"
                )
            }

            Button {
                requestArchiveToggle(session)
            } label: {
                Label(
                    session.archived ? L10n.t("Unarchive", "恢复") : L10n.t("Archive", "归档"),
                    systemImage: session.archived ? "tray.and.arrow.up" : "archivebox"
                )
            }

            Divider()

            Button(role: .destructive) {
                deletingSession = session
            } label: {
                Label(L10n.t("Delete", "删除"), systemImage: "trash")
            }
        }
        .accessibilityIdentifier("session-row-\(session.id)")
        .listRowBackground(
            (!useInlineNavigationDestination && store.selectedSessionId == session.id)
                ? NousTheme.accentSoft
                : NousTheme.cardBackground
        )
    }

    private func requestArchiveToggle(_ session: SessionSummary) {
        Haptics.light()
        if session.archived {
            Task { await store.updateSession(sessionId: session.id, archived: false) }
        } else {
            Task {
                let preview = await store.fetchArchivePreview(sessionId: session.id)
                archivePreview = preview
                archivingSession = session
            }
        }
    }
}

// MARK: - New Session Sheet

struct NewSessionSheetView: View {
    @Bindable var store: MultiHubStore
    @Environment(\.dismiss) private var dismiss

    @State private var selectedBotId: String = ""
    @State private var selectedProjectId: String = ""
    @State private var selectedModel: String = ""
    @State private var selectedEffort: String = ""
    @State private var initialTitle: String = ""
    @State private var initialPrompt: String = ""
    @State private var isCreating = false

    private let efforts = ["", "low", "medium", "high", "xhigh"]

    private var selectedBot: BotSummary? {
        store.snapshot.bots.first(where: { $0.id == selectedBotId }) ?? store.snapshot.bots.first
    }

    private var availableModels: [ProviderModelOption] {
        guard let bot = selectedBot else { return [] }
        if let entry = store.providerCatalog.first(where: { $0.id == bot.defaultProvider }) {
            return entry.models
        }
        return store.providerCatalog.flatMap(\.models)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(L10n.t("Select Bot", "选择智能体")) {
                    ForEach(store.snapshot.bots) { bot in
                        let isSelected = (selectedBot?.id == bot.id)
                        Button {
                            Haptics.selection()
                            selectedBotId = bot.id
                            selectedModel = bot.defaultModel
                            selectedEffort = bot.defaultEffort ?? ""
                            selectedProjectId = bot.defaultProjectId ?? ""
                        } label: {
                            HStack(spacing: 10) {
                                BotMonogramAvatar(name: bot.name, seed: bot.slug, size: 32)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(bot.name)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(NousTheme.inkPrimary)
                                    Text(bot.description ?? bot.defaultModel)
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .lineLimit(1)
                                }
                                Spacer()
                                if isSelected {
                                    Image(systemName: "checkmark.circle.fill")
                                        .foregroundStyle(NousTheme.accent)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }

                if !store.snapshot.projects.isEmpty {
                    Section(L10n.t("Project (Optional)", "关联项目（可选）")) {
                        Picker(L10n.t("Project", "项目"), selection: $selectedProjectId) {
                            Text(L10n.t("Default Workspace", "默认工作区")).tag("")
                            ForEach(store.snapshot.projects) { project in
                                Text(project.name).tag(project.id)
                            }
                        }
                    }
                }

                Section(L10n.t("Model & Effort", "模型与推理深度")) {
                    if !availableModels.isEmpty {
                        Picker(L10n.t("Model", "模型"), selection: $selectedModel) {
                            ForEach(availableModels) { m in
                                Text(m.label).tag(m.id)
                            }
                        }
                    } else {
                        TextField(L10n.t("Model override", "自定义模型名"), text: $selectedModel)
                            .font(.subheadline.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }

                    Picker(L10n.t("Effort", "推理深度"), selection: $selectedEffort) {
                        ForEach(efforts, id: \.self) { level in
                            Text(level.isEmpty ? L10n.t("Default", "默认") : level.capitalized).tag(level)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                Section(L10n.t("Title & Opening Prompt (Optional)", "标题与首条消息（可选）")) {
                    TextField(L10n.t("Session title", "会话标题"), text: $initialTitle)
                    TextField(L10n.t("Ask the agent to start working…", "输入首条指令让智能体立即开始…"), text: $initialPrompt, axis: .vertical)
                        .lineLimit(2...5)
                }
            }
            .navigationTitle(L10n.t("New Session", "新建会话"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        createSession()
                    } label: {
                        if isCreating {
                            ProgressView()
                        } else {
                            Text(L10n.t("Start", "创建"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(isCreating || selectedBot == nil)
                    .accessibilityIdentifier("new-session-create-button")
                }
            }
            .onAppear {
                if let first = store.snapshot.bots.first {
                    selectedBotId = first.id
                    selectedModel = first.defaultModel
                    selectedEffort = first.defaultEffort ?? ""
                    selectedProjectId = first.defaultProjectId ?? ""
                }
            }
        }
    }

    private func createSession() {
        guard let bot = selectedBot else { return }
        Haptics.medium()
        isCreating = true
        let cleanTitle = initialTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanPrompt = initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let proj = selectedProjectId.isEmpty ? nil : selectedProjectId
        let model = selectedModel.isEmpty ? nil : selectedModel
        let effort = selectedEffort.isEmpty ? nil : selectedEffort
        Task {
            await store.startNewSession(
                botId: bot.id,
                title: cleanTitle.isEmpty ? nil : cleanTitle,
                projectId: proj,
                model: model,
                effort: effort,
                initialPrompt: cleanPrompt.isEmpty ? nil : cleanPrompt
            )
            isCreating = false
            dismiss()
        }
    }
}

private struct ConditionalSessionNavigationDestination: ViewModifier {
    let enabled: Bool
    @Binding var selectedSessionId: String?
    let store: MultiHubStore
    let startConversationAtTop: Bool

    func body(content: Content) -> some View {
        if enabled {
            content.navigationDestination(item: $selectedSessionId) { sessionId in
                ConversationDetailView(store: store, sessionId: sessionId, startAtTop: startConversationAtTop)
            }
        } else {
            content
        }
    }
}
