import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct NeedsYouView: View {
    @Bindable var store: MultiHubStore
    var onSelectSession: ((String) -> Void)? = nil

    private var hardApprovals: [ApprovalRequest] {
        store.snapshot.inbox.pendingApprovals.filter { $0.isHardL2 }
    }

    private var softApprovals: [ApprovalRequest] {
        store.snapshot.inbox.pendingApprovals.filter { !$0.isHardL2 }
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
                                onOpenSession: { jumpToSession(approval.sessionId) },
                                onResolve: { decision in
                                    await store.resolveApproval(approval, decision: decision)
                                }
                            )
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

                // 2. Soft L2 Approvals
                if !softApprovals.isEmpty {
                    Section {
                        ForEach(softApprovals) { approval in
                            ApprovalCardView(
                                approval: approval,
                                bot: botFor(approval.botId),
                                requireFaceId: false,
                                onOpenSession: { jumpToSession(approval.sessionId) },
                                onResolve: { decision in
                                    await store.resolveApproval(approval, decision: decision)
                                }
                            )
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
                                onOpenSession: { jumpToSession(decision.sessionId) },
                                onSubmit: { optionIds, customText in
                                    await store.answerDecision(decision, optionIds: optionIds, customText: customText)
                                },
                                onDismiss: {
                                    await store.dismissDecision(decision)
                                }
                            )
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

                // 4. Failed Jobs (One-Tap Retry + Swipe-to-Dismiss + Jump-to-Session)
                if !inbox.failedJobs.isEmpty {
                    Section {
                        ForEach(inbox.failedJobs) { job in
                            FailedJobRowView(
                                job: job,
                                bot: botFor(job.botId),
                                onOpenSession: { jumpToSession(job.sessionId) },
                                onRetry: {
                                    Haptics.medium()
                                    Task { await store.retryFailedJob(job) }
                                }
                            )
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
                        Label(
                            L10n.t("Failed Jobs (\(inbox.failedJobs.count))", "失败任务 (\(inbox.failedJobs.count))"),
                            systemImage: "xmark.octagon.fill"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.danger)
                    }
                }

                // 5. Knowledge Drafts
                if !inbox.pendingDrafts.isEmpty {
                    Section {
                        ForEach(inbox.pendingDrafts) { draft in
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
                                    if let botName = draft.sourceBotName {
                                        Text(L10n.t("From \(botName) · \(draft.kind)", "来自 \(botName) · \(draft.kind)"))
                                            .font(.caption2)
                                            .foregroundStyle(NousTheme.inkSecondary)
                                    }
                                    Text(draft.contentMd.replacingOccurrences(of: "\n", with: " "))
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .lineLimit(2)
                                }
                                Spacer(minLength: 6)
                                desktopOnlyPill
                            }
                            .padding(.vertical, 3)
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

                // 6. Offline Nodes
                if !inbox.offlineNodes.isEmpty {
                    Section {
                        ForEach(inbox.offlineNodes) { node in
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
                            }
                            .padding(.vertical, 2)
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

                // 7. Desktop-Only Notices (Browser Takeovers & Terminal Attention)
                if !inbox.pendingTakeovers.isEmpty || !inbox.pendingTerminalAttention.isEmpty {
                    Section {
                        ForEach(inbox.pendingTakeovers) { takeover in
                            HStack(spacing: 10) {
                                Image(systemName: "safari")
                                    .foregroundStyle(NousTheme.warn)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(takeover.tabLabel ?? takeover.profileId)
                                        .font(.subheadline.weight(.medium))
                                    Text(takeover.reason)
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .lineLimit(2)
                                }
                                Spacer()
                                desktopOnlyPill
                            }
                        }

                        ForEach(inbox.pendingTerminalAttention) { term in
                            HStack(spacing: 10) {
                                Image(systemName: "terminal")
                                    .foregroundStyle(NousTheme.warn)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(term.terminalName ?? term.terminalAddress)
                                        .font(.subheadline.weight(.medium))
                                    Text(term.snippet ?? term.state)
                                        .font(.caption)
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .lineLimit(2)
                                }
                                Spacer()
                                desktopOnlyPill
                            }
                        }
                    } header: {
                        Text(L10n.t("Desktop Attention", "需桌面端处理"))
                            .font(.caption.weight(.semibold))
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(NousTheme.surface)
        .navigationTitle(L10n.tabNeedsYou())
        .accessibilityIdentifier("needs-you-list")
        .refreshable {
            await store.refreshActiveHub()
        }
    }

    private var desktopOnlyPill: some View {
        Text(L10n.t("Desktop", "桌面端"))
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(NousTheme.surfaceSubtle, in: Capsule())
            .foregroundStyle(NousTheme.inkSecondary)
    }

    private func botFor(_ botId: String?) -> BotSummary? {
        guard let botId else { return nil }
        return store.snapshot.bots.first(where: { $0.id == botId })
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

// MARK: - Approval Card (Hard L2 + Soft L2 Overhaul)

struct ApprovalCardView: View {
    let approval: ApprovalRequest
    var bot: BotSummary? = nil
    let requireFaceId: Bool
    var onOpenSession: (() -> Void)? = nil
    let onResolve: (ApprovalDecision) async -> Void

    @State private var isSubmitting = false
    @State private var isCommandExpanded = false
    @State private var copiedCommand = false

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

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
            let remainingSec = max(0, Int((approval.expiresAtMs - nowMs) / 1000))
            let isExpired = remainingSec == 0

            VStack(alignment: .leading, spacing: 10) {
                // Header: Risk Tier Pill + Countdown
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
                            .buttonStyle(.plain)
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
                        .buttonStyle(.plain)
                        .disabled(isSubmitting || isExpired)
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
                        .buttonStyle(.plain)
                        .disabled(isSubmitting || isExpired)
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
                            .buttonStyle(.plain)
                            .disabled(isSubmitting || isExpired)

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
                            .buttonStyle(.plain)
                            .disabled(isSubmitting || isExpired)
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
                            .buttonStyle(.plain)
                            .disabled(isSubmitting || isExpired)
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
                            .buttonStyle(.plain)
                            .disabled(isSubmitting || isExpired)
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
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("approval-card-\(approval.approvalId)")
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
                    .padding(.horizontal, 8)
                    .padding(.vertical, 8)
                }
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
        guard !isSubmitting else { return }
        if decision == .reject {
            Haptics.warning()
        } else {
            Haptics.medium()
        }
        isSubmitting = true
        Task {
            await onResolve(decision)
            isSubmitting = false
        }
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
                    if let botName = decision.botName ?? bot?.name {
                        Text(botName)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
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
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.t("View Session", "查看会话"))
                }
            }

            if let ctxMd = decision.contextMd?.trimmingCharacters(in: .whitespacesAndNewlines), !ctxMd.isEmpty {
                MarkdownContentView(text: ctxMd, artifacts: [], store: store)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            Text(decision.question)
                .font(.subheadline)
                .foregroundStyle(NousTheme.inkPrimary)
                .fixedSize(horizontal: false, vertical: true)

            // Rich Selectable Option Cards (Radio vs Multi-Check)
            VStack(spacing: 8) {
                ForEach(decision.options) { opt in
                    let isSelected = selectedIds.contains(opt.id)
                    Button {
                        Haptics.selection()
                        if decision.multiSelect {
                            if isSelected { selectedIds.remove(opt.id) }
                            else { selectedIds.insert(opt.id) }
                        } else {
                            selectedIds = [opt.id]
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
                                            .foregroundStyle(NousTheme.ok)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(NousTheme.ok.opacity(0.13), in: Capsule())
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
                    .buttonStyle(.plain)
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
                        Haptics.light()
                        isSubmitting = true
                        Task {
                            await onDismiss()
                            isSubmitting = false
                        }
                    } label: {
                        Text(L10n.t("Dismiss", "暂不处理"))
                            .font(.subheadline.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isSubmitting)
                    .accessibilityIdentifier("decision-dismiss-\(decision.id)")
                }

                Button {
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
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(NousTheme.primaryButtonBg)
                .controlSize(.small)
                .disabled(isSubmitting || (selectedIds.isEmpty && customText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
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

// MARK: - Failed Job Row

private struct FailedJobRowView: View {
    let job: FailedJob
    var bot: BotSummary?
    let onOpenSession: () -> Void
    let onRetry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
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
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Spacer()

                Button {
                    onRetry()
                } label: {
                    Label(L10n.t("Retry", "重试"), systemImage: "arrow.clockwise")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .tint(NousTheme.primaryButtonBg)
                .controlSize(.small)
            }
        }
        .padding(.vertical, 4)
    }
}
