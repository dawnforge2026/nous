import ImageIO
import NousCore
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Pending Attachment State (Upload Progress, Retry, Remove, Preview)

private enum SideChatAttachmentUploadState: Equatable {
    case uploading
    case uploaded(ArtifactRef)
    case failed(String)
}

private struct SideChatPendingAttachment: Identifiable {
    let id: String
    let filename: String
    let mimeType: String
    let rawData: Data
    let isImage: Bool
    #if canImport(UIKit)
    let thumbnail: UIImage?
    #endif
    var state: SideChatAttachmentUploadState

    var uploadedRef: ArtifactRef? {
        if case .uploaded(let ref) = state { return ref }
        return nil
    }

    var isUploading: Bool {
        if case .uploading = state { return true }
        return false
    }
}

private struct SideChatDownsampledImage: Sendable {
    let uploadData: Data
    let mimeType: String
    let fileExtension: String
    let thumbnailCGImage: CGImage?
}

/// Contextual Side Chat Sheet reachable from `ConversationDetailView` toolbar.
/// Full feature parity with the main `ConversationComposerView`:
/// - Multi-image PhotosPicker, Camera capture, Document/File picker, Clipboard image paste, Prompt Templates
/// - Pending attachment tray with upload progress, retry, remove, and full-screen preview
/// - User image thumbnails & file chips rendered in SideChat message bubbles
/// - On-device voice dictation with live waveform HUD
/// - Independent Model & Effort selector (for cross-model creation & mid-thread `/switch-model`)
/// - Closed SideChat History sheet with Reopen & Delete
/// - Starter question chips, single-tap Copy on all assistant replies, and clean follow-up submission
struct SideChatSheetView: View {
    @Bindable var store: MultiHubStore
    let parentSessionId: String
    var onInsertIntoMainComposer: ((String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    @State private var sidechats: [SidechatSummary] = []
    @State private var selectedSidechatId: String? = nil // nil == New Side Chat draft tab
    @State private var paginationBySidechat: [String: SessionEventPaginationState] = [:]
    @State private var isLoadingEarlierBySidechat: [String: Bool] = [:]
    @State private var historyLoadError: String? = nil
    @State private var scrollController = ConversationScrollController()
    @State private var inspectedToolCall: PairedToolCall? = nil
    @State private var polledLiveText: String = ""
    @State private var polledLiveThinking: String = ""
    @State private var draftPrompt: String = ""
    @State private var allowToolsInNewSidechat = false

    // Model & Effort overrides for New SideChat draft
    @State private var draftProvider: String = ""
    @State private var draftModel: String = ""
    @State private var draftEffort: String = ""
    @State private var showModelPickerSheet = false

    // Attachments & Templates
    @State private var pendingAttachments: [SideChatPendingAttachment] = []
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showPhotoPicker = false
    @State private var showCameraPicker = false
    @State private var showFileImporter = false
    @State private var showPromptPresetsSheet = false
    @State private var clipboardHasImage = false
    @State private var lightboxArtifact: ArtifactRef? = nil

    // Closed SideChat History
    @State private var showHistorySheet = false

    // On-device Voice Dictation
    @State private var voiceDispatcher = VoiceDispatcher()
    @State private var isDictating = false
    @State private var dictationStartedAt: Date? = nil
    @State private var voiceErrorMessage: String? = nil

    // Loading / Active Turn Tracking
    @State private var isLoadingList = false
    @State private var isLoadingEvents = false
    @State private var isSending = false
    @State private var isCancelling = false
    @State private var errorMessage: String? = nil
    @State private var activeTurnTrackTask: Task<Void, Never>? = nil

    private var activePagination: SessionEventPaginationState {
        guard let sid = selectedSidechatId else { return SessionEventPaginationState() }
        return paginationBySidechat[sid] ?? SessionEventPaginationState()
    }

    private var activeEvents: [SessionEvent] {
        activePagination.events
    }

    private var hasMoreEarlierEvents: Bool {
        activePagination.hasMoreEarlier
    }

    private var hasLoadedEarlierEvents: Bool {
        activePagination.hasLoadedEarlier
    }

    private var isLoadingEarlierEvents: Bool {
        guard let sid = selectedSidechatId else { return false }
        return isLoadingEarlierBySidechat[sid] ?? false
    }

    private var timelineItems: [ConversationTimelineItem] {
        ConversationTimelineBuilder.buildItems(
            from: activeEvents,
            idPrefix: selectedSidechatId.map { "sc-\($0)-" } ?? "sc-"
        )
    }

    private var turnsWithDedicatedThinking: Set<Int> {
        var set = Set<Int>()
        for ev in activeEvents where ev.payload["superseded"]?.boolValue != true {
            if ev.kind == "thinking" {
                set.insert(ev.turnIndex)
            }
        }
        return set
    }

    private var openSidechats: [SidechatSummary] {
        sidechats.filter { !$0.closed }
    }

    private var closedSidechats: [SidechatSummary] {
        sidechats.filter { $0.closed }
    }

    private var activeSidechat: SidechatSummary? {
        guard let id = selectedSidechatId else { return nil }
        return sidechats.first(where: { $0.id == id })
    }

    private var parentSession: SessionSummary? {
        store.snapshot.sessions.first(where: { $0.id == parentSessionId })
    }

    private var parentBot: BotSummary? {
        guard let bid = parentSession?.botId else { return nil }
        return store.snapshot.bots.first(where: { $0.id == bid })
    }

    private var effectiveNodeId: String {
        activeSidechat?.nodeId ?? parentSession?.nodeId ?? ""
    }

    private var effectiveModelPillLabel: String {
        let model: String
        let effort: String?
        if let sc = activeSidechat {
            model = sc.model
            effort = sc.effort
        } else {
            model = !draftModel.isEmpty ? draftModel : (parentSession?.model ?? "default")
            effort = !draftEffort.isEmpty ? draftEffort : parentSession?.effort
        }
        let shortModel = model.split(separator: "/").last.map(String.init) ?? model
        if let effort, !effort.isEmpty {
            return "\(shortModel) · \(effort)"
        }
        return shortModel
    }

    private var hasUploadingAttachment: Bool {
        pendingAttachments.contains(where: \.isUploading)
    }

    private var uploadedAttachmentRefs: [ArtifactRef] {
        pendingAttachments.compactMap(\.uploadedRef)
    }

    private var canSubmitDraft: Bool {
        let hasText = !draftPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasUploaded = !uploadedAttachmentRefs.isEmpty
        return (hasText || hasUploaded) && !isSending && !hasUploadingAttachment
    }

    /// Resolves parent session's workspace context so `file://` links and artifacts inside Side Chat
    /// open cleanly in `FilePreviewSheetView`.
    private var filePreviewContext: FilePreviewTarget {
        let projectRepo = parentSession?.projectId.flatMap { pid in
            store.snapshot.projects.first(where: { $0.id == pid })?.repoPath
        }
        return FilePreviewTarget(
            sessionId: selectedSidechatId ?? parentSessionId,
            nodeId: activeSidechat?.nodeId ?? parentSession?.nodeId,
            cwd: parentSession?.worktreePath ?? projectRepo
        )
    }

    private var liveStreamText: String {
        guard let sid = selectedSidechatId else { return "" }
        let wsLive = store.liveStream.streamingTextBySession[sid] ?? ""
        if wsLive.count >= polledLiveText.count && !wsLive.isEmpty {
            return wsLive
        }
        return polledLiveText.isEmpty ? wsLive : polledLiveText
    }

    private var liveStreamThinking: String {
        guard let sid = selectedSidechatId else { return "" }
        let wsThinking = store.liveStream.streamingThinkingBySession[sid] ?? ""
        if wsThinking.count >= polledLiveThinking.count && !wsThinking.isEmpty {
            return wsThinking
        }
        return polledLiveThinking.isEmpty ? wsThinking : polledLiveThinking
    }

    private var isSidechatRunning: Bool {
        activeSidechat?.isActiveTurn == true || !liveStreamText.isEmpty || !liveStreamThinking.isEmpty
    }

    private var selectedDurableVersion: Int {
        guard let sid = selectedSidechatId else { return 0 }
        return store.liveStream.durableEventVersionBySession[sid] ?? 0
    }

    private var starterQuestionChips: [(id: String, title: String, prompt: String)] {
        [
            (
                "summarize",
                L10n.t("Summarize progress", "总结当前进展"),
                L10n.t("Summarize the main session's current progress and open questions in 3 bullets.", "用 3 条要点总结当前主会话的进展与待确认项。")
            ),
            (
                "risks",
                L10n.t("Check edge cases", "排查边界风险"),
                L10n.t("What edge cases or regressions should we watch out for in this change?", "这次改动有哪些需要重点防范的边界情况或回归风险？")
            ),
            (
                "tests",
                L10n.t("Suggest test cases", "补充测试用例"),
                L10n.t("Suggest concise unit and E2E test cases to verify the current implementation.", "为当前实现补充精炼的单元测试与端到端测试用例。")
            ),
            (
                "explain",
                L10n.t("Explain architecture", "梳理架构链路"),
                L10n.t("Walk me through the key components and data flow touched in this session.", "梳理一下当前会话涉及的关键模块与数据流。")
            ),
        ]
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                tabStrip
                Divider().overlay(NousTheme.hairline)

                if let err = errorMessage, !err.isEmpty {
                    errorBanner(err) { errorMessage = nil }
                }

                if let vErr = voiceErrorMessage, !vErr.isEmpty {
                    errorBanner(vErr) { voiceErrorMessage = nil }
                }

                if selectedSidechatId == nil {
                    newSidechatIntroBody
                } else {
                    sidechatMessagesBody
                }

                if isDictating {
                    dictationHUD
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }

                Divider().overlay(NousTheme.hairline)
                composerBar
            }
            .background(NousTheme.canvas.ignoresSafeArea())
            .environment(\.nousFilePreviewContext, filePreviewContext)
            .navigationTitle(L10n.t("Side Chat", "旁聊"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let current = activeSidechat, !current.closed {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            Haptics.light()
                            Task { await closeCurrentSidechat(current) }
                        } label: {
                            Text(L10n.t("Close Chat", "关闭旁聊"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        .accessibilityIdentifier("sidechat-close-thread-button")
                    }
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("sidechat-done-button")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .task(id: parentSessionId) {
            initializeDraftModelFromParentIfNeeded()
            refreshClipboardImageState()
            await loadSidechats()
        }
        .onChange(of: selectedSidechatId) { _, nextId in
            stopActiveTurnTracking()
            historyLoadError = nil
            polledLiveText = ""
            polledLiveThinking = ""
            scrollController.resetForSession(startAtTop: false, hasHighlightTurn: false)
            if let nextId {
                Task { await loadEventsAndTrackActiveTurn(sidechatId: nextId) }
            }
        }
        .onChange(of: selectedDurableVersion) { _, _ in
            guard let sid = selectedSidechatId else { return }
            Task { await refreshSidechatEventsSnapshot(sidechatId: sid) }
        }
        .onChange(of: selectedPhotoItems) { _, items in
            guard !items.isEmpty else { return }
            let batch = items
            selectedPhotoItems = []
            Task {
                for item in batch {
                    await attachPhotoPickerItem(item)
                }
            }
        }
        .onChange(of: voiceDispatcher.errorMessage) { _, err in
            guard let err, !err.isEmpty else { return }
            Haptics.error()
            voiceErrorMessage = err
            isDictating = false
            dictationStartedAt = nil
        }
        .onChange(of: scenePhase) { _, nextPhase in
            if nextPhase == .active {
                refreshClipboardImageState()
            } else if isDictating {
                cancelDictation()
            }
        }
        .onDisappear {
            stopActiveTurnTracking()
            cancelDictation()
        }
        .photosPicker(
            isPresented: $showPhotoPicker,
            selection: $selectedPhotoItems,
            maxSelectionCount: 5,
            matching: .images
        )
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            handleFileImportResult(result)
        }
        #if canImport(UIKit)
        .sheet(isPresented: $showCameraPicker) {
            SideChatCameraPickerSheet { image in
                showCameraPicker = false
                if let image, let jpeg = image.jpegData(compressionQuality: 0.85) {
                    Task {
                        await attachRawImageData(jpeg, filename: "camera-\(Int(Date().timeIntervalSince1970)).jpg")
                    }
                }
            } onCancel: {
                showCameraPicker = false
            }
            .ignoresSafeArea()
        }
        #endif
        .sheet(isPresented: $showPromptPresetsSheet) {
            SideChatPromptPresetsSheet(
                templates: store.promptTemplates,
                presets: starterQuestionChips
            ) { selectedText in
                showPromptPresetsSheet = false
                if draftPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    draftPrompt = selectedText
                } else {
                    draftPrompt = draftPrompt.trimmingCharacters(in: .newlines) + "\n\n" + selectedText
                }
            }
        }
        .sheet(isPresented: $showModelPickerSheet) {
            SideChatModelPickerSheet(
                store: store,
                nodeId: effectiveNodeId,
                initialProvider: activeSidechat?.provider ?? (draftProvider.isEmpty ? (parentSession?.provider ?? "") : draftProvider),
                initialModel: activeSidechat?.model ?? (draftModel.isEmpty ? (parentSession?.model ?? "") : draftModel),
                initialEffort: activeSidechat?.effort ?? (draftEffort.isEmpty ? (parentSession?.effort ?? "") : draftEffort),
                isExistingThread: activeSidechat != nil
            ) { provider, model, effort in
                Task {
                    await applyModelSelection(provider: provider, model: model, effort: effort)
                }
            }
        }
        .sheet(isPresented: $showHistorySheet) {
            SideChatHistorySheet(
                closedSidechats: closedSidechats,
                onReopen: { sc in
                    Task { await reopenClosedSidechat(sc) }
                },
                onDelete: { sc in
                    Task { await deleteSidechatRecord(sc) }
                }
            )
        }
        .sheet(item: $lightboxArtifact) { artifact in
            ImageLightboxSheet(artifact: artifact, store: store)
        }
        .sheet(item: $inspectedToolCall) { call in
            ToolCallDetailSheet(call: call)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("sidechat-sheet")
    }

    private func errorBanner(_ text: String, onDismiss: @escaping () -> Void) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(NousTheme.warn)
            Text(text)
                .font(.caption)
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(2)
            Spacer()
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NousTheme.inkSecondary)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(NousTheme.warn.opacity(0.11))
    }

    // MARK: - Top Tab Strip (+ Closed History Button)

    private var tabStrip: some View {
        HStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Button {
                        Haptics.selection()
                        selectedSidechatId = nil
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "plus.bubble")
                                .font(.caption2.weight(.semibold))
                            Text(L10n.t("New", "新建"))
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(selectedSidechatId == nil ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(
                            selectedSidechatId == nil ? NousTheme.primaryButtonBg : NousTheme.surfaceElevated,
                            in: Capsule()
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("sidechat-new-tab")

                    ForEach(openSidechats) { sc in
                        let isSelected = selectedSidechatId == sc.id
                        Button {
                            Haptics.selection()
                            selectedSidechatId = sc.id
                        } label: {
                            HStack(spacing: 5) {
                                if sc.isActiveTurn {
                                    Circle()
                                        .fill(NousTheme.accent)
                                        .frame(width: 6, height: 6)
                                }
                                Text(sc.displayTitle)
                                    .font(.caption.weight(isSelected ? .semibold : .medium))
                                    .lineLimit(1)
                                    .frame(maxWidth: 148)
                            }
                            .foregroundStyle(isSelected ? NousTheme.accent : NousTheme.inkSecondary)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(
                                isSelected ? NousTheme.accentSoft : NousTheme.surfaceElevated,
                                in: Capsule()
                            )
                            .overlay(
                                Capsule()
                                    .strokeBorder(isSelected ? NousTheme.accent.opacity(0.35) : Color.clear, lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("sidechat-tab-\(sc.id)")
                    }
                }
                .padding(.leading, 14)
                .padding(.trailing, 8)
                .padding(.vertical, 9)
            }

            Divider()
                .frame(height: 22)
                .overlay(NousTheme.hairline)

            Button {
                Haptics.light()
                showHistorySheet = true
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "clock.arrow.circlepath")
                        .font(.caption.weight(.semibold))
                    if !closedSidechats.isEmpty {
                        Text("\(closedSidechats.count)")
                            .font(.caption2.monospacedDigit().weight(.bold))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }
                }
                .foregroundStyle(closedSidechats.isEmpty ? NousTheme.inkSecondary : NousTheme.accent)
                .padding(.horizontal, 12)
                .frame(minHeight: 38)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Closed side chat history", "已关闭旁聊历史"))
            .accessibilityIdentifier("sidechat-history-button")
        }
        .background(NousTheme.surface)
    }

    // MARK: - New Side Chat Draft Body

    private var newSidechatIntroBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .fill(NousTheme.accentSoft)
                            .frame(width: 40, height: 40)
                        Image(systemName: "bubble.left.and.text.bubble.right.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L10n.t("Ask Without Interrupting", "随时提问，不打断主线"))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Text(L10n.t(
                            "Side chats share context with this session and run in parallel while the main turn stays untouched.",
                            "旁聊共享当前会话上下文并独立并行运行，不会打断正在执行的主会话轮次。"
                        ))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(14)
                .calmCard(cornerRadius: 14)

                // Starter Question Chips
                VStack(alignment: .leading, spacing: 8) {
                    Text(L10n.t("Quick Starters", "快捷提问"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)

                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                        ForEach(starterQuestionChips, id: \.id) { chip in
                            Button {
                                Haptics.selection()
                                draftPrompt = chip.prompt
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "sparkles")
                                        .font(.caption2)
                                        .foregroundStyle(NousTheme.accent)
                                    Text(chip.title)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .lineLimit(1)
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 9)
                                .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                                        .strokeBorder(NousTheme.hairline, lineWidth: 1)
                                )
                            }
                            .buttonStyle(CalmPressButtonStyle())
                            .accessibilityIdentifier("sidechat-starter-chip-\(chip.id)")
                        }
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("sidechat-starter-chips")

                Toggle(isOn: $allowToolsInNewSidechat) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L10n.t("Allow Read-Only Tool Checks", "允许执行只读工具检查"))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Text(L10n.t(
                            "When off, replies answer purely from conversation context (faster).",
                            "关闭时仅基于上下文快速回答；开启后可辅助检索代码。"
                        ))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
                .tint(NousTheme.accent)
                .padding(14)
                .calmCard(cornerRadius: 14)
                .accessibilityIdentifier("sidechat-can-run-toggle")

                if isLoadingList {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(L10n.t("Loading existing side chats…", "正在加载已有旁聊…"))
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
            }
            .padding(16)
        }
    }

    // MARK: - Active Side Chat Messages (Shared Timeline & Paginated Scroll Geometry)

    private var sidechatMessagesBody: some View {
        ScrollViewReader { proxy in
            ZStack(alignment: .bottomTrailing) {
                sidechatScrollContainer(proxy: proxy)

                ScrollToBottomFloatingButton(scrollController: scrollController) {
                    scrollController.requestScrollToBottom(animated: !reduceMotion)
                }
            }
            .onChange(of: liveStreamText) { _, newText in
                if !newText.isEmpty {
                    scrollController.requestScrollToBottomIfPinned(animated: false)
                }
            }
            .onChange(of: liveStreamThinking) { _, newThinking in
                if !newThinking.isEmpty {
                    scrollController.requestScrollToBottomIfPinned(animated: false)
                }
            }
        }
    }

    @ViewBuilder
    private func sidechatScrollContainer(proxy: ScrollViewProxy) -> some View {
        let activeSid = selectedSidechatId ?? "draft"
        if #available(iOS 18.0, *) {
            IOS18ConversationScrollContainer(
                sessionId: activeSid,
                initialAnchor: .bottom,
                proxy: proxy,
                bottomAnchorId: "sidechat-bottom",
                scrollController: scrollController,
                canLoadMore: hasMoreEarlierEvents,
                isLoadingMore: isLoadingEarlierEvents,
                onTriggerLoadMore: {
                    triggerLoadEarlierSidechatEvents(proxy: proxy, isManualTap: false)
                }
            ) {
                sidechatTimelineContent(proxy: proxy)
            }
        } else {
            ScrollView {
                sidechatTimelineContent(proxy: proxy)
            }
            .defaultScrollAnchor(.bottom)
            .background(NousTheme.canvas)
            .scrollDismissesKeyboard(.interactively)
            .onAppear {
                scrollController.performScrollToBottom = { animated in
                    if animated {
                        withAnimation(.easeOut(duration: 0.18)) {
                            proxy.scrollTo("sidechat-bottom", anchor: .bottom)
                        }
                    } else {
                        proxy.scrollTo("sidechat-bottom", anchor: .bottom)
                    }
                }
            }
            .onDisappear {
                scrollController.performScrollToBottom = nil
            }
        }
    }

    @ViewBuilder
    private func sidechatTimelineContent(proxy: ScrollViewProxy) -> some View {
        LazyVStack(alignment: .leading, spacing: 12) {
            sidechatPaginationHeader(proxy: proxy)

            if isLoadingEvents && timelineItems.isEmpty {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small).tint(NousTheme.accent)
                    Text(L10n.t("Loading messages…", "正在加载消息…"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 28)
            } else if timelineItems.isEmpty && !isSidechatRunning {
                Text(L10n.t("Waiting for reply…", "等待回复中…"))
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 28)
            }

            ForEach(timelineItems) { item in
                switch item {
                case .event(let ev):
                    sidechatEventRow(ev)
                        .id(item.id)
                case .toolGroup(_, let calls):
                    ToolGroupRowView(calls: calls, initiallyExpanded: false) { tapped in
                        Haptics.light()
                        inspectedToolCall = tapped
                    }
                    .equatable()
                    .id(item.id)
                case .subagentOverview(_, let lanes):
                    SubagentOverviewCardView(lanes: lanes) { _ in }
                        .id(item.id)
                }
            }

            if isSidechatRunning {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(NousTheme.accent)
                        Text(
                            !liveStreamText.isEmpty
                                ? L10n.t("Streaming reply…", "正在输出回复…")
                                : L10n.t("Thinking…", "正在思考与执行…")
                        )
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)

                        Spacer(minLength: 4)

                        if let sid = selectedSidechatId {
                            Button {
                                Haptics.warning()
                                Task { await cancelActiveSidechatTurn(sidechatId: sid) }
                            } label: {
                                Label(L10n.t("Stop", "停止"), systemImage: "stop.circle.fill")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(NousTheme.danger)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(NousTheme.danger.opacity(0.11), in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .disabled(isCancelling)
                            .accessibilityIdentifier("sidechat-live-stop-button")
                        }
                    }

                    if !liveStreamThinking.isEmpty {
                        ThinkingDisclosureCard(text: liveStreamThinking, isLive: true, initiallyExpanded: true)
                    }

                    if !liveStreamText.isEmpty {
                        MarkdownContentView(
                            text: liveStreamText,
                            store: store,
                            density: .compact,
                            isStreaming: true
                        )
                        .equatable()
                        .environment(\.nousFilePreviewContext, filePreviewContext)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .calmCard(cornerRadius: 13)
                .id("sidechat-live-tail")
            }

            Color.clear
                .frame(height: 1)
                .id("sidechat-bottom")
                .modifier(LegacyBottomPinFallbackModifier(scrollController: scrollController))
        }
        .padding(14)
    }

    @ViewBuilder
    private func sidechatPaginationHeader(proxy: ScrollViewProxy) -> some View {
        if hasMoreEarlierEvents {
            VStack(spacing: 6) {
                Color.clear
                    .frame(height: 1)
                    .modifier(LegacyTopPaginationSentinelModifier(
                        scrollController: scrollController,
                        canLoadMore: hasMoreEarlierEvents,
                        isLoadingMore: isLoadingEarlierEvents
                    ) {
                        triggerLoadEarlierSidechatEvents(proxy: proxy, isManualTap: false)
                    })

                if historyLoadError != nil && !isLoadingEarlierEvents {
                    HStack {
                        Spacer()
                        Button {
                            triggerLoadEarlierSidechatEvents(proxy: proxy, isManualTap: true)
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
                        .accessibilityIdentifier("sidechat-history-retry-button")
                        Spacer()
                    }
                }

                HStack {
                    Spacer()
                    Button {
                        triggerLoadEarlierSidechatEvents(proxy: proxy, isManualTap: true)
                    } label: {
                        HStack(spacing: 6) {
                            if isLoadingEarlierEvents {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "clock.arrow.circlepath")
                                    .font(.caption2)
                            }
                            Text(
                                isLoadingEarlierEvents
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
                    .disabled(isLoadingEarlierEvents)
                    .accessibilityIdentifier("sidechat-load-earlier-button")
                    Spacer()
                }
            }
            .padding(.top, 2)
        } else if hasLoadedEarlierEvents && !timelineItems.isEmpty {
            HStack(spacing: 8) {
                Rectangle().fill(NousTheme.hairline).frame(height: 1)
                Text(L10n.t("Beginning of side chat", "已到达旁聊起点"))
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkTertiary)
                    .fixedSize()
                Rectangle().fill(NousTheme.hairline).frame(height: 1)
            }
            .padding(.vertical, 4)
            .accessibilityIdentifier("sidechat-beginning-cap")
        }
    }

    private func triggerLoadEarlierSidechatEvents(proxy: ScrollViewProxy, isManualTap: Bool) {
        guard let sid = selectedSidechatId,
              hasMoreEarlierEvents,
              !isLoadingEarlierEvents,
              let earliestSeq = activePagination.earliestLoadedSeq,
              earliestSeq > 1 else { return }

        if isManualTap { Haptics.light() }
        historyLoadError = nil

        let anchorId = timelineItems.first?.id
        let token = scrollController.beginPrependCapture(anchorId: anchorId)
        isLoadingEarlierBySidechat[sid] = true

        Task { @MainActor in
            defer { isLoadingEarlierBySidechat[sid] = false }
            do {
                let res = try await store.fetchSidechatEvents(
                    sidechatId: sid,
                    beforeSeq: earliestSeq,
                    turnsLimit: 5,
                    maxEvents: 120
                )
                guard selectedSidechatId == sid else {
                    var state = paginationBySidechat[sid] ?? SessionEventPaginationState()
                    state.applyOlderPage(older: res.events, hasMore: res.hasMore)
                    paginationBySidechat[sid] = state
                    return
                }

                var state = paginationBySidechat[sid] ?? SessionEventPaginationState()
                let merged = state.applyOlderPage(older: res.events, hasMore: res.hasMore)
                paginationBySidechat[sid] = state

                guard scrollController.prependToken == token else { return }

                if merged.didPrepend {
                    let canRestoreNearTop =
                        scrollController.currentOffsetY < 320
                        && !scrollController.isUserScrollingDown
                        && !scrollController.isPinnedToBottom
                    if canRestoreNearTop {
                        if let anchorId {
                            await Task.yield()
                            guard scrollController.prependToken == token,
                                  scrollController.currentOffsetY < 320,
                                  !scrollController.isUserScrollingDown,
                                  !scrollController.isPinnedToBottom else {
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
                            Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(45))
                                guard selectedSidechatId == sid,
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
            } catch {
                scrollController.cancelPrependRestore()
                historyLoadError = error.localizedDescription
            }
        }
    }

    @ViewBuilder
    private func sidechatEventRow(_ ev: SessionEvent) -> some View {
        switch ev.kind {
        case "user_msg", "user_steer":
            let rawText = ev.textContent ?? ""
            let imageArtifacts = ev.artifacts.filter(\.isImage)
            let fileArtifacts = ev.artifacts.filter { !$0.isImage }
            let precomputed = PrecomputedUserRowData(
                rawText: rawText,
                systemEnvelope: nil,
                parsedUserMessage: ChannelMessageParser.parse(
                    rawText,
                    sessionSource: "sidechat",
                    isDelegationSession: false
                ),
                imageArtifacts: imageArtifacts,
                fileArtifacts: fileArtifacts
            )
            UserMessageRowView(
                event: ev,
                precomputed: precomputed,
                store: store,
                isFindMatch: false,
                isActiveFindMatch: false,
                activeFindQuery: "",
                compact: true,
                onTapArtifact: { tapped in lightboxArtifact = tapped },
                onSelectText: { _ in },
                onRollback: nil
            )
            .equatable()

        case "thinking":
            if let text = ev.textContent?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                ThinkingDisclosureCard(text: text, isLive: false, initiallyExpanded: false)
            }

        case "assistant_final", "assistant_msg":
            let rawText = ev.textContent ?? ""
            let extracted = AssistantDirectiveParser.extractQuickReplyOptions(rawText)
            let embeddedThinking = ev.payload["thinkingText"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            let showEmbeddedThinking = (embeddedThinking?.isEmpty == false)
                && !turnsWithDedicatedThinking.contains(ev.turnIndex)
            let policyRejections = ev.payload["policyRejections"]?.arrayValue ?? []
            let precomputed = PrecomputedAssistantRowData(
                rawText: rawText,
                displayMarkdown: extracted.cleanedMarkdown,
                quickReplyOptions: [],
                embeddedThinking: embeddedThinking,
                showEmbeddedThinking: showEmbeddedThinking,
                policyRejections: policyRejections
            )
            if !precomputed.displayMarkdown.isEmpty || !ev.artifacts.isEmpty || !policyRejections.isEmpty || showEmbeddedThinking {
                AssistantMessageRowView(
                    event: ev,
                    precomputed: precomputed,
                    store: store,
                    botName: parentBot?.name ?? "Nous",
                    botSeed: parentBot?.slug ?? parentSession?.botId ?? "nous",
                    modelLabel: activeSidechat.map { $0.model.split(separator: "/").last.map(String.init) ?? $0.model },
                    matchIndex: nil,
                    totalFindMatches: 0,
                    isFindMatch: false,
                    isActiveFindMatch: false,
                    isSessionReadOnly: true,
                    density: .compact,
                    showHeader: false,
                    sidechatInsertAction: onInsertIntoMainComposer.map { handler in
                        {
                            let quote = formatConclusionForMainComposer(rawText)
                            handler(quote)
                            dismiss()
                        }
                    },
                    useSidechatCompactFooter: true,
                    onSendQuickReply: { _ in },
                    onSelectText: {},
                    onShareReply: {},
                    onCopyFullTranscript: {},
                    onShareFullTranscript: {}
                )
                .equatable()
                .environment(\.nousFilePreviewContext, filePreviewContext)
            }

        case "error", "job_state":
            if ev.kind == "error" || ev.isInterruptedUnknownJobState {
                let hasFinalForTurn = activeEvents.contains {
                    $0.turnIndex == ev.turnIndex && $0.kind == "assistant_final"
                }
                let preservedPartial = hasFinalForTurn ? nil : ev.partialText
                ConversationErrorRowView(
                    event: ev,
                    preservedPartial: preservedPartial,
                    store: store
                )
            }

        case "cancelled":
            HStack(spacing: 6) {
                Image(systemName: "stop.circle")
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkTertiary)
                Text(L10n.t("Turn cancelled", "本轮生成已取消"))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .calmCard(cornerRadius: 11)

        default:
            EmptyView()
        }
    }

    // MARK: - Voice Dictation HUD

    private var dictationHUD: some View {
        VStack(spacing: 6) {
            HStack(spacing: 8) {
                Circle()
                    .fill(NousTheme.danger)
                    .frame(width: 8, height: 8)
                Text(L10n.t("Listening… tap Done to insert", "正在语音转写… 点击完成插入"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Spacer()
                if let started = dictationStartedAt {
                    TimelineView(.periodic(from: .now, by: 0.25)) { ctx in
                        let secs = max(0, Int(ctx.date.timeIntervalSince(started)))
                        Text(String(format: "0:%02d", secs))
                            .font(.caption.monospacedDigit().weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
                Button(L10n.t("Cancel", "取消")) {
                    cancelDictation()
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.inkSecondary)
                .buttonStyle(.plain)

                Button(L10n.t("Done", "完成")) {
                    Task { await finishDictation() }
                }
                .font(.caption.weight(.bold))
                .foregroundStyle(NousTheme.accent)
                .buttonStyle(.plain)
                .accessibilityIdentifier("sidechat-voice-done-button")
            }
            AudioWaveformView(level: voiceDispatcher.audioLevel, isListening: voiceDispatcher.isListening)
                .frame(height: 26)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(NousTheme.surfaceElevated)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("sidechat-voice-hud")
    }

    // MARK: - Full-Parity Composer Bar

    private var composerBar: some View {
        VStack(spacing: 8) {
            // Top Compact Controls Strip: Model & Effort Switcher Pill + Clipboard Image Paste Chip
            HStack(spacing: 8) {
                Button {
                    Haptics.light()
                    showModelPickerSheet = true
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "cpu")
                            .font(.caption2.weight(.semibold))
                        Text(effectiveModelPillLabel)
                            .font(.caption2.monospaced().weight(.semibold))
                            .lineLimit(1)
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.system(size: 9, weight: .semibold))
                    }
                    .foregroundStyle(NousTheme.accent)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(NousTheme.accentSoft, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("sidechat-model-picker-pill")

                if clipboardHasImage {
                    Button {
                        Haptics.selection()
                        pasteClipboardImage()
                    } label: {
                        Label(L10n.t("Paste Image", "粘贴剪贴板图片"), systemImage: "doc.on.clipboard")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(NousTheme.surfaceElevated, in: Capsule())
                            .overlay(Capsule().strokeBorder(NousTheme.hairline, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("sidechat-paste-clipboard-image-chip")
                }

                Spacer(minLength: 4)

                if isSidechatRunning {
                    Text(L10n.t("Follow-up queues cleanly", "追问将顺畅排队"))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                }
            }
            .padding(.horizontal, 14)

            // Pending Attachment Thumbnail / File Chip Tray
            if !pendingAttachments.isEmpty {
                pendingAttachmentsTray
            }

            // Main Input Row: [+] Menu | TextField | Voice Mic | Stop (if running) | Send
            HStack(alignment: .bottom, spacing: 8) {
                Menu {
                    Button {
                        Haptics.light()
                        showPhotoPicker = true
                    } label: {
                        Label(L10n.t("Photos (Multi-Select)", "相册图片（可多选）"), systemImage: "photo.on.rectangle.angled")
                    }
                    .accessibilityIdentifier("sidechat-menu-photos")

                    #if canImport(UIKit)
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button {
                            Haptics.light()
                            showCameraPicker = true
                        } label: {
                            Label(L10n.t("Take Photo", "拍照上传"), systemImage: "camera")
                        }
                        .accessibilityIdentifier("sidechat-menu-camera")
                    }
                    #endif

                    Button {
                        Haptics.light()
                        showFileImporter = true
                    } label: {
                        Label(L10n.t("Choose File / Document", "选择文件 / 文档"), systemImage: "doc.badge.plus")
                    }
                    .accessibilityIdentifier("sidechat-menu-files")

                    #if canImport(UIKit)
                    Button {
                        Haptics.light()
                        pasteClipboardImage()
                    } label: {
                        Label(L10n.t("Paste Clipboard Image", "粘贴剪贴板图片"), systemImage: "doc.on.clipboard")
                    }
                    .accessibilityIdentifier("sidechat-menu-paste-image")
                    #endif

                    Divider()

                    Button {
                        Haptics.light()
                        showPromptPresetsSheet = true
                    } label: {
                        Label(L10n.t("Prompt Templates & Presets", "提示词模板与预设"), systemImage: "text.badge.plus")
                    }
                    .accessibilityIdentifier("sidechat-menu-templates")
                } label: {
                    Group {
                        if hasUploadingAttachment {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "plus")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                    }
                    .frame(width: 34, height: 34)
                    .background(NousTheme.surfaceElevated, in: Circle())
                    .overlay(Circle().strokeBorder(NousTheme.hairline, lineWidth: 1))
                }
                .accessibilityLabel(L10n.t("Attach or insert template", "添加附件或模板"))
                .accessibilityIdentifier("sidechat-attach-button")

                TextField(
                    selectedSidechatId == nil
                        ? L10n.t("Ask a parallel side question…", "提出旁聊问题，不打断主线…")
                        : L10n.t("Follow up in side chat…", "继续追问…"),
                    text: $draftPrompt,
                    axis: .vertical
                )
                .font(.subheadline)
                .lineLimit(1...5)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(NousTheme.hairline, lineWidth: 1))
                .accessibilityIdentifier("sidechat-composer-field")

                Button {
                    toggleDictation()
                } label: {
                    Image(systemName: isDictating ? "waveform.circle.fill" : "mic.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(isDictating ? NousTheme.danger : NousTheme.accent)
                        .frame(width: 34, height: 34)
                        .background(
                            isDictating ? NousTheme.danger.opacity(0.14) : NousTheme.accentSoft,
                            in: Circle()
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isDictating ? L10n.t("Stop dictation", "结束语音输入") : L10n.t("Voice dictation", "语音输入"))
                .accessibilityIdentifier("sidechat-voice-button")

                if isSidechatRunning, let sid = selectedSidechatId {
                    Button {
                        Haptics.warning()
                        Task { await cancelActiveSidechatTurn(sidechatId: sid) }
                    } label: {
                        Group {
                            if isCancelling {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(.white)
                            } else {
                                Image(systemName: "stop.fill")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(.white)
                            }
                        }
                        .frame(width: 34, height: 34)
                        .background(NousTheme.dangerButtonFill, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isCancelling)
                    .accessibilityLabel(L10n.t("Stop side chat turn", "停止旁聊任务"))
                    .accessibilityIdentifier("sidechat-cancel-button")
                }

                Button {
                    guard canSubmitDraft else { return }
                    Haptics.medium()
                    let text = draftPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
                    Task { await submitPrompt(text) }
                } label: {
                    Group {
                        if isSending {
                            ProgressView()
                                .controlSize(.small)
                                .tint(NousTheme.primaryButtonFg)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(NousTheme.primaryButtonFg)
                        }
                    }
                    .frame(width: 34, height: 34)
                    .background(
                        canSubmitDraft ? NousTheme.primaryButtonBg : NousTheme.inkTertiary.opacity(0.35),
                        in: Circle()
                    )
                }
                .buttonStyle(.plain)
                .disabled(!canSubmitDraft)
                .accessibilityLabel(L10n.t("Send side chat message", "发送旁聊消息"))
                .accessibilityIdentifier("sidechat-send-button")
            }
            .padding(.horizontal, 14)
        }
        .padding(.vertical, 10)
        .background(NousTheme.surface)
    }

    private var pendingAttachmentsTray: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(pendingAttachments) { item in
                    ZStack(alignment: .topTrailing) {
                        Group {
                            if item.isImage {
                                #if canImport(UIKit)
                                if let thumb = item.thumbnail {
                                    Image(uiImage: thumb)
                                        .resizable()
                                        .scaledToFill()
                                        .frame(width: 58, height: 58)
                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                } else {
                                    fallbackImageTile
                                }
                                #else
                                fallbackImageTile
                                #endif
                            } else {
                                HStack(spacing: 6) {
                                    Image(systemName: "doc.fill")
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.accent)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(item.filename)
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(NousTheme.inkPrimary)
                                            .lineLimit(1)
                                        Text(ByteCountFormatter.string(fromByteCount: Int64(item.rawData.count), countStyle: .file))
                                            .font(.caption2.monospacedDigit())
                                            .foregroundStyle(NousTheme.inkTertiary)
                                    }
                                }
                                .padding(.horizontal, 10)
                                .frame(height: 58)
                                .frame(maxWidth: 160)
                                .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .strokeBorder(NousTheme.hairline, lineWidth: 1)
                                )
                            }
                        }
                        .overlay {
                            switch item.state {
                            case .uploading:
                                ZStack {
                                    Color.black.opacity(0.45)
                                    ProgressView()
                                        .controlSize(.small)
                                        .tint(.white)
                                }
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                            case .failed:
                                Button {
                                    Haptics.medium()
                                    Task { await retryUploadAttachment(id: item.id) }
                                } label: {
                                    ZStack {
                                        Color.red.opacity(0.75)
                                        VStack(spacing: 2) {
                                            Image(systemName: "arrow.clockwise")
                                                .font(.caption.weight(.bold))
                                            Text(L10n.t("Retry", "重试"))
                                                .font(.system(size: 9, weight: .bold))
                                        }
                                        .foregroundStyle(.white)
                                    }
                                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("sidechat-attachment-retry-\(item.id)")

                            case .uploaded:
                                EmptyView()
                            }
                        }
                        .onTapGesture {
                            if item.isImage, let ref = item.uploadedRef {
                                lightboxArtifact = ref
                            }
                        }

                        Button {
                            Haptics.light()
                            pendingAttachments.removeAll(where: { $0.id == item.id })
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption)
                                .symbolRenderingMode(.palette)
                                .foregroundStyle(.white, Color.black.opacity(0.78))
                                .frame(width: 24, height: 24)
                        }
                        .buttonStyle(.plain)
                        .offset(x: 6, y: -6)
                        .accessibilityLabel(L10n.t("Remove attachment", "移除附件"))
                        .accessibilityIdentifier("sidechat-attachment-remove-\(item.id)")
                    }
                    .padding(.top, 6)
                    .padding(.trailing, 4)
                }
            }
            .padding(.horizontal, 14)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("sidechat-pending-attachments-tray")
    }

    private var fallbackImageTile: some View {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(NousTheme.surfaceElevated)
            .frame(width: 58, height: 58)
            .overlay(Image(systemName: "photo").foregroundStyle(NousTheme.inkSecondary))
    }

    // MARK: - Attachment Pipelines (Photos, Camera, Files, Clipboard, Retry)

    private func refreshClipboardImageState() {
        #if canImport(UIKit)
        clipboardHasImage = UIPasteboard.general.hasImages
        #endif
    }

    private func pasteClipboardImage() {
        #if canImport(UIKit)
        guard let image = UIPasteboard.general.image,
              let data = image.jpegData(compressionQuality: 0.85) else {
            errorMessage = L10n.t("No image found in clipboard.", "剪贴板中没有图片。")
            return
        }
        Task {
            await attachRawImageData(data, filename: "clipboard-\(Int(Date().timeIntervalSince1970)).jpg")
        }
        #endif
    }

    private func attachPhotoPickerItem(_ item: PhotosPickerItem) async {
        guard let rawData = try? await item.loadTransferable(type: Data.self), !rawData.isEmpty else {
            return
        }
        await attachRawImageData(rawData, filename: "photo-\(Int(Date().timeIntervalSince1970)).jpg")
    }

    private func attachRawImageData(_ rawData: Data, filename: String) async {
        let processed = await Task.detached(priority: .userInitiated) {
            Self.downsampleImageWithImageIO(rawData: rawData)
        }.value

        let attachmentId = UUID().uuidString
        let finalFilename = filename.hasSuffix(".\(processed.fileExtension)")
            ? filename
            : "photo-\(Int(Date().timeIntervalSince1970)).\(processed.fileExtension)"
        #if canImport(UIKit)
        let thumb = processed.thumbnailCGImage.map { UIImage(cgImage: $0) }
        let entry = SideChatPendingAttachment(
            id: attachmentId,
            filename: finalFilename,
            mimeType: processed.mimeType,
            rawData: processed.uploadData,
            isImage: true,
            thumbnail: thumb,
            state: .uploading
        )
        #else
        let entry = SideChatPendingAttachment(
            id: attachmentId,
            filename: finalFilename,
            mimeType: processed.mimeType,
            rawData: processed.uploadData,
            isImage: true,
            state: .uploading
        )
        #endif
        pendingAttachments.append(entry)
        await uploadPendingAttachment(id: attachmentId)
    }

    private func handleFileImportResult(_ result: Result<[URL], Error>) {
        switch result {
        case .failure(let err):
            errorMessage = err.localizedDescription
        case .success(let urls):
            Task {
                for url in urls.prefix(5) {
                    await attachFileURL(url)
                }
            }
        }
    }

    private func attachFileURL(_ url: URL) async {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url), !data.isEmpty else {
            errorMessage = L10n.t("Unable to read selected file.", "无法读取所选文件。")
            return
        }
        let filename = url.lastPathComponent
        let utType = UTType(filenameExtension: url.pathExtension)
        let mime = utType?.preferredMIMEType ?? "application/octet-stream"
        if mime.hasPrefix("image/") {
            await attachRawImageData(data, filename: filename)
            return
        }
        let attachmentId = UUID().uuidString
        #if canImport(UIKit)
        let entry = SideChatPendingAttachment(
            id: attachmentId,
            filename: filename,
            mimeType: mime,
            rawData: data,
            isImage: false,
            thumbnail: nil,
            state: .uploading
        )
        #else
        let entry = SideChatPendingAttachment(
            id: attachmentId,
            filename: filename,
            mimeType: mime,
            rawData: data,
            isImage: false,
            state: .uploading
        )
        #endif
        pendingAttachments.append(entry)
        await uploadPendingAttachment(id: attachmentId)
    }

    private func retryUploadAttachment(id: String) async {
        guard let idx = pendingAttachments.firstIndex(where: { $0.id == id }) else { return }
        pendingAttachments[idx].state = .uploading
        await uploadPendingAttachment(id: id)
    }

    private func uploadPendingAttachment(id: String) async {
        guard let item = pendingAttachments.first(where: { $0.id == id }) else { return }
        do {
            let ref = try await store.uploadAttachment(
                data: item.rawData,
                mimeType: item.mimeType,
                sessionId: selectedSidechatId ?? parentSessionId,
                filename: item.filename
            )
            if let idx = pendingAttachments.firstIndex(where: { $0.id == id }) {
                pendingAttachments[idx].state = .uploaded(ref)
            }
            Haptics.success()
        } catch {
            if let idx = pendingAttachments.firstIndex(where: { $0.id == id }) {
                pendingAttachments[idx].state = .failed(error.localizedDescription)
            }
            Haptics.error()
        }
    }

    private nonisolated static func downsampleImageWithImageIO(rawData: Data) -> SideChatDownsampledImage {
        guard let source = CGImageSourceCreateWithData(rawData as CFData, nil) else {
            return SideChatDownsampledImage(uploadData: rawData, mimeType: "image/jpeg", fileExtension: "jpg", thumbnailCGImage: nil)
        }
        let thumbOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 168,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        let thumbCG = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOpts as CFDictionary)

        let uploadOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 2048,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        if let uploadCG = CGImageSourceCreateThumbnailAtIndex(source, 0, uploadOpts as CFDictionary) {
            #if canImport(UIKit)
            if let jpeg = UIImage(cgImage: uploadCG).jpegData(compressionQuality: 0.82) {
                return SideChatDownsampledImage(uploadData: jpeg, mimeType: "image/jpeg", fileExtension: "jpg", thumbnailCGImage: thumbCG)
            }
            #endif
        }
        return SideChatDownsampledImage(uploadData: rawData, mimeType: "image/jpeg", fileExtension: "jpg", thumbnailCGImage: thumbCG)
    }

    // MARK: - On-Device Voice Dictation

    private func toggleDictation() {
        if isDictating {
            Task { await finishDictation() }
        } else {
            voiceErrorMessage = nil
            Haptics.medium()
            isDictating = true
            dictationStartedAt = Date()
            Task {
                await voiceDispatcher.startListening(
                    bots: store.snapshot.bots,
                    projects: store.snapshot.projects,
                    preferredBot: parentBot
                )
            }
        }
    }

    private func finishDictation() async {
        guard isDictating else { return }
        isDictating = false
        dictationStartedAt = nil
        Haptics.light()
        let routed = await voiceDispatcher.stopListeningAndFinalize()
        let spoken = routed?.prompt.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !spoken.isEmpty else { return }
        if draftPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            draftPrompt = spoken
        } else {
            draftPrompt = draftPrompt.trimmingCharacters(in: .whitespacesAndNewlines) + " " + spoken
        }
    }

    private func cancelDictation() {
        if isDictating || voiceDispatcher.isListening {
            isDictating = false
            dictationStartedAt = nil
            voiceDispatcher.cancel()
        }
    }

    // MARK: - Model & Effort Selection

    private func initializeDraftModelFromParentIfNeeded() {
        if draftProvider.isEmpty, let p = parentSession?.provider {
            draftProvider = p
        }
        if draftModel.isEmpty, let m = parentSession?.model {
            draftModel = m
        }
        if draftEffort.isEmpty, let e = parentSession?.effort {
            draftEffort = e
        }
    }

    private func applyModelSelection(provider: String?, model: String, effort: String?) async {
        let cleanModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanModel.isEmpty else { return }

        if let current = activeSidechat {
            do {
                try await store.switchSidechatModel(
                    sidechatId: current.id,
                    provider: provider,
                    model: cleanModel,
                    effort: effort
                )
                updateSidechatModel(
                    sidechatId: current.id,
                    provider: provider ?? current.provider,
                    model: cleanModel,
                    effort: effort
                )
                Haptics.success()
            } catch {
                errorMessage = error.localizedDescription
                Haptics.error()
            }
        } else {
            draftProvider = provider ?? ""
            draftModel = cleanModel
            draftEffort = effort ?? ""
            Haptics.selection()
        }
    }

    // MARK: - Actions & Unbounded Active-Turn Tracking

    private func loadSidechats() async {
        isLoadingList = true
        defer { isLoadingList = false }
        do {
            let list = try await store.fetchSidechats(parentSessionId: parentSessionId)
            sidechats = list
            if selectedSidechatId == nil, let latestOpen = list.first(where: { !$0.closed }) {
                selectedSidechatId = latestOpen.id
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func loadEventsAndTrackActiveTurn(sidechatId: String) async {
        let hadExisting = !(paginationBySidechat[sidechatId]?.events.isEmpty ?? true)
        if !hadExisting {
            isLoadingEvents = true
        }
        do {
            let res = try await store.fetchSidechatEvents(
                sidechatId: sidechatId,
                turnsLimit: 10,
                maxEvents: 600
            )
            guard selectedSidechatId == sidechatId else { return }
            applyEventsResponse(res, for: sidechatId, isInitialHydration: !hadExisting)
            isLoadingEvents = false
            Task { @MainActor in
                await Task.yield()
                try? await Task.sleep(for: .milliseconds(80))
                guard selectedSidechatId == sidechatId else { return }
                scrollController.hasSettledInitialScroll = true
            }
            if isResponseActive(res) {
                startActiveTurnTracking(sidechatId: sidechatId)
            }
        } catch {
            isLoadingEvents = false
            errorMessage = error.localizedDescription
        }
    }

    private func refreshSidechatEventsSnapshot(sidechatId: String) async {
        guard let res = try? await store.fetchSidechatEvents(
            sidechatId: sidechatId,
            turnsLimit: 10,
            maxEvents: 600
        ), selectedSidechatId == sidechatId else { return }
        applyEventsResponse(res, for: sidechatId, isInitialHydration: false)
        if !isResponseActive(res) {
            stopActiveTurnTracking()
        }
    }

    private func applyEventsResponse(
        _ res: SessionEventsResponse,
        for sidechatId: String,
        isInitialHydration: Bool = false
    ) {
        var state = paginationBySidechat[sidechatId] ?? SessionEventPaginationState()
        let result = state.applyInitialOrRefresh(incoming: res.events, hasMore: res.hasMore)
        paginationBySidechat[sidechatId] = state
        polledLiveText = res.liveText ?? ""
        polledLiveThinking = res.liveThinking ?? ""
        updateSidechatStatus(sidechatId: sidechatId, status: res.session?.status)
        if isInitialHydration {
            scrollController.requestScrollToBottom(animated: false)
        } else if result.didAppendNewerTail {
            scrollController.requestScrollToBottomIfPinned(animated: !reduceMotion)
        }
    }

    private func isResponseActive(_ res: SessionEventsResponse) -> Bool {
        res.session?.isActiveTurn == true
            || !(res.liveText?.isEmpty ?? true)
            || !(res.liveThinking?.isEmpty ?? true)
    }

    private func startActiveTurnTracking(sidechatId: String) {
        stopActiveTurnTracking()
        activeTurnTrackTask = Task {
            var consecutiveErrors = 0
            while !Task.isCancelled && selectedSidechatId == sidechatId {
                let intervalMs: UInt64 = consecutiveErrors == 0
                    ? 1_500
                    : min(5_000, UInt64(1_500 * (consecutiveErrors + 1)))
                try? await Task.sleep(nanoseconds: intervalMs * 1_000_000)
                guard !Task.isCancelled, selectedSidechatId == sidechatId else { return }

                do {
                    let res = try await store.fetchSidechatEvents(
                        sidechatId: sidechatId,
                        turnsLimit: 10,
                        maxEvents: 600
                    )
                    guard !Task.isCancelled, selectedSidechatId == sidechatId else { return }
                    consecutiveErrors = 0
                    applyEventsResponse(res, for: sidechatId, isInitialHydration: false)
                    if !isResponseActive(res) && liveStreamText.isEmpty && liveStreamThinking.isEmpty {
                        return
                    }
                } catch {
                    consecutiveErrors = min(consecutiveErrors + 1, 4)
                }
            }
        }
    }

    private func stopActiveTurnTracking() {
        activeTurnTrackTask?.cancel()
        activeTurnTrackTask = nil
    }

    private func cancelActiveSidechatTurn(sidechatId: String) async {
        guard !isCancelling else { return }
        isCancelling = true
        defer { isCancelling = false }

        await store.cancelSession(sidechatId)
        polledLiveText = ""
        polledLiveThinking = ""
        updateSidechatStatus(sidechatId: sidechatId, status: "idle")
        stopActiveTurnTracking()
        await refreshSidechatEventsSnapshot(sidechatId: sidechatId)
    }

    private func submitPrompt(_ rawPrompt: String) async {
        let refs = uploadedAttachmentRefs
        let prompt = rawPrompt.isEmpty ? (refs.first?.isImage == true ? "[Attached image]" : "[Attached file]") : rawPrompt
        isSending = true
        errorMessage = nil
        let previousAttachments = pendingAttachments
        draftPrompt = ""
        pendingAttachments = []
        defer { isSending = false }

        do {
            if let existingId = selectedSidechatId {
                let optimistic = makeOptimisticUserEvent(
                    sessionId: existingId,
                    turnIndex: (activeEvents.last?.turnIndex ?? 0) + 1,
                    text: prompt,
                    artifacts: refs
                )
                var state = paginationBySidechat[existingId] ?? SessionEventPaginationState()
                state.appendOptimistic(optimistic)
                paginationBySidechat[existingId] = state
                scrollController.requestScrollToBottom(animated: !reduceMotion)
                _ = try await store.sendSidechatTurn(sidechatId: existingId, prompt: prompt, artifacts: refs)
                updateSidechatStatus(sidechatId: existingId, status: "running")
                startActiveTurnTracking(sidechatId: existingId)
            } else {
                let providerOverride = draftProvider.isEmpty ? nil : draftProvider
                let modelOverride = draftModel.isEmpty ? nil : draftModel
                let effortOverride = draftEffort.isEmpty ? nil : draftEffort
                let detail = try await store.createSidechat(
                    parentSessionId: parentSessionId,
                    firstQuestion: prompt,
                    provider: providerOverride,
                    model: modelOverride,
                    effort: effortOverride,
                    canRun: allowToolsInNewSidechat
                )
                sidechats.insert(detail.sidechat, at: 0)
                selectedSidechatId = detail.sidechat.id
                if !store.isShowcaseMode {
                    _ = try await store.sendSidechatTurn(sidechatId: detail.sidechat.id, prompt: prompt, artifacts: refs)
                    updateSidechatStatus(sidechatId: detail.sidechat.id, status: "running")
                }
                await loadEventsAndTrackActiveTurn(sidechatId: detail.sidechat.id)
                if store.isShowcaseMode && !refs.isEmpty {
                    let optimistic = makeOptimisticUserEvent(
                        sessionId: detail.sidechat.id,
                        turnIndex: (activeEvents.last?.turnIndex ?? 0) + 1,
                        text: prompt,
                        artifacts: refs
                    )
                    var state = paginationBySidechat[detail.sidechat.id] ?? SessionEventPaginationState()
                    state.appendOptimistic(optimistic)
                    paginationBySidechat[detail.sidechat.id] = state
                    scrollController.requestScrollToBottom(animated: !reduceMotion)
                }
            }
        } catch {
            draftPrompt = rawPrompt
            pendingAttachments = previousAttachments
            errorMessage = error.localizedDescription
        }
    }

    private func makeOptimisticUserEvent(
        sessionId: String,
        turnIndex: Int,
        text: String,
        artifacts: [ArtifactRef]
    ) -> SessionEvent {
        var payloadObj: [String: JSONValue] = ["text": .string(text)]
        if !artifacts.isEmpty {
            payloadObj["artifacts"] = .array(artifacts.map { ref in
                var item: [String: JSONValue] = [
                    "artifactId": .string(ref.artifactId),
                    "mime": .string(ref.mime),
                    "byteSize": .number(Double(ref.byteSize)),
                    "sha256": .string(ref.sha256),
                ]
                if let fname = ref.filename { item["filename"] = .string(fname) }
                if let url = ref.downloadUrl { item["downloadUrl"] = .string(url) }
                return .object(item)
            })
        }
        return SessionEvent(
            seq: 0,
            eventId: "optimistic-\(UUID().uuidString)",
            sessionId: sessionId,
            turnIndex: turnIndex,
            generation: 1,
            kind: "user_msg",
            payload: .object(payloadObj),
            createdAt: Int64(Date().timeIntervalSince1970 * 1000)
        )
    }

    private func closeCurrentSidechat(_ sc: SidechatSummary) async {
        do {
            let updated = try await store.closeSidechat(sidechatId: sc.id)
            if let idx = sidechats.firstIndex(where: { $0.id == sc.id }) {
                sidechats[idx] = SidechatSummary(
                    id: sc.id,
                    parentSessionId: sc.parentSessionId,
                    botId: sc.botId,
                    nodeId: sc.nodeId,
                    title: updated.sidechat.title ?? sc.title,
                    provider: sc.provider,
                    model: sc.model,
                    effort: sc.effort,
                    canRun: sc.canRun,
                    closed: true,
                    status: updated.sidechat.status,
                    turnCount: sc.turnCount,
                    firstUserPreview: sc.firstUserPreview,
                    lastMessagePreview: sc.lastMessagePreview,
                    createdAt: sc.createdAt,
                    updatedAt: updated.sidechat.updatedAt
                )
            }
            selectedSidechatId = openSidechats.first?.id
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func reopenClosedSidechat(_ sc: SidechatSummary) async {
        do {
            let updated = try await store.reopenSidechat(sidechatId: sc.id)
            if let idx = sidechats.firstIndex(where: { $0.id == sc.id }) {
                sidechats[idx] = SidechatSummary(
                    id: sc.id,
                    parentSessionId: sc.parentSessionId,
                    botId: sc.botId,
                    nodeId: sc.nodeId,
                    title: sc.title ?? updated.sidechat.title,
                    provider: sc.provider,
                    model: sc.model,
                    effort: sc.effort,
                    canRun: sc.canRun,
                    closed: false,
                    status: updated.sidechat.status,
                    turnCount: sc.turnCount,
                    firstUserPreview: sc.firstUserPreview,
                    lastMessagePreview: sc.lastMessagePreview,
                    createdAt: sc.createdAt,
                    updatedAt: updated.sidechat.updatedAt
                )
            }
            showHistorySheet = false
            selectedSidechatId = sc.id
            Haptics.success()
        } catch {
            errorMessage = error.localizedDescription
            Haptics.error()
        }
    }

    private func deleteSidechatRecord(_ sc: SidechatSummary) async {
        do {
            try await store.deleteSidechat(sidechatId: sc.id)
            sidechats.removeAll(where: { $0.id == sc.id })
            paginationBySidechat.removeValue(forKey: sc.id)
            isLoadingEarlierBySidechat.removeValue(forKey: sc.id)
            if selectedSidechatId == sc.id {
                selectedSidechatId = openSidechats.first?.id
            }
            Haptics.light()
        } catch {
            errorMessage = error.localizedDescription
            Haptics.error()
        }
    }

    private func updateSidechatStatus(sidechatId: String, status: String?) {
        guard let status, let idx = sidechats.firstIndex(where: { $0.id == sidechatId }) else { return }
        let old = sidechats[idx]
        sidechats[idx] = SidechatSummary(
            id: old.id,
            parentSessionId: old.parentSessionId,
            botId: old.botId,
            nodeId: old.nodeId,
            title: old.title,
            provider: old.provider,
            model: old.model,
            effort: old.effort,
            canRun: old.canRun,
            closed: old.closed,
            status: status,
            turnCount: old.turnCount,
            firstUserPreview: old.firstUserPreview,
            lastMessagePreview: old.lastMessagePreview,
            createdAt: old.createdAt,
            updatedAt: old.updatedAt
        )
    }

    private func updateSidechatModel(sidechatId: String, provider: String, model: String, effort: String?) {
        guard let idx = sidechats.firstIndex(where: { $0.id == sidechatId }) else { return }
        let old = sidechats[idx]
        sidechats[idx] = SidechatSummary(
            id: old.id,
            parentSessionId: old.parentSessionId,
            botId: old.botId,
            nodeId: old.nodeId,
            title: old.title,
            provider: provider,
            model: model,
            effort: effort,
            canRun: old.canRun,
            closed: old.closed,
            status: old.status,
            turnCount: old.turnCount,
            firstUserPreview: old.firstUserPreview,
            lastMessagePreview: old.lastMessagePreview,
            createdAt: old.createdAt,
            updatedAt: old.updatedAt
        )
    }

    private func formatConclusionForMainComposer(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let clipped = trimmed.count > 600 ? String(trimmed.prefix(600)) + "…" : trimmed
        return "> [Side Chat] \(clipped)\n\n"
    }
}

// MARK: - SideChat Independent Model & Effort Picker Sheet

private struct SideChatModelPickerSheet: View {
    @Bindable var store: MultiHubStore
    let nodeId: String
    let initialProvider: String
    let initialModel: String
    let initialEffort: String
    let isExistingThread: Bool
    let onApply: (String?, String, String?) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var selectedProvider: String = ""
    @State private var selectedModel: String = ""
    @State private var selectedEffort: String = ""

    private var availableProviders: [ProviderCatalogEntry] {
        guard !nodeId.isEmpty else { return store.providerCatalog }
        let matched = store.providerCatalog.filter {
            $0.availableOnNodes.isEmpty || $0.availableOnNodes.contains(nodeId)
        }
        return matched.isEmpty ? store.providerCatalog : matched
    }

    private var effortSupport: ResolvedEffortSupport {
        let pKey = MultiHubStore.nativeProviderCacheKey(nodeId: nodeId, provider: selectedProvider)
        let liveCaps = store.nativeCapabilitiesByProviderKey[pKey]
        return ProviderNativeCapabilitiesSnapshot.resolveEffortSupport(
            providerId: selectedProvider,
            modelId: selectedModel,
            providerCatalog: store.providerCatalog,
            nativeCapabilities: liveCaps
        )
    }

    var body: some View {
        NavigationStack {
            Form {
                if !availableProviders.isEmpty {
                    ForEach(availableProviders) { provider in
                        Section(provider.label) {
                            ForEach(provider.models) { model in
                                Button {
                                    Haptics.selection()
                                    selectedProvider = provider.id
                                    selectedModel = model.id
                                    reconcileEffort()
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
                                        if selectedModel == model.id && (selectedProvider.isEmpty || selectedProvider == provider.id) {
                                            Image(systemName: "checkmark")
                                                .font(.caption.weight(.bold))
                                                .foregroundStyle(NousTheme.accent)
                                        }
                                    }
                                }
                                .accessibilityIdentifier("sidechat-model-option-\(model.id)")
                            }
                        }
                    }
                } else {
                    Section(L10n.t("Model Identifier", "模型标识")) {
                        TextField("claude-sonnet-4-5", text: $selectedModel)
                            .font(.subheadline.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                }

                Section(L10n.t("Reasoning Effort", "推理深度")) {
                    if effortSupport.supportsEffort {
                        Picker(L10n.t("Effort", "推理深度"), selection: $selectedEffort) {
                            Text(L10n.effortLevel("")).tag("")
                            ForEach(effortSupport.supportedEfforts, id: \.self) { level in
                                Text(L10n.effortLevel(level)).tag(level)
                            }
                        }
                        .pickerStyle(.menu)
                        .accessibilityIdentifier("sidechat-effort-picker")
                    } else {
                        Text(L10n.t(
                            "This model uses its default reasoning depth.",
                            "当前模型使用默认推理深度。"
                        ))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
            }
            .navigationTitle(
                isExistingThread
                    ? L10n.t("Switch Side Chat Model", "切换旁聊模型")
                    : L10n.t("Side Chat Model", "选择旁聊模型")
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Apply", "应用")) {
                        let effectiveEffort = effortSupport.supportsEffort && !selectedEffort.isEmpty ? selectedEffort : nil
                        onApply(
                            selectedProvider.isEmpty ? nil : selectedProvider,
                            selectedModel,
                            effectiveEffort
                        )
                        dismiss()
                    }
                    .disabled(selectedModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("sidechat-model-apply-button")
                }
            }
            .onAppear {
                selectedProvider = initialProvider
                selectedModel = initialModel
                selectedEffort = initialEffort
                reconcileEffort()
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("sidechat-model-picker-sheet")
    }

    private func reconcileEffort() {
        if !effortSupport.supportsEffort {
            selectedEffort = ""
        } else if !selectedEffort.isEmpty && !effortSupport.supportedEfforts.contains(selectedEffort) {
            selectedEffort = ""
        }
    }
}

// MARK: - Closed SideChat History Sheet

private struct SideChatHistorySheet: View {
    let closedSidechats: [SidechatSummary]
    let onReopen: (SidechatSummary) -> Void
    let onDelete: (SidechatSummary) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if closedSidechats.isEmpty {
                    ContentUnavailableView(
                        L10n.t("No Closed Side Chats", "暂无已关闭旁聊"),
                        systemImage: "clock.arrow.circlepath",
                        description: Text(L10n.t(
                            "Closed side chats will appear here so you can reopen or delete them anytime.",
                            "已关闭的旁聊会保留在此处，随时可重新打开或删除。"
                        ))
                    )
                    .listRowBackground(Color.clear)
                } else {
                    ForEach(closedSidechats) { sc in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Text(sc.displayTitle)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .lineLimit(1)
                                Spacer()
                                Text(sc.model)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(NousTheme.inkTertiary)
                            }
                            if let preview = sc.lastMessagePreview ?? sc.firstUserPreview, !preview.isEmpty {
                                Text(preview)
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .lineLimit(2)
                            }
                            HStack(spacing: 10) {
                                Button {
                                    Haptics.medium()
                                    onReopen(sc)
                                } label: {
                                    Label(L10n.t("Reopen", "重新打开"), systemImage: "arrow.uturn.backward.circle")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(NousTheme.accent)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(NousTheme.accentSoft, in: Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("sidechat-reopen-\(sc.id)")

                                Button(role: .destructive) {
                                    Haptics.warning()
                                    onDelete(sc)
                                } label: {
                                    Label(L10n.t("Delete", "删除"), systemImage: "trash")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(NousTheme.danger)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(NousTheme.danger.opacity(0.1), in: Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("sidechat-delete-\(sc.id)")

                                Spacer()

                                Text(L10n.t("\(sc.turnCount) turns", "\(sc.turnCount) 轮"))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(NousTheme.inkTertiary)
                            }
                            .padding(.top, 2)
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
            .navigationTitle(L10n.t("Closed Side Chats", "已关闭旁聊"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                        .accessibilityIdentifier("sidechat-history-done-button")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("sidechat-history-sheet")
    }
}

// MARK: - Prompt Templates & SideChat Presets Sheet

private struct SideChatPromptPresetsSheet: View {
    let templates: [PromptTemplateSummary]
    let presets: [(id: String, title: String, prompt: String)]
    let onSelect: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section(L10n.t("Quick Side Chat Presets", "旁聊常用预设")) {
                    ForEach(presets, id: \.id) { item in
                        Button {
                            onSelect(item.prompt)
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.title)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Text(item.prompt)
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .lineLimit(2)
                            }
                        }
                    }
                }

                if !templates.isEmpty {
                    Section(L10n.t("Hub Prompt Templates", "Hub 提示词模板")) {
                        ForEach(templates) { tpl in
                            Button {
                                let text = tpl.body ?? "/\(tpl.slug)"
                                onSelect(text)
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text("/\(tpl.slug)")
                                            .font(.caption.monospaced().weight(.semibold))
                                            .foregroundStyle(NousTheme.accent)
                                        Text(tpl.title)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(NousTheme.inkPrimary)
                                    }
                                    if !tpl.description.isEmpty {
                                        Text(tpl.description)
                                            .font(.caption)
                                            .foregroundStyle(NousTheme.inkSecondary)
                                            .lineLimit(2)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("Prompt Templates", "提示词模板"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Close", "关闭")) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("sidechat-templates-sheet")
    }
}

// MARK: - Camera Capture Sheet (UIKit Bridge)

#if canImport(UIKit)
private struct SideChatCameraPickerSheet: UIViewControllerRepresentable {
    let onImagePicked: (UIImage?) -> Void
    let onCancel: () -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator {
        Coordinator(onImagePicked: onImagePicked, onCancel: onCancel)
    }

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onImagePicked: (UIImage?) -> Void
        let onCancel: () -> Void

        init(onImagePicked: @escaping (UIImage?) -> Void, onCancel: @escaping () -> Void) {
            self.onImagePicked = onImagePicked
            self.onCancel = onCancel
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCancel()
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            let img = info[.originalImage] as? UIImage
            onImagePicked(img)
        }
    }
}
#endif
