import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Precomputed Timeline Row Models (Zero Parsing or Regex in View.body)

enum ConversationTimelineItem: Identifiable {
    case event(SessionEvent)
    case toolGroup(id: String, calls: [PairedToolCall])
    case subagentOverview(id: String, lanes: [SubagentLaneViewModel])

    var id: String {
        switch self {
        case .event(let ev): return "ev-\(ev.id)"
        case .toolGroup(let id, _): return id
        case .subagentOverview(let id, _): return id
        }
    }
}

enum ConversationTimelineBuilder {
    static func buildItems(
        from events: [SessionEvent],
        summaries: [SubagentSummaryRecord] = [],
        idPrefix: String = "",
        approvalResolutions: [String: SessionEvent] = [:],
        decisionResolutions: [String: SessionEvent] = [:]
    ) -> [ConversationTimelineItem] {
        var approvalReqIdsInSlice = Set<String>()
        var decisionReqIdsInSlice = Set<String>()
        for ev in events where ev.payload["superseded"]?.boolValue != true {
            if ev.kind == "approval_req",
               let apprId = ev.payload["approvalId"]?.stringValue ?? ev.payload["id"]?.stringValue,
               !apprId.isEmpty {
                approvalReqIdsInSlice.insert(apprId)
            } else if ev.kind == "decision_requested",
                      let decId = ev.payload["decisionId"]?.stringValue ?? ev.payload["id"]?.stringValue,
                      !decId.isEmpty {
                decisionReqIdsInSlice.insert(decId)
            }
        }

        let lanesByTurn = SubagentTimelineParser.buildLanesByTurn(events: events, summaries: summaries)
        var emittedSubagentTurns: Set<Int> = []
        var currentTurnIndex: Int? = nil

        var result: [ConversationTimelineItem] = []
        var activeToolOrder: [String] = []
        var activeToolMap: [String: PairedToolCall] = [:]
        var groupLastSeq: Int? = nil

        func flushToolGroup() {
            guard !activeToolOrder.isEmpty else { return }
            let calls = activeToolOrder.compactMap { activeToolMap[$0] }
            result.append(.toolGroup(id: "\(idPrefix)tools-end-\(groupLastSeq ?? 0)", calls: calls))
            activeToolOrder.removeAll()
            activeToolMap.removeAll()
            groupLastSeq = nil
        }

        func emitSubagentsIfNeeded(for turnIndex: Int) {
            guard !emittedSubagentTurns.contains(turnIndex),
                  let lanes = lanesByTurn[turnIndex],
                  !lanes.isEmpty else { return }
            emittedSubagentTurns.insert(turnIndex)
            result.append(.subagentOverview(id: "\(idPrefix)subagents-turn-\(turnIndex)", lanes: lanes))
        }

        for ev in events {
            if ev.payload["superseded"]?.boolValue == true {
                continue
            }

            if let prevTurn = currentTurnIndex, ev.turnIndex != prevTurn {
                flushToolGroup()
                emitSubagentsIfNeeded(for: prevTurn)
            }
            currentTurnIndex = ev.turnIndex

            if SubagentTimelineParser.isSubagentInternalEvent(ev) {
                continue
            }

            if ev.isToolEvent {
                groupLastSeq = max(groupLastSeq ?? ev.seq, ev.seq)
                let callId = ev.payload["toolCallId"]?.stringValue ?? ev.payload["callId"]?.stringValue
                let name = ev.payload["name"]?.stringValue ?? ev.payload["toolName"]?.stringValue ?? "tool"
                let key = callId ?? "\(name)-\(ev.seq)"

                if ev.kind == "tool_start" || ev.kind == "tool_call" {
                    let inputVal = ev.payload["arguments"] ?? ev.payload["input"] ?? ev.payload["args"]
                    let summary = ev.payload["summary"]?.stringValue
                        ?? ev.payload["command"]?.stringValue
                        ?? inputVal?["toolSummary"]?.stringValue
                        ?? inputVal?["command"]?.stringValue
                        ?? inputVal?["CommandLine"]?.stringValue
                        ?? inputVal?["path"]?.stringValue
                        ?? inputVal?["file_path"]?.stringValue
                        ?? inputVal?["query"]?.stringValue
                        ?? inputVal?["url"]?.stringValue
                    let call = PairedToolCall(
                        id: key,
                        toolCallId: callId,
                        name: name,
                        summary: summary,
                        rawArguments: inputVal,
                        rawOutput: nil,
                        durationMs: nil,
                        isRunning: true,
                        isError: false
                    )
                    if activeToolMap[key] == nil { activeToolOrder.append(key) }
                    activeToolMap[key] = call
                } else {
                    let targetKey: String
                    if let callId, activeToolMap[callId] != nil {
                        targetKey = callId
                    } else if let matchKey = activeToolOrder.last(where: { activeToolMap[$0]?.name == name && activeToolMap[$0]?.isRunning == true }) {
                        targetKey = matchKey
                    } else {
                        targetKey = key
                    }
                    let existing = activeToolMap[targetKey]
                    let rawOut = ev.payload["output"] ?? ev.payload["result"] ?? ev.payload["error"]
                    let isErr = (ev.payload["ok"]?.boolValue == false)
                        || (ev.payload["isError"]?.boolValue == true)
                        || (ev.payload["error"]?.stringValue != nil)
                    let updated = PairedToolCall(
                        id: targetKey,
                        toolCallId: callId ?? existing?.toolCallId,
                        name: existing?.name ?? name,
                        summary: existing?.summary ?? ev.payload["summary"]?.stringValue,
                        rawArguments: existing?.rawArguments,
                        rawOutput: rawOut,
                        durationMs: ev.payload["durationMs"]?.intValue,
                        isRunning: false,
                        isError: isErr
                    )
                    if activeToolMap[targetKey] == nil { activeToolOrder.append(targetKey) }
                    activeToolMap[targetKey] = updated
                }
            } else if ev.isConversationalVisible || ev.kind == "decision_dismissed" {
                if ev.kind == "approval_res",
                   let apprId = ev.payload["approvalId"]?.stringValue ?? ev.payload["id"]?.stringValue,
                   approvalReqIdsInSlice.contains(apprId),
                   approvalResolutions[apprId] != nil {
                    continue
                }
                if (ev.kind == "decision_answered" || ev.kind == "decision_dismissed"),
                   let decId = ev.payload["decisionId"]?.stringValue ?? ev.payload["id"]?.stringValue,
                   decisionReqIdsInSlice.contains(decId),
                   decisionResolutions[decId] != nil {
                    continue
                }

                flushToolGroup()
                if ev.kind == "assistant_final" {
                    emitSubagentsIfNeeded(for: ev.turnIndex)
                }
                result.append(.event(ev))
            }
        }
        flushToolGroup()
        if let lastTurn = currentTurnIndex {
            emitSubagentsIfNeeded(for: lastTurn)
        }
        for turnIdx in lanesByTurn.keys.sorted() where !emittedSubagentTurns.contains(turnIdx) {
            emitSubagentsIfNeeded(for: turnIdx)
        }
        return result
    }
}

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
    let hasErroredTools: Bool
    let stopReason: String?

    init(
        rawText: String,
        displayMarkdown: String,
        quickReplyOptions: [String],
        embeddedThinking: String?,
        showEmbeddedThinking: Bool,
        policyRejections: [JSONValue],
        hasErroredTools: Bool = false,
        stopReason: String? = nil
    ) {
        self.rawText = rawText
        self.displayMarkdown = displayMarkdown
        self.quickReplyOptions = quickReplyOptions
        self.embeddedThinking = embeddedThinking
        self.showEmbeddedThinking = showEmbeddedThinking
        self.policyRejections = policyRejections
        self.hasErroredTools = hasErroredTools
        self.stopReason = stopReason
    }
}

struct PrecomputedUserRowData: Equatable {
    let rawText: String
    let systemEnvelope: SystemTurnEnvelope?
    let parsedUserMessage: ParsedUserMessage?
    let imageArtifacts: [ArtifactRef]
    let videoArtifacts: [ArtifactRef]
    let fileArtifacts: [ArtifactRef]

    init(
        rawText: String,
        systemEnvelope: SystemTurnEnvelope?,
        parsedUserMessage: ParsedUserMessage?,
        imageArtifacts: [ArtifactRef],
        videoArtifacts: [ArtifactRef] = [],
        fileArtifacts: [ArtifactRef] = []
    ) {
        self.rawText = rawText
        self.systemEnvelope = systemEnvelope
        self.parsedUserMessage = parsedUserMessage
        self.imageArtifacts = imageArtifacts
        self.videoArtifacts = videoArtifacts
        self.fileArtifacts = fileArtifacts
    }

    /// Single source of truth for building user / synthetic system-envelope row data
    /// shared by both main `ConversationDetailView` and `SideChatSheetView`.
    static func build(
        for event: SessionEvent,
        sessionSource: String? = nil,
        isDelegationSession: Bool
    ) -> PrecomputedUserRowData {
        let rawText = event.textContent ?? ""
        let envelope: SystemTurnEnvelope? = (event.kind == "user_msg" && !rawText.isEmpty)
            ? SystemTurnEnvelopeParser.parse(rawText)
            : nil
        let isFirstDelegationTurn = isDelegationSession && event.kind == "user_msg" && event.turnIndex <= 1
        let parsedUser: ParsedUserMessage? = (envelope == nil)
            ? ChannelMessageParser.parse(
                rawText,
                sessionSource: event.payload["source"]?.stringValue ?? sessionSource,
                isDelegationSession: isFirstDelegationTurn
            )
            : nil
        let partitioned = event.artifacts.partitioned()
        return PrecomputedUserRowData(
            rawText: rawText,
            systemEnvelope: envelope,
            parsedUserMessage: parsedUser,
            imageArtifacts: partitioned.images,
            videoArtifacts: partitioned.videos,
            fileArtifacts: partitioned.files
        )
    }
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

    private var hasActiveStreamContent: Bool {
        !liveStream.streamingThinking.isEmpty || !liveStream.streamingText.isEmpty
    }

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
        .padding(.vertical, hasActiveStreamContent ? 7 : 0)
        .onChange(of: liveStream.streamingText) { _, newText in
            scrollController.isStreamingActive = !newText.isEmpty || !liveStream.streamingThinking.isEmpty
            if !newText.isEmpty {
                scrollController.requestScrollToBottomIfPinned(animated: false)
            }
        }
        .onChange(of: liveStream.streamingThinking) { _, newThinking in
            scrollController.isStreamingActive = !newThinking.isEmpty || !liveStream.streamingText.isEmpty
            if !newThinking.isEmpty {
                scrollController.requestScrollToBottomIfPinned(animated: false)
            }
        }
        .onAppear {
            scrollController.isStreamingActive = !liveStream.streamingText.isEmpty || !liveStream.streamingThinking.isEmpty
        }
        .onDisappear {
            scrollController.isStreamingActive = false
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
    var activeFindQuery: String = ""
    let isSessionReadOnly: Bool
    var isSessionIdle: Bool = true
    var isRetryingEmptyTurn: Bool = false
    var density: MarkdownDensity = .regular
    var showHeader: Bool = true
    var sidechatInsertAction: (() -> Void)? = nil
    var useSidechatCompactFooter: Bool = false
    var onRetryEmptyTurn: (() -> Void)? = nil
    let onSendQuickReply: (String) -> Void
    let onSelectText: () -> Void
    let onShareReply: () -> Void
    let onCopyFullTranscript: () -> Void
    let onShareFullTranscript: () -> Void

    @State private var isSendingQuickReply = false
    @State private var didCopyCompact = false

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
            && lhs.activeFindQuery == rhs.activeFindQuery
            && lhs.isSessionReadOnly == rhs.isSessionReadOnly
            && lhs.isSessionIdle == rhs.isSessionIdle
            && lhs.isRetryingEmptyTurn == rhs.isRetryingEmptyTurn
            && lhs.density == rhs.density
            && lhs.showHeader == rhs.showHeader
            && lhs.useSidechatCompactFooter == rhs.useSidechatCompactFooter
    }

    var body: some View {
        let diagnostic = TurnEmptyDiagnostics.resolve(
            displayMarkdown: precomputed.displayMarkdown,
            artifactsCount: event.artifacts.count,
            policyRejectionsCount: precomputed.policyRejections.count,
            hasErroredTools: precomputed.hasErroredTools,
            stopReason: precomputed.stopReason
        )
        let hasVisibleText = diagnostic.hasVisibleText

        VStack(alignment: .leading, spacing: 8) {
            if showHeader {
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
            }

            if precomputed.showEmbeddedThinking, let thinking = precomputed.embeddedThinking {
                ThinkingDisclosureCard(text: thinking, isLive: false, initiallyExpanded: false)
            }

            if hasVisibleText || !event.artifacts.isEmpty {
                MarkdownContentView(
                    text: hasVisibleText ? precomputed.displayMarkdown : "",
                    artifacts: event.artifacts,
                    store: store,
                    density: density,
                    highlightQuery: isFindMatch ? activeFindQuery : "",
                    blockAnchorPrefix: isFindMatch ? "ev-\(event.id)-blk-" : nil
                )
                .equatable()
            } else if let emptyKind = diagnostic.kind {
                AssistantEmptyTurnDiagnosticCard(
                    eventId: event.id,
                    kind: emptyKind,
                    policyRejections: precomputed.policyRejections,
                    stopReason: diagnostic.stopReason,
                    showRetryButton: !isSessionReadOnly
                        && onRetryEmptyTurn != nil
                        && (isSessionIdle || isRetryingEmptyTurn),
                    isRetrying: isRetryingEmptyTurn,
                    isRetryDisabled: !isSessionIdle || isRetryingEmptyTurn,
                    onRetry: onRetryEmptyTurn
                )
            }

            if !diagnostic.isEmptyTurn && !precomputed.policyRejections.isEmpty {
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

            if hasVisibleText {
                if useSidechatCompactFooter {
                    Divider().overlay(NousTheme.hairline)
                    HStack(spacing: 8) {
                        if let sidechatInsertAction {
                            Button {
                                Haptics.medium()
                                sidechatInsertAction()
                            } label: {
                                Label(
                                    L10n.t("Insert into Main Composer", "插入主会话输入框"),
                                    systemImage: "arrow.turn.up.left"
                                )
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(NousTheme.accentSoft, in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("sidechat-insert-main-button")
                        }

                        Spacer()

                        Button {
                            #if canImport(UIKit)
                            UIPasteboard.general.string = TranscriptExporter.sanitizeSecrets(precomputed.rawText)
                            #endif
                            Haptics.light()
                            didCopyCompact = true
                            Task { @MainActor in
                                try? await Task.sleep(for: .seconds(1.5))
                                didCopyCompact = false
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: didCopyCompact ? "checkmark" : "doc.on.doc")
                                    .font(.caption2.weight(.semibold))
                                Text(didCopyCompact ? L10n.t("Copied", "已复制") : L10n.t("Copy", "复制"))
                                    .font(.caption2.weight(.medium))
                            }
                            .foregroundStyle(didCopyCompact ? NousTheme.ok : NousTheme.inkSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Copy reply", "复制回复"))
                        .accessibilityIdentifier("sidechat-copy-reply-\(event.id)")
                    }
                } else {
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
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(useSidechatCompactFooter ? 12 : (isFindMatch || isActiveFindMatch ? 10 : 0))
        .background(
            useSidechatCompactFooter
                ? AnyShapeStyle(NousTheme.cardBackground)
                : ((isFindMatch || isActiveFindMatch)
                    ? AnyShapeStyle(isActiveFindMatch ? NousTheme.accentSoft : NousTheme.warn.opacity(0.06))
                    : AnyShapeStyle(Color.clear)),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(
                    useSidechatCompactFooter
                        ? NousTheme.hairline
                        : (isActiveFindMatch
                            ? NousTheme.accent
                            : (isFindMatch ? NousTheme.warn.opacity(0.5) : Color.clear)),
                    lineWidth: isActiveFindMatch ? 1.5 : 1
                )
        )
    }
}

// MARK: - Empty / Whitespace-Only Assistant Turn Diagnostic Card

struct AssistantEmptyTurnDiagnosticCard: View {
    let eventId: String
    let kind: TurnEmptyDiagnosticKind
    let policyRejections: [JSONValue]
    let stopReason: String?
    let showRetryButton: Bool
    let isRetrying: Bool
    let isRetryDisabled: Bool
    let onRetry: (() -> Void)?

    @State private var isTriggeringRetry = false

    private var isWarning: Bool {
        kind == .policyRejection || kind == .toolError
    }

    private var iconName: String {
        switch kind {
        case .policyRejection:
            return "shield.lefthalf.filled.trianglebadge.exclamationmark"
        case .toolError:
            return "exclamationmark.triangle.fill"
        case .empty:
            return "info.circle"
        }
    }

    private var accentColor: Color {
        isWarning ? NousTheme.warn : NousTheme.inkSecondary
    }

    private var titleText: String {
        switch kind {
        case .policyRejection:
            return L10n.t(
                "Blocked by safety policy — turn ended without a visible reply",
                "触发安全策略拦截，本轮提前结束且未返回正文回复"
            )
        case .toolError:
            return L10n.t(
                "Turn ended after tool errors without a visible reply",
                "本轮因工具执行报错提前结束，未返回正文回复"
            )
        case .empty:
            return L10n.t(
                "This turn ended without a visible reply",
                "本轮执行已结束，未返回正文内容"
            )
        }
    }

    private var hintText: String? {
        switch kind {
        case .policyRejection:
            return L10n.t(
                "Expand the tool details above to inspect what was blocked, or adjust permissions and tap Retry.",
                "你可以展开上方工具执行记录排查详情，或在调整指令与目录权限后点击「重试」。"
            )
        case .toolError:
            return L10n.t(
                "Expand the tool details above to view the error output, or tap Retry to run again.",
                "你可以展开上方工具详情查看报错输出，或点击「重试」重新执行。"
            )
        case .empty:
            return nil
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 7) {
                Image(systemName: iconName)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(accentColor)
                    .padding(.top, 1)

                VStack(alignment: .leading, spacing: 4) {
                    Text(titleText)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(isWarning ? NousTheme.warn : NousTheme.inkPrimary)
                        .fixedSize(horizontal: false, vertical: true)

                    if let stopReason, !stopReason.isEmpty {
                        Text(stopReason)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkTertiary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 5, style: .continuous)
                                    .strokeBorder(NousTheme.hairline, lineWidth: 1)
                            )
                            .accessibilityIdentifier("assistant-empty-stop-reason-\(eventId)")
                    }
                }

                Spacer(minLength: 0)
            }

            if kind == .policyRejection && !policyRejections.isEmpty {
                PolicyRejectionDiagnosticPill(rejections: policyRejections)
            }

            if let hint = hintText {
                Text(hint)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if showRetryButton, let onRetry {
                HStack {
                    Spacer(minLength: 0)
                    Button {
                        guard !isTriggeringRetry && !isRetrying && !isRetryDisabled else { return }
                        Haptics.medium()
                        isTriggeringRetry = true
                        onRetry()
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(400))
                            isTriggeringRetry = false
                        }
                    } label: {
                        HStack(spacing: 5) {
                            if isRetrying || isTriggeringRetry {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(isWarning ? NousTheme.warn : NousTheme.accent)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption.weight(.semibold))
                            }
                            Text(L10n.t("Retry", "重试"))
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(isWarning ? NousTheme.warn : NousTheme.accent)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(
                            (isWarning ? NousTheme.warn : NousTheme.accent).opacity(0.12),
                            in: Capsule()
                        )
                        .overlay(
                            Capsule()
                                .strokeBorder(
                                    (isWarning ? NousTheme.warn : NousTheme.accent).opacity(0.32),
                                    lineWidth: 1
                                )
                        )
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .disabled(isTriggeringRetry || isRetrying || isRetryDisabled)
                    .accessibilityIdentifier("assistant-empty-retry-button-\(eventId)")
                }
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .calmCard(
            cornerRadius: 12,
            fill: isWarning ? NousTheme.warn.opacity(0.08) : NousTheme.surfaceElevated,
            border: isWarning ? NousTheme.warn.opacity(0.28) : NousTheme.hairline
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("assistant-empty-diagnostic-card-\(eventId)")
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
    var compact: Bool = false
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
            && lhs.compact == rhs.compact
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
                    videoArtifacts: precomputed.videoArtifacts,
                    fileArtifacts: precomputed.fileArtifacts,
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
                                .accessibilityIdentifier(compact ? "sidechat-user-image-strip-\(event.id)" : "user-image-strip-\(event.id)")
                            }
                            if !precomputed.videoArtifacts.isEmpty {
                                VideoAttachmentStrip(artifacts: precomputed.videoArtifacts, store: store) { tapped in
                                    onTapArtifact(tapped)
                                }
                                .accessibilityIdentifier(compact ? "sidechat-user-video-strip-\(event.id)" : "user-video-strip-\(event.id)")
                            }
                            if !precomputed.fileArtifacts.isEmpty {
                                VStack(alignment: .trailing, spacing: 5) {
                                    ForEach(precomputed.fileArtifacts) { fileRef in
                                        HStack(spacing: 6) {
                                            Image(systemName: "doc.fill")
                                                .font(.caption)
                                                .foregroundStyle(NousTheme.accent)
                                            Text(fileRef.filename ?? fileRef.artifactId)
                                                .font(.caption.weight(.medium))
                                                .foregroundStyle(NousTheme.inkPrimary)
                                                .lineLimit(1)
                                            if fileRef.byteSize > 0 {
                                                Text(ByteCountFormatter.string(fromByteCount: Int64(fileRef.byteSize), countStyle: .file))
                                                    .font(.caption2.monospacedDigit())
                                                    .foregroundStyle(NousTheme.inkTertiary)
                                            }
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                .strokeBorder(NousTheme.hairline, lineWidth: 1)
                                        )
                                    }
                                }
                                .accessibilityIdentifier(compact ? "sidechat-user-file-chips-\(event.id)" : "user-file-chips-\(event.id)")
                            }
                            if !parsed.body.isEmpty {
                                if isFindMatch && !activeFindQuery.isEmpty {
                                    highlightedFindText(parsed.body, query: activeFindQuery)
                                        .font(compact ? .subheadline : .body)
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .fixedSize(horizontal: false, vertical: true)
                                } else if parsed.hasMarkdownSyntax {
                                    MarkdownContentView(text: parsed.body, store: store, density: .compact)
                                        .equatable()
                                } else {
                                    Text(parsed.body)
                                        .font(compact ? .subheadline : .body)
                                        .foregroundStyle(NousTheme.inkPrimary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .padding(.horizontal, compact ? 13 : 14)
                        .padding(.vertical, compact ? 9 : 10)
                        .background(
                            isActiveFindMatch ? NousTheme.accentSoft : NousTheme.surfaceElevated,
                            in: RoundedRectangle(cornerRadius: compact ? 15 : NousTheme.radiusBubble, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: compact ? 15 : NousTheme.radiusBubble, style: .continuous)
                                .strokeBorder(
                                    isActiveFindMatch
                                        ? NousTheme.accent
                                        : (isFindMatch ? NousTheme.warn.opacity(0.65) : NousTheme.hairline),
                                    lineWidth: isActiveFindMatch ? 1.8 : 1
                                )
                        )

                        if !compact && (!copyText.isEmpty || event.turnIndex > 0) {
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

// MARK: - Shared Error & Interrupted Partial Text Row (Main Conversation + SideChat)

struct ConversationErrorRowView: View {
    let event: SessionEvent
    let preservedPartial: String?
    let store: MultiHubStore
    var isActiveFindMatch: Bool = false
    var isRetrying: Bool = false
    var isRetryDisabled: Bool = false
    var retryAccessibilityId: String? = nil
    var onRetry: (() -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let partial = preservedPartial, !partial.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(NousTheme.warn)
                        Text(L10n.t("Partial output before error", "异常中断前已输出内容（部分回复）"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.warn)
                        Spacer()
                        Button {
                            #if canImport(UIKit)
                            UIPasteboard.general.string = TranscriptExporter.sanitizeSecrets(partial)
                            #endif
                            Haptics.light()
                        } label: {
                            Label(L10n.t("Copy", "复制"), systemImage: "doc.on.doc")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("copy-partial-text-button")
                    }

                    MarkdownContentView(text: partial, store: store, density: .compact)
                        .equatable()
                }
                .padding(11)
                .frame(maxWidth: .infinity, alignment: .leading)
                .calmCard(
                    cornerRadius: 12,
                    fill: NousTheme.warn.opacity(0.06),
                    border: NousTheme.warn.opacity(0.28)
                )
                .accessibilityIdentifier("error-partial-text-card")
            }

            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(NousTheme.danger)
                    Text(event.textContent ?? L10n.t("Turn error", "执行异常"))
                        .font(.footnote)
                        .foregroundStyle(NousTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let onRetry {
                    HStack {
                        Spacer()
                        Button {
                            guard !isRetrying else { return }
                            Haptics.medium()
                            onRetry()
                        } label: {
                            HStack(spacing: 5) {
                                if isRetrying {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .tint(NousTheme.danger)
                                } else {
                                    Image(systemName: "arrow.clockwise")
                                        .font(.caption.weight(.semibold))
                                }
                                Text(L10n.t("Retry Last Turn", "重试上一轮"))
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(NousTheme.danger)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(NousTheme.danger.opacity(0.12), in: Capsule())
                            .overlay(
                                Capsule()
                                    .strokeBorder(NousTheme.danger.opacity(0.32), lineWidth: 1)
                            )
                        }
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(isRetrying || isRetryDisabled)
                        .accessibilityIdentifier(retryAccessibilityId ?? "retry-failed-turn-button")
                    }
                }
            }
            .padding(11)
            .frame(maxWidth: .infinity, alignment: .leading)
            .calmCard(
                cornerRadius: 12,
                fill: NousTheme.danger.opacity(0.08),
                border: isActiveFindMatch ? NousTheme.accent : NousTheme.danger.opacity(0.28)
            )
        }
    }
}

// MARK: - Shared Compact System Pills (Main Conversation + SideChat)

struct ConversationCompactSystemPillView: View {
    let icon: String
    let tint: Color
    let title: String
    let detail: String?

    var body: some View {
        HStack(alignment: .center, spacing: 7) {
            Image(systemName: icon)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
                .fixedSize(horizontal: true, vertical: false)
            if let detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .calmCard(cornerRadius: 10, fill: tint.opacity(0.07), border: tint.opacity(0.20))
    }
}

struct ConversationCancelledRowView: View {
    let event: SessionEvent

    var body: some View {
        let reason = event.payload["reason"]?.stringValue ?? event.payload["message"]?.stringValue
        ConversationCompactSystemPillView(
            icon: "stop.circle",
            tint: NousTheme.inkSecondary,
            title: L10n.t("Turn Cancelled", "本轮已中止"),
            detail: reason
        )
    }
}

struct ConversationModelSwitchRowView: View {
    let event: SessionEvent

    var body: some View {
        let model = event.payload["model"]?.stringValue ?? ""
        let toProvider = event.payload["toProvider"]?.stringValue
        let effort = event.payload["effort"]?.stringValue
        let parts = [
            model.isEmpty ? nil : model,
            (toProvider?.isEmpty == false) ? toProvider : nil,
            (effort?.isEmpty == false) ? L10n.effortLevel(effort!) : nil,
        ].compactMap { $0 }

        ConversationCompactSystemPillView(
            icon: "cpu",
            tint: NousTheme.accent,
            title: L10n.t("Model Switched", "已切换模型"),
            detail: parts.isEmpty ? nil : parts.joined(separator: " · ")
        )
    }
}

struct ConversationProviderFailoverRowView: View {
    let event: SessionEvent

    var body: some View {
        let fromProv = event.payload["fromProvider"]?.stringValue
        let toProv = event.payload["toProvider"]?.stringValue
        let toModel = event.payload["toModel"]?.stringValue
        let reason = event.payload["reason"]?.stringValue
            ?? event.payload["errorMessage"]?.stringValue
            ?? event.payload["message"]?.stringValue
        let route: String = {
            if let fromProv, let toProv {
                return "\(fromProv) → \(toProv)\(toModel.map { " (\($0))" } ?? "")"
            }
            return toProv ?? toModel ?? ""
        }()
        let detail = [route, reason].compactMap { s -> String? in
            guard let s, !s.isEmpty else { return nil }
            return s
        }.joined(separator: " · ")

        ConversationCompactSystemPillView(
            icon: "arrow.triangle.swap",
            tint: NousTheme.warn,
            title: L10n.t("Provider Failover", "模型通道自动切换"),
            detail: detail.isEmpty ? nil : detail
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
        .frame(height: 28)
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
        .frame(height: 28)
        .padding(.trailing, 2)
    }
}
