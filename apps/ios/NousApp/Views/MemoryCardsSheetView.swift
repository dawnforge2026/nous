import NousCore
import SwiftUI

// MARK: - Compact Fleet Entry Row for L4 Memory Cards

struct FleetMemoryCardsRow: View {
    @Bindable var store: MultiHubStore
    let onTap: () -> Void

    var body: some View {
        Button {
            Haptics.light()
            onTap()
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "brain.head.profile")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.delegation)
                    .frame(width: 26, height: 26)
                    .background(NousTheme.delegation.opacity(0.14), in: RoundedRectangle(cornerRadius: 7, style: .continuous))

                VStack(alignment: .leading, spacing: 1) {
                    Text(L10n.t("L4 Memory Cards", "L4 记忆卡片"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(subtitleText)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if !store.memoryCards.isEmpty {
                    Text("\(store.memoryCards.count)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(NousTheme.surfaceElevated, in: Capsule())
                }

                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkTertiary)
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("fleet-memory-cards-row")
    }

    private var subtitleText: String {
        if store.memoryCardsUnsupportedByHub {
            return L10n.t("Hub upgrade required", "需升级 Hub")
        }
        if store.memoryCards.isEmpty {
            return L10n.t("Bounded preferences, env notes & pitfalls", "管理全局、智能体与项目记忆卡片")
        }
        return L10n.t(
            "\(store.memoryCards.count) cards across global, bot & project scopes",
            "共 \(store.memoryCards.count) 张全局、智能体与项目记忆卡片"
        )
    }
}

// MARK: - Scope Filter Enum

private enum MemoryScopeFilter: String, CaseIterable, Identifiable {
    case all
    case global
    case bot
    case project

    var id: String { rawValue }

    @MainActor var label: String {
        switch self {
        case .all: return L10n.t("All", "全部")
        case .global: return L10n.t("Global", "全局")
        case .bot: return L10n.t("Bot", "智能体")
        case .project: return L10n.t("Project", "项目")
        }
    }

    var scope: MemoryCardScope? {
        switch self {
        case .all: return nil
        case .global: return .global
        case .bot: return .bot
        case .project: return .project
        }
    }
}

private enum MemoryEditorMode: Identifiable {
    case create
    case edit(MemoryCardDetail)

    var id: String {
        switch self {
        case .create: return "create"
        case .edit(let card): return "edit:\(card.id)"
        }
    }
}

// MARK: - L4 Memory Cards Browser Sheet

struct MemoryCardsSheetView: View {
    @Bindable var store: MultiHubStore
    @Environment(\.dismiss) private var dismiss

    @State private var scopeFilter: MemoryScopeFilter = .all
    @State private var searchQuery: String = ""
    @State private var isSearchPresented: Bool = false
    @State private var isLoading = false
    @State private var selectedCardSummary: MemoryCardSummary? = nil
    @State private var editorMode: MemoryEditorMode? = nil

    private var filteredCards: [MemoryCardSummary] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return store.memoryCards.filter { card in
            if let filterScope = scopeFilter.scope, card.scope != filterScope {
                return false
            }
            guard !q.isEmpty else { return true }
            return card.key.lowercased().contains(q)
                || card.summary.lowercased().contains(q)
                || card.scopeLabel.lowercased().contains(q)
                || card.category.rawValue.lowercased().contains(q)
                || card.tags.contains(where: { $0.lowercased().contains(q) })
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                // Scope filter pills
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(MemoryScopeFilter.allCases) { filter in
                            let isSelected = scopeFilter == filter
                            Button {
                                Haptics.selection()
                                scopeFilter = filter
                            } label: {
                                Text(filter.label)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkSecondary)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(
                                        isSelected ? NousTheme.primaryButtonBg : NousTheme.cardBackground,
                                        in: Capsule()
                                    )
                                    .overlay(
                                        Capsule().strokeBorder(isSelected ? Color.clear : NousTheme.hairline, lineWidth: 1)
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("memory-scope-\(filter.rawValue)")
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                }

                Divider().overlay(NousTheme.hairline)

                if store.memoryCardsUnsupportedByHub {
                    unsupportedView
                } else if isLoading && store.memoryCards.isEmpty {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text(L10n.t("Loading L4 memory cards…", "正在加载 L4 记忆卡片…"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if filteredCards.isEmpty {
                    emptyView
                } else {
                    ScrollView {
                        LazyVStack(spacing: 10) {
                            ForEach(filteredCards) { card in
                                memoryCardRow(card)
                            }
                        }
                        .padding(16)
                    }
                    .refreshable {
                        await reloadCards()
                    }
                }
            }
            .background(NousTheme.surface.ignoresSafeArea())
            .searchable(
                text: $searchQuery,
                isPresented: $isSearchPresented,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: L10n.t("Search key, summary, or #tag…", "搜索 key、摘要或 #标签…")
            )
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("memory-cards-sheet")
            .navigationTitle(L10n.t("L4 Memory Cards", "L4 记忆卡片"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Haptics.light()
                        isSearchPresented = false
                        searchQuery = ""
                        scopeFilter = .all
                        editorMode = .create
                    } label: {
                        Image(systemName: "plus.circle.fill")
                            .font(.body)
                            .foregroundStyle(NousTheme.accent)
                    }
                    .disabled(store.memoryCardsUnsupportedByHub)
                    .accessibilityLabel(L10n.t("New Memory Card", "新建记忆卡片"))
                    .accessibilityIdentifier("memory-cards-add-button")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("memory-cards-done-button")
                }
            }
            .navigationDestination(item: $selectedCardSummary) { summary in
                MemoryCardDetailView(
                    store: store,
                    summary: summary,
                    onEdit: { detail in
                        editorMode = .edit(detail)
                    },
                    onDeleted: {
                        searchQuery = ""
                        isSearchPresented = false
                        selectedCardSummary = nil
                    }
                )
            }
            .sheet(item: $editorMode) { mode in
                switch mode {
                case .create:
                    MemoryCardEditorSheet(store: store, editingCard: nil) { _ in
                        Task { await reloadCards() }
                    }
                case .edit(let detail):
                    MemoryCardEditorSheet(store: store, editingCard: detail) { updated in
                        selectedCardSummary = updated.summaryRecord
                        Task { await reloadCards() }
                    }
                }
            }
            .task {
                await reloadCards()
            }
        }
    }

    private func memoryCardRow(_ card: MemoryCardSummary) -> some View {
        Button {
            Haptics.selection()
            isSearchPresented = false
            selectedCardSummary = card
        } label: {
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 6) {
                    Text(memoryScopeBadge(card))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(memoryScopeTint(card.scope))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(memoryScopeTint(card.scope).opacity(0.14), in: Capsule())

                    Text(memoryCategoryLabel(card.category))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(NousTheme.surfaceElevated, in: Capsule())

                    if card.isStale {
                        Text(L10n.t("Stale", "待复核"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.warn)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(NousTheme.warn.opacity(0.14), in: Capsule())
                    }

                    Spacer(minLength: 4)

                    if let updatedAt = card.updatedAt, !updatedAt.isEmpty {
                        Text(updatedAt)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkTertiary)
                    }

                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }

                Text(card.key)
                    .font(.subheadline.monospaced().weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)

                Text(card.summary)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)

                if !card.tags.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 5) {
                            ForEach(card.tags, id: \.self) { tag in
                                Text("#\(tag)")
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.accent)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(NousTheme.accentSoft, in: Capsule())
                            }
                        }
                    }
                }
            }
            .padding(13)
            .calmCard(cornerRadius: NousTheme.radiusMedium)
            .contentShape(Rectangle())
        }
        .buttonStyle(CalmPressButtonStyle())
        .accessibilityIdentifier("memory-card-row-\(card.key)")
    }

    private var emptyView: some View {
        VStack(spacing: 10) {
            Image(systemName: "brain.head.profile")
                .font(.title2)
                .foregroundStyle(NousTheme.inkTertiary)
            Text(L10n.t("No Memory Cards", "暂无记忆卡片"))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
            Text(L10n.t(
                "Capture reusable preferences, environment notes, or pitfalls with the + button.",
                "点击右上角 + 快速记录偏好、环境说明或避坑指南。"
            ))
            .font(.caption)
            .foregroundStyle(NousTheme.inkSecondary)
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
        .accessibilityIdentifier("memory-cards-empty-state")
    }

    private var unsupportedView: some View {
        VStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.title2)
                .foregroundStyle(NousTheme.warn)
            Text(L10n.t("Memory Cards Not Supported", "当前 Hub 不支持记忆卡片"))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
            Text(L10n.t(
                "This Hub returned HTTP 404 for L4 Memory endpoints. Upgrade your Nous Hub to browse and edit bounded memory cards.",
                "该 Hub 对 L4 记忆接口返回 HTTP 404，升级 Nous Hub 后即可使用。"
            ))
            .font(.caption)
            .foregroundStyle(NousTheme.inkSecondary)
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }

    private func reloadCards() async {
        isLoading = true
        defer { isLoading = false }
        _ = await store.fetchMemoryCards()
    }
}

// MARK: - Memory Card Detail View (Markdown + Edit + Confirmed Delete)

private struct MemoryCardDetailView: View {
    @Bindable var store: MultiHubStore
    let summary: MemoryCardSummary
    let onEdit: (MemoryCardDetail) -> Void
    let onDeleted: () -> Void

    @State private var detail: MemoryCardDetail? = nil
    @State private var isLoadingDetail = false
    @State private var reloadToken = 0
    @State private var isDeleting = false
    @State private var showDeleteConfirm = false

    private var canEditDetail: Bool {
        detail != nil && !isLoadingDetail
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                // Metadata header card
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text(memoryScopeBadge(summary))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(memoryScopeTint(summary.scope))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(memoryScopeTint(summary.scope).opacity(0.14), in: Capsule())

                        Text(memoryCategoryLabel(summary.category))
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(NousTheme.surfaceElevated, in: Capsule())

                        Spacer()

                        if let updated = detail?.updatedAt ?? summary.updatedAt {
                            Text(updated)
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                    }

                    Text(summary.key)
                        .font(.headline.monospaced())
                        .foregroundStyle(NousTheme.inkPrimary)

                    Text(detail?.summary ?? summary.summary)
                        .font(.subheadline)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                .padding(14)
                .calmCard(cornerRadius: NousTheme.radiusLarge)

                // Markdown content card
                VStack(alignment: .leading, spacing: 10) {
                    Text(L10n.t("Content", "正文内容"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)

                    if isLoadingDetail && detail == nil {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(L10n.t("Loading card content…", "正在加载正文…"))
                                .font(.footnote)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        .padding(.vertical, 12)
                    } else if let loaded = detail {
                        if !loaded.content.isEmpty {
                            MarkdownContentView(text: loaded.content, store: store, density: .document)
                        } else {
                            Text(L10n.t("No additional Markdown content.", "暂无更多 Markdown 正文。"))
                                .font(.footnote)
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(L10n.t(
                                "Could not load full card content. Reload before editing to avoid overwriting the document.",
                                "未能加载完整卡片正文，请先重试加载后再编辑，以免覆盖原文。"
                            ))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)

                            Button {
                                Haptics.light()
                                reloadToken += 1
                            } label: {
                                Label(L10n.t("Retry", "重试"), systemImage: "arrow.clockwise")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(NousTheme.accent)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("memory-card-detail-retry-button")
                        }
                        .padding(.vertical, 4)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(14)
                .calmCard(cornerRadius: NousTheme.radiusLarge)
            }
            .padding(16)
        }
        .background(NousTheme.surface.ignoresSafeArea())
        .navigationTitle(summary.key)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    guard let loadedDetail = detail, !isLoadingDetail else { return }
                    Haptics.light()
                    onEdit(loadedDetail)
                } label: {
                    Image(systemName: "pencil")
                }
                .disabled(!canEditDetail)
                .accessibilityLabel(L10n.t("Edit Memory Card", "编辑记忆卡片"))
                .accessibilityIdentifier("memory-card-edit-button")

                Button(role: .destructive) {
                    Haptics.warning()
                    showDeleteConfirm = true
                } label: {
                    Image(systemName: "trash")
                        .foregroundStyle(NousTheme.danger)
                }
                .disabled(isDeleting)
                .accessibilityLabel(L10n.t("Delete Memory Card", "删除记忆卡片"))
                .accessibilityIdentifier("memory-card-delete-button")
            }
        }
        .alert(
            L10n.t("Delete Memory Card?", "删除记忆卡片？"),
            isPresented: $showDeleteConfirm
        ) {
            Button(L10n.t("Cancel", "取消"), role: .cancel) {}
            Button(L10n.t("Delete", "确认删除"), role: .destructive) {
                Task { await performDelete() }
            }
            .accessibilityIdentifier("memory-card-confirm-delete-button")
        } message: {
            Text(L10n.t(
                "\"\(summary.key)\" will be permanently removed from L4 memory.",
                "将永久删除 L4 记忆卡片“\(summary.key)”。"
            ))
        }
        .task(id: "\(summary.id)|\(reloadToken)") {
            isLoadingDetail = true
            detail = nil
            detail = await store.fetchMemoryCardDetail(
                scope: summary.scope,
                category: summary.category,
                key: summary.key,
                botId: summary.botId,
                projectId: summary.projectId
            )
            isLoadingDetail = false
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("memory-card-detail-view")
    }

    private func performDelete() async {
        isDeleting = true
        defer { isDeleting = false }
        let ok = await store.deleteMemoryCard(
            scope: summary.scope,
            category: summary.category,
            key: summary.key,
            botId: summary.botId,
            projectId: summary.projectId
        )
        if ok {
            Haptics.success()
            onDeleted()
        } else {
            Haptics.error()
        }
    }
}

// MARK: - New / Edit Memory Card Editor Sheet

private struct MemoryCardEditorSheet: View {
    @Bindable var store: MultiHubStore
    let editingCard: MemoryCardDetail?
    let onSaved: (MemoryCardDetail) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var scope: MemoryCardScope = .global
    @State private var category: MemoryCardCategory = .preference
    @State private var selectedBotId: String = ""
    @State private var selectedProjectId: String = ""
    @State private var keyText: String = ""
    @State private var didManuallyEditKey = false
    @State private var summaryText: String = ""
    @State private var tagsText: String = ""
    @State private var contentText: String = ""
    @State private var isSaving = false
    @State private var validationError: String? = nil

    private var parsedTags: [String] {
        MemoryCardSlugHelper.parseTags(from: tagsText)
    }

    private var isEditing: Bool { editingCard != nil }

    private var normalizedKey: String {
        keyText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var isKeyValid: Bool {
        MemoryCardSummary.isValidKey(normalizedKey)
    }

    private var canSave: Bool {
        guard isKeyValid else { return false }
        guard !summaryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        guard !contentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        if scope == .bot && selectedBotId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return false
        }
        if scope == .project && selectedProjectId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return false
        }
        return !isSaving
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(L10n.t("Scope & Category", "作用域与分类")) {
                    Picker(L10n.t("Scope", "作用域"), selection: $scope) {
                        Text(L10n.t("Global", "全局")).tag(MemoryCardScope.global)
                        Text(L10n.t("Bot", "智能体")).tag(MemoryCardScope.bot)
                        Text(L10n.t("Project", "项目")).tag(MemoryCardScope.project)
                    }
                    .disabled(isEditing)
                    .accessibilityIdentifier("memory-editor-scope-picker")

                    if scope == .bot {
                        if store.snapshot.bots.isEmpty {
                            TextField(L10n.t("Bot ID or slug", "智能体 ID 或 slug"), text: $selectedBotId)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled(true)
                                .disabled(isEditing)
                        } else {
                            Picker(L10n.t("Bot", "智能体"), selection: $selectedBotId) {
                                ForEach(store.snapshot.bots) { bot in
                                    Text(bot.name).tag(bot.slug)
                                }
                            }
                            .disabled(isEditing)
                        }
                    } else if scope == .project {
                        if store.snapshot.projects.isEmpty {
                            TextField(L10n.t("Project ID", "项目 ID"), text: $selectedProjectId)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled(true)
                                .disabled(isEditing)
                        } else {
                            Picker(L10n.t("Project", "项目"), selection: $selectedProjectId) {
                                ForEach(store.snapshot.projects) { project in
                                    Text(project.name).tag(project.id)
                                }
                            }
                            .disabled(isEditing)
                        }
                    }

                    Picker(L10n.t("Category", "分类"), selection: $category) {
                        ForEach(MemoryCardCategory.editableCategories) { cat in
                            Text(memoryCategoryLabel(cat)).tag(cat)
                        }
                    }
                    .disabled(isEditing)
                    .accessibilityIdentifier("memory-editor-category-picker")
                }
                .listRowBackground(NousTheme.cardBackground)

                Section {
                    TextField(L10n.t("Title / one-line summary", "标题 / 简短单行摘要"), text: $summaryText)
                        .onChange(of: summaryText) { _, next in
                            guard !isEditing, !didManuallyEditKey else { return }
                            keyText = MemoryCardSlugHelper.generateKey(from: next, category: category)
                        }
                        .accessibilityIdentifier("memory-editor-summary-field")

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            TextField(L10n.t("Auto-generated key (e.g. qa.dark-mode)", "自动生成 Key（可手动修改）"), text: Binding(
                                get: { keyText },
                                set: { next in
                                    keyText = next
                                    didManuallyEditKey = !next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                }
                            ))
                            .font(.subheadline.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled(true)
                            .disabled(isEditing)
                            .accessibilityIdentifier("memory-editor-key-field")

                            if !isEditing && didManuallyEditKey && !summaryText.isEmpty {
                                Button(L10n.t("Auto", "自动")) {
                                    didManuallyEditKey = false
                                    keyText = MemoryCardSlugHelper.generateKey(from: summaryText, category: category)
                                }
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                                .buttonStyle(.plain)
                            }
                        }

                        if !keyText.isEmpty && !isKeyValid {
                            Text(L10n.t(
                                "Key must be 2–64 chars using lowercase letters, digits, '.', '_', or '-'.",
                                "Key 需为 2–64 位小写字母、数字、'.'、'_' 或 '-'。"
                            ))
                            .font(.caption)
                            .foregroundStyle(NousTheme.danger)
                        }
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        TextField(
                            L10n.t("#tags (e.g. #ios #qa #review)", "#标签（如 #ios #qa #review）"),
                            text: $tagsText
                        )
                        .font(.subheadline)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                        .accessibilityIdentifier("memory-editor-tags-field")

                        if !parsedTags.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 5) {
                                    ForEach(parsedTags, id: \.self) { tag in
                                        Text("#\(tag)")
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(NousTheme.accent)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2.5)
                                            .background(NousTheme.accentSoft, in: Capsule())
                                    }
                                }
                            }
                        }
                    }
                } header: {
                    Text(L10n.t("Title, Key & Tags", "标题、标识与标签"))
                } footer: {
                    Text(L10n.t(
                        "Key auto-generates from your title; edit it anytime to override. Up to 8 #tags supported.",
                        "标识会根据标题自动生成，也可手动覆盖；最多支持 8 个 #标签。"
                    ))
                }
                .listRowBackground(NousTheme.cardBackground)

                Section(L10n.t("Markdown Content", "Markdown 正文")) {
                    TextEditor(text: $contentText)
                        .frame(minHeight: 140)
                        .font(.body)
                        .accessibilityIdentifier("memory-editor-content-field")
                }
                .listRowBackground(NousTheme.cardBackground)

                if let validationError {
                    Section {
                        Text(validationError)
                            .font(.caption)
                            .foregroundStyle(NousTheme.danger)
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }
            }
            .nousGroupedFormStyle()
            .onChange(of: category) { _, nextCat in
                guard !isEditing, !didManuallyEditKey, !summaryText.isEmpty else { return }
                keyText = MemoryCardSlugHelper.generateKey(from: summaryText, category: nextCat)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("memory-card-editor-sheet")
            .navigationTitle(
                isEditing
                    ? L10n.t("Edit Memory Card", "编辑记忆卡片")
                    : L10n.t("New Memory Card", "新建记忆卡片")
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("memory-editor-cancel-button")
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await save() }
                    } label: {
                        if isSaving {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(L10n.t("Save", "保存"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(!canSave)
                    .accessibilityIdentifier("memory-editor-save-button")
                }
            }
            .onAppear {
                if let card = editingCard {
                    scope = card.scope
                    category = card.category
                    keyText = card.key
                    didManuallyEditKey = true
                    summaryText = card.summary
                    tagsText = card.tags.map { "#\($0)" }.joined(separator: " ")
                    contentText = card.content
                    selectedBotId = card.botId ?? card.scopeId ?? store.snapshot.bots.first?.slug ?? ""
                    selectedProjectId = card.projectId ?? card.scopeId ?? store.snapshot.projects.first?.id ?? ""
                } else {
                    selectedBotId = store.snapshot.bots.first?.slug ?? ""
                    selectedProjectId = store.snapshot.projects.first?.id ?? ""
                }
            }
        }
    }

    private func save() async {
        validationError = nil
        guard isKeyValid else {
            validationError = L10n.t("Invalid memory card key.", "记忆卡片 key 格式无效。")
            return
        }
        let cleanedSummary = summaryText.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedContent = contentText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanedSummary.isEmpty, !cleanedContent.isEmpty else {
            validationError = L10n.t("Summary and content are required.", "摘要与正文不能为空。")
            return
        }

        isSaving = true
        defer { isSaving = false }
        let input = MemoryCardUpsertRequest(
            scope: scope,
            projectId: scope == .project ? selectedProjectId : nil,
            botId: scope == .bot ? selectedBotId : nil,
            category: category,
            key: normalizedKey,
            summary: cleanedSummary,
            content: cleanedContent,
            stageTags: parsedTags.isEmpty ? nil : parsedTags
        )
        if let saved = await store.upsertMemoryCard(input) {
            Haptics.success()
            onSaved(saved)
            dismiss()
        } else {
            Haptics.error()
            validationError = store.lastErrorMessage ?? L10n.t("Failed to save memory card.", "保存记忆卡片失败。")
        }
    }
}

// MARK: - Shared Formatting Helpers

@MainActor
private func memoryScopeBadge(_ card: MemoryCardSummary) -> String {
    switch card.scope {
    case .global: return L10n.t("Global", "全局")
    case .bot: return card.scopeLabel.isEmpty ? L10n.t("Bot", "智能体") : "@\(card.scopeLabel)"
    case .project: return card.scopeLabel.isEmpty ? L10n.t("Project", "项目") : card.scopeLabel
    case .unknown(let raw): return raw
    }
}

private func memoryScopeTint(_ scope: MemoryCardScope) -> Color {
    switch scope {
    case .global: return NousTheme.accent
    case .bot: return NousTheme.delegation
    case .project: return NousTheme.ok
    case .unknown: return NousTheme.inkSecondary
    }
}

@MainActor
private func memoryCategoryLabel(_ category: MemoryCardCategory) -> String {
    switch category {
    case .preference: return L10n.t("Preference", "偏好")
    case .env: return L10n.t("Env", "环境")
    case .map: return L10n.t("Map", "结构图谱")
    case .pitfall: return L10n.t("Pitfall", "避坑")
    case .unknown(let raw): return raw
    }
}
