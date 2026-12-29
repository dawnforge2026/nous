import NousCore
import SwiftUI

/// Turn-scoped compact overview strip + parallel subagent cards matching Web `SubagentSwimlanes`.
struct SubagentOverviewCardView: View {
    let lanes: [SubagentLaneViewModel]
    let onSelectLane: (SubagentLaneViewModel) -> Void

    private var runningCount: Int {
        lanes.filter { $0.status == .running }.count
    }

    private var completedCount: Int {
        lanes.filter { $0.status == .completed && !$0.highErrorRate }.count
    }

    private var warningOrFailedCount: Int {
        lanes.filter { $0.status == .error || $0.highErrorRate }.count
    }

    private var totalTokens: Int {
        lanes.reduce(0) { $0 + ($1.usage?.totalTokens ?? 0) }
    }

    private var timingSummaryText: String? {
        let timed = lanes.filter { $0.effectiveDurationMs > 0 }
        guard !timed.isEmpty else { return nil }
        let sumMs = timed.reduce(Int64(0)) { $0 + $1.effectiveDurationMs }
        let starts = lanes.map(\.startedAt).filter { $0 > 0 }
        let ends = lanes.compactMap { lane -> Int64? in
            if let c = lane.completedAt, c > 0 { return c }
            if lane.startedAt > 0, let d = lane.durationMs, d > 0 { return lane.startedAt + d }
            return nil
        }
        let wallMs: Int64
        if let minS = starts.min(), let maxE = ends.max(), maxE >= minS {
            wallMs = maxE - minS
        } else {
            wallMs = timed.map(\.effectiveDurationMs).max() ?? 0
        }
        guard wallMs > 0 else { return nil }
        let savedMs = (timed.count >= 2 && sumMs > wallMs) ? (sumMs - wallMs) : 0
        if savedMs >= 1_000 {
            return L10n.t(
                "Wall \(SubagentTimelineParser.formatDurationHuman(wallMs)) · Saved \(SubagentTimelineParser.formatDurationHuman(savedMs))",
                "墙钟 \(SubagentTimelineParser.formatDurationHuman(wallMs)) · 并行节省 \(SubagentTimelineParser.formatDurationHuman(savedMs))"
            )
        }
        return L10n.t(
            "Wall \(SubagentTimelineParser.formatDurationHuman(wallMs))",
            "墙钟 \(SubagentTimelineParser.formatDurationHuman(wallMs))"
        )
    }

    var body: some View {
        if lanes.isEmpty {
            EmptyView()
        } else {
            VStack(alignment: .leading, spacing: 10) {
                headerStrip

                VStack(spacing: 8) {
                    ForEach(lanes) { lane in
                        laneCard(lane)
                    }
                }
            }
            .padding(11)
            .calmCard(
                cornerRadius: 14,
                fill: NousTheme.surfaceSubtle,
                border: NousTheme.hairline
            )
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("conversation-subagent-card")
        }
    }

    private var headerStrip: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Image(systemName: "square.stack.3d.up.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
                Text(L10n.t("Parallel Subagents · \(lanes.count)", "并发子代理 · \(lanes.count) 路"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)

                if runningCount > 0 {
                    statusPill(
                        text: L10n.t("\(runningCount) running", "\(runningCount) 运行中"),
                        color: NousTheme.accent
                    )
                }
                if completedCount > 0 {
                    statusPill(
                        text: L10n.t("\(completedCount) done", "\(completedCount) 完成"),
                        color: NousTheme.ok
                    )
                }
                if warningOrFailedCount > 0 {
                    statusPill(
                        text: L10n.t("\(warningOrFailedCount) alert", "\(warningOrFailedCount) 告警"),
                        color: NousTheme.warn
                    )
                }
                Spacer(minLength: 0)
            }

            if timingSummaryText != nil || totalTokens > 0 {
                HStack(spacing: 8) {
                    if let timing = timingSummaryText {
                        Label(timing, systemImage: "clock")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    if totalTokens > 0 {
                        Text("\(SubagentTimelineParser.formatTokenCompact(totalTokens)) tokens")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    Spacer(minLength: 0)
                }
            }
        }
    }

    private func laneCard(_ lane: SubagentLaneViewModel) -> some View {
        let isAlert = lane.status == .error || lane.highErrorRate
        let borderColor: Color = isAlert
            ? NousTheme.danger.opacity(0.38)
            : (lane.status == .running ? NousTheme.accent.opacity(0.40) : NousTheme.hairline)

        return Button {
            Haptics.light()
            onSelectLane(lane)
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                // 1. Identity & Status Row
                HStack(spacing: 6) {
                    statusIcon(for: lane)
                    Text(lane.displayRole)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(1)

                    if let agentType = lane.agentType, !agentType.isEmpty {
                        Text(agentType)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(NousTheme.surfaceElevated, in: Capsule())
                    }

                    Spacer(minLength: 4)

                    if lane.effectiveDurationMs > 0 {
                        Text(SubagentTimelineParser.formatDurationHuman(lane.effectiveDurationMs))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkTertiary)
                    }

                    statusPill(
                        text: statusLabel(for: lane),
                        color: statusColor(for: lane)
                    )
                }

                // 2. Goal / Live Activity Line
                if lane.status == .running {
                    if let action = lane.currentAction ?? lane.promptPreview, !action.isEmpty {
                        Text(action)
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }
                    if let thinking = lane.thinkingPreview, !thinking.isEmpty {
                        Text(thinking)
                            .font(.caption2)
                            .italic()
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }
                } else if let prompt = lane.promptPreview, !prompt.isEmpty {
                    Text(prompt)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                }

                // 3. Health & Progress Strip
                HStack(spacing: 6) {
                    Text(stepBreakdownText(for: lane))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if isAlert && lane.errorCount > 0 {
                        let sample = lane.errorGroups.first?.sampleMessage
                        let badgeText = sample.map {
                            L10n.t("⚠ \(lane.errorCount) failed · \($0)", "⚠ \(lane.errorCount) 失败 · \($0)")
                        } ?? L10n.t("⚠ \(lane.errorCount) failed", "⚠ \(lane.errorCount) 次失败")
                        Text(badgeText)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.danger)
                            .lineLimit(1)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(NousTheme.danger.opacity(0.12), in: Capsule())
                    }
                }

                // 4. Conclusion Preview (2-line clamp)
                if lane.status != .running,
                   let summary = (lane.summaryPreview ?? lane.finalReport)?
                    .trimmingCharacters(in: .whitespacesAndNewlines),
                   !summary.isEmpty {
                    Text(summary)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                }

                // 5. Drill-down cue
                HStack {
                    Text(L10n.t("Inspect trace & report", "查看轨迹与汇报"))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.accent)
                    Spacer()
                    Image(systemName: "arrow.up.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                }
                .padding(.top, 2)
            }
            .padding(10)
            .calmCard(cornerRadius: 11, fill: NousTheme.cardBackground, border: borderColor)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("subagent-lane-card-\(lane.subagentId)")
    }

    private func statusIcon(for lane: SubagentLaneViewModel) -> some View {
        let iconName: String
        let color: Color
        switch lane.status {
        case .running:
            iconName = "circle.dotted"
            color = NousTheme.accent
        case .error:
            iconName = "exclamationmark.triangle.fill"
            color = NousTheme.danger
        case .cancelled:
            iconName = "xmark.octagon.fill"
            color = NousTheme.inkTertiary
        case .completed:
            if lane.highErrorRate {
                iconName = "exclamationmark.triangle.fill"
                color = NousTheme.warn
            } else {
                iconName = "checkmark.circle.fill"
                color = NousTheme.ok
            }
        }
        return Image(systemName: iconName)
            .font(.caption)
            .foregroundStyle(color)
    }

    private func statusLabel(for lane: SubagentLaneViewModel) -> String {
        switch lane.status {
        case .running: return L10n.t("Running", "运行中")
        case .error: return L10n.t("Error", "报错")
        case .cancelled: return L10n.t("Cancelled", "已中止")
        case .completed:
            return lane.highErrorRate
                ? L10n.t("High Error", "高错完成")
                : L10n.t("Done", "已完成")
        }
    }

    private func statusColor(for lane: SubagentLaneViewModel) -> Color {
        switch lane.status {
        case .running: return NousTheme.accent
        case .error: return NousTheme.danger
        case .cancelled: return NousTheme.inkTertiary
        case .completed: return lane.highErrorRate ? NousTheme.warn : NousTheme.ok
        }
    }

    private func stepBreakdownText(for lane: SubagentLaneViewModel) -> String {
        var parts = [L10n.t("\(lane.stepCount) steps", "\(lane.stepCount) 步")]
        if lane.successCount > 0 {
            parts.append(L10n.t("\(lane.successCount) ok", "成功 \(lane.successCount)"))
        }
        if lane.errorCount > 0 {
            parts.append(L10n.t("\(lane.errorCount) failed", "\(lane.errorCount) 失败"))
        }
        return parts.joined(separator: " · ")
    }

    private func statusPill(text: String, color: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.12), in: Capsule())
    }
}
