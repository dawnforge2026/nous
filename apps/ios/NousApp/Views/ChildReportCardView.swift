import NousCore
import SwiftUI

// MARK: - Shared Status Display Helper

struct ChildReportStatusBadgeMeta {
    let label: String
    let color: Color

    @MainActor
    static func resolve(_ status: String?) -> ChildReportStatusBadgeMeta {
        let raw = (status ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else {
            return ChildReportStatusBadgeMeta(label: L10n.t("Completed", "已完成"), color: NousTheme.ok)
        }
        let lower = raw.lowercased()
        if lower == "succeeded" || lower == "completed" || lower == "ok" || lower == "success" || lower == "done" {
            return ChildReportStatusBadgeMeta(label: L10n.t("Completed", "已完成"), color: NousTheme.ok)
        }
        if lower == "failed" || lower == "error" || lower == "timeout" {
            return ChildReportStatusBadgeMeta(label: L10n.t("Failed", "执行失败"), color: NousTheme.danger)
        }
        if lower == "cancelled" || lower == "canceled" {
            return ChildReportStatusBadgeMeta(label: L10n.t("Cancelled", "已中止"), color: NousTheme.inkTertiary)
        }
        if ChildReportParser.isHeartbeatStatus(lower) {
            return ChildReportStatusBadgeMeta(label: L10n.t("Running", "执行中"), color: NousTheme.accent)
        }
        return ChildReportStatusBadgeMeta(label: raw, color: NousTheme.inkSecondary)
    }
}

// MARK: - Child Report Card View

/// Calm Precision collaboration report card for `ChildReportItem` and `[EXTERNAL_DELEGATION_UPDATE]`
/// batches, featuring bot monogram/globe avatar, status badge, branch/PR/duration metadata pills,
/// collapsed heartbeat progress summary, and safely truncated expandable Markdown body.
struct ChildReportCardView: View {
    let report: ChildReportItem
    var store: MultiHubStore? = nil
    var onOpenChildSession: ((String) -> Void)? = nil

    @State private var heartbeatsOpen = false
    @State private var expandedInline = false

    private var isExternal: Bool {
        report.externalDelegation != nil
    }

    private var railColor: Color {
        if isExternal { return NousTheme.accent }
        let lower = (report.status ?? "").lowercased()
        if lower == "failed" || lower == "error" || lower == "timeout" {
            return NousTheme.danger
        }
        return NousTheme.ok
    }

    private var botInitials: String {
        let trimmed = report.botName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "B" }
        return String(trimmed.prefix(1)).uppercased()
    }

    var body: some View {
        HStack(spacing: 0) {
            Rectangle()
                .fill(railColor)
                .frame(width: 3)

            VStack(alignment: .leading, spacing: 9) {
                if let ext = report.externalDelegation {
                    ExternalDelegationCardBody(env: ext, store: store)
                } else {
                    standardChildReportBody
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(NousTheme.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(isExternal ? "external-delegation-report-card" : "child-report-card")
    }

    @ViewBuilder
    private var standardChildReportBody: some View {
        let statusMeta = ChildReportStatusBadgeMeta.resolve(report.status)

        // Header: Bot Monogram + Name + Status Badge + Open Child Session button
        HStack(spacing: 8) {
            ZStack {
                Circle()
                    .fill(NousTheme.avatarTint(for: report.botName).opacity(0.18))
                    .frame(width: 24, height: 24)
                Text(botInitials)
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NousTheme.avatarTint(for: report.botName))
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(report.botName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(1)
                    if report.status != nil {
                        SystemCardMetaPill(
                            text: statusMeta.label,
                            tint: statusMeta.color,
                            background: statusMeta.color.opacity(0.14)
                        )
                    }
                }
            }

            Spacer(minLength: 4)

            if let childId = report.childSessionId, let onOpenChildSession {
                Button {
                    Haptics.light()
                    onOpenChildSession(childId)
                } label: {
                    Label(L10n.t("Open", "查看"), systemImage: "arrow.up.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(NousTheme.accentSoft, in: Capsule())
                }
                .buttonStyle(.plain)
            }
        }

        // Metadata pills (branch, files changed, checkpoint, duration, tokens)
        if let meta = report.meta {
            FlowPillLayout(spacing: 6) {
                if let branch = meta.branchName, !branch.isEmpty {
                    SystemCardMetaPill(text: branch, icon: "arrow.triangle.branch", isMonospaced: true)
                }
                if let files = meta.filesChangedCount {
                    SystemCardMetaPill(
                        text: L10n.t("\(files) files", "\(files) 文件"),
                        icon: "doc.on.doc",
                        isMonospaced: true
                    )
                }
                if let duration = meta.durationSeconds {
                    SystemCardMetaPill(
                        text: String(format: "%.1fs", duration),
                        icon: "clock",
                        isMonospaced: true
                    )
                }
                if let tokens = meta.tokensUsed, tokens > 0 {
                    SystemCardMetaPill(
                        text: formatCompactTokens(tokens),
                        icon: "gauge.medium",
                        isMonospaced: true
                    )
                }
                if let oid = meta.checkpointOid, !oid.isEmpty {
                    SystemCardMetaPill(
                        text: String(oid.prefix(8)),
                        icon: "point.topleft.down.curvedto.point.bottomright.up",
                        isMonospaced: true
                    )
                }
            }
        }

        // Collapsed Heartbeat Progress Summary
        if !report.heartbeats.isEmpty {
            DisclosureGroup(isExpanded: $heartbeatsOpen) {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(report.heartbeats.enumerated()), id: \.offset) { _, hb in
                        Text(hb)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(NousTheme.cardBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .padding(.top, 4)
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "waveform.path.ecg")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(
                        L10n.t(
                            "\(report.heartbeats.count) heartbeat updates",
                            "过程心跳日志 (\(report.heartbeats.count) 条)"
                        )
                    )
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(NousTheme.inkSecondary)
                }
            }
            .tint(NousTheme.inkTertiary)
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }

        // Safely Truncated Expandable Markdown Body
        let bodyText = report.finalBody.isEmpty ? L10n.t("_(No body content)_", "_（无正文内容）_") : report.finalBody
        let truncated = ChildReportParser.truncateMarkdownSafely(bodyText)
        let displayed = expandedInline ? bodyText : truncated.preview

        ZStack(alignment: .bottom) {
            MarkdownContentView(text: displayed, store: store, density: .compact)
                .equatable()

            if truncated.truncated && !expandedInline {
                LinearGradient(
                    colors: [NousTheme.surface.opacity(0), NousTheme.surface.opacity(0.95)],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 28)
                .allowsHitTesting(false)
            }
        }

        if truncated.truncated {
            HStack(spacing: 10) {
                Button {
                    Haptics.selection()
                    withAnimation(.easeInOut(duration: 0.18)) {
                        expandedInline.toggle()
                    }
                } label: {
                    Label(
                        expandedInline
                            ? L10n.t("Collapse", "收起摘要")
                            : L10n.t("Expand full report", "在此展开完整回报"),
                        systemImage: expandedInline ? "chevron.up" : "chevron.down"
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
                }
                .buttonStyle(.plain)

                if let childId = report.childSessionId, let onOpenChildSession {
                    Button {
                        Haptics.light()
                        onOpenChildSession(childId)
                    } label: {
                        Text(L10n.t("Open Child Session", "查看子会话全文"))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func formatCompactTokens(_ count: Int) -> String {
        if count >= 1_000_000 {
            return String(format: "%.1fM tok", Double(count) / 1_000_000.0)
        }
        if count >= 1_000 {
            return String(format: "%.1fK tok", Double(count) / 1_000.0)
        }
        return "\(count) tok"
    }
}

/// Convenience stack rendering a complete `ParsedChildReportBatch` (optional `[BATCH_OVERRIDE]` card
/// followed by all grouped `ChildReportCardView` items).
struct ChildReportBatchView: View {
    let batch: ParsedChildReportBatch
    var store: MultiHubStore? = nil
    var onOpenChildSession: ((String) -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let overrideEnv = batch.batchOverride {
                SystemEventCardView(envelope: .batchOverride(overrideEnv), store: store)
            }
            ForEach(batch.reports) { report in
                ChildReportCardView(
                    report: report,
                    store: store,
                    onOpenChildSession: onOpenChildSession
                )
            }
        }
    }
}
