import NousCore
import SwiftUI

/// Fleet Provider Plan Quota, Active Cost Budgets & Outdated CLI Versions Glance.
/// Embedded cleanly inside `FleetView`'s `List` and degrades silently on older Hubs (404).
struct FleetQuotaSectionView: View {
    @Bindable var store: MultiHubStore
    var refreshToken: Int = 0

    @State private var glance = FleetQuotaGlanceSnapshot()
    @State private var isLoading = false
    @State private var isRefreshingQuota = false

    private var readings: [ProviderQuotaReading] {
        glance.quota?.readings ?? []
    }

    private var activeBudgets: [CostBudgetStatusItem] {
        (glance.budgets?.budgets ?? []).filter(\.enabled)
    }

    private var outdatedCliNodes: [NodeCliVersionsReport] {
        (glance.cliVersions?.nodes ?? []).filter { $0.outdatedCount > 0 }
    }

    var body: some View {
        Group {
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
                        Spacer()
                        Button {
                            guard !isRefreshingQuota else { return }
                            Haptics.light()
                            Task { await triggerQuotaRefresh() }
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
                .accessibilityIdentifier("fleet-quota-section")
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
                }
                .accessibilityIdentifier("fleet-budgets-section")
            }

            // 3. Outdated CLI Versions Glance
            if !outdatedCliNodes.isEmpty {
                Section {
                    ForEach(outdatedCliNodes) { report in
                        outdatedCliRow(report)
                            .listRowBackground(NousTheme.cardBackground)
                    }
                } header: {
                    let total = glance.cliVersions?.totalOutdated ?? outdatedCliNodes.reduce(0) { $0 + $1.outdatedCount }
                    Label(
                        L10n.t("CLI Updates Available (\(total))", "可更新 CLI (\(total))"),
                        systemImage: "arrow.up.circle.fill"
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.warn)
                }
                .accessibilityIdentifier("fleet-cli-outdated-section")
            }
        }
        .task(id: "\(store.activeHubId ?? ""):\(refreshToken)") {
            await loadGlance(refreshCli: refreshToken > 0)
        }
    }

    // MARK: - Provider Quota Card

    private func quotaReadingCard(_ reading: ProviderQuotaReading) -> some View {
        let windows = reading.displayWindows

        return VStack(alignment: .leading, spacing: 9) {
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
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(windows) { window in
                        quotaWindowBar(window)
                    }
                }
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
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
        .padding(.vertical, 8)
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

        return VStack(alignment: .leading, spacing: 6) {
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
        .padding(.vertical, 3)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("fleet-budget-row-\(budget.id)")
    }

    // MARK: - Outdated CLI Row

    private func outdatedCliRow(_ report: NodeCliVersionsReport) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(report.nodeName ?? report.nodeId ?? L10n.t("Node", "节点"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                pillBadge(
                    L10n.t("\(report.outdatedCount) outdated", "\(report.outdatedCount) 个待更新"),
                    tint: NousTheme.warn
                )
            }

            ForEach(report.outdatedEntries) { entry in
                HStack(spacing: 6) {
                    Text(entry.displayName)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Spacer(minLength: 4)
                    Text("\(entry.installedVersion ?? "?") → \(entry.latestVersion ?? "latest")")
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.warn)
                        .lineLimit(1)
                }
            }
        }
        .padding(.vertical, 3)
        .accessibilityIdentifier("fleet-cli-outdated-\(report.id)")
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

    private func formatResetCountdown(resetsAtMs: Int64?, resetsAtIso: String?) -> String? {
        let targetMs: Int64?
        if let ms = resetsAtMs, ms > 0 {
            targetMs = ms
        } else if let iso = resetsAtIso, !iso.isEmpty, let date = ISO8601DateFormatter().date(from: iso) {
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

    private func loadGlance(refreshCli: Bool) async {
        guard !isLoading else { return }
        isLoading = true
        let fetched = await store.fetchFleetQuotaGlance(refreshCli: refreshCli)
        glance = fetched
        isLoading = false
    }

    private func triggerQuotaRefresh() async {
        isRefreshingQuota = true
        if let updated = await store.refreshFleetProviderQuota() {
            glance = FleetQuotaGlanceSnapshot(
                quota: updated,
                budgets: glance.budgets,
                cliVersions: glance.cliVersions
            )
            Haptics.success()
        }
        isRefreshingQuota = false
    }
}
