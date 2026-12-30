import NousCore
import SwiftUI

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

/// Shared variable fill-in & live preview form used by the unified `/` Slash Hub (`NativeSlashCommandsSheet`).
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
                            .background(NousTheme.surfaceSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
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
                    .frame(minHeight: 44)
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
