import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Contextual Side Chat Sheet reachable from `ConversationDetailView` toolbar.
/// Lets mobile operators ask clarifying questions in parallel while the main session turn runs,
/// with live polling and 1-tap "Insert into Main Composer" handoff.
struct SideChatSheetView: View {
    @Bindable var store: MultiHubStore
    let parentSessionId: String
    var onInsertIntoMainComposer: ((String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var sidechats: [SidechatSummary] = []
    @State private var selectedSidechatId: String? = nil // nil == New Side Chat draft tab
    @State private var activeEvents: [SessionEvent] = []
    @State private var liveText: String = ""
    @State private var draftPrompt: String = ""
    @State private var allowToolsInNewSidechat = false

    @State private var isLoadingList = false
    @State private var isLoadingEvents = false
    @State private var isSending = false
    @State private var errorMessage: String? = nil
    @State private var pollTask: Task<Void, Never>? = nil

    private var openSidechats: [SidechatSummary] {
        sidechats.filter { !$0.closed }
    }

    private var activeSidechat: SidechatSummary? {
        guard let id = selectedSidechatId else { return nil }
        return sidechats.first(where: { $0.id == id })
    }

    private var visibleMessages: [SessionEvent] {
        activeEvents.filter { ev in
            (ev.kind == "user_msg" || ev.kind == "assistant_msg" || ev.kind == "error")
                && !(ev.textContent?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                tabStrip
                Divider().overlay(NousTheme.hairline)

                if let err = errorMessage, !err.isEmpty {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(NousTheme.warn)
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(2)
                        Spacer()
                        Button {
                            errorMessage = nil
                        } label: {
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

                if selectedSidechatId == nil {
                    newSidechatIntroBody
                } else {
                    sidechatMessagesBody
                }

                Divider().overlay(NousTheme.hairline)
                composerBar
            }
            .background(NousTheme.canvas.ignoresSafeArea())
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
            await loadSidechats()
        }
        .onChange(of: selectedSidechatId) { _, nextId in
            stopPolling()
            activeEvents = []
            liveText = ""
            if let nextId {
                Task { await loadEventsAndPollIfNeeded(sidechatId: nextId) }
            }
        }
        .onDisappear {
            stopPolling()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("sidechat-sheet")
    }

    // MARK: - Top Tab Strip

    private var tabStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                // "New Side Chat" draft tab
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
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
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

    // MARK: - Active Side Chat Messages

    private var sidechatMessagesBody: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if isLoadingEvents && visibleMessages.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small).tint(NousTheme.accent)
                            Text(L10n.t("Loading messages…", "正在加载消息…"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 28)
                    } else if visibleMessages.isEmpty && liveText.isEmpty {
                        Text(L10n.t("Waiting for reply…", "等待回复中…"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 28)
                    }

                    ForEach(visibleMessages) { ev in
                        sidechatMessageBubble(ev)
                            .id(ev.id)
                    }

                    if !liveText.isEmpty || activeSidechat?.isActiveTurn == true {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(NousTheme.accent)
                                Text(L10n.t("Thinking…", "正在回复…"))
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(NousTheme.accent)
                            }
                            if !liveText.isEmpty {
                                Text(liveText)
                                    .font(.footnote)
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .textSelection(.enabled)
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
                }
                .padding(14)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: visibleMessages.count) { _, _ in
                if reduceMotion {
                    proxy.scrollTo("sidechat-bottom", anchor: .bottom)
                } else {
                    withAnimation(.easeOut(duration: 0.18)) {
                        proxy.scrollTo("sidechat-bottom", anchor: .bottom)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func sidechatMessageBubble(_ ev: SessionEvent) -> some View {
        let text = ev.textContent ?? ""
        if ev.kind == "user_msg" {
            HStack {
                Spacer(minLength: 36)
                Text(text)
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.primaryButtonFg)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 9)
                    .background(NousTheme.primaryButtonBg, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                    .textSelection(.enabled)
            }
        } else if ev.kind == "error" {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(NousTheme.danger)
                Text(text)
                    .font(.caption)
                    .foregroundStyle(NousTheme.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .calmCard(cornerRadius: 12, fill: NousTheme.danger.opacity(0.08), border: NousTheme.danger.opacity(0.28))
        } else {
            VStack(alignment: .leading, spacing: 8) {
                MarkdownContentView(text: text)
                    .textSelection(.enabled)

                if let onInsertIntoMainComposer {
                    Divider().overlay(NousTheme.hairline)
                    HStack(spacing: 8) {
                        Button {
                            Haptics.medium()
                            let quote = formatConclusionForMainComposer(text)
                            onInsertIntoMainComposer(quote)
                            dismiss()
                        } label: {
                            Label(
                                L10n.t("Insert into Main Composer", "插入主会话输入框"),
                                systemImage: "arrow.turn.up.left"
                            )
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(NousTheme.accentSoft, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("sidechat-insert-main-button")

                        Spacer()

                        Button {
                            #if canImport(UIKit)
                            UIPasteboard.general.string = text
                            #endif
                            Haptics.light()
                        } label: {
                            Image(systemName: "doc.on.doc")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(NousTheme.inkSecondary)
                                .padding(5)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Copy reply", "复制回复"))
                    }
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .calmCard(cornerRadius: 14)
        }
    }

    // MARK: - Composer Bar

    private var composerBar: some View {
        let trimmed = draftPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        return HStack(alignment: .bottom, spacing: 8) {
            TextField(
                selectedSidechatId == nil
                    ? L10n.t("Ask a parallel side question…", "提出旁聊问题，不打断主线…")
                    : L10n.t("Follow up in side chat…", "继续追问…"),
                text: $draftPrompt,
                axis: .vertical
            )
            .font(.subheadline)
            .lineLimit(1...4)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(NousTheme.hairline, lineWidth: 1))
            .accessibilityIdentifier("sidechat-composer-field")

            Button {
                guard !trimmed.isEmpty, !isSending else { return }
                Haptics.medium()
                Task { await submitPrompt(trimmed) }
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
                .frame(width: 36, height: 36)
                .background(
                    (trimmed.isEmpty || isSending) ? NousTheme.inkTertiary.opacity(0.35) : NousTheme.primaryButtonBg,
                    in: Circle()
                )
            }
            .buttonStyle(.plain)
            .disabled(trimmed.isEmpty || isSending)
            .accessibilityLabel(L10n.t("Send side chat message", "发送旁聊消息"))
            .accessibilityIdentifier("sidechat-send-button")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(NousTheme.surface)
    }

    // MARK: - Actions & Polling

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

    private func loadEventsAndPollIfNeeded(sidechatId: String) async {
        isLoadingEvents = true
        do {
            let res = try await store.fetchSidechatEvents(sidechatId: sidechatId)
            activeEvents = res.events
            liveText = res.liveText ?? ""
            updateSidechatStatus(sidechatId: sidechatId, status: res.session?.status)
            isLoadingEvents = false
            if res.session?.isActiveTurn == true || !(res.liveText?.isEmpty ?? true) {
                startPolling(sidechatId: sidechatId)
            }
        } catch {
            isLoadingEvents = false
            errorMessage = error.localizedDescription
        }
    }

    private func startPolling(sidechatId: String) {
        stopPolling()
        pollTask = Task {
            for _ in 0..<40 {
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                guard !Task.isCancelled, selectedSidechatId == sidechatId else { return }
                if let res = try? await store.fetchSidechatEvents(sidechatId: sidechatId) {
                    activeEvents = res.events
                    liveText = res.liveText ?? ""
                    updateSidechatStatus(sidechatId: sidechatId, status: res.session?.status)
                    if res.session?.isActiveTurn != true && (res.liveText?.isEmpty ?? true) {
                        return
                    }
                }
            }
        }
    }

    private func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    private func submitPrompt(_ prompt: String) async {
        isSending = true
        errorMessage = nil
        draftPrompt = ""
        defer { isSending = false }

        do {
            if let existingId = selectedSidechatId {
                // Optimistic local bubble
                let optimistic = SessionEvent(
                    seq: 0,
                    eventId: "optimistic-\(UUID().uuidString)",
                    sessionId: existingId,
                    turnIndex: (activeEvents.last?.turnIndex ?? 0) + 1,
                    generation: 1,
                    kind: "user_msg",
                    payload: .object(["text": .string(prompt)]),
                    createdAt: Int64(Date().timeIntervalSince1970 * 1000)
                )
                activeEvents.append(optimistic)
                _ = try await store.sendSidechatTurn(sidechatId: existingId, prompt: prompt)
                updateSidechatStatus(sidechatId: existingId, status: "running")
                startPolling(sidechatId: existingId)
            } else {
                let detail = try await store.createSidechat(
                    parentSessionId: parentSessionId,
                    firstQuestion: prompt,
                    canRun: allowToolsInNewSidechat
                )
                sidechats.insert(detail.sidechat, at: 0)
                selectedSidechatId = detail.sidechat.id
                if !store.isShowcaseMode {
                    _ = try await store.sendSidechatTurn(sidechatId: detail.sidechat.id, prompt: prompt)
                    updateSidechatStatus(sidechatId: detail.sidechat.id, status: "running")
                }
                await loadEventsAndPollIfNeeded(sidechatId: detail.sidechat.id)
            }
        } catch {
            draftPrompt = prompt
            errorMessage = error.localizedDescription
        }
    }

    private func closeCurrentSidechat(_ sc: SidechatSummary) async {
        do {
            let updated = try await store.closeSidechat(sidechatId: sc.id)
            if let idx = sidechats.firstIndex(where: { $0.id == sc.id }) {
                sidechats[idx] = updated.sidechat
            }
            selectedSidechatId = openSidechats.first?.id
        } catch {
            errorMessage = error.localizedDescription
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

    private func formatConclusionForMainComposer(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let clipped = trimmed.count > 600 ? String(trimmed.prefix(600)) + "…" : trimmed
        return "> [Side Chat] \(clipped)\n\n"
    }
}
