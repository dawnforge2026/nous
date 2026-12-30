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

/// Mobile Git Worktree Diff & Checkpoints Viewer.
/// Supports Working Tree vs Base branch diffs with collapsible syntax-tinted unified hunks,
/// 1-tap Quote to Composer, and Hidden Git Ref Checkpoints timeline with Face ID-gated Restore.
struct SessionDiffSheetView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String
    var worktreePath: String? = nil
    var onQuoteToComposer: ((String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var activeTab: SessionDiffTab = .workingTree
    @State private var diffResponse: SessionDiffResponse? = nil
    @State private var loadedDiffTab: SessionDiffTab? = nil
    @State private var checkpoints: [SessionCheckpointRecord] = []
    @State private var hasLoadedCheckpoints = false
    @State private var expandedFileIds: Set<String> = []
    @State private var isLoading = false
    @State private var unsupportedByHub = false
    @State private var loadError: String? = nil
    @State private var copiedFeedback: String? = nil

    @State private var pendingRestoreCheckpoint: SessionCheckpointRecord? = nil
    @State private var restoringCheckpointId: String? = nil
    @State private var restoreFeedback: String? = nil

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

    var body: some View {
        NavigationStack {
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
                ToolbarItem(placement: .topBarLeading) {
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
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) {
                        dismiss()
                    }
                    .accessibilityIdentifier("session-diff-done-button")
                }
            }
            .safeAreaInset(edge: .bottom) {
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
                    .padding(.bottom, 10)
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                }
            }
            .alert(
                L10n.t("Restore Checkpoint?", "恢复到此检查点？"),
                isPresented: Binding(
                    get: { pendingRestoreCheckpoint != nil },
                    set: { if !$0 { pendingRestoreCheckpoint = nil } }
                )
            ) {
                Button(L10n.t("Cancel", "取消"), role: .cancel) {
                    pendingRestoreCheckpoint = nil
                }
                Button(
                    store.requireFaceIdForHardL2
                        ? L10n.t("Face ID · Restore", "面容 ID · 确认恢复")
                        : L10n.t("Restore", "确认恢复"),
                    role: .destructive
                ) {
                    if let cp = pendingRestoreCheckpoint {
                        pendingRestoreCheckpoint = nil
                        Task { await performRestore(cp) }
                    }
                }
            } message: {
                if let cp = pendingRestoreCheckpoint {
                    Text(L10n.t(
                        "Workspace files and chat history after Turn \(cp.turnIndex) will be rolled back to checkpoint \(cp.shortOid ?? cp.refName).",
                        "第 \(cp.turnIndex) 轮之后的工作区文件与对话历史将回滚至检查点 \(cp.shortOid ?? cp.refName)。"
                    ))
                }
            }
        }
        .presentationDetents([.medium, .large])
        .task(id: activeTab) {
            await loadActiveTab()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("session-diff-sheet")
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
                        }
                    }
                    .padding(16)
                }
                .refreshable {
                    await loadActiveTab()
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
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(file.hunks) { hunk in
                            diffHunkView(hunk, filePath: file.path)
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

    private func diffHunkView(_ hunk: SessionDiffHunk, filePath: String) -> some View {
        VStack(alignment: .leading, spacing: 0) {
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

            ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(hunk.lines) { line in
                        diffLineRow(line)
                    }
                }
                .frame(minWidth: 320, alignment: .leading)
            }
            .background(NousTheme.codeBackground)
        }
    }

    private func diffLineRow(_ line: SessionDiffLine) -> some View {
        let bgColor: Color
        let fgColor: Color
        switch line.kind {
        case .addition:
            bgColor = NousTheme.ok.opacity(0.14)
            fgColor = NousTheme.ok
        case .deletion:
            bgColor = NousTheme.danger.opacity(0.14)
            fgColor = NousTheme.danger
        case .hunkHeader:
            bgColor = NousTheme.wakeup.opacity(0.12)
            fgColor = NousTheme.wakeup
        case .meta:
            bgColor = Color.clear
            fgColor = NousTheme.inkTertiary
        case .context:
            bgColor = Color.clear
            fgColor = NousTheme.inkPrimary
        }

        return HStack(spacing: 6) {
            Text(line.oldLineNumber.map(String.init) ?? "")
                .frame(width: 30, alignment: .trailing)
                .foregroundStyle(NousTheme.inkTertiary)
            Text(line.newLineNumber.map(String.init) ?? "")
                .frame(width: 30, alignment: .trailing)
                .foregroundStyle(NousTheme.inkTertiary)
            Text(line.text.isEmpty ? " " : line.text)
                .foregroundStyle(fgColor)
                .fixedSize(horizontal: true, vertical: false)
            Spacer(minLength: 8)
        }
        .font(.system(size: 11.5, design: .monospaced))
        .padding(.horizontal, 8)
        .padding(.vertical, 1.5)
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
                Text(cp.refName)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
                    .lineLimit(1)
                    .truncationMode(.middle)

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
                        Text(L10n.t("Restore", "恢复"))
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
                diffResponse = nil
                loadedDiffTab = nil
                unsupportedByHub = true
            }
        } catch let err as HubTransportError {
            guard !Task.isCancelled && activeTab == requestedTab else { return }
            if case .httpError(let status, _) = err, status == 400 || status == 404 {
                diffResponse = nil
                loadedDiffTab = nil
                unsupportedByHub = true
            } else {
                loadError = err.localizedDescription
            }
        } catch {
            guard !Task.isCancelled && activeTab == requestedTab else { return }
            loadError = error.localizedDescription
        }
    }

    private func performRestore(_ cp: SessionCheckpointRecord) async {
        guard restoringCheckpointId == nil, session?.isActiveTurn != true else { return }
        restoringCheckpointId = cp.id
        defer { restoringCheckpointId = nil }
        let ok = await store.restoreSessionCheckpoint(
            sessionId: sessionId,
            checkpoint: cp,
            worktreePath: resolvedWorktreePath
        )
        if ok {
            Haptics.success()
            showToast(L10n.t("Restored to Turn \(cp.turnIndex)", "已恢复至第 \(cp.turnIndex) 轮"))
            await loadActiveTab()
        }
    }

    private func copyText(_ text: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #endif
        Haptics.success()
        showToast(L10n.t("Copied diff patch", "已复制代码差异"))
    }

    private func showToast(_ text: String) {
        copiedFeedback = text
        Task {
            try? await Task.sleep(nanoseconds: 2_200_000_000)
            if copiedFeedback == text {
                copiedFeedback = nil
            }
        }
    }
}
