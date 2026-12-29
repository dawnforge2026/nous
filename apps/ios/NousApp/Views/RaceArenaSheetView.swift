import NousCore
import SwiftUI

// MARK: - Compact Multi-Lane Races Section for SessionsListView

struct MultiLaneRacesBannerSection: View {
    @Bindable var store: MultiHubStore
    let onSelectRace: (SessionRaceRecord) -> Void

    private var visibleRaces: [SessionRaceRecord] {
        let sorted = store.races
            .filter { $0.status != .archived }
            .sorted { lhs, rhs in
                let lhsRunning = lhs.status == .running
                let rhsRunning = rhs.status == .running
                if lhsRunning != rhsRunning { return lhsRunning }
                return lhs.updatedAt > rhs.updatedAt
            }
        return Array(sorted.prefix(3))
    }

    var body: some View {
        if !visibleRaces.isEmpty {
            Section {
                ForEach(visibleRaces) { race in
                    Button {
                        Haptics.light()
                        onSelectRace(race)
                    } label: {
                        raceRowCard(race)
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityIdentifier("sessions-race-banner-\(race.id)")
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                }
            } header: {
                HStack(spacing: 6) {
                    Image(systemName: "flag.checkered.2.crossed")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.delegation)
                    Text(L10n.t("Multi-Lane Races (\(visibleRaces.count))", "多路竞赛 Arena (\(visibleRaces.count))"))
                        .font(.caption.weight(.semibold))
                }
                .accessibilityIdentifier("sessions-races-section-header")
            }
        }
    }

    private func raceRowCard(_ race: SessionRaceRecord) -> some View {
        let tint = raceStatusTint(race.status)
        let activeCount = race.activeLanes.count
        return HStack(spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(tint.opacity(0.14))
                    .frame(width: 36, height: 36)
                Image(systemName: race.isBlindMasked ? "eye.slash.fill" : "flag.checkered")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(tint)
            }

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(race.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(1)

                    if race.isBlindMasked {
                        Text(L10n.t("Blind", "盲测"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.delegation)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(NousTheme.delegation.opacity(0.14), in: Capsule())
                    }
                }

                HStack(spacing: 6) {
                    Text(raceStatusLabel(race.status))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(tint)
                    Text("·")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(L10n.t(
                        "\(race.lanes.count) lanes (\(activeCount) active)",
                        "\(race.lanes.count) 条泳道 (\(activeCount) 活跃)"
                    ))
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.inkTertiary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .calmCard(
            cornerRadius: 14,
            fill: NousTheme.cardBackground,
            border: race.status == .running ? tint.opacity(0.32) : NousTheme.hairline
        )
    }

    private func raceStatusTint(_ status: SessionRaceStatus) -> Color {
        switch status {
        case .running: return NousTheme.accent
        case .completed: return NousTheme.warn
        case .decided: return NousTheme.ok
        case .archived, .unknown: return NousTheme.inkSecondary
        }
    }

    private func raceStatusLabel(_ status: SessionRaceStatus) -> String {
        switch status {
        case .running: return L10n.t("Running", "竞赛中")
        case .completed: return L10n.t("Ready to Pick", "待选胜出")
        case .decided: return L10n.t("Winner Picked", "已决出胜者")
        case .archived: return L10n.t("Archived", "已归档")
        case .unknown(let raw): return raw
        }
    }
}

// MARK: - Full Multi-Lane Race (Arena) Viewer & Winner Picker Sheet

struct RaceArenaSheetView: View {
    @Bindable var store: MultiHubStore
    let initialRace: SessionRaceRecord
    var onJumpToSession: ((String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var race: SessionRaceRecord
    @State private var selectedLaneIndex: Int = 0
    @State private var isRefreshing = false
    @State private var isPerformingAction = false
    @State private var actionBannerText: String? = nil
    @State private var actionBannerIsError = false

    @State private var showPickWinnerConfirm = false
    @State private var showCancelRaceConfirm = false

    init(
        store: MultiHubStore,
        initialRace: SessionRaceRecord,
        onJumpToSession: ((String) -> Void)? = nil
    ) {
        self.store = store
        self.initialRace = initialRace
        self.onJumpToSession = onJumpToSession
        self._race = State(initialValue: initialRace)
    }

    private var sortedLanes: [SessionRaceLaneRecord] {
        race.lanes.sorted { $0.laneIndex < $1.laneIndex }
    }

    private var currentLane: SessionRaceLaneRecord? {
        let lanes = sortedLanes
        guard !lanes.isEmpty else { return nil }
        let idx = min(max(0, selectedLaneIndex), lanes.count - 1)
        return lanes[idx]
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                raceHeaderSummary

                if let banner = actionBannerText {
                    HStack(spacing: 8) {
                        Image(systemName: actionBannerIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                            .font(.caption.weight(.semibold))
                        Text(banner)
                            .font(.caption.weight(.medium))
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                    }
                    .foregroundStyle(actionBannerIsError ? NousTheme.danger : NousTheme.ok)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background((actionBannerIsError ? NousTheme.danger : NousTheme.ok).opacity(0.10))
                    .accessibilityIdentifier("race-arena-status-banner")
                }

                if sortedLanes.isEmpty {
                    ContentUnavailableView(
                        L10n.t("No Lanes", "暂无竞赛泳道"),
                        systemImage: "flag.checkered"
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    laneSwitcherStrip

                    TabView(selection: $selectedLaneIndex) {
                        ForEach(Array(sortedLanes.enumerated()), id: \.element.id) { idx, lane in
                            ScrollView {
                                laneDetailCard(lane)
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 12)
                            }
                            .tag(idx)
                        }
                    }
                    .tabViewStyle(.page(indexDisplayMode: .never))
                    .accessibilityIdentifier("race-arena-lane-pager")
                }

                bottomActionBar
            }
            .background(NousTheme.surface.ignoresSafeArea())
            .navigationTitle(L10n.t("Race Arena", "多路竞赛 Arena"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Haptics.light()
                        Task { await refreshRaceDetail() }
                    } label: {
                        if isRefreshing {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.body.weight(.semibold))
                        }
                    }
                    .disabled(isRefreshing)
                    .accessibilityLabel(L10n.t("Refresh Race", "刷新竞赛状态"))
                    .accessibilityIdentifier("race-arena-refresh-button")
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("race-arena-done-button")
                }
            }
            .confirmationDialog(
                L10n.t("Pick Winning Lane?", "确认选定胜出泳道？"),
                isPresented: $showPickWinnerConfirm,
                titleVisibility: .visible
            ) {
                if let lane = currentLane {
                    Button(L10n.t(
                        "Pick \(race.displayLaneLabel(for: lane)) as Winner",
                        "选定 \(race.displayLaneLabel(for: lane)) 为胜出者"
                    )) {
                        Task { await confirmPickWinner(lane: lane) }
                    }
                }
                Button(L10n.t("Cancel", "取消"), role: .cancel) {}
            } message: {
                if let lane = currentLane {
                    Text(L10n.t(
                        "\(race.displayLaneLabel(for: lane)) will be marked as the winner. Other lanes will be archived and any blind model names will be revealed.",
                        "将把 \(race.displayLaneLabel(for: lane)) 设为胜出者，其余落选泳道将被自动归档并揭晓盲测模型信息。"
                    ))
                }
            }
            .confirmationDialog(
                L10n.t("Cancel Running Race?", "确认取消此多路竞赛？"),
                isPresented: $showCancelRaceConfirm,
                titleVisibility: .visible
            ) {
                Button(L10n.t("Cancel Race & Stop All Lanes", "取消竞赛并停止全部泳道"), role: .destructive) {
                    Task { await confirmCancelRace() }
                }
                Button(L10n.t("Keep Running", "继续运行"), role: .cancel) {}
            } message: {
                Text(L10n.t(
                    "All active lane runs will be cancelled immediately and marked eliminated.",
                    "所有仍在运行的泳道将被立即中止并标记为已淘汰。"
                ))
            }
        }
        .presentationDetents([.large])
        .task(id: initialRace.id) {
            await refreshRaceDetail()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("race-arena-sheet")
    }

    // MARK: - Header Summary

    private var raceHeaderSummary: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(race.title)
                    .font(.headline.weight(.bold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(2)
                Spacer(minLength: 4)
                statusBadge(
                    label: raceStatusText(race.status),
                    tint: raceStatusColor(race.status)
                )
            }

            HStack(spacing: 8) {
                if race.blindMode {
                    HStack(spacing: 4) {
                        Image(systemName: race.isBlindMasked ? "eye.slash.fill" : "eye.fill")
                            .font(.system(size: 10, weight: .semibold))
                        Text(
                            race.isBlindMasked
                                ? L10n.t("Blind Mode · Models Hidden", "盲测模式 · 模型已隐藏")
                                : L10n.t("Blind Mode · Revealed", "盲测已揭晓")
                        )
                        .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(race.isBlindMasked ? NousTheme.delegation : NousTheme.ok)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(
                        (race.isBlindMasked ? NousTheme.delegation : NousTheme.ok).opacity(0.13),
                        in: Capsule()
                    )
                    .accessibilityIdentifier("race-arena-blind-badge")
                }

                Text(isolationLabel(race.isolationMode))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(NousTheme.surfaceSubtle, in: Capsule())

                Spacer()

                Text("\(selectedLaneIndex + 1) / \(max(1, sortedLanes.count))")
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .foregroundStyle(NousTheme.inkSecondary)
            }

            if !race.initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(race.initialPrompt)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(NousTheme.cardBackground)
        .overlay(alignment: .bottom) {
            Divider().overlay(NousTheme.hairline)
        }
    }

    // MARK: - Segmented Lane Switcher Strip

    private var laneSwitcherStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(Array(sortedLanes.enumerated()), id: \.element.id) { idx, lane in
                    let isSelected = idx == selectedLaneIndex
                    let laneTint = laneStatusColor(lane.status)
                    Button {
                        Haptics.selection()
                        if reduceMotion {
                            selectedLaneIndex = idx
                        } else {
                            withAnimation(.easeInOut(duration: 0.2)) {
                                selectedLaneIndex = idx
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            if lane.status == .winner {
                                Image(systemName: "crown.fill")
                                    .font(.system(size: 10, weight: .bold))
                                    .foregroundStyle(isSelected ? .white : NousTheme.ok)
                            } else if lane.status == .eliminated {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(isSelected ? .white.opacity(0.9) : NousTheme.inkTertiary)
                            } else if lane.isLaneSessionRunning {
                                Circle()
                                    .fill(isSelected ? Color.white : laneTint)
                                    .frame(width: 6, height: 6)
                            }

                            Text(race.displayLaneLabel(for: lane))
                                .font(.caption.weight(.semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(
                            isSelected ? NousTheme.primaryButtonBg : NousTheme.cardBackground,
                            in: Capsule()
                        )
                        .overlay(
                            Capsule()
                                .strokeBorder(isSelected ? Color.clear : NousTheme.hairline, lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("race-arena-lane-tab-\(lane.laneId)")
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
        .background(NousTheme.surface)
    }

    // MARK: - Single Lane Comparison Card

    private func laneDetailCard(_ lane: SessionRaceLaneRecord) -> some View {
        let laneColor = laneStatusColor(lane.status)
        return VStack(alignment: .leading, spacing: 14) {
            // Identity Row (Blind-Mode safe!)
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        if lane.status == .winner {
                            Image(systemName: "crown.fill")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(NousTheme.ok)
                        }
                        Text(race.displayLaneLabel(for: lane))
                            .font(.title3.weight(.bold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .accessibilityIdentifier("race-arena-lane-title-\(lane.laneId)")
                    }

                    if let modelSummary = race.displayLaneModelSummary(for: lane) {
                        Text(modelSummary)
                            .font(.caption.monospaced())
                            .foregroundStyle(NousTheme.inkSecondary)
                            .accessibilityIdentifier("race-arena-lane-model-\(lane.laneId)")
                    } else if race.isBlindMasked {
                        Text(L10n.t(
                            "Provider & model hidden until revealed",
                            "盲测模式下已隐藏 Provider 与模型名称"
                        ))
                        .font(.caption)
                        .foregroundStyle(NousTheme.delegation)
                        .accessibilityIdentifier("race-arena-lane-blind-hint-\(lane.laneId)")
                    }

                    if let branch = race.displayLaneBranch(for: lane) {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.triangle.branch")
                                .font(.system(size: 10))
                            Text(branch)
                                .font(.caption2.monospaced())
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .foregroundStyle(NousTheme.inkTertiary)
                    }
                }

                Spacer(minLength: 6)

                statusBadge(label: laneStatusText(lane.status), tint: laneColor)
            }

            // Telemetry Grid (2-column adaptive for 375pt iPhone SE & iPad)
            LazyVGrid(
                columns: [
                    GridItem(.flexible(), spacing: 8),
                    GridItem(.flexible(), spacing: 8),
                ],
                spacing: 8
            ) {
                telemetryTile(
                    icon: "clock",
                    label: L10n.t("Elapsed", "耗时"),
                    value: lane.formattedElapsedDuration ?? L10n.t("—", "—")
                )

                telemetryTile(
                    icon: "gauge.with.dots.needle.33percent",
                    label: L10n.t("Tokens", "Token 用量"),
                    value: lane.totalTokens > 0
                        ? SessionUsageMetrics.formattedTokenCount(lane.totalTokens)
                        : L10n.t("0", "0")
                )

                if let cost = lane.weightedCostUnits {
                    telemetryTile(
                        icon: "sparkles",
                        label: L10n.t("Cost Units", "加权开销"),
                        value: "\(cost)"
                    )
                } else {
                    telemetryTile(
                        icon: "list.number",
                        label: L10n.t("Turns / Steps", "轮次 / 步数"),
                        value: "\(lane.turnCount ?? 0) / \(lane.stepCount ?? 0)"
                    )
                }

                if let files = lane.filesChanged {
                    let add = lane.additions ?? 0
                    let del = lane.deletions ?? 0
                    telemetryTile(
                        icon: "doc.text.magnifyingglass",
                        label: L10n.t("Changes", "代码改动"),
                        value: "\(files)f (+\(add)/-\(del))"
                    )
                } else {
                    telemetryTile(
                        icon: "bolt.horizontal.circle",
                        label: L10n.t("Session State", "会话状态"),
                        value: laneSessionStateText(lane.sessionStatus ?? lane.derivedState)
                    )
                }
            }

            // Output Preview Card
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "text.bubble")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                    Text(L10n.t("Latest Output Preview", "最新输出预览"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)
                    Spacer()
                    if let pending = lane.pendingApprovalsCount, pending > 0 {
                        Text(L10n.t("\(pending) L2 pending", "\(pending) 项待审批"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.warn)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(NousTheme.warn.opacity(0.14), in: Capsule())
                    }
                }

                if let preview = lane.bestOutputPreview {
                    Text(preview)
                        .font(.subheadline)
                        .foregroundStyle(NousTheme.inkPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("race-arena-lane-preview-\(lane.laneId)")
                } else {
                    HStack(spacing: 8) {
                        if lane.isLaneSessionRunning {
                            ProgressView()
                                .controlSize(.small)
                                .tint(NousTheme.accent)
                            Text(L10n.t("Lane is currently executing…", "泳道正在执行中…"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                        } else {
                            Text(L10n.t("No response preview available yet.", "暂无输出预览。"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                    }
                    .padding(.vertical, 6)
                }

                if let elimReason = lane.eliminatedReason, !elimReason.isEmpty, lane.status == .eliminated {
                    Divider().overlay(NousTheme.hairline)
                    Text(L10n.t("Eliminated: \(elimReason)", "淘汰原因：\(elimReason)"))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .calmCard(cornerRadius: 12, fill: NousTheme.surfaceSubtle, border: NousTheme.hairline)

            // Jump to Lane Session CTA
            if !lane.sessionId.isEmpty {
                Button {
                    Haptics.light()
                    let sid = lane.sessionId
                    dismiss()
                    if let onJumpToSession {
                        onJumpToSession(sid)
                    } else {
                        store.selectedTab = .sessions
                        Task { await store.openSession(sid) }
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.up.right.square")
                            .font(.subheadline.weight(.semibold))
                        Text(L10n.t("Open Lane Session", "进入此泳道会话"))
                            .font(.subheadline.weight(.semibold))
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(NousTheme.accent)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)
                    .calmCard(cornerRadius: 12, fill: NousTheme.accentSoft, border: NousTheme.accent.opacity(0.24))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("race-arena-jump-session-\(lane.laneId)")
            }
        }
        .padding(16)
        .calmCard(cornerRadius: 16, fill: NousTheme.cardBackground, border: NousTheme.hairline)
    }

    private func telemetryTile(icon: String, label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Image(systemName: icon)
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkTertiary)
                Text(label)
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(1)
            }
            Text(value)
                .font(.subheadline.monospacedDigit().weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .calmCard(cornerRadius: 10, fill: NousTheme.surface, border: NousTheme.hairline)
    }

    // MARK: - Bottom Action Bar

    private var bottomActionBar: some View {
        VStack(spacing: 8) {
            Divider().overlay(NousTheme.hairline)

            VStack(spacing: 8) {
                if race.isBlindMasked {
                    Button {
                        Task { await triggerRevealBlind() }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "eye.fill")
                                .font(.subheadline.weight(.semibold))
                            Text(L10n.t("Reveal Models", "揭晓盲测 (Reveal Models)"))
                                .font(.subheadline.weight(.semibold))
                        }
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 11)
                        .background(NousTheme.delegationButtonBg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(isPerformingAction)
                    .accessibilityIdentifier("race-arena-reveal-button")
                }

                HStack(spacing: 10) {
                    if race.canCancelRace {
                        Button {
                            Haptics.warning()
                            showCancelRaceConfirm = true
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "stop.circle.fill")
                                    .font(.subheadline.weight(.semibold))
                                Text(L10n.t("Cancel Race", "取消竞赛"))
                                    .font(.subheadline.weight(.semibold))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.85)
                            }
                            .foregroundStyle(NousTheme.danger)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 11)
                            .background(NousTheme.danger.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .strokeBorder(NousTheme.danger.opacity(0.32), lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(isPerformingAction)
                        .accessibilityIdentifier("race-arena-cancel-button")
                    }

                    if race.canPickWinner, let lane = currentLane, lane.status == .active {
                        Button {
                            Haptics.medium()
                            showPickWinnerConfirm = true
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "trophy.fill")
                                    .font(.subheadline.weight(.semibold))
                                Text(L10n.t("Pick Winner", "选定胜出者"))
                                    .font(.subheadline.weight(.semibold))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.85)
                            }
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 11)
                            .background(NousTheme.okButtonBg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .disabled(isPerformingAction)
                        .accessibilityIdentifier("race-arena-pick-winner-button")
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 4)
            .padding(.bottom, 12)
        }
        .background(NousTheme.cardBackground)
    }

    // MARK: - Actions

    private func refreshRaceDetail() async {
        isRefreshing = true
        defer { isRefreshing = false }
        if let fresh = await store.fetchRaceDetail(raceId: race.id) {
            race = fresh
            let maxIdx = max(0, fresh.lanes.count - 1)
            if selectedLaneIndex > maxIdx {
                selectedLaneIndex = maxIdx
            }
        }
    }

    private func triggerRevealBlind() async {
        guard !isPerformingAction else { return }
        isPerformingAction = true
        defer { isPerformingAction = false }
        Haptics.medium()
        if let updated = await store.revealRace(raceId: race.id) {
            race = updated
            Haptics.success()
            actionBannerIsError = false
            actionBannerText = L10n.t("Blind mode revealed — model identities are now visible.", "已揭晓盲测，现已显示各泳道模型身份。")
        } else {
            Haptics.error()
            actionBannerIsError = true
            actionBannerText = store.lastErrorMessage ?? L10n.t("Failed to reveal blind mode.", "揭晓盲测失败。")
        }
    }

    private func confirmPickWinner(lane: SessionRaceLaneRecord) async {
        guard !isPerformingAction else { return }
        isPerformingAction = true
        defer { isPerformingAction = false }
        if let updated = await store.pickRaceWinner(raceId: race.id, laneId: lane.laneId) {
            race = updated
            Haptics.success()
            actionBannerIsError = false
            actionBannerText = L10n.t(
                "Selected \(updated.displayLaneLabel(for: lane)) as the winner.",
                "已选定 \(updated.displayLaneLabel(for: lane)) 为胜出者。"
            )
        } else {
            Haptics.error()
            actionBannerIsError = true
            actionBannerText = store.lastErrorMessage ?? L10n.t("Failed to pick winner.", "选定胜出者失败。")
        }
    }

    private func confirmCancelRace() async {
        guard !isPerformingAction else { return }
        isPerformingAction = true
        defer { isPerformingAction = false }
        if let updated = await store.cancelRace(raceId: race.id) {
            race = updated
            Haptics.warning()
            actionBannerIsError = false
            actionBannerText = L10n.t("Race cancelled and active lanes stopped.", "竞赛已取消，活跃泳道已停止。")
        } else {
            Haptics.error()
            actionBannerIsError = true
            actionBannerText = store.lastErrorMessage ?? L10n.t("Failed to cancel race.", "取消竞赛失败。")
        }
    }

    // MARK: - Formatting Helpers

    private func statusBadge(label: String, tint: Color) -> some View {
        Text(label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(tint.opacity(0.14), in: Capsule())
            .fixedSize(horizontal: true, vertical: false)
    }

    private func raceStatusColor(_ status: SessionRaceStatus) -> Color {
        switch status {
        case .running: return NousTheme.accent
        case .completed: return NousTheme.warn
        case .decided: return NousTheme.ok
        case .archived, .unknown: return NousTheme.inkSecondary
        }
    }

    private func raceStatusText(_ status: SessionRaceStatus) -> String {
        switch status {
        case .running: return L10n.t("Running", "运行中")
        case .completed: return L10n.t("Completed", "已完成")
        case .decided: return L10n.t("Decided", "已决出胜者")
        case .archived: return L10n.t("Archived", "已归档")
        case .unknown(let raw): return raw
        }
    }

    private func laneStatusColor(_ status: SessionRaceLaneStatus) -> Color {
        switch status {
        case .active: return NousTheme.accent
        case .winner: return NousTheme.ok
        case .eliminated: return NousTheme.inkSecondary
        case .failed: return NousTheme.danger
        case .unknown: return NousTheme.inkSecondary
        }
    }

    private func laneStatusText(_ status: SessionRaceLaneStatus) -> String {
        switch status {
        case .active: return L10n.t("Active", "活跃")
        case .winner: return L10n.t("Winner", "胜出")
        case .eliminated: return L10n.t("Eliminated", "已淘汰")
        case .failed: return L10n.t("Failed", "失败")
        case .unknown(let raw): return raw
        }
    }

    private func laneSessionStateText(_ raw: String?) -> String {
        switch (raw ?? "idle").lowercased() {
        case "running", "checkpointing": return L10n.t("Running", "执行中")
        case "awaiting_approval", "needs_you": return L10n.t("Needs You", "待审批")
        case "idle": return L10n.t("Idle", "空闲")
        case "error": return L10n.t("Error", "异常")
        case "closed": return L10n.t("Closed", "已关闭")
        default: return raw ?? "Idle"
        }
    }

    private func isolationLabel(_ mode: SessionRaceIsolationMode) -> String {
        switch mode {
        case .autoIsolated: return L10n.t("Auto Isolated", "自动隔离")
        case .cowClone: return L10n.t("CoW Clone", "CoW 克隆")
        case .newWorktree: return L10n.t("Worktree", "独立 Worktree")
        case .sharedReadonly: return L10n.t("Shared Read-Only", "共享只读")
        case .unknown(let raw): return raw
        }
    }
}
