import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

private enum WorkstreamDetailTab: String, CaseIterable, Identifiable {
    case docs
    case sessions

    var id: String { rawValue }
}

private enum WorkstreamModalSheet: Identifiable {
    case newSession
    case editWorkstream

    var id: String {
        switch self {
        case .newSession: return "newSession"
        case .editWorkstream: return "editWorkstream"
        }
    }
}

/// Calm Precision Workstream Detail & Markdown Docs Reader.
/// Supports switching between the Workstream Brief, individual Markdown docs (`prd.md`, `design.md`,
/// `verification.md`, etc.) with native share, creating new sessions bound to the workstream,
/// editing workstream phase & brief, and archiving/reopening.
struct WorkstreamDetailView: View {
    @Bindable var store: MultiHubStore
    let workstreamId: String
    var initialDocSlug: String? = nil
    var onSelectSession: ((String) -> Void)? = nil

    @State private var activeTab: WorkstreamDetailTab = .docs
    @State private var detail: WorkstreamDetail? = nil
    @State private var selectedDocSlug: String? = nil // nil == Brief
    @State private var loadedDocsBySlug: [String: WorkstreamDoc] = [:]
    @State private var isLoadingDetail = false
    @State private var isLoadingDoc = false
    @State private var loadError: String? = nil
    @State private var copiedActiveDoc = false
    @State private var pendingSharePayload: LazySharePayload? = nil

    @State private var activeSheet: WorkstreamModalSheet? = nil
    @State private var showArchiveToggleAlert = false
    @State private var isTogglingArchive = false
    @State private var isHeaderExpanded = false
    @State private var selectedPluginSubtab: PluginSlotSurfaceEntry? = nil

    private var pluginSubtabEntries: [PluginSlotSurfaceEntry] {
        PluginCatalogHelper.workstreamSubtabSurfaces(from: store.plugins)
    }

    private var workstream: WorkstreamSummary? {
        detail?.workstream ?? store.snapshot.workstreams.first(where: { $0.id == workstreamId })
    }

    private var isArchived: Bool {
        workstream?.status == "archived"
    }

    private var docs: [WorkstreamDocSummary] {
        detail?.docs ?? []
    }

    private var linkedSessions: [SessionSummary] {
        if let fetched = detail?.sessions, !fetched.isEmpty {
            return fetched.sorted(by: { $0.updatedAt > $1.updatedAt })
        }
        return store.snapshot.sessions
            .filter { $0.workstreamId == workstreamId }
            .sorted(by: { $0.updatedAt > $1.updatedAt })
    }

    private var coordinatorBot: BotSummary? {
        guard let botId = workstream?.coordinatorBotId else { return nil }
        return store.snapshot.bots.first(where: { $0.id == botId })
    }

    private var filePreviewContext: FilePreviewTarget {
        if let primary = linkedSessions.first {
            let repoPath = primary.projectId.flatMap { pid in
                store.snapshot.projects.first(where: { $0.id == pid })?.repoPath
            }
            return FilePreviewTarget(
                sessionId: primary.id,
                nodeId: primary.nodeId,
                cwd: primary.worktreePath ?? repoPath
            )
        }
        let nodeId = coordinatorBot?.defaultNodeId
            ?? store.snapshot.nodes.first(where: { $0.status == "online" })?.id
            ?? store.snapshot.nodes.first?.id
        let repoPath = coordinatorBot?.defaultProjectId.flatMap { pid in
            store.snapshot.projects.first(where: { $0.id == pid })?.repoPath
        }
        return FilePreviewTarget(sessionId: nil, nodeId: nodeId, cwd: repoPath)
    }

    private var activeDocSummary: WorkstreamDocSummary? {
        guard let slug = selectedDocSlug else { return nil }
        return docs.first(where: { $0.slug == slug })
    }

    private var activeDocTitle: String {
        if let slug = selectedDocSlug {
            if let loaded = loadedDocsBySlug[slug] {
                return loaded.title
            }
            if let summary = activeDocSummary {
                return summary.title
            }
            return slug
        }
        return L10n.t("Workstream Brief", "工作流概览")
    }

    private var activeDocFilename: String {
        if let slug = selectedDocSlug {
            return activeDocSummary?.filename ?? (slug.hasSuffix(".md") ? slug : "\(slug).md")
        }
        return "brief.md"
    }

    private var activeMarkdown: String {
        if let slug = selectedDocSlug {
            return loadedDocsBySlug[slug]?.contentMd ?? ""
        }
        return workstream?.briefMd ?? ""
    }

    private var isDocActionDisabled: Bool {
        activeMarkdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || isLoadingDoc
            || (isLoadingDetail && workstream == nil)
    }

    private func buildShareableMarkdown() -> String {
        let title = workstream?.title ?? L10n.t("Workstream", "工作流")
        let header = "# \(title) — \(activeDocTitle)\n\n"
        return TranscriptExporter.sanitizeSecrets(header + activeMarkdown)
    }

    var body: some View {
        Group {
            if let activePluginSubtab = selectedPluginSubtab,
               pluginSubtabEntries.contains(where: { $0.id == activePluginSubtab.id }) {
                VStack(alignment: .leading, spacing: 0) {
                    workstreamTopControls(showBackToNativeButton: true)
                    Divider().overlay(NousTheme.hairline)
                    PluginCanvasView(
                        store: store,
                        pluginId: activePluginSubtab.plugin.id,
                        surfaceId: activePluginSubtab.surface.id,
                        slot: .workstreamSubtab,
                        workstreamId: workstreamId,
                        compactChrome: true,
                        onOpenWorkstream: { targetWsId in
                            if targetWsId == workstreamId {
                                selectedPluginSubtab = nil
                            } else {
                                store.selectedWorkstreamId = targetWsId
                            }
                        },
                        onOpenSession: onSelectSession
                    )
                    .id("\(activePluginSubtab.id)::\(workstreamId)")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        workstreamTopControls(showBackToNativeButton: false)

                        if activeTab == .docs {
                            docsReaderSection
                        } else {
                            linkedSessionsSection
                                .padding(.horizontal, 16)
                                .padding(.vertical, 12)
                        }
                    }
                }
            }
        }
        .background((selectedPluginSubtab == nil && activeTab == .docs ? NousTheme.canvas : NousTheme.surface).ignoresSafeArea())
        .onChange(of: activeTab) { _, _ in
            if selectedPluginSubtab != nil {
                selectedPluginSubtab = nil
            }
        }
        .environment(\.nousFilePreviewContext, filePreviewContext)
        .navigationTitle(workstream?.title ?? L10n.t("Workstream", "工作流"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button {
                        Haptics.light()
                        activeSheet = .newSession
                    } label: {
                        Label(L10n.t("New Session in Workstream", "在工作流中新建会话"), systemImage: "plus.bubble")
                    }
                    .disabled(store.snapshot.bots.isEmpty)

                    Button {
                        Haptics.light()
                        activeSheet = .editWorkstream
                    } label: {
                        Label(L10n.t("Edit Phase & Brief", "编辑阶段与概览"), systemImage: "pencil")
                    }
                    .disabled(workstream == nil)

                    Divider()

                    Button(role: isArchived ? nil : .destructive) {
                        Haptics.light()
                        showArchiveToggleAlert = true
                    } label: {
                        Label(
                            isArchived
                                ? L10n.t("Reopen Workstream", "重新开启工作流")
                                : L10n.t("Archive Workstream", "归档工作流"),
                            systemImage: isArchived ? "tray.and.arrow.up" : "archivebox"
                        )
                    }
                    .disabled(workstream == nil || isTogglingArchive)
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                }
                .accessibilityLabel(L10n.t("Workstream Actions", "工作流操作"))
                .accessibilityIdentifier("workstream-actions-menu")
            }
        }
        .refreshable {
            await loadWorkstreamDetail(forceReloadActiveDoc: true)
        }
        .task(id: workstreamId) {
            selectedDocSlug = initialDocSlug
            selectedPluginSubtab = nil
            loadedDocsBySlug = [:]
            await loadWorkstreamDetail()
            if let slug = initialDocSlug, !slug.isEmpty {
                await loadDocIfNeeded(slug: slug)
            }
        }
        .sheet(item: $pendingSharePayload) { payload in
            ActivityShareSheet(payload: payload)
        }
        .sheet(item: $activeSheet) { modal in
            switch modal {
            case .newSession:
                WorkstreamNewSessionSheet(
                    store: store,
                    workstreamId: workstreamId,
                    defaultBotId: workstream?.coordinatorBotId
                ) { createdSessionId in
                    Task { await loadWorkstreamDetail() }
                    if let onSelectSession {
                        onSelectSession(createdSessionId)
                    }
                }
            case .editWorkstream:
                if let ws = workstream {
                    WorkstreamEditorSheet(store: store, workstream: ws) { updated in
                        detail = WorkstreamDetail(
                            workstream: updated,
                            docs: detail?.docs ?? [],
                            sessions: detail?.sessions ?? linkedSessions
                        )
                        Task { await loadWorkstreamDetail() }
                    }
                }
            }
        }
        .alert(
            isArchived
                ? L10n.t("Reopen Workstream?", "重新开启工作流？")
                : L10n.t("Archive Workstream?", "归档工作流？"),
            isPresented: $showArchiveToggleAlert
        ) {
            Button(L10n.t("Cancel", "取消"), role: .cancel) {}
            Button(
                isArchived ? L10n.t("Reopen", "确认开启") : L10n.t("Archive", "确认归档"),
                role: isArchived ? nil : .destructive
            ) {
                toggleWorkstreamArchive()
            }
        } message: {
            Text(
                isArchived
                    ? L10n.t(
                        "This workstream will return to the active list in Fleet.",
                        "该工作流将重新回到军团页的活跃工作流列表。"
                    )
                    : L10n.t(
                        "Archived workstreams are hidden from the default active list and can be reopened anytime.",
                        "归档后的工作流将从默认活跃列表隐藏，可随时重新开启。"
                    )
            )
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workstream-detail-view")
    }

    // MARK: - Top Header, Segmented Switcher & Optional Plugin Subtabs

    private func workstreamTopControls(showBackToNativeButton: Bool) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if let ws = workstream {
                headerCard(ws)
            }

            // Segmented Switcher: Brief & Docs vs Linked Sessions
            Picker(L10n.t("Section", "视图"), selection: $activeTab) {
                Text(L10n.t("Brief & Docs", "概览与文档"))
                    .tag(WorkstreamDetailTab.docs)
                Text(L10n.t("Sessions (\(linkedSessions.count))", "关联会话 (\(linkedSessions.count))"))
                    .tag(WorkstreamDetailTab.sessions)
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("workstream-segment-picker")

            // Compact `workstream.subtab` plugin access strip (only visible when enabled subtab plugins exist)
            if !pluginSubtabEntries.isEmpty {
                HStack(spacing: 8) {
                    if showBackToNativeButton {
                        Button {
                            Haptics.selection()
                            selectedPluginSubtab = nil
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "doc.text")
                                    .font(.caption2.weight(.semibold))
                                Text(L10n.t("Native", "概览"))
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(NousTheme.accentSoft, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("workstream-plugin-subtab-back-native")
                    }

                    WorkstreamPluginSubtabsStrip(
                        entries: pluginSubtabEntries,
                        selectedEntryId: selectedPluginSubtab?.id
                    ) { entry in
                        if selectedPluginSubtab?.id == entry.id {
                            selectedPluginSubtab = nil
                        } else {
                            selectedPluginSubtab = entry
                        }
                    }
                }
            }

            if let loadError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(NousTheme.warn)
                    Text(loadError)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                    Spacer()
                    Button(L10n.t("Retry", "重试")) {
                        Task { await loadWorkstreamDetail() }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
                }
                .padding(12)
                .calmCard(cornerRadius: NousTheme.radiusMedium, fill: NousTheme.cardBackground, border: NousTheme.warn.opacity(0.35))
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 12)
        .background(NousTheme.surface)
    }

    // MARK: - Concise Collapsible 2-Line Header Summary

    private func headerCard(_ ws: WorkstreamSummary) -> some View {
        let hasExtraMeta = coordinatorBot != nil || !ws.tags.isEmpty
        return VStack(alignment: .leading, spacing: 8) {
            Button {
                guard hasExtraMeta else { return }
                Haptics.light()
                withAnimation(.easeInOut(duration: 0.18)) {
                    isHeaderExpanded.toggle()
                }
            } label: {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .center, spacing: 8) {
                        Text(ws.title)
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(isHeaderExpanded ? 3 : 1)
                            .multilineTextAlignment(.leading)

                        Spacer(minLength: 4)

                        if hasExtraMeta {
                            Image(systemName: isHeaderExpanded ? "chevron.up" : "chevron.down")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                    }

                    HStack(spacing: 8) {
                        Text(L10n.workstreamPhase(ws.phase))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(phaseColor(ws.phase))
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(phaseColor(ws.phase).opacity(0.13), in: Capsule())

                        if ws.status == "archived" {
                            Text(L10n.t("Archived", "已归档"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.inkSecondary)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(NousTheme.surfaceSubtle, in: Capsule())
                        }

                        Text(L10n.t("\(docs.count) docs · \(linkedSessions.count) sessions", "\(docs.count) 文档 · \(linkedSessions.count) 会话"))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)

                        Spacer(minLength: 4)

                        Text(L10n.relativeTime(fromMs: ws.updatedAt))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isHeaderExpanded {
                Divider().overlay(NousTheme.hairline)

                if let bot = coordinatorBot {
                    HStack(spacing: 8) {
                        BotMonogramAvatar(name: bot.name, seed: bot.slug, size: 22)
                        Text(L10n.t("Coordinator: \(bot.name)", "统筹智能体：\(bot.name)"))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                }

                if !ws.tags.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(ws.tags, id: \.self) { tag in
                                Text("#\(tag)")
                                    .font(.caption2.monospaced().weight(.medium))
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(NousTheme.surfaceSubtle, in: Capsule())
                            }
                        }
                    }
                    .scrollClipDisabled()
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .calmCard(cornerRadius: NousTheme.radiusMedium)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workstream-header-card")
    }

    // MARK: - Full-Bleed Brief & Docs Reader Section

    @ViewBuilder
    private var docsReaderSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Document Selector Pills (Brief + all Workstream Markdown docs)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    docSelectorPill(
                        label: L10n.t("Brief", "概览"),
                        icon: "doc.plaintext",
                        isSelected: selectedDocSlug == nil,
                        identifier: "workstream-doc-pill-brief"
                    ) {
                        Haptics.selection()
                        selectedDocSlug = nil
                    }

                    ForEach(docs) { doc in
                        docSelectorPill(
                            label: doc.filename,
                            icon: "doc.richtext",
                            isSelected: selectedDocSlug == doc.slug,
                            identifier: "workstream-doc-pill-\(doc.slug)"
                        ) {
                            Haptics.selection()
                            selectedDocSlug = doc.slug
                            Task { await loadDocIfNeeded(slug: doc.slug) }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
            }
            .background(NousTheme.surface)

            Divider().overlay(NousTheme.hairline)

            // Full-Bleed Document Reading Canvas (`NousTheme.canvas` + `.document` density)
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .center, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(activeDocTitle)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                            .accessibilityIdentifier("workstream-active-doc-title")

                        HStack(spacing: 6) {
                            Text(activeDocFilename)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NousTheme.inkTertiary)

                            if let slug = selectedDocSlug,
                               let summary = docs.first(where: { $0.slug == slug }) {
                                if summary.byteSize > 0 {
                                    Text("·")
                                        .foregroundStyle(NousTheme.inkTertiary)
                                    Text(formattedByteSize(summary.byteSize))
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(NousTheme.inkTertiary)
                                }
                                if summary.updatedAt > 0 {
                                    Text("·")
                                        .foregroundStyle(NousTheme.inkTertiary)
                                    Text(L10n.relativeTime(fromMs: summary.updatedAt))
                                        .font(.caption2)
                                        .foregroundStyle(NousTheme.inkTertiary)
                                }
                            }
                        }
                    }

                    Spacer(minLength: 4)

                    // Copy Markdown Button (sanitized lazily on tap)
                    Button {
                        Haptics.light()
                        let sanitized = buildShareableMarkdown()
                        #if canImport(UIKit)
                        UIPasteboard.general.string = sanitized
                        #endif
                        copiedActiveDoc = true
                        Task {
                            try? await Task.sleep(nanoseconds: 1_500_000_000)
                            copiedActiveDoc = false
                        }
                    } label: {
                        Image(systemName: copiedActiveDoc ? "checkmark" : "doc.on.doc")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(copiedActiveDoc ? NousTheme.ok : NousTheme.inkSecondary)
                            .padding(7)
                            .background(NousTheme.surfaceElevated, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isDocActionDisabled)
                    .opacity(isDocActionDisabled ? 0.45 : 1.0)
                    .accessibilityLabel(L10n.t("Copy Markdown", "复制 Markdown"))
                    .accessibilityIdentifier("workstream-copy-doc-button")

                    // Native iOS Share Sheet (sanitized lazily on tap)
                    Button {
                        Haptics.light()
                        let sanitized = buildShareableMarkdown()
                        pendingSharePayload = LazySharePayload(
                            subject: activeDocTitle,
                            text: sanitized
                        )
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "square.and.arrow.up")
                                .font(.caption.weight(.semibold))
                            Text(L10n.t("Share", "分享"))
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(NousTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isDocActionDisabled)
                    .opacity(isDocActionDisabled ? 0.45 : 1.0)
                    .accessibilityIdentifier("workstream-share-doc-button")
                }

                Divider().overlay(NousTheme.hairline)

                if (isLoadingDetail && workstream == nil) || isLoadingDoc {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text(L10n.t("Loading document…", "正在加载文档…"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 28)
                } else if activeMarkdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "doc.text")
                            .font(.title2)
                            .foregroundStyle(NousTheme.inkTertiary)
                        Text(L10n.t("No content written yet.", "暂无文档内容。"))
                            .font(.footnote)
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 24)
                } else {
                    MarkdownContentView(text: activeMarkdown, store: store, density: .document)
                        .equatable()
                }
            }
            .padding(.horizontal, 18)
            .padding(.top, 16)
            .padding(.bottom, 36)
            .frame(maxWidth: 740, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
            .background(NousTheme.canvas)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("workstream-doc-reader-card")
        }
    }

    private func docSelectorPill(
        label: String,
        icon: String,
        isSelected: Bool,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.caption2.weight(.semibold))
                Text(label)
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
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Linked Sessions Section

    @ViewBuilder
    private var linkedSessionsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            if linkedSessions.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.title2)
                        .foregroundStyle(NousTheme.inkTertiary)
                    Text(L10n.t("No Linked Sessions Yet", "暂无关联会话"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(L10n.t(
                        "Sessions bound to this workstream will appear here.",
                        "绑定到此工作流的会话将显示在这里。"
                    ))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .multilineTextAlignment(.center)

                    if !store.snapshot.bots.isEmpty {
                        Button {
                            Haptics.light()
                            activeSheet = .newSession
                        } label: {
                            Label(L10n.t("New Session in Workstream", "在工作流中新建会话"), systemImage: "plus.bubble")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.primaryButtonFg)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                                .background(NousTheme.primaryButtonBg, in: Capsule())
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .padding(.top, 4)
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 28)
                .padding(.horizontal, 16)
                .calmCard()
            } else {
                ForEach(linkedSessions) { session in
                    linkedSessionCard(session)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workstream-sessions-list")
    }

    private func linkedSessionCard(_ session: SessionSummary) -> some View {
        let bot = store.snapshot.bots.first(where: { $0.id == session.botId })
        return Button {
            Haptics.light()
            if let onSelectSession {
                onSelectSession(session.id)
            } else {
                store.selectedWorkstreamId = nil
                store.selectedTab = .sessions
                store.selectedSessionId = session.id
            }
        } label: {
            HStack(alignment: .top, spacing: 10) {
                BotMonogramAvatar(
                    name: bot?.name ?? session.botId,
                    seed: bot?.slug ?? session.botId,
                    size: 34
                )
                .padding(.top, 1)

                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .center, spacing: 6) {
                        Text(session.displayTitle)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text(L10n.relativeTime(fromMs: session.updatedAt))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                    }

                    if let preview = session.displayPreview, !preview.isEmpty {
                        Text(preview)
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(2)
                    }

                    HStack(spacing: 8) {
                        SessionStateBadge(state: session.effectiveDerivedState)
                        if let branch = session.branchName, !branch.isEmpty {
                            HStack(spacing: 3) {
                                Image(systemName: "arrow.triangle.branch")
                                    .font(.system(size: 10))
                                Text(branch)
                                    .font(.caption2.monospaced())
                                    .lineLimit(1)
                            }
                            .foregroundStyle(NousTheme.inkTertiary)
                        }
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                }
            }
            .padding(12)
            .calmCard(cornerRadius: NousTheme.radiusMedium)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("workstream-session-row-\(session.id)")
    }

    // MARK: - Mutations & Data Loading

    private func toggleWorkstreamArchive() {
        guard !isTogglingArchive else { return }
        let targetArchive = !isArchived
        Haptics.warning()
        isTogglingArchive = true
        loadError = nil
        Task {
            do {
                try await store.toggleWorkstreamArchive(id: workstreamId, archive: targetArchive)
                Haptics.success()
                await loadWorkstreamDetail()
            } catch {
                Haptics.error()
                loadError = error.localizedDescription
            }
            isTogglingArchive = false
        }
    }

    private func loadWorkstreamDetail(forceReloadActiveDoc: Bool = false) async {
        isLoadingDetail = true
        loadError = nil
        defer { isLoadingDetail = false }
        do {
            let fetched = try await store.fetchWorkstreamDetail(workstreamId: workstreamId)
            self.detail = fetched
            if let slug = selectedDocSlug, forceReloadActiveDoc || loadedDocsBySlug[slug] == nil {
                await loadDocIfNeeded(slug: slug, force: forceReloadActiveDoc)
            }
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func loadDocIfNeeded(slug: String, force: Bool = false) async {
        if !force, loadedDocsBySlug[slug] != nil {
            return
        }
        isLoadingDoc = true
        loadError = nil
        defer { isLoadingDoc = false }
        do {
            let doc = try await store.fetchWorkstreamDoc(workstreamId: workstreamId, slug: slug)
            loadedDocsBySlug[slug] = doc
        } catch {
            loadError = error.localizedDescription
        }
    }

    // MARK: - Helpers

    private func phaseColor(_ phase: String) -> Color {
        switch phase {
        case "planning": return NousTheme.delegation
        case "in_progress": return NousTheme.accent
        case "verifying": return NousTheme.warn
        case "ready_to_archive": return NousTheme.ok
        default: return NousTheme.inkSecondary
        }
    }

    private func formattedByteSize(_ bytes: Int) -> String {
        if bytes >= 1024 {
            return String(format: "%.1f KB", Double(bytes) / 1024.0)
        }
        return "\(bytes) B"
    }
}

// MARK: - New Session in Workstream Sheet

private struct WorkstreamNewSessionSheet: View {
    @Bindable var store: MultiHubStore
    let workstreamId: String
    let defaultBotId: String?
    let onCreated: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var selectedBotId: String = ""
    @State private var titleText: String = ""
    @State private var promptText: String = ""
    @State private var isCreating = false
    @State private var createErrorMessage: String? = nil

    private var selectedBot: BotSummary? {
        store.snapshot.bots.first(where: { $0.id == selectedBotId }) ?? store.snapshot.bots.first
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(L10n.t("Select Bot", "选择智能体")) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(store.snapshot.bots) { bot in
                                let isSelected = selectedBot?.id == bot.id
                                Button {
                                    Haptics.selection()
                                    selectedBotId = bot.id
                                } label: {
                                    HStack(spacing: 7) {
                                        BotMonogramAvatar(
                                            name: bot.name,
                                            seed: bot.slug,
                                            size: 24,
                                            invertedOnAccent: isSelected
                                        )
                                        Text(bot.name)
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                                            .lineLimit(1)
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(
                                        isSelected ? NousTheme.primaryButtonBg : NousTheme.surfaceElevated,
                                        in: Capsule()
                                    )
                                    .overlay(
                                        Capsule().strokeBorder(isSelected ? Color.clear : NousTheme.hairline, lineWidth: 1)
                                    )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    .scrollClipDisabled()
                }
                .listRowBackground(NousTheme.cardBackground)

                Section(L10n.t("Session Details (Optional)", "会话信息（可选）")) {
                    TextField(L10n.t("Session title", "会话标题"), text: $titleText)
                    TextField(
                        L10n.t("Opening prompt to dispatch immediately…", "首条指令（留空则仅创建会话）…"),
                        text: $promptText,
                        axis: .vertical
                    )
                    .lineLimit(3...6)
                }
                .listRowBackground(NousTheme.cardBackground)

                if let createErrorMessage {
                    Section {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(NousTheme.danger)
                            Text(createErrorMessage)
                                .font(.caption)
                                .foregroundStyle(NousTheme.danger)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .listRowBackground(NousTheme.cardBackground)
                    .accessibilityIdentifier("workstream-new-session-error")
                }
            }
            .nousGroupedFormStyle()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(L10n.t("New Workstream Session", "在工作流中新建会话"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        createSession()
                    } label: {
                        if isCreating {
                            ProgressView()
                        } else {
                            Text(L10n.t("Start", "创建"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(isCreating || selectedBot == nil)
                    .accessibilityIdentifier("workstream-new-session-confirm")
                }
            }
            .onAppear {
                if selectedBotId.isEmpty {
                    selectedBotId = defaultBotId ?? store.snapshot.bots.first?.id ?? ""
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func createSession() {
        guard let bot = selectedBot, !isCreating else { return }
        Haptics.medium()
        isCreating = true
        createErrorMessage = nil
        let cleanTitle = titleText.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanPrompt = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            let ok = await store.startNewSession(
                botId: bot.id,
                title: cleanTitle.isEmpty ? nil : cleanTitle,
                workstreamId: workstreamId,
                initialPrompt: cleanPrompt.isEmpty ? nil : cleanPrompt
            )
            isCreating = false
            if ok {
                Haptics.success()
                let createdId = store.selectedSessionId
                dismiss()
                if let createdId {
                    onCreated(createdId)
                }
            } else {
                Haptics.error()
                createErrorMessage = store.lastErrorMessage
                    ?? L10n.t(
                        "Failed to create session. Check Hub connection and try again.",
                        "创建会话失败，请检查 Hub 连接后重试。"
                    )
            }
        }
    }
}

// MARK: - Edit Phase & Brief Sheet

private struct WorkstreamEditorSheet: View {
    @Bindable var store: MultiHubStore
    let workstream: WorkstreamSummary
    let onSaved: (WorkstreamSummary) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var titleText: String
    @State private var phase: String
    @State private var briefMd: String
    @State private var isSaving = false
    @State private var saveError: String? = nil

    private let phases = ["planning", "in_progress", "verifying", "ready_to_archive"]

    init(store: MultiHubStore, workstream: WorkstreamSummary, onSaved: @escaping (WorkstreamSummary) -> Void) {
        self.store = store
        self.workstream = workstream
        self.onSaved = onSaved
        _titleText = State(initialValue: workstream.title)
        _phase = State(initialValue: workstream.phase)
        _briefMd = State(initialValue: workstream.briefMd)
    }

    private var trimmedTitle: String {
        titleText.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(L10n.t("Title & Phase", "标题与阶段")) {
                    TextField(L10n.t("Workstream title", "工作流标题"), text: $titleText)
                        .accessibilityIdentifier("workstream-editor-title-field")

                    Picker(L10n.t("Phase", "阶段"), selection: $phase) {
                        ForEach(phases, id: \.self) { p in
                            Text(L10n.workstreamPhase(p)).tag(p)
                        }
                    }
                    .accessibilityIdentifier("workstream-editor-phase-picker")
                }
                .listRowBackground(NousTheme.cardBackground)

                Section(L10n.t("Brief (Markdown)", "工作流概览 (Markdown)")) {
                    TextEditor(text: $briefMd)
                        .font(.subheadline.monospaced())
                        .frame(minHeight: 180)
                        .accessibilityIdentifier("workstream-editor-brief-field")
                }
                .listRowBackground(NousTheme.cardBackground)

                if let saveError {
                    Section {
                        Text(saveError)
                            .font(.caption)
                            .foregroundStyle(NousTheme.danger)
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }
            }
            .nousGroupedFormStyle()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(L10n.t("Edit Workstream", "编辑工作流"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        save()
                    } label: {
                        if isSaving {
                            ProgressView()
                        } else {
                            Text(L10n.t("Save", "保存"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(isSaving || trimmedTitle.isEmpty)
                    .accessibilityIdentifier("workstream-editor-save-button")
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func save() {
        guard !isSaving, !trimmedTitle.isEmpty else { return }
        Haptics.medium()
        isSaving = true
        saveError = nil
        Task {
            do {
                let updated = try await store.updateWorkstream(
                    id: workstream.id,
                    title: trimmedTitle,
                    phase: phase,
                    briefMd: briefMd
                )
                Haptics.success()
                isSaving = false
                onSaved(updated)
                dismiss()
            } catch {
                Haptics.error()
                isSaving = false
                saveError = error.localizedDescription
            }
        }
    }
}
