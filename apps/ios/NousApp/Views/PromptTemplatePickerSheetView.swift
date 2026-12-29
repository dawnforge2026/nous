import NousCore
import SwiftUI

struct PromptTemplatePickerSheetView: View {
    @Bindable var store: MultiHubStore
    let botId: String?
    let onInsert: (String) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var searchQuery: String = ""
    @State private var selectedCategory: PromptTemplateCategory? = nil
    @State private var isLoadingList = false
    @State private var isLoadingDetail = false
    @State private var selectedTemplate: PromptTemplateDetail? = nil
    @State private var variableValues: [String: String] = [:]

    private var filteredTemplates: [PromptTemplateSummary] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return store.promptTemplates.filter { tpl in
            if let selectedCategory, tpl.category != selectedCategory {
                return false
            }
            guard !q.isEmpty else { return true }
            return tpl.title.lowercased().contains(q)
                || tpl.slug.lowercased().contains(q)
                || tpl.description.lowercased().contains(q)
                || tpl.category.rawValue.lowercased().contains(q)
        }
    }

    var body: some View {
        NavigationStack {
            Group {
                if let detail = selectedTemplate {
                    templateFillView(detail)
                } else {
                    templateBrowseView
                }
            }
            .background(NousTheme.surface.ignoresSafeArea())
            .navigationTitle(
                selectedTemplate?.title ?? L10n.t("Prompt Templates", "提示词模板")
            )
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
                                Text(L10n.t("Templates", "模板列表"))
                            }
                        }
                        .accessibilityIdentifier("prompt-templates-back-button")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Close", "关闭")) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("prompt-templates-close-button")
                }
            }
            .task {
                isLoadingList = true
                _ = await store.fetchPromptTemplates(botId: botId)
                isLoadingList = false
            }
        }
    }

    // MARK: - Browse View (Search + Category Pills + Template List)

    private var templateBrowseView: some View {
        VStack(spacing: 0) {
            VStack(spacing: 10) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(NousTheme.inkTertiary)
                    TextField(
                        L10n.t("Search templates…", "搜索模板名称或描述…"),
                        text: $searchQuery
                    )
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled(true)
                    .accessibilityIdentifier("prompt-templates-search-field")

                    if !searchQuery.isEmpty {
                        Button {
                            searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Clear search", "清空搜索"))
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(NousTheme.hairline, lineWidth: 1)
                )

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        categoryChip(title: L10n.t("All", "全部"), category: nil, idSuffix: "all")
                        ForEach(PromptTemplateCategory.standardCategories) { cat in
                            categoryChip(title: categoryLabel(cat), category: cat, idSuffix: cat.rawValue)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 10)

            Divider().overlay(NousTheme.hairline)

            if store.promptTemplatesUnsupportedByHub {
                unsupportedView
            } else if isLoadingList && store.promptTemplates.isEmpty {
                VStack(spacing: 10) {
                    ProgressView()
                    Text(L10n.t("Loading prompt templates…", "正在加载提示词模板…"))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if filteredTemplates.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.title2)
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(L10n.t("No matching templates", "暂无匹配的提示词模板"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(L10n.t("Try clearing the search query or switching category.", "尝试清空关键词或切换分类筛选。"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(24)
            } else {
                ScrollView {
                    LazyVStack(spacing: 10) {
                        ForEach(filteredTemplates) { tpl in
                            templateRow(tpl)
                        }
                    }
                    .padding(16)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("prompt-templates-sheet")
    }

    private func categoryChip(title: String, category: PromptTemplateCategory?, idSuffix: String) -> some View {
        let isSelected = selectedCategory == category
        return Button {
            Haptics.selection()
            selectedCategory = category
        } label: {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkSecondary)
                .padding(.horizontal, 11)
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
        .accessibilityIdentifier("prompt-templates-category-\(idSuffix)")
    }

    private func templateRow(_ tpl: PromptTemplateSummary) -> some View {
        let placeholderCount = max(
            tpl.variables.count,
            tpl.body.map { PromptTemplateInterpolator.extractPlaceholders(from: $0).count } ?? 0
        )

        return Button {
            Haptics.selection()
            Task { await selectTemplate(tpl) }
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 6) {
                    Text(tpl.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    Text(scopeLabel(tpl.scope))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(scopeTint(tpl.scope))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(scopeTint(tpl.scope).opacity(0.14), in: Capsule())

                    Image(systemName: "chevron.right")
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
                    Text(categoryLabel(tpl.category))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(NousTheme.surfaceElevated, in: Capsule())

                    Text("/\(tpl.slug)")
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkTertiary)

                    if placeholderCount > 0 {
                        Label(
                            L10n.t("\(placeholderCount) vars", "\(placeholderCount) 个变量"),
                            systemImage: "curlybraces"
                        )
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.accent)
                    }

                    Spacer()
                }
            }
            .padding(13)
            .calmCard(cornerRadius: NousTheme.radiusMedium)
            .contentShape(Rectangle())
        }
        .buttonStyle(CalmPressButtonStyle())
        .accessibilityIdentifier("prompt-template-row-\(tpl.slug)")
    }

    // MARK: - Variable Fill-In & Live Preview

    private func templateFillView(_ detail: PromptTemplateDetail) -> some View {
        PromptTemplateFillFormView(
            detail: detail,
            variableValues: $variableValues,
            isLoadingDetail: isLoadingDetail,
            onInsert: { rendered in
                onInsert(rendered)
                dismiss()
            }
        )
    }

    private var unsupportedView: some View {
        VStack(spacing: 8) {
            Image(systemName: "doc.badge.ellipsis")
                .font(.title2)
                .foregroundStyle(NousTheme.warn)
            Text(L10n.t("Prompt Templates Unavailable", "当前 Hub 不支持提示词模板"))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
            Text(L10n.t(
                "This Hub returned HTTP 404 for prompt templates. Upgrade your Nous Hub to browse reusable templates.",
                "该 Hub 对提示词模板接口返回 HTTP 404，升级 Nous Hub 后即可使用。"
            ))
            .font(.caption)
            .foregroundStyle(NousTheme.inkSecondary)
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }

    // MARK: - Helpers

    private func selectTemplate(_ summary: PromptTemplateSummary) async {
        if let immediate = summary.toDetail() {
            applySelectedTemplate(immediate)
        }
        isLoadingDetail = true
        defer { isLoadingDetail = false }
        if let full = await store.fetchPromptTemplateDetail(slug: summary.slug, botId: botId) {
            applySelectedTemplate(full)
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

    private func categoryLabel(_ category: PromptTemplateCategory) -> String {
        switch category {
        case .engineering: return L10n.t("Engineering", "工程研发")
        case .review: return L10n.t("Review", "代码评审")
        case .ops: return L10n.t("Ops", "运维诊断")
        case .planning: return L10n.t("Planning", "规划设计")
        case .custom: return L10n.t("Custom", "自定义")
        case .unknown(let raw): return raw
        }
    }

    private func scopeLabel(_ scope: PromptTemplateScope) -> String {
        switch scope {
        case .builtin: return L10n.t("Built-in", "内置")
        case .global: return L10n.t("Global", "全局")
        case .bot: return L10n.t("Bot", "智能体")
        case .unknown(let raw): return raw
        }
    }

    private func scopeTint(_ scope: PromptTemplateScope) -> Color {
        PromptTemplateDisplayHelper.scopeTint(scope)
    }
}

enum PromptTemplateDisplayHelper {
    @MainActor
    static func categoryLabel(_ category: PromptTemplateCategory) -> String {
        switch category {
        case .engineering: return L10n.t("Engineering", "工程研发")
        case .review: return L10n.t("Review", "代码评审")
        case .ops: return L10n.t("Ops", "运维诊断")
        case .planning: return L10n.t("Planning", "规划设计")
        case .custom: return L10n.t("Custom", "自定义")
        case .unknown(let raw): return raw
        }
    }

    @MainActor
    static func scopeLabel(_ scope: PromptTemplateScope) -> String {
        switch scope {
        case .builtin: return L10n.t("Built-in", "内置")
        case .global: return L10n.t("Global", "全局")
        case .bot: return L10n.t("Bot", "智能体")
        case .unknown(let raw): return raw
        }
    }

    static func scopeTint(_ scope: PromptTemplateScope) -> Color {
        switch scope {
        case .builtin: return NousTheme.inkSecondary
        case .global: return NousTheme.accent
        case .bot: return NousTheme.delegation
        case .unknown: return NousTheme.inkTertiary
        }
    }
}

/// Shared variable fill-in & live preview form used by both `PromptTemplatePickerSheetView`
/// and the unified `/` Slash Hub (`NativeSlashCommandsSheet`).
struct PromptTemplateFillFormView: View {
    let detail: PromptTemplateDetail
    @Binding var variableValues: [String: String]
    var isLoadingDetail: Bool = false
    let onInsert: (String) -> Void

    var body: some View {
        let variables = detail.resolvedVariables
        let defaultsMap = Dictionary(
            variables.compactMap { v -> (String, String)? in
                guard let def = v.defaultValue else { return nil }
                return (v.name, def)
            },
            uniquingKeysWith: { _, latest in latest }
        )
        let rendered = PromptTemplateInterpolator.render(
            template: detail.body,
            values: variableValues,
            defaults: defaultsMap
        )
        let missingRequired = variables.filter { v in
            guard v.required else { return false }
            let val = variableValues[v.name]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let def = v.defaultValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return val.isEmpty && def.isEmpty
        }

        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if !detail.description.isEmpty {
                        Text(detail.description)
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }

                    if !variables.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            Label(
                                L10n.t("Fill Variables", "填写变量"),
                                systemImage: "curlybraces"
                            )
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)

                            ForEach(variables) { variable in
                                VStack(alignment: .leading, spacing: 5) {
                                    HStack(spacing: 4) {
                                        Text(variable.displayLabel)
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(NousTheme.inkPrimary)
                                        Text("{{\(variable.name)}}")
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(NousTheme.inkTertiary)
                                        if variable.required {
                                            Text("*")
                                                .font(.caption.weight(.bold))
                                                .foregroundStyle(NousTheme.danger)
                                        }
                                    }
                                    TextField(
                                        variable.defaultValue ?? L10n.t("Enter \(variable.displayLabel)…", "输入 \(variable.displayLabel)…"),
                                        text: Binding(
                                            get: { variableValues[variable.name] ?? "" },
                                            set: { variableValues[variable.name] = $0 }
                                        )
                                    )
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 9)
                                    .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .strokeBorder(NousTheme.hairline, lineWidth: 1)
                                    )
                                    .accessibilityIdentifier("prompt-template-var-\(variable.name)")
                                }
                            }
                        }
                        .padding(14)
                        .calmCard(cornerRadius: NousTheme.radiusLarge)
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Label(L10n.t("Live Preview", "实时预览"), systemImage: "eye")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.inkSecondary)
                            Spacer()
                            if isLoadingDetail {
                                ProgressView().controlSize(.mini)
                            }
                        }

                        Text(rendered)
                            .font(.callout)
                            .foregroundStyle(NousTheme.inkPrimary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                            .padding(12)
                            .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .accessibilityIdentifier("prompt-template-preview")
                    }
                    .padding(14)
                    .calmCard(cornerRadius: NousTheme.radiusLarge)
                }
                .padding(16)
            }

            Divider().overlay(NousTheme.hairline)

            VStack(spacing: 6) {
                if !missingRequired.isEmpty {
                    Text(L10n.t(
                        "Fill required: \(missingRequired.map(\.displayLabel).joined(separator: ", "))",
                        "请填写必填项：\(missingRequired.map(\.displayLabel).joined(separator: "、"))"
                    ))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(NousTheme.warn)
                }

                Button {
                    Haptics.success()
                    onInsert(rendered)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "text.insert")
                            .font(.subheadline.weight(.semibold))
                        Text(L10n.t("Insert into Composer", "插入到输入框"))
                            .font(.subheadline.weight(.semibold))
                    }
                    .foregroundStyle(NousTheme.primaryButtonFg)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(
                        missingRequired.isEmpty ? NousTheme.primaryButtonBg : NousTheme.inkTertiary.opacity(0.45),
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(!missingRequired.isEmpty || rendered.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("prompt-template-insert-button")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(NousTheme.cardBackground)
        }
        .scrollDismissesKeyboard(.interactively)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("prompt-templates-sheet")
    }
}
