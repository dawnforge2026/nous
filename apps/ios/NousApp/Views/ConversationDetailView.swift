import ImageIO
import NousCore
import PhotosUI
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Timeline Grouping & Memoized Snapshot Models

private struct PairedToolCall: Identifiable, Equatable {
    let id: String
    let toolCallId: String?
    let name: String
    let summary: String?
    let rawArguments: JSONValue?
    let rawOutput: JSONValue?
    let durationMs: Int?
    let isRunning: Bool
    let isError: Bool
}

private enum ConversationTimelineItem: Identifiable {
    case event(SessionEvent)
    case toolGroup(id: String, calls: [PairedToolCall])
    case subagentOverview(id: String, lanes: [SubagentLaneViewModel])

    var id: String {
        switch self {
        case .event(let ev): return "ev-\(ev.id)"
        case .toolGroup(let id, _): return id
        case .subagentOverview(let id, _): return id
        }
    }
}

private struct SubagentRowItem: Identifiable, Equatable {
    let id: String
    let role: String
    let status: String
}

private struct MemoizedTimelineData {
    var items: [ConversationTimelineItem] = []
    var priorChapterItems: [String: [ConversationTimelineItem]] = [:]
    var turnsWithDedicatedThinking: Set<Int> = []
    var approvalResolutionsById: [String: SessionEvent] = [:]
    var decisionResolutionsById: [String: SessionEvent] = [:]
    var subagents: [SubagentRowItem] = []
    var latestErrorEventId: String? = nil
}

private struct PendingPhotoAttachment: Identifiable {
    let id: String
    let ref: ArtifactRef
    #if canImport(UIKit)
    let thumbnail: UIImage?
    #endif
}

private struct DownsampledPhotoPayload: Sendable {
    let uploadData: Data
    let mimeType: String
    let fileExtension: String
    let thumbnailCGImage: CGImage?
}

// MARK: - Conversation Detail View

struct ConversationDetailView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String
    var startAtTop: Bool = false
    var highlightTurnIndex: Int? = nil
    var showInlineOfflineBanner: Bool = true

    @Environment(\.scenePhase) private var scenePhase

    @State private var composerText: String = ""
    @State private var pendingAttachments: [PendingPhotoAttachment] = []
    @State private var selectedPhotoItem: PhotosPickerItem? = nil
    @State private var isUploadingAttachment = false
    @State private var isSendingTurn = false
    @FocusState private var isComposerFocused: Bool

    // Memoized timeline & O(1) find match map
    @State private var cachedTimeline = MemoizedTimelineData()
    @State private var cachedFindMatchIds: [String] = []
    @State private var cachedFindMatchIndexById: [String: Int] = [:]

    // Scroll, pagination & search-jump state
    @State private var isPinnedToBottom = true
    @State private var isViewportShort = false
    @State private var hasSettledInitialScroll = false
    @State private var initialHydrationToken: Int = 0
    @State private var scrollToBottomCommand: ScrollToBottomCommand? = nil
    @State private var heightBeforePrepend: CGFloat? = nil
    @State private var offsetBeforePrepend: CGFloat? = nil
    @State private var pendingPrependAnchorId: String? = nil
    @State private var lastLegacyPaginateAt: Date = .distantPast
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
    private enum PendingSlashSheetAction {
        case modelSwitcher
        case newSession
        case renameSession
    }

    @State private var inspectedToolCall: PairedToolCall? = nil
    @State private var showModelSwitcher = false
    @State private var showNewSessionSheet = false
    @State private var showRenameSessionAlert = false
    @State private var renameSessionDraft: String = ""
    @State private var pendingSlashSheetAction: PendingSlashSheetAction? = nil
    @State private var showSessionInspector = false
    @State private var showSideChatSheet = false
    @State private var diffSheetSessionId: String? = nil
    @State private var showNativeSlashSheet = false
    @State private var initialTemplateForSlashSheet: PromptTemplateSummary? = nil
    @State private var activeNativeCommand: ProviderSlashCommand? = nil
    @State private var selectableTextPayload: SelectableTextPayload? = nil
    @State private var isSwitchingMode = false
    @State private var isFindBarPresented = false
    @State private var findQuery: String = ""
    @State private var activeFindIndex: Int = 0
    @FocusState private var isFindFieldFocused: Bool
    @State private var isRetryingFailedTurn = false
    @State private var pendingRollbackTarget: (turnIndex: Int, originalText: String)? = nil
    @State private var lightboxArtifact: ArtifactRef? = nil
    @State private var pendingSharePayload: LazySharePayload? = nil

    // Voice hold-to-speak (150ms hold gate + error toast + lifecycle cleanup)
    @State private var voiceDispatcher = VoiceDispatcher()
    @State private var isHoldingVoice = false
    @State private var isCancellingVoiceDrag = false
    @State private var voiceHoldStartedAt: Date? = nil
    @State private var voiceHoldDelayTask: Task<Void, Never>? = nil
    @State private var showVoiceConfirmBar = false
    @State private var voiceConfirmText: String = ""
    @State private var voiceErrorToast: String? = nil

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

    private var nativeCapabilities: ProviderNativeCapabilitiesSnapshot? {
        guard let s = session else { return nil }
        return store.nativeCapabilities(for: s)
    }

    private var isPlanMode: Bool {
        nativeCapabilities?.isPlanMode ?? false
    }

    private var isCompacting: Bool {
        store.compactingSessionIds.contains(sessionId)
    }

    private var sessionPendingOfflineMutations: [OfflineQueuedMutation] {
        store.pendingOfflineMutations(for: sessionId)
    }

    private var hasDraftContent: Bool {
        !composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || activeNativeCommand != nil
            || !pendingAttachments.isEmpty
    }

    private var isInitialLoadingState: Bool {
        (store.loadedSessionId != sessionId || store.isSyncing)
            && cachedTimeline.items.isEmpty
            && store.priorChapters.isEmpty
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

                            // Floating Scroll-to-Bottom Pill when user scrolls up and viewport is tall enough
                            if !isPinnedToBottom && !isViewportShort {
                                Button {
                                    Haptics.light()
                                    requestScrollToBottom(proxy: proxy, animated: true)
                                } label: {
                                    Image(systemName: "arrow.down")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .frame(width: 38, height: 38)
                                        .background(.regularMaterial, in: Circle())
                                        .overlay(Circle().strokeBorder(NousTheme.hairline, lineWidth: 1))
                                        .shadow(color: Color.black.opacity(0.14), radius: 8, y: 4)
                                }
                                .buttonStyle(CalmPressButtonStyle())
                                .padding(.trailing, 16)
                                .padding(.bottom, 12)
                                .transition(.scale.combined(with: .opacity))
                                .accessibilityLabel(L10n.t("Scroll to bottom", "回到底部"))
                                .accessibilityIdentifier("conversation-scroll-bottom-button")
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
                        .onChange(of: store.activeSessionEvents) { _, _ in
                            let prevLastId = cachedTimeline.items.last?.id
                            rebuildTimelineCache()
                            rebuildFindMatchCache()
                            tryScrollToHighlightTurnIfNeeded(proxy: proxy)

                            let nextLastId = cachedTimeline.items.last?.id
                            if hasSettledInitialScroll,
                               nextLastId != prevLastId,
                               isPinnedToBottom,
                               !isLoadingMoreHistory,
                               pendingPrependAnchorId == nil,
                               highlightTurnIndex == nil || didScrollToHighlightTurn {
                                requestScrollToBottom(proxy: proxy, animated: true)
                            }
                        }
                        .onChange(of: store.priorChapters) { _, _ in
                            rebuildTimelineCache()
                        }
                        .onChange(of: findQuery) { _, _ in
                            rebuildFindMatchCache()
                            activeFindIndex = 0
                            if let firstMatchId = cachedFindMatchIds.first {
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    proxy.scrollTo("ev-\(firstMatchId)", anchor: .center)
                                }
                            }
                        }
                        .onChange(of: isFindBarPresented) { _, _ in
                            rebuildFindMatchCache()
                        }
                        .onChange(of: isComposerFocused) { _, focused in
                            guard focused && isPinnedToBottom else { return }
                            requestScrollToBottom(proxy: proxy, animated: true)
                            Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(260))
                                guard isComposerFocused && isPinnedToBottom else { return }
                                requestScrollToBottom(proxy: proxy, animated: true)
                            }
                        }
                    }
                }

                // Unified Inset Floating Card Tray (Action Dock + Session Plan Bar — Mutually Exclusive)
                if totalDockItems > 0 || (session?.latestPlan?.entries.isEmpty == false) {
                    unifiedFloatingTray(maxExpandedHeight: trayMaxHeight)
                }

                // Dismissible Voice Error Toast
                if let voiceErr = voiceErrorToast, !voiceErr.isEmpty {
                    voiceErrorBanner(voiceErr)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }

                // Live Hold-to-Speak Recording HUD
                if isHoldingVoice {
                    holdToSpeakHUD
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }

                // Compact Voice Confirm-Bar
                if showVoiceConfirmBar {
                    voiceConfirmBar
                }

                if isSessionReadOnly {
                    archivedComposerBanner
                } else {
                    composerBar
                }
            }
            .animation(.easeInOut(duration: 0.18), value: voiceErrorToast)
        }
        .background(NousTheme.canvas)
        .environment(\.nousFilePreviewContext, filePreviewContext)
        .navigationTitle(session?.displayTitle ?? L10n.t("Session", "会话"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    Haptics.light()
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
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(isFindBarPresented ? NousTheme.accent : NousTheme.inkPrimary)
                }
                .accessibilityLabel(L10n.t("Find in Conversation", "搜索当前对话"))
                .accessibilityIdentifier("conversation-find-button")
                .keyboardShortcut("f", modifiers: .command)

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
            hasSettledInitialScroll = false
            didScrollToHighlightTurn = false
            didSeedDockItems = false
            heightBeforePrepend = nil
            offsetBeforePrepend = nil
            pendingPrependAnchorId = nil
            isPinnedToBottom = !(startAtTop || highlightTurnIndex != nil)
            fetchedSubagentSummaries = []
            activeNativeCommand = nil

            await store.openSession(sessionId)
            rebuildTimelineCache()
            rebuildFindMatchCache()
            seedDockStateIfNeeded()
            initialHydrationToken &+= 1

            async let capsTask = store.fetchSessionNativeCapabilities(sessionId: sessionId)
            let shouldFetchTemplates = store.promptTemplates.isEmpty && !store.promptTemplatesUnsupportedByHub
            let targetBotId = session?.botId
            async let subagentsTask = try? store.fetchSessionSubagents(sessionId: sessionId)
            if shouldFetchTemplates {
                _ = await store.fetchPromptTemplates(botId: targetBotId)
            }
            _ = await capsTask
            if let res = await subagentsTask {
                fetchedSubagentSummaries = res.subagents
                rebuildTimelineCache()
                if isPinnedToBottom && !startAtTop && highlightTurnIndex == nil && !isLoadingMoreHistory {
                    scrollToBottomCommand = ScrollToBottomCommand(animated: false)
                }
            }
        }
        .onChange(of: fetchedSubagentSummaries) { _, _ in
            rebuildTimelineCache()
        }
        .onChange(of: store.activeSessionSubagentSummaries) { _, _ in
            rebuildTimelineCache()
        }
        .onChange(of: isComposerFocused) { _, focused in
            if focused && (isActionDockExpanded || showPlanExpanded) {
                withAnimation(.easeOut(duration: 0.18)) {
                    isActionDockExpanded = false
                    showPlanExpanded = false
                }
            }
        }
        .onChange(of: currentDockItemIds) { _, nextIds in
            if !didSeedDockItems {
                knownDockItemIds = nextIds
                didSeedDockItems = true
                return
            }
            let arrivedNew = !nextIds.subtracting(knownDockItemIds).isEmpty
            knownDockItemIds = nextIds
            if arrivedNew && !isComposerFocused {
                withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                    showPlanExpanded = false
                    isActionDockExpanded = true
                }
            }
            if nextIds.isEmpty {
                isActionDockExpanded = false
            }
        }
        .onChange(of: voiceDispatcher.errorMessage) { _, err in
            guard let err, !err.isEmpty else { return }
            Haptics.error()
            voiceErrorToast = err
        }
        .onChange(of: scenePhase) { _, nextPhase in
            if nextPhase != .active {
                cancelActiveVoiceHold()
            }
        }
        .onDisappear {
            cancelActiveVoiceHold()
        }
        .onChange(of: selectedPhotoItem) { _, item in
            guard let item else { return }
            Task {
                await uploadPickedPhoto(item)
                selectedPhotoItem = nil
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
        .sheet(isPresented: $showSideChatSheet) {
            SideChatSheetView(
                store: store,
                parentSessionId: sessionId,
                onInsertIntoMainComposer: { quoted in
                    appendQuotedTextToComposer(quoted)
                }
            )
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
        .sheet(isPresented: $showNativeSlashSheet, onDismiss: {
            initialTemplateForSlashSheet = nil
            executePendingSlashSheetAction()
        }) {
            NativeSlashCommandsSheet(
                store: store,
                botId: session?.botId,
                capabilities: nativeCapabilities,
                isRunning: session?.isActiveTurn ?? false,
                isCompacting: isCompacting,
                isSwitchingMode: isSwitchingMode,
                initialTemplate: initialTemplateForSlashSheet,
                onTogglePlanMode: {
                    showNativeSlashSheet = false
                    togglePlanMode()
                },
                onSelectCommand: { cmd in
                    showNativeSlashSheet = false
                    handleNativeSlashCommandSelection(cmd, deferPresentation: true)
                },
                onInsertTemplatePrompt: { rendered in
                    showNativeSlashSheet = false
                    composerText = PromptTemplateInterpolator.insertIntoDraft(
                        existingDraft: composerText,
                        renderedPrompt: rendered
                    )
                    isComposerFocused = true
                }
            )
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
            ImageLightboxSheet(artifact: artifact, store: store)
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
                        composerText = target.originalText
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

    private func appendQuotedTextToComposer(_ quoted: String) {
        let trimmed = quoted.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            composerText = trimmed
        } else {
            composerText = composerText.trimmingCharacters(in: .newlines) + "\n\n" + trimmed
        }
        isComposerFocused = true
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

        let mainItems = buildTimelineItems(
            from: events,
            summaries: combinedSubagentSummaries,
            idPrefix: "",
            approvalResolutions: approvalResById,
            decisionResolutions: decisionResById
        )

        var chapterItemsMap: [String: [ConversationTimelineItem]] = [:]
        for ch in chapters {
            chapterItemsMap[ch.id] = buildTimelineItems(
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

        cachedTimeline = MemoizedTimelineData(
            items: mainItems,
            priorChapterItems: chapterItemsMap,
            turnsWithDedicatedThinking: turnsWithThinking,
            approvalResolutionsById: approvalResById,
            decisionResolutionsById: decisionResById,
            subagents: subagentRows,
            latestErrorEventId: latestErrId
        )
    }

    private func buildTimelineItems(
        from events: [SessionEvent],
        summaries: [SubagentSummaryRecord] = [],
        idPrefix: String,
        approvalResolutions: [String: SessionEvent],
        decisionResolutions: [String: SessionEvent]
    ) -> [ConversationTimelineItem] {
        // Track which approval/decision request IDs are present in this event slice
        // so paired resolution events do not render duplicate standalone rows.
        var approvalReqIdsInSlice = Set<String>()
        var decisionReqIdsInSlice = Set<String>()
        for ev in events where ev.payload["superseded"]?.boolValue != true {
            if ev.kind == "approval_req",
               let apprId = ev.payload["approvalId"]?.stringValue ?? ev.payload["id"]?.stringValue,
               !apprId.isEmpty {
                approvalReqIdsInSlice.insert(apprId)
            } else if ev.kind == "decision_requested",
                      let decId = ev.payload["decisionId"]?.stringValue ?? ev.payload["id"]?.stringValue,
                      !decId.isEmpty {
                decisionReqIdsInSlice.insert(decId)
            }
        }

        let lanesByTurn = SubagentTimelineParser.buildLanesByTurn(events: events, summaries: summaries)
        var emittedSubagentTurns: Set<Int> = []
        var currentTurnIndex: Int? = nil

        var result: [ConversationTimelineItem] = []
        var activeToolOrder: [String] = []
        var activeToolMap: [String: PairedToolCall] = [:]
        var groupLastSeq: Int? = nil

        func flushToolGroup() {
            guard !activeToolOrder.isEmpty else { return }
            let calls = activeToolOrder.compactMap { activeToolMap[$0] }
            // Immutable anchor anchored to the LAST seq in the group so prepended history never mutates IDs
            result.append(.toolGroup(id: "\(idPrefix)tools-end-\(groupLastSeq ?? 0)", calls: calls))
            activeToolOrder.removeAll()
            activeToolMap.removeAll()
            groupLastSeq = nil
        }

        func emitSubagentsIfNeeded(for turnIndex: Int) {
            guard !emittedSubagentTurns.contains(turnIndex),
                  let lanes = lanesByTurn[turnIndex],
                  !lanes.isEmpty else { return }
            emittedSubagentTurns.insert(turnIndex)
            result.append(.subagentOverview(id: "\(idPrefix)subagents-turn-\(turnIndex)", lanes: lanes))
        }

        for ev in events {
            if ev.payload["superseded"]?.boolValue == true {
                continue
            }

            if let prevTurn = currentTurnIndex, ev.turnIndex != prevTurn {
                flushToolGroup()
                emitSubagentsIfNeeded(for: prevTurn)
            }
            currentTurnIndex = ev.turnIndex

            if SubagentTimelineParser.isSubagentInternalEvent(ev) {
                continue
            }

            if ev.isToolEvent {
                groupLastSeq = max(groupLastSeq ?? ev.seq, ev.seq)
                let callId = ev.payload["toolCallId"]?.stringValue ?? ev.payload["callId"]?.stringValue
                let name = ev.payload["name"]?.stringValue ?? ev.payload["toolName"]?.stringValue ?? "tool"
                let key = callId ?? "\(name)-\(ev.seq)"

                if ev.kind == "tool_start" || ev.kind == "tool_call" {
                    let inputVal = ev.payload["arguments"] ?? ev.payload["input"] ?? ev.payload["args"]
                    let summary = ev.payload["summary"]?.stringValue
                        ?? ev.payload["command"]?.stringValue
                        ?? inputVal?["toolSummary"]?.stringValue
                        ?? inputVal?["command"]?.stringValue
                        ?? inputVal?["CommandLine"]?.stringValue
                        ?? inputVal?["path"]?.stringValue
                        ?? inputVal?["file_path"]?.stringValue
                        ?? inputVal?["query"]?.stringValue
                        ?? inputVal?["url"]?.stringValue
                    let call = PairedToolCall(
                        id: key,
                        toolCallId: callId,
                        name: name,
                        summary: summary,
                        rawArguments: inputVal,
                        rawOutput: nil,
                        durationMs: nil,
                        isRunning: true,
                        isError: false
                    )
                    if activeToolMap[key] == nil { activeToolOrder.append(key) }
                    activeToolMap[key] = call
                } else {
                    let targetKey: String
                    if let callId, activeToolMap[callId] != nil {
                        targetKey = callId
                    } else if let matchKey = activeToolOrder.last(where: { activeToolMap[$0]?.name == name && activeToolMap[$0]?.isRunning == true }) {
                        targetKey = matchKey
                    } else {
                        targetKey = key
                    }
                    let existing = activeToolMap[targetKey]
                    let rawOut = ev.payload["output"] ?? ev.payload["result"] ?? ev.payload["error"]
                    let isErr = (ev.payload["ok"]?.boolValue == false)
                        || (ev.payload["isError"]?.boolValue == true)
                        || (ev.payload["error"]?.stringValue != nil)
                    let updated = PairedToolCall(
                        id: targetKey,
                        toolCallId: callId ?? existing?.toolCallId,
                        name: existing?.name ?? name,
                        summary: existing?.summary ?? ev.payload["summary"]?.stringValue,
                        rawArguments: existing?.rawArguments,
                        rawOutput: rawOut,
                        durationMs: ev.payload["durationMs"]?.intValue,
                        isRunning: false,
                        isError: isErr
                    )
                    if activeToolMap[targetKey] == nil { activeToolOrder.append(targetKey) }
                    activeToolMap[targetKey] = updated
                }
            } else if ev.isConversationalVisible || ev.kind == "decision_dismissed" {
                // Skip paired resolution events when their request card renders the paired status inline
                if ev.kind == "approval_res",
                   let apprId = ev.payload["approvalId"]?.stringValue ?? ev.payload["id"]?.stringValue,
                   approvalReqIdsInSlice.contains(apprId),
                   approvalResolutions[apprId] != nil {
                    continue
                }
                if (ev.kind == "decision_answered" || ev.kind == "decision_dismissed"),
                   let decId = ev.payload["decisionId"]?.stringValue ?? ev.payload["id"]?.stringValue,
                   decisionReqIdsInSlice.contains(decId),
                   decisionResolutions[decId] != nil {
                    continue
                }

                flushToolGroup()
                if ev.kind == "assistant_final" {
                    emitSubagentsIfNeeded(for: ev.turnIndex)
                }
                result.append(.event(ev))
            }
        }
        flushToolGroup()
        if let lastTurn = currentTurnIndex {
            emitSubagentsIfNeeded(for: lastTurn)
        }
        for turnIdx in lanesByTurn.keys.sorted() where !emittedSubagentTurns.contains(turnIdx) {
            emitSubagentsIfNeeded(for: turnIdx)
        }
        return result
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
        if #available(iOS 18.0, *) {
            IOS18ConversationScrollContainer(
                sessionId: sessionId,
                initialAnchor: initialScrollAnchor,
                isPinnedToBottom: $isPinnedToBottom,
                isViewportShort: $isViewportShort,
                heightBeforePrepend: $heightBeforePrepend,
                offsetBeforePrepend: $offsetBeforePrepend,
                scrollToBottomCommand: $scrollToBottomCommand,
                hasSettledInitialScroll: hasSettledInitialScroll,
                canLoadMore: canLoadMoreHistory,
                isLoadingMore: isLoadingMoreHistory,
                onTriggerLoadMore: {
                    triggerLoadEarlierHistory(proxy: proxy, isManualTap: false)
                }
            ) {
                conversationTimelineContent(proxy: proxy, includeLegacyAnchor: false)
            }
        } else {
            ScrollView {
                conversationTimelineContent(proxy: proxy, includeLegacyAnchor: true)
            }
            .defaultScrollAnchor(initialScrollAnchor)
            .contentMargins(.bottom, 16, for: .scrollContent)
            .background(NousTheme.canvas)
            .scrollDismissesKeyboard(.interactively)
            .accessibilityIdentifier("conversation-scroll-view")
        }
    }

    @ViewBuilder
    private func conversationTimelineContent(proxy: ScrollViewProxy, includeLegacyAnchor: Bool) -> some View {
        LazyVStack(alignment: .leading, spacing: 14) {
            // Top pagination status / iOS 17 sentinel / end-cap
            historyPaginationHeader(proxy: proxy)

            if isInitialLoadingState {
                initialConversationLoadingView
            } else if cachedTimeline.items.isEmpty && store.priorChapters.isEmpty && session?.isActiveTurn != true {
                emptyConversationView
            } else {
                // Loaded Prior Rollover Chapters
                ForEach(store.priorChapters) { chapter in
                    let chapterItems = cachedTimeline.priorChapterItems[chapter.id] ?? []
                    VStack(alignment: .leading, spacing: 14) {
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

                        ForEach(chapterItems) { item in
                            switch item {
                            case .event(let ev):
                                eventRow(ev)
                                    .id("ch-\(chapter.id)-\(item.id)")
                            case .toolGroup(_, let calls):
                                GroupedToolTimelineCard(calls: calls, initiallyExpanded: false) { tapped in
                                    Haptics.light()
                                    inspectedToolCall = tapped
                                }
                                .id(item.id)
                            case .subagentOverview(_, let lanes):
                                SubagentOverviewCardView(lanes: lanes) { tapped in
                                    Haptics.light()
                                    inspectedSubagent = tapped
                                }
                                .id(item.id)
                            }
                        }
                    }
                }

                ForEach(cachedTimeline.items) { item in
                    switch item {
                    case .event(let ev):
                        eventRow(ev)
                            .id(item.id)
                    case .toolGroup(_, let calls):
                        GroupedToolTimelineCard(calls: calls, initiallyExpanded: startAtTop) { tapped in
                            Haptics.light()
                            inspectedToolCall = tapped
                        }
                        .id(item.id)
                    case .subagentOverview(_, let lanes):
                        SubagentOverviewCardView(lanes: lanes) { tapped in
                            Haptics.light()
                            inspectedSubagent = tapped
                        }
                        .id(item.id)
                    }
                }
            }

            // Dedicated child view isolates 60Hz streaming updates from historical rows
            StreamingTailView(
                store: store,
                botName: bot?.name ?? "Nous",
                botSeed: bot?.slug ?? session?.botId ?? "nous",
                modelLabel: session.map { shortModelLabel($0.model) },
                isPinnedToBottom: isPinnedToBottom,
                onScrollToBottom: {
                    requestScrollToBottom(proxy: proxy, animated: false)
                }
            )

            // Optimistic Offline Queued Mutation Bubbles (with clock icon, Cancel & 1-tap Retry)
            if !sessionPendingOfflineMutations.isEmpty {
                ForEach(sessionPendingOfflineMutations) { queued in
                    offlinePendingMutationBubble(queued)
                        .id("offline-queued-\(queued.id.uuidString)")
                }
            }

            // Legacy iOS 17 bottom anchor (iOS 18+ uses native ScrollPosition.scrollTo(edge: .bottom))
            if includeLegacyAnchor {
                Color.clear
                    .frame(height: 1)
                    .id("conversation-bottom-anchor")
                    .modifier(LegacyBottomPinFallbackModifier(isPinnedToBottom: $isPinnedToBottom))
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }

    private func requestScrollToBottom(proxy: ScrollViewProxy, animated: Bool) {
        heightBeforePrepend = nil
        offsetBeforePrepend = nil
        pendingPrependAnchorId = nil
        isPinnedToBottom = true

        if #available(iOS 18.0, *) {
            scrollToBottomCommand = ScrollToBottomCommand(animated: animated)
        } else {
            if animated {
                withAnimation(.easeOut(duration: 0.22)) {
                    proxy.scrollTo("conversation-bottom-anchor", anchor: .bottom)
                }
            } else {
                proxy.scrollTo("conversation-bottom-anchor", anchor: .bottom)
            }
        }
    }

    private func settleInitialScrollAfterHydration(proxy: ScrollViewProxy) {
        let targetSessionId = sessionId
        if highlightTurnIndex != nil {
            tryScrollToHighlightTurnIfNeeded(proxy: proxy)
            if !didScrollToHighlightTurn {
                Task { @MainActor in
                    await Task.yield()
                    guard sessionId == targetSessionId else { return }
                    hasSettledInitialScroll = true
                }
            }
            return
        }
        if startAtTop {
            Task { @MainActor in
                await Task.yield()
                try? await Task.sleep(for: .milliseconds(80))
                guard sessionId == targetSessionId else { return }
                hasSettledInitialScroll = true
            }
            return
        }

        requestScrollToBottom(proxy: proxy, animated: false)
        Task { @MainActor in
            await Task.yield()
            try? await Task.sleep(for: .milliseconds(60))
            guard sessionId == targetSessionId else { return }
            if isPinnedToBottom {
                requestScrollToBottom(proxy: proxy, animated: false)
            }
            try? await Task.sleep(for: .milliseconds(80))
            guard sessionId == targetSessionId else { return }
            hasSettledInitialScroll = true
        }
    }

    private func tryScrollToHighlightTurnIfNeeded(proxy: ScrollViewProxy) {
        guard let targetTurn = highlightTurnIndex, !didScrollToHighlightTurn else { return }
        // Prefer matching assistant_final or user_msg on the target turn
        let matchingEvents = store.activeSessionEvents.filter {
            $0.turnIndex == targetTurn && $0.isConversationalVisible && $0.payload["superseded"]?.boolValue != true
        }
        guard let targetEvent = matchingEvents.first(where: { $0.kind == "user_msg" || $0.kind == "assistant_final" })
            ?? matchingEvents.first else {
            return
        }
        didScrollToHighlightTurn = true
        highlightedEventId = targetEvent.id
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 120_000_000)
            withAnimation(.easeInOut(duration: 0.24)) {
                proxy.scrollTo("ev-\(targetEvent.id)", anchor: .center)
            }
            try? await Task.sleep(nanoseconds: 350_000_000)
            hasSettledInitialScroll = true
            try? await Task.sleep(nanoseconds: 2_200_000_000)
            if highlightedEventId == targetEvent.id {
                withAnimation(.easeOut(duration: 0.3)) {
                    highlightedEventId = nil
                }
            }
        }
    }

    private func triggerLoadEarlierHistory(proxy: ScrollViewProxy, isManualTap: Bool) {
        guard canLoadMoreHistory, !isLoadingMoreHistory else { return }
        if isManualTap { Haptics.light() }

        let anchorId: String? = {
            if let firstChapter = store.priorChapters.first {
                if let firstItem = cachedTimeline.priorChapterItems[firstChapter.id]?.first {
                    return firstItem.id.hasPrefix("ch-") ? firstItem.id : "ch-\(firstChapter.id)-\(firstItem.id)"
                }
                return "chapter-header-\(firstChapter.id)"
            }
            return cachedTimeline.items.first?.id
        }()
        pendingPrependAnchorId = anchorId

        Task { @MainActor in
            if let chapter = earliestChapterWithMore {
                await store.loadEarlierChapterEvents(chapterSessionId: chapter.id)
            } else if store.hasMoreSessionEvents {
                await store.loadEarlierSessionEvents(sessionId: sessionId)
            } else if store.nextPreviousChapterGeneration != nil {
                await store.loadPreviousRolloverChapter(for: sessionId)
            }

            // On iOS 17 fallback (without iOS 18 ScrollPosition contentHeight delta restore),
            // restore viewport anchor with animations disabled.
            if #unavailable(iOS 18.0), let anchorId {
                var txn = Transaction()
                txn.disablesAnimations = true
                withTransaction(txn) {
                    proxy.scrollTo(anchorId, anchor: .top)
                }
            }
            pendingPrependAnchorId = nil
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
                        hasSettledInitialScroll: hasSettledInitialScroll,
                        canLoadMore: canLoadMoreHistory,
                        isLoadingMore: isLoadingMoreHistory,
                        lastTriggerAt: $lastLegacyPaginateAt
                    ) {
                        triggerLoadEarlierHistory(proxy: proxy, isManualTap: false)
                    })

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
        .frame(maxWidth: .infinity)
        .padding(.vertical, 72)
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
        .frame(maxWidth: .infinity)
        .padding(.vertical, 64)
    }

    // MARK: - Streamlined 3-Item Sticky Compact Status Bar

    private func stickyStatusBar(_ s: SessionSummary) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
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
                    showModelSwitcher = true
                } label: {
                    HStack(spacing: 4) {
                        Text(shortModelLabel(s.model))
                            .font(.caption2.monospaced().weight(.medium))
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8, weight: .bold))
                    }
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(NousTheme.surfaceElevated, in: Capsule())
                }
                .buttonStyle(CalmPressButtonStyle())
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("conversation-model-pill")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(.bar)
            Divider().overlay(NousTheme.hairline)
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

                HStack(spacing: 2) {
                    Button {
                        stepFindMatch(delta: -1, proxy: proxy)
                    } label: {
                        Image(systemName: "chevron.up")
                            .font(.caption.weight(.bold))
                            .frame(width: 28, height: 28)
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
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(matches.isEmpty ? NousTheme.inkTertiary : NousTheme.inkPrimary)
                    .disabled(matches.isEmpty)
                    .accessibilityLabel(L10n.t("Next match", "下一个匹配"))
                    .accessibilityIdentifier("conversation-find-next")
                }

                Button(L10n.t("Done", "完成")) {
                    Haptics.light()
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isFindBarPresented = false
                    }
                    findQuery = ""
                    activeFindIndex = 0
                    isFindFieldFocused = false
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.accent)
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityIdentifier("conversation-find-close")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(NousTheme.surface)
            Divider().overlay(NousTheme.hairline)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-find-bar")
    }

    private func stepFindMatch(delta: Int, proxy: ScrollViewProxy) {
        let matches = cachedFindMatchIds
        guard !matches.isEmpty else { return }
        Haptics.selection()
        let nextIndex = (activeFindIndex + delta + matches.count) % matches.count
        activeFindIndex = nextIndex
        let targetId = matches[nextIndex]
        withAnimation(.easeInOut(duration: 0.22)) {
            proxy.scrollTo("ev-\(targetId)", anchor: .center)
        }
    }

    private func highlightedFindText(_ text: String, query: String) -> Text {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isFindBarPresented, !trimmed.isEmpty else {
            return Text(text)
        }
        var attr = AttributedString(text)
        var searchStart = text.startIndex
        while searchStart < text.endIndex,
              let range = text.range(of: trimmed, options: [.caseInsensitive, .diacriticInsensitive], range: searchStart..<text.endIndex) {
            if let attrRange = Range(range, in: attr) {
                attr[attrRange].backgroundColor = NousTheme.warn.opacity(0.28)
                attr[attrRange].foregroundColor = NousTheme.inkPrimary
                attr[attrRange].font = .body.weight(.semibold)
            }
            searchStart = range.upperBound
        }
        return Text(attr)
    }

    // MARK: - Unified Inset Floating Card Tray (Action Dock + Session Plan Bar)

    private func unifiedFloatingTray(maxExpandedHeight: CGFloat) -> some View {
        let hasDock = totalDockItems > 0
        let plan = session?.latestPlan
        let hasPlan = (plan?.entries.isEmpty == false)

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
                            isComposerFocused = false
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
                    HStack(spacing: 6) {
                        Button {
                            Haptics.selection()
                            actionDockIndex = (clampedIdx - 1 + totalDockItems) % totalDockItems
                        } label: {
                            Image(systemName: "chevron.left")
                                .font(.caption2.weight(.bold))
                                .padding(5)
                        }
                        Text("\(clampedIdx + 1)/\(totalDockItems)")
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                        Button {
                            Haptics.selection()
                            actionDockIndex = (clampedIdx + 1) % totalDockItems
                        } label: {
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.bold))
                                .padding(5)
                        }
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(NousTheme.inkPrimary)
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
                        isComposerFocused = false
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
                ScrollView {
                    VStack(alignment: .leading, spacing: 7) {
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
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                }
                .frame(maxHeight: maxExpandedHeight)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-plan-bar")
    }

    // MARK: - Event Row Renderer

    private var assistantHeader: some View {
        AssistantMessageHeaderView(
            botName: bot?.name ?? "Nous",
            botSeed: bot?.slug ?? session?.botId ?? "nous",
            modelLabel: session.map { shortModelLabel($0.model) }
        )
    }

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
                        MarkdownContentView(text: text, artifacts: event.artifacts, store: store, density: .compact)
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

    // MARK: - User / System Envelope / Channel Message Rendering

    @ViewBuilder
    private func userEventRow(
        _ event: SessionEvent,
        isFindMatch: Bool,
        isActiveFindMatch: Bool
    ) -> some View {
        let rawText = event.textContent ?? ""

        // 1. Hub-injected synthetic system turns -> ALWAYS full-width left-aligned SystemEventCardView
        if event.kind == "user_msg",
           !rawText.isEmpty,
           let envelope = SystemTurnEnvelopeParser.parse(rawText) {
            SystemEventCardView(
                envelope: envelope,
                turnIndex: event.turnIndex,
                createdAtMs: event.createdAt,
                store: store
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(
                        isActiveFindMatch ? NousTheme.accent : (isFindMatch ? NousTheme.warn.opacity(0.6) : Color.clear),
                        lineWidth: isActiveFindMatch ? 1.8 : 1
                    )
            )
        } else {
            // 2. Channel / Delegation / Human classification
            let parsed = ChannelMessageParser.parse(
                rawText,
                sessionSource: event.payload["source"]?.stringValue ?? session?.edgeKind,
                isDelegationSession: (session?.parentSessionId != nil || session?.edgeKind == "delegation")
            )
            let imageArts = event.artifacts.filter { $0.mime.lowercased().hasPrefix("image/") }

            switch parsed.source {
            case .channel, .delegation:
                ChannelOrDelegationMessageCard(
                    eventId: event.id,
                    parsed: parsed,
                    isSteer: event.kind == "user_steer",
                    imageArtifacts: imageArts,
                    store: store,
                    isFindMatch: isFindMatch,
                    isActiveFindMatch: isActiveFindMatch,
                    findQuery: isFindBarPresented ? findQuery : "",
                    onTapArtifact: { tapped in lightboxArtifact = tapped },
                    onSelectText: {
                        let sourceText = parsed.body.isEmpty ? rawText : parsed.body
                        guard !sourceText.isEmpty else { return }
                        selectableTextPayload = SelectableTextPayload(
                            title: L10n.t("Select Text", "选择文字"),
                            rawMarkdown: sourceText,
                            allowQuote: !isSessionReadOnly
                        )
                    },
                    onRollback: event.turnIndex > 0 ? {
                        pendingRollbackTarget = (max(0, event.turnIndex - 1), rawText)
                    } : nil
                )

            case .human:
                let copyText = parsed.body.isEmpty ? rawText : parsed.body
                HStack {
                    Spacer(minLength: 44)
                    VStack(alignment: .trailing, spacing: 5) {
                        if event.kind == "user_steer" {
                            Label(L10n.t("Mid-Turn Steer", "运行中插话"), systemImage: "arrow.triangle.turn.up.right.diamond")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.warn)
                        }

                        VStack(alignment: .leading, spacing: 8) {
                            if !imageArts.isEmpty {
                                ArtifactThumbnailStrip(artifacts: imageArts, store: store) { tapped in
                                    lightboxArtifact = tapped
                                }
                            }
                            if !parsed.body.isEmpty {
                                if isFindMatch && isFindBarPresented && !findQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    highlightedFindText(parsed.body, query: findQuery)
                                        .font(.body)
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .fixedSize(horizontal: false, vertical: true)
                                } else if parsed.hasMarkdownSyntax {
                                    MarkdownContentView(text: parsed.body, store: store, density: .compact)
                                        .equatable()
                                } else {
                                    Text(parsed.body)
                                        .font(.body)
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(
                            isActiveFindMatch ? NousTheme.accentSoft : NousTheme.surfaceElevated,
                            in: RoundedRectangle(cornerRadius: NousTheme.radiusBubble, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: NousTheme.radiusBubble, style: .continuous)
                                .strokeBorder(
                                    isActiveFindMatch
                                        ? NousTheme.accent
                                        : (isFindMatch ? NousTheme.warn.opacity(0.65) : NousTheme.hairline),
                                    lineWidth: isActiveFindMatch ? 1.8 : 1
                                )
                        )

                        if !copyText.isEmpty || event.turnIndex > 0 {
                            UserMessageFooterActions(
                                eventId: event.id,
                                copyText: copyText,
                                onSelectText: copyText.isEmpty ? nil : {
                                    selectableTextPayload = SelectableTextPayload(
                                        title: L10n.t("Select Text", "选择文字"),
                                        rawMarkdown: copyText,
                                        allowQuote: !isSessionReadOnly
                                    )
                                },
                                onRollback: event.turnIndex > 0 ? {
                                    pendingRollbackTarget = (max(0, event.turnIndex - 1), rawText)
                                } : nil
                            )
                        }
                    }
                }
            }
        }
    }

    // MARK: - Assistant Final (Thinking + Markdown + Quick-Reply Chips + Policy Rejections)

    @ViewBuilder
    private func assistantFinalEventRow(
        _ event: SessionEvent,
        matchIndex: Int?,
        isFindMatch: Bool,
        isActiveFindMatch: Bool
    ) -> some View {
        let rawText = event.textContent ?? ""
        let directives = AssistantDirectiveParser.parse(rawText)
        // Preserve inline <!-- OUTBOUND_DRAFT --> blocks for MarkdownContentView while stripping [OPTIONS: ...]
        let displayMarkdown = AssistantDirectiveParser.extractQuickReplyOptions(rawText).cleanedMarkdown
        let embeddedThinking = event.payload["thinkingText"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        let shouldShowEmbeddedThinking = (embeddedThinking?.isEmpty == false)
            && !cachedTimeline.turnsWithDedicatedThinking.contains(event.turnIndex)
        let policyRejections = event.payload["policyRejections"]?.arrayValue ?? []

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                assistantHeader
                if let idx = matchIndex {
                    Text("\(idx + 1)/\(cachedFindMatchIds.count)")
                        .font(.caption2.monospacedDigit().weight(.bold))
                        .foregroundStyle(isActiveFindMatch ? NousTheme.primaryButtonFg : NousTheme.warn)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            isActiveFindMatch ? NousTheme.primaryButtonBg : NousTheme.warn.opacity(0.15),
                            in: Capsule()
                        )
                }
            }

            if shouldShowEmbeddedThinking, let thinking = embeddedThinking {
                ThinkingDisclosureCard(text: thinking, isLive: false, initiallyExpanded: false)
            }

            if !displayMarkdown.isEmpty || !event.artifacts.isEmpty {
                MarkdownContentView(text: displayMarkdown, artifacts: event.artifacts, store: store)
                    .equatable()
            }

            if !policyRejections.isEmpty {
                PolicyRejectionDiagnosticPill(rejections: policyRejections)
            }

            if !directives.quickReplyOptions.isEmpty && !isSessionReadOnly {
                FlowPillLayout(spacing: 6) {
                    ForEach(directives.quickReplyOptions, id: \.self) { option in
                        Button {
                            guard !isSendingTurn else { return }
                            Haptics.medium()
                            isSendingTurn = true
                            Task {
                                _ = await store.sendTurnOrSteer(sessionId: sessionId, text: option)
                                isSendingTurn = false
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Text(option)
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(2)
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 10, weight: .bold))
                            }
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 7)
                            .background(NousTheme.accentSoft, in: Capsule())
                            .overlay(
                                Capsule()
                                    .strokeBorder(NousTheme.accent.opacity(0.28), lineWidth: 1)
                            )
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(isSendingTurn)
                    }
                }
                .padding(.top, 2)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("conversation-quick-replies")
            }
            if !rawText.isEmpty {
                AssistantMessageFooterActions(
                    eventId: event.id,
                    sanitizedReply: TranscriptExporter.sanitizeSecrets(rawText),
                    onSelectText: {
                        selectableTextPayload = SelectableTextPayload(
                            title: bot?.name ?? L10n.t("Select Text", "选择文字"),
                            rawMarkdown: displayMarkdown.isEmpty ? rawText : displayMarkdown,
                            allowQuote: !isSessionReadOnly
                        )
                    },
                    onShareReply: {
                        let sanitizedReply = TranscriptExporter.sanitizeSecrets(rawText)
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
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(isFindMatch || isActiveFindMatch ? 10 : 0)
        .background(
            (isFindMatch || isActiveFindMatch)
                ? AnyShapeStyle(isActiveFindMatch ? NousTheme.accentSoft : NousTheme.warn.opacity(0.06))
                : AnyShapeStyle(Color.clear),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(
                    isActiveFindMatch
                        ? NousTheme.accent
                        : (isFindMatch ? NousTheme.warn.opacity(0.5) : Color.clear),
                    lineWidth: isActiveFindMatch ? 1.5 : 1
                )
        )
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

        return VStack(alignment: .leading, spacing: 8) {
            if let partial = preservedPartial {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(NousTheme.warn)
                        Text(L10n.t("Partial output before error", "异常中断前已输出内容（部分回复）"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.warn)
                        Spacer()
                        Button {
                            UIPasteboard.general.string = partial
                            Haptics.light()
                        } label: {
                            Label(L10n.t("Copy", "复制"), systemImage: "doc.on.doc")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("copy-partial-text-button")
                    }

                    MarkdownContentView(text: partial, store: store, density: .compact)
                        .equatable()
                }
                .padding(11)
                .frame(maxWidth: .infinity, alignment: .leading)
                .calmCard(
                    cornerRadius: 12,
                    fill: NousTheme.warn.opacity(0.06),
                    border: NousTheme.warn.opacity(0.28)
                )
                .accessibilityIdentifier("error-partial-text-card")
            }

            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(NousTheme.danger)
                    Text(event.textContent ?? L10n.t("Turn error", "执行异常"))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }

                HStack {
                    Spacer()
                    Button {
                        guard !isRetryingFailedTurn else { return }
                        Haptics.medium()
                        isRetryingFailedTurn = true
                        Task {
                            _ = await store.retryFailedTurn(sessionId: sessionId, errorTurnIndex: event.turnIndex)
                            isRetryingFailedTurn = false
                        }
                    } label: {
                        HStack(spacing: 5) {
                            if isRetryingFailedTurn {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(NousTheme.danger)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption.weight(.semibold))
                            }
                            Text(L10n.t("Retry Last Turn", "重试上一轮"))
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(NousTheme.danger)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(NousTheme.danger.opacity(0.12), in: Capsule())
                        .overlay(
                            Capsule()
                                .strokeBorder(NousTheme.danger.opacity(0.32), lineWidth: 1)
                        )
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .disabled(isRetryingFailedTurn || (session?.isActiveTurn ?? false))
                    .accessibilityIdentifier(
                        event.id == cachedTimeline.latestErrorEventId
                            ? "retry-failed-turn-button"
                            : "retry-failed-turn-button-\(event.seq)"
                    )
                }
            }
            .padding(11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .calmCard(
                cornerRadius: 12,
                fill: NousTheme.danger.opacity(0.08),
                border: isActiveFindMatch ? NousTheme.accent : NousTheme.danger.opacity(0.28)
            )
        }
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
                            text: "Hard L2",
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
        let fromProv = event.payload["fromProvider"]?.stringValue
        let toProv = event.payload["toProvider"]?.stringValue
        let toModel = event.payload["toModel"]?.stringValue
        let reason = event.payload["reason"]?.stringValue ?? event.payload["errorMessage"]?.stringValue ?? event.payload["message"]?.stringValue
        let route: String = {
            if let fromProv, let toProv {
                return "\(fromProv) → \(toProv)\(toModel.map { " (\($0))" } ?? "")"
            }
            return toProv ?? toModel ?? ""
        }()
        let detail = [route, reason].compactMap { s -> String? in
            guard let s, !s.isEmpty else { return nil }
            return s
        }.joined(separator: " · ")

        return compactSystemPill(
            icon: "arrow.triangle.swap",
            tint: NousTheme.warn,
            title: L10n.t("Provider Failover", "模型通道自动切换"),
            detail: detail.isEmpty ? nil : detail
        )
    }

    private func cancelledPillRow(_ event: SessionEvent) -> some View {
        let reason = event.payload["reason"]?.stringValue ?? event.payload["message"]?.stringValue
        return compactSystemPill(
            icon: "stop.circle",
            tint: NousTheme.inkSecondary,
            title: L10n.t("Turn Cancelled", "本轮已中止"),
            detail: reason
        )
    }

    private func modelSwitchPillRow(_ event: SessionEvent) -> some View {
        let model = event.payload["model"]?.stringValue ?? ""
        let toProvider = event.payload["toProvider"]?.stringValue
        let effort = event.payload["effort"]?.stringValue
        var parts: [String] = []
        if !model.isEmpty { parts.append(model) }
        if let toProvider, !toProvider.isEmpty { parts.append(toProvider) }
        if let effort, !effort.isEmpty { parts.append(L10n.effortLevel(effort)) }

        return compactSystemPill(
            icon: "cpu",
            tint: NousTheme.accent,
            title: L10n.t("Model Switched", "已切换模型"),
            detail: parts.isEmpty ? nil : parts.joined(separator: " · ")
        )
    }

    private func compactSystemPill(icon: String, tint: Color, title: String, detail: String?) -> some View {
        HStack(alignment: .center, spacing: 7) {
            Image(systemName: icon)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
                .fixedSize(horizontal: true, vertical: false)
            if let detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .calmCard(cornerRadius: 10, fill: tint.opacity(0.07), border: tint.opacity(0.20))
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

    // MARK: - Voice Error Toast, Hold-to-Speak HUD & Confirm Bar

    private func voiceErrorBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "mic.slash.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.danger)
            Text(message)
                .font(.caption)
                .foregroundStyle(NousTheme.danger)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button {
                voiceErrorToast = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .calmCard(cornerRadius: 12, fill: NousTheme.danger.opacity(0.08), border: NousTheme.danger.opacity(0.28))
        .padding(.horizontal, 12)
        .padding(.bottom, 4)
    }

    private var holdToSpeakHUD: some View {
        VStack(spacing: 8) {
            HStack(spacing: 10) {
                Circle()
                    .fill(isCancellingVoiceDrag ? NousTheme.inkTertiary : NousTheme.danger)
                    .frame(width: 9, height: 9)
                Text(
                    isCancellingVoiceDrag
                        ? L10n.t("Release to cancel", "松开手指取消录音")
                        : L10n.t("Listening… slide up to cancel", "正在聆听… 上滑取消")
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(isCancellingVoiceDrag ? NousTheme.danger : NousTheme.inkPrimary)
                Spacer()
                if let started = voiceHoldStartedAt {
                    TimelineView(.periodic(from: .now, by: 0.2)) { ctx in
                        let secs = max(0, Int(ctx.date.timeIntervalSince(started)))
                        Text(String(format: "0:%02d", secs))
                            .font(.caption.monospacedDigit().weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
            }
            AudioWaveformView(level: voiceDispatcher.audioLevel, isListening: voiceDispatcher.isListening)
                .frame(height: 30)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .calmCard(
            cornerRadius: 14,
            fill: NousTheme.surface,
            border: isCancellingVoiceDrag ? NousTheme.danger.opacity(0.45) : NousTheme.accent.opacity(0.35)
        )
        .padding(.horizontal, 12)
        .padding(.bottom, 4)
    }

    private var voiceConfirmBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "waveform")
                .foregroundStyle(NousTheme.accent)
            TextField(L10n.t("Review voice transcript…", "核对语音转写内容…"), text: $voiceConfirmText)
                .textFieldStyle(.roundedBorder)
                .font(.subheadline)
            Button(L10n.t("Send", "发送")) {
                let text = voiceConfirmText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty, !isSendingTurn else { return }
                Haptics.medium()
                isSendingTurn = true
                Task {
                    let ok = await store.sendTurnOrSteer(sessionId: sessionId, text: text)
                    isSendingTurn = false
                    if ok {
                        showVoiceConfirmBar = false
                        voiceConfirmText = ""
                    } else {
                        Haptics.error()
                    }
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(NousTheme.primaryButtonBg)
            .controlSize(.small)
            .disabled(isSendingTurn)

            Button {
                showVoiceConfirmBar = false
                voiceConfirmText = ""
            } label: {
                Image(systemName: "xmark")
                    .foregroundStyle(NousTheme.inkSecondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(NousTheme.accentSoft)
    }

    // MARK: - Archived / Closed Banner & Composer Bar

    private var archivedComposerBanner: some View {
        let isArchived = session?.archived == true
        return HStack(spacing: 10) {
            Image(systemName: isArchived ? "archivebox.fill" : "lock.fill")
                .font(.subheadline)
                .foregroundStyle(NousTheme.inkTertiary)
            Text(
                isArchived
                    ? L10n.t("This session is archived and read-only.", "该会话已归档，当前为只读状态。")
                    : L10n.t("This session is closed and read-only.", "该会话已关闭，当前为只读状态。")
            )
            .font(.footnote)
            .foregroundStyle(NousTheme.inkSecondary)
            Spacer(minLength: 4)
            if isArchived {
                Button {
                    Haptics.medium()
                    Task { await store.updateSession(sessionId: sessionId, archived: false) }
                } label: {
                    Text(L10n.t("Unarchive", "恢复会话"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(NousTheme.accentSoft, in: Capsule())
                }
                .buttonStyle(CalmPressButtonStyle())
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(.bar)
        .overlay(alignment: .top) { Divider().overlay(NousTheme.hairline) }
        .accessibilityIdentifier("conversation-archived-banner")
    }

    private var composerBar: some View {
        let isRunning = session?.isActiveTurn ?? false
        let uploading = isUploadingAttachment
        let caps = nativeCapabilities
        let inlineSuggestions = inlineSlashSuggestions
        let hasSlashAccent = isPlanMode || activeNativeCommand != nil

        return VStack(spacing: 6) {
            // Compact Offline Mutation Outbox Strip above composer ("离线队列 · N 条待发")
            if !sessionPendingOfflineMutations.isEmpty {
                offlineOutboxStrip(count: sessionPendingOfflineMutations.count)
            }

            // Lightweight Inline `/` Slash Suggestion Bar when typing a slash command or template
            if !inlineSuggestions.isEmpty {
                VStack(spacing: 0) {
                    ForEach(Array(inlineSuggestions.enumerated()), id: \.element.id) { index, suggestion in
                        inlineSlashSuggestionRow(suggestion, isRunning: isRunning)
                        if index + 1 < inlineSuggestions.count {
                            Divider().overlay(NousTheme.hairline).padding(.leading, 12)
                        }
                    }
                }
                .calmCard(cornerRadius: 12, fill: NousTheme.surfaceElevated, border: NousTheme.hairline)
                .padding(.horizontal, 12)
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("conversation-inline-slash-suggestions")
            }

            // Slim Compaction / Plan Mode / Active Goal Status Banner above composer
            if isCompacting {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(NousTheme.accent)
                    Text(L10n.t("Compacting context in-place…", "底层正在原地压缩上下文…"))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(NousTheme.accent.opacity(0.1))
                .accessibilityIdentifier("conversation-compacting-banner")
            } else if isPlanMode {
                HStack(spacing: 8) {
                    Image(systemName: "ruler")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                    Text(L10n.t(
                        "Plan mode active · Read-only design first",
                        "Plan 模式已开启 · 先输出方案，不直接改文件"
                    ))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)
                    Spacer(minLength: 4)
                    Button {
                        togglePlanMode()
                    } label: {
                        Text(L10n.t("Exit Plan", "退出 Plan"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .disabled(isSwitchingMode)
                    .accessibilityIdentifier("conversation-exit-plan-button")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(NousTheme.accent.opacity(0.09))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("conversation-plan-mode-banner")
            } else if let goal = caps?.goalState, goal.isActiveOrPaused {
                HStack(spacing: 6) {
                    Image(systemName: "target")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.ok)
                    Text(
                        L10n.t(
                            "Goal: \(goal.objective)",
                            "Goal 运行中：\(goal.objective)"
                        )
                    )
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(NousTheme.ok.opacity(0.09))
                .accessibilityIdentifier("conversation-goal-banner")
            }

            // Highlighted Removable Native Command Prefix Pill (`[ /goal × ]`)
            if let cmd = activeNativeCommand {
                HStack(spacing: 6) {
                    HStack(spacing: 5) {
                        Image(systemName: "bolt.fill")
                            .font(.system(size: 10, weight: .semibold))
                        Text("/\(cmd.name)")
                            .font(.caption.monospaced().weight(.semibold))
                        Button {
                            Haptics.light()
                            activeNativeCommand = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Remove /\(cmd.name)", "移除 /\(cmd.name)"))
                        .accessibilityIdentifier("conversation-native-cmd-dismiss")
                    }
                    .foregroundStyle(NousTheme.accent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(NousTheme.accentSoft, in: Capsule())
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("conversation-native-cmd-pill")

                    if let hint = cmd.inputHint, !hint.isEmpty {
                        Text(hint)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }
                    Spacer()
                }
                .padding(.horizontal, 14)
            }

            // Downsampled Image Thumbnail Preview Chips with 32x32pt delete hit targets
            if !pendingAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) {
                        ForEach(pendingAttachments) { item in
                            ZStack(alignment: .topTrailing) {
                                #if canImport(UIKit)
                                if let thumb = item.thumbnail {
                                    Image(uiImage: thumb)
                                        .resizable()
                                        .scaledToFill()
                                        .frame(width: 56, height: 56)
                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                } else {
                                    attachmentFallbackThumb
                                }
                                #else
                                attachmentFallbackThumb
                                #endif
                                Button {
                                    Haptics.light()
                                    pendingAttachments.removeAll(where: { $0.id == item.id })
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.caption)
                                        .symbolRenderingMode(.palette)
                                        .foregroundStyle(.white, Color.black.opacity(0.78))
                                        .frame(width: 32, height: 32)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .offset(x: 10, y: -10)
                                .accessibilityLabel(L10n.t("Remove attachment", "移除附件"))
                            }
                            .padding(.top, 8)
                            .padding(.trailing, 8)
                        }
                    }
                    .padding(.horizontal, 14)
                }
            }

            // Spacious 2-Row Rounded Floating Card Composer
            VStack(spacing: 2) {
                // Row 1: Full-width multi-line TextField (~345pt+ usable width on 393pt iPhone)
                TextField(
                    activeNativeCommand.map { cmd in
                        if let hint = cmd.inputHint, !hint.isEmpty {
                            return hint
                        }
                        return L10n.t("Arguments for /\(cmd.name)…", "输入 /\(cmd.name) 参数…")
                    } ?? (isRunning
                        ? L10n.t("Steer running turn…", "运行中实时插话…")
                        : L10n.t("Message agent…", "发送指令给智能体…")),
                    text: $composerText,
                    axis: .vertical
                )
                .lineLimit(1...6)
                .focused($isComposerFocused)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.top, 11)
                .padding(.bottom, 5)
                .accessibilityIdentifier("conversation-composer-input")

                // Row 2: Compact ~34pt action bar ([+] [/] on left; [Stop] + [Mic/Send] on right)
                HStack(alignment: .center, spacing: 6) {
                    PhotosPicker(selection: $selectedPhotoItem, matching: .images) {
                        Group {
                            if uploading {
                                ProgressView()
                                    .controlSize(.small)
                            } else {
                                Image(systemName: "plus")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                        }
                        .frame(width: 32, height: 32)
                        .background(NousTheme.surfaceSubtle, in: Circle())
                        .frame(width: 34, height: 34)
                        .contentShape(Rectangle())
                    }
                    .disabled(uploading)
                    .accessibilityLabel(L10n.t("Attach image", "添加图片附件"))
                    .accessibilityIdentifier("conversation-attach-button")

                    Button {
                        Haptics.light()
                        initialTemplateForSlashSheet = nil
                        showNativeSlashSheet = true
                    } label: {
                        ZStack(alignment: .topTrailing) {
                            Text("/")
                                .font(.subheadline.monospaced().weight(.bold))
                                .foregroundStyle(hasSlashAccent ? NousTheme.accent : NousTheme.inkSecondary)
                                .frame(width: 32, height: 32)
                                .background(
                                    hasSlashAccent ? NousTheme.accentSoft : NousTheme.surfaceSubtle,
                                    in: Circle()
                                )
                                .overlay(
                                    Circle().strokeBorder(
                                        hasSlashAccent ? NousTheme.accent.opacity(0.45) : Color.clear,
                                        lineWidth: 1
                                    )
                                )

                            if hasSlashAccent {
                                Circle()
                                    .fill(NousTheme.accent)
                                    .frame(width: 7, height: 7)
                                    .offset(x: 1, y: -1)
                            }
                        }
                        .frame(width: 34, height: 34)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityLabel(L10n.t("Slash commands & templates", "斜杠指令与模板"))
                    .accessibilityIdentifier("conversation-slash-button")

                    Spacer(minLength: 8)

                    // Dedicated Stop button ALWAYS accessible during a running turn
                    if isRunning {
                        Button {
                            Haptics.warning()
                            Task { await store.cancelSession(sessionId) }
                        } label: {
                            Image(systemName: "stop.circle.fill")
                                .resizable()
                                .scaledToFit()
                                .frame(width: 32, height: 32)
                                .foregroundStyle(NousTheme.dangerButtonFill)
                                .frame(width: 36, height: 34)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .accessibilityLabel(L10n.t("Cancel Turn", "中止当前任务"))
                        .accessibilityIdentifier("conversation-cancel-button")
                        .keyboardShortcut(".", modifiers: .command)
                    }

                    // Right-thumb action: Send/Steer when draft exists, or Hold-to-Speak Voice (even while running!)
                    if hasDraftContent {
                        Button {
                            submitComposerDraft()
                        } label: {
                            Group {
                                if isSendingTurn {
                                    ProgressView()
                                        .tint(NousTheme.accent)
                                        .frame(width: 32, height: 32)
                                } else {
                                    Image(systemName: isRunning ? "arrow.triangle.turn.up.right.circle.fill" : "arrow.up.circle.fill")
                                        .resizable()
                                        .scaledToFit()
                                        .frame(width: 32, height: 32)
                                        .foregroundStyle(NousTheme.primaryButtonBg)
                                }
                            }
                            .frame(width: 36, height: 34)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(isSendingTurn)
                        .accessibilityLabel(isRunning ? L10n.t("Steer", "插话") : L10n.t("Send", "发送"))
                        .accessibilityIdentifier("conversation-send-button")
                    } else {
                        Image(systemName: isHoldingVoice ? "waveform.circle.fill" : "mic.circle.fill")
                            .resizable()
                            .scaledToFit()
                            .frame(width: 32, height: 32)
                            .foregroundStyle(
                                isHoldingVoice
                                    ? (isCancellingVoiceDrag ? NousTheme.inkTertiary : NousTheme.dangerButtonFill)
                                    : NousTheme.accent
                            )
                            .frame(width: 36, height: 34)
                            .contentShape(Rectangle())
                            .gesture(
                                DragGesture(minimumDistance: 0)
                                    .onChanged { value in
                                        handleVoiceDragChanged(translationHeight: value.translation.height)
                                    }
                                    .onEnded { _ in
                                        handleVoiceDragEnded()
                                    }
                            )
                            .accessibilityLabel(
                                isHoldingVoice
                                    ? L10n.t("Stop speaking", "结束语音输入")
                                    : L10n.t("Hold to speak", "按住说话")
                            )
                            .accessibilityHint(L10n.t(
                                "Hold to speak, or activate with VoiceOver to toggle dictation",
                                "按住说话，旁白用户可直接双击开始或结束语音输入"
                            ))
                            .accessibilityAddTraits(.isButton)
                            .accessibilityAction {
                                toggleVoiceHoldForAccessibility()
                            }
                            .accessibilityIdentifier("conversation-voice-hold-button")
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 7)
            }
            .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .strokeBorder(
                        isPlanMode ? NousTheme.accent.opacity(0.65) : NousTheme.strongHairline,
                        lineWidth: isPlanMode ? 1.5 : 1
                    )
            )
            .shadow(color: Color.black.opacity(0.06), radius: 8, y: 2)
            .padding(.horizontal, 12)
            .padding(.top, 4)
            .padding(.bottom, 8)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("conversation-composer-card")
        }
        .background(NousTheme.canvas)
        .overlay(alignment: .top) { Divider().overlay(NousTheme.hairline) }
    }

    @ViewBuilder
    private func inlineSlashSuggestionRow(_ suggestion: UnifiedSlashSuggestion, isRunning: Bool) -> some View {
        switch suggestion {
        case .planMode(let active):
            Button {
                composerText = ""
                togglePlanMode()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "ruler")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                    Text("/plan")
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                    Text(L10n.t("Toggle Plan mode", "切换 Plan 模式"))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(active ? L10n.t("ON", "已开启") : L10n.t("OFF", "已关闭"))
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(active ? NousTheme.accent : NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(active ? NousTheme.accentSoft : NousTheme.surfaceSubtle, in: Capsule())
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isSwitchingMode)
            .accessibilityIdentifier("conversation-inline-slash-plan")

        case .nativeCommand(let cmd):
            let isCompactCmd = cmd.name.lowercased() == "compact" || cmd.semanticTags.contains("compact")
            let disabled = isCompactCmd && (isRunning || isCompacting)
            Button {
                guard !disabled else { return }
                composerText = ""
                handleNativeSlashCommandSelection(cmd, deferPresentation: false)
            } label: {
                HStack(spacing: 8) {
                    Text("/\(cmd.name)")
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(disabled ? NousTheme.inkTertiary : NousTheme.accent)
                    if !cmd.description.isEmpty {
                        Text(cmd.description)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if let hint = cmd.inputHint, !hint.isEmpty {
                        Text(hint)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(disabled)
            .accessibilityIdentifier("conversation-inline-slash-\(cmd.name)")

        case .promptTemplate(let tpl):
            Button {
                composerText = ""
                handleInlinePromptTemplateSelection(tpl)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "text.badge.plus")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.delegation)
                    Text("/\(tpl.slug)")
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(tpl.title)
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(L10n.t("Template", "模板"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.delegation)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(NousTheme.delegation.opacity(0.14), in: Capsule())
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("conversation-inline-slash-template-\(tpl.slug)")
        }
    }

    private var attachmentFallbackThumb: some View {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(NousTheme.surfaceSubtle)
            .frame(width: 56, height: 56)
            .overlay(Image(systemName: "photo").foregroundStyle(NousTheme.inkSecondary))
    }

    // MARK: - Offline Outbox Status Strip & Optimistic Queued Bubbles

    private func offlineOutboxStrip(count: Int) -> some View {
        let isOnline = store.connectionStatus.badge != .offline && store.connectionStatus.badge != .connecting
        let flushing = store.isFlushingOfflineOutbox
        return HStack(spacing: 8) {
            if flushing {
                ProgressView()
                    .controlSize(.mini)
                    .tint(NousTheme.warn)
            } else {
                Image(systemName: "clock.arrow.circlepath")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.warn)
            }
            Text(
                flushing
                    ? L10n.t("Syncing offline queue…", "正在发送离线队列…")
                    : L10n.t(
                        "Offline Queue · \(count) pending",
                        "离线队列 · \(count) 条待发"
                    )
            )
            .font(.caption.weight(.semibold))
            .foregroundStyle(NousTheme.inkPrimary)
            .lineLimit(1)

            Spacer(minLength: 4)

            Button {
                Haptics.light()
                Task { await store.retryOfflineOutboxNow() }
            } label: {
                Text(
                    isOnline
                        ? L10n.t("Retry Now", "立即重试")
                        : L10n.t("Reconnect", "尝试重连")
                )
                .font(.caption2.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(NousTheme.surfaceElevated, in: Capsule())
                .overlay(Capsule().strokeBorder(NousTheme.hairline, lineWidth: 1))
            }
            .buttonStyle(CalmPressButtonStyle())
            .disabled(flushing)
            .accessibilityIdentifier("conversation-offline-outbox-retry-button")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(NousTheme.warn.opacity(0.12))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-offline-outbox-strip")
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

    // MARK: - Composer Submission, Native Slash Commands & Voice Lifecycle Helpers

    private func togglePlanMode(preferredTargetModeId: String? = nil) {
        guard !isSwitchingMode else { return }
        let targetId: String?
        if let caps = nativeCapabilities {
            if caps.isPlanMode {
                targetId = caps.togglePlanTargetModeId
            } else if let pref = preferredTargetModeId, !pref.isEmpty {
                targetId = pref
            } else {
                targetId = caps.togglePlanTargetModeId
            }
        } else {
            targetId = preferredTargetModeId
        }
        guard let resolvedModeId = targetId, !resolvedModeId.isEmpty else { return }
        Haptics.selection()
        isSwitchingMode = true
        Task {
            _ = await store.setSessionMode(sessionId: sessionId, modeId: resolvedModeId)
            isSwitchingMode = false
        }
    }

    private var inlineSlashSuggestions: [UnifiedSlashSuggestion] {
        UnifiedSlashHubHelper.inlineSuggestions(
            composerText: composerText,
            hasActiveNativeCommand: activeNativeCommand != nil,
            capabilities: nativeCapabilities,
            templates: store.promptTemplates,
            limit: 8
        )
    }

    private func handleInlinePromptTemplateSelection(_ summary: PromptTemplateSummary) {
        Haptics.selection()
        if let detail = summary.toDetail(), detail.resolvedVariables.isEmpty {
            Haptics.success()
            composerText = PromptTemplateInterpolator.insertIntoDraft(
                existingDraft: composerText,
                renderedPrompt: detail.body
            )
            isComposerFocused = true
            return
        }
        initialTemplateForSlashSheet = summary
        showNativeSlashSheet = true
    }

    private func executePendingSlashSheetAction() {
        guard let action = pendingSlashSheetAction else { return }
        pendingSlashSheetAction = nil
        presentSlashAction(action)
    }

    private func presentSlashAction(_ action: PendingSlashSheetAction) {
        switch action {
        case .modelSwitcher:
            showModelSwitcher = true
        case .newSession:
            showNewSessionSheet = true
        case .renameSession:
            renameSessionDraft = session?.title ?? ""
            showRenameSessionAlert = true
        }
    }

    private func handleNativeSlashCommandSelection(
        _ cmd: ProviderSlashCommand,
        deferPresentation: Bool = false
    ) {
        switch cmd.action {
        case .modeToggle:
            togglePlanMode(preferredTargetModeId: cmd.targetModeId)
        case .immediate:
            let lower = cmd.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if lower == "compact" || cmd.semanticTags.contains("compact") {
                Haptics.medium()
                Task {
                    _ = await store.triggerSessionCompact(sessionId: sessionId)
                }
            } else {
                Haptics.medium()
                Task {
                    _ = await store.sendTurnOrSteer(sessionId: sessionId, text: "/\(cmd.name)")
                }
            }
        case .nousRemap:
            let target = (cmd.remapTarget ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let lowerName = cmd.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let action: PendingSlashSheetAction?
            if target == "/model" || target == "/effort" || lowerName == "model" || lowerName == "effort" {
                action = .modelSwitcher
            } else if target == "/new" || target == "/clear" || lowerName == "new" || lowerName == "clear" {
                action = .newSession
            } else if target == "/rename" || lowerName == "rename" {
                action = .renameSession
            } else {
                action = nil
            }
            if let action {
                Haptics.selection()
                if deferPresentation {
                    pendingSlashSheetAction = action
                } else {
                    presentSlashAction(action)
                }
            }
        case .promptPrefix:
            Haptics.selection()
            activeNativeCommand = cmd
            isComposerFocused = true
        case .blocked:
            break
        }
    }

    private func submitComposerDraft() {
        let rawText = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefixCmd = activeNativeCommand
        let text: String
        if let prefixCmd {
            let cleanName = prefixCmd.name.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
            text = rawText.isEmpty ? "/\(cleanName)" : "/\(cleanName) \(rawText)"
        } else {
            text = rawText
        }
        let refs = pendingAttachments.map(\.ref)
        guard (!text.isEmpty || !refs.isEmpty), !isSendingTurn else { return }

        Haptics.medium()
        isSendingTurn = true
        let payloadText = text.isEmpty ? "[Attached image]" : text
        Task {
            let ok = await store.sendTurnOrSteer(
                sessionId: sessionId,
                text: payloadText,
                artifacts: refs
            )
            isSendingTurn = false
            if ok {
                composerText = ""
                activeNativeCommand = nil
                pendingAttachments = []
            } else {
                // Preserve unsent draft and attachments on failure!
                Haptics.error()
            }
        }
    }

    private func handleVoiceDragChanged(translationHeight: CGFloat) {
        if !isHoldingVoice && voiceHoldDelayTask == nil {
            voiceErrorToast = nil
            voiceHoldDelayTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: 150_000_000)
                guard !Task.isCancelled else { return }
                Haptics.medium()
                isHoldingVoice = true
                isCancellingVoiceDrag = false
                voiceHoldStartedAt = Date()
                await voiceDispatcher.startListening(
                    bots: store.snapshot.bots,
                    projects: store.snapshot.projects,
                    preferredBot: bot
                )
            }
        }

        if isHoldingVoice {
            let nextCancel = translationHeight < -60
            if nextCancel != isCancellingVoiceDrag {
                Haptics.selection()
                isCancellingVoiceDrag = nextCancel
            }
        }
    }

    private func handleVoiceDragEnded() {
        voiceHoldDelayTask?.cancel()
        voiceHoldDelayTask = nil

        guard isHoldingVoice else {
            return
        }

        let cancelled = isCancellingVoiceDrag
        isHoldingVoice = false
        isCancellingVoiceDrag = false
        voiceHoldStartedAt = nil

        if cancelled {
            Haptics.warning()
            voiceDispatcher.cancel()
            return
        }

        Haptics.light()
        Task {
            let routed = await voiceDispatcher.stopListeningAndFinalize()
            let spoken = routed?.prompt.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !spoken.isEmpty else { return }
            if store.voiceReleaseToSend {
                let ok = await store.sendTurnOrSteer(sessionId: sessionId, text: spoken)
                if !ok {
                    voiceConfirmText = spoken
                    showVoiceConfirmBar = true
                }
            } else {
                voiceConfirmText = spoken
                showVoiceConfirmBar = true
            }
        }
    }

    private func cancelActiveVoiceHold() {
        voiceHoldDelayTask?.cancel()
        voiceHoldDelayTask = nil
        if isHoldingVoice || voiceDispatcher.isListening {
            isHoldingVoice = false
            isCancellingVoiceDrag = false
            voiceHoldStartedAt = nil
            voiceDispatcher.cancel()
        }
    }

    /// VoiceOver-accessible toggle fallback for the Hold-to-Speak mic button.
    private func toggleVoiceHoldForAccessibility() {
        if isHoldingVoice || voiceDispatcher.isListening {
            isCancellingVoiceDrag = false
            handleVoiceDragEnded()
            return
        }
        voiceErrorToast = nil
        Haptics.medium()
        isHoldingVoice = true
        isCancellingVoiceDrag = false
        voiceHoldStartedAt = Date()
        Task {
            await voiceDispatcher.startListening(
                bots: store.snapshot.bots,
                projects: store.snapshot.projects,
                preferredBot: bot
            )
        }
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

    // MARK: - 48MP Memory-Safe ImageIO Photo Downsampling & Upload

    private func uploadPickedPhoto(_ item: PhotosPickerItem) async {
        isUploadingAttachment = true
        defer { isUploadingAttachment = false }
        guard let rawData = try? await item.loadTransferable(type: Data.self), !rawData.isEmpty else { return }

        // Offload decoding & thumbnail generation off MainActor via ImageIO (prevents 48MP ~192MB OOM)
        let processed = await Task.detached(priority: .userInitiated) {
            Self.downsamplePhotoWithImageIO(rawData: rawData)
        }.value

        do {
            let uploaded = try await store.uploadAttachment(
                data: processed.uploadData,
                mimeType: processed.mimeType,
                sessionId: sessionId,
                filename: "photo-\(Int(Date().timeIntervalSince1970)).\(processed.fileExtension)"
            )
            #if canImport(UIKit)
            let thumbImage = processed.thumbnailCGImage.map { UIImage(cgImage: $0) }
            pendingAttachments.append(PendingPhotoAttachment(id: uploaded.id, ref: uploaded, thumbnail: thumbImage))
            #else
            pendingAttachments.append(PendingPhotoAttachment(id: uploaded.id, ref: uploaded))
            #endif
            Haptics.success()
        } catch {
            Haptics.error()
        }
    }

    private nonisolated static func downsamplePhotoWithImageIO(rawData: Data) -> DownsampledPhotoPayload {
        guard let source = CGImageSourceCreateWithData(rawData as CFData, nil) else {
            return DownsampledPhotoPayload(
                uploadData: rawData,
                mimeType: detectImageMime(from: rawData),
                fileExtension: "jpg",
                thumbnailCGImage: nil
            )
        }

        let thumbOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 168,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        let thumbCG = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary)

        let uploadOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 2048,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        if let uploadCG = CGImageSourceCreateThumbnailAtIndex(source, 0, uploadOptions as CFDictionary),
           let jpegData = encodeCGImageToJPEG(uploadCG, quality: 0.82) {
            return DownsampledPhotoPayload(
                uploadData: jpegData,
                mimeType: "image/jpeg",
                fileExtension: "jpg",
                thumbnailCGImage: thumbCG
            )
        }

        let mime = detectImageMime(from: rawData)
        let ext: String = switch mime {
        case "image/png": "png"
        case "image/webp": "webp"
        default: "jpg"
        }
        return DownsampledPhotoPayload(
            uploadData: rawData,
            mimeType: mime,
            fileExtension: ext,
            thumbnailCGImage: thumbCG
        )
    }

    private nonisolated static func encodeCGImageToJPEG(_ cgImage: CGImage, quality: CGFloat) -> Data? {
        #if canImport(UIKit)
        return UIImage(cgImage: cgImage).jpegData(compressionQuality: quality)
        #else
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
            return nil
        }
        let props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
        CGImageDestinationAddImage(dest, cgImage, props as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
        #endif
    }

    private nonisolated static func detectImageMime(from data: Data) -> String {
        guard data.count >= 12 else { return "image/jpeg" }
        let bytes = [UInt8](data.prefix(12))
        if bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47 {
            return "image/png"
        }
        if bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
            return "image/jpeg"
        }
        if bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x46
            && bytes[8] == 0x57 && bytes[9] == 0x45 && bytes[10] == 0x42 && bytes[11] == 0x50 {
            return "image/webp"
        }
        return "image/jpeg"
    }

    /// Caps model label cleanly to 14 characters for the streamlined sticky status bar.
    private func shortModelLabel(_ model: String) -> String {
        if model.count <= 14 { return model }
        return String(model.prefix(13)) + "…"
    }
}

// MARK: - Dedicated Assistant Header & Isolated 60fps Streaming Tail View

private struct AssistantMessageHeaderView: View {
    let botName: String
    let botSeed: String
    let modelLabel: String?

    var body: some View {
        HStack(spacing: 7) {
            BotMonogramAvatar(name: botName, seed: botSeed, size: 22)
            Text(botName)
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)
            if let modelLabel, !modelLabel.isEmpty {
                Text(modelLabel)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
    }
}

/// Isolated child view reading `store.streamingText` and `store.streamingThinking` so 60Hz live
/// delta updates NEVER re-evaluate historical `ForEach(timelineItems)` rows in the parent view.
private struct StreamingTailView: View {
    @Bindable var store: MultiHubStore
    let botName: String
    let botSeed: String
    let modelLabel: String?
    let isPinnedToBottom: Bool
    let onScrollToBottom: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !store.streamingThinking.isEmpty {
                ThinkingDisclosureCard(
                    text: store.streamingThinking,
                    isLive: true,
                    initiallyExpanded: true
                )
                .id("streaming-thinking")
            }

            if !store.streamingText.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    AssistantMessageHeaderView(
                        botName: botName,
                        botSeed: botSeed,
                        modelLabel: modelLabel
                    )
                    MarkdownContentView(
                        text: store.streamingText,
                        artifacts: [],
                        store: store,
                        isStreaming: true
                    )
                    .equatable()
                }
                .id("streaming-tail")
            }
        }
        .onChange(of: store.streamingText) { _, newText in
            if !newText.isEmpty && isPinnedToBottom {
                onScrollToBottom()
            }
        }
        .onChange(of: store.streamingThinking) { _, newThinking in
            if !newThinking.isEmpty && isPinnedToBottom {
                onScrollToBottom()
            }
        }
    }
}

// MARK: - Channel & Delegation Message Card (Collapsible Quotes, Bridge Notes & >8-Line Collapse)

private struct ChannelOrDelegationMessageCard: View {
    let eventId: String
    let parsed: ParsedUserMessage
    let isSteer: Bool
    let imageArtifacts: [ArtifactRef]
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
                HStack(spacing: 10) {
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
                                    .font(.system(size: 11, weight: .semibold))
                                Text(didCopy ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"))
                                    .font(.caption2.weight(.medium))
                            }
                            .foregroundStyle(didCopy ? NousTheme.ok : NousTheme.inkTertiary)
                            .padding(.vertical, 3)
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
                                    .font(.system(size: 11, weight: .semibold))
                                Text(L10n.t("Select Text", "选择文字"))
                                    .font(.caption2.weight(.medium))
                            }
                            .foregroundStyle(NousTheme.inkTertiary)
                            .padding(.vertical, 3)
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
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(NousTheme.inkTertiary)
                                .frame(width: 26, height: 22)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel(L10n.t("More actions", "更多操作"))
                        .accessibilityIdentifier("channel-action-more-\(eventId)")
                    }

                    Spacer(minLength: 0)
                }
                .padding(.top, 2)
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

private struct PolicyRejectionDiagnosticPill: View {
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

// MARK: - Collapsible Thinking Disclosure Card

private struct ThinkingDisclosureCard: View {
    let text: String
    let isLive: Bool
    @State private var isExpanded: Bool

    init(text: String, isLive: Bool, initiallyExpanded: Bool) {
        self.text = text
        self.isLive = isLive
        self._isExpanded = State(initialValue: initiallyExpanded)
    }

    var body: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            Text(text)
                .font(.caption)
                .foregroundStyle(NousTheme.inkSecondary)
                .lineSpacing(2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 6)
                .fixedSize(horizontal: false, vertical: true)
        } label: {
            HStack(spacing: 6) {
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
            }
        }
        .tint(NousTheme.inkTertiary)
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-thinking-card")
    }
}

// MARK: - Grouped Collapsible Tool Timeline Card

private struct GroupedToolTimelineCard: View {
    let calls: [PairedToolCall]
    let onInspect: (PairedToolCall) -> Void

    @State private var isExpanded: Bool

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

    private var hasError: Bool {
        calls.contains(where: { $0.isError })
    }

    private var durationBadge: String {
        if totalDurationMs >= 1000 {
            return String(format: "%.1fs", Double(totalDurationMs) / 1000.0)
        } else if totalDurationMs > 0 {
            return "\(totalDurationMs)ms"
        }
        return ""
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.selection()
                withAnimation(.easeInOut(duration: 0.18)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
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

                    if !durationBadge.isEmpty {
                        Text("· \(durationBadge)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkTertiary)
                    }

                    Spacer()

                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().overlay(NousTheme.hairline)
                VStack(spacing: 0) {
                    ForEach(Array(calls.enumerated()), id: \.element.id) { idx, call in
                        Button {
                            onInspect(call)
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: call.isRunning ? "circle.dotted" : (call.isError ? "xmark.circle.fill" : "checkmark.circle.fill"))
                                    .font(.caption)
                                    .foregroundStyle(call.isRunning ? NousTheme.accent : (call.isError ? NousTheme.danger : NousTheme.ok))

                                VStack(alignment: .leading, spacing: 1) {
                                    Text(call.name)
                                        .font(.caption.monospaced().weight(.medium))
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .lineLimit(1)
                                    if let sum = call.summary, !sum.isEmpty {
                                        Text(sum)
                                            .font(.caption2)
                                            .foregroundStyle(NousTheme.inkSecondary)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer()
                                if let ms = call.durationMs {
                                    Text("\(ms)ms")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(NousTheme.inkTertiary)
                                }
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(NousTheme.inkTertiary)
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if idx < calls.count - 1 {
                            Divider()
                                .overlay(NousTheme.hairline)
                                .padding(.leading, 32)
                        }
                    }
                }
            }
        }
        .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-tool-group")
    }
}

// MARK: - Tool Call Inspector Sheet (Deferred JSON Pretty-Printing)

private struct ToolCallDetailSheet: View {
    let call: PairedToolCall
    @Environment(\.dismiss) private var dismiss

    @State private var formattedArgs: String? = nil
    @State private var formattedOutput: String? = nil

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
                            Text("\(ms) ms")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                    }

                    if let summary = call.summary, !summary.isEmpty {
                        sectionBox(title: L10n.t("Summary", "摘要"), content: summary, isMono: false)
                    }
                    if let args = formattedArgs, !args.isEmpty {
                        sectionBox(title: L10n.t("Arguments", "输入参数"), content: args, isMono: true)
                    }
                    if let output = formattedOutput, !output.isEmpty {
                        sectionBox(title: L10n.t("Output", "执行输出"), content: output, isMono: true)
                    }
                }
                .padding()
            }
            .background(NousTheme.canvas)
            .navigationTitle(call.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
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

    private func sectionBox(title: String, content: String, isMono: Bool) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title.uppercased())
                .font(.caption2.weight(.semibold))
                .foregroundStyle(NousTheme.inkTertiary)
            ScrollView(.horizontal, showsIndicators: true) {
                Text(content)
                    .font(isMono ? .caption.monospaced() : .footnote)
                    .foregroundStyle(NousTheme.inkPrimary)
                    .textSelection(.enabled)
                    .padding(10)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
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

    private let efforts = ["", "low", "medium", "high", "xhigh", "max"]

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
                    Picker(L10n.t("Effort", "推理深度"), selection: $selectedEffort) {
                        ForEach(efforts, id: \.self) { level in
                            Text(L10n.effortLevel(level)).tag(level)
                        }
                    }
                    .pickerStyle(.menu)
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
                        Task {
                            // Omit effort (nil) when Default is selected so Hub never receives an invalid empty string
                            await store.switchSessionModel(
                                sessionId: session.id,
                                provider: selectedProvider.isEmpty ? nil : selectedProvider,
                                model: selectedModel,
                                effort: selectedEffort.isEmpty ? nil : selectedEffort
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

// MARK: - Compact Message Footer Action Bars

private struct AssistantMessageFooterActions: View {
    let eventId: String
    let sanitizedReply: String
    let onSelectText: () -> Void
    let onShareReply: () -> Void
    let onCopyFullTranscript: () -> Void
    let onShareFullTranscript: () -> Void

    @State private var didCopy = false

    var body: some View {
        HStack(spacing: 12) {
            Button {
                Haptics.light()
                #if canImport(UIKit)
                UIPasteboard.general.string = sanitizedReply
                #endif
                withAnimation(.easeInOut(duration: 0.16)) {
                    didCopy = true
                }
                Task { @MainActor in
                    try? await Task.sleep(for: .seconds(1.5))
                    withAnimation(.easeInOut(duration: 0.16)) {
                        didCopy = false
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: didCopy ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 11, weight: .semibold))
                    Text(didCopy ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"))
                        .font(.caption2.weight(.medium))
                }
                .foregroundStyle(didCopy ? NousTheme.ok : NousTheme.inkTertiary)
                .padding(.vertical, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("assistant-action-copy-\(eventId)")

            Button {
                Haptics.light()
                onSelectText()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "text.cursor")
                        .font(.system(size: 11, weight: .semibold))
                    Text(L10n.t("Select Text", "选择文字"))
                        .font(.caption2.weight(.medium))
                }
                .foregroundStyle(NousTheme.inkTertiary)
                .padding(.vertical, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("assistant-action-select-\(eventId)")

            Menu {
                Button {
                    Haptics.light()
                    onShareReply()
                } label: {
                    Label(L10n.t("Share Reply", "分享回复"), systemImage: "square.and.arrow.up")
                }
                Divider()
                Button {
                    Haptics.light()
                    onCopyFullTranscript()
                } label: {
                    Label(L10n.t("Copy Full Transcript Markdown", "复制全文 Markdown"), systemImage: "doc.text")
                }
                Button {
                    Haptics.light()
                    onShareFullTranscript()
                } label: {
                    Label(L10n.t("Share Full Transcript", "分享全文 Markdown"), systemImage: "square.and.arrow.up.on.square")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(NousTheme.inkTertiary)
                    .frame(width: 28, height: 24)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(L10n.t("More actions", "更多操作"))
            .accessibilityIdentifier("assistant-action-more-\(eventId)")

            Spacer(minLength: 0)
        }
        .padding(.top, 2)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("assistant-footer-actions-\(eventId)")
    }
}

private struct UserMessageFooterActions: View {
    let eventId: String
    let copyText: String
    let onSelectText: (() -> Void)?
    let onRollback: (() -> Void)?

    @State private var didCopy = false

    var body: some View {
        HStack(spacing: 10) {
            if !copyText.isEmpty {
                Button {
                    Haptics.light()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = TranscriptExporter.sanitizeSecrets(copyText)
                    #endif
                    withAnimation(.easeInOut(duration: 0.15)) {
                        didCopy = true
                    }
                    Task { @MainActor in
                        try? await Task.sleep(for: .seconds(1.4))
                        withAnimation(.easeInOut(duration: 0.15)) {
                            didCopy = false
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: didCopy ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 10, weight: .semibold))
                        Text(didCopy ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"))
                            .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(didCopy ? NousTheme.ok : NousTheme.inkTertiary)
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("user-action-copy-\(eventId)")
            }

            if let onSelectText {
                Button {
                    Haptics.light()
                    onSelectText()
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "text.cursor")
                            .font(.system(size: 10, weight: .semibold))
                        Text(L10n.t("Select Text", "选择文字"))
                            .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(NousTheme.inkTertiary)
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("user-action-select-\(eventId)")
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
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                        .frame(width: 24, height: 20)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(L10n.t("More actions", "更多操作"))
                .accessibilityIdentifier("user-action-more-\(eventId)")
            }
        }
        .padding(.trailing, 4)
    }
}

// MARK: - Hysteresis Bottom-Pin & WeChat-Style Infinite History Scroll Geometry

private struct ScrollToBottomCommand: Equatable {
    let id = UUID()
    let animated: Bool
}

@available(iOS 18.0, *)
private struct IOS18ConversationScrollContainer<Content: View>: View {
    let sessionId: String
    let initialAnchor: UnitPoint
    @Binding var isPinnedToBottom: Bool
    @Binding var isViewportShort: Bool
    @Binding var heightBeforePrepend: CGFloat?
    @Binding var offsetBeforePrepend: CGFloat?
    @Binding var scrollToBottomCommand: ScrollToBottomCommand?
    let hasSettledInitialScroll: Bool
    let canLoadMore: Bool
    let isLoadingMore: Bool
    let onTriggerLoadMore: () -> Void
    @ViewBuilder let content: () -> Content

    @State private var scrollPosition: ScrollPosition
    @State private var isUserScrolling = false
    @State private var lastDistanceFromBottom: CGFloat = 0
    @State private var settleBottomTask: Task<Void, Never>? = nil

    init(
        sessionId: String,
        initialAnchor: UnitPoint,
        isPinnedToBottom: Binding<Bool>,
        isViewportShort: Binding<Bool>,
        heightBeforePrepend: Binding<CGFloat?>,
        offsetBeforePrepend: Binding<CGFloat?>,
        scrollToBottomCommand: Binding<ScrollToBottomCommand?>,
        hasSettledInitialScroll: Bool,
        canLoadMore: Bool,
        isLoadingMore: Bool,
        onTriggerLoadMore: @escaping () -> Void,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.sessionId = sessionId
        self.initialAnchor = initialAnchor
        self._isPinnedToBottom = isPinnedToBottom
        self._isViewportShort = isViewportShort
        self._heightBeforePrepend = heightBeforePrepend
        self._offsetBeforePrepend = offsetBeforePrepend
        self._scrollToBottomCommand = scrollToBottomCommand
        self.hasSettledInitialScroll = hasSettledInitialScroll
        self.canLoadMore = canLoadMore
        self.isLoadingMore = isLoadingMore
        self.onTriggerLoadMore = onTriggerLoadMore
        self.content = content
        self._scrollPosition = State(initialValue: ScrollPosition(edge: initialAnchor == .top ? .top : .bottom))
    }

    var body: some View {
        ScrollView {
            content()
        }
        .defaultScrollAnchor(initialAnchor, for: .initialOffset)
        .contentMargins(.bottom, 16, for: .scrollContent)
        .modifier(IOS18ScrollGeometryModifier(
            scrollPosition: $scrollPosition,
            isPinnedToBottom: $isPinnedToBottom,
            isViewportShort: $isViewportShort,
            heightBeforePrepend: $heightBeforePrepend,
            offsetBeforePrepend: $offsetBeforePrepend,
            isUserScrolling: $isUserScrolling,
            lastDistanceFromBottom: $lastDistanceFromBottom,
            hasSettledInitialScroll: hasSettledInitialScroll,
            canLoadMore: canLoadMore,
            isLoadingMore: isLoadingMore,
            onTriggerLoadMore: onTriggerLoadMore
        ))
        .background(NousTheme.canvas)
        .scrollDismissesKeyboard(.interactively)
        .accessibilityIdentifier("conversation-scroll-view")
        .onChange(of: sessionId) { _, _ in
            settleBottomTask?.cancel()
            settleBottomTask = nil
            heightBeforePrepend = nil
            offsetBeforePrepend = nil
            scrollPosition = ScrollPosition(edge: initialAnchor == .top ? .top : .bottom)
        }
        .onChange(of: scrollToBottomCommand) { _, cmd in
            guard let cmd else { return }
            executeScrollToBottom(animated: cmd.animated)
        }
        .onDisappear {
            settleBottomTask?.cancel()
            settleBottomTask = nil
        }
    }

    private func executeScrollToBottom(animated: Bool) {
        settleBottomTask?.cancel()
        heightBeforePrepend = nil
        offsetBeforePrepend = nil
        isPinnedToBottom = true

        if animated {
            withAnimation(.easeOut(duration: 0.22)) {
                scrollPosition.scrollTo(edge: .bottom)
            }
        } else {
            var txn = Transaction()
            txn.disablesAnimations = true
            withTransaction(txn) {
                scrollPosition.scrollTo(edge: .bottom)
            }
        }

        // After LazyVStack materializes tail rows on long jumps, re-align if estimated heights shifted
        let settleDelayMs = animated ? 250 : 60
        settleBottomTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(settleDelayMs))
            guard !Task.isCancelled, isPinnedToBottom, !isUserScrolling else { return }
            if lastDistanceFromBottom > 6 {
                var txn = Transaction()
                txn.disablesAnimations = true
                withTransaction(txn) {
                    scrollPosition.scrollTo(edge: .bottom)
                }
            }
        }
    }
}

@available(iOS 18.0, *)
private struct IOS18ScrollGeometryModifier: ViewModifier {
    @Binding var scrollPosition: ScrollPosition
    @Binding var isPinnedToBottom: Bool
    @Binding var isViewportShort: Bool
    @Binding var heightBeforePrepend: CGFloat?
    @Binding var offsetBeforePrepend: CGFloat?
    @Binding var isUserScrolling: Bool
    @Binding var lastDistanceFromBottom: CGFloat
    let hasSettledInitialScroll: Bool
    let canLoadMore: Bool
    let isLoadingMore: Bool
    let onTriggerLoadMore: () -> Void

    @State private var lastContentHeight: CGFloat = 0
    @State private var lastOffsetY: CGFloat = 0
    @State private var lastTriggerAt: Date = .distantPast

    private struct ScrollMetrics: Equatable {
        let offsetY: CGFloat
        let contentHeight: CGFloat
        let containerHeight: CGFloat
    }

    func body(content: Content) -> some View {
        content
            .scrollPosition($scrollPosition)
            .onScrollPhaseChange { _, newPhase in
                isUserScrolling = (newPhase == .interacting || newPhase == .decelerating)
            }
            .onScrollGeometryChange(for: ScrollMetrics.self) { geo in
                ScrollMetrics(
                    offsetY: geo.contentOffset.y + geo.contentInsets.top,
                    contentHeight: geo.contentSize.height,
                    containerHeight: geo.containerSize.height
                )
            } action: { old, new in
                // Hide scroll-to-bottom pill on cramped viewports (<240pt)
                let shortNow = new.containerHeight > 0 && new.containerHeight < 240
                if isViewportShort != shortNow {
                    isViewportShort = shortNow
                }

                // Hysteresis bottom-pin tracking:
                // Only unpin on genuine user upward scroll (NEVER on keyboard containerHeight shrink
                // or >180pt streaming chunk contentHeight growth).
                let maxY = new.offsetY + new.containerHeight
                let distanceFromBottom = new.contentHeight - maxY
                lastDistanceFromBottom = distanceFromBottom

                let isUserUpwardScroll = isUserScrolling && (new.offsetY < old.offsetY - 0.5)
                if new.contentHeight <= new.containerHeight + 1 {
                    if !isPinnedToBottom { isPinnedToBottom = true }
                } else if isPinnedToBottom {
                    if isUserUpwardScroll && distanceFromBottom > 80 {
                        isPinnedToBottom = false
                    }
                } else {
                    if distanceFromBottom < 40 {
                        isPinnedToBottom = true
                    }
                }

                // Preserve exact reading offset when prepended history grows contentHeight
                if let prevH = heightBeforePrepend,
                   let prevY = offsetBeforePrepend,
                   new.contentHeight > prevH + 4 {
                    let delta = new.contentHeight - prevH
                    heightBeforePrepend = nil
                    offsetBeforePrepend = nil
                    let targetY = max(0, prevY + delta)
                    var txn = Transaction()
                    txn.disablesAnimations = true
                    withTransaction(txn) {
                        scrollPosition.scrollTo(y: targetY)
                    }
                }

                lastContentHeight = new.contentHeight
                lastOffsetY = new.offsetY

                // WeChat-style automatic scroll-to-top pagination with 600ms cooldown
                if hasSettledInitialScroll,
                   canLoadMore,
                   !isLoadingMore,
                   new.offsetY < 220,
                   new.offsetY < old.offsetY,
                   Date().timeIntervalSince(lastTriggerAt) >= 0.6 {
                    lastTriggerAt = Date()
                    heightBeforePrepend = new.contentHeight
                    offsetBeforePrepend = new.offsetY
                    onTriggerLoadMore()
                }
            }
            .onChange(of: isLoadingMore) { wasLoading, nowLoading in
                if !wasLoading && nowLoading {
                    if heightBeforePrepend == nil && lastContentHeight > 0 {
                        heightBeforePrepend = lastContentHeight
                        offsetBeforePrepend = lastOffsetY
                    }
                } else if wasLoading && !nowLoading {
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 400_000_000)
                        if !isLoadingMore {
                            heightBeforePrepend = nil
                            offsetBeforePrepend = nil
                        }
                    }
                }
            }
    }
}

private struct LegacyTopPaginationSentinelModifier: ViewModifier {
    let hasSettledInitialScroll: Bool
    let canLoadMore: Bool
    let isLoadingMore: Bool
    @Binding var lastTriggerAt: Date
    let onTrigger: () -> Void

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content
        } else {
            content.onAppear {
                guard hasSettledInitialScroll,
                      canLoadMore,
                      !isLoadingMore,
                      Date().timeIntervalSince(lastTriggerAt) >= 0.6 else {
                    return
                }
                lastTriggerAt = Date()
                onTrigger()
            }
        }
    }
}

private struct LegacyBottomPinFallbackModifier: ViewModifier {
    @Binding var isPinnedToBottom: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content
        } else {
            content
                .onAppear {
                    if !isPinnedToBottom { isPinnedToBottom = true }
                }
                .onDisappear {
                    if isPinnedToBottom { isPinnedToBottom = false }
                }
        }
    }
}

// MARK: - Unified Searchable `/` Slash Hub (Plan Mode + Native Commands + Prompt Templates + CLI Skills)

private struct NativeSlashCommandsSheet: View {
    @Bindable var store: MultiHubStore
    let botId: String?
    let capabilities: ProviderNativeCapabilitiesSnapshot?
    let isRunning: Bool
    let isCompacting: Bool
    let isSwitchingMode: Bool
    let initialTemplate: PromptTemplateSummary?
    let onTogglePlanMode: () -> Void
    let onSelectCommand: (ProviderSlashCommand) -> Void
    let onInsertTemplatePrompt: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var selectedDetent: PresentationDetent = .large
    @State private var searchQuery: String = ""
    @State private var selectedTemplateCategory: PromptTemplateCategory? = nil
    @State private var isLoadingTemplates = false
    @State private var isLoadingTemplateDetail = false
    @State private var selectedTemplate: PromptTemplateDetail? = nil
    @State private var variableValues: [String: String] = [:]

    private var supportsPlanToggle: Bool {
        capabilities?.supportsPlanToggle == true
    }

    private var isPlanMode: Bool {
        capabilities?.isPlanMode == true
    }

    private var showPlanSection: Bool {
        supportsPlanToggle && UnifiedSlashHubHelper.matchesPlanMode(query: searchQuery)
    }

    private var filteredCommands: (primary: [ProviderSlashCommand], skills: [ProviderSlashCommand]) {
        guard let caps = capabilities else { return ([], []) }
        let raw = caps.filteredCommands(query: searchQuery, includeSkillsWhenEmpty: true)
        let primary = supportsPlanToggle
            ? raw.primary.filter { !ProviderNativeCapabilitiesSnapshot.isPlanToggleCommand($0) }
            : raw.primary
        return (primary, raw.skills)
    }

    private var filteredTemplates: [PromptTemplateSummary] {
        UnifiedSlashHubHelper.filterTemplates(
            store.promptTemplates,
            query: searchQuery,
            category: selectedTemplateCategory
        )
    }

    private var hasAnyVisibleContent: Bool {
        showPlanSection
            || !filteredCommands.primary.isEmpty
            || !filteredTemplates.isEmpty
            || !filteredCommands.skills.isEmpty
            || isLoadingTemplates
    }

    var body: some View {
        NavigationStack {
            Group {
                if let detail = selectedTemplate {
                    PromptTemplateFillFormView(
                        detail: detail,
                        variableValues: $variableValues,
                        isLoadingDetail: isLoadingTemplateDetail,
                        onInsert: { rendered in
                            onInsertTemplatePrompt(rendered)
                        }
                    )
                } else {
                    slashHubListView
                }
            }
            .navigationTitle(selectedTemplate?.title ?? L10n.t("Slash Hub", "快捷指令与模板"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if selectedTemplate != nil {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            Haptics.selection()
                            selectedTemplate = nil
                            variableValues = [:]
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "chevron.left")
                                    .font(.caption.weight(.semibold))
                                Text(L10n.t("Back", "返回"))
                            }
                        }
                        .accessibilityIdentifier("prompt-templates-back-button")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                        .accessibilityIdentifier("slash-hub-done-button")
                }
            }
            .task {
                if store.promptTemplates.isEmpty && !store.promptTemplatesUnsupportedByHub {
                    isLoadingTemplates = true
                    _ = await store.fetchPromptTemplates(botId: botId)
                    isLoadingTemplates = false
                }
                if let initialTemplate {
                    await openTemplate(initialTemplate, insertImmediatelyIfNoVars: false)
                }
            }
        }
        .presentationDetents([.medium, .large], selection: $selectedDetent)
        .presentationDragIndicator(.visible)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("native-slash-commands-sheet")
    }

    private var slashHubListView: some View {
        List {
            // 1. Plan Mode (/plan)
            if showPlanSection {
                Section(L10n.t("Plan Mode", "规划模式")) {
                    Button {
                        Haptics.selection()
                        onTogglePlanMode()
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "ruler")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(isPlanMode ? NousTheme.accent : NousTheme.inkSecondary)
                                .frame(width: 28, height: 28)
                                .background(
                                    isPlanMode ? NousTheme.accentSoft : NousTheme.surfaceSubtle,
                                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                                )

                            VStack(alignment: .leading, spacing: 2) {
                                Text("/plan")
                                    .font(.subheadline.monospaced().weight(.semibold))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Text(L10n.t(
                                    "Read-only design first before modifying files",
                                    "先输出方案设计，不直接修改文件"
                                ))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(2)
                            }

                            Spacer(minLength: 4)

                            Text(isPlanMode ? L10n.t("ON", "已开启") : L10n.t("OFF", "已关闭"))
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(isPlanMode ? NousTheme.primaryButtonFg : NousTheme.inkSecondary)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(
                                    isPlanMode ? NousTheme.primaryButtonBg : NousTheme.surfaceSubtle,
                                    in: Capsule()
                                )
                        }
                        .padding(.vertical, 3)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isSwitchingMode)
                    .listRowBackground(NousTheme.cardBackground)
                    .accessibilityIdentifier("slash-hub-plan-toggle")
                }
            }

            // 2. Native Commands
            if !filteredCommands.primary.isEmpty, let caps = capabilities {
                Section {
                    ForEach(filteredCommands.primary) { cmd in
                        commandRow(cmd)
                    }
                } header: {
                    HStack(spacing: 6) {
                        Text(L10n.t("Native Commands", "原生指令"))
                        Text(caps.providerShortBadge)
                            .font(.caption2.monospaced().weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(NousTheme.accentSoft, in: Capsule())
                        if caps.isFallbackSource {
                            Text(L10n.t("Baseline", "基线"))
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(NousTheme.inkTertiary)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(NousTheme.surfaceSubtle, in: Capsule())
                        }
                    }
                }
            }

            // 3. Prompt Templates (提示词模板)
            if !store.promptTemplatesUnsupportedByHub && (!store.promptTemplates.isEmpty || isLoadingTemplates) {
                Section {
                    if !store.promptTemplates.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                templateCategoryChip(title: L10n.t("All", "全部"), category: nil, idSuffix: "all")
                                ForEach(PromptTemplateCategory.standardCategories) { cat in
                                    templateCategoryChip(
                                        title: PromptTemplateDisplayHelper.categoryLabel(cat),
                                        category: cat,
                                        idSuffix: cat.rawValue
                                    )
                                }
                            }
                            .padding(.vertical, 2)
                        }
                        .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                        .listRowBackground(NousTheme.cardBackground)
                    }

                    if isLoadingTemplates && store.promptTemplates.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(L10n.t("Loading prompt templates…", "正在加载提示词模板…"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        .listRowBackground(NousTheme.cardBackground)
                    } else if filteredTemplates.isEmpty {
                        Text(L10n.t("No matching templates", "暂无匹配的提示词模板"))
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkTertiary)
                            .listRowBackground(NousTheme.cardBackground)
                    } else {
                        ForEach(filteredTemplates) { tpl in
                            templateRow(tpl)
                        }
                    }
                } header: {
                    Text(L10n.t("Prompt Templates", "提示词模板"))
                }
            }

            // 4. CLI Skills
            if !filteredCommands.skills.isEmpty {
                Section(L10n.t("CLI Skills", "CLI 技能")) {
                    ForEach(filteredCommands.skills) { cmd in
                        commandRow(cmd)
                    }
                }
            }

            if !hasAnyVisibleContent {
                ContentUnavailableView(
                    L10n.t("No Matching Commands or Templates", "未找到匹配的指令或模板"),
                    systemImage: "magnifyingglass"
                )
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(NousTheme.surface)
        .accessibilityIdentifier("slash-hub-list")
        .searchable(
            text: $searchQuery,
            placement: .navigationBarDrawer(displayMode: .always),
            prompt: L10n.t("Search /plan, commands, templates & skills…", "搜索 /plan、指令、提示词模板或技能…")
        )
    }

    private func templateCategoryChip(title: String, category: PromptTemplateCategory?, idSuffix: String) -> some View {
        let isSelected = selectedTemplateCategory == category
        return Button {
            Haptics.selection()
            selectedTemplateCategory = category
        } label: {
            Text(title)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                    isSelected ? NousTheme.primaryButtonBg : NousTheme.surfaceSubtle,
                    in: Capsule()
                )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("prompt-templates-category-\(idSuffix)")
    }

    private func templateRow(_ tpl: PromptTemplateSummary) -> some View {
        let placeholderCount = max(
            tpl.variables.count,
            tpl.body.map { PromptTemplateInterpolator.extractPlaceholders(from: $0).count } ?? 0
        )

        return Button {
            Haptics.selection()
            Task { await openTemplate(tpl, insertImmediatelyIfNoVars: true) }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .center, spacing: 6) {
                    Text(tpl.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    Text(PromptTemplateDisplayHelper.scopeLabel(tpl.scope))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PromptTemplateDisplayHelper.scopeTint(tpl.scope))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(PromptTemplateDisplayHelper.scopeTint(tpl.scope).opacity(0.14), in: Capsule())

                    Image(systemName: placeholderCount > 0 ? "chevron.right" : "text.insert")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }

                if !tpl.description.isEmpty {
                    Text(tpl.description)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }

                HStack(spacing: 8) {
                    Text("/\(tpl.slug)")
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkTertiary)

                    Text(PromptTemplateDisplayHelper.categoryLabel(tpl.category))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(NousTheme.surfaceElevated, in: Capsule())

                    if placeholderCount > 0 {
                        Label(
                            L10n.t("\(placeholderCount) vars", "\(placeholderCount) 个变量"),
                            systemImage: "curlybraces"
                        )
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.accent)
                    }
                    Spacer(minLength: 0)
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(NousTheme.cardBackground)
        .accessibilityIdentifier("prompt-template-row-\(tpl.slug)")
    }

    private func openTemplate(_ summary: PromptTemplateSummary, insertImmediatelyIfNoVars: Bool) async {
        let immediate = summary.toDetail()
        if let immediate, insertImmediatelyIfNoVars && immediate.resolvedVariables.isEmpty {
            Haptics.success()
            onInsertTemplatePrompt(immediate.body)
            return
        }
        if let immediate {
            applySelectedTemplate(immediate)
        }
        isLoadingTemplateDetail = true
        let full = await store.fetchPromptTemplateDetail(slug: summary.slug, botId: botId)
        isLoadingTemplateDetail = false

        if let resolved = full ?? immediate {
            if insertImmediatelyIfNoVars && resolved.resolvedVariables.isEmpty {
                Haptics.success()
                onInsertTemplatePrompt(resolved.body)
            } else {
                applySelectedTemplate(resolved)
            }
        }
    }

    private func applySelectedTemplate(_ detail: PromptTemplateDetail) {
        selectedTemplate = detail
        var initial: [String: String] = [:]
        for v in detail.resolvedVariables {
            if let existing = variableValues[v.name], !existing.isEmpty {
                initial[v.name] = existing
            } else if let def = v.defaultValue, !def.isEmpty {
                initial[v.name] = def
            }
        }
        variableValues = initial
    }

    @ViewBuilder
    private func commandRow(_ cmd: ProviderSlashCommand) -> some View {
        let isCompactCmd = cmd.name.lowercased() == "compact" || cmd.semanticTags.contains("compact")
        let disabled = isCompactCmd && (isRunning || isCompacting)

        Button {
            guard !disabled else { return }
            onSelectCommand(cmd)
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text("/\(cmd.name)")
                        .font(.subheadline.monospaced().weight(.semibold))
                        .foregroundStyle(disabled ? NousTheme.inkTertiary : NousTheme.inkPrimary)

                    if let hint = cmd.inputHint, !hint.isEmpty {
                        Text(hint)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 4)

                    Text(actionBadgeText(for: cmd))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(cmd.action == .modeToggle || cmd.action == .immediate ? NousTheme.accent : NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            (cmd.action == .modeToggle || cmd.action == .immediate ? NousTheme.accentSoft : NousTheme.surfaceSubtle),
                            in: Capsule()
                        )
                }

                if !cmd.description.isEmpty {
                    Text(cmd.description)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(2)
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .listRowBackground(NousTheme.cardBackground)
        .accessibilityIdentifier("native-slash-row-\(cmd.name)")
    }

    private func actionBadgeText(for cmd: ProviderSlashCommand) -> String {
        switch cmd.action {
        case .modeToggle:
            return L10n.t("Mode", "切模式")
        case .immediate:
            return L10n.t("Run", "立即执行")
        case .nousRemap:
            return cmd.remapTarget.map { "→ \($0)" } ?? L10n.t("Nous", "快捷")
        case .promptPrefix, .blocked:
            return L10n.t("<args>", "<参数>")
        }
    }
}
