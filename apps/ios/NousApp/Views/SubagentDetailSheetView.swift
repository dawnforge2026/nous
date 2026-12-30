import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Drill-down Subagent Inspector sheet with Report / Trace (with only-errors & folded clusters) / Prompt & Metadata tabs.
struct SubagentDetailSheetView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String
    let lane: SubagentLaneViewModel
    let localEvents: [SessionEvent]

    @Environment(\.dismiss) private var dismiss

    enum DetailSection: Int, CaseIterable, Identifiable {
        case report = 0
        case trace = 1
        case promptAndMeta = 2

        var id: Int { rawValue }
        @MainActor
        var label: String {
            switch self {
            case .report: return L10n.t("Report", "汇报")
            case .trace: return L10n.t("Trace", "轨迹")
            case .promptAndMeta: return L10n.t("Prompt & Meta", "指令与元信息")
            }
        }
    }

    @State private var selectedSection: DetailSection = .report
    @State private var onlyErrors: Bool = false
    @State private var remoteSummary: SubagentSummaryRecord? = nil
    @State private var remoteEvents: [SessionEvent] = []
    @State private var hasMoreRemote: Bool = false
    @State private var isLoadingRemote: Bool = false
    @State private var isLoadingEarlier: Bool = false
    @State private var remoteLoaded: Bool = false
    @State private var remoteError: String? = nil
    @State private var expandedClusterIds: Set<String> = []
    @State private var expandedStepIds: Set<String> = []
    @State private var expandedThoughtIds: Set<String> = []
    @State private var fullTraceIOPreview: SubagentFullIOPreviewItem? = nil
    @State private var copiedPrompt: Bool = false
    @State private var copiedReport: Bool = false

    private let tracePreviewLimit = 2000

    private var effectiveSummary: SubagentLaneViewModel {
        guard let remote = remoteSummary else { return lane }
        return SubagentLaneViewModel(
            subagentId: lane.subagentId,
            turnIndex: remote.turnIndex,
            parentCallId: remote.parentCallId ?? lane.parentCallId,
            displayRole: lane.displayRole,
            agentType: remote.agentType ?? lane.agentType,
            model: remote.model ?? lane.model,
            status: remote.status,
            promptPreview: remote.promptPreview ?? lane.promptPreview,
            prompt: remote.prompt ?? lane.prompt,
            summaryPreview: remote.summaryPreview ?? lane.summaryPreview,
            finalReport: remote.finalReport ?? lane.finalReport,
            workspaceUris: (remote.workspaceUris?.isEmpty == false ? remote.workspaceUris! : lane.workspaceUris),
            startedAt: remote.startedAt > 0 ? remote.startedAt : lane.startedAt,
            completedAt: remote.completedAt ?? lane.completedAt,
            durationMs: remote.durationMs ?? lane.durationMs,
            stepCount: max(remote.stepCount, lane.stepCount),
            successCount: max(remote.successCount, lane.successCount),
            errorCount: max(remote.errorCount, lane.errorCount),
            highErrorRate: remote.highErrorRate || lane.highErrorRate,
            errorGroups: remote.errorGroups.isEmpty ? lane.errorGroups : remote.errorGroups,
            currentAction: remote.currentAction ?? lane.currentAction,
            thinkingPreview: remote.thinkingPreview ?? lane.thinkingPreview,
            usage: remote.usage ?? lane.usage
        )
    }

    private var localSubagentEvents: [SessionEvent] {
        localEvents.filter { ev in
            guard ev.isToolEvent || ev.kind == "subagent_thought" || ev.kind == "subagent_message" else {
                return false
            }
            let callId = ev.payload["callId"]?.stringValue ?? ev.payload["toolCallId"]?.stringValue
            let subId = ev.payload["subagentId"]?.stringValue
                ?? SubagentTimelineParser.parseSubagentCallIdPrefix(callId)?.subagentId
            return subId == lane.subagentId
        }
    }

    private var activeTraceEvents: [SessionEvent] {
        if remoteLoaded && (!remoteEvents.isEmpty || localSubagentEvents.isEmpty) {
            return remoteEvents
        }
        return localSubagentEvents
    }

    private var traceItems: [SubagentTraceItem] {
        SubagentTimelineParser.buildTraceItems(from: activeTraceEvents, onlyErrors: onlyErrors)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                headerBanner

                Picker("", selection: $selectedSection) {
                    ForEach(DetailSection.allCases) { sec in
                        Text(sec.label).tag(sec)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

                Divider().overlay(NousTheme.hairline)

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if let remoteError {
                            HStack(spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.warn)
                                Text(remoteError)
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 4)
                                Button(L10n.t("Retry", "重试")) {
                                    Task { await loadRemoteTrace(appendOlder: false) }
                                }
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                            }
                            .padding(11)
                            .calmCard(cornerRadius: 11, fill: NousTheme.cardBackground, border: NousTheme.warn.opacity(0.35))
                            .accessibilityIdentifier("subagent-remote-error-banner")
                        }

                        if effectiveSummary.highErrorRate && effectiveSummary.errorCount > 0 {
                            highErrorBanner
                        }

                        switch selectedSection {
                        case .report:
                            reportSection
                        case .trace:
                            traceSection
                        case .promptAndMeta:
                            promptAndMetaSection
                        }
                    }
                    .padding(16)
                }
                .refreshable {
                    await loadRemoteTrace(appendOlder: false)
                }
                .background(NousTheme.surface)
            }
            .background(NousTheme.surface.ignoresSafeArea())
            .navigationTitle(effectiveSummary.displayRole)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                }
            }
            .sheet(item: $fullTraceIOPreview) { item in
                SubagentFullTraceIOSheet(item: item)
            }
        }
        .task(id: onlyErrors) {
            await loadRemoteTrace(appendOlder: false)
        }
    }

    // MARK: - Header & Alert

    private var liveStatusInfo: (label: String, icon: String, tint: Color) {
        switch effectiveSummary.status {
        case .running:
            return (L10n.t("Running", "运行中"), "bolt.fill", NousTheme.accent)
        case .completed:
            return (L10n.t("Completed", "已完成"), "checkmark.circle.fill", NousTheme.ok)
        case .error:
            return (L10n.t("Failed", "失败"), "xmark.circle.fill", NousTheme.danger)
        case .cancelled:
            return (L10n.t("Cancelled", "已取消"), "stop.circle.fill", NousTheme.warn)
        }
    }

    private var headerBanner: some View {
        let status = liveStatusInfo
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                HStack(spacing: 4) {
                    Image(systemName: status.icon)
                        .font(.system(size: 10, weight: .bold))
                    Text(status.label)
                        .font(.caption2.weight(.bold))
                }
                .foregroundStyle(status.tint)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(status.tint.opacity(0.14), in: Capsule())
                .fixedSize()
                .accessibilityIdentifier("subagent-live-status-badge")

                if let agentType = effectiveSummary.agentType, !agentType.isEmpty {
                    Text(agentType)
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(NousTheme.cardBackground, in: Capsule())
                        .overlay(Capsule().strokeBorder(NousTheme.hairline, lineWidth: 1))
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if effectiveSummary.effectiveDurationMs > 0 {
                    Text(SubagentTimelineParser.formatDurationHuman(effectiveSummary.effectiveDurationMs))
                        .font(.caption2.monospacedDigit().weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .fixedSize()
                }
            }

            if let model = effectiveSummary.model, !model.isEmpty {
                HStack(spacing: 5) {
                    Image(systemName: "cpu")
                        .font(.system(size: 10))
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(model)
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
    }

    private var highErrorBanner: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(NousTheme.danger)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                Text(L10n.t(
                    "High Error Rate: \(effectiveSummary.errorCount)/\(effectiveSummary.stepCount) failed (\(Int((effectiveSummary.errorRate * 100).rounded()))%)",
                    "高错误率告警：\(effectiveSummary.errorCount) / \(effectiveSummary.stepCount) 步失败 (\(Int((effectiveSummary.errorRate * 100).rounded()))%)"
                ))
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.danger)

                if let top = effectiveSummary.errorGroups.first {
                    Text("\(top.toolName ?? top.key) × \(top.count)\(top.sampleMessage.map { " · \($0)" } ?? "")")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.danger.opacity(0.9))
                }
            }
            Spacer(minLength: 0)
        }
        .padding(11)
        .calmCard(
            cornerRadius: 11,
            fill: NousTheme.danger.opacity(0.09),
            border: NousTheme.danger.opacity(0.32)
        )
    }

    // MARK: - Tab 1: Report

    private var reportSection: some View {
        let reportText = (effectiveSummary.finalReport ?? effectiveSummary.summaryPreview ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(L10n.t("Final Report", "最终汇报"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Spacer()
                if !reportText.isEmpty {
                    Button {
                        copyToPasteboard(reportText)
                        copiedReport = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                            copiedReport = false
                        }
                    } label: {
                        Label(
                            copiedReport ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"),
                            systemImage: copiedReport ? "checkmark" : "doc.on.doc"
                        )
                        .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                }
            }

            if !reportText.isEmpty {
                MarkdownContentView(text: reportText, artifacts: [], store: store)
                    .padding(12)
                    .calmCard(cornerRadius: 12, fill: NousTheme.cardBackground, border: NousTheme.hairline)
            } else {
                Text(effectiveSummary.status == .running
                     ? L10n.t("Subagent is still running…", "子代理仍在执行中，完成后将展示最终汇报…")
                     : L10n.t("No final report body returned.", "该子代理未返回独立汇报正文。"))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .calmCard(cornerRadius: 12, fill: NousTheme.cardBackground, border: NousTheme.hairline)
            }
        }
    }

    // MARK: - Tab 2: Trace

    private var traceSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Toggle(isOn: $onlyErrors) {
                    Label(
                        L10n.t("Errors only (\(effectiveSummary.errorCount))", "仅看报错 (\(effectiveSummary.errorCount))"),
                        systemImage: "line.3.horizontal.decrease.circle"
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(effectiveSummary.errorCount > 0 ? NousTheme.danger : NousTheme.inkSecondary)
                }
                .toggleStyle(.switch)
                .tint(NousTheme.danger)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .calmCard(cornerRadius: 11, fill: NousTheme.cardBackground, border: NousTheme.hairline)

            if hasMoreRemote {
                HStack {
                    Spacer()
                    Button {
                        Task { await loadRemoteTrace(appendOlder: true) }
                    } label: {
                        HStack(spacing: 6) {
                            if isLoadingEarlier {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "clock.arrow.circlepath")
                            }
                            Text(L10n.t("Load Earlier Steps", "加载更早步骤"))
                                .font(.caption.weight(.semibold))
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isLoadingEarlier)
                    Spacer()
                }
            }

            if isLoadingRemote && traceItems.isEmpty {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(L10n.t("Loading subagent trace…", "正在按需加载子代理轨迹…"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.vertical, 20)
            } else if traceItems.isEmpty {
                if !onlyErrors && !effectiveSummary.errorGroups.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.t("Error summary clusters:", "错误聚类摘要："))
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                        ForEach(effectiveSummary.errorGroups) { g in
                            Text(L10n.t(
                                "\(g.toolName ?? g.key) failed × \(g.count)\(g.sampleMessage.map { " · \($0)" } ?? "")",
                                "\(g.toolName ?? g.key) 失败 × \(g.count)\(g.sampleMessage.map { " · \($0)" } ?? "")"
                            ))
                                .font(.caption.weight(.medium))
                                .foregroundStyle(NousTheme.danger)
                                .padding(9)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .calmCard(
                                    cornerRadius: 9,
                                    fill: NousTheme.danger.opacity(0.08),
                                    border: NousTheme.danger.opacity(0.24)
                                )
                        }
                    }
                } else {
                    Text(onlyErrors
                         ? L10n.t("No error steps found.", "当前筛选条件下无报错步骤。")
                         : L10n.t("No trace steps recorded.", "暂无可展示的工具轨迹。"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .calmCard(cornerRadius: 11, fill: NousTheme.cardBackground, border: NousTheme.hairline)
                }
            } else {
                VStack(spacing: 8) {
                    ForEach(traceItems) { item in
                        switch item {
                        case .thought(let thought):
                            thoughtRow(thought)
                        case .message(let msg):
                            messageRow(msg)
                        case .step(let step):
                            traceStepRow(step)
                        case .errorCluster(let cluster):
                            errorClusterCard(cluster)
                        }
                    }
                }
            }
        }
    }

    private func thoughtRow(_ thought: SubagentThoughtItem) -> some View {
        let isExpanded = expandedThoughtIds.contains(thought.id)
        let preview = thought.text
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.light()
                if isExpanded {
                    expandedThoughtIds.remove(thought.id)
                } else {
                    expandedThoughtIds.insert(thought.id)
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "brain")
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                    Text(L10n.t("Thinking", "思考过程"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)
                    if !isExpanded {
                        Text(preview)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                }
                .padding(9)
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().overlay(NousTheme.hairline)
                Text(thought.text)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .textSelection(.enabled)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .calmCard(
            cornerRadius: 10,
            fill: NousTheme.cardBackground,
            border: NousTheme.hairline
        )
    }

    private func messageRow(_ msg: SubagentMessageItem) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Image(systemName: msg.isFinalReport ? "doc.richtext" : "text.bubble")
                    .font(.caption2)
                    .foregroundStyle(msg.isFinalReport ? NousTheme.accent : NousTheme.inkSecondary)
                Text(msg.isFinalReport ? L10n.t("Final Report", "最终汇报") : L10n.t("Assistant Note", "阶段输出"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(msg.isFinalReport ? NousTheme.accent : NousTheme.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(
                        msg.isFinalReport ? NousTheme.accentSoft : NousTheme.surfaceElevated,
                        in: Capsule()
                    )
                Spacer()
            }
            MarkdownContentView(text: msg.text, artifacts: [], store: store)
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .calmCard(
            cornerRadius: 11,
            fill: NousTheme.cardBackground,
            border: msg.isFinalReport ? NousTheme.accent.opacity(0.32) : NousTheme.hairline
        )
    }

    private func errorClusterCard(_ cluster: SubagentErrorCluster) -> some View {
        let isExpanded = expandedClusterIds.contains(cluster.id)
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.light()
                if isExpanded {
                    expandedClusterIds.remove(cluster.id)
                } else {
                    expandedClusterIds.insert(cluster.id)
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(NousTheme.danger)
                    Text(L10n.t(
                        "\(cluster.toolName) failed × \(cluster.count) · \(cluster.sampleMessage)",
                        "\(cluster.toolName) 失败 × \(cluster.count) · \(cluster.sampleMessage)"
                    ))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.danger)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Spacer()
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.danger)
                }
                .padding(10)
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().overlay(NousTheme.danger.opacity(0.2))
                VStack(spacing: 6) {
                    ForEach(cluster.steps) { step in
                        traceStepRow(step)
                    }
                }
                .padding(8)
            }
        }
        .calmCard(
            cornerRadius: 11,
            fill: NousTheme.danger.opacity(0.07),
            border: NousTheme.danger.opacity(0.28)
        )
    }

    private func traceStepRow(_ step: SubagentTraceStep) -> some View {
        let isExpanded = expandedStepIds.contains(step.id)
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.light()
                if isExpanded {
                    expandedStepIds.remove(step.id)
                } else {
                    expandedStepIds.insert(step.id)
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: step.isError ? "xmark.circle.fill" : (step.isRunning ? "circle.dotted" : "checkmark.circle.fill"))
                        .font(.caption)
                        .foregroundStyle(step.isError ? NousTheme.danger : (step.isRunning ? NousTheme.accent : NousTheme.ok))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(step.toolName)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                        if let detail = step.detail, !detail.isEmpty {
                            Text(detail)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(1)
                        }
                    }
                    Spacer()
                    if let d = step.durationMs, d > 0 {
                        Text(SubagentTimelineParser.formatDurationHuman(d))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                }
                .padding(9)
            }
            .buttonStyle(.plain)

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    if let inp = step.inputText, !inp.isEmpty {
                        traceIOBlock(
                            label: L10n.t("Input", "输入"),
                            text: inp,
                            stepTitle: step.toolName,
                            isError: false
                        )
                    }
                    if let out = step.outputText, !out.isEmpty {
                        traceIOBlock(
                            label: L10n.t("Output", "输出"),
                            text: out,
                            stepTitle: step.toolName,
                            isError: step.isError
                        )
                    }
                }
                .padding(.horizontal, 9)
                .padding(.bottom, 9)
            }
        }
        .calmCard(
            cornerRadius: 10,
            fill: NousTheme.cardBackground,
            border: step.isError ? NousTheme.danger.opacity(0.28) : NousTheme.hairline
        )
    }

    private func traceIOBlock(label: String, text: String, stepTitle: String, isError: Bool) -> some View {
        let isTruncated = text.count > tracePreviewLimit
        let displayed = isTruncated ? String(text.prefix(tracePreviewLimit)) : text
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(label)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(isError ? NousTheme.danger : NousTheme.inkTertiary)
                Spacer()
                if isTruncated {
                    Text(L10n.t("Showing \(tracePreviewLimit) of \(text.count) chars", "已截断显示 \(tracePreviewLimit) / \(text.count) 字符"))
                        .font(.system(size: 10).monospacedDigit())
                        .foregroundStyle(NousTheme.warn)
                    Button {
                        Haptics.light()
                        fullTraceIOPreview = SubagentFullIOPreviewItem(
                            title: "\(stepTitle) · \(label)",
                            text: text,
                            isError: isError
                        )
                    } label: {
                        Text(L10n.t("View Full", "查看全文"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("subagent-trace-view-full-button")
                }
            }

            Text(displayed)
                .font(.caption2.monospaced())
                .foregroundStyle(isError ? NousTheme.danger : NousTheme.inkPrimary)
                .textSelection(.enabled)
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    isError ? NousTheme.danger.opacity(0.08) : NousTheme.codeBackground,
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
        }
    }

    // MARK: - Tab 3: Prompt & Metadata

    private var promptAndMetaSection: some View {
        let fullPrompt = (effectiveSummary.prompt ?? effectiveSummary.promptPreview ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(L10n.t("Task Prompt", "任务指令"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Spacer()
                    if !fullPrompt.isEmpty {
                        Button {
                            copyToPasteboard(fullPrompt)
                            copiedPrompt = true
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                                copiedPrompt = false
                            }
                        } label: {
                            Label(
                                copiedPrompt ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"),
                                systemImage: copiedPrompt ? "checkmark" : "doc.on.doc"
                            )
                            .font(.caption.weight(.medium))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                }

                if !effectiveSummary.workspaceUris.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(effectiveSummary.workspaceUris, id: \.self) { uri in
                                Label(uri, systemImage: "folder")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(NousTheme.surfaceElevated, in: Capsule())
                            }
                        }
                    }
                }

                Text(fullPrompt.isEmpty ? L10n.t("No prompt recorded.", "无持久化任务指令记录。") : fullPrompt)
                    .font(.caption)
                    .foregroundStyle(fullPrompt.isEmpty ? NousTheme.inkTertiary : NousTheme.inkPrimary)
                    .textSelection(.enabled)
                    .padding(11)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .calmCard(cornerRadius: 11, fill: NousTheme.cardBackground, border: NousTheme.hairline)
            }

            VStack(alignment: .leading, spacing: 8) {
                Text(L10n.t("Runtime Metadata", "运行元数据"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)

                VStack(spacing: 8) {
                    metaRow(
                        label: L10n.t("Agent Type / Model", "类型 / 模型"),
                        value: "\(effectiveSummary.agentType ?? "default")\(effectiveSummary.model.map { " · \($0)" } ?? "")"
                    )
                    metaRow(
                        label: L10n.t("Duration", "执行耗时"),
                        value: SubagentTimelineParser.formatDurationHuman(effectiveSummary.effectiveDurationMs)
                    )
                    metaRow(
                        label: L10n.t("Steps & Error Rate", "步数与错误率"),
                        value: L10n.t(
                            "\(effectiveSummary.stepCount) steps · \(effectiveSummary.successCount) ok · \(effectiveSummary.errorCount) failed (\(Int((effectiveSummary.errorRate * 100).rounded()))%)",
                            "\(effectiveSummary.stepCount) 步 · 成功 \(effectiveSummary.successCount) · 失败 \(effectiveSummary.errorCount) (\(Int((effectiveSummary.errorRate * 100).rounded()))%)"
                        )
                    )
                    if let usage = effectiveSummary.usage, usage.totalTokens > 0 {
                        metaRow(
                            label: L10n.t("Token Usage", "Token 用量"),
                            value: L10n.t(
                                "\(SubagentTimelineParser.formatTokenCompact(usage.totalTokens)) (in \(SubagentTimelineParser.formatTokenCompact(usage.inputTokens ?? 0)) / out \(SubagentTimelineParser.formatTokenCompact(usage.outputTokens ?? 0)))",
                                "\(SubagentTimelineParser.formatTokenCompact(usage.totalTokens)) (入 \(SubagentTimelineParser.formatTokenCompact(usage.inputTokens ?? 0)) / 出 \(SubagentTimelineParser.formatTokenCompact(usage.outputTokens ?? 0)))"
                            )
                        )
                    }
                }
                .padding(11)
                .calmCard(cornerRadius: 11, fill: NousTheme.cardBackground, border: NousTheme.hairline)
            }
        }
    }

    private func metaRow(label: String, value: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(label)
                .font(.caption)
                .foregroundStyle(NousTheme.inkSecondary)
            Spacer()
            Text(value)
                .font(.caption.monospaced())
                .foregroundStyle(NousTheme.inkPrimary)
                .multilineTextAlignment(.trailing)
        }
    }

    // MARK: - Networking & Helpers

    private func loadRemoteTrace(appendOlder: Bool) async {
        if appendOlder {
            guard !isLoadingEarlier, hasMoreRemote, let earliest = remoteEvents.first?.seq else { return }
            isLoadingEarlier = true
            remoteError = nil
            defer { isLoadingEarlier = false }
            do {
                let res = try await store.fetchSubagentEvents(
                    sessionId: sessionId,
                    subagentId: lane.subagentId,
                    onlyErrors: onlyErrors,
                    limit: 120,
                    beforeSeq: earliest
                )
                if let s = res.summary { remoteSummary = s }
                hasMoreRemote = res.hasMore
                var bySeq: [Int: SessionEvent] = [:]
                for e in res.events { bySeq[e.seq] = e }
                for e in remoteEvents { bySeq[e.seq] = e }
                remoteEvents = bySeq.values.sorted { $0.seq < $1.seq }
                remoteLoaded = true
            } catch {
                remoteError = error.localizedDescription
            }
            return
        }

        isLoadingRemote = true
        remoteError = nil
        defer { isLoadingRemote = false }
        do {
            let res = try await store.fetchSubagentEvents(
                sessionId: sessionId,
                subagentId: lane.subagentId,
                onlyErrors: onlyErrors,
                limit: nil,
                tail: 120
            )
            if let s = res.summary { remoteSummary = s }
            remoteEvents = res.events
            hasMoreRemote = res.hasMore
            remoteLoaded = true
        } catch {
            remoteError = error.localizedDescription
        }
    }

    private func copyToPasteboard(_ text: String) {
        Haptics.light()
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #endif
    }
}

private struct SubagentFullIOPreviewItem: Identifiable {
    let id = UUID()
    let title: String
    let text: String
    let isError: Bool
}

private struct SubagentFullTraceIOSheet: View {
    let item: SubagentFullIOPreviewItem
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false

    var body: some View {
        NavigationStack {
            ScrollView {
                Text(item.text)
                    .font(.caption.monospaced())
                    .foregroundStyle(item.isError ? NousTheme.danger : NousTheme.inkPrimary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
            }
            .background(NousTheme.codeBackground.ignoresSafeArea())
            .navigationTitle(item.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Haptics.light()
                        #if canImport(UIKit)
                        UIPasteboard.general.string = item.text
                        #endif
                        copied = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied = false }
                    } label: {
                        Label(
                            copied ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"),
                            systemImage: copied ? "checkmark" : "doc.on.doc"
                        )
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
