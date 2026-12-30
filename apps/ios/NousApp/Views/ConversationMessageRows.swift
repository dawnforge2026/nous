import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Precomputed Timeline Row Models (Zero Parsing or Regex in View.body)

struct PairedToolCall: Identifiable, Equatable {
    let id: String
    let toolCallId: String?
    let name: String
    let summary: String?
    let rawArguments: JSONValue?
    let rawOutput: JSONValue?
    let durationMs: Int?
    let isRunning: Bool
    let isError: Bool
}

struct PrecomputedAssistantRowData: Equatable {
    let rawText: String
    let displayMarkdown: String
    let quickReplyOptions: [String]
    let embeddedThinking: String?
    let showEmbeddedThinking: Bool
    let policyRejections: [JSONValue]
}

struct PrecomputedUserRowData: Equatable {
    let rawText: String
    let systemEnvelope: SystemTurnEnvelope?
    let parsedUserMessage: ParsedUserMessage?
    let imageArtifacts: [ArtifactRef]
}

// MARK: - Assistant Header & Isolated 120fps Streaming Tail View

struct AssistantMessageHeaderView: View, Equatable {
    let botName: String
    let botSeed: String
    let modelLabel: String?

    var body: some View {
        HStack(spacing: 7) {
            BotMonogramAvatar(name: botName, seed: botSeed, size: 22)
            Text(botName)
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)
            if let modelLabel, !modelLabel.isEmpty {
                Text(modelLabel)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NousTheme.inkTertiary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
    }
}

/// Isolated child view observing ONLY `StreamingActivityStore` so 20Hz live deltas NEVER
/// re-evaluate historical `ForEach` rows or mutate `@State` on `ConversationDetailView`.
struct StreamingTailView: View {
    let liveStream: StreamingActivityStore
    let store: MultiHubStore
    let scrollController: ConversationScrollController
    let botName: String
    let botSeed: String
    let modelLabel: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !liveStream.streamingThinking.isEmpty {
                ThinkingDisclosureCard(
                    text: liveStream.streamingThinking,
                    isLive: true,
                    initiallyExpanded: true
                )
                .id("streaming-thinking")
            }

            if !liveStream.streamingText.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    AssistantMessageHeaderView(
                        botName: botName,
                        botSeed: botSeed,
                        modelLabel: modelLabel
                    )
                    .equatable()
                    MarkdownContentView(
                        text: liveStream.streamingText,
                        artifacts: [],
                        store: store,
                        isStreaming: true
                    )
                    .equatable()
                }
                .id("streaming-tail")
            }
        }
        .onChange(of: liveStream.streamingText) { _, newText in
            if !newText.isEmpty {
                scrollController.requestScrollToBottomIfPinned(animated: false)
            }
        }
        .onChange(of: liveStream.streamingThinking) { _, newThinking in
            if !newThinking.isEmpty {
                scrollController.requestScrollToBottomIfPinned(animated: false)
            }
        }
    }
}

// MARK: - Equatable Assistant Message Row (Precomputed Directives + Deferred Secret Sanitization)

struct AssistantMessageRowView: View, Equatable {
    let event: SessionEvent
    let precomputed: PrecomputedAssistantRowData
    let store: MultiHubStore
    let botName: String
    let botSeed: String
    let modelLabel: String?
    let matchIndex: Int?
    let totalFindMatches: Int
    let isFindMatch: Bool
    let isActiveFindMatch: Bool
    let isSessionReadOnly: Bool
    let onSendQuickReply: (String) -> Void
    let onSelectText: () -> Void
    let onShareReply: () -> Void
    let onCopyFullTranscript: () -> Void
    let onShareFullTranscript: () -> Void

    @State private var isSendingQuickReply = false

    nonisolated static func == (lhs: AssistantMessageRowView, rhs: AssistantMessageRowView) -> Bool {
        lhs.event.id == rhs.event.id
            && lhs.event.artifacts == rhs.event.artifacts
            && lhs.precomputed == rhs.precomputed
            && lhs.botName == rhs.botName
            && lhs.botSeed == rhs.botSeed
            && lhs.modelLabel == rhs.modelLabel
            && lhs.matchIndex == rhs.matchIndex
            && lhs.totalFindMatches == rhs.totalFindMatches
            && lhs.isFindMatch == rhs.isFindMatch
            && lhs.isActiveFindMatch == rhs.isActiveFindMatch
            && lhs.isSessionReadOnly == rhs.isSessionReadOnly
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                AssistantMessageHeaderView(
                    botName: botName,
                    botSeed: botSeed,
                    modelLabel: modelLabel
                )
                .equatable()

                if let idx = matchIndex {
                    Text("\(idx + 1)/\(totalFindMatches)")
                        .font(.caption2.monospacedDigit().weight(.bold))
                        .foregroundStyle(isActiveFindMatch ? NousTheme.primaryButtonFg : NousTheme.warn)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            isActiveFindMatch ? NousTheme.primaryButtonBg : NousTheme.warn.opacity(0.15),
                            in: Capsule()
                        )
                }
            }

            if precomputed.showEmbeddedThinking, let thinking = precomputed.embeddedThinking {
                ThinkingDisclosureCard(text: thinking, isLive: false, initiallyExpanded: false)
            }

            if !precomputed.displayMarkdown.isEmpty || !event.artifacts.isEmpty {
                MarkdownContentView(text: precomputed.displayMarkdown, artifacts: event.artifacts, store: store)
                    .equatable()
            }

            if !precomputed.policyRejections.isEmpty {
                PolicyRejectionDiagnosticPill(rejections: precomputed.policyRejections)
            }

            if !precomputed.quickReplyOptions.isEmpty && !isSessionReadOnly {
                FlowPillLayout(spacing: 6) {
                    ForEach(precomputed.quickReplyOptions, id: \.self) { option in
                        Button {
                            guard !isSendingQuickReply else { return }
                            Haptics.medium()
                            isSendingQuickReply = true
                            onSendQuickReply(option)
                            Task { @MainActor in
                                try? await Task.sleep(for: .milliseconds(350))
                                isSendingQuickReply = false
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Text(option)
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(2)
                                Image(systemName: "arrow.up.right")
                                    .font(.caption2.weight(.bold))
                            }
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 7)
                            .background(NousTheme.accentSoft, in: Capsule())
                            .overlay(
                                Capsule()
                                    .strokeBorder(NousTheme.accent.opacity(0.28), lineWidth: 1)
                            )
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(isSendingQuickReply)
                    }
                }
                .padding(.top, 2)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("conversation-quick-replies")
            }

            if !precomputed.rawText.isEmpty {
                AssistantMessageFooterActions(
                    eventId: event.id,
                    rawReply: precomputed.rawText,
                    onSelectText: onSelectText,
                    onShareReply: onShareReply,
                    onCopyFullTranscript: onCopyFullTranscript,
                    onShareFullTranscript: onShareFullTranscript
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(isFindMatch || isActiveFindMatch ? 10 : 0)
        .background(
            (isFindMatch || isActiveFindMatch)
                ? AnyShapeStyle(isActiveFindMatch ? NousTheme.accentSoft : NousTheme.warn.opacity(0.06))
                : AnyShapeStyle(Color.clear),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(
                    isActiveFindMatch
                        ? NousTheme.accent
                        : (isFindMatch ? NousTheme.warn.opacity(0.5) : Color.clear),
                    lineWidth: isActiveFindMatch ? 1.5 : 1
                )
        )
    }
}

// MARK: - Equatable User / System Envelope / Channel Message Row

struct UserMessageRowView: View, Equatable {
    let event: SessionEvent
    let precomputed: PrecomputedUserRowData
    let store: MultiHubStore
    let isFindMatch: Bool
    let isActiveFindMatch: Bool
    let activeFindQuery: String
    let onTapArtifact: (ArtifactRef) -> Void
    let onSelectText: (String) -> Void
    let onRollback: ((Int, String) -> Void)?

    nonisolated static func == (lhs: UserMessageRowView, rhs: UserMessageRowView) -> Bool {
        lhs.event.id == rhs.event.id
            && lhs.event.kind == rhs.event.kind
            && lhs.event.turnIndex == rhs.event.turnIndex
            && lhs.event.createdAt == rhs.event.createdAt
            && lhs.precomputed == rhs.precomputed
            && lhs.isFindMatch == rhs.isFindMatch
            && lhs.isActiveFindMatch == rhs.isActiveFindMatch
            && lhs.activeFindQuery == rhs.activeFindQuery
    }

    var body: some View {
        if let envelope = precomputed.systemEnvelope {
            SystemEventCardView(
                envelope: envelope,
                turnIndex: event.turnIndex,
                createdAtMs: event.createdAt,
                store: store
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(
                        isActiveFindMatch ? NousTheme.accent : (isFindMatch ? NousTheme.warn.opacity(0.6) : Color.clear),
                        lineWidth: isActiveFindMatch ? 1.8 : 1
                    )
            )
        } else if let parsed = precomputed.parsedUserMessage {
            switch parsed.source {
            case .channel, .delegation:
                ChannelOrDelegationMessageCard(
                    eventId: event.id,
                    parsed: parsed,
                    isSteer: event.kind == "user_steer",
                    imageArtifacts: precomputed.imageArtifacts,
                    store: store,
                    isFindMatch: isFindMatch,
                    isActiveFindMatch: isActiveFindMatch,
                    findQuery: activeFindQuery,
                    onTapArtifact: onTapArtifact,
                    onSelectText: {
                        let sourceText = parsed.body.isEmpty ? precomputed.rawText : parsed.body
                        guard !sourceText.isEmpty else { return }
                        onSelectText(sourceText)
                    },
                    onRollback: event.turnIndex > 0 ? {
                        onRollback?(max(0, event.turnIndex - 1), precomputed.rawText)
                    } : nil
                )

            case .human:
                let copyText = parsed.body.isEmpty ? precomputed.rawText : parsed.body
                HStack {
                    Spacer(minLength: 44)
                    VStack(alignment: .trailing, spacing: 5) {
                        if event.kind == "user_steer" {
                            Label(L10n.t("Mid-Turn Steer", "运行中插话"), systemImage: "arrow.triangle.turn.up.right.diamond")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.warn)
                        }

                        VStack(alignment: .leading, spacing: 8) {
                            if !precomputed.imageArtifacts.isEmpty {
                                ArtifactThumbnailStrip(artifacts: precomputed.imageArtifacts, store: store) { tapped in
                                    onTapArtifact(tapped)
                                }
                            }
                            if !parsed.body.isEmpty {
                                if isFindMatch && !activeFindQuery.isEmpty {
                                    highlightedFindText(parsed.body, query: activeFindQuery)
                                        .font(.body)
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .fixedSize(horizontal: false, vertical: true)
                                } else if parsed.hasMarkdownSyntax {
                                    MarkdownContentView(text: parsed.body, store: store, density: .compact)
                                        .equatable()
                                } else {
                                    Text(parsed.body)
                                        .font(.body)
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(
                            isActiveFindMatch ? NousTheme.accentSoft : NousTheme.surfaceElevated,
                            in: RoundedRectangle(cornerRadius: NousTheme.radiusBubble, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: NousTheme.radiusBubble, style: .continuous)
                                .strokeBorder(
                                    isActiveFindMatch
                                        ? NousTheme.accent
                                        : (isFindMatch ? NousTheme.warn.opacity(0.65) : NousTheme.hairline),
                                    lineWidth: isActiveFindMatch ? 1.8 : 1
                                )
                        )

                        if !copyText.isEmpty || event.turnIndex > 0 {
                            UserMessageFooterActions(
                                eventId: event.id,
                                copyText: copyText,
                                onSelectText: copyText.isEmpty ? nil : {
                                    onSelectText(copyText)
                                },
                                onRollback: event.turnIndex > 0 ? {
                                    onRollback?(max(0, event.turnIndex - 1), precomputed.rawText)
                                } : nil
                            )
                        }
                    }
                }
            }
        }
    }

    private func highlightedFindText(_ text: String, query: String) -> Text {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return Text(text)
        }
        var attr = AttributedString(text)
        var searchStart = text.startIndex
        while searchStart < text.endIndex,
              let range = text.range(of: trimmed, options: [.caseInsensitive, .diacriticInsensitive], range: searchStart..<text.endIndex) {
            if let attrRange = Range(range, in: attr) {
                attr[attrRange].backgroundColor = NousTheme.warn.opacity(0.28)
                attr[attrRange].foregroundColor = NousTheme.inkPrimary
                attr[attrRange].font = .body.weight(.semibold)
            }
            searchStart = range.upperBound
        }
        return Text(attr)
    }
}

// MARK: - Equatable Tool Group Row

struct ToolGroupRowView: View, Equatable {
    let calls: [PairedToolCall]
    let initiallyExpanded: Bool
    let onInspect: (PairedToolCall) -> Void

    nonisolated static func == (lhs: ToolGroupRowView, rhs: ToolGroupRowView) -> Bool {
        lhs.calls == rhs.calls && lhs.initiallyExpanded == rhs.initiallyExpanded
    }

    var body: some View {
        GroupedToolTimelineCard(
            calls: calls,
            initiallyExpanded: initiallyExpanded,
            onInspect: onInspect
        )
    }
}

// MARK: - Compact Message Footer Action Bars (Deferred Secret Redaction on Tap Only)

struct AssistantMessageFooterActions: View {
    let eventId: String
    /// Raw reply text — `TranscriptExporter.sanitizeSecrets` is intentionally deferred until the user taps Copy/Share.
    let rawReply: String
    let onSelectText: () -> Void
    let onShareReply: () -> Void
    let onCopyFullTranscript: () -> Void
    let onShareFullTranscript: () -> Void

    @State private var didCopy = false

    var body: some View {
        HStack(spacing: 4) {
            Button {
                Haptics.light()
                #if canImport(UIKit)
                UIPasteboard.general.string = TranscriptExporter.sanitizeSecrets(rawReply)
                #endif
                withAnimation(.easeInOut(duration: 0.16)) {
                    didCopy = true
                }
                Task { @MainActor in
                    try? await Task.sleep(for: .seconds(1.5))
                    withAnimation(.easeInOut(duration: 0.16)) {
                        didCopy = false
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: didCopy ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.semibold))
                    Text(didCopy ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"))
                        .font(.caption2.weight(.medium))
                }
                .foregroundStyle(didCopy ? NousTheme.ok : NousTheme.inkTertiary)
                .padding(.horizontal, 6)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("assistant-action-copy-\(eventId)")

            Button {
                Haptics.light()
                onSelectText()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "text.cursor")
                        .font(.caption2.weight(.semibold))
                    Text(L10n.t("Select Text", "选择文字"))
                        .font(.caption2.weight(.medium))
                }
                .foregroundStyle(NousTheme.inkTertiary)
                .padding(.horizontal, 6)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("assistant-action-select-\(eventId)")

            Menu {
                Button {
                    Haptics.light()
                    onShareReply()
                } label: {
                    Label(L10n.t("Share Reply", "分享回复"), systemImage: "square.and.arrow.up")
                }
                Divider()
                Button {
                    Haptics.light()
                    onCopyFullTranscript()
                } label: {
                    Label(L10n.t("Copy Full Transcript Markdown", "复制全文 Markdown"), systemImage: "doc.text")
                }
                Button {
                    Haptics.light()
                    onShareFullTranscript()
                } label: {
                    Label(L10n.t("Share Full Transcript", "分享全文 Markdown"), systemImage: "square.and.arrow.up.on.square")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.inkTertiary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(L10n.t("More actions", "更多操作"))
            .accessibilityIdentifier("assistant-action-more-\(eventId)")

            Spacer(minLength: 0)
        }
        .padding(.vertical, -6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("assistant-footer-actions-\(eventId)")
    }
}

struct UserMessageFooterActions: View {
    let eventId: String
    let copyText: String
    let onSelectText: (() -> Void)?
    let onRollback: (() -> Void)?

    @State private var didCopy = false

    var body: some View {
        HStack(spacing: 4) {
            if !copyText.isEmpty {
                Button {
                    Haptics.light()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = TranscriptExporter.sanitizeSecrets(copyText)
                    #endif
                    withAnimation(.easeInOut(duration: 0.15)) {
                        didCopy = true
                    }
                    Task { @MainActor in
                        try? await Task.sleep(for: .seconds(1.4))
                        withAnimation(.easeInOut(duration: 0.15)) {
                            didCopy = false
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: didCopy ? "checkmark" : "doc.on.doc")
                            .font(.caption2.weight(.semibold))
                        Text(didCopy ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"))
                            .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(didCopy ? NousTheme.ok : NousTheme.inkTertiary)
                    .padding(.horizontal, 6)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("user-action-copy-\(eventId)")
            }

            if let onSelectText {
                Button {
                    Haptics.light()
                    onSelectText()
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "text.cursor")
                            .font(.caption2.weight(.semibold))
                        Text(L10n.t("Select Text", "选择文字"))
                            .font(.caption2.weight(.medium))
                    }
                    .foregroundStyle(NousTheme.inkTertiary)
                    .padding(.horizontal, 6)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("user-action-select-\(eventId)")
            }

            if let onRollback {
                Menu {
                    Button(role: .destructive) {
                        onRollback()
                    } label: {
                        Label(L10n.t("Edit & Resend (Rollback)", "回滚并重新编辑"), systemImage: "arrow.uturn.backward")
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(L10n.t("More actions", "更多操作"))
                .accessibilityIdentifier("user-action-more-\(eventId)")
            }
        }
        .padding(.vertical, -8)
        .padding(.trailing, 2)
    }
}
