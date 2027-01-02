import NousCore
import SwiftUI

/// Native SwiftUI sheet for creating a unified `CollabRoom` (2+ Bots OR 1 Bot × Multiple Models)
/// or promoting an existing 1:1 session into a multi-agent Room (`POST /api/v1/sessions/:id/promote-to-room`).
struct CreateCollabRoomSheetView: View {
    enum ParticipantSetupMode: Int, CaseIterable, Identifiable {
        case multiBot = 0
        case singleBotMultiModel = 1

        var id: Int { rawValue }

        @MainActor
        var title: String {
            switch self {
            case .multiBot: return L10n.t("2+ Bots", "多智能体")
            case .singleBotMultiModel: return L10n.t("1 Bot × Models", "单智能体 × 多模型")
            }
        }
    }

    @Bindable var store: MultiHubStore
    /// Non-nil when promoting an existing 1:1 session into a CollabRoom.
    var sourceSession: SessionSummary? = nil
    var onCreated: ((String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss

    @State private var title: String = ""
    @State private var objective: String = ""
    @State private var briefNote: String = ""
    @State private var floorPolicy: CollabFloorPolicy = .directed
    @State private var roomKind: CollabRoomKind = .group

    @State private var setupMode: ParticipantSetupMode = .multiBot
    @State private var selectedBotIds: Set<String> = []

    // 1 Bot × Multiple Models state
    @State private var anchorBotId: String = ""
    @State private var selectedModelKeys: Set<String> = []
    @State private var customModelDraft: String = ""
    @State private var customModels: [String] = []

    @State private var isSubmitting = false
    @State private var errorMessage: String? = nil

    private var isPromoteMode: Bool {
        sourceSession != nil
    }

    private var orderedBots: [BotSummary] {
        store.orderedBotsForNewSession
    }

    private var sourceBot: BotSummary? {
        guard let bid = sourceSession?.botId else { return nil }
        return orderedBots.first(where: { $0.id == bid })
    }

    private var availablePromoteBots: [BotSummary] {
        guard let sourceBotId = sourceSession?.botId else { return orderedBots }
        return orderedBots.filter { $0.id != sourceBotId }
    }

    private var anchorBot: BotSummary? {
        orderedBots.first(where: { $0.id == anchorBotId }) ?? orderedBots.first
    }

    private struct CatalogModelChoice: Identifiable, Hashable {
        let providerId: String
        let modelId: String
        let label: String

        var id: String { "\(providerId)::\(modelId)" }
    }

    private var availableModelChoices: [CatalogModelChoice] {
        var seen = Set<String>()
        var choices: [CatalogModelChoice] = []

        // Prioritize the anchor bot's own provider first, then remaining providers in catalog
        let anchorProvider = anchorBot?.defaultProvider ?? ""
        let sortedCatalog = store.providerCatalog.sorted { lhs, rhs in
            if lhs.id == anchorProvider && rhs.id != anchorProvider { return true }
            if rhs.id == anchorProvider && lhs.id != anchorProvider { return false }
            return lhs.label < rhs.label
        }

        for entry in sortedCatalog {
            for m in entry.models {
                let item = CatalogModelChoice(
                    providerId: entry.id,
                    modelId: m.id,
                    label: "\(m.label) · \(entry.label)"
                )
                if seen.insert(item.id).inserted {
                    choices.append(item)
                }
            }
        }

        if let bot = anchorBot, !bot.defaultModel.isEmpty {
            let fallback = CatalogModelChoice(
                providerId: bot.defaultProvider,
                modelId: bot.defaultModel,
                label: "\(bot.defaultModel) · \(bot.defaultProvider)"
            )
            if seen.insert(fallback.id).inserted {
                choices.insert(fallback, at: 0)
            }
        }

        for custom in customModels {
            let provider = anchorBot?.defaultProvider ?? ""
            let item = CatalogModelChoice(providerId: provider, modelId: custom, label: custom)
            if seen.insert(item.id).inserted {
                choices.append(item)
            }
        }

        return choices
    }

    private var canSubmit: Bool {
        if isSubmitting { return false }
        if isPromoteMode {
            // In promote mode, source bot is already included; adding >=1 extra bot or model is ideal,
            // and even promoting with 0 extra bots is valid if the user wants to add members inside the room.
            return true
        }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty else { return false }
        switch setupMode {
        case .multiBot:
            return selectedBotIds.count >= 2
        case .singleBotMultiModel:
            return anchorBot != nil && selectedModelKeys.count >= 2
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage, !errorMessage.isEmpty {
                    Section {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(NousTheme.danger)
                            Text(errorMessage)
                                .font(.footnote)
                                .foregroundStyle(NousTheme.danger)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }

                // Mode & Identity
                Section(L10n.t("Room Setup", "协作室配置")) {
                    TextField(
                        isPromoteMode
                            ? L10n.t("Room title (optional)", "协作室标题（可选）")
                            : L10n.t("Room title", "协作室标题"),
                        text: $title
                    )
                    .accessibilityIdentifier("create-room-title-field")

                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.t("Floor Policy", "发言协作模式"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)

                        Picker(L10n.t("Floor Policy", "发言协作模式"), selection: $floorPolicy) {
                            Text(L10n.t("Directed", "定向 @")).tag(CollabFloorPolicy.directed)
                            Text(L10n.t("Council", "盲审会诊")).tag(CollabFloorPolicy.council)
                            Text(L10n.t("Open", "开放群聊")).tag(CollabFloorPolicy.open)
                        }
                        .pickerStyle(.segmented)
                        .accessibilityIdentifier("create-room-policy-picker")

                        Text(floorPolicyDescription(floorPolicy))
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 2)

                    Picker(L10n.t("Room Kind", "房间形态"), selection: $roomKind) {
                        Text(L10n.t("Group", "协作群")).tag(CollabRoomKind.group)
                        Text(L10n.t("Council", "评审团")).tag(CollabRoomKind.council)
                        Text(L10n.t("Swarm", "蜂群")).tag(CollabRoomKind.swarm)
                    }
                    .pickerStyle(.menu)
                    .accessibilityIdentifier("create-room-kind-picker")
                }

                // Participants
                if isPromoteMode {
                    promoteParticipantsSection
                } else {
                    newRoomParticipantsSection
                }

                // Goal Blackboard
                Section(L10n.t("Goal Blackboard (Optional)", "目标黑板（可选）")) {
                    TextField(
                        L10n.t("Shared objective for all members…", "输入所有成员共享的目标…"),
                        text: $objective,
                        axis: .vertical
                    )
                    .lineLimit(2...4)
                    .accessibilityIdentifier("create-room-objective-field")

                    if isPromoteMode {
                        TextField(
                            L10n.t("Handoff note for newly joined members…", "给新加入成员的上下文说明…"),
                            text: $briefNote,
                            axis: .vertical
                        )
                        .lineLimit(2...4)
                    }
                }
            }
            .nousGroupedFormStyle()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(
                isPromoteMode
                    ? L10n.t("Promote to Collab Room", "升级为多人协作室")
                    : L10n.t("New Collab Room", "新建协作室")
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("create-room-cancel-button")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        submit()
                    } label: {
                        if isSubmitting {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Text(isPromoteMode ? L10n.t("Promote", "升级") : L10n.t("Create", "创建"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(!canSubmit)
                    .accessibilityIdentifier("create-room-submit-button")
                }
            }
            .onChange(of: floorPolicy) { _, nextPolicy in
                if nextPolicy == .council {
                    roomKind = .council
                } else if roomKind == .council {
                    roomKind = .group
                }
            }
            .onAppear {
                seedInitialSelections()
            }
        }
    }

    // MARK: - Participant Sections

    @ViewBuilder
    private var promoteParticipantsSection: some View {
        Section {
            if let sourceBot {
                HStack(spacing: 10) {
                    BotMonogramAvatar(name: sourceBot.name, seed: sourceBot.slug, size: 30)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(sourceBot.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Text(L10n.t("Coordinator · From current session", "协调者 · 来自当前会话"))
                            .font(.caption)
                            .foregroundStyle(NousTheme.accent)
                    }
                    Spacer()
                    Image(systemName: "checkmark.seal.fill")
                        .foregroundStyle(NousTheme.accent)
                }
            }

            if availablePromoteBots.isEmpty {
                Text(L10n.t(
                    "No other bots configured yet. You can still promote this chat and add model personas inside the room.",
                    "当前没有其他智能体。你仍可将此会话升级为协作室，并在房间内添加多模型成员。"
                ))
                .font(.footnote)
                .foregroundStyle(NousTheme.inkSecondary)
            } else {
                ForEach(availablePromoteBots) { bot in
                    botSelectionRow(bot)
                }
            }
        } header: {
            Text(L10n.t("Add Bots to Room", "邀请智能体加入"))
        }
    }

    @ViewBuilder
    private var newRoomParticipantsSection: some View {
        Section {
            Picker(L10n.t("Lineup", "成员阵容"), selection: $setupMode) {
                ForEach(ParticipantSetupMode.allCases) { mode in
                    Text(mode.title).tag(mode)
                }
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("create-room-lineup-picker")

            if orderedBots.isEmpty {
                Text(L10n.t(
                    "No bots available on this Hub yet.",
                    "当前 Hub 暂无可用智能体。"
                ))
                .font(.footnote)
                .foregroundStyle(NousTheme.inkSecondary)
            } else if setupMode == .multiBot {
                ForEach(orderedBots) { bot in
                    botSelectionRow(bot)
                }
                if selectedBotIds.count < 2 {
                    Text(L10n.t("Select at least 2 bots (or switch to 1 Bot × Models).", "请至少选择 2 个智能体（或切换到“单智能体 × 多模型”）。"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.warn)
                }
            } else {
                Picker(L10n.t("Base Bot", "基础智能体"), selection: $anchorBotId) {
                    ForEach(orderedBots) { bot in
                        Text(bot.name).tag(bot.id)
                    }
                }
                .pickerStyle(.menu)

                ForEach(availableModelChoices.prefix(12)) { choice in
                    let isSelected = selectedModelKeys.contains(choice.id)
                    Button {
                        Haptics.selection()
                        if isSelected {
                            selectedModelKeys.remove(choice.id)
                        } else {
                            selectedModelKeys.insert(choice.id)
                        }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(isSelected ? NousTheme.accent : NousTheme.inkTertiary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(choice.modelId)
                                    .font(.subheadline.monospaced().weight(.medium))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .lineLimit(1)
                                Text(choice.providerId)
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                            Spacer()
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }

                HStack(spacing: 8) {
                    TextField(L10n.t("Add custom model ID…", "添加自定义模型 ID…"), text: $customModelDraft)
                        .font(.subheadline.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button(L10n.t("Add", "添加")) {
                        let clean = customModelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !clean.isEmpty else { return }
                        if !customModels.contains(clean) {
                            customModels.append(clean)
                        }
                        let provider = anchorBot?.defaultProvider ?? ""
                        selectedModelKeys.insert("\(provider)::\(clean)")
                        customModelDraft = ""
                    }
                    .font(.subheadline.weight(.semibold))
                    .disabled(customModelDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                if selectedModelKeys.count < 2 {
                    Text(L10n.t("Select at least 2 models to compare or collaborate.", "请至少选择 2 个模型参与协作或对比。"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.warn)
                }
            }
        } header: {
            Text(L10n.t("Participants", "参与成员"))
        }
    }

    private func botSelectionRow(_ bot: BotSummary) -> some View {
        let isSelected = selectedBotIds.contains(bot.id)
        return Button {
            Haptics.selection()
            if isSelected {
                selectedBotIds.remove(bot.id)
            } else {
                selectedBotIds.insert(bot.id)
            }
        } label: {
            HStack(spacing: 10) {
                BotMonogramAvatar(name: bot.name, seed: bot.slug, size: 30)
                VStack(alignment: .leading, spacing: 2) {
                    Text(bot.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(bot.defaultModel)
                        .font(.caption.monospaced())
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                }
                Spacer()
                Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                    .font(.body)
                    .foregroundStyle(isSelected ? NousTheme.accent : NousTheme.inkTertiary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("create-room-bot-\(bot.slug)")
    }

    // MARK: - Helpers & Submission

    private func floorPolicyDescription(_ policy: CollabFloorPolicy) -> String {
        switch policy {
        case .directed:
            return L10n.t(
                "Zero cross-talk: only @mentioned members wake and reply.",
                "零串台：仅被 @提及的成员被唤醒发言，节奏清晰。"
            )
        case .council:
            return L10n.t(
                "Structured Blind -> Reveal & Cross-Critique -> Synthesis workflow.",
                "结构化多模型会诊：独立盲答 -> 揭晓互评 -> 综合裁决。"
            )
        case .open:
            return L10n.t(
                "Open all-hands discussion with anti-echo deduplication and commit gate.",
                "开放群聊讨论，内置防复读去重与并发提交门禁。"
            )
        case .unknown(let raw):
            return raw
        }
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private func seedInitialSelections() {
        if let sourceSession {
            if title.isEmpty {
                title = "Room: \(sourceSession.displayTitle)"
            }
            if selectedBotIds.isEmpty, let firstExtra = availablePromoteBots.first {
                selectedBotIds.insert(firstExtra.id)
            }
        } else {
            if selectedBotIds.isEmpty {
                for bot in orderedBots.prefix(2) {
                    selectedBotIds.insert(bot.id)
                }
            }
            if anchorBotId.isEmpty, let first = orderedBots.first {
                anchorBotId = first.id
            }
            if selectedModelKeys.isEmpty {
                for choice in availableModelChoices.prefix(2) {
                    selectedModelKeys.insert(choice.id)
                }
            }
            if orderedBots.count == 1 {
                setupMode = .singleBotMultiModel
            }
        }
    }

    private func submit() {
        guard canSubmit else { return }
        Haptics.medium()
        isSubmitting = true
        errorMessage = nil

        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanObjective = objective.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanBriefNote = briefNote.trimmingCharacters(in: .whitespacesAndNewlines)

        Task {
            if let sourceSession {
                let extraBotIds = availablePromoteBots
                    .filter { selectedBotIds.contains($0.id) }
                    .map(\.id)
                let input = PromoteSessionToRoomInput(
                    kind: roomKind,
                    title: cleanTitle.isEmpty ? nil : cleanTitle,
                    floorPolicy: floorPolicy,
                    workstreamId: sourceSession.workstreamId,
                    projectId: sourceSession.projectId,
                    bots: extraBotIds.isEmpty ? nil : extraBotIds,
                    briefNote: cleanBriefNote.isEmpty ? nil : cleanBriefNote,
                    objective: cleanObjective.isEmpty ? nil : cleanObjective
                )
                let res = await store.promoteSessionToCollabRoom(sessionId: sourceSession.id, input: input)
                isSubmitting = false
                if let res {
                    Haptics.success()
                    dismiss()
                    onCreated?(res.room.id)
                } else {
                    Haptics.error()
                    errorMessage = store.lastErrorMessage ?? L10n.t("Failed to promote session.", "升级为协作室失败。")
                }
            } else {
                var usedHandles: Set<String> = ["owner"]
                var members: [AddCollabMemberInput] = [
                    AddCollabMemberInput(
                        handle: "owner",
                        displayName: "Owner",
                        role: .owner,
                        runtimeKind: .owner
                    ),
                ]

                if setupMode == .multiBot {
                    let chosen = orderedBots.filter { selectedBotIds.contains($0.id) }
                    for (idx, bot) in chosen.enumerated() {
                        let handle = CollabMentionHelper.allocateUniqueHandle(
                            bot.slug.isEmpty ? bot.name : bot.slug,
                            used: &usedHandles
                        )
                        members.append(
                            AddCollabMemberInput(
                                handle: handle,
                                displayName: bot.name,
                                role: idx == 0 ? .coordinator : .specialist,
                                runtimeKind: .nousBot,
                                botId: bot.id,
                                nodeId: nonEmpty(bot.defaultNodeId),
                                provider: nonEmpty(bot.defaultProvider),
                                model: nonEmpty(bot.defaultModel),
                                effort: nonEmpty(bot.defaultEffort)
                            )
                        )
                    }
                } else if let bot = anchorBot {
                    let chosen = availableModelChoices.filter { selectedModelKeys.contains($0.id) }
                    for (idx, choice) in chosen.enumerated() {
                        let shortModel = choice.modelId.split(separator: "/").last.map(String.init) ?? choice.modelId
                        let baseHandle = "\(bot.slug.isEmpty ? bot.name : bot.slug)_\(shortModel)"
                        let handle = CollabMentionHelper.allocateUniqueHandle(baseHandle, used: &usedHandles)
                        members.append(
                            AddCollabMemberInput(
                                handle: handle,
                                displayName: "\(bot.name) (\(shortModel))",
                                role: idx == 0 ? .coordinator : .specialist,
                                runtimeKind: .nousBot,
                                botId: bot.id,
                                nodeId: nonEmpty(bot.defaultNodeId),
                                provider: nonEmpty(choice.providerId) ?? nonEmpty(bot.defaultProvider),
                                model: nonEmpty(choice.modelId),
                                effort: nonEmpty(bot.defaultEffort)
                            )
                        )
                    }
                }

                let goalPatch: CollabGoalPatchInput? = cleanObjective.isEmpty
                    ? nil
                    : CollabGoalPatchInput(title: cleanTitle, objective: cleanObjective)

                let input = CreateCollabRoomInput(
                    kind: roomKind,
                    title: cleanTitle,
                    floorPolicy: floorPolicy,
                    goal: goalPatch,
                    members: members
                )
                let res = await store.createCollabRoom(input)
                isSubmitting = false
                if let res {
                    Haptics.success()
                    dismiss()
                    onCreated?(res.room.id)
                } else {
                    Haptics.error()
                    errorMessage = store.lastErrorMessage ?? L10n.t("Failed to create room.", "创建协作室失败。")
                }
            }
        }
    }
}
