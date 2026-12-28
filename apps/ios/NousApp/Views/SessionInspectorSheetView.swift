import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Calm Precision Session Inspector sheet: Context Window & Prompt Cache Meter,
/// Workspace & Provenance details, and 1-tap session actions including native Markdown ShareLink.
struct SessionInspectorSheetView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String
    @Environment(\.dismiss) private var dismiss

    @State private var isEditingTitle = false
    @State private var titleDraft: String = ""
    @State private var isSavingTitle = false

    @State private var copiedField: String? = nil
    @State private var showArchiveConfirm = false
    @State private var archivePreview: ArchiveLeakGuardSummary? = nil
    @State private var pendingSharePayload: LazySharePayload? = nil

    private var session: SessionSummary? {
        store.snapshot.sessions.first(where: { $0.id == sessionId })
    }

    private var bot: BotSummary? {
        guard let botId = session?.botId else { return nil }
        return store.snapshot.bots.first(where: { $0.id == botId })
    }

    private var node: NodeSummary? {
        guard let nodeId = session?.nodeId else { return nil }
        return store.snapshot.nodes.first(where: { $0.id == nodeId })
    }

    private var catalogContextWindow: Int? {
        guard let s = session else { return nil }
        for provider in store.providerCatalog {
            if let found = provider.models.first(where: { $0.id == s.model }),
               let ctx = found.contextWindowTokens {
                return ctx
            }
        }
        return nil
    }

    private var metrics: SessionUsageMetrics? {
        guard let s = session else { return nil }
        return SessionUsageMetrics(session: s, catalogContextWindowTokens: catalogContextWindow)
    }

    private func buildExportedMarkdown() -> String {
        guard let s = session else { return "" }
        return TranscriptExporter.renderMarkdown(
            session: s,
            botName: bot?.name,
            events: store.activeSessionEvents,
            nodeName: node?.name,
            catalogContextWindowTokens: catalogContextWindow
        )
    }

    var body: some View {
        NavigationStack {
            Group {
                if let s = session, let usage = metrics {
                    List {
                        contextMeterSection(session: s, usage: usage)
                        provenanceSection(session: s)
                        quickActionsSection(session: s)
                    }
                    .listStyle(.insetGrouped)
                    .scrollContentBackground(.hidden)
                    .background(NousTheme.surface)
                } else {
                    ContentUnavailableView(
                        L10n.t("Session Unavailable", "会话不可用"),
                        systemImage: "bubble.left.and.exclamationmark.bubble.right"
                    )
                    .background(NousTheme.surface)
                }
            }
            .navigationTitle(L10n.t("Session Inspector", "会话详情"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("inspector-done-button")
                }
            }
            .confirmationDialog(
                L10n.t("Archive Session?", "归档会话？"),
                isPresented: $showArchiveConfirm,
                titleVisibility: .visible
            ) {
                if let s = session {
                    Button(L10n.t("Archive Session", "确认归档"), role: .destructive) {
                        Haptics.warning()
                        Task {
                            await store.updateSession(sessionId: s.id, archived: true)
                            dismiss()
                        }
                    }
                }
                Button(L10n.t("Cancel", "取消"), role: .cancel) {}
            } message: {
                if let preview = archivePreview, preview.hasRisks {
                    Text(L10n.t(
                        "This session still has \(preview.pendingWakeupsCount) wakeup(s), \(preview.activeDelegationsCount) active delegation(s), and \(preview.pendingDecisionsCount) pending decision(s).",
                        "该会话仍有 \(preview.pendingWakeupsCount) 个待唤醒任务、\(preview.activeDelegationsCount) 个活跃委派和 \(preview.pendingDecisionsCount) 个待决策项。"
                    ))
                } else {
                    Text(L10n.t(
                        "Archived sessions move out of your active list and can be restored anytime.",
                        "归档后的会话将移出活跃列表，可随时在“已归档”筛选恢复。"
                    ))
                }
            }
        }
        .presentationDetents([.medium, .large])
        .sheet(item: $pendingSharePayload) { payload in
            ActivityShareSheet(payload: payload)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("session-inspector-sheet")
    }

    // MARK: - 1. Context Window & Prompt Cache Meter

    private func contextMeterSection(session: SessionSummary, usage: SessionUsageMetrics) -> some View {
        let severityColor = colorForSeverity(usage.contextSeverity)
        return Section(L10n.t("Context Window & Tokens", "上下文与 Token 用量")) {
            VStack(alignment: .leading, spacing: 11) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Label(
                        L10n.t("Context Window", "上下文窗口"),
                        systemImage: "gauge.with.dots.needle.33percent"
                    )
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)

                    Spacer(minLength: 4)

                    Text(usage.contextWindowSummary)
                        .font(.caption.monospacedDigit().weight(.bold))
                        .foregroundStyle(severityColor)
                        .accessibilityIdentifier("inspector-context-usage-text")
                }

                // Crisp Calm Precision Progress Bar (Teal <65%, Amber 65-85%, Crimson >85%)
                GeometryReader { geo in
                    let ratio = usage.clampedContextUsageRatio ?? 0
                    let fillWidth = ratio > 0 ? max(8, geo.size.width * ratio) : 0
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(NousTheme.surfaceSubtle)
                            .frame(height: 8)
                        if fillWidth > 0 {
                            Capsule()
                                .fill(severityColor)
                                .frame(width: min(geo.size.width, fillWidth), height: 8)
                        }
                    }
                }
                .frame(height: 8)
                .accessibilityIdentifier("inspector-context-progress-bar")

                // Prompt Cache Hit % & Peak Context Pills
                HStack(spacing: 8) {
                    if let hitPct = usage.cacheHitPercent {
                        HStack(spacing: 4) {
                            Image(systemName: "bolt.fill")
                                .font(.system(size: 10, weight: .semibold))
                            Text(L10n.t("Cache Hit \(hitPct)%", "缓存命中 \(hitPct)%"))
                                .font(.caption2.monospacedDigit().weight(.semibold))
                        }
                        .foregroundStyle(NousTheme.ok)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(NousTheme.ok.opacity(0.13), in: Capsule())
                        .accessibilityIdentifier("inspector-cache-hit-pill")
                    }

                    if usage.peakContextTokens > usage.currentContextTokens {
                        Text(L10n.t(
                            "Peak \(SessionUsageMetrics.formattedTokenCount(usage.peakContextTokens))",
                            "峰值 \(SessionUsageMetrics.formattedTokenCount(usage.peakContextTokens))"
                        ))
                        .font(.caption2.monospacedDigit().weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(NousTheme.surfaceSubtle, in: Capsule())
                    }

                    Spacer()

                    if usage.contextSeverity != .healthy {
                        Text(severityLabel(usage.contextSeverity))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(severityColor)
                    }
                }

                Divider().overlay(NousTheme.hairline)

                if usage.hasTokenData {
                    Text(usage.tokenBreakdownSummary)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(NousTheme.inkSecondary)
                        .accessibilityIdentifier("inspector-token-breakdown")
                } else {
                    Text(L10n.t(
                        "Token usage will populate after the first completed turn.",
                        "首个轮次完成后将显示详细 Token 统计。"
                    ))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkTertiary)
                }
            }
            .padding(.vertical, 4)
            .listRowBackground(NousTheme.cardBackground)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("inspector-context-meter")
        }
    }

    // MARK: - 2. Workspace & Provenance Card

    private func provenanceSection(session: SessionSummary) -> some View {
        Section(L10n.t("Workspace & Provenance", "工作区与来源")) {
            VStack(alignment: .leading, spacing: 10) {
                // Bot Avatar + Name + State
                HStack(spacing: 10) {
                    BotMonogramAvatar(
                        name: bot?.name ?? session.botId,
                        seed: bot?.slug ?? session.botId,
                        size: 36
                    )
                    VStack(alignment: .leading, spacing: 2) {
                        Text(bot?.name ?? session.botId)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                        if let n = node {
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(n.status == "online" ? NousTheme.ok : NousTheme.inkTertiary)
                                    .frame(width: 6, height: 6)
                                Text(n.name)
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                        } else {
                            Text(session.nodeId)
                                .font(.caption.monospaced())
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                    }
                    Spacer()
                    SessionStateBadge(state: session.effectiveDerivedState)
                }

                Divider().overlay(NousTheme.hairline)

                // Model & Effort
                provenanceRow(
                    icon: "cpu",
                    label: L10n.t("Model", "模型"),
                    value: session.effort.flatMap { $0.isEmpty ? nil : "\(session.model) · \($0)" } ?? session.model,
                    monospaced: true
                )

                // Branch Badge
                if let branch = session.branchName, !branch.isEmpty {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkTertiary)
                            .frame(width: 18)
                        Text(L10n.t("Branch", "分支"))
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                        Spacer(minLength: 8)
                        Text(branch)
                            .font(.caption.monospaced().weight(.medium))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(NousTheme.accentSoft, in: Capsule())
                            .lineLimit(1)
                    }
                }

                // Worktree Path (monospaced + Copy button)
                if let wt = session.worktreePath, !wt.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            Image(systemName: "folder")
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkTertiary)
                                .frame(width: 18)
                            Text(L10n.t("Worktree", "工作树"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                            Spacer()
                            Button {
                                copyToClipboard(wt, field: "worktree")
                            } label: {
                                Label(
                                    copiedField == "worktree" ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"),
                                    systemImage: copiedField == "worktree" ? "checkmark" : "doc.on.doc"
                                )
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(copiedField == "worktree" ? NousTheme.ok : NousTheme.accent)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("inspector-copy-worktree-button")
                        }
                        Text(wt)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkPrimary)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .textSelection(.enabled)
                    }
                }

                // Generation / Rollover + Turn & Step counts
                HStack(spacing: 8) {
                    Image(systemName: "arrow.triangle.2.circlepath")
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkTertiary)
                        .frame(width: 18)
                    Text(L10n.t("Generation", "代数 / 轮次"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                    Spacer(minLength: 8)
                    HStack(spacing: 6) {
                        Text("Gen \(session.generation)")
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(NousTheme.surfaceSubtle, in: Capsule())

                        if let rolled = session.rolledOverTo, !rolled.isEmpty {
                            Text(L10n.t("Rolled Over", "已续接"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.delegation)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(NousTheme.delegation.opacity(0.13), in: Capsule())
                        }

                        Text(L10n.t(
                            "\(session.turnCount) turns · \(session.stepCount) steps",
                            "\(session.turnCount) 轮 · \(session.stepCount) 步"
                        ))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
            }
            .padding(.vertical, 4)
            .listRowBackground(NousTheme.cardBackground)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("inspector-provenance-card")
        }
    }

    // MARK: - 3. Quick Session Actions

    private func quickActionsSection(session: SessionSummary) -> some View {
        Section(L10n.t("Session Actions", "会话操作")) {
            // Inline Rename
            if isEditingTitle {
                VStack(alignment: .leading, spacing: 8) {
                    TextField(L10n.t("Session title", "输入会话标题"), text: $titleDraft)
                        .font(.subheadline)
                        .textFieldStyle(.roundedBorder)
                        .accessibilityIdentifier("inspector-rename-field")
                    HStack(spacing: 10) {
                        Button(L10n.t("Cancel", "取消")) {
                            isEditingTitle = false
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .buttonStyle(.plain)

                        Spacer()

                        Button {
                            let clean = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !clean.isEmpty else { return }
                            Haptics.medium()
                            isSavingTitle = true
                            Task {
                                await store.updateSession(sessionId: session.id, title: clean)
                                isSavingTitle = false
                                isEditingTitle = false
                            }
                        } label: {
                            Text(L10n.t("Save Title", "保存标题"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.primaryButtonFg)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(NousTheme.primaryButtonBg, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(isSavingTitle || titleDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("inspector-rename-save-button")
                    }
                }
                .padding(.vertical, 4)
            } else {
                Button {
                    Haptics.light()
                    titleDraft = session.title ?? session.displayTitle
                    isEditingTitle = true
                } label: {
                    Label(L10n.t("Rename Session", "重命名会话"), systemImage: "pencil")
                        .foregroundStyle(NousTheme.inkPrimary)
                }
                .accessibilityIdentifier("inspector-rename-button")
            }

            // Pin / Unpin Toggle
            Button {
                Haptics.selection()
                Task { await store.updateSession(sessionId: session.id, pinned: !session.pinned) }
            } label: {
                Label(
                    session.pinned ? L10n.t("Unpin Session", "取消置顶") : L10n.t("Pin Session", "置顶会话"),
                    systemImage: session.pinned ? "pin.slash" : "pin"
                )
                .foregroundStyle(NousTheme.inkPrimary)
            }
            .accessibilityIdentifier("inspector-pin-button")

            // Native iOS Share Sheet Markdown Export (computed lazily on tap)
            Button {
                Haptics.light()
                let md = buildExportedMarkdown()
                pendingSharePayload = LazySharePayload(
                    subject: session.displayTitle,
                    text: md
                )
            } label: {
                Label(
                    L10n.t("Share Transcript as Markdown", "分享 Markdown 全文"),
                    systemImage: "square.and.arrow.up"
                )
                .foregroundStyle(NousTheme.accent)
            }
            .accessibilityIdentifier("inspector-share-markdown-button")

            // Copy Transcript Markdown
            Button {
                copyToClipboard(buildExportedMarkdown(), field: "markdown")
            } label: {
                Label(
                    copiedField == "markdown"
                        ? L10n.t("Copied Markdown Transcript", "已复制全文 Markdown")
                        : L10n.t("Copy Full Transcript Markdown", "复制全文 Markdown"),
                    systemImage: copiedField == "markdown" ? "checkmark.circle.fill" : "doc.text"
                )
                .foregroundStyle(copiedField == "markdown" ? NousTheme.ok : NousTheme.inkPrimary)
            }
            .accessibilityIdentifier("inspector-copy-markdown-button")

            // Copy Session ID
            Button {
                copyToClipboard(session.id, field: "sessionId")
            } label: {
                HStack {
                    Label(
                        copiedField == "sessionId"
                            ? L10n.t("Copied Session ID", "已复制会话 ID")
                            : L10n.t("Copy Session ID", "复制会话 ID"),
                        systemImage: copiedField == "sessionId" ? "checkmark.circle.fill" : "number"
                    )
                    .foregroundStyle(copiedField == "sessionId" ? NousTheme.ok : NousTheme.inkPrimary)
                    Spacer()
                    Text(String(session.id.prefix(14)))
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkTertiary)
                }
            }
            .accessibilityIdentifier("inspector-copy-id-button")

            // Archive / Unarchive Session
            Button(role: session.archived ? nil : .destructive) {
                Haptics.light()
                if session.archived {
                    Task { await store.updateSession(sessionId: session.id, archived: false) }
                } else {
                    Task {
                        archivePreview = await store.fetchArchivePreview(sessionId: session.id)
                        showArchiveConfirm = true
                    }
                }
            } label: {
                Label(
                    session.archived ? L10n.t("Restore Session", "恢复已归档会话") : L10n.t("Archive Session", "归档会话"),
                    systemImage: session.archived ? "tray.and.arrow.up" : "archivebox"
                )
                .foregroundStyle(session.archived ? NousTheme.accent : NousTheme.danger)
            }
            .accessibilityIdentifier("inspector-archive-button")
        }
        .listRowBackground(NousTheme.cardBackground)
    }

    // MARK: - Helpers

    private func provenanceRow(icon: String, label: String, value: String, monospaced: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.caption)
                .foregroundStyle(NousTheme.inkTertiary)
                .frame(width: 18)
            Text(label)
                .font(.caption)
                .foregroundStyle(NousTheme.inkSecondary)
            Spacer(minLength: 8)
            Text(value)
                .font(monospaced ? .caption.monospaced().weight(.medium) : .caption.weight(.medium))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)
        }
    }

    private func colorForSeverity(_ severity: ContextUsageSeverity) -> Color {
        switch severity {
        case .healthy: return NousTheme.ok
        case .warning: return NousTheme.warn
        case .critical: return NousTheme.danger
        }
    }

    private func severityLabel(_ severity: ContextUsageSeverity) -> String {
        switch severity {
        case .healthy: return L10n.t("Healthy", "充裕")
        case .warning: return L10n.t("High Context", "偏高")
        case .critical: return L10n.t("Near Limit", "接近上限")
        }
    }

    private func copyToClipboard(_ value: String, field: String) {
        Haptics.light()
        #if canImport(UIKit)
        UIPasteboard.general.string = value
        #endif
        copiedField = field
        Task {
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            if copiedField == field {
                copiedField = nil
            }
        }
    }
}
