import NousCore
import SwiftUI

struct FleetView: View {
    @Bindable var store: MultiHubStore
    let onOpenSettings: () -> Void
    let onVoiceForBot: (BotSummary) -> Void
    var onSelectSession: ((String) -> Void)? = nil
    var useInlineWorkstreamNavigation: Bool = true
    var onSelectWorkstream: ((String) -> Void)? = nil

    @State private var showCronEditor = false
    @State private var confirmDeleteCronJob: CronJobRecord? = nil

    private func latestSession(for bot: BotSummary) -> SessionSummary? {
        store.snapshot.sessions
            .filter { $0.botId == bot.id && !$0.archived && $0.rolledOverTo == nil }
            .sorted(by: { $0.updatedAt > $1.updatedAt })
            .first
    }

    var body: some View {
        List {
            // 1. Bots Section
            Section {
                if store.snapshot.bots.isEmpty {
                    Text(L10n.t("No Bots loaded. Pull to refresh or pair a Hub.", "暂无智能体，下拉刷新或配对 Hub。"))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                } else {
                    ForEach(store.snapshot.bots) { bot in
                        botCard(bot)
                    }
                }
            } header: {
                Text(L10n.t("Bots (\(store.snapshot.bots.count))", "智能体 (\(store.snapshot.bots.count))"))
                    .font(.caption.weight(.semibold))
            }

            // 2. Active Workstreams Section
            if !store.snapshot.workstreams.isEmpty {
                Section {
                    ForEach(store.snapshot.workstreams.filter { $0.status != "archived" }) { ws in
                        workstreamRow(ws)
                    }
                } header: {
                    Text(L10n.t("Workstreams (\(store.snapshot.workstreams.filter { $0.status != "archived" }.count))", "工作流 (\(store.snapshot.workstreams.filter { $0.status != "archived" }.count))"))
                        .font(.caption.weight(.semibold))
                }
            }

            // 3. Scheduled Wakeups & Cron Jobs
            Section {
                if store.cronJobs.isEmpty {
                    HStack(spacing: 10) {
                        Image(systemName: "clock.badge.plus")
                            .foregroundStyle(NousTheme.inkTertiary)
                        Text(L10n.t("No scheduled wakeups or cron jobs yet. Tap + to create one.", "暂无定时任务，点击右上角 + 创建单次唤醒或周期任务。"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .padding(.vertical, 2)
                } else {
                    ForEach(store.cronJobs) { job in
                        cronJobRow(job)
                    }
                }
            } header: {
                HStack(alignment: .center) {
                    Text(L10n.t("Scheduled Wakeups & Cron (\(store.cronJobs.count))", "定时唤醒与计划任务 (\(store.cronJobs.count))"))
                        .font(.caption.weight(.semibold))
                    Spacer()
                    Button {
                        Haptics.light()
                        showCronEditor = true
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

            // 4. Execution Nodes
            Section {
                ForEach(store.snapshot.nodes) { node in
                    nodeRow(node)
                }
            } header: {
                Text(L10n.t("Execution Nodes (\(store.snapshot.nodes.count))", "执行节点 (\(store.snapshot.nodes.count))"))
                    .font(.caption.weight(.semibold))
            }

            // 5. Hubs & Security Settings Entry
            Section {
                Button {
                    Haptics.light()
                    onOpenSettings()
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "gearshape.fill")
                            .foregroundStyle(NousTheme.accent)
                        Text(L10n.t("Hubs, Storage, Push & Appearance", "Hub、存储、推送与外观设置"))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                }
                .accessibilityIdentifier("fleet-open-settings-button")
            } header: {
                Text(L10n.t("Hub & Security", "Hub 与安全"))
                    .font(.caption.weight(.semibold))
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(NousTheme.surface)
        .navigationTitle(L10n.tabFleet())
        .accessibilityIdentifier("fleet-list")
        .toolbar {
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
        .refreshable {
            await store.refreshActiveHub()
        }
        .modifier(ConditionalWorkstreamNavigationDestination(
            enabled: useInlineWorkstreamNavigation,
            selectedWorkstreamId: $store.selectedWorkstreamId,
            store: store,
            onSelectSession: onSelectSession
        ))
        .sheet(isPresented: $showCronEditor) {
            CronEditorSheetView(store: store)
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
    }

    // MARK: - Bot Card

    @ViewBuilder
    private func botCard(_ bot: BotSummary) -> some View {
        let active = latestSession(for: bot)
        let node = store.snapshot.nodes.first(where: { $0.id == bot.defaultNodeId })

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
                    Haptics.medium()
                    Task { await store.startNewSession(botId: bot.id) }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "plus.bubble")
                            .font(.caption2.weight(.semibold))
                        Text(L10n.t("New Chat", "新对话"))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(NousTheme.accent)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(NousTheme.accentSoft, in: Capsule())
                    .overlay(Capsule().strokeBorder(NousTheme.accent.opacity(0.28), lineWidth: 0.75))
                }
                .buttonStyle(.plain)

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
                    .buttonStyle(.plain)
                }

                Spacer()

                Button {
                    Haptics.light()
                    onVoiceForBot(bot)
                } label: {
                    Image(systemName: "mic.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .padding(7)
                        .background(NousTheme.accentSoft, in: Circle())
                }
                .buttonStyle(.plain)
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

        return HStack(alignment: .center, spacing: 10) {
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

                    if !job.enabled {
                        Text(L10n.t("Paused", "已暂停"))
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(NousTheme.warn)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(NousTheme.warn.opacity(0.13), in: Capsule())
                    }
                }
                if job.scheduleMode == "once", let runAt = job.runAt {
                    Text(L10n.t("One-shot · ", "单次唤醒 · ") + Date(timeIntervalSince1970: TimeInterval(runAt) / 1000).formatted(date: .abbreviated, time: .shortened))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                } else {
                    Text("\(job.cronExpr)\(job.timezone.map { " · \($0)" } ?? "")")
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkSecondary)
                }
            }

            Spacer(minLength: 4)

            Button {
                Haptics.selection()
                Task { await store.toggleCronJobEnabled(job) }
            } label: {
                Image(systemName: job.enabled ? "pause.fill" : "play.circle")
                    .font(.caption)
                    .foregroundStyle(job.enabled ? NousTheme.inkSecondary : NousTheme.ok)
                    .padding(7)
                    .background(NousTheme.surfaceElevated, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(job.enabled ? L10n.t("Pause schedule", "暂停定时任务") : L10n.t("Resume schedule", "恢复定时任务"))
            .accessibilityIdentifier("cron-toggle-\(job.id)")

            Button {
                Haptics.medium()
                Task { await store.runCronJob(job) }
            } label: {
                Image(systemName: "play.fill")
                    .font(.caption)
                    .foregroundStyle(NousTheme.accent)
                    .padding(7)
                    .background(NousTheme.accentSoft, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Run now", "立即执行"))
            .accessibilityIdentifier("cron-run-\(job.id)")
        }
        .padding(.vertical, 2)
        .opacity(job.enabled ? 1.0 : 0.78)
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
                Haptics.selection()
                Task { await store.toggleCronJobEnabled(job) }
            } label: {
                Label(
                    job.enabled ? L10n.t("Pause", "暂停") : L10n.t("Resume", "恢复"),
                    systemImage: job.enabled ? "pause.circle" : "play.circle"
                )
            }
            Button {
                Haptics.medium()
                Task { await store.runCronJob(job) }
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

    // MARK: - Execution Node Row

    private func nodeRow(_ node: NodeSummary) -> some View {
        let isOnline = node.status == "online"
        return VStack(alignment: .leading, spacing: 6) {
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
                    Text("\(node.platform)/\(node.arch) · v\(node.agentVersion ?? "?") · \(L10n.relativeTime(fromMs: node.lastHeartbeat))")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                }

                Spacer()

                VStack(alignment: .trailing, spacing: 2) {
                    if let cpu = node.cpuLoadPct {
                        Text(String(format: "CPU %.0f%%", cpu))
                            .font(.caption2.monospacedDigit().weight(.medium))
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    if let memMb = node.memoryUsedMb {
                        Text(memMb >= 1024 ? String(format: "%.1f GB", memMb / 1024.0) : String(format: "%.0f MB", memMb))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                }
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
            }
        }
        .padding(.vertical, 3)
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

private struct ConditionalWorkstreamNavigationDestination: ViewModifier {
    let enabled: Bool
    @Binding var selectedWorkstreamId: String?
    let store: MultiHubStore
    let onSelectSession: ((String) -> Void)?

    func body(content: Content) -> some View {
        if enabled {
            content.navigationDestination(item: $selectedWorkstreamId) { wsId in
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
        } else {
            content
        }
    }
}
