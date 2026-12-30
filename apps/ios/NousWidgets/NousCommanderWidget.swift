import NousCore
import SwiftUI
import WidgetKit

struct NousCommanderWidgetEntry: TimelineEntry {
    let date: Date
    let snapshot: NousWidgetFleetSnapshot
    let isCached: Bool
}

struct NousCommanderTimelineProvider: TimelineProvider {
    func placeholder(in context: Context) -> NousCommanderWidgetEntry {
        NousCommanderWidgetEntry(
            date: Date(),
            snapshot: NousWidgetFleetSnapshot(
                hubName: "Studio Hub",
                connectionLabel: "LAN",
                isConnected: true,
                runningSessionsCount: 2,
                pendingApprovalsCount: 1,
                hardL2Count: 0,
                pendingDecisionsCount: 1,
                failedJobsCount: 0,
                activeBotSummary: "Architect · Reviewing PR",
                updatedAt: Date()
            ),
            isCached: false
        )
    }

    func getSnapshot(in context: Context, completion: @escaping (NousCommanderWidgetEntry) -> Void) {
        if let stored = NousSharedContainerStore.loadWidgetSnapshot() {
            completion(NousCommanderWidgetEntry(date: Date(), snapshot: stored, isCached: true))
        } else {
            completion(placeholder(in: context))
        }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<NousCommanderWidgetEntry>) -> Void) {
        let now = Date()
        let entry: NousCommanderWidgetEntry
        if let stored = NousSharedContainerStore.loadWidgetSnapshot() {
            entry = NousCommanderWidgetEntry(date: now, snapshot: stored, isCached: true)
        } else {
            entry = NousCommanderWidgetEntry(date: now, snapshot: .placeholder, isCached: false)
        }
        let nextRefresh = Calendar.current.date(byAdding: .minute, value: 15, to: now) ?? now.addingTimeInterval(900)
        completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
    }
}

struct NousCommanderWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: NousCommanderWidgetEntry

    private var snap: NousWidgetFleetSnapshot { entry.snapshot }

    var body: some View {
        switch family {
        case .systemSmall:
            smallHomeView
        case .systemMedium:
            mediumHomeView
        case .accessoryCircular:
            accessoryCircularView
        case .accessoryRectangular:
            accessoryRectangularView
        case .accessoryInline:
            accessoryInlineView
        default:
            smallHomeView
        }
    }

    // MARK: - Home Screen Small

    private var smallHomeView: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 5) {
                Image(systemName: "diamond.fill")
                    .font(.caption2)
                    .foregroundStyle(.blue)
                Text(snap.hubName)
                    .font(.caption.weight(.bold))
                    .lineLimit(1)
                Spacer(minLength: 2)
                Circle()
                    .fill(snap.isConnected ? Color.green : Color.secondary.opacity(0.45))
                    .frame(width: 7, height: 7)
            }

            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 1) {
                    Text("\(snap.actionableCount)")
                        .font(.title2.monospacedDigit().weight(.bold))
                        .foregroundStyle(snap.actionableCount > 0 ? .red : .primary)
                    Text("Needs You")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                VStack(alignment: .trailing, spacing: 1) {
                    Text("\(snap.runningSessionsCount)")
                        .font(.title2.monospacedDigit().weight(.bold))
                        .foregroundStyle(snap.runningSessionsCount > 0 ? .blue : .secondary)
                    Text("Running")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }

            Spacer(minLength: 0)

            HStack(spacing: 6) {
                Link(destination: NousDeepLink.voiceURL(hubId: snap.hubId)) {
                    Label("Voice", systemImage: "mic.fill")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 5)
                        .background(Color.blue, in: Capsule())
                }
            }
        }
        .padding(2)
        .widgetURL(NousDeepLink.needsYouURL(hubId: snap.hubId))
    }

    // MARK: - Home Screen Medium

    private var mediumHomeView: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "diamond.fill")
                    .font(.caption)
                    .foregroundStyle(.blue)
                Text(snap.hubName)
                    .font(.subheadline.weight(.bold))
                    .lineLimit(1)
                Text(snap.connectionLabel)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(snap.isConnected ? .green : .secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background((snap.isConnected ? Color.green : Color.secondary).opacity(0.14), in: Capsule())
                Spacer()
                Text(snap.updatedAt, style: .time)
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 10) {
                metricBox(
                    value: snap.actionableCount,
                    label: "Needs You",
                    tint: snap.actionableCount > 0 ? .red : .secondary
                )
                metricBox(
                    value: snap.runningSessionsCount,
                    label: "Running",
                    tint: snap.runningSessionsCount > 0 ? .blue : .secondary
                )
                metricBox(
                    value: snap.pendingApprovalsCount,
                    label: "L2 Approvals",
                    tint: snap.hardL2Count > 0 ? .red : (snap.pendingApprovalsCount > 0 ? .orange : .secondary)
                )
            }

            if let summary = snap.activeBotSummary, !summary.isEmpty {
                Text(summary)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            HStack(spacing: 8) {
                Link(destination: NousDeepLink.needsYouURL(hubId: snap.hubId)) {
                    Label("Needs You", systemImage: "exclamationmark.bubble.fill")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(snap.actionableCount > 0 ? .white : .primary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(
                            snap.actionableCount > 0 ? Color.red : Color.secondary.opacity(0.16),
                            in: Capsule()
                        )
                }

                Link(destination: NousDeepLink.voiceURL(hubId: snap.hubId)) {
                    Label("Voice Dispatch", systemImage: "mic.fill")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(Color.blue, in: Capsule())
                }
            }
        }
        .padding(2)
        .widgetURL(NousDeepLink.needsYouURL(hubId: snap.hubId))
    }

    private func metricBox(value: Int, label: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text("\(value)")
                .font(.headline.monospacedDigit().weight(.bold))
                .foregroundStyle(tint)
            Text(label)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(Color.secondary.opacity(0.09), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    // MARK: - Lock Screen Accessories

    private var accessoryCircularView: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 1) {
                Image(systemName: snap.actionableCount > 0 ? "exclamationmark.shield.fill" : "sparkles")
                    .font(.caption2)
                Text("\(snap.actionableCount > 0 ? snap.actionableCount : snap.runningSessionsCount)")
                    .font(.headline.monospacedDigit().weight(.bold))
            }
        }
        .widgetURL(NousDeepLink.needsYouURL(hubId: snap.hubId))
    }

    private var accessoryRectangularView: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Image(systemName: "diamond.fill")
                    .font(.caption2)
                Text("Nous · \(snap.hubName)")
                    .font(.caption.weight(.bold))
                    .lineLimit(1)
            }
            Text("Needs You: \(snap.actionableCount) · Running: \(snap.runningSessionsCount)")
                .font(.caption2.monospacedDigit())
                .lineLimit(1)
            if let summary = snap.activeBotSummary, !summary.isEmpty {
                Text(summary)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .widgetURL(NousDeepLink.needsYouURL(hubId: snap.hubId))
    }

    private var accessoryInlineView: some View {
        Group {
            if snap.actionableCount > 0 {
                Label("Nous: \(snap.actionableCount) need you", systemImage: "exclamationmark.shield.fill")
            } else {
                Label("Nous: \(snap.runningSessionsCount) running", systemImage: "sparkles")
            }
        }
        .widgetURL(NousDeepLink.needsYouURL(hubId: snap.hubId))
    }
}

struct NousCommanderWidget: Widget {
    let kind: String = "NousCommanderWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: NousCommanderTimelineProvider()) { entry in
            NousCommanderWidgetView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("Nous Commander")
        .description("Live Fleet & Needs You summary with 1-tap Voice Dispatch and approval shortcuts.")
        .supportedFamilies([
            .systemSmall,
            .systemMedium,
            .accessoryCircular,
            .accessoryRectangular,
            .accessoryInline,
        ])
    }
}
