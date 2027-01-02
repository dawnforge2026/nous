import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Plugin Visual Helpers

enum PluginVisualHelper {
    static func toneColor(_ tone: PluginSummaryBadgeTone) -> Color {
        switch tone {
        case .warn: return NousTheme.warn
        case .danger: return NousTheme.danger
        case .accent: return NousTheme.accent
        case .ok: return NousTheme.ok
        case .neutral, .unknown: return NousTheme.inkSecondary
        }
    }

    static func systemImage(for iconName: String?) -> String {
        let cleaned = iconName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        switch cleaned {
        case "kanban", "columns", "layout-grid", "board":
            return "rectangle.3.group"
        case "chart", "bar-chart", "bar-chart-2", "bar-chart-3", "analytics":
            return "chart.bar.fill"
        case "line-chart", "trending-up", "activity", "pulse":
            return "waveform.path.ecg"
        case "shield", "shield-check", "lock":
            return "checkmark.shield.fill"
        case "globe", "earth", "link":
            return "globe"
        case "terminal", "code", "code-2":
            return "terminal.fill"
        case "folder", "files", "archive":
            return "folder.fill"
        case "git-branch", "git-pull-request", "git-commit":
            return "arrow.triangle.branch"
        case "bell", "inbox", "mail":
            return "bell.badge.fill"
        case "calendar", "clock", "timer":
            return "calendar"
        case "sparkles", "wand", "bot":
            return "sparkles"
        case "layers", "stack":
            return "square.stack.3d.up.fill"
        case "database", "server", "cpu":
            return "server.rack"
        case "bug", "alert", "alert-triangle":
            return "exclamationmark.triangle.fill"
        case "check", "check-circle", "list-checks", "tasks":
            return "checklist"
        default:
            return "puzzlepiece.extension.fill"
        }
    }
}

// MARK: - Live Color-Coded Summary Badges

struct PluginSummaryBadgesView: View {
    let badges: [PluginSummaryBadge]

    var body: some View {
        if !badges.isEmpty {
            FlowPillLayout(spacing: 6) {
                ForEach(Array(badges.enumerated()), id: \.offset) { _, badge in
                    let color = PluginVisualHelper.toneColor(badge.effectiveTone)
                    HStack(spacing: 4) {
                        Text(badge.label)
                            .font(.caption2.weight(.medium))
                            .lineLimit(1)
                        if let count = badge.count {
                            Text("\(count)")
                                .font(.caption2.monospacedDigit().weight(.bold))
                        }
                    }
                    .foregroundStyle(color)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(color.opacity(0.12), in: Capsule())
                    .overlay(
                        Capsule().strokeBorder(color.opacity(0.22), lineWidth: 0.75)
                    )
                }
            }
        }
    }
}

// MARK: - Workstreams Plugin Canvases Entry Section

/// Compact Craft-styled Plugin Canvases strip for `workstreams.tab` plugins.
/// Renders nothing when 0 `workstreams.tab` plugins exist so users without plugins see zero clutter.
struct PluginWorkstreamsEntrySection: View {
    @Bindable var store: MultiHubStore
    var selectedTargetId: String? = nil
    let onOpenCanvas: (PluginNavigationTarget) -> Void
    let onInspectApproval: (PluginSummaryItem) -> Void

    @State private var expandedSummaryEntryIds: Set<String> = []
    @State private var refreshingPluginIds: Set<String> = []
    @State private var isReloadingCatalog = false

    private var entries: [PluginSlotSurfaceEntry] {
        PluginCatalogHelper.workstreamsTabSurfaces(from: store.plugins)
    }

    var body: some View {
        if !entries.isEmpty {
            Section {
                ForEach(entries) { entry in
                    pluginEntryRow(entry)
                }
            } header: {
                HStack(alignment: .center) {
                    Text(L10n.t(
                        "Plugin Canvases (\(entries.count))",
                        "插件画布 (\(entries.count))"
                    ))
                    .font(.caption.weight(.semibold))

                    Spacer()

                    Button {
                        reloadCatalog()
                    } label: {
                        HStack(spacing: 4) {
                            if isReloadingCatalog {
                                ProgressView()
                                    .controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.triangle.2.circlepath")
                                    .font(.system(size: 10, weight: .semibold))
                            }
                            Text(L10n.t("Reload", "重载"))
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(NousTheme.surfaceElevated, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isReloadingCatalog)
                    .accessibilityIdentifier("fleet-plugins-reload-button")
                }
            }
        }
    }

    @ViewBuilder
    private func pluginEntryRow(_ entry: PluginSlotSurfaceEntry) -> some View {
        let plugin = entry.plugin
        let surface = entry.surface
        let isSummaryOnly = entry.isEnabled && surface.effectiveMobileMode == .summaryOnly
        let isExpanded = expandedSummaryEntryIds.contains(entry.id)
        let isRefreshing = refreshingPluginIds.contains(plugin.id)
        let navTarget = PluginNavigationTarget(
            pluginId: plugin.id,
            surfaceId: surface.id,
            slot: .workstreamsTab
        )
        let isSelected = selectedTargetId == navTarget.id
        let iconTint: Color = entry.isPendingApproval
            ? NousTheme.warn
            : (entry.isEnabled ? NousTheme.accent : NousTheme.inkTertiary)

        VStack(alignment: .leading, spacing: 8) {
            Button {
                Haptics.light()
                if entry.isPendingApproval || entry.isDisabled {
                    onInspectApproval(plugin)
                } else if isSummaryOnly {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        if isExpanded {
                            expandedSummaryEntryIds.remove(entry.id)
                        } else {
                            expandedSummaryEntryIds.insert(entry.id)
                        }
                    }
                } else {
                    onOpenCanvas(navTarget)
                }
            } label: {
                VStack(alignment: .leading, spacing: 7) {
                    HStack(alignment: .center, spacing: 10) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(iconTint.opacity(0.13))
                                .frame(width: 30, height: 30)
                            Image(systemName: PluginVisualHelper.systemImage(for: surface.icon ?? plugin.icon))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(iconTint)
                        }

                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(surface.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(entry.isDisabled ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                                    .lineLimit(1)

                                Text(L10n.t("Plugin", "插件"))
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1.5)
                                    .background(NousTheme.surfaceSubtle, in: Capsule())
                                    .fixedSize()
                            }

                            if let desc = plugin.description, !desc.isEmpty, !isExpanded {
                                Text(desc)
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .lineLimit(1)
                            }
                        }

                        Spacer(minLength: 4)

                        if entry.isPendingApproval {
                            Text(L10n.t("Pending", "待审批"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.warn)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(NousTheme.warn.opacity(0.14), in: Capsule())
                                .overlay(
                                    Capsule().strokeBorder(NousTheme.warn.opacity(0.28), lineWidth: 0.75)
                                )
                                .fixedSize()
                                .accessibilityIdentifier("plugin-pending-pill-\(plugin.id)")
                        } else if entry.isDisabled {
                            Text(L10n.t("Disabled", "已禁用"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.inkSecondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(NousTheme.surfaceSubtle, in: Capsule())
                                .fixedSize()
                        } else if isSummaryOnly {
                            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.inkTertiary)
                        } else {
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                    }

                    if !plugin.summaryBadges.isEmpty {
                        PluginSummaryBadgesView(badges: plugin.summaryBadges)
                    }
                }
                .padding(.vertical, 3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            // Native Summary-Only Expanded Panel
            if isSummaryOnly && isExpanded {
                Divider().overlay(NousTheme.hairline)

                VStack(alignment: .leading, spacing: 8) {
                    if let desc = plugin.description, !desc.isEmpty {
                        Text(desc)
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    HStack(spacing: 8) {
                        Label(
                            L10n.t("Summary Mode", "摘要模式"),
                            systemImage: "list.bullet.rectangle"
                        )
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.inkTertiary)

                        if !plugin.dataSources.isEmpty {
                            Text("·")
                                .foregroundStyle(NousTheme.inkTertiary)
                            Text(L10n.t(
                                "\(plugin.dataSources.count) source(s)",
                                "\(plugin.dataSources.count) 个数据源"
                            ))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                        }

                        Spacer(minLength: 4)

                        if !plugin.dataSources.isEmpty {
                            Button {
                                refreshSummaryPlugin(plugin)
                            } label: {
                                HStack(spacing: 4) {
                                    if isRefreshing {
                                        ProgressView()
                                            .controlSize(.mini)
                                    } else {
                                        Image(systemName: "arrow.clockwise")
                                            .font(.caption2.weight(.semibold))
                                    }
                                    Text(L10n.t("Refresh", "刷新"))
                                        .font(.caption2.weight(.semibold))
                                }
                                .foregroundStyle(NousTheme.accent)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(NousTheme.accentSoft, in: Capsule())
                            }
                            .buttonStyle(CalmPressButtonStyle())
                            .disabled(isRefreshing)
                            .accessibilityIdentifier("plugin-summary-refresh-\(plugin.id)")
                        }
                    }
                }
                .padding(.top, 2)
                .transition(.opacity.combined(with: .move(edge: .top)))
                .accessibilityIdentifier("plugin-summary-expanded-\(plugin.id)-\(surface.id)")
            }
        }
        .opacity(entry.isDisabled ? 0.78 : 1.0)
        .listRowBackground(isSelected ? NousTheme.accentSoft : NousTheme.cardBackground)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("plugin-entry-card-\(plugin.id)-\(surface.id)")
    }

    private func reloadCatalog() {
        guard !isReloadingCatalog else { return }
        Haptics.light()
        isReloadingCatalog = true
        Task {
            _ = try? await store.reloadPlugins()
            isReloadingCatalog = false
        }
    }

    private func refreshSummaryPlugin(_ plugin: PluginSummaryItem) {
        guard !refreshingPluginIds.contains(plugin.id) else { return }
        Haptics.light()
        refreshingPluginIds.insert(plugin.id)
        Task {
            for source in plugin.dataSources {
                _ = try? await store.fetchPluginSourceSnapshot(
                    pluginId: plugin.id,
                    sourceId: source.id,
                    refresh: true
                )
            }
            _ = await store.fetchPlugins()
            refreshingPluginIds.remove(plugin.id)
        }
    }
}

// MARK: - Native SwiftUI Plugin Permission Review & Approval Sheet

struct PluginApprovalSheetView: View {
    @Bindable var store: MultiHubStore
    let pluginId: String
    var initialPlugin: PluginSummaryItem? = nil
    var onApproved: ((PluginSummaryItem) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @State private var isMutating = false
    @State private var errorMessage: String? = nil
    @State private var copiedHash = false

    private var plugin: PluginSummaryItem? {
        store.plugins.first(where: { $0.id == pluginId }) ?? initialPlugin
    }

    var body: some View {
        NavigationStack {
            Group {
                if let plugin {
                    List {
                        // Overview Card
                        Section {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 10) {
                                    ZStack {
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .fill((plugin.status == .pendingApproval ? NousTheme.warn : NousTheme.accent).opacity(0.14))
                                            .frame(width: 38, height: 38)
                                        Image(systemName: PluginVisualHelper.systemImage(for: plugin.icon))
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(plugin.status == .pendingApproval ? NousTheme.warn : NousTheme.accent)
                                    }

                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(plugin.name)
                                                .font(.headline.weight(.bold))
                                                .foregroundStyle(NousTheme.inkPrimary)
                                            if let version = plugin.version, !version.isEmpty {
                                                Text("v\(version)")
                                                    .font(.caption2.monospaced().weight(.medium))
                                                    .foregroundStyle(NousTheme.inkSecondary)
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 2)
                                                    .background(NousTheme.surfaceSubtle, in: Capsule())
                                            }
                                        }
                                        Text(plugin.id)
                                            .font(.caption.monospaced())
                                            .foregroundStyle(NousTheme.inkTertiary)
                                    }
                                    Spacer(minLength: 4)
                                }

                                if let desc = plugin.description, !desc.isEmpty {
                                    Text(desc)
                                        .font(.footnote)
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }

                                HStack(spacing: 6) {
                                    Image(systemName: "checkmark.shield.fill")
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.ok)
                                    Text(L10n.t(
                                        "Zero-network WebView sandbox · Credentials stay isolated in Hub",
                                        "零网络 WebView 沙箱隔离 · 凭据严格保留在 Hub 侧"
                                    ))
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(NousTheme.inkSecondary)
                                }
                                .padding(.top, 2)
                            }
                            .padding(.vertical, 4)
                            .listRowBackground(NousTheme.cardBackground)
                        }

                        // Error / TOCTOU Mismatch Banner
                        if let errorMessage {
                            Section {
                                HStack(alignment: .top, spacing: 8) {
                                    Image(systemName: "exclamationmark.triangle.fill")
                                        .foregroundStyle(NousTheme.warn)
                                        .padding(.top, 1)
                                    Text(errorMessage)
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .padding(.vertical, 2)
                                .listRowBackground(NousTheme.warn.opacity(0.10))
                            }
                        }

                        // Declared Permissions Audit
                        Section {
                            let perms = plugin.permissions ?? PluginPermissions()
                            if perms.isEmpty {
                                HStack(spacing: 8) {
                                    Image(systemName: "checkmark.circle.fill")
                                        .foregroundStyle(NousTheme.ok)
                                    Text(L10n.t(
                                        "No privileged host actions, commands, or external domains declared.",
                                        "未申请任何特权宿主动作、命令执行或外链域名权限。"
                                    ))
                                    .font(.footnote)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                }
                                .listRowBackground(NousTheme.cardBackground)
                            } else {
                                permissionGroupRow(
                                    title: L10n.t("Host Actions", "宿主动作 (hostActions)"),
                                    icon: "bolt.shield",
                                    items: perms.hostActions,
                                    tint: NousTheme.accent
                                )
                                permissionGroupRow(
                                    title: L10n.t("Execution Nodes", "执行节点 (execNodes)"),
                                    icon: "server.rack",
                                    items: perms.execNodes,
                                    tint: NousTheme.delegation
                                )
                                permissionGroupRow(
                                    title: L10n.t("Commands", "允许命令 (execCommands)"),
                                    icon: "terminal",
                                    items: perms.execCommands,
                                    tint: NousTheme.warn
                                )
                                permissionGroupRow(
                                    title: L10n.t("HTTP Domains", "数据采集域名 (httpDomains)"),
                                    icon: "network",
                                    items: perms.httpDomains,
                                    tint: NousTheme.wakeup
                                )
                                permissionGroupRow(
                                    title: L10n.t("External Links", "外链域名 (externalLinkDomains)"),
                                    icon: "arrow.up.right.square",
                                    items: perms.externalLinkDomains,
                                    tint: NousTheme.ok
                                )
                            }
                        } header: {
                            Text(L10n.t("Declared Permissions", "声明权限清单"))
                                .font(.caption.weight(.semibold))
                        }

                        // Anti-TOCTOU Permissions Digest
                        if let fullHash = plugin.permissionsHash,
                           let truncated = plugin.truncatedPermissionsHash {
                            Section {
                                HStack(spacing: 10) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(L10n.t("Permissions Hash (SHA-256)", "权限摘要哈希 (SHA-256)"))
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(NousTheme.inkSecondary)
                                        Text(truncated)
                                            .font(.caption.monospaced().weight(.semibold))
                                            .foregroundStyle(NousTheme.inkPrimary)
                                            .accessibilityIdentifier("plugin-approval-hash-text")
                                    }

                                    Spacer(minLength: 4)

                                    Button {
                                        Haptics.light()
                                        #if canImport(UIKit)
                                        UIPasteboard.general.string = fullHash
                                        #endif
                                        copiedHash = true
                                        Task { @MainActor in
                                            try? await Task.sleep(for: .milliseconds(1500))
                                            copiedHash = false
                                        }
                                    } label: {
                                        Image(systemName: copiedHash ? "checkmark" : "doc.on.doc")
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(copiedHash ? NousTheme.ok : NousTheme.inkSecondary)
                                            .padding(8)
                                            .background(NousTheme.surfaceSubtle, in: Circle())
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(L10n.t("Copy permissions hash", "复制权限哈希"))
                                }
                                .listRowBackground(NousTheme.cardBackground)
                            } footer: {
                                Text(L10n.t(
                                    "Approval is cryptographically pinned to this hash. If permissions change on disk before approval, Hub rejects with HTTP 409 for re-review.",
                                    "审批会与该哈希绑定以防止 TOCTOU 篡改；若磁盘权限清单在审批前发生变化，Hub 会拒绝并要求重新核对。"
                                ))
                                .font(.caption2)
                            }
                        }

                        // Primary CTA
                        Section {
                            if plugin.status == .pendingApproval {
                                Button {
                                    approveAndEnable(plugin)
                                } label: {
                                    HStack(spacing: 8) {
                                        Spacer()
                                        if isMutating {
                                            ProgressView()
                                                .tint(NousTheme.primaryButtonFg)
                                        } else {
                                            Image(systemName: "checkmark.shield.fill")
                                                .font(.subheadline.weight(.semibold))
                                        }
                                        Text(L10n.t("Approve & Enable", "审批并启用"))
                                            .font(.subheadline.weight(.semibold))
                                        Spacer()
                                    }
                                    .foregroundStyle(NousTheme.primaryButtonFg)
                                    .padding(.vertical, 6)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(isMutating)
                                .listRowBackground(NousTheme.okButtonBg)
                                .accessibilityIdentifier("plugin-approve-enable-button")
                            } else if plugin.status == .disabled {
                                Button {
                                    enableDisabledPlugin(plugin)
                                } label: {
                                    HStack(spacing: 8) {
                                        Spacer()
                                        if isMutating {
                                            ProgressView()
                                                .tint(NousTheme.primaryButtonFg)
                                        } else {
                                            Image(systemName: "power")
                                                .font(.subheadline.weight(.semibold))
                                        }
                                        Text(L10n.t("Enable Plugin", "启用插件"))
                                            .font(.subheadline.weight(.semibold))
                                        Spacer()
                                    }
                                    .foregroundStyle(NousTheme.primaryButtonFg)
                                    .padding(.vertical, 6)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(isMutating)
                                .listRowBackground(NousTheme.primaryButtonBg)
                                .accessibilityIdentifier("plugin-enable-button")
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                    .nousGroupedFormStyle()
                } else {
                    ContentUnavailableView(
                        L10n.t("Plugin Not Found", "未找到插件"),
                        systemImage: "puzzlepiece.extension",
                        description: Text(pluginId)
                    )
                }
            }
            .navigationTitle(L10n.t("Plugin Permissions", "插件权限审批"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Close", "关闭")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("plugin-approval-close-button")
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("plugin-approval-sheet")
        }
    }

    @ViewBuilder
    private func permissionGroupRow(
        title: String,
        icon: String,
        items: [String],
        tint: Color
    ) -> some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: icon)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(tint)
                    Text(title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Spacer()
                    Text("\(items.count)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }

                FlowPillLayout(spacing: 6) {
                    ForEach(items, id: \.self) { item in
                        Text(item)
                            .font(.caption2.monospaced().weight(.medium))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(NousTheme.surfaceSubtle, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                }
            }
            .padding(.vertical, 3)
            .listRowBackground(NousTheme.cardBackground)
        }
    }

    private func approveAndEnable(_ target: PluginSummaryItem) {
        guard !isMutating else { return }
        Haptics.medium()
        isMutating = true
        errorMessage = nil
        Task {
            let outcome = await store.approvePlugin(
                id: target.id,
                enable: true,
                permissionsHash: target.permissionsHash
            )
            isMutating = false
            switch outcome {
            case .approved(let updated):
                Haptics.success()
                onApproved?(updated)
                dismiss()
            case .permissionsHashMismatch:
                Haptics.warning()
                errorMessage = L10n.t(
                    "Plugin permissions changed on disk. Latest manifest has been reloaded — please review the updated permissions and hash before approving.",
                    "插件权限清单已变更，已自动重新加载最新权限，请核对更新后的权限与哈希后再审批。"
                )
            case .failed(let msg):
                Haptics.error()
                errorMessage = msg
            }
        }
    }

    private func enableDisabledPlugin(_ target: PluginSummaryItem) {
        guard !isMutating else { return }
        Haptics.medium()
        isMutating = true
        errorMessage = nil
        Task {
            do {
                let updated = try await store.updatePluginState(id: target.id, enabled: true)
                isMutating = false
                Haptics.success()
                onApproved?(updated)
                dismiss()
            } catch {
                isMutating = false
                Haptics.error()
                errorMessage = error.localizedDescription
            }
        }
    }
}

// MARK: - Compact Workstream Subtab Strip (`workstream.subtab`)

struct WorkstreamPluginSubtabsStrip: View {
    let entries: [PluginSlotSurfaceEntry]
    let selectedEntryId: String?
    let onSelectEntry: (PluginSlotSurfaceEntry) -> Void

    var body: some View {
        if !entries.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(entries) { entry in
                        let isSelected = selectedEntryId == entry.id
                        Button {
                            Haptics.selection()
                            onSelectEntry(entry)
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: PluginVisualHelper.systemImage(for: entry.surface.icon ?? entry.plugin.icon))
                                    .font(.caption2.weight(.semibold))
                                Text(entry.surface.title)
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(1)
                                Text(L10n.t("Plugin", "插件"))
                                    .font(.system(size: 9, weight: .semibold))
                                    .opacity(isSelected ? 0.85 : 0.7)
                            }
                            .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(
                                isSelected ? NousTheme.primaryButtonBg : NousTheme.cardBackground,
                                in: Capsule()
                            )
                            .overlay(
                                Capsule().strokeBorder(isSelected ? Color.clear : NousTheme.hairline, lineWidth: 1)
                            )
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("workstream-plugin-subtab-\(entry.plugin.id)-\(entry.surface.id)")
                    }
                }
            }
            .scrollClipDisabled()
        }
    }
}
