import NousCore
import SwiftUI

private enum CronEditorMode: String, CaseIterable, Identifiable {
    case once
    case recurring

    var id: String { rawValue }
}

private enum CronEditorField: Hashable {
    case cronExpr
    case title
    case prompt
}

/// Calm Precision Mobile Cron & One-Shot Wakeup Creator / Editor sheet.
/// Features a native visual schedule builder (`Daily / Weekdays / Weekly [M..S] + Time Picker`)
/// with an expandable `Advanced Cron` disclosure, Timezone picker, debounced `/api/v1/cron/preview`
/// validation, Run History inspection, and Delete action in edit mode.
struct CronEditorSheetView: View {
    @Bindable var store: MultiHubStore
    let editingJob: CronJobRecord?
    @Environment(\.dismiss) private var dismiss

    @State private var mode: CronEditorMode
    @State private var selectedDelayMinutes: Int?
    @State private var wakeupDate: Date
    @State private var cronExpr: String
    @State private var visualSchedule: VisualCronSchedule
    @State private var visualTimeDate: Date
    @State private var advancedCronExpanded: Bool
    @State private var isSyncingVisualFromExpr = false
    @State private var timezone: String
    @State private var selectedBotId: String
    @State private var titleText: String
    @State private var promptText: String
    @State private var isEnabled: Bool

    @State private var isSubmitting = false
    @State private var isDeleting = false
    @State private var showDeleteConfirm = false
    @State private var errorMessage: String? = nil

    // Debounced cron preview
    @State private var previewTask: Task<Void, Never>? = nil
    @State private var cronPreview: CronPreviewResponse? = nil
    @State private var isLoadingPreview = false

    // Run history (edit mode)
    @State private var runHistory: [CronRunHistoryItem] = []
    @State private var isLoadingRuns = false
    @State private var runsError: String? = nil

    @FocusState private var focusedField: CronEditorField?

    init(store: MultiHubStore, editingJob: CronJobRecord? = nil) {
        self.store = store
        self.editingJob = editingJob

        let initialExpr: String
        let initialTz: String
        if let job = editingJob {
            _mode = State(initialValue: job.scheduleMode == "once" ? .once : .recurring)
            if let runAt = job.runAt, runAt > 0 {
                _wakeupDate = State(initialValue: Date(timeIntervalSince1970: TimeInterval(runAt) / 1000))
                _selectedDelayMinutes = State(initialValue: nil)
            } else {
                _wakeupDate = State(initialValue: Date().addingTimeInterval(30 * 60))
                _selectedDelayMinutes = State(initialValue: 30)
            }
            initialExpr = job.cronExpr.isEmpty ? "30 9 * * 1-5" : job.cronExpr
            let tz = job.timezone?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            initialTz = tz.isEmpty ? TimeZone.current.identifier : tz
            _selectedBotId = State(initialValue: job.botId ?? "")
            _titleText = State(initialValue: job.name)
            _promptText = State(initialValue: job.prompt ?? "")
            _isEnabled = State(initialValue: job.enabled)
        } else {
            _mode = State(initialValue: .once)
            _selectedDelayMinutes = State(initialValue: 30)
            _wakeupDate = State(initialValue: Date().addingTimeInterval(30 * 60))
            initialExpr = "30 9 * * 1-5"
            initialTz = TimeZone.current.identifier
            _selectedBotId = State(initialValue: "")
            _titleText = State(initialValue: "")
            _promptText = State(initialValue: "")
            _isEnabled = State(initialValue: true)
        }

        _cronExpr = State(initialValue: initialExpr)
        _timezone = State(initialValue: initialTz)
        if let parsed = VisualCronSchedule.parse(from: initialExpr) {
            _visualSchedule = State(initialValue: parsed)
            _visualTimeDate = State(initialValue: Self.makeTimeDate(hour: parsed.hour, minute: parsed.minute))
            _advancedCronExpanded = State(initialValue: false)
        } else {
            let fallback = VisualCronSchedule(frequency: .weekdays, hour: 9, minute: 30)
            _visualSchedule = State(initialValue: fallback)
            _visualTimeDate = State(initialValue: Self.makeTimeDate(hour: fallback.hour, minute: fallback.minute))
            _advancedCronExpanded = State(initialValue: true)
        }
    }

    private var isEditing: Bool {
        editingJob != nil
    }

    private var availableTimezones: [String] {
        var list = [
            TimeZone.current.identifier,
            "UTC",
            "Asia/Shanghai",
            "Asia/Tokyo",
            "Asia/Singapore",
            "America/Los_Angeles",
            "America/New_York",
            "Europe/London",
            "Europe/Berlin",
            "Australia/Sydney",
        ]
        if !timezone.isEmpty && !list.contains(timezone) {
            list.insert(timezone, at: 0)
        }
        var seen: Set<String> = []
        return list.filter { seen.insert($0).inserted }
    }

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

    private var hasServerValidationError: Bool {
        mode == .recurring && cronPreview?.valid == false
    }

    private var canSubmit: Bool {
        guard !isSubmitting && !isDeleting else { return false }
        guard !trimmedTitle.isEmpty, !trimmedPrompt.isEmpty else { return false }
        if mode == .recurring {
            return isCronExprValid && !hasServerValidationError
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
                    .disabled(isEditing)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                    .accessibilityIdentifier("cron-editor-mode-picker")

                    if isEditing {
                        Toggle(L10n.t("Schedule Enabled", "启用定时调度"), isOn: $isEnabled)
                            .tint(NousTheme.ok)
                            .listRowBackground(NousTheme.cardBackground)
                            .accessibilityIdentifier("cron-editor-enabled-toggle")
                    }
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
                            in: (isEditing ? min(Date(), wakeupDate) : Date())...,
                            displayedComponents: [.date, .hourAndMinute]
                        )
                        .accessibilityIdentifier("cron-editor-date-picker")
                    }
                    .listRowBackground(NousTheme.cardBackground)
                } else {
                    Section {
                        // Quick Presets Row
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(recurringPresets, id: \.id) { preset in
                                    let isSelected = trimmedCronExpr == preset.expr
                                    Button {
                                        Haptics.selection()
                                        applyPresetExpression(preset.expr)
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

                        // Native Visual Schedule Builder: Frequency (Daily / Weekdays / Weekly)
                        Picker(L10n.t("Repeat", "重复周期"), selection: Binding(
                            get: { visualSchedule.frequency },
                            set: { nextFreq in
                                Haptics.selection()
                                visualSchedule.frequency = nextFreq
                                if nextFreq == .weekly && visualSchedule.weekdays.isEmpty {
                                    visualSchedule.weekdays = [.monday, .wednesday, .friday]
                                }
                                syncExprFromVisual()
                            }
                        )) {
                            Text(L10n.t("Daily", "每天")).tag(VisualCronFrequency.daily)
                            Text(L10n.t("Weekdays", "工作日")).tag(VisualCronFrequency.weekdays)
                            Text(L10n.t("Weekly", "按周")).tag(VisualCronFrequency.weekly)
                        }
                        .pickerStyle(.segmented)
                        .accessibilityIdentifier("cron-visual-frequency-picker")

                        // Weekday M..S Circle Selector when Weekly
                        if visualSchedule.frequency == .weekly {
                            HStack(spacing: 6) {
                                ForEach(CronWeekday.allCases.sorted()) { day in
                                    let isSelected = visualSchedule.weekdays.contains(day)
                                    Button {
                                        Haptics.selection()
                                        if isSelected {
                                            if visualSchedule.weekdays.count > 1 {
                                                visualSchedule.weekdays.remove(day)
                                            }
                                        } else {
                                            visualSchedule.weekdays.insert(day)
                                        }
                                        syncExprFromVisual()
                                    } label: {
                                        Text(L10n.isChinese ? day.labelChinese : day.shortEnglish)
                                            .font(.caption.weight(.bold))
                                            .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                                            .frame(maxWidth: .infinity, minHeight: 32)
                                            .background(
                                                isSelected ? NousTheme.primaryButtonBg : NousTheme.surfaceElevated,
                                                in: Circle()
                                            )
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(L10n.isChinese ? "周\(day.labelChinese)" : day.labelEnglish)
                                    .accessibilityIdentifier("cron-weekday-\(day.rawValue)")
                                }
                            }
                            .padding(.vertical, 2)
                        }

                        // Native Time Picker
                        DatePicker(
                            L10n.t("Time", "执行时间"),
                            selection: Binding(
                                get: { visualTimeDate },
                                set: { next in
                                    visualTimeDate = next
                                    let comps = Calendar.current.dateComponents([.hour, .minute], from: next)
                                    visualSchedule.hour = comps.hour ?? 9
                                    visualSchedule.minute = comps.minute ?? 0
                                    syncExprFromVisual()
                                }
                            ),
                            displayedComponents: .hourAndMinute
                        )
                        .accessibilityIdentifier("cron-visual-time-picker")

                        // Timezone Picker
                        Picker(L10n.t("Timezone", "时区"), selection: $timezone) {
                            ForEach(availableTimezones, id: \.self) { tz in
                                Text(tz).tag(tz)
                            }
                        }
                        .accessibilityIdentifier("cron-editor-timezone-picker")

                        // Expandable Advanced Cron Disclosure (explicit button row for reliable Form hit-testing)
                        Button {
                            Haptics.selection()
                            withAnimation(.easeInOut(duration: 0.2)) {
                                advancedCronExpanded.toggle()
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Text(L10n.t("Advanced Cron", "高级 Cron 表达式"))
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Spacer()
                                Text(trimmedCronExpr)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .lineLimit(1)
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(NousTheme.inkTertiary)
                                    .rotationEffect(.degrees(advancedCronExpanded ? 90 : 0))
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("cron-advanced-disclosure")

                        if advancedCronExpanded {
                            VStack(alignment: .leading, spacing: 6) {
                                TextField("30 9 * * 1-5", text: $cronExpr)
                                    .font(.subheadline.monospaced())
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .focused($focusedField, equals: .cronExpr)
                                    .accessibilityIdentifier("cron-editor-expr-field")

                                cronPreviewStatusView
                            }
                            .padding(.top, 2)
                        } else {
                            cronPreviewStatusView
                        }
                    } header: {
                        Text(L10n.t("Schedule", "重复计划"))
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }

                // 3. Target Bot Picker (compact horizontal monogram chips)
                if !store.snapshot.bots.isEmpty {
                    Section(L10n.t("Target Bot", "目标智能体")) {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(store.snapshot.bots) { bot in
                                    let isSelected = selectedBot?.id == bot.id
                                    Button {
                                        guard !isEditing else { return }
                                        Haptics.selection()
                                        selectedBotId = bot.id
                                    } label: {
                                        HStack(spacing: 7) {
                                            BotMonogramAvatar(
                                                name: bot.name,
                                                seed: bot.slug,
                                                size: 24,
                                                invertedOnAccent: isSelected
                                            )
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
                                        .opacity(isEditing && !isSelected ? 0.5 : 1.0)
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(isEditing)
                                    .accessibilityIdentifier("cron-editor-bot-\(bot.slug)")
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }

                // 4. Title & Prompt Editor
                Section(L10n.t("Task Details", "任务内容")) {
                    TextField(
                        L10n.t("Schedule title (e.g. Morning CI Digest)", "任务标题（例如：每日早间 CI 巡检）"),
                        text: $titleText
                    )
                    .focused($focusedField, equals: .title)
                    .accessibilityIdentifier("cron-editor-title-field")

                    TextField(
                        L10n.t("Prompt to execute when triggered…", "触发时下发给智能体的指令内容…"),
                        text: $promptText,
                        axis: .vertical
                    )
                    .lineLimit(3...6)
                    .focused($focusedField, equals: .prompt)
                    .accessibilityIdentifier("cron-editor-prompt-field")
                }
                .listRowBackground(NousTheme.cardBackground)

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(NousTheme.danger)
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }

                // 5. Run History & Delete Schedule (when editing an existing job)
                if editingJob != nil {
                    runHistorySection

                    Section {
                        Button(role: .destructive) {
                            Haptics.warning()
                            showDeleteConfirm = true
                        } label: {
                            HStack {
                                Spacer()
                                if isDeleting {
                                    ProgressView()
                                        .controlSize(.small)
                                } else {
                                    Label(L10n.t("Delete Schedule", "删除定时任务"), systemImage: "trash")
                                        .font(.subheadline.weight(.semibold))
                                }
                                Spacer()
                            }
                        }
                        .disabled(isDeleting || isSubmitting)
                        .accessibilityIdentifier("cron-editor-delete-button")
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }
            }
            .nousGroupedFormStyle()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(navigationTitleText)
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
                            Text(isEditing ? L10n.t("Save", "保存") : L10n.t("Create", "创建"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(!canSubmit)
                    .accessibilityIdentifier("cron-editor-submit-button")
                }

                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button(L10n.t("Done", "完成")) {
                        focusedField = nil
                    }
                    .fontWeight(.semibold)
                }
            }
            .alert(
                L10n.t("Delete Scheduled Task?", "删除定时任务？"),
                isPresented: $showDeleteConfirm
            ) {
                Button(L10n.t("Cancel", "取消"), role: .cancel) {}
                Button(L10n.t("Delete", "确认删除"), role: .destructive) {
                    deleteEditingJob()
                }
            } message: {
                if let job = editingJob {
                    Text(L10n.t(
                        "\"\(job.name)\" will be permanently removed from this Hub's scheduler.",
                        "将从 Hub 调度器中永久删除“\(job.name)”。"
                    ))
                }
            }
            .onAppear {
                if selectedBotId.isEmpty, let first = store.snapshot.bots.first {
                    selectedBotId = first.id
                }
                if mode == .recurring {
                    scheduleCronPreview(expr: trimmedCronExpr)
                }
            }
            .onChange(of: cronExpr) { _, next in
                if !isSyncingVisualFromExpr, let parsed = VisualCronSchedule.parse(from: next) {
                    visualSchedule = parsed
                    visualTimeDate = Self.makeTimeDate(hour: parsed.hour, minute: parsed.minute)
                }
                if mode == .recurring {
                    scheduleCronPreview(expr: next.trimmingCharacters(in: .whitespacesAndNewlines))
                }
            }
            .onChange(of: timezone) { _, _ in
                if mode == .recurring {
                    scheduleCronPreview(expr: trimmedCronExpr)
                }
            }
            .onChange(of: mode) { _, next in
                if next == .recurring {
                    scheduleCronPreview(expr: trimmedCronExpr)
                } else {
                    previewTask?.cancel()
                    previewTask = nil
                    isLoadingPreview = false
                }
            }
            .task(id: editingJob?.id) {
                guard let job = editingJob else { return }
                await loadRunHistory(jobId: job.id)
            }
            .onDisappear {
                previewTask?.cancel()
                previewTask = nil
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("cron-editor-sheet")
    }

    private func syncExprFromVisual() {
        isSyncingVisualFromExpr = true
        cronExpr = visualSchedule.toCronExpression()
        isSyncingVisualFromExpr = false
    }

    private func applyPresetExpression(_ expr: String) {
        cronExpr = expr
        if let parsed = VisualCronSchedule.parse(from: expr) {
            visualSchedule = parsed
            visualTimeDate = Self.makeTimeDate(hour: parsed.hour, minute: parsed.minute)
        }
    }

    private static func makeTimeDate(hour: Int, minute: Int) -> Date {
        var comps = Calendar.current.dateComponents([.year, .month, .day], from: Date())
        comps.hour = hour
        comps.minute = minute
        return Calendar.current.date(from: comps) ?? Date()
    }

    private var navigationTitleText: String {
        if isEditing {
            return L10n.t("Edit Schedule", "编辑定时任务")
        }
        return mode == .once
            ? L10n.t("Schedule Wakeup", "新建单次唤醒")
            : L10n.t("New Cron Job", "新建定时任务")
    }

    // MARK: - Debounced Cron Preview UI

    @ViewBuilder
    private var cronPreviewStatusView: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !isCronExprValid {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.circle")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.warn)
                    Text(L10n.t("Enter 5 space-separated fields: min hour dom month dow", "请输入 5 段空格分隔表达式：分 时 日 月 周"))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.warn)
                }
            } else if isLoadingPreview {
                HStack(spacing: 6) {
                    ProgressView()
                        .controlSize(.mini)
                    Text(L10n.t("Checking next run times…", "正在校验并预览下次执行时间…"))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
            } else if let preview = cronPreview, !preview.valid {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "xmark.octagon.fill")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.danger)
                    Text(preview.error ?? L10n.t("Invalid cron expression", "无效的 Cron 表达式"))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.danger)
                }
                .accessibilityIdentifier("cron-preview-error")
            } else if let preview = cronPreview, preview.valid, !preview.nextRuns.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.ok)
                    Text(L10n.t("Valid · \(preview.timezone ?? timezone)", "表达式有效 · \(preview.timezone ?? timezone)"))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.ok)
                }

                VStack(alignment: .leading, spacing: 3) {
                    Text(L10n.t("Upcoming Runs", "即将执行"))
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                    ForEach(Array(preview.nextRuns.prefix(4).enumerated()), id: \.offset) { _, epochMs in
                        HStack(spacing: 5) {
                            Circle()
                                .fill(NousTheme.accent.opacity(0.65))
                                .frame(width: 4, height: 4)
                            Text(Date(timeIntervalSince1970: TimeInterval(epochMs) / 1000).formatted(date: .abbreviated, time: .shortened))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(NousTheme.inkPrimary)
                        }
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .accessibilityIdentifier("cron-preview-next-runs")
            } else {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.ok)
                    let summary = VisualCronSchedule.parse(from: trimmedCronExpr)?.humanSummary(chinese: L10n.isChinese)
                        ?? trimmedCronExpr
                    Text("\(summary) · \(timezone)")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
            }
        }
    }

    private func scheduleCronPreview(expr: String) {
        previewTask?.cancel()
        previewTask = nil

        guard expr.split(whereSeparator: \.isWhitespace).count == 5 else {
            cronPreview = nil
            isLoadingPreview = false
            return
        }

        let targetTz = timezone
        isLoadingPreview = true
        previewTask = Task {
            try? await Task.sleep(nanoseconds: 400_000_000)
            guard !Task.isCancelled else { return }
            do {
                let res = try await store.previewCron(expr: expr, timezone: targetTz)
                guard !Task.isCancelled else { return }
                cronPreview = res
            } catch {
                guard !Task.isCancelled else { return }
                cronPreview = nil
            }
            isLoadingPreview = false
        }
    }

    // MARK: - Run History Section

    private var runHistorySection: some View {
        Section(L10n.t("Run History", "执行记录")) {
            if isLoadingRuns {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text(L10n.t("Loading run history…", "正在加载执行记录…"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                .padding(.vertical, 4)
            } else if let runsError {
                Text(runsError)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
            } else if runHistory.isEmpty {
                Text(L10n.t("No runs recorded yet.", "暂无执行记录。"))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
            } else {
                ForEach(runHistory.prefix(10)) { run in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            runStateBadge(run.state)
                            Text(Date(timeIntervalSince1970: TimeInterval(run.startedAt ?? run.createdAt) / 1000).formatted(date: .abbreviated, time: .shortened))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(NousTheme.inkPrimary)
                            Spacer()
                            if let durationMs = run.durationMs {
                                Text(formattedDuration(durationMs))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(NousTheme.inkTertiary)
                            }
                        }

                        if let err = run.errorText?.trimmingCharacters(in: .whitespacesAndNewlines), !err.isEmpty {
                            Text(err)
                                .font(.caption2)
                                .foregroundStyle(NousTheme.danger)
                                .lineLimit(3)
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
        }
        .listRowBackground(NousTheme.cardBackground)
        .accessibilityIdentifier("cron-editor-run-history")
    }

    private func runStateBadge(_ rawState: String) -> some View {
        let lower = rawState.lowercased()
        let tint: Color = {
            switch lower {
            case "succeeded", "completed", "ok", "done": return NousTheme.ok
            case "failed", "error", "timeout": return NousTheme.danger
            case "running", "queued", "pending": return NousTheme.accent
            default: return NousTheme.inkSecondary
            }
        }()
        let label: String = {
            switch lower {
            case "succeeded", "completed", "ok", "done": return L10n.t("OK", "成功")
            case "failed", "error", "timeout": return L10n.t("Failed", "失败")
            case "running": return L10n.t("Running", "运行中")
            case "queued", "pending": return L10n.t("Queued", "排队中")
            case "cancelled", "canceled": return L10n.t("Cancelled", "已取消")
            default: return rawState
            }
        }()
        return Text(label)
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(tint.opacity(0.13), in: Capsule())
    }

    private func formattedDuration(_ ms: Int) -> String {
        if ms >= 1000 {
            return String(format: "%.1fs", Double(ms) / 1000.0)
        }
        return "\(ms)ms"
    }

    private func loadRunHistory(jobId: String) async {
        isLoadingRuns = true
        runsError = nil
        defer { isLoadingRuns = false }
        do {
            runHistory = try await store.fetchCronRuns(id: jobId)
        } catch {
            runHistory = []
            runsError = L10n.t("Run history unavailable offline.", "离线状态下无法加载执行记录。")
        }
    }

    // MARK: - Deletion & Submission

    private func deleteEditingJob() {
        guard let existing = editingJob, !isDeleting else { return }
        Haptics.warning()
        isDeleting = true
        Task {
            await store.deleteCronJob(existing)
            isDeleting = false
            dismiss()
        }
    }

    private func submit() {
        guard canSubmit else { return }
        Haptics.medium()
        focusedField = nil
        isSubmitting = true
        errorMessage = nil

        if let existing = editingJob {
            let runAtMs: Int64? = mode == .once
                ? Int64(wakeupDate.timeIntervalSince1970 * 1000)
                : nil
            let patch = UpdateCronJobInput(
                name: trimmedTitle,
                enabled: isEnabled,
                cronExpr: mode == .recurring ? trimmedCronExpr : nil,
                timezone: timezone,
                runAt: runAtMs,
                prompt: trimmedPrompt
            )
            Task {
                do {
                    _ = try await store.updateCronJob(id: existing.id, patch: patch)
                    Haptics.success()
                    isSubmitting = false
                    dismiss()
                } catch {
                    Haptics.error()
                    isSubmitting = false
                    errorMessage = error.localizedDescription
                }
            }
            return
        }

        let input: CreateCronJobInput
        if mode == .once {
            let runAtMs = Int64(max(Date().addingTimeInterval(60), wakeupDate).timeIntervalSince1970 * 1000)
            input = CreateCronJobInput(
                name: trimmedTitle,
                scheduleMode: "once",
                cronExpr: "",
                timezone: timezone,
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
                timezone: timezone,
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
