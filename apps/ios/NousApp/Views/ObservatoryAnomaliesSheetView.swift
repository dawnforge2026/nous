import NousCore
import SwiftUI

// MARK: - Compact Fleet Observatory & Anomalies Summary Card

struct FleetObservatorySummaryCard: View {
    @Bindable var store: MultiHubStore
    let onTap: () -> Void

    private var openCritical: Int {
        store.anomalySummary?.openCriticalCount
            ?? store.anomalies.filter { $0.status == .open && $0.severity == .critical }.count
    }

    private var openWarning: Int {
        store.anomalySummary?.openWarningCount
            ?? store.anomalies.filter { $0.status == .open && $0.severity == .warning }.count
    }

    private var openTotal: Int {
        store.anomalySummary?.open
            ?? store.anomalies.filter { $0.status == .open }.count
    }

    var body: some View {
        Button {
            Haptics.light()
            onTap()
        } label: {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center, spacing: 8) {
                    Image(systemName: "waveform.path.ecg.rectangle")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .frame(width: 26, height: 26)
                        .background(NousTheme.accentSoft, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

                    VStack(alignment: .leading, spacing: 1) {
                        Text(L10n.t("Observatory & Anomalies", "观测台与异常分诊"))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Text(subtitleText)
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 4)

                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }

                HStack(spacing: 8) {
                    if let overview = store.observatoryOverview {
                        glancePill(
                            icon: "dollarsign.circle",
                            text: "\(overview.formattedEstimatedCost) · \(store.observatoryRange.rawValue)",
                            tint: NousTheme.accent
                        )
                        glancePill(
                            icon: "bolt.shield",
                            text: L10n.t("\(overview.tokens.cacheHitPercent)% cache", "\(overview.tokens.cacheHitPercent)% 命中"),
                            tint: NousTheme.ok
                        )
                    } else if store.observatoryUnsupportedByHub {
                        glancePill(
                            icon: "info.circle",
                            text: L10n.t("Hub upgrade required", "需升级 Hub"),
                            tint: NousTheme.inkSecondary
                        )
                    } else {
                        glancePill(
                            icon: "chart.bar",
                            text: L10n.t("Tap to inspect", "点击查看"),
                            tint: NousTheme.inkSecondary
                        )
                    }

                    Spacer(minLength: 4)

                    if openCritical > 0 {
                        anomalyCountBadge(
                            count: openCritical,
                            label: L10n.t("Crit", "严重"),
                            fill: NousTheme.dangerButtonFill
                        )
                    }
                    if openWarning > 0 {
                        anomalyCountBadge(
                            count: openWarning,
                            label: L10n.t("Warn", "告警"),
                            fill: NousTheme.warnButtonBg
                        )
                    }
                    if openCritical == 0 && openWarning == 0 && openTotal == 0 {
                        Text(L10n.t("All Clear", "无异常"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.ok)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(NousTheme.ok.opacity(0.14), in: Capsule())
                    }
                }
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilitySummaryLabel)
        .accessibilityIdentifier("fleet-observatory-card")
    }

    private var subtitleText: String {
        if let overview = store.observatoryOverview {
            let tok = ObservatoryOverview.formatCompactTokens(overview.tokens.totalTokens)
            return L10n.t(
                "\(tok) tokens · \(overview.activeTurnsCount) active · \(overview.failedTurnsCount) failed",
                "\(tok) tokens · \(overview.activeTurnsCount) 运行中 · \(overview.failedTurnsCount) 失败"
            )
        }
        return L10n.t("Token spend, cache hit & anomaly triage", "Token 消耗、缓存命中与异常分诊")
    }

    private var accessibilitySummaryLabel: String {
        let spend = store.observatoryOverview?.formattedEstimatedCost ?? L10n.t("no data", "无数据")
        return L10n.t(
            "Observatory and Anomalies. Spend \(spend), \(openCritical) critical, \(openWarning) warning open.",
            "观测台与异常分诊。预估消耗 \(spend)，\(openCritical) 个严重异常，\(openWarning) 个警告异常。"
        )
    }

    private func glancePill(icon: String, text: String, tint: Color) -> some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.caption2.weight(.semibold))
            Text(text)
                .font(.caption2.monospacedDigit().weight(.medium))
                .lineLimit(1)
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(NousTheme.surfaceElevated, in: Capsule())
    }

    private func anomalyCountBadge(count: Int, label: String, fill: Color) -> some View {
        Text("\(count) \(label)")
            .font(.caption2.monospacedDigit().weight(.bold))
            .foregroundStyle(.white)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(fill, in: Capsule())
    }
}

// MARK: - Observatory & Anomalies Full Triage Sheet

private enum AnomalyStatusFilter: String, CaseIterable, Identifiable {
    case open
    case resolved
    case all

    var id: String { rawValue }

    @MainActor var label: String {
        switch self {
        case .open: return L10n.t("Open", "待处理")
        case .resolved: return L10n.t("Resolved", "已解决")
        case .all: return L10n.t("All", "全部")
        }
    }

    func matches(_ status: AgentAnomalyStatus) -> Bool {
        switch self {
        case .open:
            return status == .open || status == .acknowledged
        case .resolved:
            return status == .resolved || status == .dismissed
        case .all:
            return true
        }
    }
}

private enum AnomalySeverityFilter: String, CaseIterable, Identifiable {
    case all
    case critical
    case warning
    case info

    var id: String { rawValue }

    @MainActor var label: String {
        switch self {
        case .all: return L10n.t("All", "全部")
        case .critical: return L10n.t("Critical", "严重")
        case .warning: return L10n.t("Warning", "告警")
        case .info: return L10n.t("Info", "提示")
        }
    }

    var severity: AgentAnomalySeverity? {
        switch self {
        case .all: return nil
        case .critical: return .critical
        case .warning: return .warning
        case .info: return .info
        }
    }
}

struct ObservatoryAnomaliesSheetView: View {
    @Bindable var store: MultiHubStore
    var onJumpToSession: ((String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss

    @State private var selectedRange: ObservatoryRange = .h24
    @State private var statusFilter: AnomalyStatusFilter = .open
    @State private var severityFilter: AnomalySeverityFilter = .all
    @State private var isLoading = false
    @State private var isScanning = false
    @State private var scanBannerText: String? = nil
    @State private var updatingAnomalyIds: Set<String> = []

    private var filteredAnomalies: [AgentAnomalyRecord] {
        store.anomalies
            .filter { item in
                let statusMatches = statusFilter.matches(item.status)
                let severityMatches = severityFilter.severity == nil || item.severity == severityFilter.severity
                return statusMatches && severityMatches
            }
            .sorted { lhs, rhs in
                if lhs.severity.sortRank != rhs.severity.sortRank {
                    return lhs.severity.sortRank < rhs.severity.sortRank
                }
                return (lhs.lastSeenAt ?? 0) > (rhs.lastSeenAt ?? 0)
            }
    }

    var body: some View {
        NavigationStack {
            List {
                // 1. Time Range, Scan Now & KPI Summary
                Section {
                    VStack(alignment: .leading, spacing: 12) {
                        rangeAndScanHeader

                        if store.observatoryUnsupportedByHub && store.anomaliesUnsupportedByHub {
                            unsupportedBanner
                        } else {
                            kpiSummaryGrid
                        }

                        if let banner = scanBannerText {
                            HStack(spacing: 8) {
                                Image(systemName: "checkmark.circle.fill")
                                    .foregroundStyle(NousTheme.ok)
                                Text(banner)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Spacer()
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                            .calmCard(cornerRadius: NousTheme.radiusMedium, fill: NousTheme.cardBackground, border: NousTheme.ok.opacity(0.32))
                            .accessibilityIdentifier("observatory-scan-banner")
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                }

                // 2. Anomalies List with Segmented Status Picker, Severity Menu & Native Swipe-to-Resolve/Dismiss
                if !(store.observatoryUnsupportedByHub && store.anomaliesUnsupportedByHub) {
                    Section {
                        // Single Segmented Status Picker (Open | Resolved | All) + Trailing Severity Filter Menu
                        HStack(spacing: 8) {
                            Picker(L10n.t("Status", "状态"), selection: $statusFilter) {
                                ForEach(AnomalyStatusFilter.allCases) { filter in
                                    Text(filter.label).tag(filter)
                                }
                            }
                            .pickerStyle(.segmented)
                            .accessibilityIdentifier("observatory-status-picker")

                            Menu {
                                ForEach(AnomalySeverityFilter.allCases) { filter in
                                    Button {
                                        Haptics.selection()
                                        severityFilter = filter
                                    } label: {
                                        HStack {
                                            Text(filter.label)
                                            if severityFilter == filter {
                                                Image(systemName: "checkmark")
                                            }
                                        }
                                    }
                                    .accessibilityIdentifier("observatory-severity-filter-\(filter.rawValue)")
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: severityFilter == .all ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
                                        .font(.caption.weight(.semibold))
                                    Text(severityFilter == .all ? L10n.t("Severity", "级别") : severityFilter.label)
                                        .font(.caption.weight(.semibold))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(severityFilter == .all ? NousTheme.inkSecondary : severityTint(severityFilter.severity))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(
                                    severityFilter == .all ? NousTheme.cardBackground : severityTint(severityFilter.severity).opacity(0.14),
                                    in: Capsule()
                                )
                                .overlay(
                                    Capsule().strokeBorder(
                                        severityFilter == .all ? NousTheme.hairline : severityTint(severityFilter.severity).opacity(0.4),
                                        lineWidth: 1
                                    )
                                )
                            }
                            .accessibilityIdentifier("observatory-severity-menu")
                        }
                        .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 8, trailing: 0))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)

                        if isLoading && store.anomalies.isEmpty {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text(L10n.t("Loading observatory telemetry…", "正在加载观测指标…"))
                                    .font(.footnote)
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 24)
                            .listRowBackground(NousTheme.cardBackground)
                        } else if filteredAnomalies.isEmpty {
                            emptyAnomaliesCard
                                .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                        } else {
                            ForEach(filteredAnomalies) { anomaly in
                                anomalyCard(anomaly)
                                    .listRowInsets(EdgeInsets(top: 5, leading: 0, bottom: 5, trailing: 0))
                                    .listRowBackground(Color.clear)
                                    .listRowSeparator(.hidden)
                                    .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                        if anomaly.status == .open || anomaly.status == .acknowledged {
                                            Button {
                                                Task { await triage(anomaly, to: .resolved) }
                                            } label: {
                                                Label(L10n.t("Resolve", "解决"), systemImage: "checkmark.circle.fill")
                                            }
                                            .tint(NousTheme.ok)
                                        }
                                    }
                                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                        if anomaly.status == .open || anomaly.status == .acknowledged {
                                            Button(role: .destructive) {
                                                Task { await triage(anomaly, to: .dismissed) }
                                            } label: {
                                                Label(L10n.t("Dismiss", "忽略"), systemImage: "xmark.circle")
                                            }
                                            .tint(NousTheme.inkSecondary)
                                        }
                                        if anomaly.status == .open {
                                            Button {
                                                Task { await triage(anomaly, to: .acknowledged) }
                                            } label: {
                                                Label(L10n.t("Ack", "确认"), systemImage: "hand.thumbsup")
                                            }
                                            .tint(NousTheme.accent)
                                        }
                                    }
                            }
                        }
                    } header: {
                        anomalySectionHeader
                            .textCase(nil)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .nousGroupedFormStyle()
            .navigationTitle(L10n.t("Observatory & Anomalies", "观测台与异常分诊"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("observatory-done-button")
                }
            }
            .refreshable {
                await reloadAll(range: selectedRange)
            }
            .task {
                selectedRange = store.observatoryRange
                await reloadAll(range: selectedRange)
            }
            .onChange(of: selectedRange) { _, nextRange in
                Haptics.selection()
                Task {
                    await store.fetchObservatoryOverview(range: nextRange)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("observatory-anomalies-sheet")
        }
    }

    // MARK: - Range Switcher & Scan CTA

    private var rangeAndScanHeader: some View {
        HStack(spacing: 12) {
            Picker(L10n.t("Time Range", "时间范围"), selection: $selectedRange) {
                Text("24h").tag(ObservatoryRange.h24)
                Text("7d").tag(ObservatoryRange.d7)
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("observatory-range-picker")

            Button {
                guard !isScanning else { return }
                Haptics.medium()
                Task { await runAnomalyScan() }
            } label: {
                HStack(spacing: 6) {
                    if isScanning {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(NousTheme.primaryButtonFg)
                    } else {
                        Image(systemName: "radar")
                            .font(.caption.weight(.semibold))
                    }
                    Text(isScanning ? L10n.t("Scanning…", "扫描中…") : L10n.t("Scan Now", "立即扫描"))
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(NousTheme.primaryButtonFg)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(NousTheme.primaryButtonBg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(CalmPressButtonStyle())
            .disabled(isScanning || store.anomaliesUnsupportedByHub)
            .accessibilityLabel(L10n.t("Run anomaly scan now", "立即运行异常扫描"))
            .accessibilityIdentifier("observatory-scan-button")
        }
    }

    // MARK: - KPI Summary Strip

    private var kpiSummaryGrid: some View {
        let overview = store.observatoryOverview
        let tokensText = overview.map { ObservatoryOverview.formatCompactTokens($0.tokens.totalTokens) } ?? "—"
        let cacheText = overview.map { "\($0.tokens.cacheHitPercent)%" } ?? "—"
        let costText = overview?.formattedEstimatedCost ?? "—"
        let turnsText = overview.map { "\($0.activeTurnsCount) / \($0.failedTurnsCount)" } ?? "—"

        return LazyVGrid(
            columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)],
            spacing: 10
        ) {
            kpiCard(
                title: L10n.t("Total Tokens", "总 Token"),
                value: tokensText,
                icon: "cpu",
                tint: NousTheme.accent,
                identifier: "observatory-kpi-tokens"
            )
            kpiCard(
                title: L10n.t("Cache Hit", "缓存命中率"),
                value: cacheText,
                icon: "bolt.shield.fill",
                tint: NousTheme.ok,
                identifier: "observatory-kpi-cache"
            )
            kpiCard(
                title: L10n.t("Est. Cost", "预估费用"),
                value: costText,
                icon: "dollarsign.circle.fill",
                tint: NousTheme.delegation,
                identifier: "observatory-kpi-cost"
            )
            kpiCard(
                title: L10n.t("Active / Failed", "运行 / 失败"),
                value: turnsText,
                icon: "activity",
                tint: (overview?.failedTurnsCount ?? 0) > 0 ? NousTheme.warn : NousTheme.inkSecondary,
                identifier: "observatory-kpi-turns"
            )
        }
    }

    private func kpiCard(
        title: String,
        value: String,
        icon: String,
        tint: Color,
        identifier: String
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(tint)
                Text(title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(1)
            }
            Text(value)
                .font(.title3.monospacedDigit().weight(.bold))
                .foregroundStyle(NousTheme.inkPrimary)
                .minimumScaleFactor(0.8)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .calmCard(cornerRadius: NousTheme.radiusMedium)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Filters

    private var anomalySectionHeader: some View {
        HStack {
            Text(L10n.t(
                "Anomalies (\(filteredAnomalies.count))",
                "异常事件 (\(filteredAnomalies.count))"
            ))
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(NousTheme.inkPrimary)
            Spacer()
            if let summary = store.anomalySummary {
                Text(L10n.t("\(summary.open) open", "\(summary.open) 个待处理"))
                    .font(.caption.monospacedDigit().weight(.medium))
                    .foregroundStyle(summary.open > 0 ? NousTheme.warn : NousTheme.ok)
            }
        }
        .padding(.top, 2)
    }

    // MARK: - Anomaly Card

    private func anomalyCard(_ anomaly: AgentAnomalyRecord) -> some View {
        let tint = severityTint(anomaly.severity)
        let isUpdating = updatingAnomalyIds.contains(anomaly.id)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 6) {
                Text(severityLabel(anomaly.severity))
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(severityBadgeFill(anomaly.severity), in: Capsule())

                Text(anomalyKindLabel(anomaly.kind))
                    .font(.caption2.monospaced().weight(.medium))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(1)

                Spacer(minLength: 4)

                if anomaly.occurrenceCount > 1 {
                    Text("×\(anomaly.occurrenceCount)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(tint)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(tint.opacity(0.14), in: Capsule())
                }

                Text(statusLabel(anomaly.status))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(statusColor(anomaly.status))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(statusColor(anomaly.status).opacity(0.14), in: Capsule())
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(anomaly.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)

                if !anomaly.summary.isEmpty {
                    Text(anomaly.summary)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            HStack(spacing: 8) {
                if let botLabel = anomaly.botName ?? anomaly.botSlug ?? anomaly.botId {
                    Label(botLabel, systemImage: "cpu")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                        .lineLimit(1)
                }
                if let lastSeen = anomaly.lastSeenAt, lastSeen > 0 {
                    Text("·")
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(L10n.relativeTime(fromMs: lastSeen))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                }
                Spacer()
            }

            // Action Row: Jump to Session + 1-Tap Acknowledge / Resolve / Dismiss
            HStack(spacing: 8) {
                if let sid = anomaly.navigableSessionId {
                    Button {
                        Haptics.light()
                        dismiss()
                        if let onJumpToSession {
                            onJumpToSession(sid)
                        } else {
                            store.selectedTab = .sessions
                            store.selectedSessionId = sid
                            Task { await store.openSession(sid) }
                        }
                    } label: {
                        Label(L10n.t("Session", "查看会话"), systemImage: "arrow.up.right.square")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityIdentifier("observatory-jump-session-\(anomaly.id)")
                }

                Spacer(minLength: 4)

                if anomaly.status == .open {
                    triageButton(
                        title: L10n.t("Ack", "确认"),
                        tint: NousTheme.accent,
                        disabled: isUpdating,
                        identifier: "observatory-ack-\(anomaly.id)"
                    ) {
                        await triage(anomaly, to: .acknowledged)
                    }
                }

                if anomaly.status == .open || anomaly.status == .acknowledged {
                    triageButton(
                        title: L10n.t("Resolve", "解决"),
                        tint: NousTheme.ok,
                        disabled: isUpdating,
                        identifier: "observatory-resolve-\(anomaly.id)"
                    ) {
                        await triage(anomaly, to: .resolved)
                    }

                    triageButton(
                        title: L10n.t("Dismiss", "忽略"),
                        tint: NousTheme.inkSecondary,
                        disabled: isUpdating,
                        identifier: "observatory-dismiss-\(anomaly.id)"
                    ) {
                        await triage(anomaly, to: .dismissed)
                    }
                }
            }
        }
        .padding(14)
        .calmCard(
            cornerRadius: NousTheme.radiusLarge,
            fill: NousTheme.cardBackground,
            border: anomaly.status == .open && anomaly.severity == .critical
                ? NousTheme.danger.opacity(0.42)
                : NousTheme.hairline
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("observatory-anomaly-card-\(anomaly.id)")
    }

    private func triageButton(
        title: String,
        tint: Color,
        disabled: Bool,
        identifier: String,
        action: @escaping () async -> Void
    ) -> some View {
        Button {
            Task { await action() }
        } label: {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(tint.opacity(0.13), in: Capsule())
        }
        .buttonStyle(CalmPressButtonStyle())
        .disabled(disabled)
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Empty & Unsupported States

    private var emptyAnomaliesCard: some View {
        VStack(spacing: 8) {
            Image(systemName: "checkmark.seal.fill")
                .font(.title2)
                .foregroundStyle(NousTheme.ok)
            Text(L10n.t("No matching anomalies", "当前筛选条件下无异常事件"))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
            Text(L10n.t(
                "Tap Scan Now to inspect recent sessions for error loops, cache collapses, or stalled runs.",
                "点击“立即扫描”可检查近期会话中的工具报错循环、缓存坍塌或卡死任务。"
            ))
            .font(.caption)
            .foregroundStyle(NousTheme.inkSecondary)
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(24)
        .calmCard(cornerRadius: NousTheme.radiusLarge)
        .accessibilityIdentifier("observatory-empty-state")
    }

    private var unsupportedBanner: some View {
        VStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.title2)
                .foregroundStyle(NousTheme.warn)
            Text(L10n.t("Observatory Not Supported on This Hub", "当前 Hub 版本不支持观测台接口"))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
            Text(L10n.t(
                "This Hub returned HTTP 404 for Observatory endpoints. Upgrade your Nous Hub to enable spend metrics and anomaly triage.",
                "该 Hub 对观测台接口返回 HTTP 404。升级 Nous Hub 即可启用费用观测与异常分诊。"
            ))
            .font(.caption)
            .foregroundStyle(NousTheme.inkSecondary)
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(24)
        .calmCard(cornerRadius: NousTheme.radiusLarge)
        .accessibilityIdentifier("observatory-unsupported-banner")
    }

    // MARK: - Actions & Formatters

    private func reloadAll(range: ObservatoryRange) async {
        isLoading = true
        defer { isLoading = false }
        async let obsTask: ObservatoryOverview? = store.fetchObservatoryOverview(range: range)
        async let anomTask: [AgentAnomalyRecord] = store.fetchAnomalies(status: "all")
        _ = await (obsTask, anomTask)
    }

    private func runAnomalyScan() async {
        isScanning = true
        defer { isScanning = false }
        if let result = await store.triggerAnomalyScan() {
            Haptics.success()
            scanBannerText = L10n.t(
                "Scanned \(result.scannedSessions) sessions · \(result.summary.open) open",
                "已扫描 \(result.scannedSessions) 个会话 · \(result.summary.open) 个待处理"
            )
        } else {
            Haptics.warning()
        }
    }

    private func triage(_ anomaly: AgentAnomalyRecord, to status: AgentAnomalyStatus) async {
        updatingAnomalyIds.insert(anomaly.id)
        defer { updatingAnomalyIds.remove(anomaly.id) }
        Haptics.medium()
        let ok = await store.updateAnomalyStatus(id: anomaly.id, status: status)
        if ok {
            Haptics.success()
        } else {
            Haptics.error()
        }
    }

    private func severityTint(_ severity: AgentAnomalySeverity?) -> Color {
        guard let severity else { return NousTheme.accent }
        switch severity {
        case .critical: return NousTheme.danger
        case .warning: return NousTheme.warn
        case .info: return NousTheme.wakeup
        case .unknown: return NousTheme.inkSecondary
        }
    }

    private func severityBadgeFill(_ severity: AgentAnomalySeverity) -> Color {
        switch severity {
        case .critical: return NousTheme.dangerButtonFill
        case .warning: return NousTheme.warnButtonBg
        case .info: return NousTheme.primaryButtonBg
        case .unknown: return NousTheme.inkSecondary
        }
    }

    private func severityLabel(_ severity: AgentAnomalySeverity) -> String {
        switch severity {
        case .critical: return L10n.t("Critical", "严重")
        case .warning: return L10n.t("Warning", "告警")
        case .info: return L10n.t("Info", "提示")
        case .unknown(let raw): return raw
        }
    }

    private func statusLabel(_ status: AgentAnomalyStatus) -> String {
        switch status {
        case .open: return L10n.t("Open", "待处理")
        case .acknowledged: return L10n.t("Acknowledged", "已确认")
        case .resolved: return L10n.t("Resolved", "已解决")
        case .dismissed: return L10n.t("Dismissed", "已忽略")
        case .unknown(let raw): return raw
        }
    }

    private func statusColor(_ status: AgentAnomalyStatus) -> Color {
        switch status {
        case .open: return NousTheme.warn
        case .acknowledged: return NousTheme.accent
        case .resolved: return NousTheme.ok
        case .dismissed, .unknown: return NousTheme.inkSecondary
        }
    }

    private func anomalyKindLabel(_ kind: AgentAnomalyKind) -> String {
        kind.rawValue.replacingOccurrences(of: "_", with: " ").lowercased().capitalized
    }
}
