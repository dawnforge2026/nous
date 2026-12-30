import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

private enum SessionDiffTab: String, CaseIterable, Identifiable {
    case workingTree = "working_tree"
    case vsBase = "vs_base"
    case checkpoints = "checkpoints"

    var id: String { rawValue }
}

/// Mobile Git Worktree Diff, Checkpoints & 1-Tap Commit & Push Ship Viewer.
/// Features compact single-gutter iPhone diff readability, line wrap toggle, syntax-tinted
/// selectable lines, bottom File Switcher + Hunk ↑/↓ navigation, Face-ID-gated Commit & Push,
/// and Hidden Git Ref Checkpoints with pre-restore preview.
struct SessionDiffSheetView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String
    var worktreePath: String? = nil
    var embeddedInNavigationStack: Bool = false
    var onQuoteToComposer: ((String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var activeTab: SessionDiffTab = .workingTree
    @State private var diffResponse: SessionDiffResponse? = nil
    @State private var loadedDiffTab: SessionDiffTab? = nil
    @State private var checkpoints: [SessionCheckpointRecord] = []
    @State private var hasLoadedCheckpoints = false
    @State private var expandedFileIds: Set<String> = []
    @State private var expandedCheckpointRefIds: Set<String> = []
    @State private var wrapDiffLines: Bool = false
    @State private var activeHunkNavIndex: Int = 0
    @State private var scrollTargetId: String? = nil
    @State private var scrollTrigger: Int = 0

    @State private var isLoading = false
    @State private var unsupportedByHub = false
    @State private var loadError: String? = nil
    @State private var copiedFeedback: String? = nil

    // Checkpoint restore preview & execution
    @State private var pendingRestoreCheckpoint: SessionCheckpointRecord? = nil
    @State private var restoringCheckpointId: String? = nil
    @State private var restoreFeedback: String? = nil

    // 1-Tap Commit & Push ship modal
    @State private var showCommitPushSheet = false
    @State private var commitMessageDraft: String = ""
    @State private var isShippingCommitPush = false
    @State private var shipErrorMessage: String? = nil

    private var session: SessionSummary? {
        store.snapshot.sessions.first(where: { $0.id == sessionId })
    }

    private var resolvedWorktreePath: String? {
        let candidate = (worktreePath ?? session?.worktreePath)?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let candidate, !candidate.isEmpty { return candidate }
        if let pid = session?.projectId,
           let repo = store.snapshot.projects.first(where: { $0.id == pid })?.repoPath.trimmingCharacters(in: .whitespacesAndNewlines),
           !repo.isEmpty {
            return repo
        }
        return nil
    }

    private var resolvedNodeId: String? {
        if let nid = diffResponse?.nodeId, !nid.isEmpty { return nid }
        if let nid = session?.nodeId, !nid.isEmpty { return nid }
        return nil
    }

    private var useCompactGutter: Bool {
        horizontalSizeClass == .compact
    }

    private var hunkNavTargets: [DiffHunkNavTarget] {
        CompactDiffGutterFormatter.flattenHunkTargets(files: diffResponse?.files ?? [])
    }

    private var canCommitAndPush: Bool {
        guard activeTab == .workingTree,
              let response = diffResponse,
              !response.files.isEmpty,
              resolvedWorktreePath != nil,
              resolvedNodeId != nil else {
            return false
        }
        return session?.isActiveTurn != true
    }

    var body: some View {
        Group {
            if embeddedInNavigationStack {
                mainScaffold
            } else {
                NavigationStack {
                    mainScaffold
                }
                .presentationDetents([.medium, .large])
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("session-diff-sheet")
    }

    private var mainScaffold: some View {
        VStack(spacing: 0) {
            Picker(L10n.t("Diff View", "变更视图"), selection: $activeTab) {
                Text(L10n.t("Working Tree", "工作区")).tag(SessionDiffTab.workingTree)
                Text(L10n.t("vs Base", "对比基线")).tag(SessionDiffTab.vsBase)
                Text(L10n.t("Checkpoints", "检查点")).tag(SessionDiffTab.checkpoints)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(NousTheme.surface)
            .accessibilityIdentifier("session-diff-mode-picker")

            Divider().overlay(NousTheme.hairline)

            contentBody
        }
        .background(NousTheme.surface.ignoresSafeArea())
        .navigationTitle(L10n.t("Changes & Checkpoints", "代码变更与检查点"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if activeTab != .checkpoints {
                    Button {
                        Haptics.selection()
                        wrapDiffLines.toggle()
                    } label: {
                        Image(systemName: wrapDiffLines ? "text.alignleft" : "arrow.left.and.right")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(wrapDiffLines ? NousTheme.accent : NousTheme.inkSecondary)
                    }
                    .accessibilityLabel(L10n.t("Toggle line wrap", "切换自动换行"))
                    .accessibilityIdentifier("session-diff-wrap-toggle")
                }

                Button {
                    Haptics.light()
                    Task { await loadActiveTab() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                }
                .disabled(isLoading)
                .accessibilityLabel(L10n.t("Refresh diff", "刷新变更"))
                .accessibilityIdentifier("session-diff-refresh-button")

                Button(L10n.t("Done", "完成")) {
                    dismiss()
                }
                .accessibilityIdentifier("session-diff-done-button")
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 8) {
                if let feedback = restoreFeedback ?? copiedFeedback {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.subheadline)
                            .foregroundStyle(NousTheme.ok)
                        Text(feedback)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(2)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(.regularMaterial, in: Capsule())
                    .overlay(Capsule().strokeBorder(NousTheme.ok.opacity(0.32), lineWidth: 1))
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                }

                if activeTab != .checkpoints, let response = diffResponse, !response.files.isEmpty {
                    bottomNavigationAndShipBar(response)
                }
            }
        }
        .sheet(item: $pendingRestoreCheckpoint) { cp in
            CheckpointPreRestorePreviewSheet(
                checkpoint: cp,
                requireFaceId: store.requireFaceIdForHardL2,
                dirtyFilesCount: diffResponse?.files.count ?? 0,
                onConfirm: {
                    pendingRestoreCheckpoint = nil
                    Task { await performRestore(cp) }
                }
            )
        }
        .sheet(isPresented: $showCommitPushSheet) {
            CommitAndPushSheet(
                branchName: session?.branchName ?? "HEAD",
                filesCount: diffResponse?.files.count ?? 0,
                totalAdded: diffResponse?.totalAdded ?? 0,
                totalRemoved: diffResponse?.totalRemoved ?? 0,
                requireFaceId: store.requireFaceIdForHardL2,
                commitMessage: $commitMessageDraft,
                isSubmitting: isShippingCommitPush,
                errorMessage: shipErrorMessage,
                onSubmit: {
                    Task { await performCommitAndPush() }
                }
            )
        }
        .task(id: activeTab) {
            await loadActiveTab()
        }
    }

    // MARK: - Bottom File Switcher, Hunk ↑/↓ & 1-Tap Commit & Push Bar

    private func bottomNavigationAndShipBar(_ response: SessionDiffResponse) -> some View {
        VStack(spacing: 0) {
            Divider().overlay(NousTheme.hairline)

            HStack(spacing: 8) {
                // Compact File Switcher Menu
                Menu {
                    ForEach(Array(response.files.enumerated()), id: \.element.id) { idx, file in
                        Button {
                            Haptics.selection()
                            expandedFileIds.insert(file.id)
                            scrollTargetId = "diff-file-\(file.id)"
                            scrollTrigger += 1
                        } label: {
                            Text("\(file.status.rawValue) \((file.path as NSString).lastPathComponent) (+\(file.addedLines)/-\(file.removedLines))")
                        }
                        .accessibilityIdentifier("session-diff-switcher-file-\(idx)")
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "doc.text")
                            .font(.caption.weight(.semibold))
                        Text(L10n.t("\(response.files.count) files", "\(response.files.count) 文件"))
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    .foregroundStyle(NousTheme.inkPrimary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(NousTheme.surfaceElevated, in: Capsule())
                }
                .accessibilityIdentifier("session-diff-file-switcher")

                // Hunk ↑ / ↓ Navigation
                if !hunkNavTargets.isEmpty {
                    HStack(spacing: 2) {
                        Button {
                            stepHunk(delta: -1)
                        } label: {
                            Image(systemName: "chevron.up")
                                .font(.caption.weight(.bold))
                                .frame(width: 28, height: 28)
                                .background(NousTheme.surfaceElevated, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Previous hunk", "上一个变更块"))
                        .accessibilityIdentifier("session-diff-hunk-prev")

                        Text("\(min(activeHunkNavIndex + 1, hunkNavTargets.count))/\(hunkNavTargets.count)")
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .frame(minWidth: 28)

                        Button {
                            stepHunk(delta: 1)
                        } label: {
                            Image(systemName: "chevron.down")
                                .font(.caption.weight(.bold))
                                .frame(width: 28, height: 28)
                                .background(NousTheme.surfaceElevated, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Next hunk", "下一个变更块"))
                        .accessibilityIdentifier("session-diff-hunk-next")
                    }
                }

                Spacer(minLength: 4)

                // 1-Tap Face-ID-Gated Commit & Push CTA (Working Tree only, non-force)
                if canCommitAndPush {
                    Button {
                        Haptics.medium()
                        shipErrorMessage = nil
                        if commitMessageDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            let defaultTitle = session?.displayTitle ?? "Update workspace changes"
                            commitMessageDraft = "chore: \(defaultTitle.prefix(64))"
                        }
                        showCommitPushSheet = true
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: store.requireFaceIdForHardL2 ? "faceid" : "arrow.up.circle.fill")
                                .font(.caption.weight(.bold))
                            Text(L10n.t("Commit & Push", "提交并推送"))
                                .font(.caption.weight(.bold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(NousTheme.okButtonBg, in: Capsule())
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityIdentifier("session-diff-commit-push-button")
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background(.regularMaterial)
        }
    }

    private func stepHunk(delta: Int) {
        let targets = hunkNavTargets
        guard !targets.isEmpty else { return }
        Haptics.selection()
        activeHunkNavIndex = (activeHunkNavIndex + delta + targets.count) % targets.count
        let target = targets[activeHunkNavIndex]
        expandedFileIds.insert(target.fileId)
        scrollTargetId = "diff-hunk-\(target.id)"
        scrollTrigger += 1
    }

    // MARK: - Content Switch

    @ViewBuilder
    private var contentBody: some View {
        if activeTab == .checkpoints {
            checkpointsContent
        } else {
            diffContent
        }
    }

    // MARK: - Diff List

    @ViewBuilder
    private var diffContent: some View {
        let isSwitchingDiffMode = loadedDiffTab != activeTab
        if (isLoading && (diffResponse == nil || isSwitchingDiffMode)) || (isSwitchingDiffMode && loadError == nil && !unsupportedByHub) {
            loadingStateView(
                message: activeTab == .vsBase
                    ? L10n.t("Loading base branch diff…", "正在加载基线分支对比…")
                    : L10n.t("Loading working tree changes…", "正在加载工作区变更…")
            )
            .accessibilityIdentifier("session-diff-loading-state")
        } else if unsupportedByHub {
            emptyStateCard(
                icon: "arrow.triangle.branch",
                title: L10n.t("Diff Unavailable on This Hub", "当前 Hub 暂不支持变更预览"),
                subtitle: L10n.t(
                    "Upgrade your Hub or bind a Git worktree session to inspect working tree and base diffs.",
                    "升级 Hub 或在 Git 工作树会话中即可查看工作区与基线分支变更。"
                )
            )
        } else if let err = loadError {
            emptyStateCard(
                icon: "exclamationmark.triangle",
                title: L10n.t("Could Not Load Diff", "无法加载代码变更"),
                subtitle: err,
                retryAction: {
                    Haptics.light()
                    Task { await loadActiveTab() }
                }
            )
            .accessibilityIdentifier("session-diff-error-state")
        } else if let response = diffResponse {
            if response.files.isEmpty {
                emptyStateCard(
                    icon: "checkmark.circle",
                    title: L10n.t("Working Tree Clean", "当前工作区无变更"),
                    subtitle: activeTab == .vsBase
                        ? L10n.t("No differences against the base branch.", "与基线分支相比暂无代码差异。")
                        : L10n.t("No uncommitted modifications in this worktree.", "该工作树暂无未提交修改。")
                )
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 10) {
                            if isLoading {
                                HStack(spacing: 8) {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .tint(NousTheme.accent)
                                    Text(L10n.t("Refreshing changes…", "正在刷新变更…"))
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(NousTheme.inkSecondary)
                                    Spacer()
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                            }

                            diffSummaryHeader(response)

                            if response.truncated {
                                truncationNoticeBanner(
                                    L10n.t(
                                        "Diff output was truncated by the Hub for size safety.",
                                        "由于变更体量较大，Hub 已安全截断部分输出。"
                                    )
                                )
                            }

                            ForEach(Array(response.files.enumerated()), id: \.element.id) { idx, file in
                                diffFileCard(file, index: idx)
                                    .id("diff-file-\(file.id)")
                            }
                        }
                        .padding(14)
                    }
                    .refreshable {
                        await loadActiveTab()
                    }
                    .onChange(of: scrollTrigger) { _, _ in
                        guard let target = scrollTargetId else { return }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
                            withAnimation(.easeInOut(duration: 0.22)) {
                                proxy.scrollTo(target, anchor: .top)
                            }
                        }
                    }
                }
            }
        } else {
            emptyStateCard(
                icon: "doc.text.magnifyingglass",
                title: L10n.t("No Workspace Diff", "暂无工作区变更"),
                subtitle: L10n.t("Pull down to refresh.", "下拉刷新以重新检查。")
            )
        }
    }

    private func diffSummaryHeader(_ response: SessionDiffResponse) -> some View {
        HStack(spacing: 8) {
            Label(
                L10n.t(
                    "\(response.files.count) file\(response.files.count == 1 ? "" : "s")",
                    "\(response.files.count) 个文件"
                ),
                systemImage: "doc.on.doc"
            )
            .font(.caption.weight(.semibold))
            .foregroundStyle(NousTheme.inkPrimary)

            if let base = response.baseRef, !base.isEmpty {
                Text(base)
                    .font(.caption2.monospaced().weight(.medium))
                    .foregroundStyle(NousTheme.accent)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(NousTheme.accentSoft, in: Capsule())
                    .lineLimit(1)
            } else if let branch = session?.branchName, !branch.isEmpty {
                Text(branch)
                    .font(.caption2.monospaced().weight(.medium))
                    .foregroundStyle(NousTheme.accent)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(NousTheme.accentSoft, in: Capsule())
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            HStack(spacing: 6) {
                Text("+\(response.totalAdded)")
                    .font(.caption.monospacedDigit().weight(.bold))
                    .foregroundStyle(NousTheme.ok)
                Text("-\(response.totalRemoved)")
                    .font(.caption.monospacedDigit().weight(.bold))
                    .foregroundStyle(NousTheme.danger)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .calmCard(cornerRadius: 12)
        .accessibilityIdentifier("session-diff-summary-header")
    }

    private func diffFileCard(_ file: SessionDiffFile, index: Int) -> some View {
        let isExpanded = expandedFileIds.contains(file.id)

        return VStack(alignment: .leading, spacing: 0) {
            // Summary Row
            Button {
                Haptics.selection()
                toggleFile(file.id)
            } label: {
                HStack(alignment: .center, spacing: 8) {
                    statusBadge(file.status)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(file.path)
                            .font(.caption.monospaced().weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        if let old = file.oldPath, !old.isEmpty, old != file.path {
                            Text("← \(old)")
                                .font(.caption2.monospaced())
                                .foregroundStyle(NousTheme.inkTertiary)
                                .lineLimit(1)
                        }
                    }

                    Spacer(minLength: 4)

                    if file.isBinary {
                        Text(L10n.t("Binary", "二进制"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(NousTheme.surfaceSubtle, in: Capsule())
                    } else {
                        HStack(spacing: 4) {
                            if file.addedLines > 0 {
                                Text("+\(file.addedLines)")
                                    .font(.caption2.monospacedDigit().weight(.bold))
                                    .foregroundStyle(NousTheme.ok)
                            }
                            if file.removedLines > 0 {
                                Text("-\(file.removedLines)")
                                    .font(.caption2.monospacedDigit().weight(.bold))
                                    .foregroundStyle(NousTheme.danger)
                            }
                        }
                    }

                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("session-diff-file-\(index)")

            if isExpanded {
                Divider().overlay(NousTheme.hairline)

                // File Action Bar (Quote to Composer / Copy Patch)
                HStack(spacing: 8) {
                    if let onQuoteToComposer {
                        Button {
                            Haptics.medium()
                            onQuoteToComposer(file.quoteText)
                            dismiss()
                        } label: {
                            Label(L10n.t("Quote to Composer", "引用到输入框"), systemImage: "quote.bubble")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(NousTheme.accentSoft, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("session-diff-quote-file-\(index)")
                    }

                    Button {
                        copyText(file.rawPatch.isEmpty ? file.path : file.rawPatch)
                    } label: {
                        Label(L10n.t("Copy", "复制"), systemImage: "doc.on.doc")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(NousTheme.surfaceElevated, in: Capsule())
                    }
                    .buttonStyle(.plain)

                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(NousTheme.codeHeaderBackground)

                if file.isBinary {
                    Text(L10n.t("Binary file changed — inline diff preview omitted.", "二进制文件已变更，省略文本差异预览。"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(12)
                } else if file.hunks.isEmpty {
                    Text(L10n.t("No textual hunks in this diff.", "该文件暂无文本变更片段。"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(12)
                } else {
                    let language = Self.languageForFilePath(file.path)
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(file.hunks) { hunk in
                            diffHunkView(hunk, filePath: file.path, language: language)
                                .id("diff-hunk-\(hunk.id)")
                        }
                        if file.truncated {
                            truncationNoticeBanner(
                                L10n.t(
                                    "Large file diff truncated at \(UnifiedDiffParser.defaultMaxLinesPerFile) lines to protect memory.",
                                    "超大文件变更已截断至前 \(UnifiedDiffParser.defaultMaxLinesPerFile) 行以保护内存。"
                                )
                            )
                            .padding(8)
                        }
                    }
                }
            }
        }
        .calmCard(cornerRadius: 13)
    }

    private func diffHunkView(_ hunk: SessionDiffHunk, filePath: String, language: String) -> some View {
        let strippedCode = hunk.lines
            .map { CompactDiffGutterFormatter.format(line: $0).displayCodeText }
            .joined(separator: "\n")
        let highlightedLines = CodeHighlightCache.highlightedLines(
            code: strippedCode,
            language: language,
            fontSize: 11.5
        )

        let linesStack = VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(hunk.lines.enumerated()), id: \.element.id) { idx, line in
                diffLineRow(
                    line,
                    highlighted: idx < highlightedLines.count ? highlightedLines[idx] : nil
                )
            }
        }

        return VStack(alignment: .leading, spacing: 0) {
            // Cyan Hunk Header + 1-tap Quote Hunk
            HStack(spacing: 8) {
                Text(hunk.header)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(NousTheme.wakeup)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 4)

                if let onQuoteToComposer {
                    Button {
                        Haptics.light()
                        let formatted = "`\(filePath)`\n```diff\n\(hunk.quoteSnippet)\n```"
                        onQuoteToComposer(formatted)
                        dismiss()
                    } label: {
                        Image(systemName: "text.quote")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.wakeup)
                            .padding(4)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("Quote hunk to composer", "引用此代码片段到输入框"))
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(NousTheme.wakeup.opacity(0.11))

            if wrapDiffLines {
                linesStack
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.codeBackground)
            } else {
                ScrollView(.horizontal, showsIndicators: true) {
                    linesStack
                        .frame(minWidth: 320, alignment: .leading)
                }
                .background(NousTheme.codeBackground)
            }
        }
    }

    private func diffLineRow(_ line: SessionDiffLine, highlighted: AttributedString?) -> some View {
        let entry = CompactDiffGutterFormatter.format(line: line)
        let bgColor: Color
        let railColor: Color
        switch line.kind {
        case .addition:
            bgColor = NousTheme.ok.opacity(0.14)
            railColor = NousTheme.ok
        case .deletion:
            bgColor = NousTheme.danger.opacity(0.14)
            railColor = NousTheme.danger
        case .hunkHeader:
            bgColor = NousTheme.wakeup.opacity(0.12)
            railColor = NousTheme.wakeup
        case .meta:
            bgColor = Color.clear
            railColor = NousTheme.inkTertiary
        case .context:
            bgColor = Color.clear
            railColor = Color.clear
        }

        let codeText: AttributedString = {
            if let highlighted, !entry.displayCodeText.isEmpty, line.kind != .meta, line.kind != .hunkHeader {
                return highlighted
            }
            var plain = AttributedString(entry.displayCodeText.isEmpty ? " " : entry.displayCodeText)
            plain.font = .system(size: 11.5, design: .monospaced)
            switch line.kind {
            case .addition: plain.foregroundColor = NousTheme.ok
            case .deletion: plain.foregroundColor = NousTheme.danger
            case .hunkHeader: plain.foregroundColor = NousTheme.wakeup
            case .meta: plain.foregroundColor = NousTheme.inkTertiary
            case .context: plain.foregroundColor = NousTheme.inkPrimary
            }
            return plain
        }()

        return HStack(alignment: .top, spacing: 0) {
            if useCompactGutter {
                // Single 28pt compact gutter + 2pt semantic rail + 12pt +/- symbol (~44pt width recovered!)
                Rectangle()
                    .fill(railColor)
                    .frame(width: 2)

                Text(entry.lineNumberText)
                    .font(.system(size: 10.5, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(NousTheme.inkTertiary)
                    .frame(width: 28, alignment: .trailing)
                    .padding(.trailing, 4)
                    .padding(.vertical, 1.5)

                Text(entry.railSymbol)
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(line.kind == .context ? NousTheme.inkTertiary : railColor)
                    .frame(width: 12, alignment: .center)
                    .padding(.vertical, 1.5)
            } else {
                // Regular width (iPad): classic dual gutter + +/- rail
                Rectangle()
                    .fill(railColor)
                    .frame(width: 2.5)

                Text(line.oldLineNumber.map(String.init) ?? "")
                    .font(.system(size: 10.5, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(NousTheme.inkTertiary)
                    .frame(width: 30, alignment: .trailing)
                    .padding(.leading, 4)
                    .padding(.vertical, 1.5)

                Text(line.newLineNumber.map(String.init) ?? "")
                    .font(.system(size: 10.5, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(NousTheme.inkTertiary)
                    .frame(width: 30, alignment: .trailing)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1.5)

                Text(entry.railSymbol)
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(line.kind == .context ? NousTheme.inkTertiary : railColor)
                    .frame(width: 12, alignment: .center)
                    .padding(.vertical, 1.5)
            }

            Text(codeText)
                .textSelection(.enabled)
                .fixedSize(horizontal: !wrapDiffLines, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, 4)
                .padding(.trailing, 8)
                .padding(.vertical, 1.5)
        }
        .background(bgColor)
    }

    private func statusBadge(_ status: SessionDiffFileStatus) -> some View {
        let color: Color
        switch status {
        case .added: color = NousTheme.ok
        case .deleted: color = NousTheme.danger
        case .renamed: color = NousTheme.delegation
        case .modified: color = NousTheme.warn
        case .unknown: color = NousTheme.inkSecondary
        }

        return Text(status.rawValue)
            .font(.system(size: 11, weight: .bold, design: .monospaced))
            .foregroundStyle(color)
            .frame(width: 22, height: 22)
            .background(color.opacity(0.15), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
    }

    // MARK: - Checkpoints Timeline

    @ViewBuilder
    private var checkpointsContent: some View {
        if let err = loadError {
            emptyStateCard(
                icon: "exclamationmark.triangle",
                title: L10n.t("Could Not Load Checkpoints", "无法加载检查点"),
                subtitle: err,
                retryAction: {
                    Haptics.light()
                    Task { await loadActiveTab() }
                }
            )
            .accessibilityIdentifier("session-diff-checkpoints-error")
        } else if isLoading && !hasLoadedCheckpoints && checkpoints.isEmpty {
            loadingStateView(message: L10n.t("Loading checkpoints…", "正在加载检查点…"))
                .accessibilityIdentifier("session-diff-checkpoints-loading")
        } else if checkpoints.isEmpty {
            emptyStateCard(
                icon: "clock.arrow.circlepath",
                title: L10n.t("No Checkpoints Yet", "暂无检查点记录"),
                subtitle: L10n.t(
                    "Nous automatically captures hidden Git checkpoints after turns in Git worktrees.",
                    "在 Git 工作树中完成对话轮次后，Nous 会自动生成隐藏检查点快照。"
                )
            )
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if session?.isActiveTurn == true {
                        HStack(spacing: 8) {
                            Image(systemName: "pause.circle.fill")
                                .font(.caption)
                                .foregroundStyle(NousTheme.warn)
                            Text(L10n.t(
                                "Restore is unavailable while a turn is running. Wait for completion or stop the active turn first.",
                                "当前轮次运行中暂不可恢复检查点，请等待完成或先停止当前轮次。"
                            ))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(NousTheme.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                        .accessibilityIdentifier("session-diff-active-turn-restore-notice")
                    }

                    ForEach(checkpoints.sorted(by: { $0.turnIndex > $1.turnIndex })) { cp in
                        checkpointCard(cp)
                    }
                }
                .padding(16)
            }
            .refreshable {
                await loadActiveTab()
            }
            .accessibilityIdentifier("session-diff-checkpoints-list")
        }
    }

    private func checkpointCard(_ cp: SessionCheckpointRecord) -> some View {
        let isRestoringThis = restoringCheckpointId == cp.id
        let isAnyRestoreInProgress = restoringCheckpointId != nil
        let isActiveTurnBlocked = session?.isActiveTurn == true
        let isRestoreDisabled = isAnyRestoreInProgress || isActiveTurnBlocked
        let isRefExpanded = expandedCheckpointRefIds.contains(cp.id)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                Text(L10n.t("Turn \(cp.turnIndex)", "第 \(cp.turnIndex) 轮"))
                    .font(.subheadline.monospacedDigit().weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)

                if let shortOid = cp.shortOid {
                    Text(shortOid)
                        .font(.caption2.monospaced().weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(NousTheme.accentSoft, in: Capsule())
                }

                Spacer(minLength: 4)

                if let createdAt = cp.createdAt, createdAt > 0 {
                    Text(L10n.relativeTime(fromMs: createdAt))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkTertiary)
                }
            }

            if let summary = cp.summary, !summary.isEmpty {
                Text(summary)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 8) {
                Button {
                    Haptics.light()
                    if isRefExpanded {
                        expandedCheckpointRefIds.remove(cp.id)
                    } else {
                        expandedCheckpointRefIds.insert(cp.id)
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isRefExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .bold))
                        Text(L10n.t("Git Ref", "查看 Ref"))
                            .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(NousTheme.inkTertiary)
                }
                .buttonStyle(.plain)

                Spacer(minLength: 6)

                Button {
                    Haptics.warning()
                    pendingRestoreCheckpoint = cp
                } label: {
                    HStack(spacing: 4) {
                        if isRestoringThis {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(NousTheme.danger)
                        } else {
                            Image(systemName: store.requireFaceIdForHardL2 ? "faceid" : "arrow.uturn.backward")
                                .font(.caption2.weight(.semibold))
                        }
                        Text(L10n.t("Restore…", "恢复…"))
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(isRestoreDisabled && !isRestoringThis ? NousTheme.inkTertiary : NousTheme.danger)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(
                        (isRestoreDisabled && !isRestoringThis
                            ? NousTheme.surfaceSubtle
                            : NousTheme.danger.opacity(0.12)),
                        in: Capsule()
                    )
                    .opacity(isRestoreDisabled && !isRestoringThis ? 0.72 : 1.0)
                }
                .buttonStyle(.plain)
                .disabled(isRestoreDisabled)
                .accessibilityHint(
                    isActiveTurnBlocked
                        ? L10n.t("Disabled while the current turn is running", "当前轮次运行中不可恢复")
                        : ""
                )
                .accessibilityIdentifier("checkpoint-restore-\(cp.turnIndex)")
            }

            if isRefExpanded {
                Text(cp.refName)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
                    .textSelection(.enabled)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
        }
        .padding(12)
        .calmCard(cornerRadius: 13)
    }

    // MARK: - Helpers

    private func loadingStateView(message: String) -> some View {
        VStack(spacing: 12) {
            ProgressView()
                .tint(NousTheme.accent)
            Text(message)
                .font(.footnote)
                .foregroundStyle(NousTheme.inkSecondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func truncationNoticeBanner(_ text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "info.circle.fill")
                .font(.caption)
                .foregroundStyle(NousTheme.warn)
            Text(text)
                .font(.caption2)
                .foregroundStyle(NousTheme.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NousTheme.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }

    private func emptyStateCard(
        icon: String,
        title: String,
        subtitle: String,
        retryAction: (() -> Void)? = nil
    ) -> some View {
        VStack(spacing: 10) {
            Image(systemName: icon)
                .font(.title2)
                .foregroundStyle(NousTheme.inkTertiary)
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
            Text(subtitle)
                .font(.caption)
                .foregroundStyle(NousTheme.inkSecondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)

            if let retryAction {
                Button(action: retryAction) {
                    Label(L10n.t("Retry", "重试"), systemImage: "arrow.clockwise")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(NousTheme.accentSoft, in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(.top, 4)
                .accessibilityIdentifier("session-diff-retry-button")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func toggleFile(_ id: String) {
        let update = {
            if expandedFileIds.contains(id) {
                expandedFileIds.remove(id)
            } else {
                expandedFileIds.insert(id)
            }
        }
        if reduceMotion {
            update()
        } else {
            withAnimation(.easeInOut(duration: 0.18), update)
        }
    }

    private func loadActiveTab() async {
        let requestedTab = activeTab
        isLoading = true
        loadError = nil
        unsupportedByHub = false
        if requestedTab != .checkpoints && loadedDiffTab != requestedTab {
            diffResponse = nil
            expandedFileIds = []
            activeHunkNavIndex = 0
        }
        defer {
            if activeTab == requestedTab {
                isLoading = false
            }
        }

        if requestedTab == .checkpoints {
            do {
                let fetched = try await store.fetchSessionCheckpoints(
                    sessionId: sessionId,
                    worktreePath: resolvedWorktreePath
                )
                guard !Task.isCancelled && activeTab == requestedTab else { return }
                checkpoints = fetched
                hasLoadedCheckpoints = true
            } catch {
                guard !Task.isCancelled && activeTab == requestedTab else { return }
                loadError = error.localizedDescription
            }
            return
        }

        let mode: SessionDiffMode = requestedTab == .vsBase ? .vsBase : .workingTree
        do {
            let res = try await store.fetchSessionDiff(
                sessionId: sessionId,
                mode: mode,
                worktreePath: resolvedWorktreePath
            )
            guard !Task.isCancelled && activeTab == requestedTab else { return }
            if let res {
                diffResponse = res
                loadedDiffTab = requestedTab
                if expandedFileIds.isEmpty, let first = res.files.first {
                    expandedFileIds.insert(first.id)
                }
            } else {
                unsupportedByHub = true
            }
        } catch {
            guard !Task.isCancelled && activeTab == requestedTab else { return }
            loadError = error.localizedDescription
        }
    }

    private func performRestore(_ cp: SessionCheckpointRecord) async {
        guard restoringCheckpointId == nil else { return }
        restoringCheckpointId = cp.id
        defer { restoringCheckpointId = nil }
        let ok = await store.restoreSessionCheckpoint(
            sessionId: sessionId,
            checkpoint: cp,
            worktreePath: resolvedWorktreePath
        )
        if ok {
            Haptics.success()
            showToast(L10n.t("Restored to Turn \(cp.turnIndex) checkpoint", "已恢复至第 \(cp.turnIndex) 轮检查点"), isRestore: true)
            await loadActiveTab()
        } else {
            Haptics.error()
        }
    }

    private func performCommitAndPush() async {
        guard !isShippingCommitPush else { return }
        guard let nodeId = resolvedNodeId, let wtPath = resolvedWorktreePath else {
            shipErrorMessage = WorktreeShipError.missingNodeOrWorktree.localizedDescription
            return
        }
        isShippingCommitPush = true
        shipErrorMessage = nil
        defer { isShippingCommitPush = false }

        do {
            let result = try await store.commitAndPushWorktree(
                nodeId: nodeId,
                worktreePath: wtPath,
                message: commitMessageDraft,
                branch: session?.branchName
            )
            Haptics.success()
            showCommitPushSheet = false
            commitMessageDraft = ""
            showToast(
                L10n.t(
                    "Committed \(result.commit.shortSha) & pushed to \(result.push.remote)/\(result.push.branch)",
                    "已提交 \(result.commit.shortSha) 并推送至 \(result.push.remote)/\(result.push.branch)"
                ),
                isRestore: true
            )
            await loadActiveTab()
        } catch {
            Haptics.error()
            shipErrorMessage = error.localizedDescription
        }
    }

    private func copyText(_ text: String) {
        Haptics.light()
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #endif
        showToast(L10n.t("Copied patch to clipboard", "已复制变更内容"), isRestore: false)
    }

    private func showToast(_ text: String, isRestore: Bool) {
        if isRestore {
            restoreFeedback = text
        } else {
            copiedFeedback = text
        }
        Task {
            try? await Task.sleep(nanoseconds: 2_600_000_000)
            if isRestore && restoreFeedback == text {
                restoreFeedback = nil
            } else if !isRestore && copiedFeedback == text {
                copiedFeedback = nil
            }
        }
    }

    private static func languageForFilePath(_ path: String) -> String {
        let ext = (path as NSString).pathExtension.lowercased()
        return ext.isEmpty ? "text" : ext
    }
}

// MARK: - Pre-Restore Change Summary Preview Sheet

private struct CheckpointPreRestorePreviewSheet: View {
    let checkpoint: SessionCheckpointRecord
    let requireFaceId: Bool
    let dirtyFilesCount: Int
    let onConfirm: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section(L10n.t("Target Checkpoint", "目标检查点")) {
                    LabeledContent(L10n.t("Turn", "轮次"), value: L10n.t("Turn \(checkpoint.turnIndex)", "第 \(checkpoint.turnIndex) 轮"))
                    if let shortOid = checkpoint.shortOid {
                        LabeledContent(L10n.t("Snapshot", "快照 OID")) {
                            Text(shortOid)
                                .font(.caption.monospaced().weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                        }
                    }
                    if let createdAt = checkpoint.createdAt, createdAt > 0 {
                        LabeledContent(L10n.t("Captured", "创建时间"), value: L10n.relativeTime(fromMs: createdAt))
                    }
                    if let summary = checkpoint.summary, !summary.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(L10n.t("Change Summary", "变更摘要"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                            Text(summary)
                                .font(.subheadline)
                                .foregroundStyle(NousTheme.inkPrimary)
                        }
                        .padding(.vertical, 2)
                    }
                }
                .listRowBackground(NousTheme.cardBackground)

                Section {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(NousTheme.warn)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(L10n.t("Destructive Rollback Preview", "回滚影响预览"))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                            Text(
                                dirtyFilesCount > 0
                                    ? L10n.t(
                                        "\(dirtyFilesCount) modified file(s) in the current working tree and chat turns after Turn \(checkpoint.turnIndex) will be rolled back.",
                                        "当前工作区 \(dirtyFilesCount) 个未提交修改文件及第 \(checkpoint.turnIndex) 轮之后的对话记录将被回滚。"
                                    )
                                    : L10n.t(
                                        "Workspace files and chat history after Turn \(checkpoint.turnIndex) will be rolled back to this checkpoint.",
                                        "第 \(checkpoint.turnIndex) 轮之后的工作区文件与对话历史将回滚至此检查点。"
                                    )
                            )
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                        }
                    }
                    .padding(.vertical, 2)
                }
                .listRowBackground(NousTheme.cardBackground)

                Section {
                    Button(role: .destructive) {
                        onConfirm()
                    } label: {
                        HStack {
                            Spacer()
                            Label(
                                requireFaceId
                                    ? L10n.t("Face ID · Restore Checkpoint", "面容 ID · 确认恢复检查点")
                                    : L10n.t("Restore Checkpoint", "确认恢复检查点"),
                                systemImage: requireFaceId ? "faceid" : "arrow.uturn.backward"
                            )
                            .font(.subheadline.weight(.semibold))
                            Spacer()
                        }
                    }
                    .accessibilityIdentifier("checkpoint-confirm-restore-button")
                }
                .listRowBackground(NousTheme.cardBackground)
            }
            .listStyle(.insetGrouped)
            .nousGroupedFormStyle()
            .navigationTitle(L10n.t("Confirm Rollback", "确认回滚检查点"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium])
    }
}

// MARK: - 1-Tap Face-ID-Gated Commit & Non-Force Push Sheet

private struct CommitAndPushSheet: View {
    let branchName: String
    let filesCount: Int
    let totalAdded: Int
    let totalRemoved: Int
    let requireFaceId: Bool
    @Binding var commitMessage: String
    let isSubmitting: Bool
    let errorMessage: String?
    let onSubmit: () -> Void

    @Environment(\.dismiss) private var dismiss

    private var canCommit: Bool {
        !isSubmitting && !commitMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(L10n.t("Ship Summary", "提交概览")) {
                    LabeledContent(L10n.t("Branch", "目标分支")) {
                        Text(branchName)
                            .font(.caption.monospaced().weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .lineLimit(1)
                    }
                    LabeledContent(L10n.t("Changes", "变更范围")) {
                        HStack(spacing: 6) {
                            Text(L10n.t("\(filesCount) files", "\(filesCount) 文件"))
                                .font(.caption.weight(.medium))
                            Text("+\(totalAdded)")
                                .font(.caption.monospacedDigit().weight(.bold))
                                .foregroundStyle(NousTheme.ok)
                            Text("-\(totalRemoved)")
                                .font(.caption.monospacedDigit().weight(.bold))
                                .foregroundStyle(NousTheme.danger)
                        }
                    }
                }
                .listRowBackground(NousTheme.cardBackground)

                Section {
                    TextField(
                        L10n.t("feat(scope): concise commit message", "输入提交信息（例如 feat: ...）"),
                        text: $commitMessage,
                        axis: .vertical
                    )
                    .lineLimit(2...4)
                    .accessibilityIdentifier("session-diff-commit-message-field")
                } header: {
                    Text(L10n.t("Commit Message", "提交信息"))
                } footer: {
                    Text(L10n.t(
                        "Stages all workspace changes, runs Git hooks, and performs a safe non-force push.",
                        "将暂存全部变更、执行 Git 钩子，并安全执行非强制推送（严禁 force push）。"
                    ))
                }
                .listRowBackground(NousTheme.cardBackground)

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(NousTheme.danger)
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }

                Section {
                    Button {
                        onSubmit()
                    } label: {
                        HStack {
                            Spacer()
                            if isSubmitting {
                                ProgressView()
                                    .controlSize(.small)
                            } else {
                                Label(
                                    requireFaceId
                                        ? L10n.t("Face ID · Commit & Push", "面容 ID · 提交并推送")
                                        : L10n.t("Commit & Push", "提交并推送"),
                                    systemImage: requireFaceId ? "faceid" : "arrow.up.circle.fill"
                                )
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.white)
                            }
                            Spacer()
                        }
                        .padding(.vertical, 4)
                    }
                    .listRowBackground(canCommit ? NousTheme.okButtonBg : NousTheme.surfaceSubtle)
                    .disabled(!canCommit)
                    .accessibilityIdentifier("session-diff-confirm-commit-push-button")
                }
            }
            .nousGroupedFormStyle()
            .navigationTitle(L10n.t("Commit & Push", "提交并推送"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                        .disabled(isSubmitting)
                }
            }
        }
        .presentationDetents([.medium])
    }
}
