import NousCore
import PhotosUI
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Timeline Grouping Models (Eliminates 40-Row Tool Spam)

private struct PairedToolCall: Identifiable, Equatable {
    let id: String
    let toolCallId: String?
    let name: String
    let summary: String?
    let argumentsText: String?
    let outputText: String?
    let durationMs: Int?
    let isRunning: Bool
    let isError: Bool
}

private enum ConversationTimelineItem: Identifiable {
    case event(SessionEvent)
    case toolGroup(id: String, calls: [PairedToolCall])

    var id: String {
        switch self {
        case .event(let ev): return "ev-\(ev.id)"
        case .toolGroup(let id, _): return id
        }
    }
}

private struct PendingPhotoAttachment: Identifiable {
    let id: String
    let ref: ArtifactRef
    #if canImport(UIKit)
    let thumbnail: UIImage?
    #endif
}

struct ConversationDetailView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String
    var startAtTop: Bool = false

    @State private var composerText: String = ""
    @State private var pendingAttachments: [PendingPhotoAttachment] = []
    @State private var selectedPhotoItem: PhotosPickerItem? = nil
    @State private var isUploadingAttachment = false

    @State private var showPlanExpanded = false
    @State private var showSubagentsExpanded = false
    @State private var isActionDockExpanded = false
    @State private var actionDockIndex = 0
    @State private var isPinnedToBottom = true
    @State private var pendingPrependAnchorId: String? = nil

    @State private var inspectedToolCall: PairedToolCall? = nil
    @State private var showModelSwitcher = false
    @State private var showSessionInspector = false
    @State private var isFindBarPresented = false
    @State private var findQuery: String = ""
    @State private var activeFindIndex: Int = 0
    @FocusState private var isFindFieldFocused: Bool
    @State private var isRetryingFailedTurn = false
    @State private var pendingRollbackTarget: (turnIndex: Int, originalText: String)? = nil
    @State private var lightboxArtifact: ArtifactRef? = nil
    @State private var pendingSharePayload: LazySharePayload? = nil

    @State private var voiceDispatcher = VoiceDispatcher()
    @State private var isHoldingVoice = false
    @State private var isCancellingVoiceDrag = false
    @State private var voiceHoldStartedAt: Date? = nil
    @State private var showVoiceConfirmBar = false
    @State private var voiceConfirmText: String = ""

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

    /// Lazily renders the full sanitized Markdown transcript ONLY when explicitly triggered by user tap.
    private func buildFullTranscriptMarkdown() -> String {
        guard let s = session else { return "" }
        return TranscriptExporter.renderMarkdown(
            session: s,
            botName: bot?.name,
            events: store.activeSessionEvents,
            nodeName: node?.name,
            catalogContextWindowTokens: catalogContextWindow
        )
    }

    private var matchingFindEventIds: [String] {
        guard isFindBarPresented else { return [] }
        return ConversationSearchMatcher.matchingEventIds(query: findQuery, in: store.activeSessionEvents)
    }

    private var activeFindEventId: String? {
        guard !matchingFindEventIds.isEmpty else { return nil }
        let clamped = min(max(0, activeFindIndex), matchingFindEventIds.count - 1)
        return matchingFindEventIds[clamped]
    }

    private var latestErrorEventId: String? {
        store.activeSessionEvents.last(where: { $0.kind == "error" })?.id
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

    private var subagentEvents: [(id: String, role: String, status: String)] {
        var map: [String: (role: String, status: String)] = [:]
        var order: [String] = []
        for ev in store.activeSessionEvents {
            if ev.kind == "subagent_spawn", let sid = ev.payload["subagentId"]?.stringValue {
                if map[sid] == nil { order.append(sid) }
                map[sid] = (ev.payload["role"]?.stringValue ?? "Subagent", "running")
            } else if ev.kind == "subagent_done", let sid = ev.payload["subagentId"]?.stringValue {
                let prevRole = map[sid]?.role ?? ev.payload["role"]?.stringValue ?? "Subagent"
                if map[sid] == nil { order.append(sid) }
                map[sid] = (prevRole, ev.payload["status"]?.stringValue ?? "completed")
            }
        }
        return order.compactMap { id in
            guard let item = map[id] else { return nil }
            return (id: id, role: item.role, status: item.status)
        }
    }

    /// Groups consecutive `tool_call`/`tool_result` (and `tool_start`/`tool_end`) events
    /// and pairs them by `callId`/`toolCallId` into compact collapsible timeline cards.
    private var timelineItems: [ConversationTimelineItem] {
        buildTimelineItems(from: store.activeSessionEvents)
    }

    private func buildTimelineItems(from events: [SessionEvent], idPrefix: String = "") -> [ConversationTimelineItem] {
        var result: [ConversationTimelineItem] = []
        var activeToolOrder: [String] = []
        var activeToolMap: [String: PairedToolCall] = [:]
        var groupFirstSeq: Int? = nil

        func flushToolGroup() {
            guard !activeToolOrder.isEmpty else { return }
            let calls = activeToolOrder.compactMap { activeToolMap[$0] }
            result.append(.toolGroup(id: "\(idPrefix)tools-\(groupFirstSeq ?? 0)-\(calls.count)", calls: calls))
            activeToolOrder.removeAll()
            activeToolMap.removeAll()
            groupFirstSeq = nil
        }

        for ev in events {
            if ev.kind == "tool_start" || ev.kind == "tool_call" || ev.kind == "tool_end" || ev.kind == "tool_result" {
                if groupFirstSeq == nil { groupFirstSeq = ev.seq }
                let callId = ev.payload["toolCallId"]?.stringValue ?? ev.payload["callId"]?.stringValue
                let name = ev.payload["name"]?.stringValue ?? ev.payload["toolName"]?.stringValue ?? "tool"
                let key = callId ?? "\(name)-\(ev.seq)"

                if ev.kind == "tool_start" || ev.kind == "tool_call" {
                    let inputVal = ev.payload["arguments"] ?? ev.payload["input"] ?? ev.payload["args"]
                    let args = formatJsonField(inputVal)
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
                        argumentsText: args,
                        outputText: nil,
                        durationMs: nil,
                        isRunning: true,
                        isError: false
                    )
                    if activeToolMap[key] == nil { activeToolOrder.append(key) }
                    activeToolMap[key] = call
                } else {
                    // Match existing start by callId/toolCallId, or fallback to latest running tool with same name
                    let targetKey: String
                    if let callId, activeToolMap[callId] != nil {
                        targetKey = callId
                    } else if let matchKey = activeToolOrder.last(where: { activeToolMap[$0]?.name == name && activeToolMap[$0]?.isRunning == true }) {
                        targetKey = matchKey
                    } else {
                        targetKey = key
                    }
                    let existing = activeToolMap[targetKey]
                    let outText = formatJsonField(ev.payload["output"] ?? ev.payload["result"] ?? ev.payload["error"])
                    let isErr = (ev.payload["ok"]?.boolValue == false)
                        || (ev.payload["isError"]?.boolValue == true)
                        || (ev.payload["error"]?.stringValue != nil)
                    let updated = PairedToolCall(
                        id: targetKey,
                        toolCallId: callId ?? existing?.toolCallId,
                        name: existing?.name ?? name,
                        summary: existing?.summary ?? ev.payload["summary"]?.stringValue,
                        argumentsText: existing?.argumentsText,
                        outputText: outText,
                        durationMs: ev.payload["durationMs"]?.intValue,
                        isRunning: false,
                        isError: isErr
                    )
                    if activeToolMap[targetKey] == nil { activeToolOrder.append(targetKey) }
                    activeToolMap[targetKey] = updated
                }
            } else if ev.isConversationalVisible {
                flushToolGroup()
                result.append(.event(ev))
            }
        }
        flushToolGroup()
        return result
    }

    var body: some View {
        VStack(spacing: 0) {
            stickyStatusBar

            if !store.hubs.isEmpty && store.connectionStatus.badge == .offline {
                OfflineReconnectBanner(store: store)
            }

            ScrollViewReader { proxy in
                VStack(spacing: 0) {
                    if isFindBarPresented {
                        inlineFindBar(proxy: proxy)
                            .transition(.move(edge: .top).combined(with: .opacity))
                    }

                    ZStack(alignment: .bottomTrailing) {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            if store.hasMoreSessionEvents {
                                HStack {
                                    Spacer()
                                    Button {
                                        Haptics.light()
                                        let anchorId = timelineItems.first?.id
                                        pendingPrependAnchorId = anchorId
                                        Task {
                                            await store.loadEarlierSessionEvents(sessionId: sessionId)
                                            if let anchorId {
                                                // Preserve reading viewport without snapping back to bottom
                                                await MainActor.run {
                                                    proxy.scrollTo(anchorId, anchor: .top)
                                                    pendingPrependAnchorId = nil
                                                }
                                            } else {
                                                pendingPrependAnchorId = nil
                                            }
                                        }
                                    } label: {
                                        HStack(spacing: 6) {
                                            if store.isLoadingEarlierEvents {
                                                ProgressView().controlSize(.mini)
                                            } else {
                                                Image(systemName: "clock.arrow.circlepath")
                                            }
                                            Text(L10n.t("Load Earlier Messages", "加载更早的消息"))
                                                .font(.caption.weight(.semibold))
                                        }
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .padding(.horizontal, 14)
                                        .padding(.vertical, 7)
                                        .background(NousTheme.surfaceElevated, in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(store.isLoadingEarlierEvents)
                                    .accessibilityIdentifier("conversation-load-earlier-button")
                                    Spacer()
                                }
                                .padding(.top, 2)
                            } else if let prevGen = store.nextPreviousChapterGeneration {
                                HStack {
                                    Spacer()
                                    Button {
                                        Haptics.light()
                                        let anchorId = store.priorChapters.first.map { "chapter-header-\($0.id)" } ?? timelineItems.first?.id
                                        pendingPrependAnchorId = anchorId
                                        Task {
                                            await store.loadPreviousRolloverChapter(for: sessionId)
                                            if let anchorId {
                                                await MainActor.run {
                                                    proxy.scrollTo(anchorId, anchor: .top)
                                                    pendingPrependAnchorId = nil
                                                }
                                            } else {
                                                pendingPrependAnchorId = nil
                                            }
                                        }
                                    } label: {
                                        HStack(spacing: 6) {
                                            if store.isLoadingPreviousChapter {
                                                ProgressView().controlSize(.mini)
                                            } else {
                                                Image(systemName: "book.pages")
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
                                    .buttonStyle(.plain)
                                    .disabled(store.isLoadingPreviousChapter)
                                    .accessibilityIdentifier("conversation-load-previous-chapter-button")
                                    Spacer()
                                }
                                .padding(.top, 2)
                            }

                            // Loaded Prior Rollover Chapters
                            ForEach(store.priorChapters) { chapter in
                                let chapterItems = buildTimelineItems(from: chapter.events, idPrefix: "ch-\(chapter.id)-")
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
                                        }
                                    }
                                }
                            }

                            if !subagentEvents.isEmpty {
                                subagentParallelCard
                            }

                            ForEach(timelineItems) { item in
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
                                }
                            }

                            // Live Streaming Thinking Disclosure
                            if !store.streamingThinking.isEmpty {
                                ThinkingDisclosureCard(
                                    text: store.streamingThinking,
                                    isLive: true,
                                    initiallyExpanded: true
                                )
                                .id("streaming-thinking")
                            }

                            // Live Streaming Assistant Prose
                            if !store.streamingText.isEmpty {
                                assistantHeader
                                MarkdownContentView(text: store.streamingText, artifacts: [], store: store)
                                    .equatable()
                                    .id("streaming-tail")
                            }

                            // Invisible bottom scroll anchor (bottom-pin tracking uses scroll geometry on iOS 18+
                            // to prevent LazyVStack onAppear/onDisappear layout feedback loops)
                            Color.clear
                                .frame(height: 1)
                                .id("conversation-bottom-anchor")
                                .modifier(LegacyBottomPinFallbackModifier(isPinnedToBottom: $isPinnedToBottom))
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)
                    }
                    .modifier(ScrollGeometryBottomPinModifier(isPinnedToBottom: $isPinnedToBottom))
                    .background(NousTheme.canvas)
                    .scrollDismissesKeyboard(.interactively)
                    .accessibilityIdentifier("conversation-scroll-view")

                    // Floating Scroll-to-Bottom Pill when user scrolls up
                    if !isPinnedToBottom {
                        Button {
                            Haptics.light()
                            withAnimation(.easeOut(duration: 0.22)) {
                                proxy.scrollTo("conversation-bottom-anchor", anchor: .bottom)
                            }
                        } label: {
                            Image(systemName: "arrow.down")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                                .frame(width: 38, height: 38)
                                .background(.regularMaterial, in: Circle())
                                .overlay(Circle().strokeBorder(NousTheme.hairline, lineWidth: 1))
                                .shadow(color: Color.black.opacity(0.14), radius: 8, y: 4)
                        }
                        .padding(.trailing, 16)
                        .padding(.bottom, 12)
                        .transition(.scale.combined(with: .opacity))
                        .accessibilityLabel(L10n.t("Scroll to bottom", "回到底部"))
                        .accessibilityIdentifier("conversation-scroll-bottom-button")
                    }
                }
                .onAppear {
                    guard !startAtTop else { return }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                        proxy.scrollTo("conversation-bottom-anchor", anchor: .bottom)
                    }
                }
                .onChange(of: store.activeSessionEvents.last?.id) { _, _ in
                    if isPinnedToBottom
                        && !store.isLoadingEarlierEvents
                        && !store.isLoadingPreviousChapter
                        && pendingPrependAnchorId == nil {
                        withAnimation(.easeOut(duration: 0.16)) {
                            proxy.scrollTo("conversation-bottom-anchor", anchor: .bottom)
                        }
                    }
                }
                .onChange(of: store.streamingText) { _, newText in
                    if !newText.isEmpty && isPinnedToBottom {
                        proxy.scrollTo("conversation-bottom-anchor", anchor: .bottom)
                    }
                }
                .onChange(of: findQuery) { _, _ in
                    activeFindIndex = 0
                    if let firstMatchId = matchingFindEventIds.first {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            proxy.scrollTo("ev-\(firstMatchId)", anchor: .center)
                        }
                    }
                }
                }
            }

            // Floating Collapsible Multi-Item Action Dock
            if totalDockItems > 0 {
                inSessionActionDock
            }

            // Floating Collapsible SessionPlanBar directly above Composer
            if let plan = session?.latestPlan, !plan.entries.isEmpty {
                floatingSessionPlanBar(plan)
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

            composerBar
        }
        .background(NousTheme.canvas)
        .navigationTitle(session?.displayTitle ?? L10n.t("Session", "会话"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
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
            }
        }
        .task(id: sessionId) {
            await store.openSession(sessionId)
        }
        .onChange(of: selectedPhotoItem) { _, item in
            guard let item else { return }
            Task {
                await uploadPickedPhoto(item)
                selectedPhotoItem = nil
            }
        }
        .sheet(item: $inspectedToolCall) { call in
            ToolCallDetailSheet(call: call)
        }
        .sheet(isPresented: $showSessionInspector) {
            SessionInspectorSheetView(store: store, sessionId: sessionId)
        }
        .sheet(isPresented: $showModelSwitcher) {
            if let s = session {
                ModelSwitcherSheet(store: store, session: s)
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

    // MARK: - Sticky Compact Status Bar

    private var stickyStatusBar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                if let s = session {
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
                    if let branch = s.branchName, !branch.isEmpty {
                        HStack(spacing: 3) {
                            Image(systemName: "arrow.triangle.branch")
                                .font(.caption2)
                            Text(branch)
                                .font(.caption2.monospaced())
                                .lineLimit(1)
                        }
                        .foregroundStyle(NousTheme.inkSecondary)
                    }
                    Spacer(minLength: 4)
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
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(NousTheme.surfaceElevated, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    Text(L10n.t("\(s.stepCount) steps", "\(s.stepCount) 步"))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NousTheme.inkTertiary)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(.bar)
            Divider().overlay(NousTheme.hairline)
        }
    }

    // MARK: - Inline In-Conversation Find Bar

    private func inlineFindBar(proxy: ScrollViewProxy) -> some View {
        let matches = matchingFindEventIds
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
        let matches = matchingFindEventIds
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

    // MARK: - Floating Session Plan Bar (Directly Above Composer)

    private func floatingSessionPlanBar(_ plan: SessionPlanSnapshot) -> some View {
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
                    showPlanExpanded.toggle()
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
            }
            .buttonStyle(.plain)

            if showPlanExpanded {
                Divider().overlay(NousTheme.hairline)
                ScrollView {
                    VStack(alignment: .leading, spacing: 7) {
                        ForEach(plan.entries) { entry in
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
                .frame(maxHeight: 160)
            }
        }
        .calmCard(cornerRadius: 14, fill: NousTheme.surface, border: NousTheme.hairline)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(NousTheme.canvas)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-plan-bar")
    }

    // MARK: - Collapsible Subagent Parallel Card

    private var subagentParallelCard: some View {
        DisclosureGroup(isExpanded: $showSubagentsExpanded) {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(subagentEvents, id: \.id) { item in
                    HStack(spacing: 8) {
                        Image(systemName: item.status == "running" ? "circle.dotted" : (item.status == "completed" ? "checkmark.circle.fill" : "exclamationmark.triangle.fill"))
                            .font(.caption)
                            .foregroundStyle(item.status == "running" ? NousTheme.delegation : (item.status == "completed" ? NousTheme.ok : NousTheme.danger))
                        Text(item.role)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Spacer()
                        Text(item.status)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
            }
            .padding(.top, 8)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "point.3.connected.trianglepath.dotted")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.delegation)
                Text(L10n.t("Parallel Subagents (\(subagentEvents.count))", "并行子智能体 (\(subagentEvents.count))"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
            }
        }
        .tint(NousTheme.inkSecondary)
        .padding(12)
        .calmCard(cornerRadius: 14, fill: NousTheme.delegation.opacity(0.06), border: NousTheme.delegation.opacity(0.22))
        .accessibilityIdentifier("conversation-subagent-card")
    }

    // MARK: - Event Row Renderer

    private var assistantHeader: some View {
        HStack(spacing: 7) {
            BotMonogramAvatar(name: bot?.name ?? "Nous", seed: bot?.slug ?? session?.botId ?? "nous", size: 22)
            Text(bot?.name ?? "Nous")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
            if let model = session?.model, !model.isEmpty {
                Text(shortModelLabel(model))
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
            }
            Spacer()
        }
    }

    @ViewBuilder
    private func eventRow(_ event: SessionEvent) -> some View {
        let matchIndex = matchingFindEventIds.firstIndex(of: event.id)
        let isFindMatch = matchIndex != nil
        let isActiveFindMatch = (activeFindEventId == event.id)

        switch event.kind {
        case "user_msg", "user_steer":
            HStack {
                Spacer(minLength: 44)
                VStack(alignment: .trailing, spacing: 6) {
                    if event.kind == "user_steer" {
                        Label(L10n.t("Mid-Turn Steer", "运行中插话"), systemImage: "arrow.triangle.turn.up.right.diamond")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.warn)
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        let imageArts = event.artifacts.filter { $0.mime.lowercased().hasPrefix("image/") }
                        if !imageArts.isEmpty {
                            ArtifactThumbnailStrip(artifacts: imageArts, store: store) { tapped in
                                lightboxArtifact = tapped
                            }
                        }
                        if let text = event.textContent, !text.isEmpty {
                            highlightedFindText(text, query: findQuery)
                                .font(.body)
                                .foregroundStyle(NousTheme.inkPrimary)
                                .fixedSize(horizontal: false, vertical: true)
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
                    .contextMenu {
                        if let text = event.textContent, !text.isEmpty {
                            Button {
                                Haptics.light()
                                #if canImport(UIKit)
                                UIPasteboard.general.string = text
                                #endif
                            } label: {
                                Label(L10n.t("Copy", "复制"), systemImage: "doc.on.doc")
                            }
                        }
                        if event.turnIndex > 0 {
                            Button(role: .destructive) {
                                pendingRollbackTarget = (max(0, event.turnIndex - 1), event.textContent ?? "")
                            } label: {
                                Label(L10n.t("Edit & Resend (Rollback)", "回滚并重新编辑"), systemImage: "arrow.uturn.backward")
                            }
                        }
                    }
                }
            }

        case "thinking", "reasoning":
            if let text = event.textContent, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ThinkingDisclosureCard(text: text, isLive: false, initiallyExpanded: false)
            }

        case "assistant_final":
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    assistantHeader
                    if let idx = matchIndex {
                        Text("\(idx + 1)/\(matchingFindEventIds.count)")
                            .font(.caption2.monospacedDigit().weight(.bold))
                            .foregroundStyle(isActiveFindMatch ? NousTheme.primaryButtonFg : NousTheme.warn)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(
                                isActiveFindMatch ? NousTheme.accent : NousTheme.warn.opacity(0.15),
                                in: Capsule()
                            )
                    }
                }
                MarkdownContentView(text: event.textContent ?? "", artifacts: event.artifacts, store: store)
                    .equatable()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(isFindMatch ? 10 : 0)
            .background(
                isFindMatch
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
            .contextMenu {
                if let text = event.textContent, !text.isEmpty {
                    Button {
                        Haptics.light()
                        let sanitizedReply = TranscriptExporter.sanitizeSecrets(text)
                        #if canImport(UIKit)
                        UIPasteboard.general.string = sanitizedReply
                        #endif
                    } label: {
                        Label(L10n.t("Copy Reply", "复制回复"), systemImage: "doc.on.doc")
                    }
                    Button {
                        Haptics.light()
                        let sanitizedReply = TranscriptExporter.sanitizeSecrets(text)
                        pendingSharePayload = LazySharePayload(
                            subject: session?.displayTitle ?? "Nous",
                            text: sanitizedReply
                        )
                    } label: {
                        Label(L10n.t("Share Reply", "分享回复"), systemImage: "square.and.arrow.up")
                    }
                    Divider()
                    Button {
                        Haptics.light()
                        let transcript = buildFullTranscriptMarkdown()
                        #if canImport(UIKit)
                        UIPasteboard.general.string = transcript
                        #endif
                    } label: {
                        Label(L10n.t("Copy Full Transcript Markdown", "复制全文 Markdown"), systemImage: "doc.text")
                    }
                    Button {
                        Haptics.light()
                        let transcript = buildFullTranscriptMarkdown()
                        pendingSharePayload = LazySharePayload(
                            subject: session?.displayTitle ?? "Nous",
                            text: transcript
                        )
                    } label: {
                        Label(L10n.t("Share Full Transcript", "分享全文 Markdown"), systemImage: "square.and.arrow.up.on.square")
                    }
                }
            }

        case "error":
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
                    .buttonStyle(.plain)
                    .disabled(isRetryingFailedTurn || (session?.isActiveTurn ?? false))
                    .accessibilityIdentifier(
                        event.id == latestErrorEventId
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

        case "child_report":
            let reportText = event.textContent?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !reportText.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.turn.down.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.delegation)
                        Text(
                            event.payload["fromBotName"]?.stringValue
                                ?? event.payload["botName"]?.stringValue
                                ?? L10n.t("Child Agent Report", "子智能体汇报")
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.delegation)
                        Spacer()
                        Text(L10n.relativeTime(fromMs: event.createdAt))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    MarkdownContentView(text: reportText, artifacts: event.artifacts, store: store)
                        .equatable()
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .calmCard(
                    cornerRadius: 12,
                    fill: NousTheme.delegation.opacity(0.06),
                    border: NousTheme.delegation.opacity(0.24)
                )
            }

        case "approval_req":
            let toolName = event.payload["toolName"]?.stringValue ?? "Tool"
            let summary = event.payload["summary"]?.stringValue ?? L10n.t("Approval requested", "请求执行审批")
            let isHard = (event.payload["riskTier"]?.stringValue == "hard_l2")
                || (event.payload["denyAllowSession"]?.boolValue == true)
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: isHard ? "exclamationmark.shield.fill" : "checkmark.shield")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isHard ? NousTheme.danger : NousTheme.warn)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.t("Approval Requested · \(toolName)", "请求审批 · \(toolName)"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(isHard ? NousTheme.danger : NousTheme.warn)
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
                fill: (isHard ? NousTheme.danger : NousTheme.warn).opacity(0.08),
                border: (isHard ? NousTheme.danger : NousTheme.warn).opacity(0.24)
            )

        case "approval_res":
            let decision = event.payload["decision"]?.stringValue ?? "resolved"
            let isRejected = decision == "reject"
            let resolver = event.payload["resolvedBy"]?.stringValue
            HStack(spacing: 7) {
                Image(systemName: isRejected ? "xmark.shield.fill" : "checkmark.shield.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isRejected ? NousTheme.danger : NousTheme.ok)
                Text(
                    isRejected
                        ? L10n.t("Approval Rejected", "审批已拒绝")
                        : L10n.t("Approved (\(decision))", "已批准 (\(decision))")
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(isRejected ? NousTheme.danger : NousTheme.ok)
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
            .calmCard(
                cornerRadius: 10,
                fill: (isRejected ? NousTheme.danger : NousTheme.ok).opacity(0.08),
                border: (isRejected ? NousTheme.danger : NousTheme.ok).opacity(0.22)
            )

        case "decision_requested":
            let title = event.payload["title"]?.stringValue ?? L10n.t("Decision Requested", "待你决策")
            let question = event.payload["question"]?.stringValue ?? ""
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "list.bullet.rectangle.portrait.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                    if !question.isEmpty {
                        Text(question)
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .calmCard(cornerRadius: 11, fill: NousTheme.accentSoft, border: NousTheme.accent.opacity(0.24))

        case "decision_answered":
            let labels = event.payload["selectedLabels"]?.arrayValue?.compactMap(\.stringValue) ?? []
            let custom = event.payload["customText"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let summaryParts = labels + ((custom?.isEmpty == false) ? [custom!] : [])
            let summary = summaryParts.isEmpty ? L10n.t("Decision answered", "已完成决策") : summaryParts.joined(separator: ", ")
            HStack(alignment: .top, spacing: 7) {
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

        case "session_rolled_over":
            let reason = event.payload["rolloverReason"]?.stringValue
                ?? event.payload["reason"]?.stringValue
                ?? L10n.t("Context rolled over to a fresh chapter", "上下文已结转至新章节")
            let nextSid = event.payload["successorSessionId"]?.stringValue
                ?? event.payload["newSessionId"]?.stringValue
                ?? event.payload["rolledOverTo"]?.stringValue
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
                if let nextSid, !nextSid.isEmpty, nextSid != sessionId {
                    Button {
                        Haptics.light()
                        Task { await store.openSession(nextSid) }
                    } label: {
                        Text(L10n.t("Next Chapter", "打开新章"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.accent.opacity(0.28))

        default:
            EmptyView()
        }
    }

    // MARK: - Collapsible Multi-Item In-Session Action Dock

    private var inSessionActionDock: some View {
        let clampedIdx = min(max(0, actionDockIndex), max(0, totalDockItems - 1))
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Button {
                    Haptics.selection()
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                        isActionDockExpanded.toggle()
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
            .padding(.horizontal, 14)
            .padding(.vertical, 8)

            if isActionDockExpanded {
                Divider().overlay(NousTheme.hairline)
                ScrollView {
                    Group {
                        if clampedIdx < sessionApprovals.count {
                            let approval = sessionApprovals[clampedIdx]
                            ApprovalCardView(
                                approval: approval,
                                bot: bot,
                                requireFaceId: store.requireFaceIdForHardL2,
                                onResolve: { decision in
                                    await store.resolveApproval(approval, decision: decision)
                                }
                            )
                        } else {
                            let decIdx = clampedIdx - sessionApprovals.count
                            if decIdx < sessionDecisions.count {
                                let decision = sessionDecisions[decIdx]
                                DecisionCardView(
                                    decision: decision,
                                    bot: bot,
                                    store: store,
                                    onSubmit: { optionIds, customText in
                                        await store.answerDecision(decision, optionIds: optionIds, customText: customText)
                                    },
                                    onDismiss: {
                                        await store.dismissDecision(decision)
                                    }
                                )
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                }
                .frame(maxHeight: 270)
            }
        }
        .background(.ultraThinMaterial)
        .overlay(alignment: .top) { Divider().overlay(NousTheme.hairline) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-action-dock")
    }

    // MARK: - Hold-to-Speak Recording HUD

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

    // MARK: - Voice Confirm Bar

    private var voiceConfirmBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "waveform")
                .foregroundStyle(NousTheme.accent)
            TextField(L10n.t("Review voice transcript…", "核对语音转写内容…"), text: $voiceConfirmText)
                .textFieldStyle(.roundedBorder)
                .font(.subheadline)
            Button(L10n.t("Send", "发送")) {
                let text = voiceConfirmText.trimmingCharacters(in: .whitespacesAndNewlines)
                showVoiceConfirmBar = false
                voiceConfirmText = ""
                guard !text.isEmpty else { return }
                Haptics.medium()
                Task { await store.sendTurnOrSteer(sessionId: sessionId, text: text) }
            }
            .buttonStyle(.borderedProminent)
            .tint(NousTheme.primaryButtonBg)
            .controlSize(.small)
            Button {
                showVoiceConfirmBar = false
                voiceConfirmText = ""
            } label: {
                Image(systemName: "xmark")
                    .foregroundStyle(NousTheme.inkSecondary)
            }
            .buttonStyle(.borderless)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(NousTheme.accentSoft)
    }

    // MARK: - Composer Bar

    private var composerBar: some View {
        let isRunning = session?.isActiveTurn ?? false
        let uploading = isUploadingAttachment
        return VStack(spacing: 6) {
            // Real Image Thumbnail Preview Chips
            if !pendingAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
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
                                        .foregroundStyle(.white, Color.black.opacity(0.75))
                                }
                                .offset(x: 4, y: -4)
                            }
                            .padding(.top, 4)
                            .padding(.trailing, 4)
                        }
                    }
                    .padding(.horizontal, 14)
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                PhotosPicker(selection: $selectedPhotoItem, matching: .images) {
                    if uploading {
                        ProgressView()
                            .frame(width: 28, height: 28)
                    } else {
                        Image(systemName: "plus.circle.fill")
                            .font(.title2)
                            .symbolRenderingMode(.hierarchical)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
                .disabled(uploading)
                .accessibilityLabel(L10n.t("Attach image", "添加图片附件"))

                TextField(
                    isRunning
                        ? L10n.t("Steer running turn…", "运行中实时插话…")
                        : L10n.t("Message agent…", "发送指令给智能体…"),
                    text: $composerText,
                    axis: .vertical
                )
                .lineLimit(1...5)
                .padding(.horizontal, 13)
                .padding(.vertical, 8)
                .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 20, style: .continuous)
                        .strokeBorder(NousTheme.hairline, lineWidth: 1)
                )
                .accessibilityIdentifier("conversation-composer-input")

                // Hold-to-Speak with Slide-Up Cancel
                Image(systemName: isHoldingVoice ? "waveform.circle.fill" : "mic.circle.fill")
                    .font(.title2)
                    .foregroundStyle(isHoldingVoice ? (isCancellingVoiceDrag ? NousTheme.inkTertiary : NousTheme.danger) : NousTheme.accent)
                    .gesture(
                        DragGesture(minimumDistance: 0)
                            .onChanged { value in
                                if !isHoldingVoice {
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
                                let nextCancel = value.translation.height < -60
                                if nextCancel != isCancellingVoiceDrag {
                                    Haptics.selection()
                                    isCancellingVoiceDrag = nextCancel
                                }
                            }
                            .onEnded { _ in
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
                                        await store.sendTurnOrSteer(sessionId: sessionId, text: spoken)
                                    } else {
                                        voiceConfirmText = spoken
                                        showVoiceConfirmBar = true
                                    }
                                }
                            }
                    )
                    .accessibilityLabel(L10n.t("Hold to speak", "按住说话"))

                if isRunning && composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && pendingAttachments.isEmpty {
                    Button {
                        Haptics.warning()
                        Task { await store.cancelSession(sessionId) }
                    } label: {
                        Image(systemName: "stop.circle.fill")
                            .font(.title2)
                            .foregroundStyle(NousTheme.danger)
                    }
                    .accessibilityLabel(L10n.t("Cancel Turn", "中止当前任务"))
                    .accessibilityIdentifier("conversation-cancel-button")
                } else {
                    Button {
                        let text = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
                        let refs = pendingAttachments.map(\.ref)
                        guard !text.isEmpty || !refs.isEmpty else { return }
                        Haptics.medium()
                        composerText = ""
                        pendingAttachments = []
                        Task {
                            await store.sendTurnOrSteer(
                                sessionId: sessionId,
                                text: text.isEmpty ? "[Attached image]" : text,
                                artifacts: refs
                            )
                        }
                    } label: {
                        Image(systemName: isRunning ? "arrow.triangle.turn.up.right.circle.fill" : "arrow.up.circle.fill")
                            .font(.title2)
                            .foregroundStyle(
                                (composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && pendingAttachments.isEmpty)
                                    ? NousTheme.inkTertiary
                                    : NousTheme.accent
                            )
                    }
                    .disabled(composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && pendingAttachments.isEmpty)
                    .accessibilityLabel(L10n.t("Send", "发送"))
                    .accessibilityIdentifier("conversation-send-button")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(.bar)
        .overlay(alignment: .top) { Divider().overlay(NousTheme.hairline) }
    }

    private var attachmentFallbackThumb: some View {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(NousTheme.surfaceSubtle)
            .frame(width: 56, height: 56)
            .overlay(Image(systemName: "photo").foregroundStyle(NousTheme.inkSecondary))
    }

    // MARK: - Smart Photo Upload (Real MIME Detection + Clean HEIC Transcoding)

    private func uploadPickedPhoto(_ item: PhotosPickerItem) async {
        isUploadingAttachment = true
        defer { isUploadingAttachment = false }
        guard let rawData = try? await item.loadTransferable(type: Data.self) else { return }

        var uploadData = rawData
        var mime = detectImageMime(from: rawData)
        var ext = "jpg"
        #if canImport(UIKit)
        let uiImg = UIImage(data: rawData)
        if mime == "image/png" {
            ext = "png"
        } else if mime == "image/webp" {
            ext = "webp"
        } else if mime == "image/jpeg" {
            ext = "jpg"
        } else if let img = uiImg, let transcoded = img.jpegData(compressionQuality: 0.86) {
            // Transcode HEIC / TIFF / exotic formats cleanly to JPEG for universal Hub & ACP compatibility
            uploadData = transcoded
            mime = "image/jpeg"
            ext = "jpg"
        }
        #endif

        do {
            let uploaded = try await store.uploadAttachment(
                data: uploadData,
                mimeType: mime,
                sessionId: sessionId,
                filename: "photo-\(Int(Date().timeIntervalSince1970)).\(ext)"
            )
            #if canImport(UIKit)
            pendingAttachments.append(PendingPhotoAttachment(id: uploaded.id, ref: uploaded, thumbnail: uiImg))
            #else
            pendingAttachments.append(PendingPhotoAttachment(id: uploaded.id, ref: uploaded))
            #endif
            Haptics.success()
        } catch {
            Haptics.error()
        }
    }

    private func detectImageMime(from data: Data) -> String {
        guard data.count >= 12 else { return "image/jpeg" }
        let bytes = [UInt8](data.prefix(12))
        // PNG: 89 50 4E 47
        if bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47 {
            return "image/png"
        }
        // JPEG: FF D8 FF
        if bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
            return "image/jpeg"
        }
        // WebP: RIFF....WEBP
        if bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x46
            && bytes[8] == 0x57 && bytes[9] == 0x45 && bytes[10] == 0x42 && bytes[11] == 0x50 {
            return "image/webp"
        }
        return "application/octet-stream"
    }

    private func shortModelLabel(_ model: String) -> String {
        if model.count <= 18 { return model }
        return String(model.prefix(16)) + "…"
    }

    private func formatJsonField(_ value: JSONValue?) -> String? {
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

// MARK: - Tool Call Inspector Sheet

private struct ToolCallDetailSheet: View {
    let call: PairedToolCall
    @Environment(\.dismiss) private var dismiss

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
                    if let args = call.argumentsText, !args.isEmpty {
                        sectionBox(title: L10n.t("Arguments", "输入参数"), content: args, isMono: true)
                    }
                    if let output = call.outputText, !output.isEmpty {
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
}

// MARK: - Compact Model & Effort Switcher Sheet

private struct ModelSwitcherSheet: View {
    @Bindable var store: MultiHubStore
    let session: SessionSummary
    @Environment(\.dismiss) private var dismiss

    @State private var selectedModel: String = ""
    @State private var selectedProvider: String = ""
    @State private var selectedEffort: String = ""
    @State private var isSaving = false

    private let efforts = ["", "low", "medium", "high", "xhigh"]

    var body: some View {
        NavigationStack {
            Form {
                if !store.providerCatalog.isEmpty {
                    ForEach(store.providerCatalog) { provider in
                        Section(provider.label) {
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
                                                .foregroundStyle(NousTheme.inkPrimary)
                                            Text(model.id)
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(NousTheme.inkTertiary)
                                        }
                                        Spacer()
                                        if selectedModel == model.id {
                                            Image(systemName: "checkmark.circle.fill")
                                                .foregroundStyle(NousTheme.accent)
                                        }
                                    }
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
                            Text(level.isEmpty ? L10n.t("Default", "默认") : level.capitalized).tag(level)
                        }
                    }
                    .pickerStyle(.segmented)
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
}

// MARK: - Oscillation-Free Bottom-Pin Scroll Tracking

private struct ScrollGeometryBottomPinModifier: ViewModifier {
    @Binding var isPinnedToBottom: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: Bool.self) { geo in
                let maxY = geo.contentOffset.y + geo.containerSize.height
                let distanceFromBottom = geo.contentSize.height - maxY
                return geo.contentSize.height <= geo.containerSize.height + 1 || distanceFromBottom < 80
            } action: { _, nextPinned in
                if isPinnedToBottom != nextPinned {
                    isPinnedToBottom = nextPinned
                }
            }
        } else {
            content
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
