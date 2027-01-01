import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Calm Precision Session Inspector sheet: Context Window & Prompt Cache Meter,
/// Workspace & Provenance details, and 1-tap session actions including Push Mute,
/// Fork, Delete, Archive leak-guard, and Markdown Export.
struct SessionInspectorSheetView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String
    var onQuoteToComposer: ((String) -> Void)? = nil
    @Environment(\.dismiss) private var dismiss

    @State private var isEditingTitle = false
    @State private var titleDraft: String = ""
    @State private var isSavingTitle = false
    @FocusState private var isRenameFieldFocused: Bool

    @State private var isPushMuted = false
    @State private var isUpdatingPushMute = false
    @State private var pushMuteError: String? = nil

    @State private var isForkingSession = false
    @State private var isExportingShare = false
    @State private var copiedField: String? = nil

    @State private var showArchiveConfirm = false
    @State private var archivePreview: ArchiveLeakGuardSummary? = nil
    @State private var showDeleteConfirm = false
    @State private var isDeletingSession = false
    @State private var pendingSharePayload: LazySharePayload? = nil
    @State private var isSwitchingMode = false
    @State private var switchingConfigId: String? = nil
    @State private var showDiffDestination = false
    @State private var showFilesDestination = false

    private var session: SessionSummary? {
        store.snapshot.sessions.first(where: { $0.id == sessionId })
    }

    private var nativeCapabilities: ProviderNativeCapabilitiesSnapshot? {
        guard let s = session else { return nil }
        return store.nativeCapabilities(for: s)
    }

    private var effectivePermissionMode: SessionPermissionMode {
        session?.effectivePermissionMode(bot: bot) ?? bot?.effectivePermissionMode ?? .fullAccess
    }

    private var isReadOnlyMode: Bool {
        effectivePermissionMode == .readOnly
    }

    private var isCompacting: Bool {
        store.compactingSessionIds.contains(sessionId)
    }

    private var bot: BotSummary? {
        guard let botId = session?.botId else { return nil }
        return store.snapshot.bots.first(where: { $0.id == botId })
    }

    private var node: NodeSummary? {
        guard let nodeId = session?.nodeId else { return nil }
        return store.snapshot.nodes.first(where: { $0.id == nodeId })
    }

    private var workspaceRootCwd: String? {
        if let wt = session?.worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines), !wt.isEmpty {
            return wt
        }
        if let pid = session?.projectId,
           let repo = store.snapshot.projects.first(where: { $0.id == pid })?.repoPath.trimmingCharacters(in: .whitespacesAndNewlines),
           !repo.isEmpty {
            return repo
        }
        return nil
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
        return store.effectiveSessionMetrics(for: s, catalogContextWindowTokens: catalogContextWindow)
    }

    private func buildLocalExportedMarkdown() -> String {
        guard let s = session else { return "" }
        return TranscriptExporter.renderMarkdown(
            session: s,
            botName: bot?.name,
            events: store.activeSessionEvents,
            nodeName: node?.name,
            catalogContextWindowTokens: catalogContextWindow
        )
    }

    private func archiveWarningMessage(for preview: ArchiveLeakGuardSummary?) -> String {
        guard let preview else {
            return L10n.t(
                "Archived sessions move out of your active list and can be restored anytime.",
                "归档后的会话将移出活跃列表，可随时在“已归档”筛选恢复。"
            )
        }
        let hasAnyRisk = preview.hasRisks
            || preview.pendingApprovalsCount > 0
            || preview.pendingWakeupsCount > 0
            || preview.activeDelegationsCount > 0
            || preview.pendingDecisionsCount > 0
        guard hasAnyRisk else {
            return L10n.t(
                "Archived sessions move out of your active list and can be restored anytime.",
                "归档后的会话将移出活跃列表，可随时在“已归档”筛选恢复。"
            )
        }
        var parts: [String] = []
        if preview.pendingApprovalsCount > 0 {
            parts.append(L10n.t(
                "\(preview.pendingApprovalsCount) pending approval(s)",
                "\(preview.pendingApprovalsCount) 个待审批项"
            ))
        }
        if preview.pendingWakeupsCount > 0 {
            parts.append(L10n.t(
                "\(preview.pendingWakeupsCount) wakeup(s)",
                "\(preview.pendingWakeupsCount) 个待唤醒任务"
            ))
        }
        if preview.activeDelegationsCount > 0 {
            parts.append(L10n.t(
                "\(preview.activeDelegationsCount) active delegation(s)",
                "\(preview.activeDelegationsCount) 个活跃委派"
            ))
        }
        if preview.pendingDecisionsCount > 0 {
            parts.append(L10n.t(
                "\(preview.pendingDecisionsCount) pending decision(s)",
                "\(preview.pendingDecisionsCount) 个待决策项"
            ))
        }
        let joined = parts.joined(separator: L10n.t(", ", "、"))
        return L10n.t(
            "This session still has \(joined). Archiving will cancel pending wakeups.",
            "该会话仍有 \(joined)。归档将同时取消待唤醒任务。"
        )
    }

    var body: some View {
        NavigationStack {
            Group {
                if let s = session, let usage = metrics {
                    List {
                        heroActionBarSection(session: s)
                        contextMeterSection(session: s, usage: usage)
                        if let caps = nativeCapabilities,
                           (caps.hasPlanMode || !caps.customWorkflowModes.isEmpty || !caps.extraConfigOptions.isEmpty) {
                            nativeControlsSection(session: s, caps: caps)
                        }
                        provenanceSection(session: s)
                        quickActionsSection(session: s)
                    }
                    .listStyle(.insetGrouped)
                    .nousGroupedFormStyle()
                } else {
                    ContentUnavailableView(
                        L10n.t("Session Unavailable", "会话不可用"),
                        systemImage: "bubble.left.and.exclamationmark.bubble.right"
                    )
                    .background(NousTheme.surface)
                }
            }
            .navigationDestination(isPresented: $showDiffDestination) {
                if let s = session, let cwd = workspaceRootCwd, !s.nodeId.isEmpty {
                    SessionDiffSheetView(
                        store: store,
                        sessionId: sessionId,
                        worktreePath: cwd,
                        embeddedInNavigationStack: true,
                        onQuoteToComposer: onQuoteToComposer.map { callback in
                            { quoted in
                                callback(quoted)
                                dismiss()
                            }
                        }
                    )
                }
            }
            .navigationDestination(isPresented: $showFilesDestination) {
                if let s = session, let cwd = workspaceRootCwd, !s.nodeId.isEmpty {
                    WorkspaceFilesBrowserView(
                        store: store,
                        sessionId: s.id,
                        nodeId: s.nodeId,
                        rootCwd: cwd
                    )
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
                            await store.archiveSession(sessionId: s.id, cancelPendingWakeups: true)
                            dismiss()
                        }
                    }
                }
                Button(L10n.t("Cancel", "取消"), role: .cancel) {}
            } message: {
                Text(archiveWarningMessage(for: archivePreview))
            }
            .alert(
                L10n.t("Delete Session?", "删除会话？"),
                isPresented: $showDeleteConfirm
            ) {
                Button(L10n.t("Cancel", "取消"), role: .cancel) {}
                Button(L10n.t("Delete", "确认删除"), role: .destructive) {
                    guard let s = session, !isDeletingSession else { return }
                    Haptics.warning()
                    isDeletingSession = true
                    Task {
                        await store.deleteSession(sessionId: s.id)
                        isDeletingSession = false
                        dismiss()
                    }
                }
            } message: {
                if let s = session {
                    Text(L10n.t(
                        "\"\(s.displayTitle)\" and its transcript will be permanently deleted from this Hub.",
                        "“\(s.displayTitle)”及其会话记录将从 Hub 中永久删除，无法恢复。"
                    ))
                }
            }
        }
        .presentationDetents([.medium, .large])
        .sheet(item: $pendingSharePayload) { payload in
            ActivityShareSheet(payload: payload)
        }
        .task(id: sessionId) {
            await loadPushMuteState()
            _ = await store.fetchSessionNativeCapabilities(sessionId: sessionId)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("session-inspector-sheet")
    }

    // MARK: - 0. Compact 3-Button Hero Action Bar (Changes / Diff, Workspace Files, Fork / Export)

    private func heroActionBarSection(session: SessionSummary) -> some View {
        let hasWorkspace = workspaceRootCwd != nil && !session.nodeId.isEmpty
        return Section {
            HStack(spacing: 10) {
                if workspaceRootCwd != nil && !session.nodeId.isEmpty {
                    Button {
                        Haptics.selection()
                        showDiffDestination = true
                    } label: {
                        heroActionTile(
                            icon: "plus.forwardslash.minus",
                            title: L10n.t("Changes", "代码变更"),
                            tint: NousTheme.ok
                        )
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityIdentifier("inspector-changes-diff-button")

                    Button {
                        Haptics.selection()
                        showFilesDestination = true
                    } label: {
                        heroActionTile(
                            icon: "folder.badge.magnifyingglass",
                            title: L10n.t("Files", "工作区文件"),
                            tint: NousTheme.accent
                        )
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityIdentifier("inspector-browse-files-button")
                } else {
                    heroActionTile(
                        icon: "plus.forwardslash.minus",
                        title: L10n.t("Changes", "代码变更"),
                        tint: NousTheme.inkTertiary
                    )
                    .opacity(0.45)

                    heroActionTile(
                        icon: "folder",
                        title: L10n.t("Files", "工作区文件"),
                        tint: NousTheme.inkTertiary
                    )
                    .opacity(0.45)
                }

                Menu {
                    Button {
                        triggerForkSession(session)
                    } label: {
                        Label(L10n.t("Fork Session", "分叉会话"), systemImage: "arrow.triangle.branch")
                    }
                    .disabled(isForkingSession)

                    Divider()

                    Button {
                        triggerShareMarkdown(session)
                    } label: {
                        Label(L10n.t("Share Markdown", "分享 Markdown"), systemImage: "square.and.arrow.up")
                    }
                    .disabled(isExportingShare)

                    Button {
                        copyToClipboard(buildLocalExportedMarkdown(), field: "markdown")
                    } label: {
                        Label(L10n.t("Copy Markdown", "复制 Markdown"), systemImage: "doc.text")
                    }
                } label: {
                    heroActionTile(
                        icon: isForkingSession || isExportingShare ? "ellipsis" : "square.and.arrow.up",
                        title: L10n.t("Fork / Export", "分叉 / 导出"),
                        tint: hasWorkspace ? NousTheme.delegation : NousTheme.accent
                    )
                }
                .accessibilityIdentifier("inspector-hero-export-menu")
            }
            .listRowInsets(EdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        }
    }

    private func heroActionTile(icon: String, title: String, tint: Color) -> some View {
        VStack(spacing: 6) {
            Image(systemName: icon)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(tint)
                .frame(width: 30, height: 30)
                .background(tint.opacity(0.13), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            Text(title)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 10)
        .padding(.horizontal, 6)
        .calmCard(cornerRadius: 13)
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

                if nativeCapabilities?.supportsCompact == true {
                    Divider().overlay(NousTheme.hairline)

                    Button {
                        Haptics.medium()
                        Task {
                            _ = await store.triggerSessionCompact(sessionId: session.id)
                        }
                    } label: {
                        HStack(spacing: 10) {
                            if isCompacting {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(NousTheme.accent)
                            } else {
                                Image(systemName: "arrow.down.right.and.arrow.up.left")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(NousTheme.accent)
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                Text(
                                    isCompacting
                                        ? L10n.t("Compacting (/compact)…", "正在原地压缩 (/compact)…")
                                        : L10n.t("Compact In-Place (/compact)", "原地压缩 (/compact)")
                                )
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)

                                Text(L10n.t(
                                    "Summarize in-place while keeping this session & code context.",
                                    "就地摘要，保留当前会话与代码细节。"
                                ))
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                            }
                            Spacer()
                        }
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                    .disabled(isCompacting || session.isActiveTurn || session.archived || session.status == "closed")
                    .opacity((isCompacting || session.isActiveTurn) ? 0.55 : 1)
                    .accessibilityIdentifier("inspector-compact-button")
                }
            }
            .padding(.vertical, 4)
            .listRowBackground(NousTheme.cardBackground)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("inspector-context-meter")
        }
    }

    // MARK: - 1b. Native Plan Mode Toggle, Custom Workflow Modes & Extra ConfigOptions

    private func nativeControlsSection(
        session: SessionSummary,
        caps: ProviderNativeCapabilitiesSnapshot
    ) -> some View {
        Section(
            L10n.t(
                "Workflow & Options (\(caps.providerShortBadge))",
                "工作流与扩展配置 (\(caps.providerShortBadge))"
            )
        ) {
            // Pure Plan workflow toggle (permission-shadowed CLI modes never shown alongside Nous L0/L1/L2)
            if caps.hasPlanMode {
                Toggle(
                    isOn: Binding(
                        get: { caps.isPlanMode },
                        set: { nextOn in
                            guard !isSwitchingMode else { return }
                            let targetId = nextOn
                                ? (caps.availableModes.first(where: { $0.semantic == .plan || $0.id.lowercased() == "plan" })?.id ?? "plan")
                                : caps.defaultFallbackModeId
                            Haptics.selection()
                            isSwitchingMode = true
                            Task {
                                _ = await store.setSessionMode(sessionId: session.id, modeId: targetId)
                                isSwitchingMode = false
                            }
                        }
                    )
                ) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L10n.t("Plan Mode", "Plan 规划模式"))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Text(L10n.t(
                            "Output a complete plan before modifying files.",
                            "先输出完整方案，不直接修改文件。"
                        ))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
                .tint(NousTheme.accent)
                .disabled(isSwitchingMode || session.archived || session.status == "closed")
                .listRowBackground(NousTheme.cardBackground)
                .accessibilityIdentifier("inspector-plan-mode-toggle")
            }

            // Secondary list ONLY for orthogonal custom workflow modes (never Default / Accept Edits / Auto / Bypass)
            if !caps.customWorkflowModes.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L10n.t("Custom Workflow Modes", "自定义工作流模式"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)

                    ForEach(caps.customWorkflowModes) { mode in
                        let isSelected = caps.currentMode?.id == mode.id
                        let blockedByReadOnly = isReadOnlyMode && mode.requiresWritePermission
                        Button {
                            guard !blockedByReadOnly, !isSwitchingMode else { return }
                            let nextId = isSelected ? caps.defaultFallbackModeId : mode.id
                            Haptics.selection()
                            isSwitchingMode = true
                            Task {
                                _ = await store.setSessionMode(sessionId: session.id, modeId: nextId)
                                isSwitchingMode = false
                            }
                        } label: {
                            HStack(alignment: .top, spacing: 8) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(mode.name)
                                        .font(.subheadline.weight(isSelected ? .semibold : .regular))
                                        .foregroundStyle(blockedByReadOnly ? NousTheme.inkTertiary : NousTheme.inkPrimary)
                                    if blockedByReadOnly {
                                        Text(L10n.t("Restricted by Read Only mode", "受只读权限模式限制"))
                                            .font(.caption2)
                                            .foregroundStyle(NousTheme.warn)
                                    } else if let desc = mode.description, !desc.isEmpty {
                                        Text(desc)
                                            .font(.caption2)
                                            .foregroundStyle(NousTheme.inkSecondary)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                                Spacer(minLength: 4)
                                if isSelected {
                                    Image(systemName: "checkmark.circle.fill")
                                        .foregroundStyle(NousTheme.accent)
                                }
                            }
                            .padding(.vertical, 3)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(blockedByReadOnly || isSwitchingMode)
                        .accessibilityIdentifier("inspector-custom-mode-option-\(mode.id)")
                    }
                }
                .padding(.vertical, 2)
                .listRowBackground(NousTheme.cardBackground)
            }

            ForEach(caps.extraConfigOptions) { option in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(option.name)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Spacer()
                        if switchingConfigId == option.id {
                            ProgressView().controlSize(.mini)
                        }
                    }
                    if let desc = option.description, !desc.isEmpty {
                        Text(desc)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    let useSegmented = option.options.count <= 3
                        && option.options.allSatisfy { $0.name.count <= 10 }
                    let pickerView = Picker(
                        option.name,
                        selection: Binding(
                            get: { option.currentValue },
                            set: { nextVal in
                                guard nextVal != option.currentValue, switchingConfigId == nil else { return }
                                Haptics.selection()
                                switchingConfigId = option.id
                                Task {
                                    _ = await store.setSessionConfigOption(
                                        sessionId: session.id,
                                        configId: option.id,
                                        value: nextVal
                                    )
                                    switchingConfigId = nil
                                }
                            }
                        )
                    ) {
                        ForEach(option.options) { choice in
                            Text(choice.name).tag(choice.value)
                        }
                    }
                    .disabled(switchingConfigId == option.id)
                    .accessibilityIdentifier("inspector-config-option-\(option.id)")

                    if useSegmented {
                        pickerView
                            .pickerStyle(.segmented)
                    } else {
                        pickerView
                            .pickerStyle(.menu)
                    }
                }
                .padding(.vertical, 3)
                .listRowBackground(NousTheme.cardBackground)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("inspector-native-controls-section")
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

                // Session Permission Mode
                HStack(spacing: 8) {
                    Image(systemName: session.ownerLockedReadonly == true ? "lock.fill" : "shield.lefthalf.filled")
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkTertiary)
                        .frame(width: 18)
                    Text(L10n.t("Permission", "权限模式"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                    Spacer(minLength: 8)
                    HStack(spacing: 4) {
                        if session.ownerLockedReadonly == true {
                            Image(systemName: "lock.fill")
                                .font(.system(size: 9, weight: .semibold))
                        }
                        Text(L10n.permissionMode(effectivePermissionMode))
                            .font(.caption.weight(.medium))
                    }
                    .foregroundStyle(effectivePermissionMode == .readOnly ? NousTheme.inkSecondary : NousTheme.accent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                        effectivePermissionMode == .readOnly ? NousTheme.surfaceSubtle : NousTheme.accentSoft,
                        in: Capsule()
                    )
                    .accessibilityIdentifier("inspector-permission-mode-badge")
                }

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

                Divider().overlay(NousTheme.hairline)

                // Generation Row (separate from Turns & Steps metrics)
                HStack(spacing: 8) {
                    Image(systemName: "arrow.triangle.2.circlepath")
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkTertiary)
                        .frame(width: 18)
                    Text(L10n.t("Generation", "上下文代数"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                    Spacer(minLength: 8)
                    HStack(spacing: 6) {
                        Text("Gen \(session.generation)")
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(NousTheme.surfaceSubtle, in: Capsule())

                        if let rolled = session.rolledOverTo, !rolled.isEmpty {
                            Text(L10n.t("Rolled Over", "已续接"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.delegation)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(NousTheme.delegation.opacity(0.13), in: Capsule())
                        }
                    }
                }

                // Balanced 2-column Turns & Steps metrics layout
                HStack(spacing: 10) {
                    sessionMetricTile(
                        icon: "bubble.left.and.bubble.right",
                        label: L10n.t("Turns", "对话轮次"),
                        value: "\(session.turnCount)"
                    )
                    sessionMetricTile(
                        icon: "list.number",
                        label: L10n.t("Steps", "执行步数"),
                        value: "\(store.effectiveStepCount(for: session))"
                    )
                }

                Divider().overlay(NousTheme.hairline)

                // Tap-to-copy Session ID inside Provenance metadata
                Button {
                    copyToClipboard(session.id, field: "sessionId")
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: copiedField == "sessionId" ? "checkmark.circle.fill" : "number")
                            .font(.caption)
                            .foregroundStyle(copiedField == "sessionId" ? NousTheme.ok : NousTheme.inkTertiary)
                            .frame(width: 18)
                        Text(
                            copiedField == "sessionId"
                                ? L10n.t("Copied Session ID", "已复制会话 ID")
                                : L10n.t("Session ID", "会话 ID")
                        )
                        .font(.caption)
                        .foregroundStyle(copiedField == "sessionId" ? NousTheme.ok : NousTheme.inkSecondary)
                        Spacer(minLength: 8)
                        Text(String(session.id.prefix(16)))
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                        Image(systemName: copiedField == "sessionId" ? "checkmark" : "doc.on.doc")
                            .font(.caption2)
                            .foregroundStyle(copiedField == "sessionId" ? NousTheme.ok : NousTheme.accent)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("inspector-copy-id-button")
            }
            .padding(.vertical, 4)
            .listRowBackground(NousTheme.cardBackground)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("inspector-provenance-card")
        }
    }

    private func sessionMetricTile(icon: String, label: String, value: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.caption)
                .foregroundStyle(NousTheme.inkTertiary)
                .frame(width: 18)
            VStack(alignment: .leading, spacing: 1) {
                Text(label)
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                Text(value)
                    .font(.subheadline.monospacedDigit().weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    // MARK: - 3. Quick Session Actions

    private func quickActionsSection(session: SessionSummary) -> some View {
        Section(L10n.t("Session Actions", "会话操作")) {
            // Inline Rename (auto-focused + onSubmit)
            if isEditingTitle {
                VStack(alignment: .leading, spacing: 8) {
                    TextField(L10n.t("Session title", "输入会话标题"), text: $titleDraft)
                        .font(.subheadline)
                        .textFieldStyle(.roundedBorder)
                        .focused($isRenameFieldFocused)
                        .submitLabel(.done)
                        .onSubmit {
                            commitRename(for: session)
                        }
                        .accessibilityIdentifier("inspector-rename-field")
                    HStack(spacing: 10) {
                        Button(L10n.t("Cancel", "取消")) {
                            isRenameFieldFocused = false
                            isEditingTitle = false
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .buttonStyle(.plain)

                        Spacer()

                        Button {
                            commitRename(for: session)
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
                    Task { @MainActor in
                        isRenameFieldFocused = true
                    }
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

            // Per-session Push Mute Toggle
            VStack(alignment: .leading, spacing: 4) {
                Toggle(
                    isOn: Binding(
                        get: { isPushMuted },
                        set: { next in togglePushMute(next) }
                    )
                ) {
                    Label(
                        L10n.t("Mute Push Notifications", "静音本会话推送"),
                        systemImage: isPushMuted ? "bell.slash.fill" : "bell"
                    )
                    .foregroundStyle(NousTheme.inkPrimary)
                }
                .tint(NousTheme.warn)
                .disabled(isUpdatingPushMute)
                .accessibilityIdentifier("inspector-mute-push-toggle")

                if let pushMuteError {
                    Text(pushMuteError)
                        .font(.caption2)
                        .foregroundStyle(NousTheme.danger)
                }
            }

            // Fork Session
            Button {
                triggerForkSession(session)
            } label: {
                HStack {
                    Label(
                        isForkingSession
                            ? L10n.t("Forking Session…", "正在分叉会话…")
                            : L10n.t("Fork Session", "分叉会话"),
                        systemImage: "arrow.triangle.branch"
                    )
                    .foregroundStyle(NousTheme.inkPrimary)
                    Spacer()
                    if isForkingSession {
                        ProgressView()
                            .controlSize(.small)
                    }
                }
            }
            .disabled(isForkingSession)
            .accessibilityIdentifier("inspector-fork-button")

            // Unified Export Menu (Share Markdown + Copy Markdown consolidated into one row)
            Menu {
                Button {
                    triggerShareMarkdown(session)
                } label: {
                    Label(
                        L10n.t("Share Transcript as Markdown", "分享 Markdown 全文"),
                        systemImage: "square.and.arrow.up"
                    )
                }
                .disabled(isExportingShare)

                Button {
                    copyToClipboard(buildLocalExportedMarkdown(), field: "markdown")
                } label: {
                    Label(
                        L10n.t("Copy Full Transcript Markdown", "复制全文 Markdown"),
                        systemImage: "doc.text"
                    )
                }
                .accessibilityIdentifier("inspector-copy-markdown-button")
            } label: {
                HStack {
                    Label(
                        copiedField == "markdown"
                            ? L10n.t("Copied Markdown Transcript", "已复制全文 Markdown")
                            : L10n.t("Export Transcript", "导出会话记录"),
                        systemImage: copiedField == "markdown" ? "checkmark.circle.fill" : "square.and.arrow.up"
                    )
                    .foregroundStyle(copiedField == "markdown" ? NousTheme.ok : NousTheme.accent)
                    Spacer()
                    if isExportingShare {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                }
            }
            .disabled(isExportingShare)
            .accessibilityIdentifier("inspector-share-markdown-button")

            // Archive / Restore Session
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

            // Delete Session (destructive with confirmation alert)
            Button(role: .destructive) {
                Haptics.warning()
                showDeleteConfirm = true
            } label: {
                HStack {
                    Label(
                        L10n.t("Delete Session", "删除会话"),
                        systemImage: "trash"
                    )
                    .foregroundStyle(NousTheme.danger)
                    Spacer()
                    if isDeletingSession {
                        ProgressView()
                            .controlSize(.small)
                    }
                }
            }
            .disabled(isDeletingSession)
            .accessibilityIdentifier("inspector-delete-button")
        }
        .listRowBackground(NousTheme.cardBackground)
    }

    // MARK: - Helpers

    private func triggerForkSession(_ session: SessionSummary) {
        guard !isForkingSession else { return }
        Haptics.medium()
        isForkingSession = true
        Task {
            let forked = await store.forkSession(sessionId: session.id)
            isForkingSession = false
            if forked != nil {
                Haptics.success()
                dismiss()
            }
        }
    }

    private func triggerShareMarkdown(_ session: SessionSummary) {
        guard !isExportingShare else { return }
        Haptics.light()
        #if DEBUG
        if store.isShowcaseMode {
            pendingSharePayload = LazySharePayload(
                subject: session.displayTitle,
                text: buildLocalExportedMarkdown()
            )
            return
        }
        #endif
        isExportingShare = true
        Task {
            let md: String
            if let remote = try? await store.exportSessionMarkdown(sessionId: session.id, includeRolloverChain: true),
               !remote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                md = TranscriptExporter.sanitizeSecrets(remote)
            } else {
                md = buildLocalExportedMarkdown()
            }
            isExportingShare = false
            pendingSharePayload = LazySharePayload(
                subject: session.displayTitle,
                text: md
            )
        }
    }

    private func commitRename(for session: SessionSummary) {
        let clean = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !isSavingTitle else { return }
        Haptics.medium()
        isSavingTitle = true
        isRenameFieldFocused = false
        Task {
            await store.updateSession(sessionId: session.id, title: clean)
            isSavingTitle = false
            isEditingTitle = false
        }
    }

    private func loadPushMuteState() async {
        #if DEBUG
        guard !store.isShowcaseMode else { return }
        #endif
        if let res = try? await store.fetchPushChannel(), let channel = res.channel {
            isPushMuted = channel.mutedSessionIds.contains(sessionId)
        }
    }

    private func togglePushMute(_ next: Bool) {
        guard !isUpdatingPushMute else { return }
        Haptics.selection()
        let previous = isPushMuted
        isPushMuted = next
        pushMuteError = nil
        #if DEBUG
        if store.isShowcaseMode {
            return
        }
        #endif
        isUpdatingPushMute = true
        Task {
            do {
                let updated = try await store.muteSessionPush(sessionId: sessionId, muted: next)
                isPushMuted = updated.mutedSessionIds.contains(sessionId)
            } catch {
                Haptics.error()
                isPushMuted = previous
                pushMuteError = error.localizedDescription
            }
            isUpdatingPushMute = false
        }
    }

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
