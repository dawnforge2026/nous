import NousCore
import SwiftUI

/// Adaptive 3-column Calm Precision cockpit for iPad (`.regular` horizontal size class).
/// Keeps Sidebar (Brand + Hub Switcher + Navigation + Quick Pinned/Running Sessions + Voice Trigger),
/// Content (`Needs You`, `Sessions`, or `Fleet`), and Detail (live `ConversationDetailView` or Calm empty state)
/// side-by-side without losing context.
struct iPadCockpitView: View {
    @Bindable var store: MultiHubStore
    var startConversationAtTop: Bool = false
    let onOpenHubSwitcher: () -> Void
    let onOpenPairHub: () -> Void
    let onOpenSettings: () -> Void
    let onOpenVoice: (BotSummary?) -> Void
    var onDismissActiveModal: (() -> Void)? = nil

    nonisolated private static func navigationSplitVisibility(
        for mode: IPadSplitVisibilityMode
    ) -> NavigationSplitViewVisibility {
        switch mode {
        case .all: return .all
        case .doubleColumn: return .doubleColumn
        case .detailOnly: return .detailOnly
        case .automatic: return .automatic
        }
    }

    @State private var columnVisibility: NavigationSplitViewVisibility = iPadCockpitView.navigationSplitVisibility(
        for: IPadSplitVisibilityMode.defaultInitial
    )
    @State private var showNewSessionSheet = false
    @State private var customNewSessionInitialBotId: String? = nil
    @State private var isCreatingQuickSession = false

    private var splitVisibilityMode: IPadSplitVisibilityMode {
        switch columnVisibility {
        case .all: return .all
        case .doubleColumn: return .doubleColumn
        case .detailOnly: return .detailOnly
        default: return .automatic
        }
    }

    private func applySplitVisibilityMode(_ mode: IPadSplitVisibilityMode) {
        columnVisibility = Self.navigationSplitVisibility(for: mode)
    }

    private func toggleFullWidthDetail() {
        Haptics.light()
        let nextMode = splitVisibilityMode.toggledFullWidth()
        withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
            applySplitVisibilityMode(nextMode)
        }
    }

    private var emptyComposeAction: SmartNewSessionPlanner.ComposeAction {
        SmartNewSessionPlanner.resolveComposeAction(
            filter: .all,
            bots: store.snapshot.bots,
            lastCreatedBotId: store.lastCreatedBotId
        )
    }

    private func quickCreateSession(
        botId: String,
        projectId: String? = nil,
        workstreamId: String? = nil
    ) {
        guard !isCreatingQuickSession else { return }
        Haptics.medium()
        isCreatingQuickSession = true
        Task {
            let ok = await store.startNewSession(
                botId: botId,
                projectId: projectId,
                workstreamId: workstreamId
            )
            isCreatingQuickSession = false
            if !ok {
                Haptics.error()
            }
        }
    }

    private func openCustomNewSessionSheet(preferredBotId: String? = nil) {
        Haptics.light()
        customNewSessionInitialBotId = preferredBotId ?? store.lastCreatedBotId
        showNewSessionSheet = true
    }

    private func handleCommandNNewSession() {
        let activeSession = store.selectedSessionId.flatMap { sid in
            store.snapshot.sessions.first(where: { $0.id == sid })
        }
        if let target = SmartNewSessionPlanner.resolveInConversationNewSession(
            session: activeSession,
            bots: store.snapshot.bots
        ) {
            quickCreateSession(
                botId: target.botId,
                projectId: target.projectId,
                workstreamId: target.workstreamId
            )
            return
        }
        if case .directCreate(let botId) = emptyComposeAction {
            quickCreateSession(botId: botId)
            return
        }
        openCustomNewSessionSheet()
    }

    private var quickSidebarSessions: [SessionSummary] {
        let nonArchived = store.snapshot.sessions.filter {
            !$0.isSidechatSession
                && !$0.archived
                && ($0.rolledOverTo == nil || $0.rolledOverTo?.isEmpty == true)
        }
        let prioritized = nonArchived.filter {
            $0.pinned
                || $0.effectiveDerivedState == .running
                || $0.effectiveDerivedState == .needsYou
                || $0.hasActiveSidechats
        }
        return Array(
            prioritized
                .sorted { lhs, rhs in
                    if lhs.pinned != rhs.pinned { return lhs.pinned }
                    return lhs.updatedAt > rhs.updatedAt
                }
                .prefix(6)
        )
    }

    private var quickSidebarCollabRooms: [CollabRoomSummary] {
        guard !store.collabRoomsUnsupportedByHub else { return [] }
        return Array(
            store.collabRooms
                .filter { $0.room.status != .archived }
                .sorted { $0.room.updatedAt > $1.room.updatedAt }
                .prefix(4)
        )
    }

    private var activeSessionsCount: Int {
        store.snapshot.sessions.filter {
            !$0.isSidechatSession
                && !$0.archived
                && (
                    $0.effectiveDerivedState == .running
                        || $0.effectiveDerivedState == .needsYou
                        || $0.effectiveDerivedState == .waitingWakeup
                        || $0.effectiveDerivedState == .waitingDelegation
                        || $0.hasActiveSidechats
                )
        }.count
    }

    private var onlineNodesCount: Int {
        store.snapshot.nodes.filter { $0.status == "online" }.count
    }

    var body: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            sidebarColumn
                .navigationSplitViewColumnWidth(min: 236, ideal: 260, max: 300)
        } content: {
            contentColumn
                .offlineReconnectInset(store: store)
                .navigationSplitViewColumnWidth(min: 280, ideal: 320, max: 400)
        } detail: {
            detailColumn
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        let isFullWidth = splitVisibilityMode.isDetailFullWidth
                        Button {
                            toggleFullWidthDetail()
                        } label: {
                            Image(systemName: isFullWidth ? "sidebar.leading" : "arrow.up.left.and.arrow.down.right")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                        }
                        .help(
                            isFullWidth
                                ? L10n.t("Show Left Panel (⌘\\)", "展开左侧栏 (⌘\\)")
                                : L10n.t("Expand Content (⌘\\)", "收起左侧栏 (⌘\\)")
                        )
                        .accessibilityLabel(
                            isFullWidth
                                ? L10n.t("Show Left Panel", "展开左侧栏")
                                : L10n.t("Expand Content", "收起左侧栏")
                        )
                        .accessibilityIdentifier("ipad-toggle-full-width-button")
                    }

                    if splitVisibilityMode.showsDetailToolbarHubSwitcher {
                        ToolbarItemGroup(placement: .topBarTrailing) {
                            HubSwitcherMenu(
                                store: store,
                                onOpenPair: onOpenPairHub,
                                onOpenManageHubs: onOpenHubSwitcher,
                                onOpenSettings: onOpenSettings,
                                accessibilityId: "ipad-collapsed-hub-switcher"
                            ) {
                                ConnectionBadgeCapsule(
                                    hubName: store.activeHub?.cleanDisplayName ?? L10n.t("Pair Hub", "配对 Hub"),
                                    status: store.connectionStatus,
                                    pendingCount: store.snapshot.inbox.actionableCount,
                                    inNativeToolbar: true
                                )
                                .contentShape(Rectangle())
                            }

                            Button {
                                Haptics.light()
                                onOpenVoice(nil)
                            } label: {
                                Image(systemName: "mic")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(NousTheme.accent)
                            }
                            .accessibilityLabel(L10n.t("Voice Dispatch", "语音派单"))
                            .accessibilityIdentifier("ipad-collapsed-voice-button")
                        }
                    }
                }
        }
        .navigationSplitViewStyle(.balanced)
        .tint(NousTheme.accent)
        .background {
            // Hardware keyboard shortcuts: ⌘N New Session, ⌘K Switch Hub, ⌘\ Toggle Full Width, ⌘1/2/3 Tabs, ⌘R Refresh, ⇧⌘V Voice, Esc Dismiss
            Group {
                Button("") {
                    handleCommandNNewSession()
                }
                .keyboardShortcut("n", modifiers: .command)

                Button("") {
                    Haptics.light()
                    onOpenHubSwitcher()
                }
                .keyboardShortcut("k", modifiers: .command)

                Button("") {
                    toggleFullWidthDetail()
                }
                .keyboardShortcut("\\", modifiers: .command)

                Button("") {
                    Haptics.selection()
                    store.selectedTab = .sessions
                }
                .keyboardShortcut("1", modifiers: .command)

                Button("") {
                    Haptics.selection()
                    store.selectedTab = .needsYou
                }
                .keyboardShortcut("2", modifiers: .command)

                Button("") {
                    Haptics.selection()
                    store.selectedTab = .fleet
                }
                .keyboardShortcut("3", modifiers: .command)

                Button("") {
                    Haptics.light()
                    Task { await store.refreshActiveHub() }
                }
                .keyboardShortcut("r", modifiers: .command)

                Button("") {
                    Haptics.medium()
                    onOpenVoice(nil)
                }
                .keyboardShortcut("v", modifiers: [.command, .shift])

                Button("") {
                    if showNewSessionSheet {
                        showNewSessionSheet = false
                    } else {
                        onDismissActiveModal?()
                    }
                }
                .keyboardShortcut(.escape, modifiers: [])
            }
            .frame(width: 0, height: 0)
            .opacity(0)
            .accessibilityHidden(true)
        }
        .sheet(isPresented: $showNewSessionSheet, onDismiss: {
            customNewSessionInitialBotId = nil
        }) {
            NewSessionSheetView(
                store: store,
                initialBotId: customNewSessionInitialBotId ?? store.lastCreatedBotId
            )
        }
        .onChange(of: store.selectedSessionId) { _, nextSessionId in
            if nextSessionId != nil {
                store.selectedWorkstreamId = nil
                store.selectedPluginTarget = nil
                store.selectedCollabRoomId = nil
            } else {
                store.pendingHighlightTurnIndex = nil
            }
        }
        .onChange(of: store.selectedWorkstreamId) { _, nextWorkstreamId in
            if nextWorkstreamId != nil {
                store.selectedPluginTarget = nil
                store.selectedCollabRoomId = nil
            }
        }
        .onChange(of: store.selectedCollabRoomId) { _, nextRoomId in
            if nextRoomId != nil {
                store.selectedSessionId = nil
                store.selectedWorkstreamId = nil
                store.selectedPluginTarget = nil
            }
        }
    }

    // MARK: - Sidebar Column

    private var sidebarColumn: some View {
        List {
            // Brand Header + Active Hub Switcher Pill
            Section {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 10) {
                        PrismFacetMark(size: 34, showTileBackground: true)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("Nous")
                                .font(.headline.weight(.bold))
                                .foregroundStyle(NousTheme.inkPrimary)
                            Text(L10n.t("Agent OS Cockpit", "智能体控制台"))
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        Spacer(minLength: 4)
                    }

                    HubSwitcherMenu(
                        store: store,
                        onOpenPair: onOpenPairHub,
                        onOpenManageHubs: onOpenHubSwitcher,
                        onOpenSettings: onOpenSettings,
                        accessibilityId: "ipad-sidebar-hub-switcher"
                    ) {
                        HStack(spacing: 8) {
                            ConnectionBadgeCapsule(
                                hubName: store.activeHub?.cleanDisplayName ?? L10n.t("Pair Hub", "配对 Hub"),
                                status: store.connectionStatus,
                                pendingCount: store.snapshot.inbox.actionableCount,
                                inNativeToolbar: false
                            )
                            Spacer(minLength: 0)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.vertical, 4)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 4, leading: 6, bottom: 4, trailing: 6))
            }

            // Primary Navigation (Sessions first as default landing workspace)
            Section(L10n.t("Workspace", "工作台")) {
                sidebarNavRow(
                    title: L10n.tabSessions(),
                    icon: "bubble.left.and.bubble.right.fill",
                    isSelected: store.selectedTab == .sessions,
                    badgeCount: activeSessionsCount,
                    badgeTint: NousTheme.primaryButtonBg,
                    identifier: "ipad-sidebar-sessions"
                ) {
                    store.selectedTab = .sessions
                }

                sidebarNavRow(
                    title: L10n.tabNeedsYou(),
                    icon: "exclamationmark.bubble.fill",
                    isSelected: store.selectedTab == .needsYou,
                    badgeCount: store.snapshot.inbox.actionableCount,
                    badgeTint: NousTheme.warnButtonBg,
                    identifier: "ipad-sidebar-needs-you"
                ) {
                    store.selectedTab = .needsYou
                }

                sidebarNavRow(
                    title: L10n.tabFleet(),
                    icon: "cpu.fill",
                    isSelected: store.selectedTab == .fleet,
                    badgeCount: 0,
                    badgeTint: NousTheme.delegationButtonBg,
                    identifier: "ipad-sidebar-fleet"
                ) {
                    store.selectedTab = .fleet
                }

                Button {
                    Haptics.light()
                    onOpenSettings()
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "gearshape.fill")
                            .font(.subheadline)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .frame(width: 22)
                        Text(L10n.t("Settings", "设置"))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Spacer()
                    }
                    .padding(.vertical, 4)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("ipad-sidebar-settings")
            }

            // Quick Active Collab Rooms
            if !quickSidebarCollabRooms.isEmpty {
                Section(L10n.t("Collab Rooms", "多人协作室")) {
                    ForEach(quickSidebarCollabRooms) { summary in
                        let isSelected = store.selectedCollabRoomId == summary.id
                        Button {
                            Haptics.selection()
                            store.openCollabRoom(summary.id)
                        } label: {
                            HStack(spacing: 9) {
                                ZStack {
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(NousTheme.avatarTint(for: summary.id).opacity(0.16))
                                        .frame(width: 26, height: 26)
                                    Image(systemName: summary.room.kind == .council ? "scale.3d" : "person.3.fill")
                                        .font(.system(size: 11, weight: .bold))
                                        .foregroundStyle(NousTheme.avatarTint(for: summary.id))
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(summary.room.title)
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(isSelected ? NousTheme.accent : NousTheme.inkPrimary)
                                        .lineLimit(1)
                                    Text(L10n.t(
                                        "\(summary.room.kind.rawValue.capitalized) · \(max(1, summary.memberCount)) members",
                                        "\(summary.room.kind.rawValue.capitalized) · \(max(1, summary.memberCount)) 成员"
                                    ))
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .lineLimit(1)
                                }
                                Spacer(minLength: 4)
                                PulsingStatusDot(
                                    color: summary.isLiveActive ? NousTheme.ok : NousTheme.warn,
                                    isPulsing: summary.isLiveActive,
                                    size: 6
                                )
                            }
                            .padding(.vertical, 3)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(
                            isSelected
                                ? RoundedRectangle(cornerRadius: 10, style: .continuous).fill(NousTheme.accentSoft)
                                : nil
                        )
                        .accessibilityIdentifier("ipad-sidebar-room-\(summary.id)")
                    }
                }
            }

            // Quick Pinned & Running Sessions
            if !quickSidebarSessions.isEmpty {
                Section(L10n.t("Pinned & Active", "置顶与活跃")) {
                    ForEach(quickSidebarSessions) { session in
                        let isSelected = store.selectedSessionId == session.id
                        let bot = store.snapshot.bots.first(where: { $0.id == session.botId })
                        let activeSidechats = session.activeSidechatsCount ?? 0
                        let isParentIdleWithSidechats = session.effectiveDerivedState == .idle && activeSidechats > 0
                        let sidechatLabel = activeSidechats > 1
                            ? L10n.t("SideChat ×\(activeSidechats)", "旁聊 ×\(activeSidechats)")
                            : L10n.t("SideChat running", "旁聊运行中")
                        Button {
                            Haptics.selection()
                            store.pendingHighlightTurnIndex = nil
                            store.selectedWorkstreamId = nil
                            store.selectedPluginTarget = nil
                            Task { await store.openSession(session.id) }
                        } label: {
                            HStack(spacing: 9) {
                                BotMonogramAvatar(
                                    name: bot?.name ?? session.botId,
                                    seed: bot?.slug ?? session.botId,
                                    size: 26
                                )
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 4) {
                                        if session.pinned {
                                            Image(systemName: "pin.fill")
                                                .font(.system(size: 9))
                                                .foregroundStyle(NousTheme.accent)
                                        }
                                        Text(session.displayTitle)
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(isSelected ? NousTheme.accent : NousTheme.inkPrimary)
                                            .lineLimit(1)
                                    }
                                    HStack(spacing: 4) {
                                        if isParentIdleWithSidechats {
                                            Text(sidechatLabel)
                                                .font(.caption2.weight(.medium))
                                                .foregroundStyle(NousTheme.accent)
                                                .lineLimit(1)
                                        } else {
                                            Text(L10n.sessionState(session.effectiveDerivedState))
                                                .font(.caption2)
                                                .foregroundStyle(stateDotColor(session.effectiveDerivedState))
                                                .lineLimit(1)
                                            if activeSidechats > 0 {
                                                Text("· \(sidechatLabel)")
                                                    .font(.caption2.weight(.medium))
                                                    .foregroundStyle(NousTheme.accent)
                                                    .lineLimit(1)
                                            }
                                        }
                                    }
                                }
                                Spacer(minLength: 4)
                                PulsingStatusDot(
                                    color: isParentIdleWithSidechats ? NousTheme.accent : stateDotColor(session.effectiveDerivedState),
                                    isPulsing: session.effectiveDerivedState == .running || activeSidechats > 0,
                                    size: 6
                                )
                            }
                            .padding(.vertical, 3)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(
                            isSelected
                                ? RoundedRectangle(cornerRadius: 10, style: .continuous).fill(NousTheme.accentSoft)
                                : nil
                        )
                        .accessibilityIdentifier("ipad-sidebar-session-\(session.id)")
                    }
                }
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .background(NousTheme.surface)
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: 8) {
                Divider().overlay(NousTheme.hairline)
                Button {
                    Haptics.medium()
                    onOpenVoice(nil)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "mic.fill")
                            .font(.subheadline.weight(.semibold))
                        Text(L10n.t("Voice Dispatch", "语音派单"))
                            .font(.subheadline.weight(.semibold))
                        Spacer()
                        Image(systemName: "waveform")
                            .font(.caption)
                            .opacity(0.85)
                    }
                    .foregroundStyle(NousTheme.primaryButtonFg)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(NousTheme.primaryButtonBg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("ipad-sidebar-voice-button")
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 12)
            .padding(.top, 4)
            .background(NousTheme.surface)
        }
        .navigationBarTitleDisplayMode(.inline)
    }

    private func sidebarNavRow(
        title: String,
        icon: String,
        isSelected: Bool,
        badgeCount: Int,
        badgeTint: Color,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            Haptics.selection()
            action()
        } label: {
            HStack(spacing: 10) {
                Image(systemName: icon)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isSelected ? NousTheme.accent : NousTheme.inkSecondary)
                    .frame(width: 22)
                Text(title)
                    .font(.subheadline.weight(isSelected ? .semibold : .medium))
                    .foregroundStyle(isSelected ? NousTheme.accent : NousTheme.inkPrimary)
                Spacer()
                if badgeCount > 0 {
                    Text("\(badgeCount)")
                        .font(.caption2.monospacedDigit().weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(badgeTint, in: Capsule())
                }
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(
            isSelected
                ? RoundedRectangle(cornerRadius: 10, style: .continuous).fill(NousTheme.accentSoft)
                : nil
        )
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Content Column

    @ViewBuilder
    private var contentColumn: some View {
        switch store.selectedTab {
        case .needsYou:
            NeedsYouView(
                store: store,
                onSelectSession: { sessionId in
                    store.pendingHighlightTurnIndex = nil
                    store.selectedWorkstreamId = nil
                    Task { await store.openSession(sessionId) }
                }
            )
        case .sessions:
            SessionsListView(
                store: store,
                startConversationAtTop: startConversationAtTop,
                useInlineNavigationDestination: false
            )
        case .fleet:
            FleetView(
                store: store,
                onOpenSettings: onOpenSettings,
                onVoiceForBot: onOpenVoice,
                onSelectSession: { sessionId in
                    store.pendingHighlightTurnIndex = nil
                    store.selectedWorkstreamId = nil
                    store.selectedPluginTarget = nil
                    Task { await store.openSession(sessionId) }
                },
                useInlineWorkstreamNavigation: false,
                onSelectWorkstream: { wsId in
                    store.selectedSessionId = nil
                    store.selectedPluginTarget = nil
                    store.selectedWorkstreamId = wsId
                },
                onSelectPlugin: { target in
                    store.selectedSessionId = nil
                    store.selectedWorkstreamId = nil
                    store.selectedPluginTarget = target
                },
                showSettingsButton: false
            )
        }
    }

    // MARK: - Detail Column

    @ViewBuilder
    private var detailColumn: some View {
        let hubScope = store.activeHubId ?? ""
        if let roomId = store.selectedCollabRoomId {
            CollabRoomView(
                store: store,
                roomId: roomId,
                onJumpToSession: { sid in
                    store.selectedCollabRoomId = nil
                    Task { await store.openSession(sid) }
                }
            )
            .id("\(hubScope):\(roomId)")
        } else if let pluginTarget = store.selectedPluginTarget, store.selectedSessionId == nil, store.selectedWorkstreamId == nil {
            PluginCanvasView(
                store: store,
                pluginId: pluginTarget.pluginId,
                surfaceId: pluginTarget.surfaceId,
                slot: pluginTarget.slot,
                workstreamId: pluginTarget.workstreamId,
                onOpenWorkstream: { wsId in
                    store.selectedPluginTarget = nil
                    store.selectedSessionId = nil
                    store.selectedWorkstreamId = wsId
                },
                onOpenSession: { sessionId in
                    store.selectedPluginTarget = nil
                    store.selectedWorkstreamId = nil
                    Task { await store.openSession(sessionId) }
                }
            )
            .id("\(hubScope):\(pluginTarget.id)")
        } else if let wsId = store.selectedWorkstreamId, store.selectedSessionId == nil {
            WorkstreamDetailView(
                store: store,
                workstreamId: wsId,
                onSelectSession: { sessionId in
                    store.selectedWorkstreamId = nil
                    store.selectedPluginTarget = nil
                    Task { await store.openSession(sessionId) }
                }
            )
            .id("\(hubScope):\(wsId)")
        } else if let sessionId = store.selectedSessionId {
            ConversationDetailView(
                store: store,
                sessionId: sessionId,
                startAtTop: startConversationAtTop,
                highlightTurnIndex: store.pendingHighlightTurnIndex,
                showInlineOfflineBanner: false
            )
            .id("\(hubScope):\(sessionId)")
        } else {
            emptyDetailView
        }
    }

    private var emptyDetailView: some View {
        ZStack {
            NousTheme.canvas.ignoresSafeArea()
            VStack(spacing: 18) {
                PrismFacetMark(size: 64, showTileBackground: true)

                VStack(spacing: 6) {
                    Text(store.activeHub?.cleanDisplayName ?? "Nous")
                        .font(.title3.weight(.bold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(L10n.t(
                        "Select a session from the list or jump straight from Needs You to inspect live execution side by side.",
                        "从左侧选择会话，或点击待处理卡片中的“查看会话”，即可在右侧并排查看实时执行过程。"
                    ))
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 380)
                }

                // Compact Live Metrics Strip (adapts cleanly to Split View / Slide Over widths)
                FlowPillLayout(spacing: 10) {
                    metricPill(
                        icon: "exclamationmark.shield",
                        tint: store.snapshot.inbox.actionableCount > 0 ? NousTheme.warn : NousTheme.ok,
                        label: L10n.t(
                            "\(store.snapshot.inbox.actionableCount) Needs You",
                            "\(store.snapshot.inbox.actionableCount) 项待处理"
                        )
                    )
                    metricPill(
                        icon: "bolt.horizontal.circle",
                        tint: NousTheme.accent,
                        label: L10n.t("\(activeSessionsCount) Active", "\(activeSessionsCount) 个活跃")
                    )
                    metricPill(
                        icon: "server.rack",
                        tint: onlineNodesCount > 0 ? NousTheme.ok : NousTheme.inkSecondary,
                        label: L10n.t(
                            "\(onlineNodesCount)/\(store.snapshot.nodes.count) Nodes",
                            "\(onlineNodesCount)/\(store.snapshot.nodes.count) 节点在线"
                        )
                    )
                }
                .frame(maxWidth: 420)

                HStack(spacing: 12) {
                    if let latest = store.snapshot.sessions.first(where: { !$0.isSidechatSession && !$0.archived }) {
                        Button {
                            Haptics.light()
                            Task { await store.openSession(latest.id) }
                        } label: {
                            Label(L10n.t("Open Latest Session", "打开最近会话"), systemImage: "bubble.left.and.text.bubble.right")
                                .font(.subheadline.weight(.semibold))
                                .padding(.horizontal, 16)
                                .padding(.vertical, 10)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(NousTheme.primaryButtonBg)
                        .accessibilityIdentifier("ipad-empty-open-latest")
                    }

                    emptyDetailNewSessionControl
                }
                .padding(.top, 4)
            }
            .padding(32)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipad-empty-detail-state")
    }

    @ViewBuilder
    private var emptyDetailNewSessionControl: some View {
        switch emptyComposeAction {
        case .directCreate(let botId):
            Button {
                quickCreateSession(botId: botId)
            } label: {
                HStack(spacing: 6) {
                    if isCreatingQuickSession {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Image(systemName: "square.and.pencil")
                    }
                    Text(L10n.t("New Session", "新建会话"))
                        .font(.subheadline.weight(.semibold))
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
            .buttonStyle(.bordered)
            .disabled(isCreatingQuickSession)
            .contextMenu {
                Button {
                    openCustomNewSessionSheet(preferredBotId: botId)
                } label: {
                    Label(L10n.t("Custom New Session…", "自定义配置新建…"), systemImage: "slider.horizontal.3")
                }
            }
            .accessibilityIdentifier("ipad-empty-new-session")

        case .showBotMenu(let orderedBots):
            Menu {
                Section(L10n.t("Start Session With", "选择智能体直接新建")) {
                    ForEach(orderedBots) { bot in
                        Button {
                            quickCreateSession(botId: bot.id)
                        } label: {
                            Label(
                                bot.name,
                                systemImage: bot.id == store.lastCreatedBotId ? "sparkles" : "bubble.left.and.bubble.right"
                            )
                        }
                    }
                }
                Divider()
                Button {
                    openCustomNewSessionSheet()
                } label: {
                    Label(L10n.t("Custom New Session…", "自定义配置新建…"), systemImage: "slider.horizontal.3")
                }
            } label: {
                HStack(spacing: 6) {
                    if isCreatingQuickSession {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Image(systemName: "square.and.pencil")
                    }
                    Text(L10n.t("New Session", "新建会话"))
                        .font(.subheadline.weight(.semibold))
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
            .buttonStyle(.bordered)
            .disabled(isCreatingQuickSession)
            .accessibilityIdentifier("ipad-empty-new-session")

        case .openCustomSheet(let initialBotId):
            Button {
                openCustomNewSessionSheet(preferredBotId: initialBotId)
            } label: {
                Label(L10n.t("New Session", "新建会话"), systemImage: "square.and.pencil")
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("ipad-empty-new-session")
        }
    }

    private func metricPill(icon: String, tint: Color, label: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(tint)
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 6)
        .calmCard(cornerRadius: 999, fill: NousTheme.surface, border: NousTheme.hairline)
    }

    private func stateDotColor(_ state: SessionDerivedState) -> Color {
        switch state {
        case .running: return NousTheme.accent
        case .needsYou: return NousTheme.warn
        case .waitingWakeup: return NousTheme.wakeup
        case .waitingDelegation: return NousTheme.delegation
        case .error: return NousTheme.danger
        case .idle, .closed: return NousTheme.inkTertiary
        }
    }
}
