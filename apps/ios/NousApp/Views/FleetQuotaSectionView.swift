import NousCore
import SwiftUI

/// Compact entry row in `FleetView`'s Overview Strip leading to the consolidated
/// `FleetObservatorySpendView` (Provider Plan Quota, Cost Budgets & CLI Updates).
struct FleetSpendAndQuotaDrilldownRow: View {
    let glance: FleetQuotaGlanceSnapshot

    private var quotaCount: Int {
        glance.quota?.readings.count ?? 0
    }

    private var dailySpend: Double {
        glance.budgets?.totalDailySpendUsd ?? 0
    }

    private var outdatedCliCount: Int {
        glance.cliVersions?.totalOutdated
            ?? (glance.cliVersions?.nodes ?? []).reduce(0) { $0 + $1.outdatedCount }
    }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "chart.bar.xaxis.ascending.badge.clock")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NousTheme.ok)
                .frame(width: 26, height: 26)
                .background(NousTheme.ok.opacity(0.14), in: RoundedRectangle(cornerRadius: 7, style: .continuous))

            VStack(alignment: .leading, spacing: 1) {
                Text(L10n.t("Quota, Spend & CLI Updates", "额度、成本预算与 CLI 更新"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Text(subtitleText)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            if outdatedCliCount > 0 {
                Text(L10n.t("\(outdatedCliCount) CLI", "\(outdatedCliCount) 待更"))
                    .font(.caption2.monospacedDigit().weight(.bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(NousTheme.warnButtonBg, in: Capsule())
            } else if dailySpend > 0 {
                Text(String(format: "$%.2f", dailySpend))
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(NousTheme.surfaceElevated, in: Capsule())
            }
        }
        .padding(.vertical, 3)
        .accessibilityElement(children: .combine)
    }

    private var subtitleText: String {
        var parts: [String] = []
        if quotaCount > 0 {
            parts.append(L10n.t("\(quotaCount) providers", "\(quotaCount) 个服务商"))
        }
        if dailySpend > 0 {
            parts.append(L10n.t(String(format: "$%.2f today", dailySpend), String(format: "今日 $%.2f", dailySpend)))
        }
        if outdatedCliCount > 0 {
            parts.append(L10n.t("\(outdatedCliCount) CLI update(s)", "\(outdatedCliCount) 个 CLI 可更新"))
        }
        if parts.isEmpty {
            return L10n.t("Provider plan quotas, budgets & node CLI health", "查看服务商额度、预算预警与节点 CLI 版本")
        }
        return parts.joined(separator: " · ")
    }
}

/// Consolidated Observatory & Spend drill-down view pushed from `FleetView`.
struct FleetObservatorySpendView: View {
    @Bindable var store: MultiHubStore
    @Binding var glance: FleetQuotaGlanceSnapshot
    @Binding var isRefreshingQuota: Bool
    let onRefreshQuota: () async -> Void
    let onOpenObservatorySheet: () -> Void

    @State private var cliFeedback: CliUpdateFeedbackBanner? = nil

    private var hasAnyData: Bool {
        let hasQuota = !(glance.quota?.readings.isEmpty ?? true)
        let hasBudgets = glance.budgets.map { !($0.budgets.filter(\.enabled).isEmpty) || $0.totalDailySpendUsd > 0 || $0.totalMonthlySpendUsd > 0 } ?? false
        let hasCli = !(glance.cliVersions?.nodes.filter { $0.outdatedCount > 0 }.isEmpty ?? true)
        return hasQuota || hasBudgets || hasCli || cliFeedback != nil
    }

    var body: some View {
        List {
            Section {
                FleetObservatorySummaryCard(store: store) {
                    onOpenObservatorySheet()
                }
                .listRowBackground(NousTheme.cardBackground)
            } header: {
                Text(L10n.t("Observatory & Anomalies", "观测台与异常分诊"))
                    .font(.caption.weight(.semibold))
            }

            if hasAnyData {
                FleetQuotaSectionView(
                    store: store,
                    glance: glance,
                    isRefreshingQuota: isRefreshingQuota,
                    onRefreshQuota: onRefreshQuota,
                    onRefreshCliVersions: {
                        glance = await store.fetchFleetQuotaGlance(refreshCli: true)
                    },
                    cliFeedback: $cliFeedback
                )
            } else {
                Section {
                    ContentUnavailableView(
                        L10n.t("No Quota or Budget Data Yet", "暂无额度或预算数据"),
                        systemImage: "chart.bar",
                        description: Text(L10n.t(
                            "Pull down to refresh provider plan quotas, cost budgets, and CLI versions.",
                            "下拉刷新以获取最新的服务商额度、成本预算与 CLI 版本状态。"
                        ))
                    )
                    .listRowBackground(Color.clear)
                }
            }
        }
        .listStyle(.insetGrouped)
        .nousGroupedFormStyle()
        .navigationTitle(L10n.t("Observatory & Spend", "观测与成本"))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: store.activeHubId ?? "showcase") {
            if store.activeDeviceScopes == nil {
                _ = await store.refreshActiveDeviceScopes()
            }
        }
        .refreshable {
            _ = await store.refreshActiveDeviceScopes()
            glance = await store.fetchFleetQuotaGlance(refreshCli: true)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("fleet-observatory-spend-view")
    }
}

enum CliUpdateFeedbackTone: Equatable {
    case success
    case warning
    case error
    case info
}

struct CliUpdateFeedbackBanner: Equatable {
    let tone: CliUpdateFeedbackTone
    let message: String
}

/// Fleet Provider Plan Quota, Active Cost Budgets & Actionable Outdated CLI Versions.
/// Embedded cleanly inside `FleetObservatorySpendView`.
struct FleetQuotaSectionView: View {
    private enum ActiveCliUpdateTarget: Equatable {
        case single(nodeId: String, cliId: String)
        case node(nodeId: String)
        case allFleet
    }

    @Bindable var store: MultiHubStore
    let glance: FleetQuotaGlanceSnapshot
    let isRefreshingQuota: Bool
    let onRefreshQuota: () async -> Void
    let onRefreshCliVersions: () async -> Void
    @Binding var cliFeedback: CliUpdateFeedbackBanner?

    @State private var activeCliUpdate: ActiveCliUpdateTarget? = nil

    private var readings: [ProviderQuotaReading] {
        glance.quota?.readings ?? []
    }

    private var activeBudgets: [CostBudgetStatusItem] {
        (glance.budgets?.budgets ?? []).filter(\.enabled)
    }

    private var outdatedCliNodes: [NodeCliVersionsReport] {
        (glance.cliVersions?.nodes ?? []).filter { $0.outdatedCount > 0 }
    }

    private var runnableFleetTargets: [(nodeId: String, providers: [String])] {
        outdatedCliNodes.compactMap { report in
            guard let nodeId = report.nodeId, !nodeId.isEmpty else { return nil }
            let ids = report.runnableOutdatedEntries.map(\.id)
            guard !ids.isEmpty else { return nil }
            return (nodeId: nodeId, providers: ids)
        }
    }

    private var totalRunnableOutdatedCount: Int {
        runnableFleetTargets.reduce(0) { $0 + $1.providers.count }
    }

    private var isAnyCliUpdateRunning: Bool {
        activeCliUpdate != nil
    }

    private func isUpdatingSingle(nodeId: String, cliId: String) -> Bool {
        switch activeCliUpdate {
        case .single(let activeNode, let activeCli):
            return activeNode == nodeId && activeCli == cliId
        case .node(let activeNode):
            return activeNode == nodeId
        case .allFleet:
            return true
        case nil:
            return false
        }
    }

    private func isUpdatingNode(_ nodeId: String) -> Bool {
        switch activeCliUpdate {
        case .node(let activeNode):
            return activeNode == nodeId
        case .allFleet:
            return true
        default:
            return false
        }
    }

    var body: some View {
        // 1. Provider Plan Quota Section (including custom quota providers)
        if !readings.isEmpty {
            Section {
                ForEach(readings) { reading in
                    quotaReadingCard(reading)
                        .listRowBackground(NousTheme.cardBackground)
                }
            } header: {
                HStack(alignment: .center) {
                    Text(L10n.t("Provider Plan Quota (\(readings.count))", "服务商额度监控 (\(readings.count))"))
                        .font(.caption.weight(.semibold))
                        .accessibilityIdentifier("fleet-quota-section")
                    Spacer()
                    Button {
                        guard !isRefreshingQuota else { return }
                        Haptics.light()
                        Task { await onRefreshQuota() }
                    } label: {
                        if isRefreshingQuota {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(NousTheme.accent)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(isRefreshingQuota)
                    .accessibilityLabel(L10n.t("Refresh provider quota", "刷新服务商额度"))
                    .accessibilityIdentifier("fleet-quota-refresh-button")
                }
            }
        }

        // 2. Cost Budgets Section
        if let budgetsResp = glance.budgets,
           (!activeBudgets.isEmpty || budgetsResp.totalDailySpendUsd > 0 || budgetsResp.totalMonthlySpendUsd > 0) {
            Section {
                HStack(spacing: 10) {
                    spendSummaryTile(
                        label: L10n.t("Today", "今日花费"),
                        amountUsd: budgetsResp.totalDailySpendUsd
                    )
                    spendSummaryTile(
                        label: L10n.t("This Month", "本月花费"),
                        amountUsd: budgetsResp.totalMonthlySpendUsd
                    )
                }
                .padding(.vertical, 2)
                .listRowBackground(NousTheme.cardBackground)

                ForEach(activeBudgets) { budget in
                    costBudgetRow(budget)
                        .listRowBackground(NousTheme.cardBackground)
                }
            } header: {
                Text(L10n.t("Cost Budgets", "成本预算"))
                    .font(.caption.weight(.semibold))
                    .accessibilityIdentifier("fleet-budgets-section")
            }
        }

        // 3. Actionable Outdated CLI Versions Section
        if !outdatedCliNodes.isEmpty || cliFeedback != nil {
            Section {
                if store.activeDeviceHasAdminScope == false && !outdatedCliNodes.isEmpty {
                    adminScopeGuidanceRow
                        .listRowBackground(NousTheme.cardBackground)
                }

                if let feedback = cliFeedback {
                    cliUpdateFeedbackRow(feedback)
                        .listRowBackground(NousTheme.cardBackground)
                }

                ForEach(outdatedCliNodes) { report in
                    outdatedCliRow(report)
                        .listRowBackground(NousTheme.cardBackground)
                }
            } header: {
                let total = glance.cliVersions?.totalOutdated ?? outdatedCliNodes.reduce(0) { $0 + $1.outdatedCount }
                HStack(alignment: .center, spacing: 8) {
                    if total > 0 {
                        Label(
                            L10n.t("CLI Updates Available (\(total))", "可更新 CLI (\(total))"),
                            systemImage: "arrow.up.circle.fill"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.warn)
                        .accessibilityIdentifier("fleet-cli-outdated-section")
                    } else {
                        Label(
                            L10n.t("CLI Updates", "CLI 更新"),
                            systemImage: "checkmark.circle.fill"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.ok)
                        .accessibilityIdentifier("fleet-cli-outdated-section")
                    }

                    Spacer(minLength: 4)

                    if totalRunnableOutdatedCount > 0 {
                        Button {
                            triggerFleetUpdateAll()
                        } label: {
                            HStack(spacing: 4) {
                                if activeCliUpdate == .allFleet {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .tint(NousTheme.accent)
                                } else {
                                    Image(systemName: "arrow.up.circle")
                                        .font(.caption2.weight(.semibold))
                                }
                                Text(
                                    activeCliUpdate == .allFleet
                                        ? L10n.t("Updating…", "更新中…")
                                        : L10n.t("Update All", "全部更新")
                                )
                                .font(.caption2.weight(.semibold))
                                .textCase(nil)
                                .fixedSize(horizontal: true, vertical: false)
                            }
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(NousTheme.accentSoft, in: Capsule())
                            .overlay(Capsule().strokeBorder(NousTheme.accent.opacity(0.26), lineWidth: 0.75))
                            .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(isAnyCliUpdateRunning)
                        .opacity(isAnyCliUpdateRunning && activeCliUpdate != .allFleet ? 0.5 : 1.0)
                        .accessibilityLabel(L10n.t("Update all outdated CLIs", "全部更新过时 CLI"))
                        .accessibilityIdentifier("fleet-cli-update-all-button")
                    }
                }
            }
        }
    }

    // MARK: - Provider Quota Card

    private func quotaReadingCard(_ reading: ProviderQuotaReading) -> some View {
        let windows = reading.displayWindows

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 6) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(reading.displayName)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)

                        if reading.source.isCustom {
                            Text(L10n.t("Custom", "自定义"))
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(NousTheme.delegation)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(NousTheme.delegation.opacity(0.14), in: Capsule())
                        }
                    }

                    HStack(spacing: 5) {
                        if let nodeName = reading.nodeName, !nodeName.isEmpty {
                            Text(nodeName)
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(1)
                        }
                        if let plan = reading.planType, !plan.isEmpty {
                            Text("· \(plan)")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(NousTheme.inkTertiary)
                                .lineLimit(1)
                        }
                    }
                }

                Spacer(minLength: 4)

                quotaStatusPill(reading)
            }

            if windows.isEmpty {
                if let reason = reading.reason ?? reading.lastError, !reason.isEmpty {
                    Text(reason)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(2)
                }
            } else {
                VStack(alignment: .leading, spacing: 7) {
                    ForEach(windows) { window in
                        quotaWindowBar(window)
                    }
                }
            }
        }
        .padding(.vertical, 3)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("fleet-quota-card-\(reading.provider)")
    }

    private func quotaWindowBar(_ window: ProviderQuotaWindow) -> some View {
        let usedPct = window.effectiveUsedPercent ?? 0
        let remainingPct = window.effectiveRemainingPercent
        let barColor = utilizationColor(percent: usedPct, exhausted: window.exhausted)

        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(window.label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)

                Spacer(minLength: 4)

                if let remainingPct {
                    Text(L10n.t("\(Int(remainingPct.rounded()))% left", "剩余 \(Int(remainingPct.rounded()))%"))
                        .font(.caption2.monospacedDigit().weight(.bold))
                        .foregroundStyle(barColor)
                }

                if let countdown = formatResetCountdown(resetsAtMs: window.resetsAtMs, resetsAtIso: window.resetsAt) {
                    Text("· \(countdown)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NousTheme.inkTertiary)
                        .lineLimit(1)
                }
            }

            GeometryReader { geo in
                let ratio = min(1, max(0, usedPct / 100))
                let fillWidth = ratio > 0 ? max(6, geo.size.width * ratio) : 0
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(NousTheme.surfaceSubtle)
                        .frame(height: 6)
                    if fillWidth > 0 {
                        Capsule()
                            .fill(barColor)
                            .frame(width: min(geo.size.width, fillWidth), height: 6)
                    }
                }
            }
            .frame(height: 6)

            if let rem = window.remainingAmount, let lim = window.limitAmount, lim > 0 {
                let unit = window.unit ?? ""
                Text("\(formatCompactAmount(rem)) / \(formatCompactAmount(lim)) \(unit)".trimmingCharacters(in: .whitespaces))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(NousTheme.inkTertiary)
            }
        }
    }

    @ViewBuilder
    private func quotaStatusPill(_ reading: ProviderQuotaReading) -> some View {
        switch reading.status {
        case .ok:
            if reading.stale {
                pillBadge(L10n.t("Stale", "已缓存"), tint: NousTheme.warn)
            } else {
                pillBadge(L10n.t("Live", "正常"), tint: NousTheme.ok)
            }
        case .rateLimited:
            pillBadge(L10n.t("Rate Limited", "限流中"), tint: NousTheme.danger)
        case .authError:
            pillBadge(L10n.t("Auth Error", "鉴权失败"), tint: NousTheme.danger)
        case .passiveWaiting:
            pillBadge(L10n.t("Passive", "被动等待"), tint: NousTheme.inkSecondary)
        case .offline:
            pillBadge(L10n.t("Offline", "离线"), tint: NousTheme.inkTertiary)
        default:
            pillBadge(L10n.t("Unavailable", "暂不可用"), tint: NousTheme.inkSecondary)
        }
    }

    // MARK: - Cost Budgets

    private func spendSummaryTile(label: String, amountUsd: Double) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption2)
                .foregroundStyle(NousTheme.inkSecondary)
            Text(formatUsd(amountUsd))
                .font(.subheadline.monospacedDigit().weight(.bold))
                .foregroundStyle(NousTheme.inkPrimary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func costBudgetRow(_ budget: CostBudgetStatusItem) -> some View {
        let pct = budget.effectiveUtilizationPercent
        let color: Color = budget.hardLimitReached
            ? NousTheme.danger
            : (budget.softWarnReached ? NousTheme.warn : utilizationColor(percent: pct, exhausted: false))

        let scopeName: String = {
            if let lbl = budget.scopeLabel, !lbl.isEmpty { return lbl }
            switch budget.scopeType {
            case .global: return L10n.t("Global", "全局")
            case .bot: return budget.scopeId ?? L10n.t("Bot", "智能体")
            case .workstream: return budget.scopeId ?? L10n.t("Workstream", "工作流")
            case .unknown: return budget.scopeId ?? L10n.t("Budget", "预算")
            }
        }()

        let windowLabel = budget.window == .daily
            ? L10n.t("Daily", "每日")
            : L10n.t("Monthly", "每月")

        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .center, spacing: 6) {
                Text(scopeName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)

                Text(windowLabel)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(NousTheme.surfaceSubtle, in: Capsule())

                Spacer(minLength: 4)

                if budget.hardLimitReached {
                    pillBadge(
                        budget.action == .block ? L10n.t("Blocked", "已阻断") : L10n.t("Limit Hit", "已超限"),
                        tint: NousTheme.danger
                    )
                } else if budget.softWarnReached {
                    pillBadge(L10n.t("Warning", "预警"), tint: NousTheme.warn)
                }
            }

            HStack(spacing: 6) {
                Text(formatUsd(budget.currentSpendUsd))
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(color)

                if let limit = budget.effectiveLimitUsd {
                    Text("/ \(formatUsd(limit))")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(NousTheme.inkSecondary)
                }

                Spacer()

                Text("\(Int(min(999, pct).rounded()))%")
                    .font(.caption2.monospacedDigit().weight(.bold))
                    .foregroundStyle(color)
            }

            GeometryReader { geo in
                let ratio = min(1, max(0, pct / 100))
                let fillWidth = ratio > 0 ? max(6, geo.size.width * ratio) : 0
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(NousTheme.surfaceSubtle)
                        .frame(height: 6)
                    if fillWidth > 0 {
                        Capsule()
                            .fill(color)
                            .frame(width: min(geo.size.width, fillWidth), height: 6)
                    }
                }
            }
            .frame(height: 6)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("fleet-budget-row-\(budget.id)")
    }

    // MARK: - Outdated CLI Row & Update Controls

    private var adminScopeGuidanceRow: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "lock.shield.fill")
                .font(.subheadline)
                .foregroundStyle(NousTheme.warn)
                .padding(.top, 1)

            Text(L10n.t(
                "Admin device scope required — grant Admin scope to this device in Hub Settings or CLI",
                "需要管理员设备权限 — 请在 Hub 设置或 CLI 中为当前设备授予 Admin 权限"
            ))
            .font(.caption)
            .foregroundStyle(NousTheme.inkPrimary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("fleet-cli-admin-scope-hint")
    }

    private func cliUpdateFeedbackRow(_ feedback: CliUpdateFeedbackBanner) -> some View {
        let tint: Color
        let iconName: String
        switch feedback.tone {
        case .success:
            tint = NousTheme.ok
            iconName = "checkmark.circle.fill"
        case .warning:
            tint = NousTheme.warn
            iconName = "exclamationmark.triangle.fill"
        case .error:
            tint = NousTheme.danger
            iconName = "xmark.octagon.fill"
        case .info:
            tint = NousTheme.accent
            iconName = "info.circle.fill"
        }

        return HStack(alignment: .center, spacing: 8) {
            Image(systemName: iconName)
                .font(.subheadline)
                .foregroundStyle(tint)

            Text(feedback.message)
                .font(.caption.weight(.medium))
                .foregroundStyle(NousTheme.inkPrimary)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 4)

            Button {
                Haptics.light()
                cliFeedback = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Dismiss update notice", "关闭更新提示"))
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("fleet-cli-update-feedback")
    }

    private func outdatedCliRow(_ report: NodeCliVersionsReport) -> some View {
        let runnableEntries = report.runnableOutdatedEntries
        let targetNodeId = report.nodeId ?? report.id
        let isNodeBusy = isUpdatingNode(targetNodeId)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .center, spacing: 6) {
                Text(report.nodeName ?? report.nodeId ?? L10n.t("Node", "节点"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)

                pillBadge(
                    L10n.t("\(report.outdatedCount) outdated", "\(report.outdatedCount) 个待更新"),
                    tint: NousTheme.warn
                )

                Spacer(minLength: 4)

                if runnableEntries.count > 1, let nodeId = report.nodeId, !nodeId.isEmpty {
                    Button {
                        triggerNodeUpdateAll(report: report, nodeId: nodeId, entries: runnableEntries)
                    } label: {
                        HStack(spacing: 4) {
                            if isNodeBusy {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(NousTheme.accent)
                            }
                            Text(isNodeBusy ? L10n.t("Updating…", "更新中…") : L10n.t("Update All", "全部更新"))
                                .font(.caption2.weight(.semibold))
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(NousTheme.accentSoft, in: Capsule())
                        .overlay(Capsule().strokeBorder(NousTheme.accent.opacity(0.24), lineWidth: 0.75))
                        .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isAnyCliUpdateRunning)
                    .opacity(isAnyCliUpdateRunning && !isNodeBusy ? 0.5 : 1.0)
                    .accessibilityLabel(L10n.t(
                        "Update all CLIs on \(report.nodeName ?? nodeId)",
                        "全部更新 \(report.nodeName ?? nodeId) 上的 CLI"
                    ))
                    .accessibilityIdentifier("fleet-cli-node-update-all-\(report.id)")
                }
            }

            ForEach(report.outdatedEntries) { entry in
                let isEntryUpdating = isUpdatingSingle(nodeId: targetNodeId, cliId: entry.id)

                HStack(alignment: .center, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.displayName)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)

                        Text("\(entry.installedVersion ?? "?") → \(entry.latestVersion ?? "latest")")
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.warn)
                            .lineLimit(1)

                        if !entry.isUpdatableRemotely,
                           let note = entry.updatePlan?.note,
                           !note.isEmpty {
                            Text(note)
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkTertiary)
                                .lineLimit(2)
                        }
                    }

                    Spacer(minLength: 4)

                    if !entry.isUpdatableRemotely {
                        pillBadge(L10n.t("Manual", "手动"), tint: NousTheme.inkSecondary)
                    } else if let nodeId = report.nodeId, !nodeId.isEmpty {
                        Button {
                            triggerSingleCliUpdate(nodeId: nodeId, entry: entry)
                        } label: {
                            HStack(spacing: 4) {
                                if isEntryUpdating {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .tint(NousTheme.accent)
                                } else {
                                    Image(systemName: "arrow.up.circle")
                                        .font(.caption2.weight(.semibold))
                                }
                                Text(isEntryUpdating ? L10n.t("Updating…", "更新中…") : L10n.t("Update", "更新"))
                                    .font(.caption.weight(.semibold))
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(NousTheme.accentSoft, in: Capsule())
                            .overlay(Capsule().strokeBorder(NousTheme.accent.opacity(0.28), lineWidth: 0.75))
                            .frame(minWidth: 64, minHeight: 44, alignment: .trailing)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(isAnyCliUpdateRunning)
                        .opacity(isAnyCliUpdateRunning && !isEntryUpdating ? 0.5 : 1.0)
                        .accessibilityLabel(L10n.t("Update \(entry.displayName)", "更新 \(entry.displayName)"))
                        .accessibilityIdentifier("fleet-cli-update-\(report.id)-\(entry.id)")
                    }
                }
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("fleet-cli-outdated-\(report.id)")
    }

    // MARK: - CLI Update Actions & Feedback Formatting

    private func triggerSingleCliUpdate(nodeId: String, entry: CliVersionEntry) {
        guard !isAnyCliUpdateRunning else { return }
        Haptics.medium()
        activeCliUpdate = .single(nodeId: nodeId, cliId: entry.id)
        cliFeedback = nil

        Task {
            defer { activeCliUpdate = nil }
            do {
                let response = try await store.updateNodeCliVersions(
                    nodeId: nodeId,
                    providers: [entry.id]
                )
                applyCliUpdateFeedback(responses: [response], displayNames: [entry.id: entry.displayName])
                await onRefreshCliVersions()
            } catch CliUpdateError.biometricCancelled {
                Haptics.warning()
                cliFeedback = CliUpdateFeedbackBanner(
                    tone: .info,
                    message: L10n.t("Update cancelled.", "已取消更新。")
                )
            } catch {
                Haptics.error()
                cliFeedback = CliUpdateFeedbackBanner(
                    tone: .error,
                    message: error.localizedDescription
                )
            }
        }
    }

    private func triggerNodeUpdateAll(
        report: NodeCliVersionsReport,
        nodeId: String,
        entries: [CliVersionEntry]
    ) {
        guard !isAnyCliUpdateRunning, !entries.isEmpty else { return }
        Haptics.medium()
        activeCliUpdate = .node(nodeId: nodeId)
        cliFeedback = nil

        let displayNames = Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0.displayName) })
        let providerIds = entries.map(\.id)

        Task {
            defer { activeCliUpdate = nil }
            do {
                let response = try await store.updateNodeCliVersions(
                    nodeId: nodeId,
                    providers: providerIds
                )
                applyCliUpdateFeedback(responses: [response], displayNames: displayNames)
                await onRefreshCliVersions()
            } catch CliUpdateError.biometricCancelled {
                Haptics.warning()
                cliFeedback = CliUpdateFeedbackBanner(
                    tone: .info,
                    message: L10n.t("Update cancelled.", "已取消更新。")
                )
            } catch {
                Haptics.error()
                cliFeedback = CliUpdateFeedbackBanner(
                    tone: .error,
                    message: error.localizedDescription
                )
            }
        }
    }

    private func triggerFleetUpdateAll() {
        let targets = runnableFleetTargets
        guard !isAnyCliUpdateRunning, !targets.isEmpty else { return }
        Haptics.medium()
        activeCliUpdate = .allFleet
        cliFeedback = nil

        var displayNames: [String: String] = [:]
        for report in outdatedCliNodes {
            for entry in report.runnableOutdatedEntries {
                displayNames[entry.id] = entry.displayName
            }
        }

        Task {
            defer { activeCliUpdate = nil }
            do {
                let responses = try await store.updateFleetCliVersions(targets: targets)
                applyCliUpdateFeedback(responses: responses, displayNames: displayNames)
                await onRefreshCliVersions()
            } catch CliUpdateError.biometricCancelled {
                Haptics.warning()
                cliFeedback = CliUpdateFeedbackBanner(
                    tone: .info,
                    message: L10n.t("Update cancelled.", "已取消更新。")
                )
            } catch {
                Haptics.error()
                cliFeedback = CliUpdateFeedbackBanner(
                    tone: .error,
                    message: error.localizedDescription
                )
            }
        }
    }

    private func applyCliUpdateFeedback(
        responses: [CliUpdateResponse],
        displayNames: [String: String]
    ) {
        let allItems = responses.flatMap(\.items)
        let totalSucceeded = responses.reduce(0) { $0 + $1.succeededCount }
        let totalFailed = responses.reduce(0) { $0 + $1.failedCount }
        let hasForbidden = responses.contains(where: \.hasForbiddenScope)
        let hasOffline = responses.contains(where: \.hasNodeOffline)
        let busyClis = responses.flatMap(\.busyProviders)
        let inProgressClis = responses.flatMap(\.inProgressProviders)

        if hasForbidden {
            Haptics.warning()
            cliFeedback = CliUpdateFeedbackBanner(
                tone: .warning,
                message: L10n.t(
                    "Admin device scope required — grant Admin scope to this device in Hub Settings or CLI",
                    "需要管理员设备权限 — 请在 Hub 设置或 CLI 中为当前设备授予 Admin 权限"
                )
            )
            return
        }

        if totalFailed == 0 && totalSucceeded > 0 {
            Haptics.success()
            if totalSucceeded == 1, case .updated(let result) = allItems.first {
                let name = displayNames[result.cli] ?? result.cli
                if let prev = result.previousVersion, let next = result.newVersion, !next.isEmpty {
                    cliFeedback = CliUpdateFeedbackBanner(
                        tone: .success,
                        message: L10n.t("Updated \(name) (\(prev) → \(next)).", "已更新 \(name)（\(prev) → \(next)）。")
                    )
                } else {
                    cliFeedback = CliUpdateFeedbackBanner(
                        tone: .success,
                        message: L10n.t("Updated \(name) successfully.", "已成功更新 \(name)。")
                    )
                }
            } else {
                cliFeedback = CliUpdateFeedbackBanner(
                    tone: .success,
                    message: L10n.t(
                        "Updated \(totalSucceeded) CLI(s) successfully.",
                        "已成功更新 \(totalSucceeded) 个 CLI。"
                    )
                )
            }
            return
        }

        if !busyClis.isEmpty {
            Haptics.warning()
            let names = busyClis.map { displayNames[$0] ?? $0 }.joined(separator: ", ")
            if totalSucceeded > 0 {
                cliFeedback = CliUpdateFeedbackBanner(
                    tone: .warning,
                    message: L10n.t(
                        "Updated \(totalSucceeded) CLI(s); an active session is using \(names). Retry once idle.",
                        "已更新 \(totalSucceeded) 个 CLI；当前有活跃会话正在使用 \(names)，请等待空闲后重试。"
                    )
                )
            } else {
                cliFeedback = CliUpdateFeedbackBanner(
                    tone: .warning,
                    message: L10n.t(
                        "An active session is using \(names). Wait for the session to finish and retry.",
                        "当前有活跃会话正在使用 \(names)，请等待会话结束后重试。"
                    )
                )
            }
            return
        }

        if !inProgressClis.isEmpty {
            Haptics.warning()
            let names = inProgressClis.map { displayNames[$0] ?? $0 }.joined(separator: ", ")
            cliFeedback = CliUpdateFeedbackBanner(
                tone: .info,
                message: L10n.t(
                    "Update for \(names) is already in progress on the node.",
                    "节点上正在更新 \(names)，请稍候。"
                )
            )
            return
        }

        if hasOffline {
            Haptics.error()
            cliFeedback = CliUpdateFeedbackBanner(
                tone: .error,
                message: responses.compactMap(\.firstErrorMessage).first
                    ?? L10n.t("Target node is offline.", "目标节点当前离线。")
            )
            return
        }

        Haptics.error()
        let firstErr = responses.compactMap(\.firstErrorMessage).first
            ?? L10n.t("CLI update failed.", "CLI 更新失败。")
        if totalSucceeded > 0 {
            cliFeedback = CliUpdateFeedbackBanner(
                tone: .warning,
                message: L10n.t(
                    "Updated \(totalSucceeded) CLI(s); \(totalFailed) failed: \(firstErr)",
                    "已更新 \(totalSucceeded) 个 CLI，\(totalFailed) 个失败：\(firstErr)"
                )
            )
        } else {
            cliFeedback = CliUpdateFeedbackBanner(
                tone: .error,
                message: firstErr
            )
        }
    }

    // MARK: - Helpers

    private func pillBadge(_ text: String, tint: Color) -> some View {
        Text(text)
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(tint.opacity(0.14), in: Capsule())
            .fixedSize(horizontal: true, vertical: false)
    }

    /// Green/Teal < 70%, Amber 70–90%, Crimson >= 90%.
    private func utilizationColor(percent: Double, exhausted: Bool) -> Color {
        if exhausted || percent >= 90 {
            return NousTheme.danger
        }
        if percent >= 70 {
            return NousTheme.warn
        }
        return NousTheme.ok
    }

    private func formatUsd(_ value: Double) -> String {
        if value < 0.01 && value > 0 {
            return String(format: "$%.4f", value)
        }
        return String(format: "$%.2f", value)
    }

    private func formatCompactAmount(_ value: Double) -> String {
        if value.rounded() == value {
            return String(format: "%.0f", value)
        }
        return String(format: "%.2f", value)
    }

    @MainActor
    private static let iso8601Formatter: ISO8601DateFormatter = {
        ISO8601DateFormatter()
    }()

    @MainActor
    private static let iso8601FractionalFormatter: ISO8601DateFormatter = {
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fmt
    }()

    private func formatResetCountdown(resetsAtMs: Int64?, resetsAtIso: String?) -> String? {
        let targetMs: Int64?
        if let ms = resetsAtMs, ms > 0 {
            targetMs = ms
        } else if let iso = resetsAtIso, !iso.isEmpty,
                  let date = Self.iso8601Formatter.date(from: iso) ?? Self.iso8601FractionalFormatter.date(from: iso) {
            targetMs = Int64(date.timeIntervalSince1970 * 1000)
        } else {
            targetMs = nil
        }
        guard let targetMs else { return nil }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let remainingSec = Int((targetMs - nowMs) / 1000)
        guard remainingSec > 0 else {
            return L10n.t("resets soon", "即将重置")
        }
        let days = remainingSec / 86_400
        let hours = (remainingSec % 86_400) / 3_600
        let mins = (remainingSec % 3_600) / 60
        if days > 0 {
            return L10n.t("resets \(days)d \(hours)h", "\(days)天\(hours)小时后重置")
        }
        if hours > 0 {
            return L10n.t("resets \(hours)h \(mins)m", "\(hours)小时\(mins)分后重置")
        }
        return L10n.t("resets \(max(1, mins))m", "\(max(1, mins))分钟后重置")
    }
}
