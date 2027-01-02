import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Timeline Grouping & Memoized Snapshot Models

private struct SubagentRowItem: Identifiable, Equatable {
    let id: String
    let role: String
    let status: String
}

private struct MemoizedTimelineData {
    var items: [ConversationTimelineItem] = []
    var priorChapterItems: [String: [ConversationTimelineItem]] = [:]
    var rowIds: Set<String> = []
    var turnsWithDedicatedThinking: Set<Int> = []
    var turnsWithErroredTools: Set<Int> = []
    var approvalResolutionsById: [String: SessionEvent] = [:]
    var decisionResolutionsById: [String: SessionEvent] = [:]
    var subagents: [SubagentRowItem] = []
    var latestErrorEventId: String? = nil
    var assistantDataByEventId: [String: PrecomputedAssistantRowData] = [:]
    var userDataByEventId: [String: PrecomputedUserRowData] = [:]
}

// MARK: - Conversation Detail View

struct ConversationDetailView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String
    var startAtTop: Bool = false
    var highlightTurnIndex: Int? = nil
    var showInlineOfflineBanner: Bool = true

    // Isolated reference-type controllers so 20Hz streaming & typing NEVER mutate @State on this view
    @State private var scrollController = ConversationScrollController()
    @State private var composerBridge = ConversationComposerBridge()

    // Memoized timeline & O(1) find match map
    @State private var cachedTimeline = MemoizedTimelineData()
    @State private var cachedFindMatchIds: [String] = []
    @State private var cachedFindMatchIndexById: [String: Int] = [:]

    // Initial hydration & highlight-jump state
    @State private var initialHydrationToken: Int = 0
    @State private var didScrollToHighlightTurn = false
    @State private var highlightedEventId: String? = nil

    // Unified floating tray (Action Dock + Session Plan Bar)
    @State private var showPlanExpanded = false
    @State private var inspectedSubagent: SubagentLaneViewModel? = nil
    @State private var fetchedSubagentSummaries: [SubagentSummaryRecord] = []
    @State private var isActionDockExpanded = false
    @State private var actionDockIndex = 0
    @State private var knownDockItemIds: Set<String> = []
    @State private var didSeedDockItems = false
    @State private var showSubagentsExpanded = false

    // Sheets, alerts & dialogs
    @State private var inspectedToolCall: PairedToolCall? = nil
    @State private var showModelSwitcher = false
    @State private var showNewSessionSheet = false
    @State private var isCreatingQuickSession = false
    @State private var showRenameSessionAlert = false
    @State private var renameSessionDraft: String = ""
    @State private var showSessionInspector = false
    @State private var showSideChatSheet = false
    @State private var showPromoteToRoomSheet = false
    @State private var pendingInitialSidechatId: String? = nil
    @State private var diffSheetSessionId: String? = nil
    @State private var selectableTextPayload: SelectableTextPayload? = nil
    @State private var isFindBarPresented = false
    @State private var findQuery: String = ""
    @State private var activeFindIndex: Int = 0
    @FocusState private var isFindFieldFocused: Bool
    @State private var isRetryingFailedTurn = false
    @State private var pendingRollbackTarget: (turnIndex: Int, originalText: String)? = nil
    @State private var lightboxArtifact: ArtifactRef? = nil
    @State private var pendingSharePayload: LazySharePayload? = nil

    // MARK: - Lightweight Derived Accessors

    private var session: SessionSummary? {
        store.snapshot.sessions.first(where: { $0.id == sessionId })
    }

    private var bot: BotSummary? {
        guard let botId = session?.botId else { return nil }
        return store.snapshot.bots.first(where: { $0.id == botId })
    }

    private var node: NodeSummary? {
        guard let nodeId = session?.nodeId else { return nil }
        return store.snapshot.nodes.first(where: { $0.id == nodeId })
    }

    private var filePreviewContext: FilePreviewTarget {
        let projectRepo = session?.projectId.flatMap { pid in
            store.snapshot.projects.first(where: { $0.id == pid })?.repoPath
        }
        return FilePreviewTarget(
            sessionId: sessionId,
            nodeId: session?.nodeId,
            cwd: session?.worktreePath ?? projectRepo
        )
    }

    private var catalogContextWindow: Int? {
        guard let s = session else { return nil }
        for provider in store.providerCatalog {
            if let found = provider.models.first(where: { $0.id == s.model }),
               let ctx = found.contextWindowTokens {
                return ctx
            }
        }
        return nil
    }

    private var activeFindEventId: String? {
        guard !cachedFindMatchIds.isEmpty else { return nil }
        let clamped = min(max(0, activeFindIndex), cachedFindMatchIds.count - 1)
        return cachedFindMatchIds[clamped]
    }

    private var relatedSessionIds: Set<String> {
        var ids: Set<String> = [sessionId]
        for s in store.snapshot.sessions where s.parentSessionId == sessionId || s.rootSessionId == sessionId {
            ids.insert(s.id)
        }
        return ids
    }

    private var sessionApprovals: [ApprovalRequest] {
        store.snapshot.inbox.pendingApprovals.filter { relatedSessionIds.contains($0.sessionId) }
    }

    private var sessionDecisions: [DecisionRequest] {
        store.snapshot.inbox.pendingDecisions.filter { relatedSessionIds.contains($0.sessionId) }
    }

    private var totalDockItems: Int {
        sessionApprovals.count + sessionDecisions.count
    }

    private var activeTrayPlan: SessionPlanSnapshot? {
        session?.activeTrayPlan
    }

    private var currentDockItemIds: Set<String> {
        var ids = Set<String>()
        for a in sessionApprovals { ids.insert("appr:\(a.approvalId)") }
        for d in sessionDecisions { ids.insert("dec:\(d.id)") }
        return ids
    }

    private var earliestChapterWithMore: LoadedRolloverChapter? {
        store.priorChapters.first(where: { $0.hasMore })
    }

    private var canLoadMoreHistory: Bool {
        earliestChapterWithMore != nil
            || store.hasMoreSessionEvents
            || store.nextPreviousChapterGeneration != nil
    }

    private var isLoadingMoreHistory: Bool {
        store.isLoadingEarlierEvents
            || store.isLoadingPreviousChapter
            || store.isLoadingEarlierChapterEvents
    }

    private var isSessionReadOnly: Bool {
        guard let s = session else { return false }
        return s.archived || s.status == "closed"
    }

    private var sessionPendingOfflineMutations: [OfflineQueuedMutation] {
        store.pendingOfflineMutations(for: sessionId)
    }

    private var isInitialLoadingState: Bool {
        (store.loadedSessionId != sessionId
            || store.isLoadingSessionId == sessionId
            || store.isSyncing)
            && cachedTimeline.items.isEmpty
            && store.priorChapters.isEmpty
    }

    private var scrollContainerKey: String {
        "\(store.activeHubId ?? ""):\(sessionId)"
    }

    private func timelineContainsRowId(_ rowId: String) -> Bool {
        cachedTimeline.rowIds.contains(rowId)
    }

    // MARK: - Body

    var body: some View {
        GeometryReader { outerGeo in
            let trayMaxHeight = min(360, max(180, outerGeo.size.height * 0.45))

            VStack(spacing: 0) {
                if let s = session {
                    stickyStatusBar(s)
                }

                if showInlineOfflineBanner && !store.hubs.isEmpty && store.connectionStatus.badge == .offline {
                    OfflineReconnectBanner(store: store)
                }

                ScrollViewReader { proxy in
                    VStack(spacing: 0) {
                        if isFindBarPresented {
                            inlineFindBar(proxy: proxy)
                                .transition(.move(edge: .top).combined(with: .opacity))
                        }

                        ZStack(alignment: .bottomTrailing) {
                            conversationScrollContainer(proxy: proxy)
                                .overlay(alignment: .top) {
                                    LinearGradient(
                                        colors: [NousTheme.canvas.opacity(0.82), NousTheme.canvas.opacity(0)],
                                        startPoint: .top,
                                        endPoint: .bottom
                                    )
                                    .frame(height: 10)
                                    .allowsHitTesting(false)
                                }
                                .overlay(alignment: .bottom) {
                                    LinearGradient(
                                        colors: [NousTheme.canvas.opacity(0), NousTheme.canvas.opacity(0.88), NousTheme.canvas],
                                        startPoint: .top,
                                        endPoint: .bottom
                                    )
                                    .frame(height: 22)
                                    .allowsHitTesting(false)
                                }

                            // Isolated leaf view observes only isPinnedToBottom & isViewportShort
                            ScrollToBottomFloatingButton(scrollController: scrollController) {
                                scrollController.requestScrollToBottom(animated: true, expectedSessionKey: scrollContainerKey)
                            }
                        }
                        .onAppear {
                            rebuildTimelineCache()
                            rebuildFindMatchCache()
                            seedDockStateIfNeeded()
                        }
                        .onChange(of: initialHydrationToken) { _, _ in
                            settleInitialScrollAfterHydration(proxy: proxy)
                        }
                        .onChange(of: highlightTurnIndex) { _, nextTurn in
                            guard nextTurn != nil else { return }
                            didScrollToHighlightTurn = false
                            tryScrollToHighlightTurnIfNeeded(proxy: proxy)
                        }
                        .onChange(of: store.activeSessionEvents) { _, _ in
                            // Never mutate or trigger scrollTo when Hub switch / session teardown empties events
                            // or when incoming events belong to a different session.
                            guard store.selectedSessionId == sessionId,
                                  store.loadedSessionId == sessionId else {
                                return
                            }
                            let prevLastId = cachedTimeline.items.last?.id
                            rebuildTimelineCache()
                            rebuildFindMatchCache()
                            tryScrollToHighlightTurnIfNeeded(proxy: proxy)

                            if let nextLastId = cachedTimeline.items.last?.id,
                               !cachedTimeline.items.isEmpty,
                               scrollController.hasSettledInitialScroll,
                               nextLastId != prevLastId,
                               scrollController.isPinnedToBottom,
                               !isLoadingMoreHistory,
                               scrollController.pendingPrependAnchorId == nil,
                               highlightTurnIndex == nil || didScrollToHighlightTurn {
                                scrollController.requestScrollToBottom(animated: true, expectedSessionKey: scrollContainerKey)
                            }
                        }
                        .onChange(of: store.priorChapters) { _, _ in
                            guard store.selectedSessionId == sessionId,
                                  store.loadedSessionId == sessionId else {
                                return
                            }
                            rebuildTimelineCache()
                        }
                        .onChange(of: store.activeHubId) { _, _ in
                            scrollController.dispatchGuard.invalidatePending()
                            scrollController.cancelPendingTasks()
                            scrollController.cancelPrependRestore()
                        }
                        .onChange(of: findQuery) { _, _ in
                            rebuildFindMatchCache()
                            activeFindIndex = 0
                            if let firstMatchId = cachedFindMatchIds.first {
                                scrollToFindMatch(eventId: firstMatchId, proxy: proxy)
                            }
                        }
                        .onChange(of: isFindBarPresented) { _, _ in
                            rebuildFindMatchCache()
                        }
                    }
                }

                // Unified Inset Floating Card Tray (Action Dock + Session Plan Bar — Mutually Exclusive)
                if totalDockItems > 0 || activeTrayPlan != nil {
                    unifiedFloatingTray(maxExpandedHeight: trayMaxHeight)
                }

                // Isolated Composer owning its own @State composerText, @FocusState, slash & voice state
                ConversationComposerView(
                    store: store,
                    sessionId: sessionId,
                    session: session,
                    bot: bot,
                    bridge: composerBridge,
                    onFocusChanged: { focused in
                        if focused && (isActionDockExpanded || showPlanExpanded) {
                            withAnimation(.easeOut(duration: 0.18)) {
                                isActionDockExpanded = false
                                showPlanExpanded = false
                            }
                        }
                        scrollController.keyboardFocusScrollTask?.cancel()
                        scrollController.keyboardFocusScrollTask = nil
                        if focused && scrollController.isPinnedToBottom && !cachedTimeline.items.isEmpty {
                            let targetKey = scrollContainerKey
                            let targetSid = sessionId
                            let targetHubId = store.activeHubId
                            scrollController.requestScrollToBottom(animated: true, expectedSessionKey: targetKey)
                            scrollController.keyboardFocusScrollTask = Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(260))
                                guard !Task.isCancelled,
                                      store.selectedSessionId == targetSid,
                                      store.activeHubId == targetHubId,
                                      composerBridge.isFocused,
                                      scrollController.isPinnedToBottom,
                                      !cachedTimeline.items.isEmpty else { return }
                                scrollController.requestScrollToBottom(animated: true, expectedSessionKey: targetKey)
                            }
                        }
                    },
                    onRequestSlashSheetAction: { action in
                        presentSlashAction(action)
                    },
                    onComposerHeightChange: { _ in
                        if scrollController.isPinnedToBottom && !cachedTimeline.items.isEmpty {
                            scrollController.requestScrollToBottom(animated: false, expectedSessionKey: scrollContainerKey)
                        }
                    }
                )
            }
        }
        .background(NousTheme.canvas)
        .environment(\.nousFilePreviewContext, filePreviewContext)
        .environment(\.nousOnAsyncContentHeightChange, {
            if !cachedTimeline.items.isEmpty {
                scrollController.requestScrollToBottomIfPinned(animated: false, expectedSessionKey: scrollContainerKey)
            }
        })
        .navigationTitle(session?.displayTitle ?? L10n.t("Session", "会话"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if !isSessionReadOnly && !store.collabRoomsUnsupportedByHub {
                    Button {
                        Haptics.light()
                        showPromoteToRoomSheet = true
                    } label: {
                        Image(systemName: "person.badge.plus")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                    }
                    .accessibilityLabel(L10n.t("Add Member / Group", "邀请成员 / 升级群聊"))
                    .accessibilityIdentifier("conversation-promote-room-button")
                }

                Button {
                    Haptics.light()
                    pendingInitialSidechatId = nil
                    showSideChatSheet = true
                } label: {
                    Image(systemName: "bubble.left.and.text.bubble.right")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                }
                .accessibilityLabel(L10n.t("Side Chat", "旁聊"))
                .accessibilityIdentifier("conversation-sidechat-button")

                Button {
                    Haptics.light()
                    showSessionInspector = true
                } label: {
                    Image(systemName: "info.circle")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                }
                .accessibilityLabel(L10n.t("Session Inspector", "会话详情"))
                .accessibilityIdentifier("conversation-inspector-button")
                .keyboardShortcut("i", modifiers: .command)
            }
        }
        .task(id: sessionId) {
            let targetHubId = store.activeHubId
            scrollController.resetForSession(
                startAtTop: startAtTop,
                hasHighlightTurn: highlightTurnIndex != nil
            )
            showPlanExpanded = false
            isActionDockExpanded = false
            isFindBarPresented = false
            findQuery = ""
            activeFindIndex = 0
            didScrollToHighlightTurn = false
            didSeedDockItems = false
            fetchedSubagentSummaries = []

            guard store.selectedSessionId == sessionId else { return }
            await store.openSession(sessionId)
            guard !Task.isCancelled,
                  store.selectedSessionId == sessionId,
                  store.activeHubId == targetHubId else {
                return
            }
            rebuildTimelineCache()
            rebuildFindMatchCache()
            seedDockStateIfNeeded()
            initialHydrationToken &+= 1

            async let capsTask = store.fetchSessionNativeCapabilities(sessionId: sessionId)
            async let queueTask = store.fetchSessionQueue(sessionId: sessionId)
            let shouldFetchTemplates = store.promptTemplates.isEmpty && !store.promptTemplatesUnsupportedByHub
            let targetBotId = session?.botId
            async let subagentsTask = try? store.fetchSessionSubagents(sessionId: sessionId)
            if shouldFetchTemplates {
                _ = await store.fetchPromptTemplates(botId: targetBotId)
            }
            _ = await capsTask
            _ = await queueTask
            if let res = await subagentsTask {
                guard !Task.isCancelled,
                      store.selectedSessionId == sessionId,
                      store.activeHubId == targetHubId else {
                    return
                }
                fetchedSubagentSummaries = res.subagents
                rebuildTimelineCache()
                if scrollController.isPinnedToBottom
                    && !startAtTop
                    && highlightTurnIndex == nil
                    && !isLoadingMoreHistory
                    && (!cachedTimeline.items.isEmpty || !store.priorChapters.isEmpty) {
                    scrollController.requestScrollToBottom(animated: false, expectedSessionKey: scrollContainerKey)
                }
            }
        }
        .onDisappear {
            scrollController.detach()
        }
        .onChange(of: fetchedSubagentSummaries) { _, _ in
            rebuildTimelineCache()
        }
        .onChange(of: store.activeSessionSubagentSummaries) { _, _ in
            rebuildTimelineCache()
        }
        .onChange(of: currentDockItemIds) { _, nextIds in
            if !didSeedDockItems {
                knownDockItemIds = nextIds
                didSeedDockItems = true
                return
            }
            let arrivedNew = !nextIds.subtracting(knownDockItemIds).isEmpty
            knownDockItemIds = nextIds
            if arrivedNew && !composerBridge.isFocused {
                withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                    showPlanExpanded = false
                    isActionDockExpanded = true
                }
            }
            if nextIds.isEmpty {
                isActionDockExpanded = false
            }
        }
        .sheet(item: $inspectedSubagent) { lane in
            SubagentDetailSheetView(
                store: store,
                sessionId: sessionId,
                lane: lane,
                localEvents: store.activeSessionEvents
            )
            .environment(\.nousFilePreviewContext, filePreviewContext)
        }
        .sheet(item: $inspectedToolCall) { call in
            ToolCallDetailSheet(call: call)
        }
        .sheet(isPresented: $showSessionInspector) {
            SessionInspectorSheetView(
                store: store,
                sessionId: sessionId,
                onQuoteToComposer: { quoted in
                    appendQuotedTextToComposer(quoted)
                }
            )
        }
        .sheet(isPresented: $showSideChatSheet, onDismiss: {
            pendingInitialSidechatId = nil
        }) {
            SideChatSheetView(
                store: store,
                parentSessionId: sessionId,
                initialSidechatId: pendingInitialSidechatId,
                onInsertIntoMainComposer: { quoted in
                    appendQuotedTextToComposer(quoted)
                }
            )
        }
        .sheet(isPresented: $showPromoteToRoomSheet) {
            CreateCollabRoomSheetView(
                store: store,
                sourceSession: session,
                onCreated: { roomId in
                    store.openCollabRoom(roomId)
                }
            )
        }
        .onAppear {
            consumePendingSidechatRouteIfMatching()
        }
        .onChange(of: store.pendingSidechatRoute) { _, _ in
            consumePendingSidechatRouteIfMatching()
        }
        .sheet(isPresented: Binding(
            get: { diffSheetSessionId != nil },
            set: { if !$0 { diffSheetSessionId = nil } }
        )) {
            if let targetSid = diffSheetSessionId {
                SessionDiffSheetView(
                    store: store,
                    sessionId: targetSid,
                    worktreePath: session?.worktreePath,
                    onQuoteToComposer: { quoted in
                        appendQuotedTextToComposer(quoted)
                    }
                )
            }
        }
        .sheet(item: $selectableTextPayload) { payload in
            SelectableTextSheetView(
                payload: payload,
                onQuoteToComposer: { quoted in
                    appendQuotedTextToComposer(quoted)
                }
            )
        }
        .sheet(isPresented: $showModelSwitcher) {
            if let s = session {
                ModelSwitcherSheet(store: store, session: s)
            }
        }
        .sheet(isPresented: $showNewSessionSheet) {
            NewSessionSheetView(
                store: store,
                initialBotId: session?.botId,
                initialProjectId: session?.projectId,
                initialWorkstreamId: session?.workstreamId
            )
        }
        .alert(L10n.t("Rename Session", "重命名会话"), isPresented: $showRenameSessionAlert) {
            TextField(L10n.t("Session title", "会话标题"), text: $renameSessionDraft)
            Button(L10n.t("Cancel", "取消"), role: .cancel) {}
            Button(L10n.t("Save", "保存")) {
                let clean = renameSessionDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !clean.isEmpty else { return }
                Task { await store.updateSession(sessionId: sessionId, title: clean) }
            }
        }
        .sheet(item: $lightboxArtifact) { artifact in
            if artifact.isVideo {
                VideoLightboxSheet(artifact: artifact, store: store)
            } else {
                ImageLightboxSheet(artifact: artifact, store: store)
            }
        }
        .sheet(item: $pendingSharePayload) { payload in
            ActivityShareSheet(payload: payload)
        }
        .alert(
            L10n.t("Rollback & Edit Turn?", "回滚并重新编辑？"),
            isPresented: Binding(
                get: { pendingRollbackTarget != nil },
                set: { if !$0 { pendingRollbackTarget = nil } }
            )
        ) {
            Button(L10n.t("Cancel", "取消"), role: .cancel) {
                pendingRollbackTarget = nil
            }
            Button(L10n.t("Rollback & Edit", "确认回滚"), role: .destructive) {
                if let target = pendingRollbackTarget {
                    Haptics.warning()
                    Task {
                        await store.rollbackAndEdit(sessionId: sessionId, targetTurnIndex: target.turnIndex)
                        composerBridge.replaceDraft(target.originalText)
                    }
                }
                pendingRollbackTarget = nil
            }
        } message: {
            Text(L10n.t(
                "Messages after this turn will be rolled back in chat history so you can resend an edited prompt.",
                "该轮之后的对话记录将被回滚清除，以便你修改并重新发送指令。"
            ))
        }
    }

    // MARK: - Timeline Memoization & Find Cache

    private func consumePendingSidechatRouteIfMatching() {
        guard let route = store.pendingSidechatRoute, route.parentSessionId == sessionId else {
            return
        }
        pendingInitialSidechatId = route.sidechatId
        store.pendingSidechatRoute = nil
        showSideChatSheet = true
    }

    private func appendQuotedTextToComposer(_ quoted: String) {
        composerBridge.appendQuotedText(quoted)
    }

    private func dismissConversationKeyboard() {
        if isFindFieldFocused {
            isFindFieldFocused = false
        }
        if composerBridge.isFocused {
            composerBridge.dismissFocus()
        }
    }

    private func presentSlashAction(_ action: ConversationSlashSheetRequest) {
        switch action {
        case .modelSwitcher:
            showModelSwitcher = true
        case .newSession:
            if let target = SmartNewSessionPlanner.resolveInConversationNewSession(
                session: session,
                bots: store.snapshot.bots
            ) {
                guard !isCreatingQuickSession else { return }
                Haptics.medium()
                isCreatingQuickSession = true
                Task {
                    let ok = await store.startNewSession(
                        botId: target.botId,
                        projectId: target.projectId,
                        workstreamId: target.workstreamId
                    )
                    isCreatingQuickSession = false
                    if !ok {
                        Haptics.error()
                    }
                }
            } else {
                showNewSessionSheet = true
            }
        case .renameSession:
            renameSessionDraft = session?.title ?? ""
            showRenameSessionAlert = true
        case .sessionDiff:
            diffSheetSessionId = sessionId
        }
    }

    private func rebuildTimelineCache() {
        let events = store.activeSessionEvents
        let chapters = store.priorChapters

        var turnsWithThinking = Set<Int>()
        var approvalResById: [String: SessionEvent] = [:]
        var decisionResById: [String: SessionEvent] = [:]
        var subagentMap: [String: (role: String, status: String)] = [:]
        var subagentOrder: [String] = []
        var latestErrId: String? = nil

        let allEvents = chapters.flatMap(\.events) + events
        let turnsWithErroredTools = TurnEmptyDiagnostics.turnsWithErroredTools(in: allEvents)
        for ev in allEvents where ev.payload["superseded"]?.boolValue != true {
            if ev.kind == "thinking" || ev.kind == "reasoning",
               let txt = ev.textContent?.trimmingCharacters(in: .whitespacesAndNewlines),
               !txt.isEmpty {
                turnsWithThinking.insert(ev.turnIndex)
            } else if ev.kind == "approval_res",
                      let apprId = ev.payload["approvalId"]?.stringValue ?? ev.payload["id"]?.stringValue,
                      !apprId.isEmpty {
                approvalResById[apprId] = ev
            } else if (ev.kind == "decision_answered" || ev.kind == "decision_dismissed"),
                      let decId = ev.payload["decisionId"]?.stringValue ?? ev.payload["id"]?.stringValue,
                      !decId.isEmpty {
                decisionResById[decId] = ev
            }
        }

        for ev in events where ev.payload["superseded"]?.boolValue != true {
            if ev.kind == "error" || ev.isInterruptedUnknownJobState {
                latestErrId = ev.id
            } else if ev.kind == "subagent_spawn", let sid = ev.payload["subagentId"]?.stringValue {
                if subagentMap[sid] == nil { subagentOrder.append(sid) }
                subagentMap[sid] = (ev.payload["role"]?.stringValue ?? "Subagent", "running")
            } else if ev.kind == "subagent_done", let sid = ev.payload["subagentId"]?.stringValue {
                let prevRole = subagentMap[sid]?.role ?? ev.payload["role"]?.stringValue ?? "Subagent"
                if subagentMap[sid] == nil { subagentOrder.append(sid) }
                subagentMap[sid] = (prevRole, ev.payload["status"]?.stringValue ?? "completed")
            }
        }

        var mergedSummaryById: [String: SubagentSummaryRecord] = [:]
        for item in store.activeSessionSubagentSummaries {
            mergedSummaryById[item.subagentId] = item
        }
        for item in fetchedSubagentSummaries {
            mergedSummaryById[item.subagentId] = item
        }
        let combinedSubagentSummaries = mergedSummaryById.values.sorted { lhs, rhs in
            if lhs.turnIndex != rhs.turnIndex { return lhs.turnIndex < rhs.turnIndex }
            if lhs.startedAt != rhs.startedAt { return lhs.startedAt < rhs.startedAt }
            return lhs.subagentId < rhs.subagentId
        }

        let mainItems = ConversationTimelineBuilder.buildItems(
            from: events,
            summaries: combinedSubagentSummaries,
            idPrefix: "",
            approvalResolutions: approvalResById,
            decisionResolutions: decisionResById
        )

        var chapterItemsMap: [String: [ConversationTimelineItem]] = [:]
        for ch in chapters {
            chapterItemsMap[ch.id] = ConversationTimelineBuilder.buildItems(
                from: ch.events,
                summaries: [],
                idPrefix: "ch-\(ch.id)-",
                approvalResolutions: approvalResById,
                decisionResolutions: decisionResById
            )
        }

        let subagentRows = subagentOrder.compactMap { sid -> SubagentRowItem? in
            guard let item = subagentMap[sid] else { return nil }
            return SubagentRowItem(id: sid, role: item.role, status: item.status)
        }

        // Precompute assistant directives & user/system envelopes ONCE per event outside View.body
        let prevAssistantCache = cachedTimeline.assistantDataByEventId
        let prevUserCache = cachedTimeline.userDataByEventId
        var assistantCache: [String: PrecomputedAssistantRowData] = [:]
        var userCache: [String: PrecomputedUserRowData] = [:]
        let sessionEdgeKind = session?.edgeKind
        let isDelegationSession = (session?.parentSessionId != nil || sessionEdgeKind == "delegation")

        for ev in allEvents where ev.payload["superseded"]?.boolValue != true {
            if ev.kind == "assistant_final" {
                let rawText = ev.textContent ?? ""
                let embeddedThinking = ev.payload["thinkingText"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
                let showEmbeddedThinking = (embeddedThinking?.isEmpty == false) && !turnsWithThinking.contains(ev.turnIndex)
                let policyRejections = ev.payload["policyRejections"]?.arrayValue ?? []
                let hasErroredTools = turnsWithErroredTools.contains(ev.turnIndex)
                let stopReason = TurnEmptyDiagnostics.extractStopReason(from: ev)

                if let existing = prevAssistantCache[ev.id],
                   existing.rawText == rawText,
                   existing.embeddedThinking == embeddedThinking,
                   existing.showEmbeddedThinking == showEmbeddedThinking,
                   existing.policyRejections == policyRejections,
                   existing.hasErroredTools == hasErroredTools,
                   existing.stopReason == stopReason {
                    assistantCache[ev.id] = existing
                } else {
                    // Single pass: extract quick replies while keeping <!-- OUTBOUND_DRAFT --> blocks for MarkdownContentView
                    let extracted = AssistantDirectiveParser.extractQuickReplyOptions(rawText)
                    assistantCache[ev.id] = PrecomputedAssistantRowData(
                        rawText: rawText,
                        displayMarkdown: extracted.cleanedMarkdown,
                        quickReplyOptions: extracted.options,
                        embeddedThinking: embeddedThinking,
                        showEmbeddedThinking: showEmbeddedThinking,
                        policyRejections: policyRejections,
                        hasErroredTools: hasErroredTools,
                        stopReason: stopReason
                    )
                }
            } else if ev.kind == "user_msg" || ev.kind == "user_steer" {
                let rawText = ev.textContent ?? ""
                let partitioned = ev.artifacts.partitioned()
                if let existing = prevUserCache[ev.id],
                   existing.rawText == rawText,
                   existing.imageArtifacts == partitioned.images,
                   existing.videoArtifacts == partitioned.videos,
                   existing.fileArtifacts == partitioned.files {
                    userCache[ev.id] = existing
                } else {
                    userCache[ev.id] = PrecomputedUserRowData.build(
                        for: ev,
                        sessionSource: nil,
                        isDelegationSession: isDelegationSession
                    )
                }
            }
        }

        var rowIds = Set<String>()
        rowIds.reserveCapacity(mainItems.count + chapters.count * 8)
        for item in mainItems {
            rowIds.insert(item.id)
        }
        for ch in chapters {
            rowIds.insert("chapter-header-\(ch.id)")
            for item in chapterItemsMap[ch.id] ?? [] {
                switch item {
                case .event:
                    rowIds.insert("ch-\(ch.id)-\(item.id)")
                case .toolGroup, .subagentOverview:
                    rowIds.insert(item.id)
                }
            }
        }

        cachedTimeline = MemoizedTimelineData(
            items: mainItems,
            priorChapterItems: chapterItemsMap,
            rowIds: rowIds,
            turnsWithDedicatedThinking: turnsWithThinking,
            turnsWithErroredTools: turnsWithErroredTools,
            approvalResolutionsById: approvalResById,
            decisionResolutionsById: decisionResById,
            subagents: subagentRows,
            latestErrorEventId: latestErrId,
            assistantDataByEventId: assistantCache,
            userDataByEventId: userCache
        )
    }

    private func rebuildFindMatchCache() {
        guard isFindBarPresented else {
            if !cachedFindMatchIds.isEmpty {
                cachedFindMatchIds = []
                cachedFindMatchIndexById = [:]
            }
            return
        }
        let ids = ConversationSearchMatcher.matchingEventIds(query: findQuery, in: store.activeSessionEvents)
        cachedFindMatchIds = ids
        var map: [String: Int] = [:]
        map.reserveCapacity(ids.count)
        for (idx, id) in ids.enumerated() {
            map[id] = idx
        }
        cachedFindMatchIndexById = map
    }

    private func seedDockStateIfNeeded() {
        guard !didSeedDockItems else { return }
        knownDockItemIds = currentDockItemIds
        didSeedDockItems = true
    }

    // MARK: - Scroll Container, Initial Positioning, Highlight Jump & Infinite History Pagination

    private var initialScrollAnchor: UnitPoint {
        (startAtTop || highlightTurnIndex != nil) ? .top : .bottom
    }

    @ViewBuilder
    private func conversationScrollContainer(proxy: ScrollViewProxy) -> some View {
        ConversationListScrollContainer(
            sessionId: scrollContainerKey,
            initialAnchor: initialScrollAnchor,
            proxy: proxy,
            bottomAnchorId: "conversation-bottom-anchor",
            scrollController: scrollController,
            canLoadMore: canLoadMoreHistory,
            isLoadingMore: isLoadingMoreHistory,
            topContentMargin: 7,
            bottomContentMargin: 25,
            accessibilityId: "conversation-scroll-view",
            onBackgroundTapDismiss: {
                dismissConversationKeyboard()
            },
            onTriggerLoadMore: {
                triggerLoadEarlierHistory(proxy: proxy, isManualTap: false)
            }
        ) {
            conversationTimelineContent(proxy: proxy)
        }
        // Keep loading & empty states outside the `List` structural hierarchy so hydrating or
        // collapsing events never swaps mutually-exclusive `if/else` branches around `conversation-bottom-anchor`.
        .overlay {
            if isInitialLoadingState {
                initialConversationLoadingView
            } else if cachedTimeline.items.isEmpty && store.priorChapters.isEmpty && session?.isActiveTurn != true {
                emptyConversationView
            }
        }
    }

    @ViewBuilder
    private func conversationTimelineContent(proxy: ScrollViewProxy) -> some View {
        // Top pagination status / iOS 17 sentinel / end-cap
        if canLoadMoreHistory || !cachedTimeline.items.isEmpty || !store.priorChapters.isEmpty {
            historyPaginationHeader(proxy: proxy)
                .id("conversation-history-header")
                .conversationListRow(horizontalPadding: 16, verticalPadding: 7)
        }

        // Loaded Prior Rollover Chapters — flattened directly into top-level List rows so
        // UIKit UICollectionView virtualizes every historical item individually.
        ForEach(store.priorChapters) { chapter in
            let chapterItems = cachedTimeline.priorChapterItems[chapter.id] ?? []
            HStack(spacing: 8) {
                Rectangle().fill(NousTheme.hairline).frame(height: 1)
                Text(L10n.t(
                    "Chapter Gen \(chapter.generation.generationIndex)",
                    "第 \(chapter.generation.generationIndex) 代章节"
                ))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(NousTheme.inkTertiary)
                .fixedSize()
                Rectangle().fill(NousTheme.hairline).frame(height: 1)
            }
            .id("chapter-header-\(chapter.id)")
            .conversationListRow(horizontalPadding: 16, verticalPadding: 7)

            ForEach(chapterItems) { item in
                switch item {
                case .event(let ev):
                    eventRow(ev)
                        .id("ch-\(chapter.id)-\(item.id)")
                        .conversationListRow(horizontalPadding: 16, verticalPadding: 7)
                case .toolGroup(_, let calls):
                    ToolGroupRowView(calls: calls, initiallyExpanded: false) { tapped in
                        Haptics.light()
                        inspectedToolCall = tapped
                    }
                    .equatable()
                    .id(item.id)
                    .conversationListRow(horizontalPadding: 16, verticalPadding: 7)
                case .subagentOverview(_, let lanes):
                    SubagentOverviewCardView(lanes: lanes) { tapped in
                        Haptics.light()
                        inspectedSubagent = tapped
                    }
                    .id(item.id)
                    .conversationListRow(horizontalPadding: 16, verticalPadding: 7)
                }
            }
        }

        ForEach(cachedTimeline.items) { item in
            switch item {
            case .event(let ev):
                eventRow(ev)
                    .id(item.id)
                    .conversationListRow(horizontalPadding: 16, verticalPadding: 7)
            case .toolGroup(_, let calls):
                ToolGroupRowView(calls: calls, initiallyExpanded: startAtTop) { tapped in
                    Haptics.light()
                    inspectedToolCall = tapped
                }
                .equatable()
                .id(item.id)
                .conversationListRow(horizontalPadding: 16, verticalPadding: 7)
            case .subagentOverview(_, let lanes):
                SubagentOverviewCardView(lanes: lanes) { tapped in
                    Haptics.light()
                    inspectedSubagent = tapped
                }
                .id(item.id)
                .conversationListRow(horizontalPadding: 16, verticalPadding: 7)
            }
        }

        // Dedicated child view isolates 20Hz streaming updates from historical rows & parent @State
        StreamingTailView(
            liveStream: store.liveStream,
            store: store,
            scrollController: scrollController,
            botName: bot?.name ?? "Nous",
            botSeed: bot?.slug ?? session?.botId ?? "nous",
            modelLabel: session.map { shortModelLabel($0.model) }
        )
        .id("conversation-streaming-tail")
        .conversationListRow(horizontalPadding: 16, verticalPadding: 0)

        // Optimistic Offline Queued Mutation Bubbles (with clock icon, Cancel & 1-tap Retry)
        ForEach(sessionPendingOfflineMutations) { queued in
            offlinePendingMutationBubble(queued)
                .id("offline-queued-\(queued.id.uuidString)")
                .conversationListRow(horizontalPadding: 16, verticalPadding: 7)
        }

        // Concrete trailing bottom anchor row on ALL iOS versions for deterministic scrollTo(.bottom)
        Color.clear
            .frame(height: 1)
            .id("conversation-bottom-anchor")
            .modifier(LegacyBottomPinFallbackModifier(scrollController: scrollController))
            .conversationListRow(horizontalPadding: 0, verticalPadding: 0)
    }

    private func settleInitialScrollAfterHydration(proxy: ScrollViewProxy) {
        scrollController.initialSettleTask?.cancel()
        scrollController.initialSettleTask = nil

        let targetSessionId = sessionId
        let targetHubId = store.activeHubId
        let targetKey = scrollContainerKey
        guard store.selectedSessionId == targetSessionId,
              store.loadedSessionId == targetSessionId else {
            return
        }

        if highlightTurnIndex != nil {
            tryScrollToHighlightTurnIfNeeded(proxy: proxy)
            if !didScrollToHighlightTurn {
                scrollController.initialSettleTask = Task { @MainActor in
                    await Task.yield()
                    guard !Task.isCancelled,
                          sessionId == targetSessionId,
                          store.selectedSessionId == targetSessionId,
                          store.activeHubId == targetHubId else { return }
                    scrollController.hasSettledInitialScroll = true
                }
            }
            return
        }
        if startAtTop {
            scrollController.initialSettleTask = Task { @MainActor in
                await Task.yield()
                try? await Task.sleep(for: .milliseconds(80))
                guard !Task.isCancelled,
                      sessionId == targetSessionId,
                      store.selectedSessionId == targetSessionId,
                      store.activeHubId == targetHubId else { return }
                scrollController.hasSettledInitialScroll = true
            }
            return
        }

        if !cachedTimeline.items.isEmpty || !store.priorChapters.isEmpty {
            scrollController.requestScrollToBottom(animated: false, expectedSessionKey: targetKey)
        }
        scrollController.initialSettleTask = Task { @MainActor in
            await Task.yield()
            try? await Task.sleep(for: .milliseconds(60))
            guard !Task.isCancelled,
                  sessionId == targetSessionId,
                  store.selectedSessionId == targetSessionId,
                  store.activeHubId == targetHubId else { return }
            if scrollController.isPinnedToBottom && (!cachedTimeline.items.isEmpty || !store.priorChapters.isEmpty) {
                scrollController.requestScrollToBottom(animated: false, expectedSessionKey: targetKey)
            }
            try? await Task.sleep(for: .milliseconds(80))
            guard !Task.isCancelled,
                  sessionId == targetSessionId,
                  store.selectedSessionId == targetSessionId,
                  store.activeHubId == targetHubId else { return }
            scrollController.hasSettledInitialScroll = true
        }
    }

    private func tryScrollToHighlightTurnIfNeeded(proxy: ScrollViewProxy) {
        guard let targetTurn = highlightTurnIndex,
              !didScrollToHighlightTurn,
              store.selectedSessionId == sessionId,
              store.loadedSessionId == sessionId else { return }
        // Prefer matching assistant_final or user_msg on the target turn
        let matchingEvents = store.activeSessionEvents.filter {
            $0.turnIndex == targetTurn && $0.isConversationalVisible && $0.payload["superseded"]?.boolValue != true
        }
        guard let targetEvent = matchingEvents.first(where: { $0.kind == "user_msg" || $0.kind == "assistant_final" })
            ?? matchingEvents.first else {
            return
        }
        let targetRowId = "ev-\(targetEvent.id)"
        guard timelineContainsRowId(targetRowId) else { return }

        didScrollToHighlightTurn = true
        highlightedEventId = targetEvent.id

        let targetSessionId = sessionId
        let targetHubId = store.activeHubId
        let targetKey = scrollContainerKey
        let generation = scrollController.currentGeneration
        scrollController.highlightScrollTask?.cancel()
        scrollController.highlightScrollTask = Task { @MainActor in
            await Task.yield()
            try? await Task.sleep(nanoseconds: 120_000_000)
            guard !Task.isCancelled,
                  store.selectedSessionId == targetSessionId,
                  store.activeHubId == targetHubId,
                  scrollController.dispatchGuard.canExecuteInGeneration(generation, expectedSessionKey: targetKey),
                  timelineContainsRowId(targetRowId) else {
                return
            }
            withAnimation(.easeInOut(duration: 0.24)) {
                proxy.scrollTo(targetRowId, anchor: .center)
            }
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled,
                  store.selectedSessionId == targetSessionId,
                  store.activeHubId == targetHubId else {
                return
            }
            scrollController.hasSettledInitialScroll = true
            try? await Task.sleep(nanoseconds: 2_200_000_000)
            guard !Task.isCancelled else { return }
            if highlightedEventId == targetEvent.id {
                withAnimation(.easeOut(duration: 0.3)) {
                    highlightedEventId = nil
                }
            }
        }
    }

    private func triggerLoadEarlierHistory(proxy: ScrollViewProxy, isManualTap: Bool) {
        guard canLoadMoreHistory,
              !isLoadingMoreHistory,
              store.selectedSessionId == sessionId else { return }
        if isManualTap { Haptics.light() }

        let targetSessionId = sessionId
        let targetHubId = store.activeHubId
        let targetKey = scrollContainerKey
        let generation = scrollController.currentGeneration

        let anchorId: String? = {
            if let firstChapter = store.priorChapters.first {
                if let firstItem = cachedTimeline.priorChapterItems[firstChapter.id]?.first {
                    return firstItem.id.hasPrefix("ch-") ? firstItem.id : "ch-\(firstChapter.id)-\(firstItem.id)"
                }
                return "chapter-header-\(firstChapter.id)"
            }
            return cachedTimeline.items.first?.id
        }()
        let beforeEventCount = store.activeSessionEvents.count
        let beforeEarliestSeq = store.earliestLoadedSeq
        let beforeChapterCount = store.priorChapters.count
        let beforeChapterEventCount = store.priorChapters.reduce(0) { $0 + $1.events.count }
        let token = scrollController.beginPrependCapture(anchorId: anchorId)

        Task { @MainActor in
            if let chapter = earliestChapterWithMore {
                await store.loadEarlierChapterEvents(chapterSessionId: chapter.id)
            } else if store.hasMoreSessionEvents {
                await store.loadEarlierSessionEvents(sessionId: targetSessionId)
            } else if store.nextPreviousChapterGeneration != nil {
                await store.loadPreviousRolloverChapter(for: targetSessionId)
            }

            guard store.selectedSessionId == targetSessionId,
                  store.activeHubId == targetHubId,
                  scrollController.prependToken == token else { return }

            let didAddOlderItems =
                store.activeSessionEvents.count > beforeEventCount
                || (beforeEarliestSeq != nil && store.earliestLoadedSeq != nil && store.earliestLoadedSeq! < beforeEarliestSeq!)
                || store.priorChapters.count > beforeChapterCount
                || store.priorChapters.reduce(0) { $0 + $1.events.count } > beforeChapterEventCount

            if didAddOlderItems {
                var insertTxn = Transaction()
                insertTxn.disablesAnimations = true
                withTransaction(insertTxn) {
                    rebuildTimelineCache()
                    rebuildFindMatchCache()
                }

                let canRestoreNearTop =
                    scrollController.currentOffsetY < 320
                    && !scrollController.isUserScrollingDown
                    && (!scrollController.isPinnedToBottom || isManualTap)

                if canRestoreNearTop {
                    if let anchorId {
                        // Deterministic top-level List row anchor restore with animations disabled
                        // so UICollectionView jumps cleanly to the previous top item with zero flicker.
                        await Task.yield()
                        guard scrollController.prependToken == token,
                              store.selectedSessionId == targetSessionId,
                              store.activeHubId == targetHubId,
                              scrollController.dispatchGuard.canExecuteInGeneration(generation, expectedSessionKey: targetKey),
                              timelineContainsRowId(anchorId),
                              scrollController.currentOffsetY < 320,
                              !scrollController.isUserScrollingDown,
                              (!scrollController.isPinnedToBottom || isManualTap) else {
                            scrollController.cancelPrependRestore()
                            return
                        }
                        scrollController.cancelPrependRestore()
                        scrollController.lastTriggerAt = Date()
                        var txn = Transaction()
                        txn.disablesAnimations = true
                        withTransaction(txn) {
                            proxy.scrollTo(anchorId, anchor: .top)
                        }
                        // Brief non-animated settle pass if UICollectionView self-sizing drifted near top
                        scrollController.prependSettleTask?.cancel()
                        scrollController.prependSettleTask = Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(45))
                            guard !Task.isCancelled,
                                  sessionId == targetSessionId,
                                  store.selectedSessionId == targetSessionId,
                                  store.activeHubId == targetHubId,
                                  scrollController.dispatchGuard.canExecuteInGeneration(generation, expectedSessionKey: targetKey),
                                  timelineContainsRowId(anchorId),
                                  !scrollController.isUserScrolling,
                                  !scrollController.isPinnedToBottom,
                                  scrollController.currentOffsetY < 160 else { return }
                            var settleTxn = Transaction()
                            settleTxn.disablesAnimations = true
                            withTransaction(settleTxn) {
                                proxy.scrollTo(anchorId, anchor: .top)
                            }
                        }
                    } else if scrollController.heightBeforePrepend != nil {
                        scrollController.prependReadyForRestore = true
                        scrollController.pendingPrependAnchorId = nil
                    } else {
                        scrollController.cancelPrependRestore()
                    }
                } else {
                    scrollController.cancelPrependRestore()
                }
            } else {
                scrollController.cancelPrependRestore()
            }
        }
    }

    @ViewBuilder
    private func historyPaginationHeader(proxy: ScrollViewProxy) -> some View {
        if canLoadMoreHistory {
            VStack(spacing: 6) {
                // iOS 17 automatic scroll-to-top sentinel fallback
                Color.clear
                    .frame(height: 1)
                    .modifier(LegacyTopPaginationSentinelModifier(
                        scrollController: scrollController,
                        canLoadMore: canLoadMoreHistory,
                        isLoadingMore: isLoadingMoreHistory
                    ) {
                        triggerLoadEarlierHistory(proxy: proxy, isManualTap: false)
                    })

                if store.lastHistoryLoadError != nil && !isLoadingMoreHistory {
                    HStack {
                        Spacer()
                        Button {
                            triggerLoadEarlierHistory(proxy: proxy, isManualTap: true)
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption2.weight(.semibold))
                                Text(L10n.t("Load failed · Tap to retry", "加载失败 · 点击重试"))
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(NousTheme.danger)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                            .background(NousTheme.danger.opacity(0.12), in: Capsule())
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .accessibilityIdentifier("conversation-history-retry-button")
                        Spacer()
                    }
                }

                HStack {
                    Spacer()
                    if let prevGen = (earliestChapterWithMore == nil && !store.hasMoreSessionEvents)
                        ? store.nextPreviousChapterGeneration
                        : nil {
                        Button {
                            triggerLoadEarlierHistory(proxy: proxy, isManualTap: true)
                        } label: {
                            HStack(spacing: 6) {
                                if isLoadingMoreHistory {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Image(systemName: "book.pages")
                                        .font(.caption2)
                                }
                                Text(L10n.t(
                                    "Load Previous Chapter (Gen \(prevGen.generationIndex))",
                                    "加载上一章节 (第 \(prevGen.generationIndex) 代)"
                                ))
                                .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                            .background(NousTheme.accentSoft, in: Capsule())
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(isLoadingMoreHistory)
                        .accessibilityIdentifier("conversation-load-previous-chapter-button")
                    } else {
                        Button {
                            triggerLoadEarlierHistory(proxy: proxy, isManualTap: true)
                        } label: {
                            HStack(spacing: 6) {
                                if isLoadingMoreHistory {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Image(systemName: "clock.arrow.circlepath")
                                        .font(.caption2)
                                }
                                Text(
                                    isLoadingMoreHistory
                                        ? L10n.t("Loading earlier messages…", "正在加载更早的消息…")
                                        : L10n.t("Load Earlier Messages", "加载更早的消息")
                                )
                                .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                            .background(NousTheme.surfaceElevated, in: Capsule())
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(isLoadingMoreHistory)
                        .accessibilityIdentifier("conversation-load-earlier-button")
                    }
                    Spacer()
                }
            }
            .padding(.top, 2)
        } else if !cachedTimeline.items.isEmpty || !store.priorChapters.isEmpty {
            HStack(spacing: 8) {
                Rectangle().fill(NousTheme.hairline).frame(height: 1)
                Text(L10n.t("Beginning of conversation", "已到达会话起点"))
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkTertiary)
                    .fixedSize()
                Rectangle().fill(NousTheme.hairline).frame(height: 1)
            }
            .padding(.vertical, 4)
            .accessibilityIdentifier("conversation-beginning-cap")
        }
    }

    // MARK: - Calm Loading & Empty States

    private var initialConversationLoadingView: some View {
        VStack(spacing: 12) {
            ProgressView()
                .controlSize(.regular)
                .tint(NousTheme.accent)
            Text(L10n.t("Loading conversation…", "正在加载对话…"))
                .font(.subheadline.weight(.medium))
                .foregroundStyle(NousTheme.inkSecondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.vertical, 32)
        .contentShape(Rectangle())
        .onTapGesture {
            dismissConversationKeyboard()
        }
    }

    private var emptyConversationView: some View {
        VStack(spacing: 12) {
            BotMonogramAvatar(
                name: bot?.name ?? session?.botId ?? "Nous",
                seed: bot?.slug ?? session?.botId ?? "nous",
                size: 46
            )
            Text(bot?.name ?? L10n.t("Ready to collaborate", "已就绪"))
                .font(.headline)
                .foregroundStyle(NousTheme.inkPrimary)
            if let model = session?.model, !model.isEmpty {
                SystemCardMetaPill(text: shortModelLabel(model), isMonospaced: true)
            }
            Text(L10n.t(
                "Send a message below or hold the microphone to start working.",
                "在下方输入指令，或按住麦克风语音派单开始协作。"
            ))
            .font(.footnote)
            .foregroundStyle(NousTheme.inkSecondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: 280)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.vertical, 32)
        .contentShape(Rectangle())
        .onTapGesture {
            dismissConversationKeyboard()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-empty-state")
    }

    // MARK: - Streamlined 3-Item Sticky Compact Status Bar

    private func stickyStatusBar(_ s: SessionSummary) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Button {
                    Haptics.light()
                    showSessionInspector = true
                } label: {
                    HStack(spacing: 8) {
                        SessionStateBadge(state: s.effectiveDerivedState)
                        if let started = store.activeTurnStartedAtMs ?? s.activeTurnStartedAt, s.isActiveTurn {
                            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                                let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
                                HStack(spacing: 3) {
                                    Image(systemName: "timer")
                                        .font(.caption2)
                                    Text(ActiveTurnTimer(startedAtMs: started).formattedElapsed(nowMs: nowMs))
                                        .font(.caption2.monospacedDigit().weight(.semibold))
                                }
                                .foregroundStyle(NousTheme.accent)
                                .fixedSize(horizontal: true, vertical: false)
                            }
                        }
                        Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Button {
                    Haptics.light()
                    withAnimation(.easeInOut(duration: 0.2)) {
                        isFindBarPresented.toggle()
                    }
                    if isFindBarPresented {
                        isFindFieldFocused = true
                    } else {
                        findQuery = ""
                        activeFindIndex = 0
                        isFindFieldFocused = false
                    }
                } label: {
                    Image(systemName: "magnifyingglass")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(isFindBarPresented ? NousTheme.accent : NousTheme.inkSecondary)
                        .frame(width: 30, height: 30)
                        .background(
                            isFindBarPresented ? NousTheme.accentSoft : NousTheme.surfaceSubtle.opacity(0.85),
                            in: Circle()
                        )
                        .frame(minWidth: 36, minHeight: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(CalmPressButtonStyle())
                .accessibilityLabel(L10n.t("Find in Conversation", "搜索当前对话"))
                .accessibilityIdentifier("conversation-find-button")
                .keyboardShortcut("f", modifiers: .command)

                Button {
                    Haptics.light()
                    showModelSwitcher = true
                } label: {
                    HStack(spacing: 4) {
                        Text(shortModelLabel(s.model))
                            .font(.caption2.monospaced().weight(.medium))
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.caption2.weight(.bold))
                    }
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(NousTheme.surfaceSubtle.opacity(0.85), in: Capsule())
                    .frame(minHeight: 34)
                    .contentShape(Rectangle())
                }
                .buttonStyle(CalmPressButtonStyle())
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("conversation-model-pill")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 5)
            .background(NousTheme.canvas.opacity(0.96))
            Divider().overlay(NousTheme.hairline.opacity(0.55))
        }
    }

    // MARK: - Inline In-Conversation Find Bar

    private func inlineFindBar(proxy: ScrollViewProxy) -> some View {
        let matches = cachedFindMatchIds
        let trimmedQuery = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayIndex = matches.isEmpty ? 0 : (min(max(0, activeFindIndex), matches.count - 1) + 1)

        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                    TextField(
                        L10n.t("Find in conversation…", "搜索当前对话…"),
                        text: $findQuery
                    )
                    .font(.subheadline)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .focused($isFindFieldFocused)
                    .accessibilityIdentifier("conversation-find-input")
                    .onSubmit {
                        stepFindMatch(delta: 1, proxy: proxy)
                    }

                    if !findQuery.isEmpty {
                        Button {
                            findQuery = ""
                            activeFindIndex = 0
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Clear search", "清除搜索"))
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(NousTheme.hairline, lineWidth: 1)
                )

                if !trimmedQuery.isEmpty {
                    Text("\(displayIndex) / \(matches.count)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(matches.isEmpty ? NousTheme.inkTertiary : NousTheme.accent)
                        .fixedSize(horizontal: true, vertical: false)
                        .accessibilityIdentifier("conversation-find-count")
                }

                HStack(spacing: 0) {
                    Button {
                        stepFindMatch(delta: -1, proxy: proxy)
                    } label: {
                        Image(systemName: "chevron.up")
                            .font(.caption.weight(.bold))
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(matches.isEmpty ? NousTheme.inkTertiary : NousTheme.inkPrimary)
                    .disabled(matches.isEmpty)
                    .accessibilityLabel(L10n.t("Previous match", "上一个匹配"))
                    .accessibilityIdentifier("conversation-find-prev")

                    Button {
                        stepFindMatch(delta: 1, proxy: proxy)
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.caption.weight(.bold))
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(matches.isEmpty ? NousTheme.inkTertiary : NousTheme.inkPrimary)
                    .disabled(matches.isEmpty)
                    .accessibilityLabel(L10n.t("Next match", "下一个匹配"))
                    .accessibilityIdentifier("conversation-find-next")
                }

                Button {
                    Haptics.light()
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isFindBarPresented = false
                    }
                    findQuery = ""
                    activeFindIndex = 0
                    isFindFieldFocused = false
                } label: {
                    Text(L10n.t("Done", "完成"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 6)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("conversation-find-close")
            }
            .padding(.leading, 12)
            .padding(.trailing, 4)
            .padding(.vertical, 2)
            .background(NousTheme.surface)
            Divider().overlay(NousTheme.hairline)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-find-bar")
    }

    private func scrollToFindMatch(eventId: String, proxy: ScrollViewProxy) {
        // Defer past current SwiftUI update and verify target row exists before invoking proxy.scrollTo.
        let targetId = "ev-\(eventId)"
        let targetSessionId = sessionId
        let targetHubId = store.activeHubId
        let targetKey = scrollContainerKey
        let generation = scrollController.currentGeneration
        scrollController.findScrollTask?.cancel()
        scrollController.findScrollTask = Task { @MainActor in
            await Task.yield()
            guard !Task.isCancelled,
                  store.selectedSessionId == targetSessionId,
                  store.activeHubId == targetHubId,
                  scrollController.dispatchGuard.canExecuteInGeneration(generation, expectedSessionKey: targetKey),
                  timelineContainsRowId(targetId) else {
                return
            }
            withAnimation(.easeInOut(duration: 0.22)) {
                proxy.scrollTo(targetId, anchor: .center)
            }
        }
    }

    private func stepFindMatch(delta: Int, proxy: ScrollViewProxy) {
        let matches = cachedFindMatchIds
        guard !matches.isEmpty else { return }
        Haptics.selection()
        let nextIndex = (activeFindIndex + delta + matches.count) % matches.count
        activeFindIndex = nextIndex
        scrollToFindMatch(eventId: matches[nextIndex], proxy: proxy)
    }

    // MARK: - Unified Inset Floating Card Tray (Action Dock + Session Plan Bar)

    private func unifiedFloatingTray(maxExpandedHeight: CGFloat) -> some View {
        let hasDock = totalDockItems > 0
        let plan = activeTrayPlan
        let hasPlan = (plan != nil)

        return VStack(alignment: .leading, spacing: 0) {
            if hasDock {
                actionDockTraySection(maxExpandedHeight: maxExpandedHeight)
            }
            if hasDock && hasPlan {
                Divider().overlay(NousTheme.hairline)
            }
            if let plan, hasPlan {
                sessionPlanTraySection(plan, maxExpandedHeight: min(190, maxExpandedHeight))
            }
        }
        .calmCard(
            cornerRadius: 14,
            fill: NousTheme.surface,
            border: hasDock
                ? (!sessionApprovals.isEmpty ? NousTheme.danger.opacity(0.32) : NousTheme.accent.opacity(0.28))
                : NousTheme.hairline
        )
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(NousTheme.canvas)
    }

    private func actionDockTraySection(maxExpandedHeight: CGFloat) -> some View {
        let clampedIdx = min(max(0, actionDockIndex), max(0, totalDockItems - 1))

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Button {
                    Haptics.selection()
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                        let willExpand = !isActionDockExpanded
                        isActionDockExpanded = willExpand
                        if willExpand {
                            showPlanExpanded = false
                            composerBridge.dismissFocus()
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: !sessionApprovals.isEmpty ? "exclamationmark.shield.fill" : "list.bullet.rectangle.portrait")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(!sessionApprovals.isEmpty ? NousTheme.danger : NousTheme.accent)
                        Text(L10n.t("Needs Your Action (\(totalDockItems))", "待你处理 (\(totalDockItems))"))
                            .font(.caption.weight(.bold))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Image(systemName: isActionDockExpanded ? "chevron.down" : "chevron.up")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Spacer()

                if totalDockItems > 1 && isActionDockExpanded {
                    HStack(spacing: 0) {
                        Button {
                            Haptics.selection()
                            actionDockIndex = (clampedIdx - 1 + totalDockItems) % totalDockItems
                        } label: {
                            Image(systemName: "chevron.left")
                                .font(.caption2.weight(.bold))
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel(L10n.t("Previous action", "上一项"))
                        .accessibilityIdentifier("action-dock-prev")

                        Text("\(clampedIdx + 1)/\(totalDockItems)")
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)

                        Button {
                            Haptics.selection()
                            actionDockIndex = (clampedIdx + 1) % totalDockItems
                        } label: {
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.bold))
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel(L10n.t("Next action", "下一项"))
                        .accessibilityIdentifier("action-dock-next")
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(NousTheme.inkPrimary)
                    .padding(.vertical, -10)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)

            if isActionDockExpanded {
                Divider().overlay(NousTheme.hairline)
                ScrollView {
                    Group {
                        if clampedIdx < sessionApprovals.count {
                            let approval = sessionApprovals[clampedIdx]
                            let resolvedBot = approval.botId.flatMap { bid in
                                store.snapshot.bots.first(where: { $0.id == bid })
                            } ?? bot
                            ApprovalCardView(
                                approval: approval,
                                bot: resolvedBot,
                                requireFaceId: store.requireFaceIdForHardL2,
                                store: store,
                                onInspectDiff: {
                                    diffSheetSessionId = approval.sessionId
                                },
                                onResolve: { decision in
                                    await store.resolveApproval(approval, decision: decision)
                                }
                            )
                            .id(approval.approvalId)
                        } else {
                            let decIdx = clampedIdx - sessionApprovals.count
                            if decIdx < sessionDecisions.count {
                                let decision = sessionDecisions[decIdx]
                                let resolvedBot = store.snapshot.bots.first(where: { $0.id == decision.botId }) ?? bot
                                DecisionCardView(
                                    decision: decision,
                                    bot: resolvedBot,
                                    store: store,
                                    onSubmit: { optionIds, customText in
                                        await store.answerDecision(decision, optionIds: optionIds, customText: customText)
                                    },
                                    onDismiss: {
                                        await store.dismissDecision(decision)
                                    }
                                )
                                .id(decision.id)
                            }
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                }
                .frame(maxHeight: maxExpandedHeight)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-action-dock")
    }

    private func sessionPlanTraySection(_ plan: SessionPlanSnapshot, maxExpandedHeight: CGFloat) -> some View {
        let total = plan.entries.count
        let done = plan.entries.filter { $0.status == "completed" }.count
        let activeEntry = plan.entries.first(where: { $0.status == "in_progress" })
            ?? plan.entries.first(where: { $0.status == "pending" })
            ?? plan.entries.last
        let progress = total > 0 ? Double(done) / Double(total) : 0

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.selection()
                withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                    let willExpand = !showPlanExpanded
                    showPlanExpanded = willExpand
                    if willExpand {
                        isActionDockExpanded = false
                        composerBridge.dismissFocus()
                    }
                }
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Image(systemName: done == total ? "checkmark.circle.fill" : "list.bullet.clipboard")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(done == total ? NousTheme.ok : NousTheme.accent)
                        Text(activeEntry?.activeForm ?? activeEntry?.content ?? L10n.t("Execution Plan", "执行计划"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                        Spacer()
                        Text("\(done)/\(total)")
                            .font(.caption2.monospacedDigit().weight(.bold))
                            .foregroundStyle(done == total ? NousTheme.ok : NousTheme.accent)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background((done == total ? NousTheme.ok : NousTheme.accent).opacity(0.12), in: Capsule())
                        Image(systemName: showPlanExpanded ? "chevron.down" : "chevron.up")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkTertiary)
                    }

                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule()
                                .fill(NousTheme.hairline)
                                .frame(height: 3)
                            Capsule()
                                .fill(done == total ? NousTheme.ok : NousTheme.accent)
                                .frame(width: max(6, geo.size.width * progress), height: 3)
                        }
                    }
                    .frame(height: 3)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if showPlanExpanded {
                Divider().overlay(NousTheme.hairline)
                let planList = VStack(alignment: .leading, spacing: 7) {
                    ForEach(Array(plan.entries.enumerated()), id: \.offset) { _, entry in
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: entry.status == "completed" ? "checkmark.circle.fill" : (entry.status == "in_progress" ? "arrow.circlepath" : "circle"))
                                .font(.caption)
                                .foregroundStyle(entry.status == "completed" ? NousTheme.ok : (entry.status == "in_progress" ? NousTheme.accent : NousTheme.inkTertiary))
                                .padding(.top, 1)
                            Text(entry.content)
                                .font(.caption)
                                .foregroundStyle(entry.status == "completed" ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                                .strikethrough(entry.status == "completed")
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)

                ViewThatFits(in: .vertical) {
                    planList
                    ScrollView {
                        planList
                    }
                    .frame(maxHeight: maxExpandedHeight)
                }
                .clipped()
                .transition(.opacity)
            }
        }
        .clipped()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-plan-bar")
    }

    // MARK: - Event Row Renderer

    @ViewBuilder
    private func eventRow(_ event: SessionEvent) -> some View {
        let matchIndex = cachedFindMatchIndexById[event.id]
        let isFindMatch = matchIndex != nil
        let isActiveFindMatch = (activeFindEventId == event.id) || (highlightedEventId == event.id)

        switch event.kind {
        case "user_msg", "user_steer":
            userEventRow(
                event,
                isFindMatch: isFindMatch,
                isActiveFindMatch: isActiveFindMatch
            )

        case "thinking", "reasoning":
            if let text = event.textContent, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ThinkingDisclosureCard(text: text, isLive: false, initiallyExpanded: false)
            }

        case "assistant_final":
            assistantFinalEventRow(
                event,
                matchIndex: matchIndex,
                isFindMatch: isFindMatch,
                isActiveFindMatch: isActiveFindMatch
            )

        case "assistant_narration", "assistant_segment":
            if let text = event.textContent?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                HStack(alignment: .top, spacing: 9) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(NousTheme.accent.opacity(0.45))
                        .frame(width: 2.5)
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 5) {
                            Image(systemName: event.kind == "assistant_narration" ? "text.bubble" : "ellipsis.bubble")
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkTertiary)
                            Text(
                                event.kind == "assistant_narration"
                                    ? L10n.t("Update", "阶段进展")
                                    : L10n.t("Intermediate Output", "阶段输出")
                            )
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkTertiary)
                        }
                        MarkdownContentView(
                            text: text,
                            artifacts: event.artifacts,
                            store: store,
                            density: .compact,
                            highlightQuery: isFindBarPresented ? findQuery.trimmingCharacters(in: .whitespacesAndNewlines) : ""
                        )
                        .equatable()
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 8)
                .calmCard(cornerRadius: 11, fill: NousTheme.surface, border: NousTheme.hairline)
            }

        case "error":
            errorEventRow(event, isActiveFindMatch: isActiveFindMatch)

        case "job_state" where event.isInterruptedUnknownJobState:
            errorEventRow(event, isActiveFindMatch: isActiveFindMatch)

        case "child_report":
            childReportEventRow(event)

        case "approval_req":
            pairedApprovalEventRow(event)

        case "approval_res":
            standaloneApprovalResRow(event)

        case "decision_requested":
            pairedDecisionEventRow(event)

        case "decision_answered":
            standaloneDecisionAnsweredRow(event)

        case "decision_dismissed":
            standaloneDecisionDismissedRow(event)

        case "browser_takeover_req":
            browserTakeoverPillRow(event)

        case "provider_failover":
            providerFailoverPillRow(event)

        case "cancelled":
            cancelledPillRow(event)

        case "model_switch":
            modelSwitchPillRow(event)

        case "session_rolled_over":
            sessionRolledOverCardRow(event)

        default:
            EmptyView()
        }
    }

    // MARK: - User / System Envelope / Channel Message Rendering (Precomputed + Equatable)

    @ViewBuilder
    private func userEventRow(
        _ event: SessionEvent,
        isFindMatch: Bool,
        isActiveFindMatch: Bool
    ) -> some View {
        let precomputed = cachedTimeline.userDataByEventId[event.id] ?? PrecomputedUserRowData.build(
            for: event,
            sessionSource: nil,
            isDelegationSession: (session?.parentSessionId != nil || session?.edgeKind == "delegation")
        )

        UserMessageRowView(
            event: event,
            precomputed: precomputed,
            store: store,
            isFindMatch: isFindMatch,
            isActiveFindMatch: isActiveFindMatch,
            activeFindQuery: isFindBarPresented ? findQuery.trimmingCharacters(in: .whitespacesAndNewlines) : "",
            onTapArtifact: { tapped in lightboxArtifact = tapped },
            onSelectText: { sourceText in
                selectableTextPayload = SelectableTextPayload(
                    title: L10n.t("Select Text", "选择文字"),
                    rawMarkdown: sourceText,
                    allowQuote: !isSessionReadOnly
                )
            },
            onRollback: event.turnIndex > 0 ? { turnIndex, rawText in
                pendingRollbackTarget = (turnIndex, rawText)
            } : nil
        )
        .equatable()
    }

    // MARK: - Assistant Final (Precomputed Directives + Equatable + Deferred Secret Sanitization)

    @ViewBuilder
    private func assistantFinalEventRow(
        _ event: SessionEvent,
        matchIndex: Int?,
        isFindMatch: Bool,
        isActiveFindMatch: Bool
    ) -> some View {
        let precomputed = cachedTimeline.assistantDataByEventId[event.id] ?? {
            let rawText = event.textContent ?? ""
            let extracted = AssistantDirectiveParser.extractQuickReplyOptions(rawText)
            let embeddedThinking = event.payload["thinkingText"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let showEmbeddedThinking = (embeddedThinking?.isEmpty == false)
                && !cachedTimeline.turnsWithDedicatedThinking.contains(event.turnIndex)
            return PrecomputedAssistantRowData(
                rawText: rawText,
                displayMarkdown: extracted.cleanedMarkdown,
                quickReplyOptions: extracted.options,
                embeddedThinking: embeddedThinking,
                showEmbeddedThinking: showEmbeddedThinking,
                policyRejections: event.payload["policyRejections"]?.arrayValue ?? [],
                hasErroredTools: cachedTimeline.turnsWithErroredTools.contains(event.turnIndex),
                stopReason: TurnEmptyDiagnostics.extractStopReason(from: event)
            )
        }()

        AssistantMessageRowView(
            event: event,
            precomputed: precomputed,
            store: store,
            botName: bot?.name ?? "Nous",
            botSeed: bot?.slug ?? session?.botId ?? "nous",
            modelLabel: session.map { shortModelLabel($0.model) },
            matchIndex: matchIndex,
            totalFindMatches: cachedFindMatchIds.count,
            isFindMatch: isFindMatch,
            isActiveFindMatch: isActiveFindMatch,
            activeFindQuery: isFindBarPresented ? findQuery.trimmingCharacters(in: .whitespacesAndNewlines) : "",
            isSessionReadOnly: isSessionReadOnly,
            isSessionIdle: !(session?.isActiveTurn ?? false),
            isRetryingEmptyTurn: isRetryingFailedTurn,
            onRetryEmptyTurn: {
                guard !isRetryingFailedTurn, !(session?.isActiveTurn ?? false) else { return }
                isRetryingFailedTurn = true
                Task {
                    _ = await store.retryFailedTurn(sessionId: sessionId, errorTurnIndex: event.turnIndex)
                    isRetryingFailedTurn = false
                }
            },
            onSendQuickReply: { option in
                Task {
                    _ = await store.sendTurnOrSteer(sessionId: sessionId, text: option)
                }
            },
            onSelectText: {
                selectableTextPayload = SelectableTextPayload(
                    title: bot?.name ?? L10n.t("Select Text", "选择文字"),
                    rawMarkdown: precomputed.displayMarkdown.isEmpty ? precomputed.rawText : precomputed.displayMarkdown,
                    allowQuote: !isSessionReadOnly
                )
            },
            onShareReply: {
                let sanitizedReply = TranscriptExporter.sanitizeSecrets(precomputed.rawText)
                pendingSharePayload = LazySharePayload(
                    subject: session?.displayTitle ?? "Nous",
                    text: sanitizedReply
                )
            },
            onCopyFullTranscript: {
                Task {
                    let transcript = await resolveFullTranscriptMarkdown()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = transcript
                    #endif
                }
            },
            onShareFullTranscript: {
                Task {
                    let transcript = await resolveFullTranscriptMarkdown()
                    pendingSharePayload = LazySharePayload(
                        subject: session?.displayTitle ?? "Nous",
                        text: transcript
                    )
                }
            }
        )
        .equatable()
    }

    // MARK: - Child Reports, Error, Approvals, Decisions & System Pills

    @ViewBuilder
    private func childReportEventRow(_ event: SessionEvent) -> some View {
        let batch = ChildReportParser.parse(event: event)
        if batch.batchOverride != nil || !batch.reports.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                if let overrideEnv = batch.batchOverride {
                    SystemEventCardView(
                        envelope: .batchOverride(overrideEnv),
                        turnIndex: event.turnIndex,
                        createdAtMs: event.createdAt,
                        store: store
                    )
                }
                ForEach(batch.reports) { report in
                    ChildReportCardView(
                        report: report,
                        store: store,
                        onOpenChildSession: { childId in
                            Haptics.light()
                            Task { await store.openSession(childId) }
                        }
                    )
                }
            }
        } else if let fallbackText = event.textContent?.trimmingCharacters(in: .whitespacesAndNewlines), !fallbackText.isEmpty {
            let fallbackBot = event.payload["fromBotName"]?.stringValue
                ?? event.payload["botName"]?.stringValue
                ?? L10n.t("Child Agent", "子智能体")
            ChildReportCardView(
                report: ChildReportItem(
                    id: event.id,
                    botName: fallbackBot,
                    childSessionId: event.payload["childSessionId"]?.stringValue,
                    status: event.payload["status"]?.stringValue,
                    finalBody: fallbackText,
                    createdAt: event.createdAt
                ),
                store: store,
                onOpenChildSession: { childId in
                    Haptics.light()
                    Task { await store.openSession(childId) }
                }
            )
        }
    }

    private func errorEventRow(_ event: SessionEvent, isActiveFindMatch: Bool) -> some View {
        let hasFinalForTurn = store.activeSessionEvents.contains {
            $0.turnIndex == event.turnIndex && $0.kind == "assistant_final"
        }
        let preservedPartial = hasFinalForTurn ? nil : event.partialText

        return ConversationErrorRowView(
            event: event,
            preservedPartial: preservedPartial,
            store: store,
            isActiveFindMatch: isActiveFindMatch,
            isRetrying: isRetryingFailedTurn,
            isRetryDisabled: session?.isActiveTurn ?? false,
            retryAccessibilityId: event.id == cachedTimeline.latestErrorEventId
                ? "retry-failed-turn-button"
                : "retry-failed-turn-button-\(event.seq)",
            onRetry: {
                isRetryingFailedTurn = true
                Task {
                    _ = await store.retryFailedTurn(sessionId: sessionId, errorTurnIndex: event.turnIndex)
                    isRetryingFailedTurn = false
                }
            }
        )
    }

    private func pairedApprovalEventRow(_ event: SessionEvent) -> some View {
        let apprId = event.payload["approvalId"]?.stringValue ?? event.payload["id"]?.stringValue
        let resolution = apprId.flatMap { cachedTimeline.approvalResolutionsById[$0] }
        let toolName = event.payload["toolName"]?.stringValue ?? "Tool"
        let summary = event.payload["summary"]?.stringValue ?? L10n.t("Approval requested", "请求执行审批")
        let isHard = (event.payload["riskTier"]?.stringValue == "hard_l2")
            || (event.payload["denyAllowSession"]?.boolValue == true)

        let resolvedDecision = resolution?.payload["decision"]?.stringValue
        let isRejected = resolvedDecision?.lowercased() == "reject" || resolvedDecision?.lowercased() == "rejected"
        let resolver = resolution?.payload["resolvedBy"]?.stringValue
        let accentTint: Color = {
            if resolution != nil {
                return isRejected ? NousTheme.danger : NousTheme.ok
            }
            return isHard ? NousTheme.danger : NousTheme.warn
        }()

        return HStack(alignment: .top, spacing: 8) {
            Image(
                systemName: resolution != nil
                    ? (isRejected ? "xmark.shield.fill" : "checkmark.shield.fill")
                    : (isHard ? "exclamationmark.shield.fill" : "checkmark.shield")
            )
            .font(.caption.weight(.semibold))
            .foregroundStyle(accentTint)
            .padding(.top, 1)

            VStack(alignment: .leading, spacing: 4) {
                FlowPillLayout(spacing: 6) {
                    Text(L10n.t("Approval · \(toolName)", "审批 · \(toolName)"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(accentTint)
                    if let resolvedDecision {
                        SystemCardMetaPill(
                            text: L10n.approvalDecision(resolvedDecision),
                            tint: accentTint,
                            background: accentTint.opacity(0.14)
                        )
                    } else if isHard {
                        SystemCardMetaPill(
                            text: L10n.t("Security Redline", "安全红线"),
                            tint: NousTheme.danger,
                            background: NousTheme.danger.opacity(0.14)
                        )
                    }
                    if let resolver, !resolver.isEmpty {
                        Text("· \(resolver)")
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }
                }
                Text(summary)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .calmCard(
            cornerRadius: 11,
            fill: accentTint.opacity(0.08),
            border: accentTint.opacity(0.24)
        )
    }

    private func standaloneApprovalResRow(_ event: SessionEvent) -> some View {
        let decision = event.payload["decision"]?.stringValue ?? "resolved"
        let isRejected = decision.lowercased() == "reject" || decision.lowercased() == "rejected"
        let resolver = event.payload["resolvedBy"]?.stringValue
        let tint = isRejected ? NousTheme.danger : NousTheme.ok
        return HStack(spacing: 7) {
            Image(systemName: isRejected ? "xmark.shield.fill" : "checkmark.shield.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
            Text(L10n.approvalDecision(decision))
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
            if let resolver, !resolver.isEmpty {
                Text("· \(resolver)")
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkTertiary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .calmCard(cornerRadius: 10, fill: tint.opacity(0.08), border: tint.opacity(0.22))
    }

    private func pairedDecisionEventRow(_ event: SessionEvent) -> some View {
        let decId = event.payload["decisionId"]?.stringValue ?? event.payload["id"]?.stringValue
        let resolution = decId.flatMap { cachedTimeline.decisionResolutionsById[$0] }
        let title = event.payload["title"]?.stringValue ?? L10n.t("Decision Requested", "待你决策")
        let question = event.payload["question"]?.stringValue ?? ""
        let isDismissed = resolution?.kind == "decision_dismissed"
        let tint: Color = {
            if resolution == nil { return NousTheme.accent }
            return isDismissed ? NousTheme.inkSecondary : NousTheme.ok
        }()

        let answerSummary: String? = {
            guard let res = resolution else { return nil }
            if res.kind == "decision_dismissed" {
                let reason = res.payload["reason"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
                return (reason?.isEmpty == false) ? reason : L10n.t("Dismissed", "已忽略")
            }
            let labels = res.payload["selectedLabels"]?.arrayValue?.compactMap(\.stringValue) ?? []
            let custom = res.payload["customText"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let parts = labels + ((custom?.isEmpty == false) ? [custom!] : [])
            return parts.isEmpty ? L10n.t("Answered", "已完成决策") : parts.joined(separator: ", ")
        }()

        return HStack(alignment: .top, spacing: 8) {
            Image(
                systemName: resolution == nil
                    ? "list.bullet.rectangle.portrait.fill"
                    : (isDismissed ? "minus.circle.fill" : "checkmark.circle.fill")
            )
            .font(.caption.weight(.semibold))
            .foregroundStyle(tint)
            .padding(.top, 1)

            VStack(alignment: .leading, spacing: 4) {
                FlowPillLayout(spacing: 6) {
                    Text(title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(tint)
                    if resolution != nil {
                        SystemCardMetaPill(
                            text: isDismissed ? L10n.t("Dismissed", "已忽略") : L10n.t("Answered", "已决策"),
                            tint: tint,
                            background: tint.opacity(0.14)
                        )
                    }
                }
                if !question.isEmpty {
                    Text(question)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let answerSummary, !answerSummary.isEmpty {
                    Text(answerSummary)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .calmCard(cornerRadius: 11, fill: tint.opacity(0.08), border: tint.opacity(0.24))
    }

    private func standaloneDecisionAnsweredRow(_ event: SessionEvent) -> some View {
        let labels = event.payload["selectedLabels"]?.arrayValue?.compactMap(\.stringValue) ?? []
        let custom = event.payload["customText"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        let summaryParts = labels + ((custom?.isEmpty == false) ? [custom!] : [])
        let summary = summaryParts.isEmpty ? L10n.t("Decision answered", "已完成决策") : summaryParts.joined(separator: ", ")
        return HStack(alignment: .top, spacing: 7) {
            Image(systemName: "checkmark.circle.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.ok)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 2) {
                Text(L10n.t("Decision Answered", "已回复决策"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.ok)
                Text(summary)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .calmCard(cornerRadius: 10, fill: NousTheme.ok.opacity(0.08), border: NousTheme.ok.opacity(0.22))
    }

    private func standaloneDecisionDismissedRow(_ event: SessionEvent) -> some View {
        let reason = event.payload["reason"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        return compactSystemPill(
            icon: "minus.circle",
            tint: NousTheme.inkSecondary,
            title: L10n.t("Decision Dismissed", "决策已忽略"),
            detail: reason
        )
    }

    private func browserTakeoverPillRow(_ event: SessionEvent) -> some View {
        let reason = event.payload["reason"]?.stringValue ?? L10n.t("Human browser takeover requested", "请求人工接管浏览器")
        let profile = event.payload["profileId"]?.stringValue
        let tabLabel = event.payload["tabLabel"]?.stringValue
        let subtitle = [tabLabel, profile, reason].compactMap { s -> String? in
            guard let s, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return s
        }.joined(separator: " · ")

        return compactSystemPill(
            icon: "globe.badge.chevron.backward",
            tint: NousTheme.warn,
            title: L10n.t("Browser Takeover", "浏览器接管"),
            detail: subtitle
        )
    }

    private func providerFailoverPillRow(_ event: SessionEvent) -> some View {
        ConversationProviderFailoverRowView(event: event)
    }

    private func cancelledPillRow(_ event: SessionEvent) -> some View {
        ConversationCancelledRowView(event: event)
    }

    private func modelSwitchPillRow(_ event: SessionEvent) -> some View {
        ConversationModelSwitchRowView(event: event)
    }

    private func compactSystemPill(icon: String, tint: Color, title: String, detail: String?) -> some View {
        ConversationCompactSystemPillView(icon: icon, tint: tint, title: title, detail: detail)
    }

    private func sessionRolledOverCardRow(_ event: SessionEvent) -> some View {
        let reason = event.payload["rolloverReason"]?.stringValue
            ?? event.payload["reason"]?.stringValue
            ?? L10n.t("Context rolled over to a fresh chapter", "上下文已结转至新章节")
        let nextSid = event.payload["successorSessionId"]?.stringValue
            ?? event.payload["newSessionId"]?.stringValue
            ?? event.payload["rolledOverTo"]?.stringValue
        let fromSid = event.payload["fromSessionId"]?.stringValue
        let matchedGen = fromSid.flatMap { sid in
            store.activeRolloverChain?.generations.first(where: { $0.sessionId == sid })
        }
        let brief = event.payload["continuityBrief"]?.stringValue
            ?? matchedGen?.continuityBrief
        let priorTurns = event.payload["priorTurnCount"]?.intValue
            ?? event.payload["turnCount"]?.intValue
            ?? matchedGen?.turnCount
        let priorSteps = event.payload["priorStepCount"]?.intValue
            ?? event.payload["stepCount"]?.intValue
            ?? matchedGen?.stepCount

        return SessionRolloverEventCard(
            reason: reason,
            continuityBrief: brief,
            priorTurns: priorTurns,
            priorSteps: priorSteps,
            nextSessionId: (nextSid != nil && nextSid != sessionId) ? nextSid : nil,
            store: store,
            onOpenNextChapter: { sid in
                Haptics.light()
                Task { await store.openSession(sid) }
            }
        )
    }

    private func offlinePendingMutationBubble(_ mutation: OfflineQueuedMutation) -> some View {
        let isOnline = store.connectionStatus.badge != .offline && store.connectionStatus.badge != .connecting
        let labelText: String = {
            switch mutation.kind {
            case .sendTurn(_, let text):
                return text
            case .answerDecision(_, _, let optionIds, let customText):
                let detail = (customText?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                    ? customText!
                    : optionIds.joined(separator: ", ")
                return L10n.t("Decision reply: \(detail)", "决策回复：\(detail)")
            case .resolveSoftApproval(_, _, let decision):
                let decLabel = decision == .reject
                    ? L10n.t("Denied", "拒绝")
                    : L10n.t("Allowed Once", "单次允许")
                return L10n.t("Approval action: \(decLabel)", "审批操作：\(decLabel)")
            }
        }()

        return HStack(alignment: .bottom, spacing: 8) {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 6) {
                Text(labelText)
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.inkPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 9)
                    .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(NousTheme.warn.opacity(0.45), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                    )

                HStack(spacing: 8) {
                    Label {
                        Text(
                            mutation.lastError != nil
                                ? L10n.t("Retry queued", "待重试")
                                : L10n.t("Queued offline", "离线待发")
                        )
                    } icon: {
                        Image(systemName: "clock")
                    }
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(NousTheme.inkSecondary)

                    if isOnline && !store.isFlushingOfflineOutbox {
                        Button {
                            Haptics.light()
                            Task { await store.retryOfflineOutboxNow() }
                        } label: {
                            Text(L10n.t("Retry Now", "立即重试"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("offline-pending-retry-\(mutation.id.uuidString)")
                    }

                    Button(role: .destructive) {
                        Haptics.light()
                        Task { await store.cancelOfflineMutation(id: mutation.id) }
                    } label: {
                        Text(L10n.t("Cancel", "取消"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.danger)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("offline-pending-cancel-\(mutation.id.uuidString)")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("offline-pending-bubble-\(mutation.id.uuidString)")
    }

    // MARK: - Transcript Export (Hub API Primary + Offline Local Fallback)

    private func buildLocalTranscriptMarkdown() -> String {
        guard let s = session else { return "" }
        return TranscriptExporter.renderMarkdown(
            session: s,
            botName: bot?.name,
            events: store.activeSessionEvents,
            nodeName: node?.name,
            catalogContextWindowTokens: catalogContextWindow
        )
    }

    private func resolveFullTranscriptMarkdown() async -> String {
        if let remote = try? await store.exportSessionMarkdown(sessionId: sessionId, includeRolloverChain: true),
           !remote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return TranscriptExporter.sanitizeSecrets(remote)
        }
        return buildLocalTranscriptMarkdown()
    }

    /// Caps model label cleanly to 14 characters for the streamlined sticky status bar.
    private func shortModelLabel(_ model: String) -> String {
        if model.count <= 14 { return model }
        return String(model.prefix(13)) + "…"
    }
}

// MARK: - Channel & Delegation Message Card (Collapsible Quotes, Bridge Notes & >8-Line Collapse)

struct ChannelOrDelegationMessageCard: View {
    let eventId: String
    let parsed: ParsedUserMessage
    let isSteer: Bool
    let imageArtifacts: [ArtifactRef]
    var videoArtifacts: [ArtifactRef] = []
    var fileArtifacts: [ArtifactRef] = []
    let store: MultiHubStore
    let isFindMatch: Bool
    let isActiveFindMatch: Bool
    let findQuery: String
    let onTapArtifact: (ArtifactRef) -> Void
    let onSelectText: () -> Void
    let onRollback: (() -> Void)?

    @State private var isBodyExpanded = false
    @State private var isBridgeNotesOpen = false
    @State private var didCopy = false

    private var estimatedVisualLines: Int {
        parsed.body.components(separatedBy: "\n").reduce(0) { acc, line in
            acc + max(1, Int(ceil(Double(max(1, line.count)) / 38.0)))
        }
    }

    private var shouldCollapseBody: Bool {
        estimatedVisualLines > 8
    }

    private var collapsedPreviewBody: String {
        let lines = parsed.body.components(separatedBy: "\n")
        if lines.count > 8 {
            return lines.prefix(8).joined(separator: "\n")
        }
        return String(parsed.body.prefix(320)) + "…"
    }

    private var sourceMeta: (label: String, subtitle: String?, icon: String, tint: Color) {
        switch parsed.source {
        case .channel(let label, let sender, _):
            let cleanSender = (sender != nil && sender != label) ? sender : nil
            return (label, cleanSender, "bubble.left.and.text.bubble.right.fill", NousTheme.accent)
        case .delegation(let fromBot):
            return (
                L10n.t("Delegated · \(fromBot)", "委派 · \(fromBot)"),
                nil,
                "arrow.triangle.branch",
                NousTheme.delegation
            )
        case .human:
            return (L10n.t("Message", "消息"), nil, "person.fill", NousTheme.accent)
        }
    }

    var body: some View {
        let meta = sourceMeta
        let trimmedQuery = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)

        VStack(alignment: .leading, spacing: 8) {
            FlowPillLayout(spacing: 6) {
                SystemCardMetaPill(
                    text: meta.label,
                    icon: meta.icon,
                    tint: meta.tint,
                    background: meta.tint.opacity(0.14)
                )
                if let sub = meta.subtitle, !sub.isEmpty {
                    Text(sub)
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                        .lineLimit(1)
                }
                if isSteer {
                    SystemCardMetaPill(
                        text: L10n.t("Mid-Turn Steer", "运行中插话"),
                        icon: "arrow.triangle.turn.up.right.diamond",
                        tint: NousTheme.warn,
                        background: NousTheme.warn.opacity(0.14)
                    )
                }
            }

            if !imageArtifacts.isEmpty {
                ArtifactThumbnailStrip(artifacts: imageArtifacts, store: store) { tapped in
                    onTapArtifact(tapped)
                }
            }

            if !videoArtifacts.isEmpty {
                VideoAttachmentStrip(artifacts: videoArtifacts, store: store) { tapped in
                    onTapArtifact(tapped)
                }
            }

            if !fileArtifacts.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(fileArtifacts) { fileRef in
                        HStack(spacing: 6) {
                            Image(systemName: "doc.fill")
                                .font(.caption)
                                .foregroundStyle(NousTheme.accent)
                            Text(fileRef.filename ?? fileRef.artifactId)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(NousTheme.inkPrimary)
                                .lineLimit(1)
                            if fileRef.byteSize > 0 {
                                Text(ByteCountFormatter.string(fromByteCount: Int64(fileRef.byteSize), countStyle: .file))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(NousTheme.inkTertiary)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(NousTheme.hairline, lineWidth: 1)
                        )
                    }
                }
            }

            ForEach(parsed.quotedBlocks) { block in
                QuotedChannelBlockDisclosure(block: block, store: store)
            }

            if !parsed.body.isEmpty {
                if isFindMatch && !trimmedQuery.isEmpty {
                    highlightedQueryText(parsed.body, query: trimmedQuery)
                        .font(.subheadline)
                        .foregroundStyle(NousTheme.inkPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    let displayText = (shouldCollapseBody && !isBodyExpanded) ? collapsedPreviewBody : parsed.body
                    MarkdownContentView(text: displayText, store: store, density: .compact)
                        .equatable()

                    if shouldCollapseBody {
                        Button {
                            Haptics.selection()
                            withAnimation(.easeInOut(duration: 0.18)) {
                                isBodyExpanded.toggle()
                            }
                        } label: {
                            Label(
                                isBodyExpanded ? L10n.t("Show less", "收起全文") : L10n.t("Show full message", "展开全部内容"),
                                systemImage: isBodyExpanded ? "chevron.up" : "chevron.down"
                            )
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(meta.tint)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if let bridge = parsed.bridgeInstructions, !bridge.isEmpty {
                DisclosureGroup(isExpanded: $isBridgeNotesOpen) {
                    Text(bridge)
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkSecondary)
                        .textSelection(.enabled)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .padding(.top, 4)
                } label: {
                    Text(L10n.t("Bridge & Execution Notes", "通道桥接与执行说明"))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.inkTertiary)
                }
                .tint(NousTheme.inkTertiary)
            }

            let copySource = parsed.body.isEmpty ? parsed.rawText : parsed.body
            if !copySource.isEmpty || onRollback != nil {
                HStack(spacing: 4) {
                    if !copySource.isEmpty {
                        Button {
                            Haptics.light()
                            #if canImport(UIKit)
                            UIPasteboard.general.string = TranscriptExporter.sanitizeSecrets(copySource)
                            #endif
                            withAnimation(.easeInOut(duration: 0.15)) { didCopy = true }
                            Task { @MainActor in
                                try? await Task.sleep(for: .seconds(1.4))
                                withAnimation(.easeInOut(duration: 0.15)) { didCopy = false }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: didCopy ? "checkmark" : "doc.on.doc")
                                    .font(.caption2.weight(.semibold))
                                Text(didCopy ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"))
                                    .font(.caption2.weight(.medium))
                            }
                            .foregroundStyle(didCopy ? NousTheme.ok : NousTheme.inkTertiary)
                            .padding(.horizontal, 6)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("channel-action-copy-\(eventId)")

                        Button {
                            Haptics.light()
                            onSelectText()
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "text.cursor")
                                    .font(.caption2.weight(.semibold))
                                Text(L10n.t("Select Text", "选择文字"))
                                    .font(.caption2.weight(.medium))
                            }
                            .foregroundStyle(NousTheme.inkTertiary)
                            .padding(.horizontal, 6)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("channel-action-select-\(eventId)")
                    }

                    if let onRollback {
                        Menu {
                            Button(role: .destructive) {
                                onRollback()
                            } label: {
                                Label(L10n.t("Edit & Resend (Rollback)", "回滚并重新编辑"), systemImage: "arrow.uturn.backward")
                            }
                        } label: {
                            Image(systemName: "ellipsis")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.inkTertiary)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel(L10n.t("More actions", "更多操作"))
                        .accessibilityIdentifier("channel-action-more-\(eventId)")
                    }

                    Spacer(minLength: 0)
                }
                .frame(height: 28)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .calmCard(
            cornerRadius: 14,
            fill: isActiveFindMatch ? NousTheme.accentSoft : NousTheme.surface,
            border: isActiveFindMatch
                ? NousTheme.accent
                : (isFindMatch ? NousTheme.warn.opacity(0.6) : meta.tint.opacity(0.24))
        )
    }

    private func highlightedQueryText(_ text: String, query: String) -> Text {
        var attr = AttributedString(text)
        var searchStart = text.startIndex
        while searchStart < text.endIndex,
              let range = text.range(of: query, options: [.caseInsensitive, .diacriticInsensitive], range: searchStart..<text.endIndex) {
            if let attrRange = Range(range, in: attr) {
                attr[attrRange].backgroundColor = NousTheme.warn.opacity(0.28)
                attr[attrRange].foregroundColor = NousTheme.inkPrimary
                attr[attrRange].font = .subheadline.weight(.semibold)
            }
            searchStart = range.upperBound
        }
        return Text(attr)
    }
}

private struct QuotedChannelBlockDisclosure: View {
    let block: QuotedChannelBlock
    let store: MultiHubStore
    @State private var isExpanded = false

    private var summaryTitle: String {
        if let title = block.title, !title.isEmpty {
            return block.header.map { "\($0) · \(title)" } ?? title
        }
        return block.header ?? L10n.t("Quoted Message", "引用消息")
    }

    var body: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            VStack(alignment: .leading, spacing: 5) {
                if let subtitle = block.subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                }
                if !block.body.isEmpty {
                    MarkdownContentView(text: block.body, store: store, density: .compact)
                        .equatable()
                }
            }
            .padding(.top, 5)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "quote.opening")
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkTertiary)
                Text(summaryTitle)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(1)
            }
        }
        .tint(NousTheme.inkTertiary)
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(NousTheme.hairline, lineWidth: 1)
        )
    }
}

// MARK: - Policy Rejection Diagnostic Pill

struct PolicyRejectionDiagnosticPill: View {
    let rejections: [JSONValue]
    @State private var isExpanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(rejections.enumerated()), id: \.offset) { _, item in
                    let tool = item["toolName"]?.stringValue ?? "policy"
                    let reason = item["reason"]?.stringValue ?? L10n.t("Blocked by policy", "策略拦截")
                    let summary = item["summary"]?.stringValue ?? item["matchedPath"]?.stringValue
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 5) {
                            Text(tool)
                                .font(.caption2.monospaced().weight(.semibold))
                                .foregroundStyle(NousTheme.warn)
                            Text(reason)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(1)
                        }
                        if let summary, !summary.isEmpty {
                            Text(summary)
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkTertiary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
            }
            .padding(.top, 5)
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "shield.lefthalf.filled.trianglebadge.exclamationmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NousTheme.warn)
                Text(L10n.t(
                    "\(rejections.count) policy rejection\(rejections.count == 1 ? "" : "s")",
                    "\(rejections.count) 项策略拦截记录"
                ))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(NousTheme.warn)
            }
        }
        .tint(NousTheme.warn)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .calmCard(cornerRadius: 10, fill: NousTheme.warn.opacity(0.08), border: NousTheme.warn.opacity(0.24))
    }
}

// MARK: - Expandable Session Rollover Card (Continuity Brief + Prior Metrics)

private struct SessionRolloverEventCard: View {
    let reason: String
    let continuityBrief: String?
    let priorTurns: Int?
    let priorSteps: Int?
    let nextSessionId: String?
    let store: MultiHubStore
    let onOpenNextChapter: (String) -> Void

    @State private var isBriefExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "arrow.triangle.2.circlepath.circle.fill")
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.t("Chapter Rolled Over", "会话已自动结转"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(reason)
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(2)
                }
                Spacer(minLength: 4)
                if let nextSessionId {
                    Button {
                        onOpenNextChapter(nextSessionId)
                    } label: {
                        Text(L10n.t("Next Chapter", "打开新章"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(CalmPressButtonStyle())
                }
            }

            if (priorTurns ?? 0) > 0 || (priorSteps ?? 0) > 0 {
                FlowPillLayout(spacing: 6) {
                    if let t = priorTurns, t > 0 {
                        SystemCardMetaPill(text: L10n.t("\(t) turns", "\(t) 轮对话"), isMonospaced: true)
                    }
                    if let st = priorSteps, st > 0 {
                        SystemCardMetaPill(text: L10n.t("\(st) steps", "\(st) 步执行"), isMonospaced: true)
                    }
                }
            }

            if let brief = continuityBrief?.trimmingCharacters(in: .whitespacesAndNewlines), !brief.isEmpty {
                DisclosureGroup(isExpanded: $isBriefExpanded) {
                    MarkdownContentView(text: brief, store: store, density: .compact)
                        .equatable()
                        .padding(.top, 6)
                } label: {
                    Label(L10n.t("Continuity Brief", "上下文交接摘要"), systemImage: "doc.text.magnifyingglass")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                }
                .tint(NousTheme.accent)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.accent.opacity(0.28))
    }
}

// MARK: - Collapsible Thinking Disclosure Card (Full-Row Hit Target + Bounded Live Preview)

struct ThinkingDisclosureCard: View {
    let text: String
    let isLive: Bool
    @State private var isExpanded: Bool
    @State private var isLiveFullExpanded = false

    private static let liveCompactMaxHeight: CGFloat = 172

    init(text: String, isLive: Bool, initiallyExpanded: Bool) {
        self.text = text
        self.isLive = isLive
        self._isExpanded = State(initialValue: initiallyExpanded)
    }

    private var summaryBadgeText: String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let count = trimmed.count
        if count >= 1000 {
            return String(format: "%.1fK", Double(count) / 1000.0)
        }
        return L10n.t("\(count) chars", "\(count) 字")
    }

    private var collapsedPreviewSnippet: String {
        let singleLine = text
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard singleLine.count > 2 else { return "" }
        return String(singleLine.prefix(64))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 4) {
                Button {
                    Haptics.selection()
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 7) {
                        if isLive {
                            PulsingStatusDot(color: NousTheme.accent, isPulsing: true, size: 6)
                        } else {
                            Image(systemName: "brain")
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        Text(isLive ? L10n.t("Thinking…", "正在思考…") : L10n.t("Thought Process", "思考过程"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .fixedSize(horizontal: true, vertical: false)

                        if !isExpanded && !summaryBadgeText.isEmpty {
                            Text("· \(summaryBadgeText)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(NousTheme.inkTertiary)
                                .fixedSize(horizontal: true, vertical: false)
                        }

                        if !isExpanded && !collapsedPreviewSnippet.isEmpty {
                            Text(collapsedPreviewSnippet)
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkTertiary)
                                .lineLimit(1)
                        }

                        Spacer(minLength: 6)

                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .frame(minHeight: 38, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("conversation-thinking-toggle")

                if isLive && isExpanded {
                    Button {
                        Haptics.selection()
                        withAnimation(.easeInOut(duration: 0.18)) {
                            isLiveFullExpanded.toggle()
                        }
                    } label: {
                        Image(systemName: isLiveFullExpanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .frame(minWidth: 36, minHeight: 38)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.trailing, 4)
                    .accessibilityLabel(
                        isLiveFullExpanded
                            ? L10n.t("Compact live preview", "切换紧凑预览")
                            : L10n.t("Expand full thinking", "展开全部思考")
                    )
                    .accessibilityIdentifier("conversation-thinking-live-expand")
                }
            }

            if isExpanded {
                Divider().overlay(NousTheme.hairline)
                if isLive && !isLiveFullExpanded {
                    ScrollViewReader { proxy in
                        ScrollView(.vertical, showsIndicators: true) {
                            VStack(alignment: .leading, spacing: 0) {
                                Text(text)
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .lineSpacing(3)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                                Color.clear
                                    .frame(height: 1)
                                    .id("live-thinking-tail")
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                        }
                        .frame(maxHeight: Self.liveCompactMaxHeight)
                        .overlay(alignment: .top) {
                            LinearGradient(
                                colors: [NousTheme.surface, NousTheme.surface.opacity(0)],
                                startPoint: .top,
                                endPoint: .bottom
                            )
                            .frame(height: 16)
                            .allowsHitTesting(false)
                        }
                        .onAppear {
                            proxy.scrollTo("live-thinking-tail", anchor: .bottom)
                        }
                        .onChange(of: text.count) { _, _ in
                            var txn = Transaction()
                            txn.disablesAnimations = true
                            withTransaction(txn) {
                                proxy.scrollTo("live-thinking-tail", anchor: .bottom)
                            }
                        }
                    }
                    .transition(.opacity)
                } else {
                    Text(text)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineSpacing(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .transition(.opacity)
                }
            }
        }
        .clipped()
        .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-thinking-card")
    }
}

// MARK: - Grouped Collapsible Tool Timeline Card

struct GroupedToolTimelineCard: View {
    private static let previewLimit = 8

    let calls: [PairedToolCall]
    let onInspect: (PairedToolCall) -> Void

    @State private var isExpanded: Bool
    @State private var showAllCalls = false

    init(calls: [PairedToolCall], initiallyExpanded: Bool = false, onInspect: @escaping (PairedToolCall) -> Void) {
        self.calls = calls
        self._isExpanded = State(initialValue: initiallyExpanded)
        self.onInspect = onInspect
    }

    private var totalDurationMs: Int {
        calls.compactMap(\.durationMs).reduce(0, +)
    }

    private var hasRunning: Bool {
        calls.contains(where: { $0.isRunning })
    }

    private var errorCount: Int {
        calls.reduce(into: 0) { if $1.isError { $0 += 1 } }
    }

    private var hasError: Bool {
        errorCount > 0
    }

    private var durationBadge: String {
        ToolCallDisplayHelper.formatDuration(ms: totalDurationMs)
    }

    private var isTruncatable: Bool {
        calls.count > Self.previewLimit
    }

    /// When a large group (>8 tools) is expanded, prioritize failed & running calls plus recent
    /// calls up to `previewLimit` so users immediately see failures without scrolling 60+ rows.
    private var visibleCalls: [PairedToolCall] {
        guard isTruncatable && !showAllCalls else { return calls }
        var selectedIndices = Set<Int>()
        for (idx, call) in calls.enumerated() where call.isError || call.isRunning {
            selectedIndices.insert(idx)
            if selectedIndices.count >= Self.previewLimit { break }
        }
        var tailIdx = calls.count - 1
        while selectedIndices.count < Self.previewLimit && tailIdx >= 0 {
            selectedIndices.insert(tailIdx)
            tailIdx -= 1
        }
        return selectedIndices.sorted().map { calls[$0] }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.selection()
                withAnimation(.easeInOut(duration: 0.18)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    if hasRunning {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: hasError ? "exclamationmark.triangle.fill" : "wrench.and.screwdriver.fill")
                            .font(.caption)
                            .foregroundStyle(hasError ? NousTheme.danger : NousTheme.ok)
                    }

                    Text(
                        calls.count == 1
                            ? calls[0].name
                            : L10n.t("Used \(calls.count) tools", "执行了 \(calls.count) 次工具调用")
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)

                    if errorCount > 0 {
                        Text("· \(L10n.t("\(errorCount) failed", "\(errorCount) 失败"))")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.danger)
                            .fixedSize(horizontal: true, vertical: false)
                    }

                    if !durationBadge.isEmpty {
                        Text("· \(durationBadge)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkTertiary)
                            .fixedSize(horizontal: true, vertical: false)
                    }

                    Spacer(minLength: 4)

                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(minHeight: 38)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().overlay(NousTheme.hairline)
                let rows = visibleCalls
                if showAllCalls && calls.count > Self.previewLimit {
                    ScrollView(.vertical, showsIndicators: true) {
                        toolCallRowsList(rows)
                    }
                    .frame(maxHeight: 340)
                } else {
                    toolCallRowsList(rows)
                }

                if isTruncatable {
                    Divider().overlay(NousTheme.hairline)
                    Button {
                        Haptics.selection()
                        withAnimation(.easeInOut(duration: 0.18)) {
                            showAllCalls.toggle()
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: showAllCalls ? "rectangle.compress.vertical" : "list.bullet")
                                .font(.caption2.weight(.semibold))
                            Text(
                                showAllCalls
                                    ? L10n.t("Show summary (\(Self.previewLimit) of \(calls.count))", "收起为精选视图（\(Self.previewLimit)/\(calls.count)）")
                                    : L10n.t("Show all \(calls.count) tool calls", "展开全部 \(calls.count) 条")
                            )
                            .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(NousTheme.accent)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .background(NousTheme.surfaceSubtle.opacity(0.45))
                    .accessibilityIdentifier("conversation-tool-group-expand-all")
                }

                if calls.count > 3 {
                    Divider().overlay(NousTheme.hairline)
                    Button {
                        Haptics.selection()
                        withAnimation(.easeInOut(duration: 0.18)) {
                            isExpanded = false
                            showAllCalls = false
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "chevron.up")
                                .font(.caption2.weight(.semibold))
                            Text(L10n.t("Collapse", "收起"))
                                .font(.caption2.weight(.medium))
                        }
                        .foregroundStyle(NousTheme.inkSecondary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 7)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("conversation-tool-group-collapse")
                }
            }
        }
        .clipped()
        .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-tool-group")
    }

    @ViewBuilder
    private func toolCallRowsList(_ rows: [PairedToolCall]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { idx, call in
                let presentation = ToolCallDisplayHelper.formatRow(name: call.name, summary: call.summary)
                Button {
                    onInspect(call)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: call.isRunning ? "circle.dotted" : (call.isError ? "xmark.circle.fill" : "checkmark.circle.fill"))
                            .font(.caption)
                            .foregroundStyle(call.isRunning ? NousTheme.accent : (call.isError ? NousTheme.danger : NousTheme.ok))

                        VStack(alignment: .leading, spacing: 1) {
                            Text(presentation.primaryTitle)
                                .font(.caption.monospaced().weight(presentation.isFilePath ? .semibold : .medium))
                                .foregroundStyle(NousTheme.inkPrimary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            if let sub = presentation.subtitle, !sub.isEmpty {
                                Text(sub)
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .lineLimit(1)
                                    .truncationMode(presentation.isFilePath ? .middle : .tail)
                            }
                        }
                        Spacer(minLength: 4)
                        if let ms = call.durationMs {
                            let formatted = ToolCallDisplayHelper.formatDuration(ms: ms)
                            if !formatted.isEmpty {
                                Text(formatted)
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(NousTheme.inkTertiary)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                        }
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if idx < rows.count - 1 {
                    Divider()
                        .overlay(NousTheme.hairline)
                        .padding(.leading, 32)
                }
            }
        }
    }
}

// MARK: - Tool Call Inspector Sheet (Deferred JSON Pretty-Printing + Wrap Toggle + 1-Tap Copy)

struct ToolCallDetailSheet: View {
    let call: PairedToolCall
    @Environment(\.dismiss) private var dismiss

    @State private var formattedArgs: String? = nil
    @State private var formattedOutput: String? = nil
    @State private var wrapLines: Bool = true
    @State private var copiedSectionId: String? = nil

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack {
                        Label(
                            call.isRunning ? L10n.t("Running", "运行中") : (call.isError ? L10n.t("Failed", "失败") : L10n.t("Completed", "已完成")),
                            systemImage: call.isRunning ? "arrow.circlepath" : (call.isError ? "xmark.circle.fill" : "checkmark.circle.fill")
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(call.isRunning ? NousTheme.accent : (call.isError ? NousTheme.danger : NousTheme.ok))
                        Spacer()
                        if let ms = call.durationMs {
                            let formatted = ToolCallDisplayHelper.formatDuration(ms: ms)
                            if !formatted.isEmpty {
                                Text(formatted)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                        }
                    }

                    if let summary = call.summary, !summary.isEmpty {
                        sectionBox(id: "summary", title: L10n.t("Summary", "摘要"), content: summary, isMono: false)
                    }
                    if let args = formattedArgs, !args.isEmpty {
                        sectionBox(id: "args", title: L10n.t("Arguments", "输入参数"), content: args, isMono: true)
                    }
                    if let output = formattedOutput, !output.isEmpty {
                        sectionBox(id: "output", title: L10n.t("Output", "执行输出"), content: output, isMono: true)
                    }
                }
                .padding()
            }
            .background(NousTheme.canvas)
            .navigationTitle(call.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Haptics.selection()
                        wrapLines.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right")
                                .font(.caption.weight(.semibold))
                            Text(wrapLines ? L10n.t("Wrap", "换行") : L10n.t("Scroll", "横向"))
                                .font(.caption.weight(.medium))
                        }
                        .foregroundStyle(wrapLines ? NousTheme.accent : NousTheme.inkSecondary)
                    }
                    .accessibilityLabel(L10n.t("Toggle line wrap", "切换自动换行"))
                    .accessibilityIdentifier("tool-inspector-wrap-toggle")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                }
            }
            .task(id: call.id) {
                let rawArgs = call.rawArguments
                let rawOut = call.rawOutput
                let (argsStr, outStr) = await Task.detached(priority: .userInitiated) {
                    (Self.formatJsonField(rawArgs), Self.formatJsonField(rawOut))
                }.value
                formattedArgs = argsStr
                formattedOutput = outStr
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func sectionBox(id: String, title: String, content: String, isMono: Bool) -> some View {
        let isCopied = (copiedSectionId == id)
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title.uppercased())
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NousTheme.inkTertiary)
                Spacer()
                Button {
                    Haptics.light()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = TranscriptExporter.sanitizeSecrets(content)
                    #endif
                    copiedSectionId = id
                    Task { @MainActor in
                        try? await Task.sleep(for: .seconds(1.5))
                        if copiedSectionId == id {
                            copiedSectionId = nil
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isCopied ? "checkmark" : "doc.on.doc")
                            .font(.caption2.weight(.semibold))
                        Text(isCopied ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"))
                            .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(isCopied ? NousTheme.ok : NousTheme.inkSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("tool-inspector-copy-\(id)")
            }

            Group {
                if wrapLines {
                    Text(content)
                        .font(isMono ? .caption.monospaced() : .footnote)
                        .foregroundStyle(NousTheme.inkPrimary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                } else {
                    ScrollView(.horizontal, showsIndicators: true) {
                        Text(content)
                            .font(isMono ? .caption.monospaced() : .footnote)
                            .foregroundStyle(NousTheme.inkPrimary)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: true, vertical: true)
                            .padding(10)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .calmCard(cornerRadius: 10, fill: NousTheme.codeBackground, border: NousTheme.hairline)
        }
    }

    private nonisolated static func formatJsonField(_ value: JSONValue?) -> String? {
        guard let value, value != .null else { return nil }
        if let str = value.stringValue { return str }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        if let data = try? encoder.encode(value), let str = String(data: data, encoding: .utf8) {
            return str
        }
        return nil
    }
}

// MARK: - Compact Model & Effort Switcher Sheet (Node-Aware + Default Effort Reset)

private struct ModelSwitcherSheet: View {
    @Bindable var store: MultiHubStore
    let session: SessionSummary
    @Environment(\.dismiss) private var dismiss

    @State private var selectedModel: String = ""
    @State private var selectedProvider: String = ""
    @State private var selectedEffort: String = ""
    @State private var showUnavailableProviders = false
    @State private var isSaving = false

    private var activeProviderId: String {
        let trimmed = selectedProvider.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? session.provider : trimmed
    }

    private var activeEffortSupport: ResolvedEffortSupport {
        let pKey = MultiHubStore.nativeProviderCacheKey(nodeId: session.nodeId, provider: activeProviderId)
        let liveCaps = store.nativeCapabilitiesByProviderKey[pKey] ?? store.nativeCapabilities(for: session)
        return ProviderNativeCapabilitiesSnapshot.resolveEffortSupport(
            providerId: activeProviderId,
            modelId: selectedModel,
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

    private var availableProvidersOnNode: [ProviderCatalogEntry] {
        store.providerCatalog.filter { entry in
            entry.availableOnNodes.isEmpty || entry.availableOnNodes.contains(session.nodeId)
        }
    }

    private var unavailableProvidersOnNode: [ProviderCatalogEntry] {
        store.providerCatalog.filter { entry in
            !entry.availableOnNodes.isEmpty && !entry.availableOnNodes.contains(session.nodeId)
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                if !store.providerCatalog.isEmpty {
                    ForEach(availableProvidersOnNode) { provider in
                        providerSection(provider, isAvailableOnNode: true)
                    }

                    if !unavailableProvidersOnNode.isEmpty {
                        if showUnavailableProviders || availableProvidersOnNode.isEmpty {
                            ForEach(unavailableProvidersOnNode) { provider in
                                providerSection(provider, isAvailableOnNode: false)
                            }
                        } else {
                            Section {
                                Button {
                                    Haptics.selection()
                                    withAnimation(.easeInOut(duration: 0.2)) {
                                        showUnavailableProviders = true
                                    }
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: "eye")
                                            .font(.caption)
                                        Text(L10n.t(
                                            "Show \(unavailableProvidersOnNode.count) provider(s) unavailable on this node",
                                            "显示当前节点不可用的 \(unavailableProvidersOnNode.count) 个提供商"
                                        ))
                                        .font(.caption.weight(.medium))
                                    }
                                    .foregroundStyle(NousTheme.inkSecondary)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                } else {
                    Section(L10n.t("Model ID", "模型标识")) {
                        TextField("gpt-5.4", text: $selectedModel)
                            .font(.subheadline.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                }

                Section(L10n.t("Reasoning Effort", "推理深度")) {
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
            }
            .navigationTitle(L10n.t("Switch Model", "切换模型"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Apply", "应用")) {
                        Haptics.medium()
                        isSaving = true
                        let effectiveEffort: String? =
                            activeEffortSupport.supportsEffort && !selectedEffort.isEmpty
                                ? selectedEffort
                                : nil
                        Task {
                            // Omit effort (nil) when Default is selected or model does not support effort
                            await store.switchSessionModel(
                                sessionId: session.id,
                                provider: selectedProvider.isEmpty ? nil : selectedProvider,
                                model: selectedModel,
                                effort: effectiveEffort
                            )
                            isSaving = false
                            dismiss()
                        }
                    }
                    .disabled(isSaving || selectedModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear {
                selectedModel = session.model
                selectedProvider = session.provider
                selectedEffort = session.effort ?? ""
                reconcileSelectedEffortForActiveModel()
            }
            .onChange(of: selectedModel) { _, _ in
                reconcileSelectedEffortForActiveModel()
            }
            .onChange(of: selectedProvider) { _, _ in
                reconcileSelectedEffortForActiveModel()
            }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private func providerSection(_ provider: ProviderCatalogEntry, isAvailableOnNode: Bool) -> some View {
        Section {
            ForEach(provider.models) { model in
                Button {
                    Haptics.selection()
                    selectedProvider = provider.id
                    selectedModel = model.id
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(model.label)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(isAvailableOnNode ? NousTheme.inkPrimary : NousTheme.inkSecondary)
                            Text(model.id)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                        Spacer()
                        if selectedModel == model.id && (selectedProvider.isEmpty || selectedProvider == provider.id) {
                            Image(systemName: "checkmark.circle.fill")
                                .foregroundStyle(NousTheme.accent)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        } header: {
            HStack(spacing: 6) {
                Text(provider.label)
                Spacer(minLength: 4)
                if !provider.availableOnNodes.isEmpty {
                    Text(
                        isAvailableOnNode
                            ? L10n.t("On Node", "节点可用")
                            : L10n.t("Unavailable on Node", "节点未安装")
                    )
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(isAvailableOnNode ? NousTheme.ok : NousTheme.warn)
                    .textCase(nil)
                }
            }
        }
    }
}
