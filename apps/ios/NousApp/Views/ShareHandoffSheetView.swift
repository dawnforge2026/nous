import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Upgraded Quick Forward composer sheet presented when `nous://share?...` arrives with `autosend=0`
/// OR when no default Hub+Bot is configured yet.
/// Supports cross-Hub target selection (dynamically loading Bots per Hub without switching active Hub),
/// 4 one-tap action chips, cleaned post preview, and a "Save as Default" toggle.
struct ShareHandoffSheetView: View {
    @Bindable var store: MultiHubStore
    let handoff: ShareHandoffRequest
    let onDone: () -> Void

    @State private var selectedHubId: String
    @State private var selectedBotId: String
    @State private var availableBots: [BotSummary] = []
    @State private var isLoadingBots = false
    @State private var selectedAction: QuickForwardAction
    @State private var noteText: String
    @State private var saveAsDefault: Bool
    @State private var isSending = false
    @State private var errorText: String? = nil

    private let normalizedPost: NormalizedSharedPost

    init(store: MultiHubStore, handoff: ShareHandoffRequest, onDone: @escaping () -> Void) {
        self.store = store
        self.handoff = handoff
        self.onDone = onDone

        let prefs = store.quickForwardPreferences
        let initialHubId = handoff.hubId
            ?? prefs.defaultHubId
            ?? store.activeHubId
            ?? store.hubs.first?.id
            ?? ""
        let initialBotId = handoff.botId
            ?? (initialHubId == prefs.defaultHubId ? prefs.defaultBotId : nil)
            ?? (initialHubId == store.activeHubId ? store.snapshot.bots.first?.id : nil)
            ?? ""

        self._selectedHubId = State(initialValue: initialHubId)
        self._selectedBotId = State(initialValue: initialBotId)
        self._selectedAction = State(initialValue: handoff.action ?? prefs.defaultAction)
        self._noteText = State(initialValue: handoff.userNote ?? "")
        self._saveAsDefault = State(initialValue: !prefs.hasDefaultTarget)
        self.normalizedPost = SharedPostNormalizer.normalize(
            rawURL: handoff.urlString,
            rawText: handoff.rawText ?? handoff.draftText,
            userNote: handoff.userNote
        )
    }

    private var imageAttachments: [QuickForwardAttachment] {
        handoff.attachments.filter { $0.mimeType.hasPrefix("image/") }
    }

    private var fileAttachments: [QuickForwardAttachment] {
        handoff.attachments.filter { !$0.mimeType.hasPrefix("image/") }
    }

    private var canSend: Bool {
        !isSending
            && !selectedHubId.isEmpty
            && !selectedBotId.isEmpty
            && (!normalizedPost.isEmpty || !noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !handoff.attachments.isEmpty)
    }

    var body: some View {
        NavigationStack {
            Form {
                // 1. Cleaned Post Preview
                Section(L10n.t("Shared Post", "转发内容")) {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            Label(
                                normalizedPost.platform.badgeLabel(isChinese: L10n.isChinese),
                                systemImage: normalizedPost.platform.sfSymbolName
                            )
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(NousTheme.accentSoft, in: Capsule())

                            if !handoff.attachments.isEmpty {
                                Text(L10n.t("\(handoff.attachments.count) attachment(s)", "\(handoff.attachments.count) 个附件"))
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                            Spacer()
                        }

                        if !normalizedPost.title.isEmpty {
                            Text(normalizedPost.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                                .lineLimit(2)
                        }

                        if let url = normalizedPost.canonicalURL, !url.isEmpty {
                            Label(url, systemImage: "link")
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(2)
                        }

                        if let snippet = normalizedPost.snippet, !snippet.isEmpty {
                            Text(snippet)
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(3)
                        }

                        #if canImport(UIKit)
                        if !imageAttachments.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    ForEach(Array(imageAttachments.enumerated()), id: \.offset) { _, att in
                                        if let img = UIImage(data: att.data) {
                                            Image(uiImage: img)
                                                .resizable()
                                                .scaledToFill()
                                                .frame(width: 72, height: 72)
                                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                        }
                                    }
                                }
                            }
                            .padding(.top, 2)
                        }
                        #endif

                        if !fileAttachments.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(Array(fileAttachments.enumerated()), id: \.offset) { _, att in
                                    Label(att.filename, systemImage: att.mimeType == "application/pdf" ? "doc.richtext" : "doc.text")
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .lineLimit(1)
                                }
                            }
                        }
                    }
                    .padding(.vertical, 4)
                }
                .listRowBackground(NousTheme.cardBackground)

                // 2. Target Hub & Bot Picker (Cross-Hub Safe)
                Section(L10n.t("Destination", "目标 Hub 与智能体")) {
                    Picker(L10n.t("Hub", "Hub"), selection: $selectedHubId) {
                        ForEach(store.hubs) { hub in
                            Text(hub.cleanDisplayName).tag(hub.id)
                        }
                    }
                    .accessibilityIdentifier("share-handoff-hub-picker")

                    if isLoadingBots && availableBots.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(L10n.t("Loading Bots…", "正在加载智能体…"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                    } else if availableBots.isEmpty {
                        HStack {
                            Text(L10n.t("No Bots loaded for this Hub.", "该 Hub 暂无可用智能体。"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                            Spacer()
                            Button(L10n.t("Refresh", "刷新")) {
                                Task { await loadBotsForSelectedHub(forceRefresh: true) }
                            }
                            .font(.caption.weight(.semibold))
                        }
                    } else {
                        Picker(L10n.t("Bot", "智能体"), selection: $selectedBotId) {
                            ForEach(availableBots) { bot in
                                Text(bot.name).tag(bot.id)
                            }
                        }
                        .accessibilityIdentifier("share-handoff-bot-picker")
                    }

                    Toggle(
                        L10n.t("Save as Default Forward Target", "设为默认转发目标"),
                        isOn: $saveAsDefault
                    )
                    .accessibilityIdentifier("share-handoff-save-default-toggle")
                }
                .listRowBackground(NousTheme.cardBackground)

                // 3. Four One-Tap Action Chips
                Section(L10n.t("Action", "处理动作")) {
                    LazyVGrid(
                        columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)],
                        spacing: 8
                    ) {
                        ForEach(QuickForwardAction.primaryChipActions) { action in
                            let isSelected = selectedAction == action
                            Button {
                                Haptics.selection()
                                selectedAction = action
                            } label: {
                                HStack(spacing: 6) {
                                    Text(action.badgeEmoji)
                                    Text(action.shortLabel(isChinese: L10n.isChinese))
                                        .font(.subheadline.weight(.semibold))
                                        .lineLimit(1)
                                    Spacer(minLength: 0)
                                    if isSelected {
                                        Image(systemName: "checkmark.circle.fill")
                                            .font(.caption)
                                    }
                                }
                                .padding(.horizontal, 11)
                                .padding(.vertical, 9)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                                .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                                .background(
                                    isSelected ? NousTheme.primaryButtonBg : NousTheme.surface,
                                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("share-handoff-action-\(action.rawValue)")
                        }
                    }
                    .padding(.vertical, 4)

                    if selectedAction == .raw {
                        Text(L10n.t("Sending cleaned content as-is (Raw).", "将原样发送清理后的链接与内容。"))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
                .listRowBackground(NousTheme.cardBackground)

                // 4. Optional Instruction / Note
                Section(L10n.t("Note (Optional)", "附言 / 关注点（可选）")) {
                    TextField(
                        L10n.t("Add a question or focus angle…", "补充你想重点了解的问题…"),
                        text: $noteText,
                        axis: .vertical
                    )
                    .lineLimit(2...4)
                    .font(.subheadline)
                    .accessibilityIdentifier("share-handoff-editor")
                }
                .listRowBackground(NousTheme.cardBackground)

                if let errorText {
                    Section {
                        Text(errorText)
                            .font(.caption)
                            .foregroundStyle(NousTheme.danger)
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }
            }
            .nousGroupedFormStyle()
            .navigationTitle(L10n.t("Forward to Nous", "转发至 Nous"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) {
                        onDone()
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await dispatchSharedDraft() }
                    } label: {
                        if isSending {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(L10n.t("Send", "发送"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(!canSend)
                    .accessibilityIdentifier("share-handoff-send-button")
                }
            }
            .task {
                await loadBotsForSelectedHub(forceRefresh: false)
            }
            .onChange(of: selectedHubId) { _, _ in
                Task { await loadBotsForSelectedHub(forceRefresh: false) }
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("share-handoff-sheet")
    }

    private func loadBotsForSelectedHub(forceRefresh: Bool) async {
        guard !selectedHubId.isEmpty else {
            availableBots = []
            selectedBotId = ""
            return
        }
        isLoadingBots = true
        defer { isLoadingBots = false }

        let cached = await store.cachedBots(forHubId: selectedHubId)
        if !cached.isEmpty {
            availableBots = cached
            reconcileBotSelection(with: cached)
        }
        if forceRefresh || cached.isEmpty {
            let refreshed = await store.refreshBots(forHubId: selectedHubId)
            availableBots = refreshed
            reconcileBotSelection(with: refreshed)
        }
    }

    private func reconcileBotSelection(with bots: [BotSummary]) {
        if !selectedBotId.isEmpty, bots.contains(where: { $0.id == selectedBotId }) {
            return
        }
        let prefs = store.quickForwardPreferences
        if selectedHubId == prefs.defaultHubId,
           let defaultBotId = prefs.defaultBotId,
           bots.contains(where: { $0.id == defaultBotId }) {
            selectedBotId = defaultBotId
        } else {
            selectedBotId = bots.first?.id ?? ""
        }
    }

    private func dispatchSharedDraft() async {
        guard canSend else { return }
        isSending = true
        errorText = nil
        defer { isSending = false }

        if saveAsDefault {
            store.updateQuickForwardPreferences {
                $0.defaultHubId = selectedHubId
                $0.defaultBotId = selectedBotId
                $0.defaultAction = selectedAction
            }
        }

        let trimmedNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        let outcome = await store.dispatchQuickForward(
            QuickForwardInput(
                rawURL: normalizedPost.canonicalURL ?? handoff.urlString,
                rawText: handoff.rawText ?? handoff.draftText,
                userNote: trimmedNote.isEmpty ? nil : trimmedNote,
                attachments: handoff.attachments,
                action: selectedAction,
                hubId: selectedHubId,
                botId: selectedBotId,
                requireConfiguredTarget: false
            ),
            isChinese: L10n.isChinese
        )

        switch outcome {
        case .dispatched(let hubId, let hubName, _, let botName, let sessionId, _, let platform, let action, _):
            store.pendingQuickForwardToast = QuickForwardToastBanner(
                hubId: hubId,
                hubName: hubName,
                botName: botName,
                sessionId: sessionId,
                platform: platform,
                action: action,
                isQueuedOffline: false
            )
            Haptics.success()
            onDone()

        case .queuedOffline(let hubId, let hubName, let botName, let sessionId, let platform, let action):
            store.pendingQuickForwardToast = QuickForwardToastBanner(
                hubId: hubId,
                hubName: hubName,
                botName: botName,
                sessionId: sessionId,
                platform: platform,
                action: action,
                isQueuedOffline: true
            )
            Haptics.success()
            onDone()

        case .offline(let hubName, let message):
            errorText = L10n.t("\(hubName) is offline: \(message)", "\(hubName) 当前离线：\(message)")
            Haptics.error()

        case .failed(_, let message):
            errorText = message
            Haptics.error()

        case .botNotFound(let hubName, _):
            errorText = L10n.t("No matching Bot found on \(hubName).", "\(hubName) 上未找到对应智能体。")
            Haptics.error()

        case .hubNotFound(let query):
            errorText = L10n.t("Hub not found: \(query)", "未找到目标 Hub：\(query)")
            Haptics.error()

        case .noHubPaired:
            errorText = L10n.t("Pair a Nous Hub first.", "请先配对 Nous Hub。")
            Haptics.error()

        case .emptyContent:
            errorText = L10n.t("Nothing to send.", "没有可发送的内容。")
            Haptics.error()

        case .targetNotConfigured:
            errorText = L10n.t("Select a target Hub and Bot.", "请选择目标 Hub 和智能体。")
            Haptics.error()
        }
    }
}
