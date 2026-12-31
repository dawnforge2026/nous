import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct NeedsYouView: View {
    @Bindable var store: MultiHubStore
    var onSelectSession: ((String) -> Void)? = nil

    @State private var isDismissingAllFailedJobs = false
    @State private var isBatchApprovingRoutine = false

    private var hardApprovals: [ApprovalRequest] {
        store.snapshot.inbox.pendingApprovals.filter { $0.isHardL2 }
    }

    private var softApprovals: [ApprovalRequest] {
        store.snapshot.inbox.pendingApprovals.filter { !$0.isHardL2 }
    }

    private var eligibleBatchRoutineApprovals: [ApprovalRequest] {
        ApprovalBatchTriageHelper.eligibleRoutineApprovals(from: store.snapshot.inbox.pendingApprovals)
    }

    private var inbox: InboxPayload {
        store.snapshot.inbox
    }

    var body: some View {
        List {
            if inbox.visibleItemCount == 0 {
                Section {
                    VStack(spacing: 12) {
                        ZStack {
                            Circle()
                                .fill(NousTheme.ok.opacity(0.12))
                                .frame(width: 56, height: 56)
                            Image(systemName: "checkmark.seal.fill")
                                .font(.title)
                                .foregroundStyle(NousTheme.ok)
                        }
                        Text(L10n.t("All Clear", "暂无待处理事项"))
                            .font(.headline)
                            .foregroundStyle(NousTheme.inkPrimary)
                        Text(L10n.t(
                            "No pending approvals, decisions, failed jobs, drafts, or offline nodes.",
                            "当前没有待审批操作、决策卡片、失败任务、知识草稿或离线节点。"
                        ))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 36)
                    .listRowBackground(Color.clear)
                }
                .accessibilityIdentifier("needs-you-empty-state")
            } else {
                // 1. Hard L2 Approvals (Urgent First, Face ID Required, allow_session strictly hidden)
                if !hardApprovals.isEmpty {
                    Section {
                        ForEach(hardApprovals) { approval in
                            ApprovalCardView(
                                approval: approval,
                                bot: botFor(approval.botId),
                                requireFaceId: store.requireFaceIdForHardL2,
                                store: store,
                                onOpenSession: { jumpToApprovalSession(approval) },
                                onResolve: { decision in
                                    await store.resolveApproval(approval, decision: decision)
                                }
                            )
                            .listRowBackground(NousTheme.cardBackground)
                        }
                    } header: {
                        Label(
                            L10n.t("Hard L2 · Face ID Required (\(hardApprovals.count))", "高危 L2 · 需面容 ID 授权 (\(hardApprovals.count))"),
                            systemImage: "exclamationmark.shield.fill"
                        )
                        .font(.caption.weight(.bold))
                        .foregroundStyle(NousTheme.danger)
                    }
                }

                // 2. Soft L2 Approvals (with >=2 Batch Allow All Routine + Native Swipe Actions)
                if !softApprovals.isEmpty {
                    Section {
                        if eligibleBatchRoutineApprovals.count >= 2 {
                            Button {
                                guard !isBatchApprovingRoutine else { return }
                                Haptics.medium()
                                isBatchApprovingRoutine = true
                                let batchTargets = eligibleBatchRoutineApprovals
                                Task {
                                    _ = await store.batchApproveRoutineApprovals(batchTargets)
                                    isBatchApprovingRoutine = false
                                }
                            } label: {
                                HStack(spacing: 10) {
                                    if isBatchApprovingRoutine {
                                        ProgressView()
                                            .controlSize(.small)
                                            .tint(.white)
                                    } else {
                                        Image(systemName: "checkmark.circle.badge.questionmark.fill")
                                            .font(.subheadline.weight(.semibold))
                                    }
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(L10n.t(
                                            "Allow All Routine (\(eligibleBatchRoutineApprovals.count))",
                                            "批量放行常规项 (\(eligibleBatchRoutineApprovals.count))"
                                        ))
                                        .font(.subheadline.weight(.semibold))
                                        if !hardApprovals.isEmpty {
                                            Text(L10n.t(
                                                "Soft L2 only · Hard L2 remains Face ID gated",
                                                "仅常规 Soft L2 · 高危 Hard L2 仍需逐项面容 ID 确认"
                                            ))
                                            .font(.caption2)
                                            .opacity(0.88)
                                        }
                                    }
                                    Spacer(minLength: 4)
                                    Image(systemName: "chevron.right")
                                        .font(.caption.weight(.semibold))
                                        .opacity(0.85)
                                }
                                .foregroundStyle(.white)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 11)
                                .frame(minHeight: 44)
                                .background(NousTheme.okButtonBg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(CalmPressButtonStyle())
                            .disabled(isBatchApprovingRoutine)
                            .opacity(isBatchApprovingRoutine ? 0.6 : 1.0)
                            .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                            .listRowBackground(Color.clear)
                            .accessibilityIdentifier("needs-you-batch-approve-routine-button")
                        }

                        ForEach(softApprovals) { approval in
                            ApprovalCardView(
                                approval: approval,
                                bot: botFor(approval.botId),
                                requireFaceId: false,
                                store: store,
                                onOpenSession: { jumpToApprovalSession(approval) },
                                onResolve: { decision in
                                    await store.resolveApproval(approval, decision: decision)
                                }
                            )
                            .listRowBackground(NousTheme.cardBackground)
                            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                Button {
                                    Haptics.medium()
                                    Task { await store.resolveApproval(approval, decision: .allowOnce) }
                                } label: {
                                    Label(L10n.t("Allow Once", "仅此一次"), systemImage: "checkmark.circle.fill")
                                }
                                .tint(NousTheme.okButtonBg)
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                Button(role: .destructive) {
                                    Haptics.warning()
                                    Task { await store.resolveApproval(approval, decision: .reject) }
                                } label: {
                                    Label(L10n.t("Deny", "拒绝"), systemImage: "xmark.circle.fill")
                                }
                            }
                        }
                    } header: {
                        Label(
                            L10n.t("Soft L2 Approvals (\(softApprovals.count))", "常规 L2 审批 (\(softApprovals.count))"),
                            systemImage: "checkmark.shield"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.warn)
                    }
                }

                // 3. Decision Cards
                if !inbox.pendingDecisions.isEmpty {
                    Section {
                        ForEach(inbox.pendingDecisions) { decision in
                            DecisionCardView(
                                decision: decision,
                                bot: botFor(decision.botId),
                                store: store,
                                onOpenSession: { jumpToDecisionSession(decision) },
                                onSubmit: { optionIds, customText in
                                    await store.answerDecision(decision, optionIds: optionIds, customText: customText)
                                },
                                onDismiss: {
                                    await store.dismissDecision(decision)
                                }
                            )
                            .listRowBackground(NousTheme.cardBackground)
                        }
                    } header: {
                        Label(
                            L10n.t("Decision Cards (\(inbox.pendingDecisions.count))", "待决策卡片 (\(inbox.pendingDecisions.count))"),
                            systemImage: "list.bullet.rectangle.portrait"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                    }
                }

                // 4. Failed Jobs (One-Tap Retry + Explicit Dismiss + Swipe-to-Dismiss + Dismiss All)
                if !inbox.failedJobs.isEmpty {
                    Section {
                        ForEach(inbox.failedJobs) { job in
                            FailedJobRowView(
                                job: job,
                                bot: botFor(job.botId),
                                onOpenSession: { jumpToSession(job.sessionId) },
                                onRetry: {
                                    await store.retryFailedJob(job)
                                },
                                onDismiss: {
                                    await store.dismissFailedJob(job)
                                }
                            )
                            .listRowBackground(NousTheme.cardBackground)
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                Button(role: .destructive) {
                                    Haptics.light()
                                    Task { await store.dismissFailedJob(job) }
                                } label: {
                                    Label(L10n.t("Dismiss", "忽略"), systemImage: "xmark.circle")
                                }
                            }
                        }
                    } header: {
                        HStack {
                            Label(
                                L10n.t("Failed Jobs (\(inbox.failedJobs.count))", "失败任务 (\(inbox.failedJobs.count))"),
                                systemImage: "xmark.octagon.fill"
                            )
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.danger)

                            Spacer()

                            Button {
                                guard !isDismissingAllFailedJobs else { return }
                                Haptics.light()
                                isDismissingAllFailedJobs = true
                                Task {
                                    await store.dismissAllFailedJobs()
                                    isDismissingAllFailedJobs = false
                                }
                            } label: {
                                HStack(spacing: 4) {
                                    if isDismissingAllFailedJobs {
                                        ProgressView()
                                            .controlSize(.mini)
                                    }
                                    Text(L10n.t("Dismiss All", "全部忽略"))
                                        .font(.caption2.weight(.semibold))
                                        .textCase(nil)
                                }
                                .foregroundStyle(NousTheme.danger)
                            }
                            .buttonStyle(CalmPressButtonStyle())
                            .disabled(isDismissingAllFailedJobs)
                            .opacity(isDismissingAllFailedJobs ? 0.45 : 1.0)
                            .accessibilityIdentifier("failed-jobs-dismiss-all")
                        }
                    }
                }

                // 5. Knowledge Drafts (Expandable Markdown + Approve Bot / Global / Reject)
                if !inbox.pendingDrafts.isEmpty {
                    Section {
                        ForEach(inbox.pendingDrafts) { draft in
                            KnowledgeDraftRowView(
                                draft: draft,
                                store: store,
                                onOpenSession: draft.sourceSession.isEmpty ? nil : { jumpToSession(draft.sourceSession) },
                                onReview: { approve, scope in
                                    await store.reviewDraft(draft, approve: approve, scope: scope)
                                }
                            )
                            .listRowBackground(NousTheme.cardBackground)
                        }
                    } header: {
                        Label(
                            L10n.t("Knowledge Drafts (\(inbox.pendingDrafts.count))", "知识草稿 (\(inbox.pendingDrafts.count))"),
                            systemImage: "book.closed"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.delegation)
                    }
                }

                // 6. Browser Takeovers (Screenshot Preview, Open in Safari, Jump to Session, Complete / Cancel)
                if !inbox.pendingTakeovers.isEmpty {
                    Section {
                        ForEach(inbox.pendingTakeovers) { takeover in
                            BrowserTakeoverRowView(
                                takeover: takeover,
                                bot: botFor(takeover.botId),
                                store: store,
                                onOpenSession: { jumpToSession(takeover.sessionId) },
                                onComplete: {
                                    await store.completeBrowserTakeover(takeover)
                                },
                                onCancel: {
                                    await store.cancelBrowserTakeover(takeover)
                                }
                            )
                            .listRowBackground(NousTheme.cardBackground)
                        }
                    } header: {
                        Label(
                            L10n.t("Browser Takeovers (\(inbox.pendingTakeovers.count))", "浏览器接管 (\(inbox.pendingTakeovers.count))"),
                            systemImage: "safari"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.warn)
                    }
                }

                // 7. Terminal Attention (Inline Quick Reply + Send & Dismiss)
                if !inbox.pendingTerminalAttention.isEmpty {
                    Section {
                        ForEach(inbox.pendingTerminalAttention) { term in
                            TerminalAttentionRowView(
                                item: term,
                                onReply: { text in
                                    await store.replyTerminalAttention(term, text: text)
                                },
                                onDismiss: {
                                    await store.dismissTerminalAttention(term)
                                }
                            )
                            .listRowBackground(NousTheme.cardBackground)
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                Button(role: .destructive) {
                                    Haptics.light()
                                    Task { await store.dismissTerminalAttention(term) }
                                } label: {
                                    Label(L10n.t("Dismiss", "忽略"), systemImage: "xmark.circle")
                                }
                            }
                        }
                    } header: {
                        Label(
                            L10n.t("Terminal Attention (\(inbox.pendingTerminalAttention.count))", "终端待关注 (\(inbox.pendingTerminalAttention.count))"),
                            systemImage: "terminal"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.warn)
                    }
                }

                // 8. Offline Nodes (Swipe-to-Dismiss + Tap to Jump to Fleet)
                if !inbox.offlineNodes.isEmpty {
                    Section {
                        ForEach(inbox.offlineNodes) { node in
                            Button {
                                Haptics.light()
                                store.selectedTab = .fleet
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: "wifi.slash")
                                        .font(.subheadline)
                                        .foregroundStyle(NousTheme.danger)
                                        .frame(width: 28, height: 28)
                                        .background(NousTheme.danger.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(node.name)
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(NousTheme.inkPrimary)
                                        Text("\(node.platform)/\(node.arch) · \(L10n.t("Last seen", "上次在线")) \(L10n.relativeTime(fromMs: node.lastHeartbeat))")
                                            .font(.caption2)
                                            .foregroundStyle(NousTheme.inkSecondary)
                                    }
                                    Spacer()
                                    Text(L10n.t("Offline", "离线"))
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(NousTheme.danger)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(NousTheme.danger.opacity(0.12), in: Capsule())
                                    Image(systemName: "chevron.right")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(NousTheme.inkTertiary)
                                }
                                .padding(.vertical, 2)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .listRowBackground(NousTheme.cardBackground)
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                Button(role: .destructive) {
                                    Haptics.light()
                                    Task { await store.dismissOfflineNode(node) }
                                } label: {
                                    Label(L10n.t("Dismiss", "忽略"), systemImage: "xmark.circle")
                                }
                            }
                        }
                    } header: {
                        Label(
                            L10n.t("Offline Nodes (\(inbox.offlineNodes.count))", "离线节点 (\(inbox.offlineNodes.count))"),
                            systemImage: "server.rack"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.danger)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .contentMargins(.top, 4, for: .scrollContent)
        .contentMargins(.bottom, 24, for: .scrollContent)
        .modifier(NeedsYouBottomScrollEdgeEffect())
        .nousGroupedFormStyle()
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(L10n.tabNeedsYou())
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("needs-you-list")
        .refreshable {
            await store.refreshActiveHub()
        }
    }

    private func botFor(_ botId: String?) -> BotSummary? {
        guard let botId else { return nil }
        return store.snapshot.bots.first(where: { $0.id == botId })
    }

    private func jumpToApprovalSession(_ approval: ApprovalRequest) {
        if approval.isSidechat, let parentId = approval.parentSessionId {
            jumpToSidechat(parentSessionId: parentId, sidechatId: approval.sessionId)
            return
        }
        jumpToSession(approval.sessionId)
    }

    private func jumpToDecisionSession(_ decision: DecisionRequest) {
        if decision.isSidechat, let parentId = decision.parentSessionId {
            jumpToSidechat(parentSessionId: parentId, sidechatId: decision.sessionId)
            return
        }
        jumpToSession(decision.sessionId)
    }

    private func jumpToSidechat(parentSessionId: String, sidechatId: String) {
        store.pendingSidechatRoute = PendingSidechatRoute(
            parentSessionId: parentSessionId,
            sidechatId: sidechatId
        )
        jumpToSession(parentSessionId)
    }

    private func jumpToSession(_ sessionId: String) {
        Haptics.light()
        if let onSelectSession {
            onSelectSession(sessionId)
        } else {
            store.selectedTab = .sessions
            store.selectedSessionId = sessionId
        }
    }
}

private struct NeedsYouBottomScrollEdgeEffect: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.scrollEdgeEffectStyle(.soft, for: .bottom)
        } else {
            content
        }
    }
}

// MARK: - Scoped Countdown Label (1Hz TimelineView Isolated Strictly to Timer Badge)

private struct ApprovalCountdownLabel: View {
    let expiresAtMs: Int64

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
            let remainingSec = max(0, Int((expiresAtMs - nowMs) / 1000))
            let isExpired = remainingSec == 0

            if isExpired {
                Text(L10n.t("Expired", "已超时"))
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NousTheme.danger)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(NousTheme.danger.opacity(0.12), in: Capsule())
            } else {
                HStack(spacing: 3) {
                    Image(systemName: "timer")
                        .font(.caption2)
                    Text("\(remainingSec)s")
                        .font(.caption.monospacedDigit().weight(.semibold))
                }
                .foregroundStyle(remainingSec < 45 ? NousTheme.danger : NousTheme.inkSecondary)
            }
        }
    }
}

// MARK: - Approval Card (Hard L2 + Soft L2 Overhaul)

struct ApprovalCardView: View {
    let approval: ApprovalRequest
    var bot: BotSummary? = nil
    let requireFaceId: Bool
    var store: MultiHubStore? = nil
    var onOpenSession: (() -> Void)? = nil
    var onInspectDiff: (() -> Void)? = nil
    let onResolve: (ApprovalDecision) async -> Void

    @State private var isSubmitting = false
    @State private var isCommandExpanded = false
    @State private var copiedCommand = false
    @State private var isExpired = false
    @State private var didAutoRefreshOnExpiry = false
    @State private var biometricCancelledHint = false
    @State private var showInlineDiffSheet = false

    private var commandText: String? {
        let preview = approval.commandPreview?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let preview, !preview.isEmpty { return preview }
        let snippet = approval.matchedSnippet?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let snippet, !snippet.isEmpty { return snippet }
        return nil
    }

    private var shouldShowSummary: Bool {
        let summary = approval.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !summary.isEmpty else { return false }
        if let cmd = commandText, cmd == summary {
            return false
        }
        return true
    }

    private var actionDisabled: Bool {
        isSubmitting || isExpired
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Header: Risk Tier Pill + Scoped Countdown
            HStack(spacing: 8) {
                if approval.isHardL2 {
                    HStack(spacing: 5) {
                        Image(systemName: "exclamationmark.shield.fill")
                            .font(.caption2.weight(.bold))
                        Text(approval.matchedRule ?? "Hard L2")
                            .font(.caption2.weight(.bold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(NousTheme.dangerButtonFill, in: Capsule())
                } else {
                    HStack(spacing: 5) {
                        Image(systemName: "checkmark.shield")
                            .font(.caption2.weight(.semibold))
                        Text(approval.matchedRule ?? approval.toolName)
                            .font(.caption2.weight(.semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(NousTheme.warn)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(NousTheme.warn.opacity(0.14), in: Capsule())
                }

                Spacer()

                ApprovalCountdownLabel(expiresAtMs: approval.expiresAtMs)
            }

            // Bot & Session Context Row + View Session Jump
            if bot != nil || approval.sessionTitle != nil || onOpenSession != nil {
                HStack(spacing: 8) {
                    if let bot {
                        BotMonogramAvatar(name: bot.name, seed: bot.slug, size: 24)
                    }
                    VStack(alignment: .leading, spacing: 1) {
                        if let bot {
                            Text(bot.name)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                        }
                        if let title = approval.sessionTitle, !title.isEmpty {
                            Text(title)
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 6)
                    if let onOpenSession {
                        Button {
                            onOpenSession()
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.up.right.square")
                                    .font(.caption2.weight(.semibold))
                                Text(L10n.t("View Session", "查看会话"))
                                    .font(.caption2.weight(.semibold))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(NousTheme.accent)
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .accessibilityIdentifier("approval-view-session-\(approval.approvalId)")
                    }
                }
            }

            if shouldShowSummary {
                Text(approval.summary)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            // Command Preview Box with Crimson Danger Rail, `▶` Matched Line Highlight, Collapsible >8 Lines & Copy
            if let cmd = commandText {
                commandPreviewBox(cmd)
            }

            // Compact Inspect Diff button for git/file-mutating L2 approvals
            if approval.isLikelyGitOrFileMutating && (onInspectDiff != nil || store != nil) {
                HStack {
                    Button {
                        Haptics.light()
                        if let onInspectDiff {
                            onInspectDiff()
                        } else {
                            showInlineDiffSheet = true
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "plus.forwardslash.minus")
                                .font(.caption2.weight(.semibold))
                            Text(L10n.t("Inspect Diff", "查看变更 Diff"))
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(NousTheme.accentSoft, in: Capsule())
                        .overlay(Capsule().strokeBorder(NousTheme.accent.opacity(0.26), lineWidth: 0.75))
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityIdentifier("approval-inspect-diff-\(approval.approvalId)")
                    Spacer()
                }
            }

            if biometricCancelledHint {
                HStack(spacing: 6) {
                    Image(systemName: "faceid")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)
                    Text(L10n.t("Biometric check cancelled — tap again to authorize.", "已取消生物识别验证，可再次点击授权。"))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                .transition(.opacity)
            }

            // Action Buttons
            if approval.isHardL2 {
                // Hard L2: STRICTLY Allow Once + Reject (allow_session / allow_tree NEVER shown)
                HStack(spacing: 10) {
                    Button(role: .destructive) {
                        submit(.reject)
                    } label: {
                        Text(L10n.t("Reject", "拒绝"))
                            .font(.footnote.weight(.semibold))
                            .lineLimit(1)
                            .padding(.horizontal, 18)
                            .padding(.vertical, 10)
                            .foregroundStyle(NousTheme.danger)
                            .background(NousTheme.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .disabled(actionDisabled)
                    .opacity(actionDisabled ? 0.45 : 1.0)
                    .accessibilityIdentifier("approval-reject-\(approval.approvalId)")

                    Button {
                        submit(.allowOnce)
                    } label: {
                        HStack(spacing: 6) {
                            if isSubmitting {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(.white)
                            } else {
                                Image(systemName: requireFaceId ? "faceid" : "checkmark")
                                    .font(.footnote.weight(.semibold))
                                Text(requireFaceId
                                    ? L10n.t("Face ID · Allow Once", "面容 ID · 仅此一次")
                                    : L10n.t("Allow Once", "仅此一次"))
                                    .font(.footnote.weight(.semibold))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.85)
                            }
                        }
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                        .background(NousTheme.dangerButtonFill, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .disabled(actionDisabled)
                    .opacity(actionDisabled ? 0.45 : 1.0)
                    .accessibilityIdentifier("approval-allow-once-\(approval.approvalId)")
                }
            } else {
                // Soft L2: Clean 2-row non-overflow layout with matched heights
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 10) {
                        Button(role: .destructive) {
                            submit(.reject)
                        } label: {
                            Text(L10n.t("Reject", "拒绝"))
                                .font(.footnote.weight(.semibold))
                                .lineLimit(1)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 9)
                                .foregroundStyle(NousTheme.danger)
                                .background(NousTheme.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(actionDisabled)
                        .opacity(actionDisabled ? 0.45 : 1.0)

                        Button {
                            submit(.allowOnce)
                        } label: {
                            HStack(spacing: 5) {
                                if isSubmitting {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .tint(.white)
                                }
                                Text(L10n.t("Allow Once", "仅此一次"))
                                    .lineLimit(1)
                            }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(NousTheme.primaryButtonFg)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                            .background(NousTheme.primaryButtonBg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(actionDisabled)
                        .opacity(actionDisabled ? 0.45 : 1.0)
                    }

                    HStack(spacing: 8) {
                        Button {
                            submit(.allowSession)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "checkmark.circle")
                                    .font(.caption2)
                                Text(L10n.t("Allow Session", "本会话放行"))
                                    .font(.caption.weight(.medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(NousTheme.inkPrimary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 7)
                            .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(actionDisabled)
                        .opacity(actionDisabled ? 0.45 : 1.0)
                        .accessibilityIdentifier("approval-allow-session-\(approval.approvalId)")

                        Button {
                            submit(.allowTree)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "point.3.connected.trianglepath.dotted")
                                    .font(.caption2)
                                Text(L10n.t("Task Tree", "整条任务树"))
                                    .font(.caption.weight(.medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(NousTheme.inkPrimary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 7)
                            .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(actionDisabled)
                        .opacity(actionDisabled ? 0.45 : 1.0)
                        .accessibilityIdentifier("approval-allow-tree-\(approval.approvalId)")
                    }

                    if let scopeHint = approval.grantScopeHint, !scopeHint.isEmpty {
                        Text(scopeHint)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(2)
                    }
                }
            }
        }
        .padding(.vertical, 6)
        .task(id: "\(approval.approvalId)-\(approval.expiresAtMs)") {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let remainingMs = approval.expiresAtMs - nowMs
            if remainingMs <= 0 {
                isExpired = true
                await triggerOneTimeExpiryRefresh()
                return
            }
            isExpired = false
            do {
                try await Task.sleep(for: .milliseconds(remainingMs))
            } catch {
                return
            }
            isExpired = true
            await triggerOneTimeExpiryRefresh()
        }
        .sheet(isPresented: $showInlineDiffSheet) {
            if let store {
                let targetWorktree = store.snapshot.sessions.first(where: { $0.id == approval.sessionId })?.worktreePath
                SessionDiffSheetView(
                    store: store,
                    sessionId: approval.sessionId,
                    worktreePath: targetWorktree
                )
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approval-card-\(approval.approvalId)")
    }

    private func triggerOneTimeExpiryRefresh() async {
        guard !didAutoRefreshOnExpiry else { return }
        didAutoRefreshOnExpiry = true
        if let store {
            await store.refreshActiveHub()
        }
    }

    @ViewBuilder
    private func commandPreviewBox(_ cmd: String) -> some View {
        let allLines = cmd.components(separatedBy: "\n")
        let isLong = allLines.count > 8
        let displayedLines = (isLong && !isCommandExpanded) ? Array(allLines.prefix(8)) : allLines
        let needle = approval.matchedSnippet?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(approval.toolName)
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(NousTheme.inkSecondary)
                Spacer()
                Button {
                    Haptics.light()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = cmd
                    #endif
                    copiedCommand = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copiedCommand = false }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: copiedCommand ? "checkmark" : "doc.on.doc")
                            .font(.caption2)
                        Text(copiedCommand ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"))
                            .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(copiedCommand ? NousTheme.ok : NousTheme.inkSecondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(NousTheme.codeHeaderBackground)

            HStack(spacing: 0) {
                Rectangle()
                    .fill(approval.isHardL2 ? NousTheme.danger : NousTheme.warn)
                    .frame(width: 3)

                ScrollView(.horizontal, showsIndicators: true) {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(displayedLines.enumerated()), id: \.offset) { _, line in
                            let isDangerousLine = !needle.isEmpty && line.localizedCaseInsensitiveContains(needle)
                            HStack(spacing: 4) {
                                if isDangerousLine {
                                    Text("▶")
                                        .font(.caption2.monospaced().weight(.bold))
                                        .foregroundStyle(NousTheme.danger)
                                }
                                Text(line)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(isDangerousLine ? NousTheme.danger : NousTheme.inkPrimary)
                                    .fontWeight(isDangerousLine ? .semibold : .regular)
                            }
                            .padding(.horizontal, 4)
                            .padding(.vertical, 1)
                            .background(
                                isDangerousLine ? NousTheme.danger.opacity(0.11) : Color.clear,
                                in: RoundedRectangle(cornerRadius: 4)
                            )
                        }
                    }
                    .padding(.leading, 8)
                    .padding(.trailing, 20)
                    .padding(.vertical, 8)
                }
                .mask(
                    HStack(spacing: 0) {
                        Color.black
                        LinearGradient(
                            colors: [.black, .clear],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                        .frame(width: 22)
                    }
                )
            }

            if isLong {
                Divider().overlay(NousTheme.hairline)
                Button {
                    Haptics.selection()
                    withAnimation(.easeInOut(duration: 0.18)) {
                        isCommandExpanded.toggle()
                    }
                } label: {
                    HStack {
                        Spacer()
                        Text(isCommandExpanded
                            ? L10n.t("Collapse", "收起")
                            : L10n.t("Show all \(allLines.count) lines", "展开全部 \(allLines.count) 行"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                        Spacer()
                    }
                    .padding(.vertical, 6)
                }
                .buttonStyle(.plain)
            }
        }
        .background(NousTheme.codeBackground)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(approval.isHardL2 ? NousTheme.danger.opacity(0.35) : NousTheme.hairline, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approval-command-preview-\(approval.approvalId)")
    }

    private func submit(_ decision: ApprovalDecision) {
        guard !isSubmitting, !isExpired else { return }
        biometricCancelledHint = false
        if decision == .reject {
            Haptics.warning()
        } else {
            Haptics.medium()
        }
        isSubmitting = true
        Task {
            await onResolve(decision)
            if let store, let msg = store.lastErrorMessage, Self.isBiometricCancellation(msg) {
                store.clearError()
                withAnimation(.easeInOut(duration: 0.18)) {
                    biometricCancelledHint = true
                }
            }
            isSubmitting = false
        }
    }

    private static func isBiometricCancellation(_ message: String) -> Bool {
        let lower = message.lowercased()
        return lower.contains("biometric authorization cancelled")
            || (lower.contains("biometric") && lower.contains("cancel"))
            || lower.contains("usercancel")
            || lower.contains("systemcancel")
            || lower.contains("appcancel")
            || lower.contains("canceled by user")
            || lower.contains("cancelled by user")
    }
}

// MARK: - Decision Card (Rich Markdown Context + Selectable Option Cards + Dismiss)

struct DecisionCardView: View {
    let decision: DecisionRequest
    var bot: BotSummary? = nil
    var store: MultiHubStore? = nil
    var onOpenSession: (() -> Void)? = nil
    let onSubmit: ([String], String?) async -> Void
    var onDismiss: (() async -> Void)? = nil

    @State private var selectedIds: Set<String> = []
    @State private var customText: String = ""
    @State private var isSubmitting = false

    private var canSubmit: Bool {
        !isSubmitting && (!selectedIds.isEmpty || !customText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }

    private var subtitleLine: String? {
        let botName = (decision.botName ?? bot?.name)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionTitle = decision.sessionTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
        switch (botName?.isEmpty == false ? botName : nil, sessionTitle?.isEmpty == false ? sessionTitle : nil) {
        case let (b?, s?): return "\(b) · \(s)"
        case let (b?, nil): return b
        case let (nil, s?): return s
        case (nil, nil): return nil
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 8) {
                BotMonogramAvatar(
                    name: decision.botName ?? bot?.name ?? "Bot",
                    seed: bot?.slug ?? decision.botId,
                    size: 26
                )
                VStack(alignment: .leading, spacing: 1) {
                    Text(decision.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    if let subtitle = subtitleLine {
                        Text(subtitle)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }
                }
                Spacer()
                if let onOpenSession {
                    Button {
                        onOpenSession()
                    } label: {
                        Image(systemName: "arrow.up.right.square")
                            .font(.subheadline)
                            .foregroundStyle(NousTheme.accent)
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityLabel(L10n.t("View Session", "查看会话"))
                }
            }

            if let ctxMd = decision.contextMd?.trimmingCharacters(in: .whitespacesAndNewlines), !ctxMd.isEmpty {
                let sess = store?.snapshot.sessions.first(where: { $0.id == decision.sessionId })
                let repo = sess?.projectId.flatMap { pid in
                    store?.snapshot.projects.first(where: { $0.id == pid })?.repoPath
                }
                MarkdownContentView(text: ctxMd, artifacts: [], store: store, density: .compact)
                    .equatable()
                    .environment(
                        \.nousFilePreviewContext,
                        FilePreviewTarget(
                            sessionId: decision.sessionId,
                            nodeId: sess?.nodeId,
                            cwd: sess?.worktreePath ?? repo
                        )
                    )
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            Text(decision.question)
                .font(.subheadline)
                .foregroundStyle(NousTheme.inkPrimary)
                .fixedSize(horizontal: false, vertical: true)

            // Rich Selectable Option Cards (Radio with re-tap deselect vs Multi-Check)
            VStack(spacing: 8) {
                ForEach(decision.options) { opt in
                    let isSelected = selectedIds.contains(opt.id)
                    Button {
                        Haptics.selection()
                        if decision.multiSelect {
                            if isSelected { selectedIds.remove(opt.id) }
                            else { selectedIds.insert(opt.id) }
                        } else {
                            if isSelected { selectedIds.removeAll() }
                            else { selectedIds = [opt.id] }
                        }
                    } label: {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: selectionIcon(selected: isSelected, multi: decision.multiSelect))
                                .font(.body)
                                .foregroundStyle(isSelected ? NousTheme.accent : NousTheme.inkTertiary)
                                .padding(.top, 1)

                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(opt.label)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(NousTheme.inkPrimary)
                                    if opt.recommended == true {
                                        Text(L10n.t("Recommended", "推荐"))
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(.white)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background(NousTheme.okButtonBg, in: Capsule())
                                    }
                                }
                                if let desc = opt.description, !desc.isEmpty {
                                    Text(desc)
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(11)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            isSelected ? NousTheme.accentSoft : NousTheme.surface,
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(isSelected ? NousTheme.accent : NousTheme.hairline, lineWidth: isSelected ? 1.5 : 1)
                        )
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityIdentifier("decision-option-\(opt.id)")
                }
            }

            if decision.allowCustomText {
                TextField(
                    L10n.t("Optional note or custom reply…", "补充说明或自定义回复…"),
                    text: $customText,
                    axis: .vertical
                )
                .lineLimit(2...4)
                .font(.footnote)
                .padding(10)
                .calmCard(cornerRadius: 10, fill: NousTheme.surface, border: NousTheme.hairline)
            }

            HStack(spacing: 10) {
                if let onDismiss {
                    Button {
                        guard !isSubmitting else { return }
                        Haptics.light()
                        isSubmitting = true
                        Task {
                            await onDismiss()
                            isSubmitting = false
                        }
                    } label: {
                        Text(L10n.t("Dismiss", "暂不处理"))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 9)
                            .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .disabled(isSubmitting)
                    .opacity(isSubmitting ? 0.45 : 1.0)
                    .accessibilityIdentifier("decision-dismiss-\(decision.id)")
                }

                Button {
                    guard !isSubmitting else { return }
                    Haptics.medium()
                    isSubmitting = true
                    let ids = Array(selectedIds)
                    let text = customText
                    Task {
                        await onSubmit(ids, text)
                        isSubmitting = false
                    }
                } label: {
                    HStack(spacing: 6) {
                        if isSubmitting {
                            ProgressView().controlSize(.mini).tint(.white)
                        }
                        Text(L10n.t("Submit Decision", "提交决策"))
                            .font(.subheadline.weight(.semibold))
                    }
                    .foregroundStyle(NousTheme.primaryButtonFg)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 9)
                    .background(NousTheme.primaryButtonBg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(!canSubmit)
                .opacity(canSubmit ? 1.0 : 0.45)
                .accessibilityIdentifier("decision-submit-\(decision.id)")
            }
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("decision-card-\(decision.id)")
    }

    private func selectionIcon(selected: Bool, multi: Bool) -> String {
        if multi {
            return selected ? "checkmark.square.fill" : "square"
        }
        return selected ? "largecircle.fill.circle" : "circle"
    }
}

// MARK: - Failed Job Row (Spinner Guard + Explicit Dismiss)

private struct FailedJobRowView: View {
    let job: FailedJob
    var bot: BotSummary?
    let onOpenSession: () -> Void
    let onRetry: () async -> Void
    let onDismiss: () async -> Void

    @State private var isRetrying = false
    @State private var isDismissing = false

    private var isBusy: Bool {
        isRetrying || isDismissing
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .top, spacing: 10) {
                if let bot {
                    BotMonogramAvatar(name: bot.name, seed: bot.slug, size: 28)
                } else {
                    Image(systemName: "xmark.octagon.fill")
                        .foregroundStyle(NousTheme.danger)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(job.sessionTitle ?? "Job \(job.jobId.prefix(8))")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    if let err = job.errorText, !err.isEmpty {
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(NousTheme.danger)
                            .lineLimit(3)
                    }
                }
                Spacer()
            }

            HStack(spacing: 8) {
                Button {
                    onOpenSession()
                } label: {
                    Label(L10n.t("View Session", "查看会话"), systemImage: "arrow.up.right.square")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(NousTheme.accentSoft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(isBusy)
                .opacity(isBusy ? 0.45 : 1.0)

                Spacer()

                Button {
                    guard !isBusy else { return }
                    Haptics.light()
                    isDismissing = true
                    Task {
                        await onDismiss()
                        isDismissing = false
                    }
                } label: {
                    HStack(spacing: 4) {
                        if isDismissing {
                            ProgressView().controlSize(.mini)
                        }
                        Text(L10n.t("Dismiss", "忽略"))
                            .font(.caption.weight(.medium))
                    }
                    .foregroundStyle(NousTheme.inkSecondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(isBusy)
                .opacity(isBusy ? 0.45 : 1.0)

                Button {
                    guard !isBusy else { return }
                    Haptics.medium()
                    isRetrying = true
                    Task {
                        await onRetry()
                        isRetrying = false
                    }
                } label: {
                    HStack(spacing: 4) {
                        if isRetrying {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(.white)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.caption2.weight(.semibold))
                        }
                        Text(L10n.t("Retry", "重试"))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(NousTheme.primaryButtonFg)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(NousTheme.primaryButtonBg, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(isBusy)
                .opacity(isBusy ? 0.45 : 1.0)
            }
        }
        .padding(.vertical, 4)
    }
}

// MARK: - Knowledge Draft Row (Expandable Markdown + Approve Bot / Global / Reject)

private enum DraftReviewAction: Equatable {
    case reject
    case approveBot
    case approveGlobal
}

private struct KnowledgeDraftRowView: View {
    let draft: SkillDraftSummary
    var store: MultiHubStore
    var onOpenSession: (() -> Void)?
    let onReview: (Bool, String?) async -> Void

    @State private var isExpanded = false
    @State private var submittingAction: DraftReviewAction? = nil

    private var isSubmitting: Bool {
        submittingAction != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                Haptics.selection()
                withAnimation(.easeInOut(duration: 0.2)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(alignment: .top, spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(NousTheme.delegation.opacity(0.13))
                            .frame(width: 32, height: 32)
                        Image(systemName: "sparkles")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.delegation)
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(draft.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .multilineTextAlignment(.leading)
                        if let botName = draft.sourceBotName, !botName.isEmpty {
                            Text(L10n.t("From \(botName) · \(draft.kind)", "来自 \(botName) · \(draft.kind)"))
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                        } else {
                            Text(draft.kind)
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        if !isExpanded {
                            Text(draft.contentMd.replacingOccurrences(of: "\n", with: " "))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }
                    }
                    Spacer(minLength: 6)
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                        .padding(.top, 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                let sourceSess = store.snapshot.sessions.first(where: { $0.id == draft.sourceSession })
                let sourceRepo = sourceSess?.projectId.flatMap { pid in
                    store.snapshot.projects.first(where: { $0.id == pid })?.repoPath
                }
                MarkdownContentView(text: draft.contentMd, artifacts: [], store: store, density: .compact)
                    .equatable()
                    .environment(
                        \.nousFilePreviewContext,
                        FilePreviewTarget(
                            sessionId: draft.sourceSession,
                            nodeId: sourceSess?.nodeId,
                            cwd: sourceSess?.worktreePath ?? sourceRepo
                        )
                    )
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(NousTheme.hairline, lineWidth: 1)
                    )

                if let onOpenSession {
                    Button {
                        onOpenSession()
                    } label: {
                        Label(L10n.t("View Source Session", "查看来源会话"), systemImage: "arrow.up.right.square")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                    }
                    .buttonStyle(CalmPressButtonStyle())
                }
            }

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    draftRejectButton
                    Spacer(minLength: 4)
                    draftApproveBotButton
                    draftApproveGlobalButton
                }

                FlowPillLayout(spacing: 8) {
                    draftApproveBotButton
                    draftApproveGlobalButton
                    draftRejectButton
                }
            }
        }
        .padding(.vertical, 4)
    }

    private var draftRejectButton: some View {
        Button(role: .destructive) {
            submitReview(action: .reject, approve: false, scope: nil)
        } label: {
            HStack(spacing: 4) {
                if submittingAction == .reject {
                    ProgressView().controlSize(.mini).tint(NousTheme.danger)
                }
                Text(L10n.t("Reject", "拒绝"))
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .foregroundStyle(NousTheme.danger)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(NousTheme.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(CalmPressButtonStyle())
        .disabled(isSubmitting)
        .opacity(isSubmitting ? 0.45 : 1.0)
    }

    private var draftApproveBotButton: some View {
        Button {
            submitReview(action: .approveBot, approve: true, scope: "bot")
        } label: {
            HStack(spacing: 4) {
                if submittingAction == .approveBot {
                    ProgressView().controlSize(.mini).tint(.white)
                }
                Text(L10n.t("Approve (Bot)", "批准 (Bot)"))
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(NousTheme.okButtonBg, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(CalmPressButtonStyle())
        .disabled(isSubmitting)
        .opacity(isSubmitting ? 0.45 : 1.0)
    }

    private var draftApproveGlobalButton: some View {
        Button {
            submitReview(action: .approveGlobal, approve: true, scope: "global")
        } label: {
            HStack(spacing: 4) {
                if submittingAction == .approveGlobal {
                    ProgressView().controlSize(.mini).tint(.white)
                }
                Text(L10n.t("Approve (Global)", "批准 (全局)"))
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(NousTheme.delegationButtonBg, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(CalmPressButtonStyle())
        .disabled(isSubmitting)
        .opacity(isSubmitting ? 0.45 : 1.0)
    }

    private func submitReview(action: DraftReviewAction, approve: Bool, scope: String?) {
        guard submittingAction == nil else { return }
        if approve {
            Haptics.medium()
        } else {
            Haptics.warning()
        }
        submittingAction = action
        Task {
            await onReview(approve, scope)
            submittingAction = nil
        }
    }
}

// MARK: - Browser Takeover Row (Screenshot Preview + Safari Link + Complete / Cancel)

private struct BrowserTakeoverRowView: View {
    let takeover: BrowserTakeover
    var bot: BotSummary?
    var store: MultiHubStore
    let onOpenSession: () -> Void
    let onComplete: () async -> Void
    let onCancel: () async -> Void

    @Environment(\.openURL) private var openURL
    @State private var isSubmitting = false
    @State private var lightboxArtifact: ArtifactRef? = nil

    private var screenshotArtifact: ArtifactRef? {
        guard let raw = takeover.screenshotUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return ArtifactRef(
            artifactId: "takeover-\(takeover.id)",
            mime: "image/png",
            byteSize: 0,
            sha256: "",
            filename: takeover.tabLabel ?? "browser-takeover.png",
            downloadUrl: raw
        )
    }

    private var safariHintURL: URL? {
        guard let raw = takeover.hintUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return nil
        }
        return url
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(NousTheme.warn.opacity(0.14))
                        .frame(width: 32, height: 32)
                    Image(systemName: "safari")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.warn)
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(takeover.tabLabel ?? takeover.profileId)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    if let meta = metadataSubtitle {
                        Text(meta)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }
                    Text(takeover.reason)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Spacer(minLength: 4)

                Button {
                    onOpenSession()
                } label: {
                    Image(systemName: "arrow.up.right.square")
                        .font(.subheadline)
                        .foregroundStyle(NousTheme.accent)
                }
                .buttonStyle(CalmPressButtonStyle())
                .accessibilityLabel(L10n.t("View Session", "查看会话"))
            }

            if let artifact = screenshotArtifact {
                Button {
                    Haptics.light()
                    lightboxArtifact = artifact
                } label: {
                    HubAuthenticatedImage(
                        artifact: artifact,
                        store: store,
                        contentMode: .fill,
                        maxThumbnailPixelSize: 640
                    )
                    .frame(maxWidth: .infinity)
                    .frame(height: 136)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(NousTheme.hairline, lineWidth: 1)
                    )
                }
                .buttonStyle(CalmPressButtonStyle())
            }

            if let url = safariHintURL {
                Button {
                    Haptics.light()
                    openURL(url)
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "safari.fill")
                            .font(.caption2.weight(.semibold))
                        Text(url.host ?? url.absoluteString)
                            .font(.caption.monospaced())
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 4)
                        Text(L10n.t("Open in Safari", "在 Safari 打开"))
                            .font(.caption2.weight(.semibold))
                        Image(systemName: "arrow.up.right")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(NousTheme.accent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(NousTheme.accentSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }
                .buttonStyle(CalmPressButtonStyle())
            }

            HStack(spacing: 8) {
                Button(role: .destructive) {
                    guard !isSubmitting else { return }
                    Haptics.warning()
                    isSubmitting = true
                    Task {
                        await onCancel()
                        isSubmitting = false
                    }
                } label: {
                    Text(L10n.t("Cancel", "取消"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.danger)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(NousTheme.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(isSubmitting)
                .opacity(isSubmitting ? 0.45 : 1.0)

                Button {
                    guard !isSubmitting else { return }
                    Haptics.medium()
                    isSubmitting = true
                    Task {
                        await onComplete()
                        isSubmitting = false
                    }
                } label: {
                    HStack(spacing: 5) {
                        if isSubmitting {
                            ProgressView().controlSize(.mini).tint(.white)
                        } else {
                            Image(systemName: "checkmark")
                                .font(.caption2.weight(.bold))
                        }
                        Text(L10n.t("Mark Complete", "已完成接管"))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(NousTheme.okButtonBg, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(isSubmitting)
                .opacity(isSubmitting ? 0.45 : 1.0)
            }
        }
        .padding(.vertical, 4)
        .sheet(item: $lightboxArtifact) { artifact in
            ImageLightboxSheet(artifact: artifact, store: store)
        }
    }

    private var metadataSubtitle: String? {
        var parts: [String] = []
        if let botName = takeover.botName ?? bot?.name, !botName.isEmpty {
            parts.append(botName)
        }
        if let title = takeover.sessionTitle, !title.isEmpty {
            parts.append(title)
        }
        if let node = takeover.nodeName, !node.isEmpty {
            parts.append(node)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

// MARK: - Terminal Attention Row (Inline Quick Reply + Send & Dismiss)

private struct TerminalAttentionRowView: View {
    let item: TerminalAttention
    let onReply: (String) async -> Void
    let onDismiss: () async -> Void

    @State private var replyText: String = ""
    @State private var isSubmitting = false

    private var canSend: Bool {
        !isSubmitting && !replyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .top, spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(NousTheme.warn.opacity(0.14))
                        .frame(width: 32, height: 32)
                    Image(systemName: "terminal")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.warn)
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(item.terminalName ?? item.terminalAddress)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    HStack(spacing: 6) {
                        if let node = item.nodeName, !node.isEmpty {
                            Text(node)
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        if let kind = item.agentKind, !kind.isEmpty {
                            Text(kind)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        Text(item.state)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(NousTheme.warnButtonBg, in: Capsule())
                    }
                }
                Spacer()
            }

            if let snippet = item.snippet?.trimmingCharacters(in: .whitespacesAndNewlines), !snippet.isEmpty {
                Text(snippet)
                    .font(.caption.monospaced())
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(4)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.codeBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(NousTheme.hairline, lineWidth: 1)
                    )
            }

            HStack(spacing: 8) {
                TextField(
                    L10n.t("Quick reply to terminal…", "快速回复终端…"),
                    text: $replyText
                )
                .font(.footnote)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.send)
                .onSubmit {
                    if canSend { sendReply() }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .strokeBorder(NousTheme.hairline, lineWidth: 1)
                )

                Button {
                    sendReply()
                } label: {
                    HStack(spacing: 4) {
                        if isSubmitting {
                            ProgressView().controlSize(.mini).tint(.white)
                        } else {
                            Image(systemName: "paperplane.fill")
                                .font(.caption2.weight(.semibold))
                        }
                        Text(L10n.t("Send", "发送"))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(NousTheme.primaryButtonFg)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(NousTheme.primaryButtonBg, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(!canSend)
                .opacity(canSend ? 1.0 : 0.45)

                Button {
                    guard !isSubmitting else { return }
                    Haptics.light()
                    isSubmitting = true
                    Task {
                        await onDismiss()
                        isSubmitting = false
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .frame(width: 30, height: 32)
                        .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(isSubmitting)
                .opacity(isSubmitting ? 0.45 : 1.0)
                .accessibilityLabel(L10n.t("Dismiss", "忽略"))
            }
        }
        .padding(.vertical, 4)
    }

    private func sendReply() {
        let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isSubmitting, !trimmed.isEmpty else { return }
        Haptics.medium()
        isSubmitting = true
        Task {
            await onReply(trimmed)
            replyText = ""
            isSubmitting = false
        }
    }
}
