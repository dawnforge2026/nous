import NousCore
import SwiftUI

// MARK: - Private Trace & Member Inspection Sheet Routes

private enum CollabRoomSheetRoute: Identifiable {
    case goalBlackboard
    case addMember
    case subagentTrace(sessionId: String, lane: SubagentLaneViewModel)
    case memberPrivateLane(member: CollabMemberRecord, postHint: CollabBoardPost?)
    case startBlindPrompt

    var id: String {
        switch self {
        case .goalBlackboard: return "goalBlackboard"
        case .addMember: return "addMember"
        case .subagentTrace(let sid, let lane): return "subagentTrace:\(sid):\(lane.subagentId)"
        case .memberPrivateLane(let m, let p): return "memberLane:\(m.memberId):\(p?.seq ?? 0)"
        case .startBlindPrompt: return "startBlindPrompt"
        }
    }
}

// MARK: - Compact Mobile-First CollabRoom View

struct CollabRoomView: View {
    @Bindable var store: MultiHubStore
    let roomId: String
    var onJumpToSession: ((String) -> Void)? = nil

    @State private var selectedChannel: String = "all"
    @State private var composerText: String = ""
    @FocusState private var isComposerFocused: Bool
    @State private var isLoading = false
    @State private var isSending = false
    @State private var isPerformingCouncilAction = false
    @State private var activeSheet: CollabRoomSheetRoute? = nil
    @State private var statusBanner: (text: String, isError: Bool)? = nil
    @State private var showArchiveConfirm = false
    @State private var isBoardListAttached = false
    @State private var boardScrollTask: Task<Void, Never>? = nil

    private var detail: CollabRoomDetailResponse? {
        store.collabRoomDetailsById[roomId]
    }

    private var summary: CollabRoomSummary? {
        store.collabRooms.first(where: { $0.id == roomId })
    }

    private var room: CollabRoomRecord? {
        detail?.room ?? summary?.room
    }

    private var members: [CollabMemberRecord] {
        (detail?.members ?? []).filter { $0.state != .killed }
    }

    private var nonOwnerMembers: [CollabMemberRecord] {
        members.filter { !$0.isOwner }
    }

    private var posts: [CollabBoardPost] {
        detail?.posts ?? []
    }

    private var availableChannels: [String] {
        var seen = Set<String>(["main"])
        var list = ["main"]
        for m in members {
            for ch in m.channels where seen.insert(ch).inserted {
                list.append(ch)
            }
        }
        for p in posts where seen.insert(p.channel).inserted {
            list.append(p.channel)
        }
        return list
    }

    private var filteredPosts: [CollabBoardPost] {
        if selectedChannel == "all" {
            return posts
        }
        return posts.filter { $0.channel == selectedChannel }
    }

    private var isCouncilRoom: Bool {
        guard let room else { return false }
        return room.kind == .council || room.floorPolicy == .council
    }

    private var isRoomArchived: Bool {
        room?.status == .archived
    }

    private var isRoomPaused: Bool {
        room?.status == .paused
    }

    var body: some View {
        VStack(spacing: 0) {
            if let room {
                // 1. Pinned 1-Line Collapsible Goal Blackboard Pill
                pinnedGoalBlackboardPill(room)

                // 2. Horizontal Scrollable Roster Strip
                rosterStrip(room)

                // 3. Council Stage Action Banner (when in Council mode)
                if isCouncilRoom {
                    councilActionBanner(room)
                }

                // Optional Transient Status Banner
                if let statusBanner {
                    HStack(spacing: 8) {
                        Image(systemName: statusBanner.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                            .font(.caption.weight(.semibold))
                        Text(statusBanner.text)
                            .font(.caption.weight(.medium))
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                        Button {
                            self.statusBanner = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                        }
                        .buttonStyle(.plain)
                    }
                    .foregroundStyle(statusBanner.isError ? NousTheme.danger : NousTheme.ok)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background((statusBanner.isError ? NousTheme.danger : NousTheme.ok).opacity(0.10))
                }

                // 4. Channel Filter Pills (only when >1 channel exists)
                if availableChannels.count > 1 {
                    channelFilterStrip
                }

                Divider().overlay(NousTheme.hairline)

                // 5. Clean UIKit-backed Board Stream (`List` avoids SwiftUI LazyVStack prefetch hangs)
                boardStreamList(room)

                // 6. Mobile-First Composer (with @mention strip, mode switcher, Pause/Resume)
                composerBar(room)
            } else if isLoading {
                ProgressView(L10n.t("Loading Collab Room…", "正在加载协作室…"))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(NousTheme.canvas)
            } else {
                ContentUnavailableView(
                    L10n.t("Room Unavailable", "无法加载协作室"),
                    systemImage: "person.3.sequence.fill",
                    description: Text(L10n.t("Pull to refresh or check your Hub connection.", "请重试刷新或检查 Hub 连接。"))
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(NousTheme.canvas)
            }
        }
        .background(NousTheme.canvas)
        .navigationTitle(room?.title ?? L10n.t("Collab Room", "协作室"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    Haptics.light()
                    Task { await refreshRoom() }
                } label: {
                    if isLoading {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.subheadline.weight(.semibold))
                    }
                }
                .disabled(isLoading)
                .accessibilityLabel(L10n.t("Refresh Room", "刷新协作室"))
                .accessibilityIdentifier("collab-room-refresh-button")

                if let room {
                    Menu {
                        Button {
                            Haptics.light()
                            activeSheet = .goalBlackboard
                        } label: {
                            Label(L10n.t("Goal Blackboard & Tasks", "目标黑板与任务图"), systemImage: "checklist")
                        }

                        if !isRoomArchived {
                            Button {
                                Haptics.light()
                                activeSheet = .addMember
                            } label: {
                                Label(L10n.t("Add Member", "添加成员"), systemImage: "person.badge.plus")
                            }

                            Button {
                                togglePauseResume(room)
                            } label: {
                                Label(
                                    isRoomPaused ? L10n.t("Resume Room", "恢复房间") : L10n.t("Pause Room", "暂停房间"),
                                    systemImage: isRoomPaused ? "play.circle" : "pause.circle"
                                )
                            }

                            Divider()

                            Button(role: .destructive) {
                                Haptics.warning()
                                showArchiveConfirm = true
                            } label: {
                                Label(L10n.t("Archive Room", "归档协作室"), systemImage: "archivebox")
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                    }
                    .accessibilityLabel(L10n.t("Room Actions", "协作室操作"))
                    .accessibilityIdentifier("collab-room-more-menu")
                }
            }

            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button(L10n.t("Done", "收起")) {
                    isComposerFocused = false
                }
                .font(.subheadline.weight(.semibold))
            }
        }
        .task(id: roomId) {
            await refreshRoom()
        }
        .sheet(item: $activeSheet) { route in
            switch route {
            case .goalBlackboard:
                if let room {
                    CollabGoalBlackboardSheet(
                        store: store,
                        room: room,
                        members: nonOwnerMembers
                    ) { message, isError in
                        statusBanner = (message, isError)
                    }
                }
            case .addMember:
                CollabAddMemberSheet(store: store, roomId: roomId, existingMembers: members)
            case .subagentTrace(let traceSessionId, let lane):
                SubagentDetailSheetView(
                    store: store,
                    sessionId: traceSessionId,
                    lane: lane,
                    localEvents: []
                )
            case .memberPrivateLane(let member, let postHint):
                CollabMemberPrivateLaneSheet(
                    store: store,
                    roomId: roomId,
                    member: member,
                    postHint: postHint,
                    onJumpToSession: { sid in
                        activeSheet = nil
                        if let onJumpToSession {
                            onJumpToSession(sid)
                        } else {
                            Task { await store.openSession(sid) }
                        }
                    }
                )
            case .startBlindPrompt:
                CollabStartBlindRoundSheet(
                    members: nonOwnerMembers,
                    onStart: { prompt, participantHandles in
                        activeSheet = nil
                        Task {
                            await runCouncilAdvance(
                                .startBlind(
                                    roundId: nil,
                                    participantHandles: participantHandles,
                                    prompt: prompt.isEmpty ? nil : prompt,
                                    wake: true
                                ),
                                successMessage: L10n.t("Blind round started.", "盲答轮次已启动。")
                            )
                        }
                    }
                )
            }
        }
        .confirmationDialog(
            L10n.t("Archive Collab Room?", "归档协作室？"),
            isPresented: $showArchiveConfirm,
            titleVisibility: .visible
        ) {
            Button(L10n.t("Archive", "确认归档"), role: .destructive) {
                Task {
                    if await store.archiveCollabRoom(roomId: roomId) != nil {
                        Haptics.success()
                        statusBanner = (L10n.t("Room archived.", "协作室已归档。"), false)
                    }
                }
            }
            Button(L10n.t("Cancel", "取消"), role: .cancel) {}
        } message: {
            Text(L10n.t(
                "Archived rooms become read-only and stop automated wakes.",
                "归档后协作室将变为只读并停止自动唤醒。"
            ))
        }
    }

    // MARK: - 1. Pinned 1-Line Collapsible Goal Blackboard Pill

    private func pinnedGoalBlackboardPill(_ room: CollabRoomRecord) -> some View {
        let objectiveText = (room.goal.objective?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? room.goal.objective!.trimmingCharacters(in: .whitespacesAndNewlines)
            : L10n.t("Set shared objective & DAG tasks", "设置共享目标与任务 DAG")
        let decisionsCount = room.goal.decisions.count
        let doneTasks = room.goal.completedTaskCount
        let totalTasks = room.goal.tasks.count
        let readyCount = room.goal.readyTasks.count

        return Button {
            Haptics.light()
            activeSheet = .goalBlackboard
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "target")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(NousTheme.accent)

                Text(objectiveText)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 4)

                HStack(spacing: 5) {
                    Text(L10n.t("\(decisionsCount) Dec", "\(decisionsCount) 决策"))
                        .font(.caption2.monospacedDigit().weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)

                    Text("·")
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)

                    Text(L10n.t("Tasks \(doneTasks)/\(totalTasks)", "任务 \(doneTasks)/\(totalTasks)"))
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(readyCount > 0 ? NousTheme.ok : NousTheme.inkSecondary)

                    if readyCount > 0 {
                        Circle()
                            .fill(NousTheme.ok)
                            .frame(width: 6, height: 6)
                    }

                    Image(systemName: "chevron.down")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }
                .fixedSize()
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .strokeBorder(readyCount > 0 ? NousTheme.ok.opacity(0.32) : NousTheme.hairline, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 6)
        .accessibilityIdentifier("collab-room-goal-pill")
    }

    // MARK: - 2. Horizontal Scrollable Roster Strip

    private func rosterStrip(_ room: CollabRoomRecord) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(members) { member in
                    memberChip(member)
                }

                if !isRoomArchived {
                    Button {
                        Haptics.light()
                        activeSheet = .addMember
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "plus")
                                .font(.caption2.weight(.bold))
                            Text(L10n.t("Add", "邀请"))
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(NousTheme.accentSoft, in: Capsule())
                        .overlay(Capsule().strokeBorder(NousTheme.accent.opacity(0.25), lineWidth: 1))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("collab-room-roster-add-chip")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
        }
        .accessibilityIdentifier("collab-room-roster-strip")
    }

    private func memberChip(_ member: CollabMemberRecord) -> some View {
        let dotColor = memberStateColor(member.state)
        let shortModel = member.model.map { shortModelName($0) }
        return Button {
            Haptics.light()
            openPrivateLane(for: member, postHint: nil)
        } label: {
            HStack(spacing: 6) {
                BotMonogramAvatar(name: member.displayName, seed: member.handle, size: 22)

                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 4) {
                        Text("@\(member.handle)")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                        PulsingStatusDot(
                            color: dotColor,
                            isPulsing: member.state == .working,
                            size: 5
                        )
                    }
                    if let shortModel, !shortModel.isEmpty {
                        Text(shortModel)
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(NousTheme.cardBackground, in: Capsule())
            .overlay(
                Capsule()
                    .strokeBorder(member.state == .working ? NousTheme.accent.opacity(0.4) : NousTheme.hairline, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("collab-room-member-chip-\(member.handle)")
    }

    // MARK: - 3. Council Stage Action Banner

    private func councilActionBanner(_ room: CollabRoomRecord) -> some View {
        let stage = room.councilStage
        return HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Image(systemName: "scale.3d")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(NousTheme.delegation)
                    Text(L10n.t("Council · \(councilStageLabel(stage))", "盲审会诊 · \(councilStageLabel(stage))"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                }
                Text(councilStageHint(stage))
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            if !isRoomArchived {
                switch stage {
                case .idle, .decided, .unknown:
                    Button {
                        Haptics.medium()
                        activeSheet = .startBlindPrompt
                    } label: {
                        Text(L10n.t("Start Blind", "发起盲答"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(NousTheme.delegationButtonBg, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isPerformingCouncilAction || nonOwnerMembers.isEmpty)
                    .accessibilityIdentifier("collab-council-start-blind")

                case .blind:
                    Button {
                        Haptics.medium()
                        Task {
                            await runCouncilAdvance(
                                .reveal(roundId: room.activeBlindRoundId, wake: true),
                                successMessage: L10n.t("Blind proposals revealed — cross-critique started.", "盲答已揭晓，成员开始交叉评议。")
                            )
                        }
                    } label: {
                        HStack(spacing: 4) {
                            if isPerformingCouncilAction {
                                ProgressView().controlSize(.mini).tint(.white)
                            }
                            Text(L10n.t("Reveal & Critique", "揭晓并互评"))
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(NousTheme.primaryButtonBg, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isPerformingCouncilAction)
                    .accessibilityIdentifier("collab-council-reveal")

                case .critique:
                    Button {
                        Haptics.medium()
                        Task {
                            await runCouncilAdvance(
                                .startSynthesis(chairHandle: nil, wake: true),
                                successMessage: L10n.t("Chair is synthesizing final recommendation.", "主持人正在综合各方观点。")
                            )
                        }
                    } label: {
                        HStack(spacing: 4) {
                            if isPerformingCouncilAction {
                                ProgressView().controlSize(.mini).tint(.white)
                            }
                            Text(L10n.t("Synthesize", "综合总结"))
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(NousTheme.okButtonBg, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isPerformingCouncilAction)
                    .accessibilityIdentifier("collab-council-synthesize")

                case .synthesis:
                    Button {
                        Haptics.medium()
                        Task {
                            await runCouncilAdvance(
                                .decide(summary: nil, decidedBy: "owner"),
                                successMessage: L10n.t("Council round marked decided.", "本轮会诊已定案。")
                            )
                        }
                    } label: {
                        Text(L10n.t("Decide", "确认定案"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(NousTheme.okButtonBg, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isPerformingCouncilAction)
                    .accessibilityIdentifier("collab-council-decide")
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(NousTheme.delegation.opacity(0.08))
        .overlay(alignment: .bottom) {
            Divider().overlay(NousTheme.delegation.opacity(0.18))
        }
        .accessibilityIdentifier("collab-council-action-banner")
    }

    // MARK: - 4. Channel Filter Pills

    private var channelFilterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                channelChip(id: "all", label: L10n.t("All", "全部"))
                ForEach(availableChannels, id: \.self) { ch in
                    channelChip(id: ch, label: "#\(ch)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
    }

    private func channelChip(id: String, label: String) -> some View {
        let isSelected = selectedChannel == id
        return Button {
            Haptics.selection()
            selectedChannel = id
        } label: {
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(isSelected ? NousTheme.primaryButtonBg : NousTheme.cardBackground, in: Capsule())
                .overlay(Capsule().strokeBorder(isSelected ? Color.clear : NousTheme.hairline, lineWidth: 1))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - 5. Clean Board Stream (UIKit-Backed `List`)

    private func boardStreamList(_ room: CollabRoomRecord) -> some View {
        ScrollViewReader { proxy in
            List {
                ForEach(filteredPosts) { post in
                    boardPostCard(post)
                        .id(post.id)
                        .listRowInsets(EdgeInsets(top: 5, leading: 12, bottom: 5, trailing: 12))
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(NousTheme.canvas)
            .scrollDismissesKeyboard(.interactively)
            .overlay {
                if filteredPosts.isEmpty {
                    VStack(spacing: 10) {
                        Image(systemName: "bubble.left.and.bubble.right.fill")
                            .font(.title2)
                            .foregroundStyle(NousTheme.inkTertiary)
                        Text(L10n.t("Board is Ready", "协作看板已就绪"))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Text(L10n.t(
                            "Tap an @mention chip below to address specific members, or start a Council blind round.",
                            "点击下方 @成员 快捷芯片向指定智能体提问，或发起盲审会诊。"
                        ))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 24)
                    .padding(.vertical, 40)
                }
            }
            .refreshable {
                await refreshRoom()
            }
            .onAppear {
                isBoardListAttached = true
            }
            .onDisappear {
                isBoardListAttached = false
                boardScrollTask?.cancel()
                boardScrollTask = nil
            }
            .onChange(of: roomId) { _, _ in
                boardScrollTask?.cancel()
                boardScrollTask = nil
            }
            .onChange(of: store.activeHubId) { _, _ in
                boardScrollTask?.cancel()
                boardScrollTask = nil
            }
            .onChange(of: selectedChannel) { _, _ in
                boardScrollTask?.cancel()
                boardScrollTask = nil
            }
            .onChange(of: filteredPosts.last?.seq) { _, _ in
                boardScrollTask?.cancel()
                boardScrollTask = nil
                guard isBoardListAttached, let lastId = filteredPosts.last?.id else { return }
                let targetRoomId = roomId
                let targetHubId = store.activeHubId
                let targetChannel = selectedChannel
                boardScrollTask = Task { @MainActor in
                    await Task.yield()
                    guard !Task.isCancelled,
                          isBoardListAttached,
                          roomId == targetRoomId,
                          store.activeHubId == targetHubId,
                          selectedChannel == targetChannel,
                          filteredPosts.contains(where: { $0.id == lastId }) else {
                        return
                    }
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo(lastId, anchor: .bottom)
                    }
                }
            }
            .accessibilityIdentifier("collab-room-board-list")
        }
    }

    private func boardPostCard(_ post: CollabBoardPost) -> some View {
        let kindStyle = postKindBadgeStyle(post.kind)
        let isOwnerPost = post.authorHandle.lowercased() == "owner"
        return VStack(alignment: .leading, spacing: 8) {
            // Header row: #seq, avatar, author + model badge, kind tag, channel
            HStack(spacing: 6) {
                Text("#\(post.seq)")
                    .font(.caption2.monospacedDigit().weight(.bold))
                    .foregroundStyle(NousTheme.inkTertiary)

                BotMonogramAvatar(name: post.authorDisplayName, seed: post.authorHandle, size: 22)

                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 5) {
                        Text(post.authorDisplayName)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                        Text("@\(post.authorHandle)")
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }
                    if let badge = post.authorModelBadge, !badge.isEmpty {
                        Text(shortModelName(badge))
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                if post.channel != "main" {
                    Text("#\(post.channel)")
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkSecondary)
                }

                if post.kind != .chat {
                    Text(kindStyle.label)
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(kindStyle.tint)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(kindStyle.tint.opacity(0.14), in: Capsule())
                        .fixedSize()
                }
            }

            // Blind unrevealed banner
            if !post.revealed {
                HStack(spacing: 6) {
                    Image(systemName: "eye.slash.fill")
                        .font(.caption2)
                    Text(L10n.t("Blind submission (hidden from peers until Reveal)", "盲答提案（揭晓前对其他成员不可见）"))
                        .font(.caption2.weight(.medium))
                }
                .foregroundStyle(NousTheme.delegation)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(NousTheme.delegation.opacity(0.10), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }

            // Content body: inline @mention highlighting when plain text or rich MarkdownContentView
            if hasRichMarkdownSyntax(post.content) {
                MarkdownContentView(text: post.content, store: store, density: .compact)
            } else {
                Text(highlightedMentionsText(post.content))
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.inkPrimary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }

            // Footer: mentions summary & tappable private trace badge
            if !post.mentions.isEmpty || post.privateTraceRef != nil {
                HStack(spacing: 8) {
                    if !post.mentions.isEmpty {
                        HStack(spacing: 4) {
                            ForEach(post.mentions.prefix(4), id: \.self) { handle in
                                Text("@\(handle)")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(NousTheme.accent)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(NousTheme.accentSoft, in: Capsule())
                            }
                        }
                    }

                    Spacer(minLength: 4)

                    if let trace = post.privateTraceRef {
                        Button {
                            Haptics.light()
                            openPrivateTrace(for: post, trace: trace)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "cpu")
                                    .font(.system(size: 10, weight: .semibold))
                                Text(traceBadgeLabel(trace))
                                    .font(.caption2.monospacedDigit().weight(.semibold))
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 8, weight: .bold))
                            }
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(NousTheme.surfaceSubtle, in: Capsule())
                            .overlay(Capsule().strokeBorder(NousTheme.hairline, lineWidth: 1))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("collab-post-trace-badge-\(post.seq)")
                    }
                }
            }
        }
        .padding(12)
        .calmCard(
            cornerRadius: 14,
            fill: isOwnerPost ? NousTheme.accentSoft.opacity(0.45) : NousTheme.cardBackground,
            border: post.kind == .stallNudge ? NousTheme.warn.opacity(0.45) : NousTheme.hairline
        )
        .accessibilityIdentifier("collab-board-post-\(post.seq)")
    }

    // MARK: - 6. Mobile Composer (Mention Strip + Mode Switcher + Pause/Resume)

    private func composerBar(_ room: CollabRoomRecord) -> some View {
        VStack(spacing: 6) {
            Divider().overlay(NousTheme.hairline)

            // Quick controls row: Mode switcher pill + Pause/Resume + @mention quick-insert strip
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    // Floor Policy Mode Switcher Pill
                    Menu {
                        ForEach(CollabFloorPolicy.standardCases, id: \.self) { policy in
                            Button {
                                guard policy != room.floorPolicy else { return }
                                Haptics.selection()
                                Task {
                                    if await store.updateCollabRoom(
                                        roomId: roomId,
                                        patch: UpdateCollabRoomInput(floorPolicy: policy)
                                    ) != nil {
                                        statusBanner = (
                                            L10n.t("Mode switched to \(floorPolicyLabel(policy)).", "模式已切换为\(floorPolicyLabel(policy))。"),
                                            false
                                        )
                                    }
                                }
                            } label: {
                                Label(
                                    floorPolicyLabel(policy),
                                    systemImage: policy == room.floorPolicy ? "checkmark" : floorPolicyIcon(policy)
                                )
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: floorPolicyIcon(room.floorPolicy))
                                .font(.system(size: 10, weight: .bold))
                            Text(floorPolicyLabel(room.floorPolicy))
                                .font(.caption2.weight(.semibold))
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.system(size: 8, weight: .bold))
                        }
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(NousTheme.accentSoft, in: Capsule())
                        .contentShape(Rectangle())
                    }
                    .disabled(isRoomArchived)
                    .accessibilityIdentifier("collab-composer-mode-pill")

                    // Pause / Resume Control Pill
                    if !isRoomArchived {
                        Button {
                            togglePauseResume(room)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: isRoomPaused ? "play.fill" : "pause.fill")
                                    .font(.system(size: 9, weight: .bold))
                                Text(isRoomPaused ? L10n.t("Resume", "恢复") : L10n.t("Pause", "暂停"))
                                    .font(.caption2.weight(.semibold))
                            }
                            .foregroundStyle(isRoomPaused ? NousTheme.ok : NousTheme.warn)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background((isRoomPaused ? NousTheme.ok : NousTheme.warn).opacity(0.14), in: Capsule())
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("collab-composer-pause-toggle")
                    }

                    if !nonOwnerMembers.isEmpty && !isRoomArchived {
                        Divider().frame(height: 16)

                        if nonOwnerMembers.count >= 2 {
                            mentionInsertChip("@all")
                        }
                        ForEach(nonOwnerMembers) { m in
                            mentionInsertChip("@\(m.handle)")
                        }
                    }
                }
                .padding(.horizontal, 12)
            }

            // Text Input + Send Button
            HStack(alignment: .bottom, spacing: 8) {
                TextField(
                    isRoomArchived
                        ? L10n.t("Room is archived (read-only)", "协作室已归档（只读）")
                        : L10n.t("Message the board (use @handle to route)…", "向协作看板发言（输入 @成员 定向唤醒）…"),
                    text: $composerText,
                    axis: .vertical
                )
                .font(.subheadline)
                .lineLimit(1...5)
                .focused($isComposerFocused)
                .disabled(isRoomArchived || isSending)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(NousTheme.hairline, lineWidth: 1)
                )
                .accessibilityIdentifier("collab-composer-input")

                Button {
                    sendPost()
                } label: {
                    Group {
                        if isSending {
                            ProgressView()
                                .controlSize(.small)
                                .tint(.white)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(.white)
                        }
                    }
                    .frame(width: 36, height: 36)
                    .background(
                        canSendPost ? NousTheme.primaryButtonBg : NousTheme.inkTertiary.opacity(0.35),
                        in: Circle()
                    )
                }
                .buttonStyle(.plain)
                .disabled(!canSendPost)
                .accessibilityLabel(L10n.t("Send Post", "发送消息"))
                .accessibilityIdentifier("collab-composer-send-button")
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
        }
        .background(NousTheme.cardBackground)
    }

    private var canSendPost: Bool {
        !isRoomArchived && !isSending && !composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func mentionInsertChip(_ token: String) -> some View {
        Button {
            Haptics.selection()
            if composerText.isEmpty || composerText.hasSuffix(" ") || composerText.hasSuffix("\n") {
                composerText += "\(token) "
            } else {
                composerText += " \(token) "
            }
            isComposerFocused = true
        } label: {
            Text(token)
                .font(.caption2.monospaced().weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(NousTheme.surfaceSubtle, in: Capsule())
                .overlay(Capsule().strokeBorder(NousTheme.hairline, lineWidth: 1))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Actions & Navigation Helpers

    private func refreshRoom() async {
        isLoading = true
        defer { isLoading = false }
        _ = await store.fetchCollabRoomDetail(roomId: roomId, includeUnrevealed: true)
    }

    private func sendPost() {
        let content = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty, !isSending else { return }
        Haptics.medium()
        isSending = true
        let activeChannel = selectedChannel == "all" ? "main" : selectedChannel
        let mentions = CollabMentionHelper.extractMentions(from: content)
        Task {
            let res = await store.postCollabRoomMessage(
                roomId: roomId,
                content: content,
                channel: activeChannel,
                kind: .chat,
                mentions: mentions.isEmpty ? nil : mentions
            )
            isSending = false
            if let res, res.accepted {
                composerText = ""
                if !res.wakeTargetHandles.isEmpty {
                    let targets = res.wakeTargetHandles.map { "@\($0)" }.joined(separator: ", ")
                    statusBanner = (L10n.t("Woke \(targets)", "已唤醒 \(targets)"), false)
                }
            } else if let res, !res.accepted {
                Haptics.warning()
                statusBanner = (
                    res.blockedByCircuitBreaker
                        ?? res.commitGate?.reason
                        ?? L10n.t("Post held by room gate.", "消息已被房间门禁拦截。"),
                    true
                )
            } else {
                Haptics.error()
                statusBanner = (store.lastErrorMessage ?? L10n.t("Failed to post message.", "发送失败。"), true)
            }
        }
    }

    private func togglePauseResume(_ room: CollabRoomRecord) {
        Haptics.medium()
        Task {
            if room.status == .paused {
                if await store.resumeCollabRoom(roomId: roomId) != nil {
                    statusBanner = (L10n.t("Room resumed.", "协作室已恢复运行。"), false)
                }
            } else {
                if await store.pauseCollabRoom(roomId: roomId) != nil {
                    statusBanner = (L10n.t("Room paused.", "协作室已暂停。"), false)
                }
            }
        }
    }

    private func runCouncilAdvance(_ input: AdvanceCouncilInput, successMessage: String) async {
        guard !isPerformingCouncilAction else { return }
        isPerformingCouncilAction = true
        defer { isPerformingCouncilAction = false }
        if await store.advanceCollabCouncil(roomId: roomId, input: input) != nil {
            Haptics.success()
            statusBanner = (successMessage, false)
        } else {
            Haptics.error()
            statusBanner = (store.lastErrorMessage ?? L10n.t("Council action failed.", "会诊操作失败。"), true)
        }
    }

    private func openPrivateLane(for member: CollabMemberRecord, postHint: CollabBoardPost?) {
        activeSheet = .memberPrivateLane(member: member, postHint: postHint)
    }

    private func openPrivateTrace(for post: CollabBoardPost, trace: CollabPrivateTraceRef) {
        if let sid = trace.sessionId, !sid.isEmpty,
           let subId = trace.subagentId, !subId.isEmpty {
            let lane = SubagentLaneViewModel(
                subagentId: subId,
                turnIndex: trace.turnIndex ?? 0,
                displayRole: "@\(post.authorHandle) (\(post.authorDisplayName))",
                agentType: post.kind.rawValue,
                model: post.authorModelBadge,
                status: .completed,
                finalReport: post.content,
                startedAt: post.createdAt,
                durationMs: trace.durationMs,
                stepCount: trace.stepCount ?? 0
            )
            activeSheet = .subagentTrace(sessionId: sid, lane: lane)
            return
        }

        if let member = members.first(where: { $0.memberId == post.authorId || $0.handle == post.authorHandle }) {
            activeSheet = .memberPrivateLane(member: member, postHint: post)
        } else if let sid = trace.sessionId, !sid.isEmpty {
            let synthetic = CollabMemberRecord(
                memberId: post.authorId,
                roomId: roomId,
                handle: post.authorHandle,
                displayName: post.authorDisplayName,
                privateSessionId: sid,
                model: post.authorModelBadge
            )
            activeSheet = .memberPrivateLane(member: synthetic, postHint: post)
        }
    }

    // MARK: - Formatting & Styling Helpers

    private func highlightedMentionsText(_ raw: String) -> AttributedString {
        guard let regex = try? NSRegularExpression(
            pattern: #"(?:^|[^A-Za-z0-9_])(@[a-zA-Z0-9][a-zA-Z0-9_-]{0,31})"#,
            options: []
        ) else {
            return AttributedString(raw)
        }
        let nsRange = NSRange(raw.startIndex..<raw.endIndex, in: raw)
        let matches = regex.matches(in: raw, options: [], range: nsRange)
        guard !matches.isEmpty else {
            return AttributedString(raw)
        }
        var result = AttributedString()
        var cursor = raw.startIndex
        for match in matches {
            guard match.numberOfRanges >= 2,
                  let swiftRange = Range(match.range(at: 1), in: raw),
                  swiftRange.lowerBound >= cursor else {
                continue
            }
            if cursor < swiftRange.lowerBound {
                result.append(AttributedString(String(raw[cursor..<swiftRange.lowerBound])))
            }
            var mentionPart = AttributedString(String(raw[swiftRange]))
            mentionPart.foregroundColor = NousTheme.accent
            mentionPart.font = .subheadline.weight(.semibold)
            result.append(mentionPart)
            cursor = swiftRange.upperBound
        }
        if cursor < raw.endIndex {
            result.append(AttributedString(String(raw[cursor..<raw.endIndex])))
        }
        return result
    }

    private func hasRichMarkdownSyntax(_ text: String) -> Bool {
        text.contains("```")
            || text.contains("\n- ")
            || text.contains("\n* ")
            || text.contains("\n#")
            || text.contains("**")
            || text.contains("](")
    }

    private func traceBadgeLabel(_ trace: CollabPrivateTraceRef) -> String {
        var parts: [String] = []
        if let steps = trace.stepCount, steps > 0 {
            parts.append(L10n.t("\(steps) steps", "\(steps) 步"))
        }
        if let ms = trace.durationMs, ms > 0 {
            let sec = Double(ms) / 1000.0
            parts.append(sec < 60 ? String(format: "%.1fs", sec) : "\(Int(sec) / 60)m")
        }
        return parts.isEmpty ? L10n.t("Trace", "思考轨迹") : parts.joined(separator: " · ")
    }

    private func shortModelName(_ raw: String) -> String {
        let leaf = raw.split(separator: "/").last.map(String.init) ?? raw
        if leaf.count > 22 {
            return String(leaf.prefix(20)) + "…"
        }
        return leaf
    }

    private func memberStateColor(_ state: CollabMemberState) -> Color {
        switch state {
        case .working: return NousTheme.accent
        case .waiting: return NousTheme.wakeup
        case .blocked: return NousTheme.warn
        case .error: return NousTheme.danger
        case .done: return NousTheme.ok
        case .idle, .killed, .unknown: return NousTheme.inkTertiary
        }
    }

    private func postKindBadgeStyle(_ kind: CollabBoardPostKind) -> (label: String, tint: Color) {
        switch kind {
        case .brief: return (L10n.t("Brief", "简报"), NousTheme.accent)
        case .finding: return (L10n.t("Finding", "发现"), NousTheme.wakeup)
        case .critique: return (L10n.t("Critique", "评议"), NousTheme.delegation)
        case .decision: return (L10n.t("Decision", "决策"), NousTheme.ok)
        case .handoff: return (L10n.t("Handoff", "交接"), NousTheme.accent)
        case .synthesis: return (L10n.t("Synthesis", "综合"), NousTheme.ok)
        case .taskReport: return (L10n.t("Task Report", "任务汇报"), NousTheme.ok)
        case .stallNudge: return (L10n.t("Watchdog", "防卡死提醒"), NousTheme.warn)
        case .system: return (L10n.t("System", "系统"), NousTheme.inkSecondary)
        case .chat: return (L10n.t("Chat", "讨论"), NousTheme.inkSecondary)
        case .unknown(let raw): return (raw, NousTheme.inkSecondary)
        }
    }

    private func floorPolicyLabel(_ policy: CollabFloorPolicy) -> String {
        switch policy {
        case .directed: return L10n.t("Directed", "定向 @")
        case .council: return L10n.t("Council", "盲审会诊")
        case .open: return L10n.t("Open", "开放群聊")
        case .unknown(let raw): return raw
        }
    }

    private func floorPolicyIcon(_ policy: CollabFloorPolicy) -> String {
        switch policy {
        case .directed: return "at"
        case .council: return "scale.3d"
        case .open: return "bubble.left.and.bubble.right"
        case .unknown: return "circle"
        }
    }

    private func councilStageLabel(_ stage: CollabCouncilStage) -> String {
        switch stage {
        case .idle: return L10n.t("Idle", "待开始")
        case .blind: return L10n.t("Blind Round", "独立盲答")
        case .critique: return L10n.t("Cross-Critique", "交叉互评")
        case .synthesis: return L10n.t("Synthesis", "综合总结")
        case .decided: return L10n.t("Decided", "已定案")
        case .unknown(let raw): return raw
        }
    }

    private func councilStageHint(_ stage: CollabCouncilStage) -> String {
        switch stage {
        case .idle: return L10n.t("Launch an independent blind proposal round.", "发起成员独立盲答提案。")
        case .blind: return L10n.t("Members are drafting hidden proposals. Tap Reveal when ready.", "成员盲答中，就绪后点击揭晓互评。")
        case .critique: return L10n.t("Proposals revealed. Trigger Chair synthesis when critique concludes.", "提案已公开，互评后点击综合总结。")
        case .synthesis: return L10n.t("Review synthesis and finalize decision.", "审阅综合结论并确认定案。")
        case .decided: return L10n.t("Decision recorded. Start a new blind round anytime.", "已落盘决策，可随时发起新一轮盲答。")
        case .unknown: return ""
        }
    }
}

// MARK: - Goal Blackboard & Task DAG Sheet

private struct CollabGoalBlackboardSheet: View {
    @Bindable var store: MultiHubStore
    let room: CollabRoomRecord
    let members: [CollabMemberRecord]
    let onActionFeedback: (String, Bool) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var objectiveDraft: String = ""
    @State private var decisionDraft: String = ""
    @State private var newTaskTitle: String = ""
    @State private var newTaskAssignee: String = ""
    @State private var isSavingGoal = false
    @State private var isDispatching = false
    @State private var isAddingTask = false

    private var liveRoom: CollabRoomRecord {
        store.collabRoomDetailsById[room.id]?.room ?? room
    }

    private var goal: CollabGoalBlackboard {
        liveRoom.goal
    }

    private var readyTasks: [CollabTaskNode] {
        goal.readyTasks
    }

    var body: some View {
        NavigationStack {
            List {
                // Objective
                Section(L10n.t("Objective", "共享目标")) {
                    TextField(
                        L10n.t("Define the room's shared objective…", "输入协作室共享目标…"),
                        text: $objectiveDraft,
                        axis: .vertical
                    )
                    .lineLimit(2...5)

                    Button {
                        saveObjective()
                    } label: {
                        HStack {
                            Spacer()
                            if isSavingGoal {
                                ProgressView().controlSize(.small)
                            } else {
                                Text(L10n.t("Save Objective", "保存目标"))
                                    .font(.subheadline.weight(.semibold))
                            }
                            Spacer()
                        }
                    }
                    .disabled(isSavingGoal || liveRoom.status == .archived)
                }

                // Task DAG & 1-Click Dispatch Ready Tasks
                Section {
                    if !readyTasks.isEmpty && liveRoom.status == .active {
                        Button {
                            dispatchReady()
                        } label: {
                            HStack(spacing: 8) {
                                if isDispatching {
                                    ProgressView().controlSize(.small).tint(.white)
                                } else {
                                    Image(systemName: "paperplane.fill")
                                }
                                Text(L10n.t(
                                    "Dispatch Ready Tasks (\(readyTasks.count))",
                                    "一键派发就绪任务 (\(readyTasks.count))"
                                ))
                                .font(.subheadline.weight(.semibold))
                                Spacer()
                            }
                            .foregroundStyle(.white)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .background(NousTheme.okButtonBg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(isDispatching)
                        .accessibilityIdentifier("collab-goal-dispatch-ready-button")
                        .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                    }

                    if goal.tasks.isEmpty {
                        Text(L10n.t("No DAG tasks yet.", "暂无 DAG 任务。"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                    } else {
                        ForEach(goal.tasks) { task in
                            taskRow(task)
                        }
                    }

                    if liveRoom.status != .archived {
                        VStack(alignment: .leading, spacing: 8) {
                            TextField(L10n.t("New task title…", "新增任务标题…"), text: $newTaskTitle)
                                .font(.subheadline)
                            HStack(spacing: 8) {
                                Picker(L10n.t("Assignee", "负责人"), selection: $newTaskAssignee) {
                                    Text(L10n.t("Auto", "自动分配")).tag("")
                                    ForEach(members) { m in
                                        Text("@\(m.handle)").tag(m.handle)
                                    }
                                }
                                .pickerStyle(.menu)
                                .labelsHidden()

                                Spacer()

                                Button {
                                    addTask()
                                } label: {
                                    if isAddingTask {
                                        ProgressView().controlSize(.small)
                                    } else {
                                        Label(L10n.t("Add Task", "添加任务"), systemImage: "plus.circle.fill")
                                            .font(.subheadline.weight(.semibold))
                                    }
                                }
                                .disabled(isAddingTask || newTaskTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                } header: {
                    Text(L10n.t(
                        "Task DAG (\(goal.completedTaskCount)/\(goal.tasks.count))",
                        "任务 DAG (\(goal.completedTaskCount)/\(goal.tasks.count))"
                    ))
                }

                // Decisions
                Section(L10n.t("Decisions (\(goal.decisions.count))", "已定决策 (\(goal.decisions.count))")) {
                    if goal.decisions.isEmpty {
                        Text(L10n.t("No decisions recorded yet.", "暂无记录决策。"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                    } else {
                        ForEach(goal.decisions) { d in
                            VStack(alignment: .leading, spacing: 3) {
                                Text(d.summary)
                                    .font(.subheadline)
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Text("@\(d.decidedBy) · #\(d.atSeq)")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                        }
                    }

                    if liveRoom.status != .archived {
                        HStack(spacing: 8) {
                            TextField(L10n.t("Record a decision…", "记录一条关键决策…"), text: $decisionDraft)
                                .font(.subheadline)
                            Button(L10n.t("Record", "记录")) {
                                appendDecision()
                            }
                            .font(.subheadline.weight(.semibold))
                            .disabled(decisionDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }
                }

                // Open Questions
                if !goal.openQuestions.isEmpty {
                    Section(L10n.t("Open Questions (\(goal.openQuestionCount))", "待解问题 (\(goal.openQuestionCount))")) {
                        ForEach(goal.openQuestions) { q in
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: q.resolved ? "checkmark.circle.fill" : "questionmark.circle")
                                    .foregroundStyle(q.resolved ? NousTheme.ok : NousTheme.warn)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(q.question)
                                        .font(.subheadline)
                                        .strikethrough(q.resolved)
                                        .foregroundStyle(q.resolved ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                                    Text("@\(q.raisedBy)")
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(NousTheme.inkTertiary)
                                }
                                Spacer()
                                if !q.resolved && liveRoom.status != .archived {
                                    Button(L10n.t("Resolve", "标记解决")) {
                                        resolveQuestion(q.id)
                                    }
                                    .font(.caption.weight(.semibold))
                                    .buttonStyle(.bordered)
                                }
                            }
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .nousGroupedFormStyle()
            .navigationTitle(L10n.t("Goal Blackboard", "目标黑板"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                }
            }
            .onAppear {
                objectiveDraft = liveRoom.goal.objective ?? ""
            }
        }
    }

    private func taskRow(_ task: CollabTaskNode) -> some View {
        let tint: Color = {
            switch task.status {
            case .done: return NousTheme.ok
            case .running: return NousTheme.accent
            case .review: return NousTheme.delegation
            case .failed: return NousTheme.danger
            case .todo, .cancelled, .unknown: return NousTheme.inkSecondary
            }
        }()
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(task.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Spacer(minLength: 4)
                Text(task.status.rawValue.uppercased())
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(tint)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(tint.opacity(0.14), in: Capsule())
            }
            HStack(spacing: 8) {
                Text(task.taskId)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
                if let assignee = task.assigneeHandle, !assignee.isEmpty {
                    Text("@\(assignee)")
                        .font(.caption2.monospaced().weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                }
                if !task.dependsOn.isEmpty {
                    Text("deps: \(task.dependsOn.joined(separator: ", "))")
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                }
            }
            if let summary = task.summary, !summary.isEmpty {
                Text(summary)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 2)
    }

    private func saveObjective() {
        isSavingGoal = true
        let clean = objectiveDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            let res = await store.updateCollabRoomGoal(
                roomId: room.id,
                input: UpdateCollabGoalInput(objective: clean)
            )
            isSavingGoal = false
            if res != nil {
                Haptics.success()
                onActionFeedback(L10n.t("Goal objective updated.", "共享目标已更新。"), false)
            }
        }
    }

    private func appendDecision() {
        let clean = decisionDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        Task {
            let res = await store.updateCollabRoomGoal(
                roomId: room.id,
                input: UpdateCollabGoalInput(
                    appendDecision: AppendCollabDecisionInput(summary: clean, decidedBy: "owner")
                )
            )
            if res != nil {
                Haptics.success()
                decisionDraft = ""
            }
        }
    }

    private func resolveQuestion(_ qId: String) {
        Task {
            if await store.updateCollabRoomGoal(
                roomId: room.id,
                input: UpdateCollabGoalInput(resolveOpenQuestionId: qId)
            ) != nil {
                Haptics.success()
            }
        }
    }

    private func addTask() {
        let cleanTitle = newTaskTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty else { return }
        isAddingTask = true
        let taskId = "t_\(goal.tasks.count + 1)_\(UUID().uuidString.prefix(4).lowercased())"
        let assignee = newTaskAssignee.isEmpty ? nil : newTaskAssignee
        Task {
            let res = await store.upsertCollabRoomTask(
                roomId: room.id,
                input: UpsertCollabTaskInput(taskId: taskId, title: cleanTitle, assigneeHandle: assignee)
            )
            isAddingTask = false
            if res != nil {
                Haptics.success()
                newTaskTitle = ""
            }
        }
    }

    private func dispatchReady() {
        guard !isDispatching else { return }
        isDispatching = true
        Haptics.medium()
        Task {
            let res = await store.dispatchCollabRoomTasks(roomId: room.id)
            isDispatching = false
            if let res {
                Haptics.success()
                onActionFeedback(
                    L10n.t(
                        "Dispatched \(res.dispatched.count) ready task(s).",
                        "已派发 \(res.dispatched.count) 个就绪任务。"
                    ),
                    false
                )
                dismiss()
            } else {
                Haptics.error()
                onActionFeedback(store.lastErrorMessage ?? L10n.t("Dispatch failed.", "派发失败。"), true)
            }
        }
    }
}

// MARK: - Member Private Lane Inspector Sheet

private struct CollabMemberPrivateLaneSheet: View {
    @Bindable var store: MultiHubStore
    let roomId: String
    let member: CollabMemberRecord
    let postHint: CollabBoardPost?
    let onJumpToSession: (String) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var events: [SessionEvent] = []
    @State private var isLoading = false
    @State private var loadError: String? = nil
    @State private var isRemoving = false

    private var privateSessionId: String? {
        postHint?.privateTraceRef?.sessionId ?? member.privateSessionId
    }

    var body: some View {
        NavigationStack {
            List {
                // Member Profile & Usage
                Section(L10n.t("Member", "成员信息")) {
                    HStack(spacing: 12) {
                        BotMonogramAvatar(name: member.displayName, seed: member.handle, size: 40)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(member.displayName)
                                .font(.headline)
                            HStack(spacing: 6) {
                                Text("@\(member.handle)")
                                    .font(.caption.monospaced())
                                    .foregroundStyle(NousTheme.accent)
                                Text("· \(member.role.rawValue)")
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                            if let model = member.model, !model.isEmpty {
                                Text(model)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(NousTheme.inkTertiary)
                            }
                        }
                    }
                    .padding(.vertical, 4)

                    if let usage = member.usage, usage.totalTokens > 0 {
                        HStack {
                            Text(L10n.t("Token Usage", "Token 用量"))
                                .font(.subheadline)
                            Spacer()
                            Text("\(usage.inputTokens) in · \(usage.outputTokens) out")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                    }

                    if let sid = privateSessionId, !sid.isEmpty {
                        Button {
                            Haptics.light()
                            onJumpToSession(sid)
                        } label: {
                            Label(L10n.t("Open Full Private Session", "进入完整私有会话"), systemImage: "arrow.up.right.square")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                        }
                    }
                }

                // Private Thinking & Tool Trace
                Section(L10n.t("Private Lane Trace", "私有思考与工具轨迹")) {
                    if privateSessionId == nil {
                        Text(L10n.t(
                            "This member has not executed a private lane turn yet.",
                            "该成员尚未产生私有思考与工具调用轨迹。"
                        ))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                    } else if isLoading {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text(L10n.t("Loading private trace…", "正在加载私有轨迹…"))
                                .font(.footnote)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                    } else if let loadError {
                        Text(loadError)
                            .font(.footnote)
                            .foregroundStyle(NousTheme.warn)
                    } else if tracePreviewEvents.isEmpty {
                        Text(L10n.t("No thinking or tool steps recorded.", "暂无思考或工具执行记录。"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                    } else {
                        ForEach(tracePreviewEvents) { ev in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text(ev.kind)
                                        .font(.caption2.monospaced().weight(.bold))
                                        .foregroundStyle(ev.isToolEvent ? NousTheme.accent : NousTheme.delegation)
                                    if let tool = ev.payload["toolName"]?.stringValue ?? ev.payload["name"]?.stringValue {
                                        Text(tool)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(NousTheme.inkPrimary)
                                    }
                                    Spacer()
                                    Text("#\(ev.seq)")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(NousTheme.inkTertiary)
                                }
                                if let text = ev.textContent?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                                    Text(text)
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .lineLimit(6)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }

                if !member.isOwner {
                    Section {
                        Button(role: .destructive) {
                            removeMember()
                        } label: {
                            HStack {
                                Spacer()
                                if isRemoving {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Text(L10n.t("Remove from Room", "移出协作室"))
                                }
                                Spacer()
                            }
                        }
                        .disabled(isRemoving)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .nousGroupedFormStyle()
            .navigationTitle("@\(member.handle)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                }
            }
            .task {
                await loadPrivateTrace()
            }
        }
    }

    private var tracePreviewEvents: [SessionEvent] {
        events.filter { ev in
            ev.isToolEvent
                || ev.kind == "thinking"
                || ev.kind == "reasoning"
                || ev.kind == "assistant_final"
                || ev.kind == "error"
        }.suffix(30).map { $0 }
    }

    private func loadPrivateTrace() async {
        guard let sid = privateSessionId, !sid.isEmpty else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            events = try await store.fetchCollabPrivateLaneEvents(sessionId: sid, tail: 80)
            loadError = nil
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func removeMember() {
        isRemoving = true
        Task {
            let ok = await store.removeCollabRoomMember(roomId: roomId, memberId: member.memberId)
            isRemoving = false
            if ok {
                Haptics.warning()
                dismiss()
            }
        }
    }
}

// MARK: - Add Member Sheet

private struct CollabAddMemberSheet: View {
    @Bindable var store: MultiHubStore
    let roomId: String
    let existingMembers: [CollabMemberRecord]

    @Environment(\.dismiss) private var dismiss

    @State private var selectedBotId: String = ""
    @State private var modelOverride: String = ""
    @State private var role: CollabMemberRole = .specialist
    @State private var isSubmitting = false

    private var bots: [BotSummary] {
        store.orderedBotsForNewSession
    }

    private var selectedBot: BotSummary? {
        bots.first(where: { $0.id == selectedBotId }) ?? bots.first
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(L10n.t("Bot & Role", "选择智能体与角色")) {
                    Picker(L10n.t("Bot", "智能体"), selection: $selectedBotId) {
                        ForEach(bots) { bot in
                            Text(bot.name).tag(bot.id)
                        }
                    }

                    Picker(L10n.t("Role", "角色"), selection: $role) {
                        Text(L10n.t("Specialist", "专家")).tag(CollabMemberRole.specialist)
                        Text(L10n.t("Coordinator", "协调者")).tag(CollabMemberRole.coordinator)
                        Text(L10n.t("Researcher", "研究员")).tag(CollabMemberRole.researcher)
                        Text(L10n.t("Coder", "工程师")).tag(CollabMemberRole.coder)
                        Text(L10n.t("Reviewer", "审查员")).tag(CollabMemberRole.reviewer)
                    }

                    TextField(
                        L10n.t("Model override (optional)", "自定义模型覆盖（可选）"),
                        text: $modelOverride
                    )
                    .font(.subheadline.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                }
            }
            .nousGroupedFormStyle()
            .navigationTitle(L10n.t("Add Member", "添加成员"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        addSelectedMember()
                    } label: {
                        if isSubmitting {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(L10n.t("Add", "添加")).fontWeight(.semibold)
                        }
                    }
                    .disabled(isSubmitting || selectedBot == nil)
                }
            }
            .onAppear {
                if selectedBotId.isEmpty, let first = bots.first {
                    selectedBotId = first.id
                }
            }
        }
    }

    private func addSelectedMember() {
        guard let bot = selectedBot else { return }
        isSubmitting = true
        var used = Set(existingMembers.map { $0.handle.lowercased() })
        let cleanModel = modelOverride.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = cleanModel.isEmpty
            ? (bot.slug.isEmpty ? bot.name : bot.slug)
            : "\(bot.slug.isEmpty ? bot.name : bot.slug)_\(cleanModel.split(separator: "/").last.map(String.init) ?? cleanModel)"
        let handle = CollabMentionHelper.allocateUniqueHandle(base, used: &used)
        let cleanNodeId = bot.defaultNodeId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanProvider = bot.defaultProvider.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanDefaultModel = bot.defaultModel.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanEffort = bot.defaultEffort?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedModel = cleanModel.isEmpty ? (cleanDefaultModel.isEmpty ? nil : cleanDefaultModel) : cleanModel
        let input = AddCollabMemberInput(
            handle: handle,
            displayName: cleanModel.isEmpty ? bot.name : "\(bot.name) (\(cleanModel))",
            role: role,
            runtimeKind: .nousBot,
            botId: bot.id,
            nodeId: cleanNodeId.isEmpty ? nil : cleanNodeId,
            provider: cleanProvider.isEmpty ? nil : cleanProvider,
            model: resolvedModel,
            effort: (cleanEffort?.isEmpty == false) ? cleanEffort : nil
        )
        Task {
            let added = await store.addCollabRoomMember(roomId: roomId, member: input)
            isSubmitting = false
            if added != nil {
                Haptics.success()
                dismiss()
            }
        }
    }
}

// MARK: - Start Council Blind Round Sheet

private struct CollabStartBlindRoundSheet: View {
    let members: [CollabMemberRecord]
    let onStart: (String, [String]) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var prompt: String = ""
    @State private var selectedHandles: Set<String> = []

    var body: some View {
        NavigationStack {
            Form {
                Section(L10n.t("Blind Round Prompt", "盲答议题")) {
                    TextField(
                        L10n.t("State the problem for independent blind proposals…", "描述需要各成员独立盲答的问题…"),
                        text: $prompt,
                        axis: .vertical
                    )
                    .lineLimit(3...6)
                }

                Section(L10n.t("Participants", "参与盲答成员")) {
                    ForEach(members) { m in
                        let isSelected = selectedHandles.contains(m.handle)
                        Button {
                            if isSelected {
                                selectedHandles.remove(m.handle)
                            } else {
                                selectedHandles.insert(m.handle)
                            }
                        } label: {
                            HStack(spacing: 10) {
                                BotMonogramAvatar(name: m.displayName, seed: m.handle, size: 28)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(m.displayName)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(NousTheme.inkPrimary)
                                    Text("@\(m.handle)")
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(NousTheme.inkSecondary)
                                }
                                Spacer()
                                Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(isSelected ? NousTheme.delegation : NousTheme.inkTertiary)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .nousGroupedFormStyle()
            .navigationTitle(L10n.t("Start Blind Round", "发起盲答轮次"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Start", "启动")) {
                        let handles = members.filter { selectedHandles.contains($0.handle) }.map(\.handle)
                        onStart(prompt.trimmingCharacters(in: .whitespacesAndNewlines), handles)
                    }
                    .fontWeight(.semibold)
                    .disabled(selectedHandles.isEmpty)
                }
            }
            .onAppear {
                selectedHandles = Set(members.map(\.handle))
            }
        }
    }
}
