import NousCore
import SwiftUI

private enum CronEditorMode: String, CaseIterable, Identifiable {
    case once
    case recurring

    var id: String { rawValue }
}

/// Calm Precision Mobile Cron & One-Shot Wakeup Creator sheet.
/// Supports quick presets (+15m/+30m/+1h/+3h or custom DatePicker for One-Shot;
/// Weekdays 09:30 / Daily 09:00 / Fridays 18:00 or custom 5-field cron expression for Recurring),
/// Bot target picker with monograms, title & prompt input, and `POST /api/v1/cron` submission.
struct CronEditorSheetView: View {
    @Bindable var store: MultiHubStore
    @Environment(\.dismiss) private var dismiss

    @State private var mode: CronEditorMode = .once
    @State private var selectedDelayMinutes: Int? = 30
    @State private var wakeupDate: Date = Date().addingTimeInterval(30 * 60)
    @State private var cronExpr: String = "30 9 * * 1-5"
    @State private var selectedBotId: String = ""
    @State private var titleText: String = ""
    @State private var promptText: String = ""
    @State private var isSubmitting = false
    @State private var errorMessage: String? = nil

    private let delayPresets: [(id: String, minutes: Int, label: String)] = [
        ("15m", 15, "+15m"),
        ("30m", 30, "+30m"),
        ("1h", 60, "+1h"),
        ("3h", 180, "+3h"),
    ]

    private var recurringPresets: [(id: String, label: String, expr: String)] {
        [
            ("weekdays", L10n.t("Weekdays 09:30", "工作日 09:30"), "30 9 * * 1-5"),
            ("daily", L10n.t("Daily 09:00", "每日 09:00"), "0 9 * * *"),
            ("friday", L10n.t("Fridays 18:00", "每周五 18:00"), "0 18 * * 5"),
        ]
    }

    private var selectedBot: BotSummary? {
        store.snapshot.bots.first(where: { $0.id == selectedBotId }) ?? store.snapshot.bots.first
    }

    private var trimmedTitle: String {
        titleText.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var trimmedPrompt: String {
        promptText.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var trimmedCronExpr: String {
        cronExpr.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var isCronExprValid: Bool {
        trimmedCronExpr.split(whereSeparator: \.isWhitespace).count == 5
    }

    private var canSubmit: Bool {
        guard !isSubmitting else { return false }
        guard !trimmedTitle.isEmpty, !trimmedPrompt.isEmpty else { return false }
        if mode == .recurring {
            return isCronExprValid
        }
        return true
    }

    var body: some View {
        NavigationStack {
            Form {
                // 1. Schedule Mode Segmented Switcher
                Section(L10n.t("Schedule Type", "调度方式")) {
                    Picker(L10n.t("Schedule Type", "调度方式"), selection: $mode) {
                        Text(L10n.t("One-Shot Wakeup", "单次延迟唤醒")).tag(CronEditorMode.once)
                        Text(L10n.t("Recurring Cron", "周期定时任务")).tag(CronEditorMode.recurring)
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                    .accessibilityIdentifier("cron-editor-mode-picker")
                }

                // 2. Schedule Timing Controls
                if mode == .once {
                    Section(L10n.t("Wakeup Time", "唤醒时间")) {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(delayPresets, id: \.id) { preset in
                                    let isSelected = selectedDelayMinutes == preset.minutes
                                    Button {
                                        Haptics.selection()
                                        selectedDelayMinutes = preset.minutes
                                        wakeupDate = Date().addingTimeInterval(TimeInterval(preset.minutes * 60))
                                    } label: {
                                        Text(preset.label)
                                            .font(.caption.monospacedDigit().weight(.semibold))
                                            .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 6)
                                            .background(
                                                isSelected ? NousTheme.primaryButtonBg : NousTheme.surfaceElevated,
                                                in: Capsule()
                                            )
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("cron-preset-\(preset.id)")
                                }
                            }
                            .padding(.vertical, 2)
                        }

                        DatePicker(
                            L10n.t("Run At", "触发时刻"),
                            selection: Binding(
                                get: { wakeupDate },
                                set: { next in
                                    selectedDelayMinutes = nil
                                    wakeupDate = next
                                }
                            ),
                            in: Date()...,
                            displayedComponents: [.date, .hourAndMinute]
                        )
                        .accessibilityIdentifier("cron-editor-date-picker")
                    }
                } else {
                    Section {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(recurringPresets, id: \.id) { preset in
                                    let isSelected = trimmedCronExpr == preset.expr
                                    Button {
                                        Haptics.selection()
                                        cronExpr = preset.expr
                                    } label: {
                                        Text(preset.label)
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 6)
                                            .background(
                                                isSelected ? NousTheme.primaryButtonBg : NousTheme.surfaceElevated,
                                                in: Capsule()
                                            )
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("cron-preset-\(preset.id)")
                                }
                            }
                            .padding(.vertical, 2)
                        }

                        VStack(alignment: .leading, spacing: 4) {
                            TextField("30 9 * * 1-5", text: $cronExpr)
                                .font(.subheadline.monospaced())
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .accessibilityIdentifier("cron-editor-expr-field")

                            HStack(spacing: 6) {
                                Image(systemName: isCronExprValid ? "checkmark.circle.fill" : "exclamationmark.circle")
                                    .font(.caption2)
                                    .foregroundStyle(isCronExprValid ? NousTheme.ok : NousTheme.warn)
                                Text(
                                    isCronExprValid
                                        ? L10n.t("5-field cron · \(TimeZone.current.identifier)", "5 段 Cron 表达式 · \(TimeZone.current.identifier)")
                                        : L10n.t("Enter 5 space-separated fields: min hour dom month dow", "请输入 5 段空格分隔表达式：分 时 日 月 周")
                                )
                                .font(.caption2)
                                .foregroundStyle(isCronExprValid ? NousTheme.inkSecondary : NousTheme.warn)
                            }
                        }
                    } header: {
                        Text(L10n.t("Cron Expression", "周期表达式"))
                    }
                }

                // 3. Target Bot Picker (compact horizontal monogram chips)
                if !store.snapshot.bots.isEmpty {
                    Section(L10n.t("Target Bot", "目标智能体")) {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(store.snapshot.bots) { bot in
                                    let isSelected = selectedBot?.id == bot.id
                                    Button {
                                        Haptics.selection()
                                        selectedBotId = bot.id
                                    } label: {
                                        HStack(spacing: 7) {
                                            BotMonogramAvatar(name: bot.name, seed: bot.slug, size: 24)
                                            VStack(alignment: .leading, spacing: 1) {
                                                Text(bot.name)
                                                    .font(.caption.weight(.semibold))
                                                    .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                                                    .lineLimit(1)
                                                Text("@\(bot.slug)")
                                                    .font(.system(size: 10, design: .monospaced))
                                                    .foregroundStyle(isSelected ? NousTheme.primaryButtonFg.opacity(0.85) : NousTheme.inkTertiary)
                                                    .lineLimit(1)
                                            }
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(
                                            isSelected ? NousTheme.primaryButtonBg : NousTheme.surfaceElevated,
                                            in: Capsule()
                                        )
                                        .overlay(
                                            Capsule()
                                                .strokeBorder(isSelected ? Color.clear : NousTheme.hairline, lineWidth: 1)
                                        )
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("cron-editor-bot-\(bot.slug)")
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }

                // 4. Title & Prompt Editor
                Section(L10n.t("Task Details", "任务内容")) {
                    TextField(
                        L10n.t("Schedule title (e.g. Morning CI Digest)", "任务标题（例如：每日早间 CI 巡检）"),
                        text: $titleText
                    )
                    .accessibilityIdentifier("cron-editor-title-field")

                    TextField(
                        L10n.t("Prompt to execute when triggered…", "触发时下发给智能体的指令内容…"),
                        text: $promptText,
                        axis: .vertical
                    )
                    .lineLimit(3...6)
                    .accessibilityIdentifier("cron-editor-prompt-field")
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(NousTheme.danger)
                    }
                }
            }
            .navigationTitle(
                mode == .once
                    ? L10n.t("Schedule Wakeup", "新建单次唤醒")
                    : L10n.t("New Cron Job", "新建定时任务")
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("cron-editor-cancel-button")
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        submit()
                    } label: {
                        if isSubmitting {
                            ProgressView()
                        } else {
                            Text(L10n.t("Create", "创建"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(!canSubmit)
                    .accessibilityIdentifier("cron-editor-submit-button")
                }
            }
            .onAppear {
                if selectedBotId.isEmpty, let first = store.snapshot.bots.first {
                    selectedBotId = first.id
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("cron-editor-sheet")
    }

    private func submit() {
        guard canSubmit else { return }
        Haptics.medium()
        isSubmitting = true
        errorMessage = nil

        let input: CreateCronJobInput
        if mode == .once {
            let runAtMs = Int64(max(Date().addingTimeInterval(60), wakeupDate).timeIntervalSince1970 * 1000)
            input = CreateCronJobInput(
                name: trimmedTitle,
                scheduleMode: "once",
                cronExpr: "",
                timezone: TimeZone.current.identifier,
                runAt: runAtMs,
                autoDelete: true,
                kind: "turn",
                botId: selectedBot?.id,
                prompt: trimmedPrompt,
                enabled: true
            )
        } else {
            input = CreateCronJobInput(
                name: trimmedTitle,
                scheduleMode: "recurring",
                cronExpr: trimmedCronExpr,
                timezone: TimeZone.current.identifier,
                runAt: nil,
                autoDelete: false,
                kind: "turn",
                botId: selectedBot?.id,
                prompt: trimmedPrompt,
                enabled: true
            )
        }

        Task {
            do {
                _ = try await store.createCronJob(input)
                Haptics.success()
                isSubmitting = false
                dismiss()
            } catch {
                Haptics.error()
                isSubmitting = false
                errorMessage = error.localizedDescription
            }
        }
    }
}
