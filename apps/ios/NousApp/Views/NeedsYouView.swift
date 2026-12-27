import NousCore
import SwiftUI

struct NeedsYouView: View {
    @Bindable var store: MultiHubStore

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
            if store.hubs.isEmpty {
                ContentUnavailableView(
                    "No Hub Paired",
                    systemImage: "qrcode.viewfinder",
                    description: Text("Open 军团 -> Settings to scan a Hub QR code or paste pairing JSON.")
                )
            } else if inbox.totalCount == 0 {
                ContentUnavailableView(
                    "All Clear",
                    systemImage: "checkmark.seal.fill",
                    description: Text("No pending L2 approvals, decisions, or failed jobs.")
                )
            } else {
                // 1. Hard L2 Approvals (Urgent First, Face ID Required, allow_session hidden)
                if !hardApprovals.isEmpty {
                    Section {
                        ForEach(hardApprovals) { approval in
                            ApprovalCardView(
                                approval: approval,
                                requireFaceId: store.requireFaceIdForHardL2,
                                onResolve: { decision in
                                    Task { await store.resolveApproval(approval, decision: decision) }
                                }
                            )
                        }
                    } header: {
                        Label("Hard L2 · Face ID Required (\(hardApprovals.count))", systemImage: "exclamationmark.shield.fill")
                            .foregroundStyle(.red)
                    }
                }

                // 2. Soft L2 Approvals
                if !softApprovals.isEmpty {
                    Section("Soft L2 Approvals (\(softApprovals.count))") {
                        ForEach(softApprovals) { approval in
                            ApprovalCardView(
                                approval: approval,
                                requireFaceId: false,
                                onResolve: { decision in
                                    Task { await store.resolveApproval(approval, decision: decision) }
                                }
                            )
                        }
                    }
                }

                // 3. Decision Cards
                if !inbox.pendingDecisions.isEmpty {
                    Section("Decision Cards (\(inbox.pendingDecisions.count))") {
                        ForEach(inbox.pendingDecisions) { decision in
                            DecisionCardView(decision: decision) { optionIds, customText in
                                Task {
                                    await store.answerDecision(decision, optionIds: optionIds, customText: customText)
                                }
                            }
                        }
                    }
                }

                // 4. Failed Jobs (One-Tap Retry)
                if !inbox.failedJobs.isEmpty {
                    Section("Failed Jobs (\(inbox.failedJobs.count))") {
                        ForEach(inbox.failedJobs) { job in
                            FailedJobRowView(job: job) {
                                Task { await store.retryFailedJob(job) }
                            }
                        }
                    }
                }

                // 5. Desktop-only notices (Browser Takeovers & Terminal Attention)
                if !inbox.pendingTakeovers.isEmpty || !inbox.pendingTerminalAttention.isEmpty {
                    Section("Desktop Attention") {
                        ForEach(inbox.pendingTakeovers) { takeover in
                            HStack(spacing: 12) {
                                Image(systemName: "safari")
                                    .foregroundStyle(.orange)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(takeover.tabLabel ?? takeover.profileId)
                                        .font(.subheadline.weight(.medium))
                                    Text(takeover.reason)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }
                                Spacer()
                                Text("Handle on Desktop")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(Color.secondary.opacity(0.14), in: Capsule())
                                    .foregroundStyle(.secondary)
                            }
                        }

                        ForEach(inbox.pendingTerminalAttention) { term in
                            HStack(spacing: 12) {
                                Image(systemName: "terminal")
                                    .foregroundStyle(.orange)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(term.terminalName ?? term.terminalAddress)
                                        .font(.subheadline.weight(.medium))
                                    Text(term.snippet ?? term.state)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }
                                Spacer()
                                Text("Handle on Desktop")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(Color.secondary.opacity(0.14), in: Capsule())
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("待处理")
        .refreshable {
            await store.refreshActiveHub()
        }
    }
}

struct ApprovalCardView: View {
    let approval: ApprovalRequest
    let requireFaceId: Bool
    let onResolve: (ApprovalDecision) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center) {
                if approval.isHardL2 {
                    Label(approval.matchedRule ?? "Hard L2", systemImage: "shield.lefthalf.filled.badge.checkmark")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.red, in: Capsule())
                } else {
                    Label(approval.matchedRule ?? approval.toolName, systemImage: "checkmark.shield")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.orange)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.orange.opacity(0.15), in: Capsule())
                }
                Spacer()
                ApprovalCountdownView(expiresAtMs: approval.expiresAtMs)
            }

            Text(approval.summary)
                .font(.subheadline.weight(.medium))

            if let snippet = approval.matchedSnippet ?? approval.commandPreview, !snippet.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(snippet)
                        .font(.caption.monospaced())
                        .padding(8)
                        .foregroundStyle(approval.isHardL2 ? .red : .primary)
                }
                .background(
                    (approval.isHardL2 ? Color.red.opacity(0.08) : Color.secondary.opacity(0.1)),
                    in: RoundedRectangle(cornerRadius: 8)
                )
            }

            if approval.isHardL2 {
                // Hard L2: allow_session & allow_tree strictly hidden; Face ID required
                HStack(spacing: 10) {
                    Button(role: .destructive) {
                        onResolve(.reject)
                    } label: {
                        Text("Reject")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)

                    Button {
                        onResolve(.allowOnce)
                    } label: {
                        Label(requireFaceId ? "Face ID · Allow Once" : "Allow Once", systemImage: requireFaceId ? "faceid" : "checkmark")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.red)
                }
            } else {
                // Soft L2: allow_once / allow_session / allow_tree / reject
                VStack(spacing: 8) {
                    HStack(spacing: 8) {
                        Button("Allow Once") { onResolve(.allowOnce) }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        Button("Session") { onResolve(.allowSession) }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        Button("Tree") { onResolve(.allowTree) }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        Spacer()
                        Button("Reject", role: .destructive) { onResolve(.reject) }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                    }
                }
            }
        }
        .padding(.vertical, 6)
    }
}

private struct ApprovalCountdownView: View {
    let expiresAtMs: Int64

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let nowMs = Int64(context.date.timeIntervalSince1970 * 1000)
            let remainingSec = max(0, Int((expiresAtMs - nowMs) / 1000))
            Text("\(remainingSec)s")
                .font(.caption.monospacedDigit().weight(.semibold))
                .foregroundStyle(remainingSec < 45 ? .red : .secondary)
        }
    }
}

struct DecisionCardView: View {
    let decision: DecisionRequest
    let onSubmit: ([String], String?) -> Void

    @State private var selectedIds: Set<String> = []
    @State private var customText: String = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(decision.title)
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if let botName = decision.botName {
                    Text(botName)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Text(decision.question)
                .font(.footnote)
                .foregroundStyle(.secondary)

            // Native single/multi-select chips
            FlowChipLayout(spacing: 8) {
                ForEach(decision.options) { opt in
                    let isSelected = selectedIds.contains(opt.id)
                    Button {
                        if decision.multiSelect {
                            if isSelected { selectedIds.remove(opt.id) }
                            else { selectedIds.insert(opt.id) }
                        } else {
                            selectedIds = [opt.id]
                        }
                    } label: {
                        HStack(spacing: 4) {
                            if opt.recommended == true {
                                Image(systemName: "star.fill")
                                    .font(.caption2)
                            }
                            Text(opt.label)
                                .font(.caption.weight(.medium))
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            isSelected ? Color.accentColor : Color.secondary.opacity(0.14),
                            in: Capsule()
                        )
                        .foregroundStyle(isSelected ? .white : .primary)
                    }
                    .buttonStyle(.plain)
                }
            }

            if decision.allowCustomText {
                TextField("Optional note or custom reply…", text: $customText)
                    .textFieldStyle(.roundedBorder)
                    .font(.footnote)
            }

            Button {
                onSubmit(Array(selectedIds), customText)
            } label: {
                Text("Submit Decision")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .disabled(selectedIds.isEmpty && customText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(.vertical, 6)
    }
}

private struct FailedJobRowView: View {
    let job: FailedJob
    let onRetry: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "xmark.octagon.fill")
                .foregroundStyle(.red)
            VStack(alignment: .leading, spacing: 4) {
                Text(job.sessionTitle ?? "Job \(job.jobId.prefix(8))")
                    .font(.subheadline.weight(.medium))
                if let err = job.errorText, !err.isEmpty {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
            Spacer()
            Button("Retry", action: onRetry)
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
        }
        .padding(.vertical, 4)
    }
}

private struct FlowChipLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? 320
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x + size.width > maxWidth && x > 0 {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: maxWidth, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x + size.width > bounds.maxX && x > bounds.minX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}
