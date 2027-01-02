import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

private enum FleetCronSheetMode: Identifiable {
    case create
    case edit(CronJobRecord)

    var id: String {
        switch self {
        case .create: return "create"
        case .edit(let job): return "edit:\(job.id)"
        }
    }
}

struct FleetView: View {
    @Bindable var store: MultiHubStore
    let onOpenSettings: () -> Void
    let onVoiceForBot: (BotSummary) -> Void
    var onSelectSession: ((String) -> Void)? = nil
    var useInlineWorkstreamNavigation: Bool = true
    var onSelectWorkstream: ((String) -> Void)? = nil
    var onSelectPlugin: ((PluginNavigationTarget) -> Void)? = nil
    var showSettingsButton: Bool = true

    @State private var cronSheetMode: FleetCronSheetMode? = nil
    @State private var confirmDeleteCronJob: CronJobRecord? = nil
    @State private var showArchivedWorkstreams = false
    @State private var inspectedNode: NodeSummary? = nil
    @State private var approvalSheetPlugin: PluginSummaryItem? = nil
    @State private var startingBotId: String? = nil
    @State private var runningCronJobId: String? = nil
    @State private var cronFeedbackMessage: String? = nil
    @State private var cronFeedbackTask: Task<Void, Never>? = nil
    @State private var showObservatorySheet = false
    @State private var showMemoryCardsSheet = false
    @State private var quotaGlance = FleetQuotaGlanceSnapshot()
    @State private var isRefreshingQuota = false

    private var activeWorkstreams: [WorkstreamSummary] {
        store.snapshot.workstreams.filter { $0.status != "archived" }
    }

    private var archivedWorkstreams: [WorkstreamSummary] {
        store.snapshot.workstreams.filter { $0.status == "archived" }
    }

    private var visibleWorkstreams: [WorkstreamSummary] {
        showArchivedWorkstreams ? store.snapshot.workstreams : activeWorkstreams
    }

    private func latestSession(for bot: BotSummary) -> SessionSummary? {
        store.snapshot.sessions
            .filter { $0.botId == bot.id && !$0.archived && $0.rolledOverTo == nil }
            .sorted(by: { $0.updatedAt > $1.updatedAt })
            .first
    }

    var body: some View {
        List {
            // 1. Overview Strip (Observatory & Spend drill-down + L4 Memory Cards)
            Section {
                FleetObservatorySummaryCard(store: store) {
                    showObservatorySheet = true
                }
                .listRowBackground(NousTheme.cardBackground)

                NavigationLink {
                    FleetObservatorySpendView(
                        store: store,
                        glance: $quotaGlance,
                        isRefreshingQuota: $isRefreshingQuota,
                        onRefreshQuota: {
                            await refreshProviderQuotaNow()
                        },
                        onOpenObservatorySheet: {
                            showObservatorySheet = true
                        }
                    )
                } label: {
                    FleetSpendAndQuotaDrilldownRow(glance: quotaGlance)
                }
                .listRowBackground(NousTheme.cardBackground)
                .accessibilityIdentifier("fleet-observatory-spend-row")

                FleetMemoryCardsRow(store: store) {
                    showMemoryCardsSheet = true
                }
                .listRowBackground(NousTheme.cardBackground)
            } header: {
                Text(L10n.t("Overview & Knowledge", "概览与知识库"))
                    .font(.caption.weight(.semibold))
            }

            // 2. Bots Section
            Section {
                if store.snapshot.bots.isEmpty {
                    Text(L10n.t("No Bots loaded. Pull to refresh or pair a Hub.", "暂无智能体，下拉刷新或配对 Hub。"))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .listRowBackground(NousTheme.cardBackground)
                } else {
                    ForEach(store.snapshot.bots) { bot in
                        botCard(bot)
                            .listRowBackground(NousTheme.cardBackground)
                    }
                }
            } header: {
                Text(L10n.t("Bots (\(store.snapshot.bots.count))", "智能体 (\(store.snapshot.bots.count))"))
                    .font(.caption.weight(.semibold))
            }

            // 2.5. Plugin Canvases (`workstreams.tab`) — hidden cleanly when 0 plugins exist
            PluginWorkstreamsEntrySection(
                store: store,
                selectedTargetId: useInlineWorkstreamNavigation ? nil : store.selectedPluginTarget?.id,
                onOpenCanvas: { target in
                    if let onSelectPlugin {
                        onSelectPlugin(target)
                    } else {
                        store.selectedWorkstreamId = nil
                        store.selectedPluginTarget = target
                    }
                },
                onInspectApproval: { plugin in
                    approvalSheetPlugin = plugin
                }
            )

            // 3. Workstreams Section (with Archived filter toggle)
            if !store.snapshot.workstreams.isEmpty {
                Section {
                    if visibleWorkstreams.isEmpty {
                        HStack(spacing: 10) {
                            Image(systemName: "archivebox")
                                .foregroundStyle(NousTheme.inkTertiary)
                            Text(L10n.t(
                                "No active workstreams. \(archivedWorkstreams.count) archived.",
                                "暂无活跃工作流，有 \(archivedWorkstreams.count) 个已归档。"
                            ))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                            Spacer(minLength: 4)
                            Button(L10n.t("Show", "查看")) {
                                Haptics.selection()
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    showArchivedWorkstreams = true
                                }
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .buttonStyle(.plain)
                        }
                        .padding(.vertical, 2)
                        .listRowBackground(NousTheme.cardBackground)
                    } else {
                        ForEach(visibleWorkstreams) { ws in
                            workstreamRow(ws)
                        }
                    }
                } header: {
                    HStack(alignment: .center) {
                        Text(L10n.t(
                            "Workstreams (\(visibleWorkstreams.count))",
                            "工作流 (\(visibleWorkstreams.count))"
                        ))
                        .font(.caption.weight(.semibold))

                        Spacer()

                        if !archivedWorkstreams.isEmpty {
                            Button {
                                Haptics.selection()
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    showArchivedWorkstreams.toggle()
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: showArchivedWorkstreams ? "archivebox.fill" : "archivebox")
                                        .font(.system(size: 10, weight: .semibold))
                                    Text(
                                        showArchivedWorkstreams
                                            ? L10n.t("Hide Archived", "隐藏已归档")
                                            : L10n.t("Archived (\(archivedWorkstreams.count))", "已归档 (\(archivedWorkstreams.count))")
                                    )
                                    .font(.caption2.weight(.semibold))
                                }
                                .foregroundStyle(showArchivedWorkstreams ? NousTheme.accent : NousTheme.inkSecondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(
                                    showArchivedWorkstreams ? NousTheme.accentSoft : NousTheme.surfaceElevated,
                                    in: Capsule()
                                )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("fleet-workstreams-archived-toggle")
                        }
                    }
                }
            }

            // 4. Schedules & Nodes (unified 4th cockpit section)
            Section {
                if store.cronJobs.isEmpty {
                    HStack(spacing: 10) {
                        Image(systemName: "clock.badge.plus")
                            .foregroundStyle(NousTheme.inkTertiary)
                        Text(L10n.t(
                            "No scheduled wakeups or cron jobs yet. Tap + to schedule one.",
                            "暂无定时任务，点击右侧 + 创建单次唤醒或周期任务。"
                        ))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .padding(.vertical, 2)
                    .listRowBackground(NousTheme.cardBackground)
                } else {
                    ForEach(store.cronJobs) { job in
                        cronJobRow(job)
                            .listRowBackground(NousTheme.cardBackground)
                    }
                }

                if store.snapshot.nodes.isEmpty {
                    HStack(spacing: 10) {
                        Image(systemName: "server.rack")
                            .foregroundStyle(NousTheme.inkTertiary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L10n.t("No Execution Nodes Connected", "暂无在线执行节点"))
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(NousTheme.inkPrimary)
                            Text(L10n.t(
                                "Start a Nous node-agent on macOS, Linux, or Windows to run tools and coding sessions.",
                                "在 macOS、Linux 或 Windows 上启动 Nous 节点代理即可执行工具与编程任务。"
                            ))
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                        }
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(NousTheme.cardBackground)
                } else {
                    ForEach(store.snapshot.nodes) { node in
                        nodeRow(node)
                            .listRowBackground(NousTheme.cardBackground)
                    }
                }
            } header: {
                HStack(alignment: .center) {
                    Text(L10n.t(
                        "Schedules & Nodes (\(store.cronJobs.count) · \(store.snapshot.nodes.count))",
                        "定时任务与节点 (\(store.cronJobs.count) · \(store.snapshot.nodes.count))"
                    ))
                    .font(.caption.weight(.semibold))
                    Spacer()
                    Button {
                        Haptics.light()
                        cronSheetMode = .create
                    } label: {
                        Image(systemName: "plus.circle.fill")
                            .font(.subheadline)
                            .foregroundStyle(NousTheme.accent)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("Add scheduled wakeup or cron job", "新建定时唤醒或计划任务"))
                    .accessibilityIdentifier("fleet-add-cron-button")
                }
            }
        }
        .listStyle(.insetGrouped)
        .contentMargins(.top, 4, for: .scrollContent)
        .contentMargins(.bottom, 24, for: .scrollContent)
        .modifier(SoftBottomScrollEdgeModifier())
        .scrollContentBackground(.hidden)
        .background(NousTheme.surface.ignoresSafeArea())
        .navigationTitle(L10n.tabFleet())
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("fleet-list")
        .toolbar {
            if showSettingsButton {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Haptics.light()
                        onOpenSettings()
                    } label: {
                        Image(systemName: "gearshape.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                    }
                    .accessibilityLabel(L10n.t("Settings", "设置"))
                    .accessibilityIdentifier("fleet-toolbar-settings-button")
                }
            }
        }
        .safeAreaInset(edge: .bottom) {
            if let message = cronFeedbackMessage {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.subheadline)
                        .foregroundStyle(NousTheme.ok)
                    Text(message)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(2)
                    Spacer(minLength: 4)
                    Button {
                        withAnimation(.easeOut(duration: 0.18)) {
                            cronFeedbackMessage = nil
                        }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(4)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().strokeBorder(NousTheme.ok.opacity(0.32), lineWidth: 1))
                .shadow(color: Color.black.opacity(0.10), radius: 10, y: 4)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.easeInOut(duration: 0.2), value: cronFeedbackMessage)
        .task(id: store.activeHubId ?? "showcase") {
            quotaGlance = await store.fetchFleetQuotaGlance(refreshCli: false)
        }
        .refreshable {
            await store.refreshActiveHub()
            quotaGlance = await store.fetchFleetQuotaGlance(refreshCli: true)
        }
        .modifier(ConditionalWorkstreamNavigationDestination(
            enabled: useInlineWorkstreamNavigation,
            selectedWorkstreamId: $store.selectedWorkstreamId,
            selectedPluginTarget: $store.selectedPluginTarget,
            store: store,
            onSelectSession: onSelectSession
        ))
        .sheet(item: $approvalSheetPlugin) { plugin in
            PluginApprovalSheetView(
                store: store,
                pluginId: plugin.id,
                initialPlugin: plugin
            )
        }
        .sheet(item: $cronSheetMode) { mode in
            switch mode {
            case .create:
                CronEditorSheetView(store: store)
            case .edit(let job):
                CronEditorSheetView(store: store, editingJob: job)
            }
        }
        .sheet(item: $inspectedNode) { node in
            NodeDetailSheet(store: store, node: node)
        }
        .sheet(isPresented: $showObservatorySheet) {
            ObservatoryAnomaliesSheetView(
                store: store,
                onJumpToSession: { sid in
                    if let onSelectSession {
                        onSelectSession(sid)
                    } else {
                        store.selectedTab = .sessions
                        store.selectedSessionId = sid
                        Task { await store.openSession(sid) }
                    }
                }
            )
        }
        .sheet(isPresented: $showMemoryCardsSheet) {
            MemoryCardsSheetView(store: store)
        }
        .task {
            if !store.isShowcaseMode {
                async let obsTask: ObservatoryOverview? = store.fetchObservatoryOverview(range: store.observatoryRange)
                async let anomTask: [AgentAnomalyRecord] = store.fetchAnomalies(status: "open")
                async let memTask: [MemoryCardSummary] = store.fetchMemoryCards()
                async let pluginsTask: [PluginSummaryItem] = store.fetchPlugins()
                _ = await (obsTask, anomTask, memTask, pluginsTask)
            }
        }
        .alert(
            L10n.t("Delete Scheduled Task?", "删除定时任务？"),
            isPresented: Binding(
                get: { confirmDeleteCronJob != nil },
                set: { if !$0 { confirmDeleteCronJob = nil } }
            )
        ) {
            Button(L10n.t("Cancel", "取消"), role: .cancel) { confirmDeleteCronJob = nil }
            Button(L10n.t("Delete", "确认删除"), role: .destructive) {
                if let job = confirmDeleteCronJob {
                    Haptics.warning()
                    Task { await store.deleteCronJob(job) }
                }
                confirmDeleteCronJob = nil
            }
        } message: {
            if let job = confirmDeleteCronJob {
                Text(L10n.t(
                    "\"\(job.name)\" will be permanently removed from this Hub's scheduler.",
                    "将从 Hub 调度器中永久删除“\(job.name)”。"
                ))
            }
        }
        .onDisappear {
            cronFeedbackTask?.cancel()
            cronFeedbackTask = nil
        }
    }

    // MARK: - Bot Card

    @ViewBuilder
    private func botCard(_ bot: BotSummary) -> some View {
        let active = latestSession(for: bot)
        let node = store.snapshot.nodes.first(where: { $0.id == bot.defaultNodeId })
        let isStartingThisBot = startingBotId == bot.id

        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 10) {
                BotMonogramAvatar(name: bot.name, seed: bot.slug, size: 38)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(bot.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Text("@\(bot.slug)")
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    HStack(spacing: 5) {
                        Text(node?.name ?? bot.defaultNodeId)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                        Text("·")
                            .foregroundStyle(NousTheme.inkTertiary)
                        Text(bot.defaultModel)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                SessionStateBadge(state: active?.effectiveDerivedState ?? .idle)
                    .fixedSize(horizontal: true, vertical: false)
            }

            if let desc = bot.description, !desc.isEmpty {
                Text(desc)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(2)
            }

            HStack(spacing: 8) {
                Button {
                    guard startingBotId == nil else { return }
                    Haptics.medium()
                    startingBotId = bot.id
                    Task {
                        let ok = await store.startNewSession(botId: bot.id)
                        startingBotId = nil
                        if ok, let sid = store.selectedSessionId, let onSelectSession {
                            onSelectSession(sid)
                        }
                    }
                } label: {
                    HStack(spacing: 5) {
                        if isStartingThisBot {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(NousTheme.accent)
                        } else {
                            Image(systemName: "plus.bubble")
                                .font(.caption2.weight(.semibold))
                        }
                        Text(isStartingThisBot ? L10n.t("Starting…", "创建中…") : L10n.t("New Chat", "新对话"))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(NousTheme.accent)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(NousTheme.accentSoft, in: Capsule())
                    .overlay(Capsule().strokeBorder(NousTheme.accent.opacity(0.28), lineWidth: 0.75))
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(startingBotId != nil)
                .opacity(startingBotId != nil && !isStartingThisBot ? 0.55 : 1.0)

                if let existing = active {
                    Button {
                        Haptics.light()
                        if let onSelectSession {
                            onSelectSession(existing.id)
                        } else {
                            store.selectedTab = .sessions
                            store.selectedSessionId = existing.id
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.uturn.forward")
                                .font(.caption2.weight(.semibold))
                            Text(L10n.t("Resume", "继续"))
                                .font(.caption.weight(.medium))
                        }
                        .foregroundStyle(NousTheme.inkPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(NousTheme.surfaceElevated, in: Capsule())
                        .overlay(Capsule().strokeBorder(NousTheme.hairline, lineWidth: 1))
                    }
                    .buttonStyle(CalmPressButtonStyle())
                }

                Spacer()

                Button {
                    Haptics.light()
                    onVoiceForBot(bot)
                } label: {
                    Image(systemName: "mic.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .frame(width: 38, height: 38)
                        .background(NousTheme.accentSoft, in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(CalmPressButtonStyle())
                .accessibilityLabel(L10n.t("Voice dispatch to \(bot.name)", "语音派单给 \(bot.name)"))
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("fleet-bot-card-\(bot.slug)")
    }

    // MARK: - Workstream Row

    private func workstreamRow(_ ws: WorkstreamSummary) -> some View {
        Button {
            Haptics.light()
            if let onSelectWorkstream {
                onSelectWorkstream(ws.id)
            } else {
                store.selectedWorkstreamId = ws.id
            }
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 8) {
                    Text(ws.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(1)
                    Spacer()
                    if ws.status == "archived" {
                        Text(L10n.t("Archived", "已归档"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(NousTheme.surfaceSubtle, in: Capsule())
                    }
                    Text(L10n.workstreamPhase(ws.phase))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(phaseColor(ws.phase))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(phaseColor(ws.phase).opacity(0.13), in: Capsule())
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }

                if !ws.briefMd.isEmpty {
                    Text(ws.briefMd.replacingOccurrences(of: "#", with: "").trimmingCharacters(in: .whitespacesAndNewlines))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(2)
                }

                HStack(spacing: 10) {
                    Label(
                        L10n.t("\(ws.activeSessionCount)/\(ws.totalSessionCount) sessions", "\(ws.activeSessionCount)/\(ws.totalSessionCount) 会话"),
                        systemImage: "bubble.left.and.bubble.right"
                    )
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkTertiary)

                    if ws.docCount > 0 {
                        Label(L10n.t("\(ws.docCount) docs", "\(ws.docCount) 文档"), systemImage: "doc.text")
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    Spacer()
                    Text(L10n.relativeTime(fromMs: ws.updatedAt))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                }
            }
            .padding(.vertical, 3)
            .opacity(ws.status == "archived" ? 0.78 : 1.0)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("fleet-workstream-row-\(ws.id)")
        .listRowBackground(
            (!useInlineWorkstreamNavigation && store.selectedWorkstreamId == ws.id)
                ? NousTheme.accentSoft
                : NousTheme.cardBackground
        )
    }

    private func phaseColor(_ phase: String) -> Color {
        switch phase {
        case "planning": return NousTheme.delegation
        case "in_progress": return NousTheme.accent
        case "verifying": return NousTheme.warn
        case "ready_to_archive": return NousTheme.ok
        default: return NousTheme.inkSecondary
        }
    }

    // MARK: - Cron / Scheduled Wakeup Row

    private func cronJobRow(_ job: CronJobRecord) -> some View {
        let iconTint = job.enabled
            ? (job.scheduleMode == "once" ? NousTheme.wakeup : NousTheme.accent)
            : NousTheme.inkTertiary
        let isRunningThisJob = runningCronJobId == job.id

        let scheduleLabel: String = {
            if job.scheduleMode == "once", let runAt = job.runAt {
                return L10n.t("One-shot · ", "单次唤醒 · ")
                    + Date(timeIntervalSince1970: TimeInterval(runAt) / 1000).formatted(date: .abbreviated, time: .shortened)
            }
            return "\(job.cronExpr)\(job.timezone.map { " · \($0)" } ?? "")"
        }()

        let toggleControl = Toggle(
            isOn: Binding(
                get: { job.enabled },
                set: { _ in
                    Haptics.selection()
                    Task { await store.toggleCronJobEnabled(job) }
                }
            )
        ) {
            Text(job.enabled ? L10n.t("Pause schedule", "暂停定时任务") : L10n.t("Resume schedule", "恢复定时任务"))
        }
        .labelsHidden()
        .tint(NousTheme.ok)
        .accessibilityLabel(job.enabled ? L10n.t("Pause schedule", "暂停定时任务") : L10n.t("Resume schedule", "恢复定时任务"))
        .accessibilityIdentifier("cron-toggle-\(job.id)")

        let runControl = Button {
            triggerCronJobNow(job)
        } label: {
            HStack(spacing: 4) {
                if isRunningThisJob {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(NousTheme.accent)
                } else {
                    Image(systemName: "play.fill")
                        .font(.caption2.weight(.semibold))
                }
                Text(L10n.t("Run", "执行"))
                    .font(.caption.weight(.semibold))
                    .fixedSize(horizontal: true, vertical: false)
            }
            .foregroundStyle(NousTheme.accent)
            .padding(.horizontal, 11)
            .frame(minWidth: 54, minHeight: 36)
            .background(NousTheme.accentSoft, in: Capsule())
            .overlay(Capsule().strokeBorder(NousTheme.accent.opacity(0.24), lineWidth: 0.75))
            .contentShape(Capsule())
        }
        .buttonStyle(CalmPressButtonStyle())
        .disabled(isRunningThisJob)
        .accessibilityLabel(L10n.t("Run now", "立即执行"))
        .accessibilityIdentifier("cron-run-\(job.id)")

        return ViewThatFits(in: .horizontal) {
            // Single-row layout when title + schedule + controls fit without clipping
            HStack(alignment: .center, spacing: 10) {
                Button {
                    Haptics.light()
                    cronSheetMode = .edit(job)
                } label: {
                    HStack(alignment: .center, spacing: 10) {
                        Image(systemName: job.scheduleMode == "once" ? "alarm" : "clock.arrow.2.circlepath")
                            .font(.subheadline)
                            .foregroundStyle(iconTint)
                            .frame(width: 28, height: 28)
                            .background(iconTint.opacity(0.13), in: RoundedRectangle(cornerRadius: 8))

                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(job.name)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(job.enabled ? NousTheme.inkPrimary : NousTheme.inkSecondary)
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)

                                if !job.enabled {
                                    Text(L10n.t("Paused", "已暂停"))
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(NousTheme.warn)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 1)
                                        .background(NousTheme.warn.opacity(0.13), in: Capsule())
                                        .fixedSize(horizontal: true, vertical: false)
                                }
                            }
                            Text(scheduleLabel)
                                .font(job.scheduleMode == "once" ? .caption2 : .caption2.monospaced())
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        Spacer(minLength: 8)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                toggleControl
                runControl
            }

            // Adaptive 2-row fallback for 375pt iPhone SE, long names, or large Dynamic Type
            VStack(alignment: .leading, spacing: 8) {
                Button {
                    Haptics.light()
                    cronSheetMode = .edit(job)
                } label: {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: job.scheduleMode == "once" ? "alarm" : "clock.arrow.2.circlepath")
                            .font(.subheadline)
                            .foregroundStyle(iconTint)
                            .frame(width: 28, height: 28)
                            .background(iconTint.opacity(0.13), in: RoundedRectangle(cornerRadius: 8))

                        VStack(alignment: .leading, spacing: 3) {
                            Text(job.name)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(job.enabled ? NousTheme.inkPrimary : NousTheme.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                                .multilineTextAlignment(.leading)

                            Text(scheduleLabel)
                                .font(job.scheduleMode == "once" ? .caption2 : .caption2.monospaced())
                                .foregroundStyle(NousTheme.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                                .multilineTextAlignment(.leading)
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                HStack(spacing: 10) {
                    if !job.enabled {
                        Text(L10n.t("Paused", "已暂停"))
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(NousTheme.warn)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(NousTheme.warn.opacity(0.13), in: Capsule())
                    }
                    Spacer(minLength: 0)
                    toggleControl
                    runControl
                }
            }
        }
        .padding(.vertical, 2)
        .opacity(job.enabled ? 1.0 : 0.82)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                Haptics.warning()
                confirmDeleteCronJob = job
            } label: {
                Label(L10n.t("Delete", "删除"), systemImage: "trash")
            }

            Button {
                Haptics.selection()
                Task { await store.toggleCronJobEnabled(job) }
            } label: {
                Label(
                    job.enabled ? L10n.t("Pause", "暂停") : L10n.t("Resume", "恢复"),
                    systemImage: job.enabled ? "pause.circle" : "play.circle"
                )
            }
            .tint(job.enabled ? NousTheme.warn : NousTheme.ok)
        }
        .contextMenu {
            Button {
                Haptics.light()
                cronSheetMode = .edit(job)
            } label: {
                Label(L10n.t("Edit & Run History", "编辑与执行记录"), systemImage: "pencil")
            }
            Button {
                Haptics.selection()
                Task { await store.toggleCronJobEnabled(job) }
            } label: {
                Label(
                    job.enabled ? L10n.t("Pause", "暂停") : L10n.t("Resume", "恢复"),
                    systemImage: job.enabled ? "pause.circle" : "play.circle"
                )
            }
            Button {
                triggerCronJobNow(job)
            } label: {
                Label(L10n.t("Run Now", "立即执行"), systemImage: "play.fill")
            }
            Divider()
            Button(role: .destructive) {
                confirmDeleteCronJob = job
            } label: {
                Label(L10n.t("Delete", "删除"), systemImage: "trash")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("fleet-cron-row-\(job.id)")
    }

    private func refreshProviderQuotaNow() async {
        guard !isRefreshingQuota else { return }
        isRefreshingQuota = true
        if let updated = await store.refreshFleetProviderQuota() {
            quotaGlance = FleetQuotaGlanceSnapshot(
                quota: updated,
                budgets: quotaGlance.budgets,
                cliVersions: quotaGlance.cliVersions
            )
            Haptics.success()
        }
        isRefreshingQuota = false
    }

    private func triggerCronJobNow(_ job: CronJobRecord) {
        guard runningCronJobId == nil else { return }
        Haptics.medium()
        runningCronJobId = job.id
        Task {
            await store.runCronJob(job)
            runningCronJobId = nil
            if store.lastErrorMessage == nil {
                Haptics.success()
                showCronFeedback(L10n.t("Triggered \"\(job.name)\"", "已触发执行“\(job.name)”"))
            }
        }
    }

    private func showCronFeedback(_ message: String) {
        cronFeedbackTask?.cancel()
        withAnimation(.easeInOut(duration: 0.2)) {
            cronFeedbackMessage = message
        }
        cronFeedbackTask = Task {
            try? await Task.sleep(nanoseconds: 2_600_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.2)) {
                cronFeedbackMessage = nil
            }
        }
    }

    // MARK: - Execution Node Row

    private func nodeRow(_ node: NodeSummary) -> some View {
        let isOnline = node.status == "online"
        return Button {
            Haptics.light()
            inspectedNode = node
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill((isOnline ? NousTheme.ok : NousTheme.danger).opacity(0.12))
                            .frame(width: 34, height: 34)
                        Image(systemName: nodePlatformIcon(node.platform))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(isOnline ? NousTheme.ok : NousTheme.danger)
                    }

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(node.name)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                            Circle()
                                .fill(isOnline ? NousTheme.ok : NousTheme.danger)
                                .frame(width: 7, height: 7)
                        }
                        Text(nodeSubtitle(node))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 4)

                    VStack(alignment: .trailing, spacing: 2) {
                        if let cpu = node.cpuLoadPct {
                            Text(String(format: "CPU %.0f%%", cpu))
                                .font(.caption2.monospacedDigit().weight(.medium))
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        if let memMb = node.memoryUsedMb {
                            Text(formattedMemory(memMb))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                    }

                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }

                if let caps = node.capabilities {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            if caps.desktopCua?.available == true {
                                capabilityPill("CUA", icon: "cursorarrow.click.2", color: NousTheme.accent)
                            }
                            if caps.agentBrowser {
                                capabilityPill("Browser", icon: "safari", color: NousTheme.ok)
                            }
                            if caps.herdrCore {
                                capabilityPill("PTY", icon: "terminal", color: NousTheme.delegation)
                            }
                            if let sandbox = caps.osSandbox, sandbox != "none" {
                                capabilityPill(sandbox, icon: "lock.shield", color: NousTheme.inkSecondary)
                            }
                        }
                    }
                    .scrollClipDisabled()
                }
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("fleet-node-row-\(node.id)")
    }

    private func nodeSubtitle(_ node: NodeSummary) -> String {
        var parts: [String] = ["\(node.platform)/\(node.arch)"]
        if let ver = node.agentVersion?.trimmingCharacters(in: .whitespacesAndNewlines), !ver.isEmpty {
            parts.append("v\(ver)")
        }
        let rel = L10n.relativeTime(fromMs: node.lastHeartbeat)
        if !rel.isEmpty {
            parts.append(rel)
        }
        return parts.joined(separator: " · ")
    }

    private func formattedMemory(_ memMb: Double) -> String {
        memMb >= 1024 ? String(format: "%.1f GB", memMb / 1024.0) : String(format: "%.0f MB", memMb)
    }

    private func nodePlatformIcon(_ platform: String) -> String {
        switch platform.lowercased() {
        case "darwin", "macos": return "apple.logo"
        case "win32", "windows": return "desktopcomputer"
        default: return "terminal"
        }
    }

    private func capabilityPill(_ label: String, icon: String, color: Color) -> some View {
        Label(label, systemImage: icon)
            .font(.system(size: 10, weight: .semibold))
            .lineLimit(1)
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(color.opacity(0.11), in: Capsule())
            .fixedSize()
    }
}

// MARK: - Node Detail Inspector Sheet

private struct NodeDetailSheet: View {
    @Bindable var store: MultiHubStore
    let node: NodeSummary
    @Environment(\.dismiss) private var dismiss

    @State private var isRunningDoctor = false
    @State private var doctorResult: JSONValue? = nil
    @State private var doctorError: String? = nil
    @State private var isDismissingOffline = false
    @State private var copiedNodeId = false

    private var liveNode: NodeSummary {
        store.snapshot.nodes.first(where: { $0.id == node.id }) ?? node
    }

    private var isOnline: Bool {
        liveNode.status == "online"
    }

    private var nodeProjects: [ProjectSummary] {
        store.snapshot.projects.filter { $0.nodeId == liveNode.id }
    }

    private var nodeBots: [BotSummary] {
        store.snapshot.bots.filter { $0.defaultNodeId == liveNode.id }
    }

    var body: some View {
        NavigationStack {
            List {
                // 1. Overview & Live Telemetry
                Section(L10n.t("Node Status", "节点状态")) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 10) {
                            ZStack {
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill((isOnline ? NousTheme.ok : NousTheme.danger).opacity(0.12))
                                    .frame(width: 40, height: 40)
                                Image(systemName: platformIcon(liveNode.platform))
                                    .font(.headline.weight(.semibold))
                                    .foregroundStyle(isOnline ? NousTheme.ok : NousTheme.danger)
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                Text(liveNode.name)
                                    .font(.headline.weight(.semibold))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Text("\(liveNode.platform)/\(liveNode.arch)")
                                    .font(.caption.monospaced())
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                            Spacer()
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(isOnline ? NousTheme.ok : NousTheme.danger)
                                    .frame(width: 7, height: 7)
                                Text(isOnline ? L10n.t("Online", "在线") : L10n.t("Offline", "离线"))
                                    .font(.caption2.weight(.semibold))
                            }
                            .foregroundStyle(isOnline ? NousTheme.ok : NousTheme.danger)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background((isOnline ? NousTheme.ok : NousTheme.danger).opacity(0.13), in: Capsule())
                        }

                        Divider().overlay(NousTheme.hairline)

                        HStack(spacing: 10) {
                            metricTile(
                                title: L10n.t("CPU Load", "CPU 负载"),
                                value: liveNode.cpuLoadPct.map { String(format: "%.0f%%", $0) } ?? "—",
                                icon: "cpu"
                            )
                            metricTile(
                                title: L10n.t("Memory", "内存占用"),
                                value: liveNode.memoryUsedMb.map(formattedMemory) ?? "—",
                                icon: "memorychip"
                            )
                        }

                        if let ver = liveNode.agentVersion?.trimmingCharacters(in: .whitespacesAndNewlines), !ver.isEmpty {
                            detailRow(label: L10n.t("Agent Version", "代理版本"), value: "v\(ver)", monospaced: true)
                        }

                        let heartbeat = L10n.relativeTime(fromMs: liveNode.lastHeartbeat)
                        if !heartbeat.isEmpty {
                            detailRow(label: L10n.t("Last Heartbeat", "最近心跳"), value: heartbeat, monospaced: false)
                        }

                        HStack {
                            Text(L10n.t("Node ID", "节点 ID"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                            Spacer()
                            Button {
                                Haptics.light()
                                #if canImport(UIKit)
                                UIPasteboard.general.string = liveNode.id
                                #endif
                                copiedNodeId = true
                                Task {
                                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                                    copiedNodeId = false
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    Text(liveNode.id)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .lineLimit(1)
                                    Image(systemName: copiedNodeId ? "checkmark" : "doc.on.doc")
                                        .font(.caption2)
                                        .foregroundStyle(copiedNodeId ? NousTheme.ok : NousTheme.accent)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(NousTheme.cardBackground)
                }

                // 2. Providers & Capabilities
                if let caps = liveNode.capabilities {
                    Section(L10n.t("Providers & Capabilities", "模型提供方与能力")) {
                        if !caps.acpProviders.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(L10n.t("ACP Providers", "ACP 提供方"))
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(NousTheme.inkSecondary)
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 6) {
                                        ForEach(caps.acpProviders, id: \.self) { provider in
                                            Text(provider)
                                                .font(.caption2.monospaced().weight(.semibold))
                                                .foregroundStyle(NousTheme.accent)
                                                .padding(.horizontal, 9)
                                                .padding(.vertical, 4)
                                                .background(NousTheme.accentSoft, in: Capsule())
                                        }
                                    }
                                }
                                .scrollClipDisabled()
                            }
                            .padding(.vertical, 2)
                            .listRowBackground(NousTheme.cardBackground)
                        }

                        capabilityStatusRow(
                            title: L10n.t("PTY / Terminal (herdr-core)", "终端 PTY (herdr-core)"),
                            icon: "terminal",
                            available: caps.herdrCore,
                            detail: nil
                        )
                        capabilityStatusRow(
                            title: L10n.t("Agent Browser", "浏览器控制"),
                            icon: "safari",
                            available: caps.agentBrowser,
                            detail: caps.agentBrowserVersion
                        )
                        capabilityStatusRow(
                            title: L10n.t("Desktop CUA", "桌面 CUA 控制"),
                            icon: "cursorarrow.click.2",
                            available: caps.desktopCua?.available == true,
                            detail: caps.desktopCua?.backend
                        )
                        if let sandbox = caps.osSandbox, !sandbox.isEmpty {
                            detailRow(label: L10n.t("OS Sandbox", "系统沙箱"), value: sandbox, monospaced: true)
                                .listRowBackground(NousTheme.cardBackground)
                        }
                        if let cow = caps.cow, !cow.isEmpty {
                            detailRow(label: L10n.t("Copy-on-Write", "写时复制"), value: cow, monospaced: true)
                                .listRowBackground(NousTheme.cardBackground)
                        }
                    }
                }

                // 3. Workspace Roots & Projects
                Section(L10n.t("Workspace Roots (\(nodeProjects.count))", "工作区根目录 (\(nodeProjects.count))")) {
                    if nodeProjects.isEmpty {
                        Text(L10n.t("No registered project roots on this node.", "该节点暂无已注册的项目根目录。"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .listRowBackground(NousTheme.cardBackground)
                    } else {
                        ForEach(nodeProjects) { project in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Image(systemName: "folder.fill")
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.accent)
                                    Text(project.name)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(NousTheme.inkPrimary)
                                    Spacer()
                                    if let branch = project.defaultBranch, !branch.isEmpty {
                                        Text(branch)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(NousTheme.inkSecondary)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background(NousTheme.surfaceSubtle, in: Capsule())
                                    }
                                }
                                Text(project.repoPath)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .textSelection(.enabled)
                            }
                            .padding(.vertical, 2)
                            .listRowBackground(NousTheme.cardBackground)
                        }
                    }
                }

                if !nodeBots.isEmpty {
                    Section(L10n.t("Assigned Bots (\(nodeBots.count))", "关联智能体 (\(nodeBots.count))")) {
                        ForEach(nodeBots) { bot in
                            HStack(spacing: 10) {
                                BotMonogramAvatar(name: bot.name, seed: bot.slug, size: 28)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(bot.name)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(NousTheme.inkPrimary)
                                    Text(bot.defaultModel)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(NousTheme.inkSecondary)
                                }
                            }
                            .listRowBackground(NousTheme.cardBackground)
                        }
                    }
                }

                // 4. Diagnostics & Actions
                Section(L10n.t("Diagnostics & Actions", "诊断与操作")) {
                    Button {
                        runDoctor()
                    } label: {
                        HStack(spacing: 10) {
                            if isRunningDoctor {
                                ProgressView()
                                    .controlSize(.small)
                            } else {
                                Image(systemName: "stethoscope")
                                    .foregroundStyle(isOnline ? NousTheme.accent : NousTheme.inkTertiary)
                            }
                            Text(
                                isRunningDoctor
                                    ? L10n.t("Running Node Doctor…", "正在执行节点体检…")
                                    : L10n.t("Run Node Doctor", "运行节点体检 (Doctor)")
                            )
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(isOnline ? NousTheme.accent : NousTheme.inkTertiary)
                            Spacer()
                        }
                    }
                    .disabled(!isOnline || isRunningDoctor)
                    .accessibilityIdentifier("node-detail-run-doctor-button")
                    .listRowBackground(NousTheme.cardBackground)

                    if let doctorError {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.caption)
                                .foregroundStyle(NousTheme.danger)
                            Text(doctorError)
                                .font(.caption)
                                .foregroundStyle(NousTheme.danger)
                        }
                        .listRowBackground(NousTheme.cardBackground)
                    }

                    if let doctorResult {
                        doctorReportView(doctorResult)
                            .listRowBackground(NousTheme.cardBackground)
                    }

                    if !isOnline {
                        Button(role: .destructive) {
                            guard !isDismissingOffline else { return }
                            Haptics.warning()
                            isDismissingOffline = true
                            Task {
                                await store.dismissOfflineNode(liveNode)
                                isDismissingOffline = false
                                dismiss()
                            }
                        } label: {
                            HStack(spacing: 10) {
                                if isDismissingOffline {
                                    ProgressView()
                                        .controlSize(.small)
                                } else {
                                    Image(systemName: "xmark.circle")
                                }
                                Text(L10n.t("Dismiss Offline", "忽略离线告警"))
                                    .font(.subheadline.weight(.semibold))
                            }
                            .foregroundStyle(NousTheme.danger)
                        }
                        .disabled(isDismissingOffline)
                        .accessibilityIdentifier("node-detail-dismiss-offline-button")
                        .listRowBackground(NousTheme.cardBackground)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(NousTheme.surface.ignoresSafeArea())
            .navigationTitle(liveNode.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("node-detail-done-button")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("node-detail-sheet")
    }

    private func runDoctor() {
        guard isOnline, !isRunningDoctor else { return }
        Haptics.medium()
        isRunningDoctor = true
        doctorError = nil
        Task {
            do {
                let res = try await store.runNodeDoctor(nodeId: liveNode.id)
                Haptics.success()
                doctorResult = res
            } catch {
                Haptics.error()
                doctorError = error.localizedDescription
            }
            isRunningDoctor = false
        }
    }

    @ViewBuilder
    private func doctorReportView(_ value: JSONValue) -> some View {
        let reportObj = value["report"]?.objectValue ?? value.objectValue ?? [:]
        let isOk = value["ok"]?.boolValue ?? (reportObj["status"]?.stringValue == "healthy")
        let statusText = reportObj["status"]?.stringValue
            ?? (isOk ? L10n.t("Healthy", "健康") : L10n.t("Attention Needed", "需要关注"))
        let summaryLines = extractDoctorSummaryLines(reportObj)

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: isOk ? "checkmark.shield.fill" : "exclamationmark.shield.fill")
                    .font(.subheadline)
                    .foregroundStyle(isOk ? NousTheme.ok : NousTheme.warn)
                Text(L10n.t("Doctor Report", "体检报告"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Spacer()
                Text(statusText)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(isOk ? NousTheme.ok : NousTheme.warn)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .background((isOk ? NousTheme.ok : NousTheme.warn).opacity(0.13), in: Capsule())
            }

            if !summaryLines.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(summaryLines.enumerated()), id: \.offset) { _, item in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(item.label)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(NousTheme.inkSecondary)
                            Spacer(minLength: 6)
                            if let isHealthy = item.statusBool {
                                HStack(spacing: 4) {
                                    Image(systemName: isHealthy ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                                        .font(.system(size: 10))
                                    Text(item.value)
                                        .font(.caption2.weight(.semibold))
                                }
                                .foregroundStyle(isHealthy ? NousTheme.ok : NousTheme.warn)
                            } else {
                                Text(item.value)
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .multilineTextAlignment(.trailing)
                            }
                        }
                    }
                }
                .padding(10)
                .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            }
        }
        .padding(.vertical, 2)
    }

    private func extractDoctorSummaryLines(_ dict: [String: JSONValue]) -> [(label: String, value: String, statusBool: Bool?)] {
        var rows: [(label: String, value: String, statusBool: Bool?)] = []
        if let checks = dict["checks"]?.arrayValue {
            for check in checks.prefix(8) {
                let rawName = check["name"]?.stringValue ?? check["id"]?.stringValue ?? "check"
                let okBool = check["ok"]?.boolValue ?? (check["status"]?.stringValue?.lowercased() == "ok" ? true : nil)
                let status = check["status"]?.stringValue
                    ?? (okBool == true ? L10n.t("OK", "正常") : (okBool == false ? L10n.t("Attention", "异常") : ""))
                let detail = check["message"]?.stringValue ?? check["detail"]?.stringValue ?? status
                if !detail.isEmpty {
                    rows.append((label: humanizeDoctorKey(rawName), value: detail, statusBool: okBool))
                }
            }
        }
        if rows.isEmpty {
            let preferredKeys = ["platform", "arch", "checkedAt", "summary", "sandbox", "browser", "pty", "nodeId"]
            for key in preferredKeys {
                if let val = dict[key], let formatted = formatScalar(val, key: key) {
                    rows.append((label: humanizeDoctorKey(key), value: formatted.text, statusBool: formatted.boolValue))
                }
            }
            for key in dict.keys.sorted() where !preferredKeys.contains(key) && key != "status" && key != "checks" {
                if let val = dict[key], let formatted = formatScalar(val, key: key) {
                    rows.append((label: humanizeDoctorKey(key), value: formatted.text, statusBool: formatted.boolValue))
                }
                if rows.count >= 8 { break }
            }
        }
        return rows
    }

    private func humanizeDoctorKey(_ raw: String) -> String {
        switch raw.lowercased() {
        case "nodeid", "node_id": return L10n.t("Node ID", "节点 ID")
        case "platform": return L10n.t("Operating System", "操作系统")
        case "arch": return L10n.t("Architecture", "架构")
        case "checkedat", "checked_at": return L10n.t("Checked At", "体检时间")
        case "summary": return L10n.t("Summary", "诊断摘要")
        case "sandbox", "ossandbox", "os_sandbox": return L10n.t("OS Sandbox", "系统沙箱")
        case "browser", "agentbrowser", "agent_browser": return L10n.t("Browser Engine", "浏览器引擎")
        case "pty", "herdrcore", "herdr_core": return L10n.t("Terminal PTY", "终端 PTY")
        case "acp", "acpproviders", "acp_providers": return L10n.t("ACP Providers", "ACP 提供方")
        default:
            // Convert camelCase / snake_case / kebab-case into Title Case words
            let spaced = raw
                .replacingOccurrences(of: "_", with: " ")
                .replacingOccurrences(of: "-", with: " ")
                .replacingOccurrences(of: #"([a-z])([A-Z])"#, with: "$1 $2", options: .regularExpression)
            return spaced
                .split(separator: " ")
                .map { $0.prefix(1).uppercased() + $0.dropFirst().lowercased() }
                .joined(separator: " ")
        }
    }

    private func formatScalar(_ value: JSONValue, key: String) -> (text: String, boolValue: Bool?)? {
        switch value {
        case .string(let s):
            return s.isEmpty ? nil : (s, nil)
        case .bool(let b):
            return (b ? L10n.t("Ready", "正常") : L10n.t("Unavailable", "不可用"), b)
        case .number(let n):
            if key.lowercased().hasSuffix("at"), n > 1_000_000_000_000 {
                return (Date(timeIntervalSince1970: n / 1000.0).formatted(date: .abbreviated, time: .shortened), nil)
            }
            return (n.rounded() == n ? String(Int64(n)) : String(format: "%.2f", n), nil)
        case .array(let arr):
            return arr.isEmpty ? nil : (L10n.t("\(arr.count) items", "\(arr.count) 项"), nil)
        case .object, .null:
            return nil
        }
    }

    private func metricTile(title: String, value: String, icon: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Image(systemName: icon)
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkTertiary)
                Text(title)
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
            }
            Text(value)
                .font(.subheadline.monospacedDigit().weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func detailRow(label: String, value: String, monospaced: Bool) -> some View {
        HStack {
            Text(label)
                .font(.caption)
                .foregroundStyle(NousTheme.inkSecondary)
            Spacer()
            Text(value)
                .font(monospaced ? .caption.monospaced().weight(.medium) : .caption.weight(.medium))
                .foregroundStyle(NousTheme.inkPrimary)
        }
    }

    private func capabilityStatusRow(title: String, icon: String, available: Bool, detail: String?) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.caption)
                .foregroundStyle(available ? NousTheme.ok : NousTheme.inkTertiary)
                .frame(width: 18)
            Text(title)
                .font(.caption.weight(.medium))
                .foregroundStyle(NousTheme.inkPrimary)
            Spacer()
            if let detail, !detail.isEmpty, available {
                Text(detail)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkSecondary)
            }
            Text(available ? L10n.t("Ready", "就绪") : L10n.t("Unavailable", "不可用"))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(available ? NousTheme.ok : NousTheme.inkTertiary)
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background((available ? NousTheme.ok : NousTheme.inkTertiary).opacity(0.12), in: Capsule())
        }
        .listRowBackground(NousTheme.cardBackground)
    }

    private func formattedMemory(_ memMb: Double) -> String {
        memMb >= 1024 ? String(format: "%.1f GB", memMb / 1024.0) : String(format: "%.0f MB", memMb)
    }

    private func platformIcon(_ platform: String) -> String {
        switch platform.lowercased() {
        case "darwin", "macos": return "apple.logo"
        case "win32", "windows": return "desktopcomputer"
        default: return "terminal"
        }
    }
}

private struct SoftBottomScrollEdgeModifier: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.scrollEdgeEffectStyle(.soft, for: .bottom)
        } else {
            content
        }
    }
}

private struct ConditionalWorkstreamNavigationDestination: ViewModifier {
    let enabled: Bool
    @Binding var selectedWorkstreamId: String?
    @Binding var selectedPluginTarget: PluginNavigationTarget?
    let store: MultiHubStore
    let onSelectSession: ((String) -> Void)?

    func body(content: Content) -> some View {
        if enabled {
            content
                .navigationDestination(item: $selectedWorkstreamId) { wsId in
                    WorkstreamDetailView(
                        store: store,
                        workstreamId: wsId,
                        onSelectSession: onSelectSession ?? { sessionId in
                            store.selectedWorkstreamId = nil
                            store.selectedTab = .sessions
                            store.selectedSessionId = sessionId
                        }
                    )
                }
                .navigationDestination(item: $selectedPluginTarget) { target in
                    PluginCanvasView(
                        store: store,
                        pluginId: target.pluginId,
                        surfaceId: target.surfaceId,
                        slot: target.slot,
                        workstreamId: target.workstreamId,
                        onOpenWorkstream: { wsId in
                            store.selectedPluginTarget = nil
                            store.selectedWorkstreamId = wsId
                        },
                        onOpenSession: onSelectSession ?? { sessionId in
                            store.selectedPluginTarget = nil
                            store.selectedWorkstreamId = nil
                            store.selectedTab = .sessions
                            store.selectedSessionId = sessionId
                            Task { await store.openSession(sessionId) }
                        }
                    )
                }
        } else {
            content
        }
    }
}
