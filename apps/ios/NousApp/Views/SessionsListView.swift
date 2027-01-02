import NousCore
import SwiftUI

private enum SessionFilter: Hashable {
    case all
    case active
    case archived
    case bot(String)
}

private struct PartitionedSessions {
    var pinned: [SessionSummary] = []
    var running: [SessionSummary] = []
    var needsYou: [SessionSummary] = []
    var waiting: [SessionSummary] = []
    var recent: [SessionSummary] = []

    var totalCount: Int {
        pinned.count + running.count + needsYou.count + waiting.count + recent.count
    }
}

private enum SessionTrailingBadge: Identifiable {
    case attention(Int)
    case timer(Int64)
    case plan(MobilePlanSummary)
    case branch(String)

    var id: String {
        switch self {
        case .attention: return "attention"
        case .timer: return "timer"
        case .plan: return "plan"
        case .branch: return "branch"
        }
    }
}

struct SessionsListView: View {
    @Bindable var store: MultiHubStore
    var startConversationAtTop: Bool = false
    var useInlineNavigationDestination: Bool = true
    var onOpenVoice: (() -> Void)? = nil

    @State private var selectedFilter: SessionFilter = .all
    @State private var searchText: String = ""
    @State private var globalSearchHits: [GlobalSearchHit] = []
    @State private var isSearching = false
    @State private var searchTask: Task<Void, Never>? = nil
    @State private var inspectedSearchWorkstream: (workstreamId: String, docSlug: String?)? = nil

    @State private var showNewSessionSheet = false
    @State private var showCreateCollabRoomSheet = false
    @State private var newSessionSheetInitialBotId: String? = nil
    @State private var isCreatingQuickSession = false
    @State private var selectedRace: SessionRaceRecord? = nil
    @State private var renamingSession: SessionSummary? = nil
    @State private var renameDraft: String = ""
    @State private var deletingSession: SessionSummary? = nil
    @State private var archivingSession: SessionSummary? = nil
    @State private var archivePreview: ArchiveLeakGuardSummary? = nil

    private var trimmedSearchQuery: String {
        searchText.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var botsById: [String: BotSummary] {
        Dictionary(store.snapshot.bots.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    private var filterContext: SmartNewSessionPlanner.SessionFilterContext {
        switch selectedFilter {
        case .all: return .all
        case .active: return .active
        case .archived: return .archived
        case .bot(let botId): return .bot(botId)
        }
    }

    private var composeAction: SmartNewSessionPlanner.ComposeAction {
        SmartNewSessionPlanner.resolveComposeAction(
            filter: filterContext,
            bots: store.snapshot.bots,
            lastCreatedBotId: store.lastCreatedBotId
        )
    }

    private func quickCreateSession(botId: String) {
        guard !isCreatingQuickSession else { return }
        Haptics.medium()
        isCreatingQuickSession = true
        Task {
            let ok = await store.startNewSession(botId: botId)
            isCreatingQuickSession = false
            if !ok {
                Haptics.error()
            }
        }
    }

    private func openCustomNewSessionSheet(preferredBotId: String? = nil) {
        Haptics.light()
        newSessionSheetInitialBotId = preferredBotId
            ?? SmartNewSessionPlanner.preferredInitialBotId(
                filter: filterContext,
                bots: store.snapshot.bots,
                lastCreatedBotId: store.lastCreatedBotId
            )
        showNewSessionSheet = true
    }

    private var visibleCollabRooms: [CollabRoomSummary] {
        guard !store.collabRoomsUnsupportedByHub else { return [] }
        return store.collabRooms.filter { summary in
            switch selectedFilter {
            case .all:
                return summary.room.status != .archived
            case .active:
                return summary.isLiveActive
            case .archived:
                return summary.room.status == .archived
            case .bot:
                return false
            }
        }
        .sorted { $0.room.updatedAt > $1.room.updatedAt }
    }

    /// Single-pass O(N) filter & section partitioner (eliminates repeated chained filters/sorts).
    private func computePartitionedSessions() -> PartitionedSessions {
        var result = PartitionedSessions()
        let sessions = store.snapshot.sessions

        for session in sessions {
            if session.isSidechatSession {
                continue
            }
            if let rolled = session.rolledOverTo, !rolled.isEmpty {
                continue
            }

            let state = session.effectiveDerivedState
            switch selectedFilter {
            case .all:
                guard !session.archived else { continue }
            case .active:
                guard !session.archived else { continue }
                guard state == .running
                    || state == .needsYou
                    || state == .waitingWakeup
                    || state == .waitingDelegation
                    || session.hasActiveSidechats else {
                    continue
                }
            case .archived:
                guard session.archived else { continue }
            case .bot(let botId):
                guard !session.archived && session.botId == botId else { continue }
            }

            if selectedFilter != .archived && session.pinned {
                result.pinned.append(session)
            } else {
                switch state {
                case .running:
                    result.running.append(session)
                case .needsYou:
                    result.needsYou.append(session)
                case .waitingWakeup, .waitingDelegation:
                    result.waiting.append(session)
                case .idle:
                    if session.hasActiveSidechats {
                        result.running.append(session)
                    } else {
                        result.recent.append(session)
                    }
                case .error, .closed:
                    result.recent.append(session)
                }
            }
        }

        result.pinned.sort { $0.updatedAt > $1.updatedAt }
        result.running.sort { $0.updatedAt > $1.updatedAt }
        result.needsYou.sort { $0.updatedAt > $1.updatedAt }
        result.waiting.sort { $0.updatedAt > $1.updatedAt }
        result.recent.sort { $0.updatedAt > $1.updatedAt }
        return result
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
        let botLookup = botsById
        let partitioned = trimmedSearchQuery.isEmpty ? computePartitionedSessions() : PartitionedSessions()

        List {
            if !trimmedSearchQuery.isEmpty {
                searchResultsSection
            } else {
                // Edge-to-edge borderless horizontal filter strip as the first row inside List
                Section {
                    filterChipStrip
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }

                // Prominent actionable Needs You banner ONLY when actionable items exist
                if store.snapshot.inbox.actionableCount > 0 {
                    needsYouBannerSection
                }

                // Compact Multi-Lane Races (Arena) section whenever active or recent Races exist
                if !store.races.isEmpty {
                    MultiLaneRacesBannerSection(store: store) { race in
                        selectedRace = race
                    }
                }

                // Seamless Flat Progressive Entry for Unified CollabRooms alongside 1v1 chats
                if !visibleCollabRooms.isEmpty {
                    collabRoomsSection
                }

                if store.isSyncing && store.snapshot.sessions.isEmpty {
                    initialLoadingSection
                } else {
                    if !partitioned.pinned.isEmpty {
                        Section {
                            ForEach(partitioned.pinned) { sessionRow($0, botLookup: botLookup) }
                        } header: {
                            Label(
                                L10n.t("Pinned (\(partitioned.pinned.count))", "置顶 (\(partitioned.pinned.count))"),
                                systemImage: "pin.fill"
                            )
                            .font(.caption.weight(.semibold))
                        }
                    }

                    if !partitioned.running.isEmpty {
                        Section(L10n.t("Running (\(partitioned.running.count))", "运行中 (\(partitioned.running.count))")) {
                            ForEach(partitioned.running) { sessionRow($0, botLookup: botLookup) }
                        }
                    }

                    if !partitioned.needsYou.isEmpty {
                        Section(L10n.t("Needs You (\(partitioned.needsYou.count))", "待确认 (\(partitioned.needsYou.count))")) {
                            ForEach(partitioned.needsYou) { sessionRow($0, botLookup: botLookup) }
                        }
                    }

                    if !partitioned.waiting.isEmpty {
                        Section(L10n.t("Waiting (\(partitioned.waiting.count))", "等待唤醒/协作 (\(partitioned.waiting.count))")) {
                            ForEach(partitioned.waiting) { sessionRow($0, botLookup: botLookup) }
                        }
                    }

                    if !partitioned.recent.isEmpty {
                        Section(
                            selectedFilter == .archived
                                ? L10n.t("Archived (\(partitioned.recent.count))", "已归档 (\(partitioned.recent.count))")
                                : L10n.t("Recent (\(partitioned.recent.count))", "最近 (\(partitioned.recent.count))")
                        ) {
                            ForEach(partitioned.recent) { sessionRow($0, botLookup: botLookup) }
                        }
                    }

                    if partitioned.totalCount == 0 && visibleCollabRooms.isEmpty {
                        filterAwareEmptyStateSection(botLookup: botLookup)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(12)
        .contentMargins(.top, 4, for: .scrollContent)
        .contentMargins(.bottom, useInlineNavigationDestination ? 92 : 24, for: .scrollContent)
        .modifier(SoftBottomScrollEdgeModifier())
        .nousGroupedFormStyle()
        .overlay(alignment: .bottomTrailing) {
            if useInlineNavigationDestination {
                thumbZoneQuickCapsule
                    .padding(.trailing, 16)
                    .padding(.bottom, 14)
            }
        }
        .navigationTitle(L10n.tabSessions())
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("sessions-list")
        .toolbar {
            if !useInlineNavigationDestination {
                ToolbarItem(placement: .topBarTrailing) {
                    toolbarComposeControl
                }
            }
        }
        .searchable(
            text: $searchText,
            prompt: L10n.t(
                "Search sessions, messages, workstreams & docs",
                "搜索会话、消息、工作流与文档"
            )
        )
        .onChange(of: searchText) { _, newValue in
            searchTask?.cancel()
            let q = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !q.isEmpty else {
                globalSearchHits = []
                isSearching = false
                return
            }
            isSearching = true
            searchTask = Task {
                try? await Task.sleep(nanoseconds: 280_000_000)
                guard !Task.isCancelled else { return }
                let hits = await store.searchGlobal(query: q, limit: 30)
                guard !Task.isCancelled else { return }
                globalSearchHits = hits
                isSearching = false
            }
        }
        .onChange(of: store.selectedSessionId) { _, nextId in
            if nextId == nil {
                store.pendingHighlightTurnIndex = nil
            }
        }
        .modifier(ConditionalSessionNavigationDestination(
            enabled: useInlineNavigationDestination,
            selectedSessionId: $store.selectedSessionId,
            selectedCollabRoomId: $store.selectedCollabRoomId,
            store: store,
            startConversationAtTop: startConversationAtTop,
            highlightTurnIndex: store.pendingHighlightTurnIndex
        ))
        .refreshable {
            await store.refreshActiveHub()
        }
        .sheet(isPresented: $showCreateCollabRoomSheet) {
            CreateCollabRoomSheetView(store: store) { roomId in
                store.openCollabRoom(roomId)
            }
        }
        .sheet(isPresented: $showNewSessionSheet, onDismiss: {
            newSessionSheetInitialBotId = nil
        }) {
            NewSessionSheetView(
                store: store,
                initialBotId: newSessionSheetInitialBotId
                    ?? SmartNewSessionPlanner.preferredInitialBotId(
                        filter: filterContext,
                        bots: store.snapshot.bots,
                        lastCreatedBotId: store.lastCreatedBotId
                    )
            )
        }
        .sheet(item: $selectedRace) { race in
            RaceArenaSheetView(store: store, initialRace: race)
        }
        .sheet(isPresented: Binding(
            get: { inspectedSearchWorkstream != nil },
            set: { if !$0 { inspectedSearchWorkstream = nil } }
        )) {
            if let target = inspectedSearchWorkstream {
                NavigationStack {
                    WorkstreamDetailView(
                        store: store,
                        workstreamId: target.workstreamId,
                        initialDocSlug: target.docSlug,
                        onSelectSession: { sid in
                            inspectedSearchWorkstream = nil
                            store.selectedSessionId = sid
                        }
                    )
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button(L10n.t("Done", "完成")) {
                                inspectedSearchWorkstream = nil
                            }
                        }
                    }
                }
            }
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
                    Task { await store.archiveSession(sessionId: target.id, cancelPendingWakeups: true) }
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

    // MARK: - Thumb-Zone Floating Voice Dispatch & Quick Compose Capsule

    private var thumbZoneQuickCapsule: some View {
        HStack(spacing: 0) {
            Button {
                Haptics.medium()
                if let onOpenVoice {
                    onOpenVoice()
                } else {
                    store.pendingVoiceSheetRequest = VoiceSheetRequest()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "mic.fill")
                        .font(.subheadline.weight(.semibold))
                    Text(L10n.t("Voice", "语音"))
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(NousTheme.primaryButtonFg)
                .padding(.leading, 16)
                .padding(.trailing, 12)
                .frame(minWidth: 48, minHeight: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(CalmPressButtonStyle())
            .accessibilityLabel(L10n.t("Voice Dispatch", "语音派单"))
            .accessibilityIdentifier("sessions-thumb-voice-fab")

            Rectangle()
                .fill(Color.white.opacity(0.24))
                .frame(width: 1, height: 22)

            thumbZoneComposeControl
        }
        .background(NousTheme.primaryButtonBg, in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(Color.white.opacity(0.18), lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.18), radius: 12, x: 0, y: 5)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("sessions-thumb-fab-capsule")
    }

    @ViewBuilder
    private var thumbZoneComposeControl: some View {
        switch composeAction {
        case .directCreate(let botId):
            Button {
                quickCreateSession(botId: botId)
            } label: {
                thumbComposeIconLabel
            }
            .buttonStyle(CalmPressButtonStyle())
            .disabled(isCreatingQuickSession)
            .contextMenu {
                Button {
                    openCustomNewSessionSheet(preferredBotId: botId)
                } label: {
                    Label(L10n.t("Custom New Session…", "自定义配置新建…"), systemImage: "slider.horizontal.3")
                }
                .accessibilityIdentifier("sessions-quick-new-custom")

                if !store.collabRoomsUnsupportedByHub {
                    Button {
                        Haptics.light()
                        showCreateCollabRoomSheet = true
                    } label: {
                        Label(L10n.t("New Collab Room…", "新建多人协作室…"), systemImage: "person.3.sequence.fill")
                    }
                    .accessibilityIdentifier("sessions-quick-new-collab-room")
                }
            }
            .accessibilityLabel(L10n.t("Quick New Session", "快速新建会话"))
            .accessibilityIdentifier("sessions-thumb-compose-fab")

        case .showBotMenu(let orderedBots):
            Menu {
                quickBotMenuContent(orderedBots: orderedBots)
            } label: {
                thumbComposeIconLabel
            }
            .disabled(isCreatingQuickSession)
            .accessibilityLabel(L10n.t("Quick New Session", "快速新建会话"))
            .accessibilityIdentifier("sessions-thumb-compose-fab")

        case .openCustomSheet(let initialBotId):
            Button {
                openCustomNewSessionSheet(preferredBotId: initialBotId)
            } label: {
                thumbComposeIconLabel
            }
            .buttonStyle(CalmPressButtonStyle())
            .accessibilityLabel(L10n.t("Quick New Session", "快速新建会话"))
            .accessibilityIdentifier("sessions-thumb-compose-fab")
        }
    }

    private var thumbComposeIconLabel: some View {
        Group {
            if isCreatingQuickSession {
                ProgressView()
                    .controlSize(.small)
                    .tint(NousTheme.primaryButtonFg)
            } else {
                Image(systemName: "square.and.pencil")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.primaryButtonFg)
            }
        }
        .frame(minWidth: 46, minHeight: 48)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private var toolbarComposeControl: some View {
        switch composeAction {
        case .directCreate(let botId):
            Button {
                quickCreateSession(botId: botId)
            } label: {
                toolbarComposeIconLabel
            }
            .disabled(isCreatingQuickSession)
            .contextMenu {
                Button {
                    openCustomNewSessionSheet(preferredBotId: botId)
                } label: {
                    Label(L10n.t("Custom New Session…", "自定义配置新建…"), systemImage: "slider.horizontal.3")
                }
                .accessibilityIdentifier("sessions-quick-new-custom")

                if !store.collabRoomsUnsupportedByHub {
                    Button {
                        Haptics.light()
                        showCreateCollabRoomSheet = true
                    } label: {
                        Label(L10n.t("New Collab Room…", "新建多人协作室…"), systemImage: "person.3.sequence.fill")
                    }
                    .accessibilityIdentifier("sessions-quick-new-collab-room")
                }
            }
            .accessibilityLabel(L10n.t("New Session", "新建会话"))
            .accessibilityIdentifier("sessions-new-button")

        case .showBotMenu(let orderedBots):
            Menu {
                quickBotMenuContent(orderedBots: orderedBots)
            } label: {
                toolbarComposeIconLabel
            }
            .disabled(isCreatingQuickSession)
            .accessibilityLabel(L10n.t("New Session", "新建会话"))
            .accessibilityIdentifier("sessions-new-button")

        case .openCustomSheet(let initialBotId):
            Button {
                openCustomNewSessionSheet(preferredBotId: initialBotId)
            } label: {
                toolbarComposeIconLabel
            }
            .accessibilityLabel(L10n.t("New Session", "新建会话"))
            .accessibilityIdentifier("sessions-new-button")
        }
    }

    private var toolbarComposeIconLabel: some View {
        Group {
            if isCreatingQuickSession {
                ProgressView()
                    .controlSize(.small)
                    .tint(NousTheme.accent)
            } else {
                Image(systemName: "square.and.pencil")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
            }
        }
    }

    @ViewBuilder
    private func quickBotMenuContent(orderedBots: [BotSummary]) -> some View {
        Section(L10n.t("Start Session With", "选择智能体直接新建")) {
            ForEach(orderedBots) { bot in
                Button {
                    quickCreateSession(botId: bot.id)
                } label: {
                    Label(
                        bot.name,
                        systemImage: bot.id == store.lastCreatedBotId ? "sparkles" : "bubble.left.and.bubble.right"
                    )
                }
                .accessibilityIdentifier("sessions-quick-new-bot-\(bot.slug)")
            }
        }
        Divider()
        Button {
            openCustomNewSessionSheet()
        } label: {
            Label(L10n.t("Custom New Session…", "自定义配置新建…"), systemImage: "slider.horizontal.3")
        }
        .accessibilityIdentifier("sessions-quick-new-custom")

        if !store.collabRoomsUnsupportedByHub {
            Button {
                Haptics.light()
                showCreateCollabRoomSheet = true
            } label: {
                Label(L10n.t("New Collab Room…", "新建多人协作室…"), systemImage: "person.3.sequence.fill")
            }
            .accessibilityIdentifier("sessions-quick-new-collab-room")
        }
    }

    @ViewBuilder
    private var smartEmptyStateNewSessionControl: some View {
        switch composeAction {
        case .directCreate(let botId):
            Button {
                quickCreateSession(botId: botId)
            } label: {
                HStack(spacing: 6) {
                    if isCreatingQuickSession {
                        ProgressView()
                            .controlSize(.small)
                            .tint(NousTheme.primaryButtonFg)
                    } else {
                        Image(systemName: "square.and.pencil")
                    }
                    Text(L10n.t("New Session", "新建会话"))
                        .font(.subheadline.weight(.semibold))
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(NousTheme.primaryButtonBg)
            .disabled(isCreatingQuickSession)
            .contextMenu {
                Button {
                    openCustomNewSessionSheet(preferredBotId: botId)
                } label: {
                    Label(L10n.t("Custom New Session…", "自定义配置新建…"), systemImage: "slider.horizontal.3")
                }
            }
            .accessibilityIdentifier("sessions-empty-new-session-button")

        case .showBotMenu(let orderedBots):
            Menu {
                quickBotMenuContent(orderedBots: orderedBots)
            } label: {
                HStack(spacing: 6) {
                    if isCreatingQuickSession {
                        ProgressView()
                            .controlSize(.small)
                            .tint(NousTheme.primaryButtonFg)
                    } else {
                        Image(systemName: "square.and.pencil")
                    }
                    Text(L10n.t("New Session", "新建会话"))
                        .font(.subheadline.weight(.semibold))
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(NousTheme.primaryButtonBg)
            .disabled(isCreatingQuickSession)
            .accessibilityIdentifier("sessions-empty-new-session-button")

        case .openCustomSheet(let initialBotId):
            Button {
                openCustomNewSessionSheet(preferredBotId: initialBotId)
            } label: {
                Label(L10n.t("New Session", "新建会话"), systemImage: "square.and.pencil")
                    .font(.subheadline.weight(.semibold))
            }
            .buttonStyle(.borderedProminent)
            .tint(NousTheme.primaryButtonBg)
            .accessibilityIdentifier("sessions-empty-new-session-button")
        }
    }

    // MARK: - Unified CollabRooms Section (Flat Progressive Entry)

    private var collabRoomsSection: some View {
        Section {
            ForEach(visibleCollabRooms) { summary in
                collabRoomRow(summary)
            }
        } header: {
            HStack(spacing: 6) {
                Image(systemName: "person.3.sequence.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
                Text(L10n.t("Collab Rooms (\(visibleCollabRooms.count))", "多人协作室 (\(visibleCollabRooms.count))"))
                    .font(.caption.weight(.semibold))
                Spacer()
                if !store.collabRoomsUnsupportedByHub {
                    Button {
                        Haptics.light()
                        showCreateCollabRoomSheet = true
                    } label: {
                        Label(L10n.t("New", "新建"), systemImage: "plus")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("sessions-collab-rooms-new-button")
                }
            }
            .accessibilityIdentifier("sessions-collab-rooms-section-header")
        }
    }

    private func collabRoomRow(_ summary: CollabRoomSummary) -> some View {
        let room = summary.room
        let isSelected = store.selectedCollabRoomId == room.id
        let kindBadge = collabKindTag(room.kind)
        return Button {
            Haptics.selection()
            store.openCollabRoom(room.id)
        } label: {
            HStack(spacing: 11) {
                collabStackedAvatarBadge(room: room)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(room.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(isSelected ? NousTheme.accent : NousTheme.inkPrimary)
                            .lineLimit(1)

                        Text(kindBadge.label)
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(kindBadge.tint)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(kindBadge.tint.opacity(0.13), in: Capsule())
                            .fixedSize()
                    }

                    HStack(spacing: 5) {
                        Text(L10n.t(
                            "\(max(1, summary.memberCount)) members",
                            "\(max(1, summary.memberCount)) 成员"
                        ))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)

                        if summary.openTaskCount > 0 {
                            Text("·")
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkTertiary)
                            Text(L10n.t("\(summary.openTaskCount) tasks", "\(summary.openTaskCount) 任务"))
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(NousTheme.ok)
                        }

                        if room.status == .paused {
                            Text("· \(L10n.t("Paused", "已暂停"))")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.warn)
                        } else if room.kind == .council || room.floorPolicy == .council,
                                  room.councilStage != .idle {
                            Text("· \(room.councilStage.rawValue)")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(NousTheme.delegation)
                        }
                    }
                    .lineLimit(1)
                }

                Spacer(minLength: 4)

                PulsingStatusDot(
                    color: collabRoomStatusColor(room.status),
                    isPulsing: summary.isLiveActive,
                    size: 7
                )
            }
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(
            isSelected
                ? NousTheme.accentSoft
                : NousTheme.cardBackground
        )
        .contextMenu {
            if room.status != .archived {
                Button {
                    Task {
                        if room.status == .paused {
                            _ = await store.resumeCollabRoom(roomId: room.id)
                        } else {
                            _ = await store.pauseCollabRoom(roomId: room.id)
                        }
                    }
                } label: {
                    Label(
                        room.status == .paused ? L10n.t("Resume Room", "恢复房间") : L10n.t("Pause Room", "暂停房间"),
                        systemImage: room.status == .paused ? "play.circle" : "pause.circle"
                    )
                }

                Button(role: .destructive) {
                    Task { _ = await store.archiveCollabRoom(roomId: room.id) }
                } label: {
                    Label(L10n.t("Archive Room", "归档房间"), systemImage: "archivebox")
                }
            }
        }
        .accessibilityIdentifier("sessions-collab-room-row-\(room.id)")
    }

    private func collabStackedAvatarBadge(room: CollabRoomRecord) -> some View {
        let primaryTint = NousTheme.avatarTint(for: room.id)
        let secondaryTint = NousTheme.avatarTint(for: room.title + room.kind.rawValue)
        return ZStack(alignment: .bottomTrailing) {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(primaryTint.opacity(0.16))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(primaryTint.opacity(0.32), lineWidth: 1)
                )
                .frame(width: 30, height: 30)
                .overlay {
                    Image(systemName: room.kind == .council ? "scale.3d" : "person.2.fill")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(primaryTint)
                }
                .offset(x: -3, y: -3)

            Circle()
                .fill(secondaryTint)
                .frame(width: 16, height: 16)
                .overlay(
                    Circle().strokeBorder(NousTheme.cardBackground, lineWidth: 1.5)
                )
                .overlay {
                    Image(systemName: "sparkles")
                        .font(.system(size: 8, weight: .bold))
                        .foregroundStyle(.white)
                }
                .offset(x: 2, y: 2)
        }
        .frame(width: 36, height: 36)
    }

    private func collabKindTag(_ kind: CollabRoomKind) -> (label: String, tint: Color) {
        switch kind {
        case .swarm: return (L10n.t("Swarm", "蜂群"), NousTheme.accent)
        case .group: return (L10n.t("Group", "协作群"), NousTheme.ok)
        case .council: return (L10n.t("Council", "评审团"), NousTheme.delegation)
        case .unknown(let raw): return (raw, NousTheme.inkSecondary)
        }
    }

    private func collabRoomStatusColor(_ status: CollabRoomStatus) -> Color {
        switch status {
        case .active: return NousTheme.ok
        case .review: return NousTheme.delegation
        case .paused: return NousTheme.warn
        case .done, .archived, .unknown: return NousTheme.inkTertiary
        }
    }

    // MARK: - Actionable Needs You Banner

    private var needsYouBannerSection: some View {
        let actionable = store.snapshot.inbox.actionableCount
        let hasHardL2 = store.snapshot.inbox.pendingApprovals.contains(where: { $0.isHardL2 })
        let tint = hasHardL2 ? NousTheme.danger : NousTheme.warn

        return Section {
            Button {
                Haptics.medium()
                store.selectedTab = .needsYou
            } label: {
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(tint.opacity(0.15))
                            .frame(width: 36, height: 36)
                        Image(systemName: hasHardL2 ? "exclamationmark.shield.fill" : "bell.badge.fill")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(tint)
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
                        .foregroundStyle(tint)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .calmCard(
                    cornerRadius: 14,
                    fill: tint.opacity(0.08),
                    border: tint.opacity(0.28)
                )
            }
            .buttonStyle(CalmPressButtonStyle())
            .accessibilityIdentifier("sessions-needs-you-banner")
            .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
    }

    // MARK: - Initial Loading & Filter-Aware Empty States

    private var initialLoadingSection: some View {
        Section {
            VStack(spacing: 12) {
                ProgressView()
                    .controlSize(.regular)
                    .tint(NousTheme.accent)
                Text(L10n.t("Syncing sessions…", "正在同步会话…"))
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(NousTheme.inkSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 44)
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
    }

    @ViewBuilder
    private func filterAwareEmptyStateSection(botLookup: [String: BotSummary]) -> some View {
        Section {
            VStack(spacing: 12) {
                switch selectedFilter {
                case .archived:
                    Image(systemName: "archivebox")
                        .font(.largeTitle)
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(L10n.t("No Archived Sessions", "暂无已归档会话"))
                        .font(.headline)
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(L10n.t(
                        "Archived sessions will appear here and can be restored anytime.",
                        "归档后的会话会显示在这里，可随时恢复到活跃列表。"
                    ))
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .multilineTextAlignment(.center)
                    Button {
                        Haptics.selection()
                        selectedFilter = .all
                    } label: {
                        Label(L10n.t("Show All", "查看全部"), systemImage: "tray.full")
                            .font(.subheadline.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(NousTheme.primaryButtonBg)
                    .padding(.top, 4)

                case .active:
                    Image(systemName: "sparkles")
                        .font(.largeTitle)
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(L10n.t("No Active Sessions", "暂无活跃会话"))
                        .font(.headline)
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(L10n.t(
                        "All sessions are idle right now. View all sessions or start a new one.",
                        "当前没有运行中或待处理的会话。可以查看全部会话，或发起新任务。"
                    ))
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .multilineTextAlignment(.center)
                    HStack(spacing: 10) {
                        Button {
                            Haptics.selection()
                            selectedFilter = .all
                        } label: {
                            Text(L10n.t("Show All", "查看全部"))
                                .font(.subheadline.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .tint(NousTheme.accent)

                        smartEmptyStateNewSessionControl
                    }
                    .padding(.top, 4)

                case .bot(let botId):
                    let botName = botLookup[botId]?.name ?? botId
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.largeTitle)
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(L10n.t("No Sessions for \(botName)", "\(botName) 暂无会话"))
                        .font(.headline)
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(L10n.t(
                        "Start a fresh session with \(botName), or switch back to all sessions.",
                        "立即与 \(botName) 发起新会话，或切回查看全部会话。"
                    ))
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .multilineTextAlignment(.center)
                    HStack(spacing: 10) {
                        Button {
                            Haptics.selection()
                            selectedFilter = .all
                        } label: {
                            Text(L10n.t("Show All", "查看全部"))
                                .font(.subheadline.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .tint(NousTheme.accent)

                        smartEmptyStateNewSessionControl
                    }
                    .padding(.top, 4)

                case .all:
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.largeTitle)
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(L10n.t("No Sessions Yet", "暂无会话"))
                        .font(.headline)
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(
                        useInlineNavigationDestination
                            ? L10n.t(
                                "Tap the compose button in the bottom-right corner to start a new session with any Bot, or use Voice Dispatch.",
                                "点击右下角快捷按钮发起新会话，或使用语音派单快速启动任务。"
                            )
                            : L10n.t(
                                "Tap the compose button above to start a new session with any Bot, or use Voice Dispatch.",
                                "点击上方编辑按钮发起新会话，或使用语音派单快速启动任务。"
                            )
                    )
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .multilineTextAlignment(.center)
                    smartEmptyStateNewSessionControl
                        .padding(.top, 4)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 32)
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
            .padding(.horizontal, 4)
            .padding(.vertical, 2)
        }
        .scrollClipDisabled()
    }

    private func filterChip(_ title: String, isSelected: Bool, id: String, action: @escaping () -> Void) -> some View {
        Button {
            Haptics.selection()
            action()
        } label: {
            Text(title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkSecondary)
                .padding(.horizontal, 13)
                .frame(minHeight: 32)
                .background(
                    isSelected ? NousTheme.primaryButtonBg : NousTheme.cardBackground,
                    in: Capsule()
                )
                .overlay(
                    Capsule()
                        .strokeBorder(isSelected ? Color.clear : NousTheme.hairline, lineWidth: 1)
                )
                .frame(minHeight: 40)
                .contentShape(Rectangle())
        }
        .buttonStyle(CalmPressButtonStyle())
        .accessibilityIdentifier(id)
    }

    // MARK: - Unified Global Search Results

    @ViewBuilder
    private var searchResultsSection: some View {
        let grouped = GroupedGlobalSearchResults(hits: globalSearchHits)

        if isSearching {
            Section(L10n.t("Global Search", "全局搜索")) {
                HStack(spacing: 10) {
                    ProgressView()
                    Text(L10n.t("Searching sessions, messages, workstreams & docs…", "正在搜索会话、消息、工作流与文档…"))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                .listRowBackground(NousTheme.cardBackground)
            }
        } else if grouped.isEmpty {
            Section(L10n.t("Global Search", "全局搜索")) {
                Text(L10n.t("No matching sessions, messages, workstreams, or docs", "未找到匹配的会话、消息、工作流或文档"))
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .listRowBackground(NousTheme.cardBackground)
            }
        } else {
            if !grouped.sessions.isEmpty {
                Section {
                    ForEach(grouped.sessions) { hit in
                        globalSearchHitRow(hit, icon: "bubble.left.and.bubble.right.fill", tint: NousTheme.accent)
                    }
                } header: {
                    Text(L10n.t("Sessions (\(grouped.sessions.count))", "会话 (\(grouped.sessions.count))"))
                        .accessibilityIdentifier("global-search-section-sessions")
                }
            }

            if !grouped.messages.isEmpty {
                Section {
                    ForEach(grouped.messages) { hit in
                        globalSearchHitRow(hit, icon: "text.bubble.fill", tint: NousTheme.ok)
                    }
                } header: {
                    Text(L10n.t("Messages (\(grouped.messages.count))", "消息 (\(grouped.messages.count))"))
                        .accessibilityIdentifier("global-search-section-messages")
                }
            }

            if !grouped.workstreams.isEmpty {
                Section {
                    ForEach(grouped.workstreams) { hit in
                        globalSearchHitRow(hit, icon: "rectangle.3.group.fill", tint: NousTheme.delegation)
                    }
                } header: {
                    Text(L10n.t("Workstreams (\(grouped.workstreams.count))", "工作流 (\(grouped.workstreams.count))"))
                        .accessibilityIdentifier("global-search-section-workstreams")
                }
            }

            if !grouped.docs.isEmpty {
                Section {
                    ForEach(grouped.docs) { hit in
                        globalSearchHitRow(hit, icon: "doc.text.fill", tint: NousTheme.wakeup)
                    }
                } header: {
                    Text(L10n.t("Docs (\(grouped.docs.count))", "文档 (\(grouped.docs.count))"))
                        .accessibilityIdentifier("global-search-section-docs")
                }
            }
        }
    }

    private func globalSearchHitRow(_ hit: GlobalSearchHit, icon: String, tint: Color) -> some View {
        Button {
            Haptics.light()
            openGlobalSearchHit(hit)
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: icon)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(tint)
                    .frame(width: 24, height: 24)
                    .background(tint.opacity(0.13), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(hit.title.isEmpty ? hit.rawId : hit.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if let turn = hit.turnIndex, turn > 0 {
                            Text(L10n.t("Turn \(turn)", "第 \(turn) 轮"))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(NousTheme.inkTertiary)
                        } else if let slug = hit.slug, !slug.isEmpty {
                            Text(slug)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NousTheme.inkTertiary)
                                .lineLimit(1)
                        }
                    }

                    if !hit.snippet.isEmpty {
                        highlightedSnippet(hit.snippet, query: searchText)
                            .font(.caption)
                            .lineLimit(2)
                    }
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(NousTheme.cardBackground)
        .accessibilityIdentifier("global-search-hit-\(hit.type.rawValue)-\(hit.rawId)")
    }

    private func openGlobalSearchHit(_ hit: GlobalSearchHit) {
        switch hit.type {
        case .session:
            if let sid = hit.resolvedSessionId {
                store.pendingHighlightTurnIndex = nil
                store.selectedSessionId = sid
            }
        case .message:
            if let sid = hit.resolvedSessionId {
                store.pendingHighlightTurnIndex = (hit.turnIndex ?? 0) > 0 ? hit.turnIndex : nil
                store.selectedSessionId = sid
            }
        case .workstream:
            if let wsId = hit.resolvedWorkstreamId {
                if !useInlineNavigationDestination {
                    store.selectedSessionId = nil
                    store.selectedWorkstreamId = wsId
                } else {
                    inspectedSearchWorkstream = (workstreamId: wsId, docSlug: nil)
                }
            }
        case .doc:
            if let wsId = hit.resolvedWorkstreamId {
                inspectedSearchWorkstream = (workstreamId: wsId, docSlug: hit.slug)
            }
        case .unknown:
            if let sid = hit.resolvedSessionId {
                store.pendingHighlightTurnIndex = nil
                store.selectedSessionId = sid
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

    /// Caps trailing metadata badges to 2, strictly prioritizing Attention > Timer > Plan > Branch.
    private func prioritizedTrailingBadges(for session: SessionSummary) -> [SessionTrailingBadge] {
        var badges: [SessionTrailingBadge] = []
        if let attention = session.pendingAttentionCount, attention > 0 {
            badges.append(.attention(attention))
        }
        if let started = session.activeTurnStartedAt, session.isActiveTurn {
            badges.append(.timer(started))
        }
        if let progress = session.effectivePlanProgress {
            badges.append(.plan(progress))
        }
        if let branch = session.branchName, !branch.isEmpty {
            badges.append(.branch(branch))
        }
        return Array(badges.prefix(2))
    }

    @ViewBuilder
    private func trailingBadgeView(_ badge: SessionTrailingBadge) -> some View {
        switch badge {
        case .attention(let count):
            HStack(spacing: 3) {
                Image(systemName: "bell.badge.fill")
                    .font(.system(size: 10))
                Text("\(count)")
                    .font(.caption2.monospacedDigit().weight(.bold))
            }
            .foregroundStyle(NousTheme.warn)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(NousTheme.warn.opacity(0.14), in: Capsule())
            .fixedSize(horizontal: true, vertical: false)

        case .timer(let started):
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
                Text(ActiveTurnTimer(startedAtMs: started).formattedElapsed(nowMs: nowMs))
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
                    .fixedSize(horizontal: true, vertical: false)
            }

        case .plan(let progress):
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

        case .branch(let branch):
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

    private func sidechatRunningBadge(count: Int) -> some View {
        let label = count > 1
            ? L10n.t("SideChat ×\(count)", "旁聊 ×\(count)")
            : L10n.t("SideChat running", "旁聊运行中")
        return HStack(spacing: 4) {
            PulsingStatusDot(color: NousTheme.accent, isPulsing: true, size: 5)
            Text(label)
                .font(.caption2.weight(.semibold))
                .lineLimit(1)
        }
        .foregroundStyle(NousTheme.accent)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(NousTheme.accentSoft, in: Capsule())
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityIdentifier("session-row-sidechat-running-badge")
    }

    @ViewBuilder
    private func sessionRow(_ session: SessionSummary, botLookup: [String: BotSummary]) -> some View {
        let bot = botLookup[session.botId]
        let botName = bot?.name ?? session.botId
        let trailingBadges = prioritizedTrailingBadges(for: session)
        let activeSidechats = session.activeSidechatsCount ?? 0

        Button {
            Haptics.light()
            store.pendingHighlightTurnIndex = nil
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
                        if session.effectiveDerivedState == .idle && activeSidechats > 0 {
                            PulsingStatusDot(color: NousTheme.accent, isPulsing: true, size: 6)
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

                    if let preview = session.displayPreview, !preview.isEmpty {
                        Text(preview)
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(2)
                    }

                    HStack(spacing: 6) {
                        SessionStateBadge(state: session.effectiveDerivedState)
                            .fixedSize(horizontal: true, vertical: false)

                        if activeSidechats > 0 {
                            sidechatRunningBadge(count: activeSidechats)
                        }

                        Text(botName)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)

                        Spacer(minLength: 4)

                        ForEach(trailingBadges) { badge in
                            trailingBadgeView(badge)
                        }
                    }
                }
            }
            .padding(.vertical, 3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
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
    var initialBotId: String? = nil
    var initialProjectId: String? = nil
    var initialWorkstreamId: String? = nil
    @Environment(\.dismiss) private var dismiss

    @State private var selectedBotId: String = ""
    @State private var selectedProjectId: String = ""
    @State private var selectedWorkstreamId: String = ""
    @State private var selectedModel: String = ""
    @State private var selectedEffort: String = ""
    @State private var initialTitle: String = ""
    @State private var initialPrompt: String = ""
    @State private var isCreating = false
    @State private var createErrorMessage: String? = nil

    private var selectedBot: BotSummary? {
        store.snapshot.bots.first(where: { $0.id == selectedBotId }) ?? store.snapshot.bots.first
    }

    private var activeWorkstreams: [WorkstreamSummary] {
        store.snapshot.workstreams.filter { $0.status != "archived" }
    }

    private var availableModels: [ProviderModelOption] {
        guard let bot = selectedBot else { return [] }
        let normProv = ProviderNativeCapabilitiesSnapshot.normalizeProviderId(bot.defaultProvider)
        if let entry = store.providerCatalog.first(where: {
            ProviderNativeCapabilitiesSnapshot.normalizeProviderId($0.id) == normProv
        }) {
            return entry.models
        }
        return store.providerCatalog.flatMap(\.models)
    }

    private var activeEffortSupport: ResolvedEffortSupport {
        guard let bot = selectedBot else {
            return ResolvedEffortSupport(supportsEffort: true, supportedEfforts: ["low", "medium", "high", "xhigh", "max"])
        }
        let targetModel = selectedModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? bot.defaultModel
            : selectedModel
        let pKey = MultiHubStore.nativeProviderCacheKey(nodeId: bot.defaultNodeId, provider: bot.defaultProvider)
        let liveCaps = store.nativeCapabilitiesByProviderKey[pKey]
        return ProviderNativeCapabilitiesSnapshot.resolveEffortSupport(
            providerId: bot.defaultProvider,
            modelId: targetModel,
            providerCatalog: store.providerCatalog,
            nativeCapabilities: liveCaps
        )
    }

    private var effortOptions: [String] {
        [""] + activeEffortSupport.supportedEfforts
    }

    private func reconcileSelectedEffortForActiveModel() {
        let support = activeEffortSupport
        if !support.supportsEffort {
            selectedEffort = ""
        } else if !selectedEffort.isEmpty && !support.supportedEfforts.contains(selectedEffort) {
            selectedEffort = ""
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMsg = createErrorMessage, !errorMsg.isEmpty {
                    Section {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.subheadline)
                                .foregroundStyle(NousTheme.danger)
                            Text(errorMsg)
                                .font(.footnote)
                                .foregroundStyle(NousTheme.danger)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 2)
                    }
                    .listRowBackground(NousTheme.danger.opacity(0.08))
                }

                Section(L10n.t("Select Bot", "选择智能体")) {
                    if store.snapshot.bots.isEmpty {
                        HStack(spacing: 10) {
                            Image(systemName: "cpu")
                                .foregroundStyle(NousTheme.inkTertiary)
                            Text(L10n.t(
                                "No bots available on this Hub yet. Check your Hub connection or configure a Bot first.",
                                "当前 Hub 暂无可用智能体，请先检查 Hub 连接或配置智能体。"
                            ))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 4)
                    } else {
                        ForEach(store.orderedBotsForNewSession) { bot in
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
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if !store.snapshot.projects.isEmpty || !activeWorkstreams.isEmpty {
                    Section(L10n.t("Context (Optional)", "工作上下文（可选）")) {
                        if !store.snapshot.projects.isEmpty {
                            Picker(L10n.t("Project", "关联项目"), selection: $selectedProjectId) {
                                Text(L10n.t("Default Workspace", "默认工作区")).tag("")
                                ForEach(store.snapshot.projects) { project in
                                    Text(project.name).tag(project.id)
                                }
                            }
                        }

                        if !activeWorkstreams.isEmpty {
                            Picker(L10n.t("Workstream", "所属工作流"), selection: $selectedWorkstreamId) {
                                Text(L10n.t("None", "不关联")).tag("")
                                ForEach(activeWorkstreams) { ws in
                                    Text(ws.title).tag(ws.id)
                                }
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

                    if activeEffortSupport.supportsEffort {
                        Picker(L10n.t("Effort", "推理深度"), selection: $selectedEffort) {
                            ForEach(effortOptions, id: \.self) { level in
                                Text(L10n.effortLevel(level)).tag(level)
                            }
                        }
                        .pickerStyle(.menu)
                    } else {
                        Text(L10n.t(
                            "This model does not support configurable reasoning effort.",
                            "当前模型不支持调整推理深度。"
                        ))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                    }
                }

                Section(L10n.t("Title & Opening Prompt (Optional)", "标题与首条消息（可选）")) {
                    TextField(L10n.t("Session title", "会话标题"), text: $initialTitle)
                    TextField(
                        L10n.t("Ask the agent to start working…", "输入首条指令让智能体立即开始…"),
                        text: $initialPrompt,
                        axis: .vertical
                    )
                    .lineLimit(2...5)
                }
            }
            .scrollDismissesKeyboard(.interactively)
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
                let preferredBot = initialBotId.flatMap { bid in
                    store.snapshot.bots.first(where: { $0.id == bid })
                } ?? store.lastCreatedBotId.flatMap { bid in
                    store.snapshot.bots.first(where: { $0.id == bid })
                } ?? store.snapshot.bots.first
                if let bot = preferredBot {
                    selectedBotId = bot.id
                    selectedModel = bot.defaultModel
                    selectedEffort = bot.defaultEffort ?? ""
                    selectedProjectId = initialProjectId ?? bot.defaultProjectId ?? ""
                } else if let initialProjectId {
                    selectedProjectId = initialProjectId
                }
                if let initialWorkstreamId {
                    selectedWorkstreamId = initialWorkstreamId
                }
                reconcileSelectedEffortForActiveModel()
            }
            .onChange(of: selectedBotId) { _, _ in
                reconcileSelectedEffortForActiveModel()
            }
            .onChange(of: selectedModel) { _, _ in
                reconcileSelectedEffortForActiveModel()
            }
        }
    }

    private func createSession() {
        guard let bot = selectedBot else { return }
        Haptics.medium()
        isCreating = true
        createErrorMessage = nil
        let cleanTitle = initialTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanPrompt = initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let proj = selectedProjectId.isEmpty ? nil : selectedProjectId
        let wsId = selectedWorkstreamId.isEmpty ? nil : selectedWorkstreamId
        let model = selectedModel.isEmpty ? nil : selectedModel
        let effort = (activeEffortSupport.supportsEffort && !selectedEffort.isEmpty) ? selectedEffort : nil
        Task {
            let ok = await store.startNewSession(
                botId: bot.id,
                title: cleanTitle.isEmpty ? nil : cleanTitle,
                projectId: proj,
                model: model,
                effort: effort,
                workstreamId: wsId,
                initialPrompt: cleanPrompt.isEmpty ? nil : cleanPrompt
            )
            isCreating = false
            if ok {
                dismiss()
            } else {
                Haptics.error()
                createErrorMessage = store.lastErrorMessage
                    ?? L10n.t(
                        "Unable to start session while offline. Your prompt has been kept so you can retry.",
                        "当前处于离线状态，无法创建会话。你的输入已保留，重连后可直接重试。"
                    )
            }
        }
    }
}

private struct SoftBottomScrollEdgeModifier: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.scrollEdgeEffectStyle(.soft, for: .bottom)
        } else {
            content
        }
    }
}

private struct ConditionalSessionNavigationDestination: ViewModifier {
    let enabled: Bool
    @Binding var selectedSessionId: String?
    @Binding var selectedCollabRoomId: String?
    let store: MultiHubStore
    let startConversationAtTop: Bool
    let highlightTurnIndex: Int?

    func body(content: Content) -> some View {
        if enabled {
            content
                .navigationDestination(item: $selectedSessionId) { sessionId in
                    ConversationDetailView(
                        store: store,
                        sessionId: sessionId,
                        startAtTop: startConversationAtTop,
                        highlightTurnIndex: highlightTurnIndex
                    )
                    .id("\(store.activeHubId ?? ""):\(sessionId)")
                }
                .navigationDestination(item: $selectedCollabRoomId) { roomId in
                    CollabRoomView(store: store, roomId: roomId)
                        .id("\(store.activeHubId ?? ""):\(roomId)")
                }
        } else {
            content
        }
    }
}
