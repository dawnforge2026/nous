import NousCore
import SwiftUI
import WidgetKit
#if canImport(ActivityKit) && os(iOS)
import ActivityKit

struct NousTurnLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: NousTurnActivityAttributes.self) { context in
            lockScreenBanner(context: context)
                .activityBackgroundTint(Color(.secondarySystemBackground).opacity(0.95))
                .activitySystemActionForegroundColor(.primary)
                .widgetURL(resolveDeepLink(context: context))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Image(systemName: statusIcon(context.state.status))
                            .font(.caption.weight(.bold))
                            .foregroundStyle(statusColor(context.state.status))
                        Text(context.attributes.botName)
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if context.state.pendingApprovalsCount > 0 {
                        Label("L2 · \(context.state.pendingApprovalsCount)", systemImage: "exclamationmark.shield.fill")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Color.red, in: Capsule())
                    } else if context.state.status == .running {
                        Text(context.attributes.startedAt, style: .timer)
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(.secondary)
                    } else {
                        Text(context.state.status.displayLabelEn)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(statusColor(context.state.status))
                    }
                }
                DynamicIslandExpandedRegion(.center) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(context.attributes.sessionTitle)
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                        if let tool = context.state.activeToolSummary, !tool.isEmpty {
                            Text(tool)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack(spacing: 8) {
                        Link(destination: NousDeepLink.sessionURL(
                            sessionId: context.attributes.sessionId,
                            hubId: context.attributes.hubId
                        )) {
                            Label("Open Session", systemImage: "bubble.left.and.bubble.right.fill")
                                .font(.caption2.weight(.semibold))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 6)
                                .background(Color.blue.opacity(0.18), in: Capsule())
                        }
                        if context.state.pendingApprovalsCount > 0 || context.state.status == .awaitingApproval {
                            Link(destination: NousDeepLink.needsYouURL(hubId: context.attributes.hubId)) {
                                Label("Needs You", systemImage: "exclamationmark.shield.fill")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 6)
                                    .background(Color.red, in: Capsule())
                            }
                        }
                    }
                }
            } compactLeading: {
                Image(systemName: statusIcon(context.state.status))
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(statusColor(context.state.status))
            } compactTrailing: {
                if context.state.pendingApprovalsCount > 0 {
                    Text("L2 \(context.state.pendingApprovalsCount)")
                        .font(.caption2.monospacedDigit().weight(.bold))
                        .foregroundStyle(.red)
                } else if context.state.status == .running {
                    Text(context.attributes.startedAt, style: .timer)
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .frame(maxWidth: 44)
                } else {
                    Text(context.state.status == .completed ? "Done" : "Err")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(statusColor(context.state.status))
                }
            } minimal: {
                Image(systemName: context.state.pendingApprovalsCount > 0 ? "exclamationmark.shield.fill" : statusIcon(context.state.status))
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(context.state.pendingApprovalsCount > 0 ? .red : statusColor(context.state.status))
            }
            .widgetURL(resolveDeepLink(context: context))
        }
    }

    @ViewBuilder
    private func lockScreenBanner(context: ActivityViewContext<NousTurnActivityAttributes>) -> some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(statusColor(context.state.status).opacity(0.16))
                    .frame(width: 38, height: 38)
                Image(systemName: statusIcon(context.state.status))
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(statusColor(context.state.status))
            }

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(context.attributes.botName)
                        .font(.caption.weight(.bold))
                        .lineLimit(1)
                    Text("·")
                        .foregroundStyle(.secondary)
                    Text(context.state.status.displayLabelEn)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(statusColor(context.state.status))
                }
                Text(context.attributes.sessionTitle)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                if let tool = context.state.activeToolSummary, !tool.isEmpty {
                    Text(tool)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 6)

            VStack(alignment: .trailing, spacing: 4) {
                if context.state.pendingApprovalsCount > 0 {
                    Text("L2: \(context.state.pendingApprovalsCount)")
                        .font(.caption2.monospacedDigit().weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Color.red, in: Capsule())
                }
                if context.state.status == .running {
                    Text(context.attributes.startedAt, style: .timer)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func resolveDeepLink(context: ActivityViewContext<NousTurnActivityAttributes>) -> URL {
        if context.state.status == .awaitingApproval || context.state.pendingApprovalsCount > 0 {
            return NousDeepLink.needsYouURL(hubId: context.attributes.hubId)
        }
        if let explicit = URL(string: context.attributes.deepLinkUrl) {
            return explicit
        }
        return NousDeepLink.sessionURL(
            sessionId: context.attributes.sessionId,
            hubId: context.attributes.hubId
        )
    }

    private func statusIcon(_ status: NousTurnActivityStatus) -> String {
        switch status {
        case .running: return "sparkles"
        case .awaitingApproval: return "exclamationmark.shield.fill"
        case .completed: return "checkmark.circle.fill"
        case .failed: return "exclamationmark.triangle.fill"
        }
    }

    private func statusColor(_ status: NousTurnActivityStatus) -> Color {
        switch status {
        case .running: return .blue
        case .awaitingApproval: return .red
        case .completed: return .green
        case .failed: return .orange
        }
    }
}
#endif
