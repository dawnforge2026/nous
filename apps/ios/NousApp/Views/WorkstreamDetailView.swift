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

/// Calm Precision Workstream Detail & Markdown Docs Reader.
/// Supports switching between the Workstream Brief, individual Markdown docs (`prd.md`, `design.md`,
/// `verification.md`, etc.) with native `ShareLink`, and linked Sessions with direct tap-to-open.
struct WorkstreamDetailView: View {
    @Bindable var store: MultiHubStore
    let workstreamId: String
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

    private var workstream: WorkstreamSummary? {
        detail?.workstream ?? store.snapshot.workstreams.first(where: { $0.id == workstreamId })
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

    private func buildShareableMarkdown() -> String {
        let title = workstream?.title ?? L10n.t("Workstream", "工作流")
        let header = "# \(title) — \(activeDocTitle)\n\n"
        return TranscriptExporter.sanitizeSecrets(header + activeMarkdown)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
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

                if activeTab == .docs {
                    docsReaderSection
                } else {
                    linkedSessionsSection
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
        .background(NousTheme.surface.ignoresSafeArea())
        .navigationTitle(workstream?.title ?? L10n.t("Workstream", "工作流"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .refreshable {
            await loadWorkstreamDetail(forceReloadActiveDoc: true)
        }
        .task(id: workstreamId) {
            selectedDocSlug = nil
            loadedDocsBySlug = [:]
            await loadWorkstreamDetail()
        }
        .sheet(item: $pendingSharePayload) { payload in
            ActivityShareSheet(payload: payload)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workstream-detail-view")
    }

    // MARK: - Header Card

    private func headerCard(_ ws: WorkstreamSummary) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(ws.title)
                        .font(.headline.weight(.bold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .fixedSize(horizontal: false, vertical: true)

                    HStack(spacing: 8) {
                        Text(L10n.workstreamPhase(ws.phase))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(phaseColor(ws.phase))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(phaseColor(ws.phase).opacity(0.13), in: Capsule())

                        if ws.status == "archived" {
                            Text(L10n.t("Archived", "已归档"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.inkSecondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(NousTheme.surfaceSubtle, in: Capsule())
                        }

                        Text(L10n.relativeTime(fromMs: ws.updatedAt))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                }
                Spacer(minLength: 4)
            }

            if let bot = coordinatorBot {
                HStack(spacing: 8) {
                    BotMonogramAvatar(name: bot.name, seed: bot.slug, size: 24)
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
            }

            HStack(spacing: 14) {
                Label(
                    L10n.t("\(docs.count) docs", "\(docs.count) 篇文档"),
                    systemImage: "doc.text"
                )
                .font(.caption2.weight(.medium))
                .foregroundStyle(NousTheme.inkSecondary)

                Label(
                    L10n.t("\(linkedSessions.count) sessions", "\(linkedSessions.count) 个会话"),
                    systemImage: "bubble.left.and.bubble.right"
                )
                .font(.caption2.weight(.medium))
                .foregroundStyle(NousTheme.inkSecondary)

                Spacer()
            }
        }
        .padding(14)
        .calmCard()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workstream-header-card")
    }

    // MARK: - Brief & Docs Reader Section

    @ViewBuilder
    private var docsReaderSection: some View {
        VStack(alignment: .leading, spacing: 12) {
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
                .padding(.vertical, 2)
            }

            // Document Reader Card
            VStack(alignment: .leading, spacing: 12) {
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
                    .disabled(activeMarkdown.isEmpty)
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
                    .disabled(activeMarkdown.isEmpty)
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
                    MarkdownContentView(text: activeMarkdown, store: store)
                }
            }
            .padding(14)
            .calmCard()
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
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 28)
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

                    if let preview = session.lastMessagePreview ?? session.firstUserPreview, !preview.isEmpty {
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

    // MARK: - Data Loading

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
