import NousCore
import PhotosUI
import SwiftUI

struct ConversationDetailView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String

    @State private var composerText: String = ""
    @State private var pendingAttachments: [ArtifactRef] = []
    @State private var selectedPhotoItem: PhotosPickerItem? = nil
    @State private var isUploadingAttachment = false
    @State private var showPlanExpanded = false
    @State private var showSubagentsExpanded = true
    @State private var voiceDispatcher = VoiceDispatcher()
    @State private var isHoldingVoice = false
    @State private var showVoiceConfirmBar = false
    @State private var voiceConfirmText: String = ""

    private var session: SessionSummary? {
        store.snapshot.sessions.first(where: { $0.id == sessionId })
    }

    private var relatedSessionIds: Set<String> {
        var ids: Set<String> = [sessionId]
        for s in store.snapshot.sessions where s.parentSessionId == sessionId || s.rootSessionId == sessionId {
            ids.insert(s.id)
        }
        return ids
    }

    private var sessionApprovals: [ApprovalRequest] {
        store.snapshot.inbox.pendingApprovals.filter { relatedSessionIds.contains($0.sessionId) }
    }

    private var sessionDecisions: [DecisionRequest] {
        store.snapshot.inbox.pendingDecisions.filter { relatedSessionIds.contains($0.sessionId) }
    }

    private var subagentEvents: [(id: String, role: String, status: String)] {
        var map: [String: (role: String, status: String)] = [:]
        var order: [String] = []
        for ev in store.activeSessionEvents {
            if ev.kind == "subagent_spawn", let sid = ev.payload["subagentId"]?.stringValue {
                if map[sid] == nil { order.append(sid) }
                map[sid] = (ev.payload["role"]?.stringValue ?? "Subagent", "running")
            } else if ev.kind == "subagent_done", let sid = ev.payload["subagentId"]?.stringValue {
                let prevRole = map[sid]?.role ?? ev.payload["role"]?.stringValue ?? "Subagent"
                if map[sid] == nil { order.append(sid) }
                map[sid] = (prevRole, ev.payload["status"]?.stringValue ?? "completed")
            }
        }
        return order.compactMap { id in
            guard let item = map[id] else { return nil }
            return (id: id, role: item.role, status: item.status)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            stickyStatusBar

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        if !subagentEvents.isEmpty {
                            subagentParallelCard
                        }

                        ForEach(store.activeSessionEvents) { event in
                            eventRow(event)
                                .id(event.id)
                        }

                        if !store.streamingThinking.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                Label("Thinking…", systemImage: "brain")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                Text(store.streamingThinking)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(6)
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
                        }

                        if !store.streamingText.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                MarkdownContentView(text: store.streamingText, artifacts: [])
                            }
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 14))
                            .id("streaming-tail")
                        }
                    }
                    .padding()
                }
                .onChange(of: store.activeSessionEvents.count) { _, _ in
                    if let last = store.activeSessionEvents.last {
                        withAnimation(.easeOut(duration: 0.15)) {
                            proxy.scrollTo(last.id, anchor: .bottom)
                        }
                    }
                }
                .onChange(of: store.streamingText) { _, newText in
                    if !newText.isEmpty {
                        proxy.scrollTo("streaming-tail", anchor: .bottom)
                    }
                }
            }

            // Floating In-Session Action Dock for pending approvals / decisions in this session or child sessions
            if !sessionApprovals.isEmpty || !sessionDecisions.isEmpty {
                inSessionActionDock
            }

            // Compact Voice Confirm-Bar when Hold-to-Speak releases in Confirm-Bar mode
            if showVoiceConfirmBar {
                voiceConfirmBar
            }

            composerBar
        }
        .navigationTitle(session?.displayTitle ?? "Session")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: sessionId) {
            await store.openSession(sessionId)
        }
        .onChange(of: selectedPhotoItem) { _, item in
            guard let item else { return }
            Task {
                await uploadPickedPhoto(item)
                selectedPhotoItem = nil
            }
        }
    }

    // MARK: - Sticky Status Bar & Expandable Plan Bar

    private var stickyStatusBar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                if let s = session {
                    SessionStateBadge(state: s.effectiveDerivedState)
                    if let started = store.activeTurnStartedAtMs ?? s.activeTurnStartedAt, s.isActiveTurn {
                        TimelineView(.periodic(from: .now, by: 1)) { ctx in
                            let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
                            Label(ActiveTurnTimer(startedAtMs: started).formattedElapsed(nowMs: nowMs), systemImage: "timer")
                                .font(.caption.monospacedDigit().weight(.medium))
                                .foregroundStyle(.blue)
                        }
                    }
                    Text("\(s.stepCount) steps")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    if let plan = s.latestPlan, !plan.entries.isEmpty {
                        let doneCount = plan.entries.filter { $0.status == "completed" }.count
                        Button {
                            withAnimation { showPlanExpanded.toggle() }
                        } label: {
                            Label("\(doneCount)/\(plan.entries.count) Plan", systemImage: showPlanExpanded ? "chevron.up" : "list.bullet.clipboard")
                                .font(.caption.weight(.medium))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(.bar)

            if showPlanExpanded, let plan = session?.latestPlan, !plan.entries.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(plan.entries) { entry in
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: entry.status == "completed" ? "checkmark.circle.fill" : (entry.status == "in_progress" ? "arrow.circlepath" : "circle"))
                                .font(.caption)
                                .foregroundStyle(entry.status == "completed" ? .green : (entry.status == "in_progress" ? .blue : .secondary))
                            Text(entry.content)
                                .font(.caption)
                                .strikethrough(entry.status == "completed")
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.secondary.opacity(0.06))
            }
            Divider()
        }
    }

    // MARK: - Collapsible Subagent Parallel Status Card

    private var subagentParallelCard: some View {
        DisclosureGroup(isExpanded: $showSubagentsExpanded) {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(subagentEvents, id: \.id) { item in
                    HStack {
                        Image(systemName: item.status == "running" ? "circle.dotted" : (item.status == "completed" ? "checkmark.circle.fill" : "exclamationmark.triangle.fill"))
                            .foregroundStyle(item.status == "running" ? .blue : (item.status == "completed" ? .green : .red))
                        Text(item.role)
                            .font(.caption.weight(.medium))
                        Spacer()
                        Text(item.status)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .padding(.top, 6)
        } label: {
            Label("Parallel Subagents (\(subagentEvents.count))", systemImage: "point.3.connected.trianglepath.dotted")
                .font(.caption.weight(.semibold))
        }
        .padding(10)
        .background(Color.blue.opacity(0.06), in: RoundedRectangle(cornerRadius: 12))
    }

    // MARK: - Event Row Renderer

    @ViewBuilder
    private func eventRow(_ event: SessionEvent) -> some View {
        switch event.kind {
        case "user_msg", "user_steer":
            HStack {
                Spacer(minLength: 40)
                VStack(alignment: .trailing, spacing: 4) {
                    if event.kind == "user_steer" {
                        Text("Mid-Turn Steer")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.orange)
                    }
                    Text(event.textContent ?? "")
                        .font(.body)
                        .padding(12)
                        .background(Color.accentColor, in: RoundedRectangle(cornerRadius: 14))
                        .foregroundStyle(.white)
                        .contextMenu {
                            if event.turnIndex > 0 {
                                Button {
                                    let originalText = event.textContent ?? ""
                                    Task {
                                        await store.rollbackAndEdit(sessionId: sessionId, targetTurnIndex: max(0, event.turnIndex - 1))
                                        composerText = originalText
                                    }
                                } label: {
                                    Label("Edit & Resend (Rollback)", systemImage: "arrow.uturn.backward")
                                }
                            }
                        }
                }
            }

        case "assistant_final":
            VStack(alignment: .leading, spacing: 6) {
                MarkdownContentView(text: event.textContent ?? "", artifacts: event.artifacts)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 14))

        case "tool_start", "tool_end":
            let toolName = event.payload["name"]?.stringValue ?? event.kind
            HStack(spacing: 8) {
                Image(systemName: event.kind == "tool_start" ? "wrench.and.screwdriver" : "checkmark.circle")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(toolName)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer()
                if let ms = event.payload["durationMs"]?.intValue {
                    Text("\(ms)ms")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.tertiary)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color.secondary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))

        case "error":
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(.red)
                Text(event.textContent ?? "Turn error")
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.red.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))

        default:
            EmptyView()
        }
    }

    // MARK: - Floating In-Session Action Dock

    private var inSessionActionDock: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let approval = sessionApprovals.first {
                ApprovalCardView(
                    approval: approval,
                    requireFaceId: store.requireFaceIdForHardL2,
                    onResolve: { decision in
                        Task { await store.resolveApproval(approval, decision: decision) }
                    }
                )
            } else if let decision = sessionDecisions.first {
                DecisionCardView(decision: decision) { optionIds, customText in
                    Task { await store.answerDecision(decision, optionIds: optionIds, customText: customText) }
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(.ultraThinMaterial)
        .overlay(alignment: .top) { Divider() }
    }

    // MARK: - Voice Confirm Bar

    private var voiceConfirmBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "waveform")
                .foregroundStyle(.blue)
            TextField("Review voice transcript…", text: $voiceConfirmText)
                .textFieldStyle(.roundedBorder)
                .font(.subheadline)
            Button("Send") {
                let text = voiceConfirmText.trimmingCharacters(in: .whitespacesAndNewlines)
                showVoiceConfirmBar = false
                voiceConfirmText = ""
                guard !text.isEmpty else { return }
                Task { await store.sendTurnOrSteer(sessionId: sessionId, text: text) }
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            Button {
                showVoiceConfirmBar = false
                voiceConfirmText = ""
            } label: {
                Image(systemName: "xmark")
            }
            .buttonStyle(.borderless)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color.blue.opacity(0.08))
    }

    // MARK: - Composer Bar (Native TextField + Hold-to-Speak + PhotosPicker + Steer/Cancel)

    private var composerBar: some View {
        let isRunning = session?.isActiveTurn ?? false
        let uploading = isUploadingAttachment
        return VStack(spacing: 6) {
            if !pendingAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(pendingAttachments) { att in
                            HStack(spacing: 4) {
                                Image(systemName: "photo")
                                Text(att.filename ?? "image")
                                    .font(.caption2)
                                Button {
                                    pendingAttachments.removeAll(where: { $0.id == att.id })
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                }
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color.secondary.opacity(0.14), in: Capsule())
                        }
                    }
                    .padding(.horizontal, 12)
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                PhotosPicker(selection: $selectedPhotoItem, matching: .images) {
                    if uploading {
                        ProgressView()
                            .frame(width: 28, height: 28)
                    } else {
                        Image(systemName: "paperclip.circle.fill")
                            .font(.title2)
                            .foregroundStyle(.secondary)
                    }
                }
                .disabled(uploading)

                TextField(isRunning ? "Steer running turn…" : "Message agent…", text: $composerText, axis: .vertical)
                    .lineLimit(1...5)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(Color.secondary.opacity(0.12), in: RoundedRectangle(cornerRadius: 18))

                // Hold-to-Speak Voice Dispatch button
                Image(systemName: isHoldingVoice ? "waveform.circle.fill" : "mic.circle.fill")
                    .font(.title2)
                    .foregroundStyle(isHoldingVoice ? .red : .accentColor)
                    .gesture(
                        DragGesture(minimumDistance: 0)
                            .onChanged { _ in
                                if !isHoldingVoice {
                                    isHoldingVoice = true
                                    Task {
                                        await voiceDispatcher.startListening(
                                            bots: store.snapshot.bots,
                                            projects: store.snapshot.projects
                                        )
                                    }
                                }
                            }
                            .onEnded { _ in
                                isHoldingVoice = false
                                let routed = voiceDispatcher.stopListening()
                                let spoken = routed?.prompt.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                                guard !spoken.isEmpty else { return }
                                if store.voiceReleaseToSend {
                                    Task { await store.sendTurnOrSteer(sessionId: sessionId, text: spoken) }
                                } else {
                                    voiceConfirmText = spoken
                                    showVoiceConfirmBar = true
                                }
                            }
                    )

                if isRunning && composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Button {
                        Task { await store.cancelSession(sessionId) }
                    } label: {
                        Image(systemName: "stop.circle.fill")
                            .font(.title2)
                            .foregroundStyle(.red)
                    }
                    .accessibilityLabel("Cancel Turn")
                } else {
                    Button {
                        let text = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
                        let attachments = pendingAttachments
                        guard !text.isEmpty || !attachments.isEmpty else { return }
                        composerText = ""
                        pendingAttachments = []
                        Task {
                            await store.sendTurnOrSteer(
                                sessionId: sessionId,
                                text: text.isEmpty ? "[Attached image]" : text,
                                artifacts: attachments
                            )
                        }
                    } label: {
                        Image(systemName: isRunning ? "arrow.triangle.turn.up.right.circle.fill" : "arrow.up.circle.fill")
                            .font(.title2)
                    }
                    .disabled(composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && pendingAttachments.isEmpty)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
    }

    private func uploadPickedPhoto(_ item: PhotosPickerItem) async {
        isUploadingAttachment = true
        defer { isUploadingAttachment = false }
        guard let data = try? await item.loadTransferable(type: Data.self) else { return }
        if let uploaded = try? await store.uploadAttachment(
            data: data,
            mimeType: "image/jpeg",
            sessionId: sessionId,
            filename: "photo-\(Int(Date().timeIntervalSince1970)).jpg"
        ) {
            pendingAttachments.append(uploaded)
        }
    }
}
