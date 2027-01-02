import ImageIO
import NousCore
import Observation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Composer Bridge & External Action Contracts

enum ConversationComposerExternalAction: Equatable {
    case appendQuoted(id: UUID, text: String)
    case replaceDraft(id: UUID, text: String)
    case dismissFocus(id: UUID)
}

enum ConversationSlashSheetRequest: Equatable {
    case modelSwitcher
    case newSession
    case renameSession
    case sessionDiff
}

/// Reference-type bridge allowing `ConversationDetailView` to push quoted text or rollback drafts
/// into `ConversationComposerView` WITHOUT owning `@State composerText` on the parent view.
@MainActor
@Observable
final class ConversationComposerBridge {
    var pendingAction: ConversationComposerExternalAction? = nil
    @ObservationIgnored var isFocused: Bool = false

    func appendQuotedText(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        pendingAction = .appendQuoted(id: UUID(), text: trimmed)
    }

    func replaceDraft(_ text: String) {
        pendingAction = .replaceDraft(id: UUID(), text: text)
    }

    func dismissFocus() {
        pendingAction = .dismissFocus(id: UUID())
        #if canImport(UIKit)
        UIApplication.shared.sendAction(
            #selector(UIResponder.resignFirstResponder),
            to: nil,
            from: nil,
            for: nil
        )
        #endif
    }

    func clearPendingAction() {
        pendingAction = nil
    }
}

private enum ComposerAttachmentKind: Equatable {
    case image
    case video(durationSeconds: Double?)
    case file
}

private enum ComposerAttachmentUploadState: Equatable {
    case processing
    case uploading
    case uploaded(ArtifactRef)
    case failed(String)
}

private struct PendingComposerAttachment: Identifiable {
    let id: String
    var filename: String
    var mimeType: String
    var byteSize: Int
    var kind: ComposerAttachmentKind
    var thumbnailData: Data?
    #if canImport(UIKit)
    var thumbnail: UIImage?
    #endif
    var retryData: Data?
    var localTempFileURL: URL?
    var state: ComposerAttachmentUploadState

    var uploadedRef: ArtifactRef? {
        if case .uploaded(let ref) = state { return ref }
        return nil
    }

    var isInFlight: Bool {
        switch state {
        case .processing, .uploading: return true
        case .uploaded, .failed: return false
        }
    }
}

private struct DownsampledPhotoPayload: Sendable {
    let uploadData: Data
    let mimeType: String
    let fileExtension: String
    let thumbnailCGImage: CGImage?
    let thumbnailData: Data?
}

// MARK: - Isolated Conversation Composer View (Zero Timeline Re-evaluation While Typing)

/// Owns `@State composerText`, `@FocusState isComposerFocused`, attachment drafts, inline slash
/// suggestions, and Hold-to-Speak voice state in isolation so typing characters NEVER re-evaluates
/// historical timeline rows in `ConversationDetailView`.
struct ConversationComposerView: View {
    @Bindable var store: MultiHubStore
    let sessionId: String
    let session: SessionSummary?
    let bot: BotSummary?
    let bridge: ConversationComposerBridge
    let onFocusChanged: (Bool) -> Void
    let onRequestSlashSheetAction: (ConversationSlashSheetRequest) -> Void
    var onComposerHeightChange: ((CGFloat) -> Void)? = nil

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme

    @State private var composerText: String = ""
    @State private var lastReportedCardHeight: CGFloat = 0
    @State private var pendingAttachments: [PendingComposerAttachment] = []
    @State private var selectedMediaItems: [PhotosPickerItem] = []
    @State private var showPhotoPicker = false
    @State private var showFileImporter = false
    @State private var previewAttachmentArtifact: ArtifactRef? = nil
    @State private var activeUploadCount: Int = 0
    @State private var isSendingTurn = false
    @State private var isQueueActionBusy = false
    @State private var isComposerFocused: Bool = false
    @State private var composerFeedbackToast: String? = nil
    @State private var composerFeedbackIsError: Bool = false
    @State private var composerFeedbackDismissTask: Task<Void, Never>? = nil

    private var hasInFlightAttachment: Bool {
        activeUploadCount > 0 || pendingAttachments.contains(where: \.isInFlight)
    }

    private var uploadedAttachmentRefs: [ArtifactRef] {
        pendingAttachments.compactMap(\.uploadedRef)
    }

    private var isUploadingAttachment: Bool {
        hasInFlightAttachment
    }

    // Slash hub & native commands state
    @State private var showNativeSlashSheet = false
    @State private var initialTemplateForSlashSheet: PromptTemplateSummary? = nil
    @State private var activeNativeCommand: ProviderSlashCommand? = nil
    @State private var pendingSlashSheetAction: ConversationSlashSheetRequest? = nil
    @State private var blockedSlashAlertMessage: String? = nil
    @State private var isSwitchingMode = false
    @State private var isUpdatingPermissionMode = false

    // Voice tap-to-dictate & hold-to-speak state (150ms hold gate + error toast + lifecycle cleanup)
    @State private var voiceDispatcher = VoiceDispatcher()
    @State private var voiceInteraction = ComposerVoiceInteractionStateMachine()
    @State private var voiceLatestDragHeight: Double = 0
    @State private var voiceCaptureStartedAt: Date? = nil
    @State private var voiceHoldDelayTask: Task<Void, Never>? = nil
    @State private var voiceStartGeneration: UInt64 = 0
    @State private var showVoiceConfirmBar = false
    @State private var voiceConfirmText: String = ""
    @State private var voiceErrorToast: String? = nil

    private var isSessionReadOnly: Bool {
        guard let s = session else { return false }
        return s.archived || s.status == "closed"
    }

    private var nativeCapabilities: ProviderNativeCapabilitiesSnapshot? {
        guard let s = session else { return nil }
        return store.nativeCapabilities(for: s)
    }

    private var isPlanMode: Bool {
        nativeCapabilities?.isPlanMode ?? false
    }

    private var isNonOwnerLockedReadOnly: Bool {
        session?.ownerLockedReadonly == true
    }

    private var effectivePermissionMode: SessionPermissionMode {
        session?.effectivePermissionMode(bot: bot) ?? bot?.effectivePermissionMode ?? .fullAccess
    }

    private var isCompacting: Bool {
        store.compactingSessionIds.contains(sessionId)
    }

    private var sessionPendingOfflineMutations: [OfflineQueuedMutation] {
        store.pendingOfflineMutations(for: sessionId)
    }

    private var sessionQueue: SessionQueueState {
        store.sessionQueue(for: sessionId)
    }

    private var hasDraftContent: Bool {
        !composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || activeNativeCommand != nil
            || !pendingAttachments.isEmpty
    }

    private var hasSendableContent: Bool {
        !composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || activeNativeCommand != nil
            || !uploadedAttachmentRefs.isEmpty
    }

    private var activeSlashToken: UnifiedSlashTokenMatch? {
        guard activeNativeCommand == nil else { return nil }
        return UnifiedSlashHubHelper.activeSlashToken(in: composerText)
    }

    private var inlineSlashSuggestions: [UnifiedSlashSuggestion] {
        UnifiedSlashHubHelper.inlineSuggestions(
            composerText: composerText,
            hasActiveNativeCommand: activeNativeCommand != nil,
            capabilities: nativeCapabilities,
            templates: store.promptTemplates,
            limit: 8
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            // Dismissible Composer Feedback Toast (e.g. clipboard empty notice)
            if let feedback = composerFeedbackToast, !feedback.isEmpty {
                composerFeedbackBanner(feedback)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            // Dismissible Voice Error Toast
            if let voiceErr = voiceErrorToast, !voiceErr.isEmpty {
                voiceErrorBanner(voiceErr)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            // Live Voice Recording HUD (Tap-to-Dictate & Hold-to-Speak)
            if voiceInteraction.isActive {
                voiceCaptureHUD
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            // Compact Voice Confirm-Bar
            if showVoiceConfirmBar {
                voiceConfirmBar
            }

            if isSessionReadOnly {
                archivedComposerBanner
            } else {
                composerBar
            }
        }
        .animation(.easeInOut(duration: 0.18), value: voiceErrorToast)
        .animation(.easeInOut(duration: 0.18), value: composerFeedbackToast)
        .animation(.easeInOut(duration: 0.16), value: isComposerFocused)
        .onChange(of: sessionId) { oldId, newId in
            store.setComposerDraft(composerText, for: oldId)
            cleanupAllPendingTempFiles()
            activeNativeCommand = nil
            cancelActiveVoiceHold()
            restoreDraftState(for: newId)
            consumePendingShareHandoffIfNeeded()
        }
        .onChange(of: composerText) { _, newValue in
            store.setComposerDraft(newValue, for: sessionId)
        }
        .onAppear {
            restoreDraftState(for: sessionId)
            consumePendingShareHandoffIfNeeded()
        }
        .onChange(of: store.pendingShareHandoff) { _, _ in
            consumePendingShareHandoffIfNeeded()
        }
        .onChange(of: isComposerFocused) { _, focused in
            bridge.isFocused = focused
            onFocusChanged(focused)
        }
        .onChange(of: bridge.pendingAction) { _, action in
            guard let action else { return }
            switch action {
            case .appendQuoted(_, let quoted):
                if composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    composerText = quoted
                } else {
                    composerText = composerText.trimmingCharacters(in: .newlines) + "\n\n" + quoted
                }
                isComposerFocused = true
            case .replaceDraft(_, let draft):
                composerText = draft
                isComposerFocused = true
            case .dismissFocus:
                isComposerFocused = false
            }
            bridge.clearPendingAction()
        }
        .onChange(of: voiceDispatcher.errorMessage) { _, err in
            guard let err, !err.isEmpty else { return }
            Haptics.error()
            voiceErrorToast = localizedVoiceErrorMessage(err)
            if !voiceDispatcher.isListening && voiceInteraction.isActive {
                voiceInteraction.handleCaptureStartFailed()
                voiceCaptureStartedAt = nil
            }
        }
        .onChange(of: voiceDispatcher.isListening) { wasListening, isNowListening in
            // If an external audio interruption or recognizer error stopped capture while the HUD
            // was still active (not triggered by our own finish/cancel), cleanly exit recording state
            // and preserve any captured transcript in the confirm bar.
            guard wasListening, !isNowListening, voiceInteraction.isActive else { return }
            voiceInteraction.handleCaptureStartFailed()
            voiceCaptureStartedAt = nil
            let spoken = voiceDispatcher.partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
            if !spoken.isEmpty {
                voiceConfirmText = spoken
                showVoiceConfirmBar = true
            }
        }
        .onChange(of: scenePhase) { _, nextPhase in
            // Only cancel when backgrounding or when leaving active while already recording;
            // never abort during `.inactive` caused by iOS Microphone/Speech permission prompts.
            if nextPhase == .background || (nextPhase != .active && voiceDispatcher.isListening) {
                cancelActiveVoiceHold()
            }
        }
        .onDisappear {
            cancelActiveVoiceHold()
            cleanupAllPendingTempFiles()
            composerFeedbackDismissTask?.cancel()
            composerFeedbackDismissTask = nil
        }
        .onChange(of: selectedMediaItems) { _, items in
            guard !items.isEmpty else { return }
            let batch = items
            selectedMediaItems = []
            let targetSessionId = sessionId
            Task {
                for item in batch {
                    await attachPickedMediaItem(item, targetSessionId: targetSessionId)
                }
            }
        }
        .photosPicker(
            isPresented: $showPhotoPicker,
            selection: $selectedMediaItems,
            maxSelectionCount: 5,
            matching: .any(of: [.images, .videos])
        )
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            handleFileImportResult(result)
        }
        .sheet(item: $previewAttachmentArtifact) { artifact in
            if artifact.isVideo {
                VideoLightboxSheet(artifact: artifact, store: store)
            } else {
                ImageLightboxSheet(artifact: artifact, store: store)
            }
        }
        .sheet(isPresented: $showNativeSlashSheet, onDismiss: {
            initialTemplateForSlashSheet = nil
            executePendingSlashSheetAction()
        }) {
            NativeSlashCommandsSheet(
                store: store,
                botId: session?.botId,
                capabilities: nativeCapabilities,
                isRunning: session?.isActiveTurn ?? false,
                isCompacting: isCompacting,
                isSwitchingMode: isSwitchingMode,
                initialTemplate: initialTemplateForSlashSheet,
                onTogglePlanMode: {
                    showNativeSlashSheet = false
                    togglePlanMode()
                },
                onSelectCommand: { cmd in
                    showNativeSlashSheet = false
                    handleNativeSlashCommandSelection(cmd, deferPresentation: true)
                },
                onInsertTemplatePrompt: { rendered in
                    showNativeSlashSheet = false
                    if UnifiedSlashHubHelper.activeSlashToken(in: composerText) != nil {
                        composerText = UnifiedSlashHubHelper.replacingActiveSlashToken(
                            in: composerText,
                            with: rendered
                        )
                    } else {
                        composerText = PromptTemplateInterpolator.insertIntoDraft(
                            existingDraft: composerText,
                            renderedPrompt: rendered
                        )
                    }
                    isComposerFocused = true
                }
            )
        }
        .alert(
            L10n.t("Command Blocked", "命令已拦截"),
            isPresented: Binding(
                get: { blockedSlashAlertMessage != nil },
                set: { if !$0 { blockedSlashAlertMessage = nil } }
            )
        ) {
            Button(L10n.t("OK", "知道了"), role: .cancel) {
                blockedSlashAlertMessage = nil
            }
        } message: {
            if let msg = blockedSlashAlertMessage {
                Text(msg)
            }
        }
    }

    // MARK: - Composer Feedback Banner, Voice Error Toast, Hold-to-Speak HUD & Confirm Bar

    private func composerFeedbackBanner(_ message: String) -> some View {
        let isErr = composerFeedbackIsError
        return HStack(spacing: 8) {
            Image(systemName: isErr ? "exclamationmark.triangle.fill" : "info.circle.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(isErr ? NousTheme.danger : NousTheme.inkSecondary)
            Text(message)
                .font(.caption)
                .foregroundStyle(isErr ? NousTheme.danger : NousTheme.inkPrimary)
                .lineLimit(3)
            Spacer(minLength: 4)
            Button {
                composerFeedbackDismissTask?.cancel()
                composerFeedbackToast = nil
                composerFeedbackIsError = false
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .calmCard(
            cornerRadius: 12,
            fill: isErr ? NousTheme.danger.opacity(0.08) : NousTheme.surfaceElevated,
            border: isErr ? NousTheme.danger.opacity(0.28) : NousTheme.hairline
        )
        .padding(.horizontal, 12)
        .padding(.bottom, 4)
        .accessibilityIdentifier("conversation-composer-feedback-banner")
    }

    private func showComposerFeedback(_ message: String, isError: Bool = false) {
        composerFeedbackDismissTask?.cancel()
        composerFeedbackIsError = isError
        composerFeedbackToast = message
        let durationSeconds: Double = isError ? 6.0 : 2.4
        composerFeedbackDismissTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(durationSeconds))
            guard !Task.isCancelled else { return }
            composerFeedbackToast = nil
            composerFeedbackIsError = false
        }
    }

    private func dismissComposerKeyboard() {
        isComposerFocused = false
        bridge.dismissFocus()
    }

    private func voiceErrorBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "mic.slash.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.danger)
            Text(message)
                .font(.caption)
                .foregroundStyle(NousTheme.danger)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button {
                voiceErrorToast = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NousTheme.inkSecondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .calmCard(cornerRadius: 12, fill: NousTheme.danger.opacity(0.08), border: NousTheme.danger.opacity(0.28))
        .padding(.horizontal, 12)
        .padding(.bottom, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-voice-error-banner")
    }

    private var voiceCaptureHUD: some View {
        let isTapMode = voiceInteraction.isTapDictating
        let isCancelling = voiceInteraction.isCancellingHoldDrag
        let partial = voiceDispatcher.partialTranscript.trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Circle()
                    .fill(isCancelling ? NousTheme.inkTertiary : NousTheme.danger)
                    .frame(width: 9, height: 9)
                Text(
                    isTapMode
                        ? L10n.t("Listening… tap Done when finished", "正在聆听… 说完点击完成")
                        : (isCancelling
                            ? L10n.t("Release to cancel", "松开手指取消录音")
                            : L10n.t("Listening… slide up to cancel", "正在聆听… 上滑取消"))
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(isCancelling ? NousTheme.danger : NousTheme.inkPrimary)
                Spacer()
                if let started = voiceCaptureStartedAt {
                    TimelineView(.periodic(from: .now, by: 0.2)) { ctx in
                        let secs = max(0, Int(ctx.date.timeIntervalSince(started)))
                        Text(String(format: "0:%02d", secs))
                            .font(.caption.monospacedDigit().weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                    }
                }
            }

            if !partial.isEmpty {
                Text(partial)
                    .font(.subheadline)
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            AudioWaveformView(level: voiceDispatcher.audioLevel, isListening: voiceDispatcher.isListening)
                .frame(height: 30)

            if isTapMode {
                HStack(spacing: 10) {
                    Button {
                        let action = voiceInteraction.cancelFromControl()
                        applyVoiceTransitionAction(action)
                    } label: {
                        Label(L10n.t("Cancel", "取消"), systemImage: "xmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(NousTheme.surfaceSubtle, in: Capsule())
                            .frame(minHeight: 34)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityIdentifier("conversation-voice-cancel-button")

                    Spacer(minLength: 4)

                    Button {
                        let action = voiceInteraction.finishFromControl()
                        applyVoiceTransitionAction(action)
                    } label: {
                        Label(
                            store.voiceReleaseToSend
                                ? L10n.t("Done & Send", "完成并发送")
                                : L10n.t("Done", "完成"),
                            systemImage: store.voiceReleaseToSend ? "arrow.up.circle.fill" : "checkmark.circle.fill"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.primaryButtonFg)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                        .background(NousTheme.primaryButtonBg, in: Capsule())
                        .frame(minHeight: 34)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityIdentifier("conversation-voice-done-button")
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .calmCard(
            cornerRadius: 14,
            fill: NousTheme.surface,
            border: isCancelling ? NousTheme.danger.opacity(0.45) : NousTheme.accent.opacity(0.35)
        )
        .padding(.horizontal, 12)
        .padding(.bottom, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-voice-hud")
    }

    private var voiceConfirmBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "waveform")
                .foregroundStyle(NousTheme.accent)
            TextField(L10n.t("Review voice transcript…", "核对语音转写内容…"), text: $voiceConfirmText)
                .textFieldStyle(.roundedBorder)
                .font(.subheadline)
            Button(L10n.t("Send", "发送")) {
                let text = voiceConfirmText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty, !isSendingTurn else { return }
                Haptics.medium()
                isSendingTurn = true
                Task {
                    let ok = await store.sendTurnOrSteer(sessionId: sessionId, text: text)
                    isSendingTurn = false
                    if ok {
                        showVoiceConfirmBar = false
                        voiceConfirmText = ""
                    } else {
                        Haptics.error()
                    }
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(NousTheme.primaryButtonBg)
            .controlSize(.small)
            .disabled(isSendingTurn)

            Button {
                showVoiceConfirmBar = false
                voiceConfirmText = ""
            } label: {
                Image(systemName: "xmark")
                    .foregroundStyle(NousTheme.inkSecondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(NousTheme.accentSoft)
    }

    // MARK: - Archived / Closed Banner & Composer Bar

    private var archivedComposerBanner: some View {
        let isArchived = session?.archived == true
        return HStack(spacing: 10) {
            Image(systemName: isArchived ? "archivebox.fill" : "lock.fill")
                .font(.subheadline)
                .foregroundStyle(NousTheme.inkTertiary)
            Text(
                isArchived
                    ? L10n.t("This session is archived and read-only.", "该会话已归档，当前为只读状态。")
                    : L10n.t("This session is closed and read-only.", "该会话已关闭，当前为只读状态。")
            )
            .font(.footnote)
            .foregroundStyle(NousTheme.inkSecondary)
            Spacer(minLength: 4)
            if isArchived {
                Button {
                    Haptics.medium()
                    Task { await store.updateSession(sessionId: sessionId, archived: false) }
                } label: {
                    Text(L10n.t("Unarchive", "恢复会话"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(NousTheme.accentSoft, in: Capsule())
                }
                .buttonStyle(CalmPressButtonStyle())
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(.bar)
        .overlay(alignment: .top) { Divider().overlay(NousTheme.hairline) }
        .accessibilityIdentifier("conversation-archived-banner")
    }

    private var composerBar: some View {
        let isRunning = session?.isActiveTurn ?? false
        let uploading = isUploadingAttachment
        let caps = nativeCapabilities
        let inlineSuggestions = inlineSlashSuggestions
        let showSlashTray = !inlineSuggestions.isEmpty || activeSlashToken != nil
        let hasActiveModeAccent = isPlanMode || activeNativeCommand != nil
        let queue = sessionQueue

        return VStack(spacing: 4) {
            // Compact Offline Mutation Outbox Strip above composer ("离线队列 · N 条待发")
            if !sessionPendingOfflineMutations.isEmpty {
                offlineOutboxStrip(count: sessionPendingOfflineMutations.count)
            }

            // Slim Follow-Up Prompt Queue Chip Strip above composer
            if !queue.items.isEmpty {
                followUpQueueStrip(queue: queue, isRunning: isRunning)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            // Bounded Scrollable `/` Slash Suggestion Floating Card (maxHeight <= 200pt so keyboard never crushes chat)
            if showSlashTray {
                VStack(spacing: 0) {
                    if !inlineSuggestions.isEmpty {
                        ScrollView(.vertical, showsIndicators: true) {
                            VStack(spacing: 0) {
                                ForEach(Array(inlineSuggestions.enumerated()), id: \.element.id) { index, suggestion in
                                    inlineSlashSuggestionRow(suggestion, isRunning: isRunning)
                                    if index < inlineSuggestions.count - 1 {
                                        Divider().overlay(NousTheme.hairline).padding(.leading, 12)
                                    }
                                }
                            }
                        }
                        .frame(maxHeight: 154)
                        Divider().overlay(NousTheme.hairline)
                    }

                    Button {
                        Haptics.light()
                        initialTemplateForSlashSheet = nil
                        showNativeSlashSheet = true
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "square.grid.2x2")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                            Text(L10n.t(
                                "Browse All Commands & Templates…",
                                "浏览全部指令与模板…"
                            ))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            Spacer(minLength: 4)
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.inkTertiary)
                        }
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("conversation-inline-slash-browse-all")
                }
                .frame(maxHeight: 200)
                .calmCard(cornerRadius: 16, fill: NousTheme.surfaceElevated, border: NousTheme.hairline)
                .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.34 : 0.10), radius: 14, y: -2)
                .padding(.horizontal, 12)
                .padding(.bottom, 2)
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("conversation-inline-slash-suggestions")
            }

            // Single Merged Compact Status Indicator (Compacting / Plan Mode + Active Goal)
            mergedStatusIndicator(caps: caps)

            // Highlighted Removable Native Command Prefix Pill (`[ /goal × ]`)
            if let cmd = activeNativeCommand {
                HStack(spacing: 6) {
                    HStack(spacing: 5) {
                        Image(systemName: "bolt.fill")
                            .font(.caption2.weight(.semibold))
                        Text("/\(cmd.name)")
                            .font(.caption.monospaced().weight(.semibold))
                        Button {
                            Haptics.light()
                            activeNativeCommand = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption)
                                .frame(minWidth: 28, minHeight: 28)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("Remove /\(cmd.name)", "移除 /\(cmd.name)"))
                        .accessibilityIdentifier("conversation-native-cmd-dismiss")
                    }
                    .foregroundStyle(NousTheme.accent)
                    .padding(.leading, 10)
                    .padding(.trailing, 4)
                    .padding(.vertical, 2)
                    .background(NousTheme.accentSoft, in: Capsule())
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("conversation-native-cmd-pill")

                    if let hint = cmd.inputHint, !hint.isEmpty {
                        Text(hint)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }
                    Spacer()
                }
                .padding(.horizontal, 14)
            }

            // Pending Attachment Tray: Images, 720p Videos (thumbnail + play badge + duration/size), and File Chips
            if !pendingAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) {
                        ForEach(pendingAttachments) { item in
                            pendingAttachmentChip(item)
                        }
                    }
                    .padding(.horizontal, 14)
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("conversation-pending-attachments-strip")
            }

            // Apple-Native Concentric Floating Pill Composer (outer R=26pt, inner 34pt circles @ 9pt inset: 17+9=26)
            VStack(spacing: 4) {
                let placeholderText = activeNativeCommand.map { cmd in
                    if let hint = cmd.inputHint, !hint.isEmpty {
                        return hint
                    }
                    return L10n.t("Arguments for /\(cmd.name)…", "输入 /\(cmd.name) 参数…")
                } ?? (isRunning
                    ? L10n.t("Follow up or steer… or type /", "追问或插话，或输入 / 呼出指令")
                    : L10n.t("Message… or type /", "发消息，或输入 / 呼出指令"))

                #if canImport(UIKit)
                ComposerMultilineTextView(
                    text: $composerText,
                    isFocused: $isComposerFocused,
                    placeholder: placeholderText,
                    maxLines: 6,
                    colorScheme: colorScheme,
                    onPasteImages: { payloads in
                        handlePastedClipboardImages(payloads)
                    }
                )
                .frame(maxWidth: .infinity, alignment: .leading)
                #else
                TextField(
                    placeholderText,
                    text: $composerText,
                    axis: .vertical
                )
                .font(.body)
                .lineLimit(1...6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 2)
                .accessibilityIdentifier("conversation-composer-input")
                #endif

                HStack(alignment: .center, spacing: 6) {
                    // Unified [+] Composer Action Menu (34pt concentric circle with >=44pt touch target)
                    Menu {
                        Button {
                            Haptics.light()
                            showPhotoPicker = true
                        } label: {
                            Label(
                                L10n.t("Photos & Videos", "照片 / 视频"),
                                systemImage: "photo.on.rectangle.angled"
                            )
                        }
                        .accessibilityIdentifier("composer-menu-photos")

                        Button {
                            Haptics.light()
                            showFileImporter = true
                        } label: {
                            Label(
                                L10n.t("Choose File / Document", "选择文件 / 文档"),
                                systemImage: "doc.badge.plus"
                            )
                        }
                        .accessibilityIdentifier("composer-menu-files")

                        #if canImport(UIKit)
                        Button {
                            Haptics.light()
                            pasteClipboardImagesFromMenu()
                        } label: {
                            Label(
                                L10n.t("Paste Clipboard Image", "粘贴剪贴板图片"),
                                systemImage: "doc.on.clipboard"
                            )
                        }
                        .accessibilityIdentifier("composer-menu-paste-image")
                        #endif

                        Button {
                            Haptics.light()
                            initialTemplateForSlashSheet = nil
                            showNativeSlashSheet = true
                        } label: {
                            Label(
                                L10n.t("Commands & Prompt Templates (/)", "指令与提示词模板 (/)"),
                                systemImage: "command"
                            )
                        }
                        .accessibilityIdentifier("composer-menu-slash-hub")

                        if caps?.supportsPlanToggle == true {
                            Button {
                                togglePlanMode()
                            } label: {
                                Label(
                                    isPlanMode
                                        ? L10n.t("Exit Plan Mode", "退出 Plan 模式")
                                        : L10n.t("Toggle Plan Mode", "切换 Plan 模式"),
                                    systemImage: isPlanMode ? "ruler.fill" : "ruler"
                                )
                            }
                            .disabled(isSwitchingMode)
                            .accessibilityIdentifier("composer-menu-plan-toggle")
                        }

                        Divider()

                        Button {
                            Haptics.light()
                            onRequestSlashSheetAction(.sessionDiff)
                        } label: {
                            Label(
                                L10n.t("Session Diff / Files", "会话变更 / 文件"),
                                systemImage: "plus.forwardslash.minus"
                            )
                        }
                        .accessibilityIdentifier("composer-menu-diff-files")
                    } label: {
                        ZStack(alignment: .topTrailing) {
                            Group {
                                if uploading {
                                    ProgressView()
                                        .controlSize(.small)
                                } else {
                                    Image(systemName: "plus")
                                        .font(.system(size: 15, weight: .semibold))
                                        .foregroundStyle(hasActiveModeAccent ? NousTheme.accent : NousTheme.inkSecondary)
                                }
                            }
                            .frame(width: 34, height: 34)
                            .background(
                                hasActiveModeAccent ? NousTheme.accentSoft : NousTheme.surfaceSubtle.opacity(0.9),
                                in: Circle()
                            )
                            .overlay(
                                Circle().strokeBorder(
                                    hasActiveModeAccent ? NousTheme.accent.opacity(0.45) : NousTheme.hairline.opacity(0.6),
                                    lineWidth: 0.5
                                )
                            )

                            if hasActiveModeAccent {
                                Circle()
                                    .fill(NousTheme.accent)
                                    .frame(width: 7, height: 7)
                                    .offset(x: 1, y: -1)
                            }
                        }
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .padding(-5)
                    .accessibilityLabel(L10n.t("Composer actions", "输入框更多操作"))
                    .accessibilityIdentifier("conversation-attach-button")

                    // Canonical 4-mode SessionPermissionMode Picker (Cleanly Orthogonal to /plan)
                    permissionModeControl

                    Spacer(minLength: 4)

                    if isComposerFocused {
                        Button {
                            Haptics.light()
                            dismissComposerKeyboard()
                        } label: {
                            Image(systemName: "keyboard.chevron.compact.down")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(NousTheme.inkSecondary)
                                .frame(width: 34, height: 34)
                                .background(NousTheme.surfaceSubtle.opacity(0.9), in: Circle())
                                .overlay(
                                    Circle().strokeBorder(NousTheme.hairline.opacity(0.6), lineWidth: 0.5)
                                )
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .padding(-5)
                        .buttonStyle(CalmPressButtonStyle())
                        .accessibilityLabel(L10n.t("Dismiss keyboard", "收起键盘"))
                        .accessibilityIdentifier("conversation-dismiss-keyboard-button")
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                    }

                    if isRunning {
                        Button {
                            Haptics.warning()
                            Task { await store.cancelSession(sessionId) }
                        } label: {
                            Image(systemName: "stop.circle.fill")
                                .resizable()
                                .scaledToFit()
                                .frame(width: 34, height: 34)
                                .foregroundStyle(NousTheme.dangerButtonFill)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .padding(-5)
                        .buttonStyle(CalmPressButtonStyle())
                        .accessibilityLabel(L10n.t("Cancel Turn", "中止当前任务"))
                        .accessibilityIdentifier("conversation-cancel-button")
                        .keyboardShortcut(".", modifiers: .command)
                    }

                    if hasDraftContent {
                        if isRunning {
                            // 1-tap Queue Follow-Up button while an agent turn is running
                            Button {
                                enqueueComposerDraft()
                            } label: {
                                HStack(spacing: 4) {
                                    if isQueueActionBusy {
                                        ProgressView()
                                            .controlSize(.mini)
                                            .tint(NousTheme.accent)
                                    } else {
                                        Image(systemName: "text.badge.plus")
                                            .font(.caption.weight(.semibold))
                                    }
                                    Text(L10n.t("Queue", "排队"))
                                        .font(.caption.weight(.semibold))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(NousTheme.accent)
                                .padding(.horizontal, 12)
                                .frame(height: 34)
                                .background(NousTheme.accentSoft, in: Capsule())
                                .overlay(
                                    Capsule().strokeBorder(NousTheme.accent.opacity(0.32), lineWidth: 0.75)
                                )
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                            }
                            .padding(.vertical, -5)
                            .buttonStyle(CalmPressButtonStyle())
                            .disabled(isQueueActionBusy || isSendingTurn || hasInFlightAttachment || !hasSendableContent)
                            .accessibilityLabel(L10n.t("Queue follow-up prompt", "加入后续排队"))
                            .accessibilityIdentifier("conversation-queue-turn-button")
                        }

                        Button {
                            submitComposerDraft()
                        } label: {
                            Group {
                                if isSendingTurn {
                                    ProgressView()
                                        .tint(NousTheme.accent)
                                        .frame(width: 34, height: 34)
                                } else {
                                    Image(systemName: isRunning ? "arrow.triangle.turn.up.right.circle.fill" : "arrow.up.circle.fill")
                                        .resizable()
                                        .scaledToFit()
                                        .frame(width: 34, height: 34)
                                        .foregroundStyle(
                                            (hasInFlightAttachment || !hasSendableContent)
                                                ? NousTheme.inkTertiary.opacity(0.45)
                                                : NousTheme.primaryButtonBg
                                        )
                                }
                            }
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .padding(-5)
                        .buttonStyle(CalmPressButtonStyle())
                        .disabled(isSendingTurn || isQueueActionBusy || hasInFlightAttachment || !hasSendableContent)
                        .accessibilityLabel(isRunning ? L10n.t("Steer now", "立即插话") : L10n.t("Send", "发送"))
                        .accessibilityIdentifier("conversation-send-button")
                    } else {
                        let isVoiceActive = voiceInteraction.isActive
                        let isCancellingHold = voiceInteraction.isCancellingHoldDrag
                        Image(systemName: isVoiceActive ? "waveform.circle.fill" : "mic.circle.fill")
                            .resizable()
                            .scaledToFit()
                            .frame(width: 34, height: 34)
                            .foregroundStyle(
                                isVoiceActive
                                    ? (isCancellingHold ? NousTheme.inkTertiary : NousTheme.dangerButtonFill)
                                    : NousTheme.accent
                            )
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                            .padding(-5)
                            .highPriorityGesture(
                                DragGesture(minimumDistance: 0)
                                    .onChanged { value in
                                        handleVoiceDragChanged(translationHeight: value.translation.height)
                                    }
                                    .onEnded { value in
                                        handleVoiceDragEnded(
                                            translationWidth: value.translation.width,
                                            translationHeight: value.translation.height
                                        )
                                    }
                            )
                            .accessibilityLabel(
                                isVoiceActive
                                    ? L10n.t("Stop dictation", "结束语音输入")
                                    : L10n.t("Tap to dictate or hold to speak", "轻点语音输入，或按住说话")
                            )
                            .accessibilityHint(L10n.t(
                                "Tap to start hands-free dictation, or press and hold to speak and release to finish",
                                "轻点开始免提语音输入，或按住说话、松开结束"
                            ))
                            .accessibilityAddTraits(.isButton)
                            .accessibilityAction {
                                toggleVoiceHoldForAccessibility()
                            }
                            .accessibilityIdentifier("conversation-voice-hold-button")
                    }
                }
                .padding(.horizontal, 9)
                .padding(.bottom, 9)
                .simultaneousGesture(
                    DragGesture(minimumDistance: 20, coordinateSpace: .local)
                        .onEnded { value in
                            guard isComposerFocused, !voiceInteraction.isActive else { return }
                            if value.translation.height > 24
                                && abs(value.translation.height) > abs(value.translation.width) * 1.4 {
                                dismissComposerKeyboard()
                            }
                        }
                )
            }
            .background(
                NousTheme.cardBackground,
                in: RoundedRectangle(cornerRadius: 26, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 26, style: .continuous)
                    .strokeBorder(
                        isPlanMode ? NousTheme.accent.opacity(0.6) : NousTheme.strongHairline.opacity(0.65),
                        lineWidth: isPlanMode ? 1.25 : 0.5
                    )
            )
            .shadow(
                color: Color.black.opacity(colorScheme == .dark ? 0.36 : 0.08),
                radius: 14,
                x: 0,
                y: 4
            )
            .shadow(
                color: Color.black.opacity(colorScheme == .dark ? 0.18 : 0.03),
                radius: 2,
                x: 0,
                y: 1
            )
            .background(
                GeometryReader { geo in
                    Color.clear
                        .onChange(of: geo.size.height) { oldH, newH in
                            guard abs(newH - lastReportedCardHeight) > 2 else { return }
                            let prev = lastReportedCardHeight
                            lastReportedCardHeight = newH
                            if prev > 0 && newH > oldH + 2 {
                                onComposerHeightChange?(newH)
                            }
                        }
                        .onAppear {
                            lastReportedCardHeight = geo.size.height
                        }
                }
            )
            .padding(.horizontal, 12)
            .padding(.top, 4)
            .padding(.bottom, 8)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("conversation-composer-card")
        }
        .background(
            LinearGradient(
                colors: [
                    NousTheme.canvas.opacity(0),
                    NousTheme.canvas.opacity(0.94),
                    NousTheme.canvas,
                ],
                startPoint: .top,
                endPoint: .bottom
            )
        )
    }

    @ViewBuilder
    private var permissionModeControl: some View {
        let mode = effectivePermissionMode
        if isNonOwnerLockedReadOnly {
            HStack(spacing: 4) {
                Image(systemName: "lock.fill")
                    .font(.system(size: 10, weight: .semibold))
                Text(L10n.permissionMode(.readOnly))
                    .font(.caption2.weight(.semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(NousTheme.inkSecondary)
            .padding(.horizontal, 10)
            .frame(height: 30)
            .background(NousTheme.surfaceSubtle.opacity(0.95), in: Capsule())
            .overlay(
                Capsule().strokeBorder(NousTheme.hairline.opacity(0.75), lineWidth: 0.5)
            )
            .accessibilityLabel(L10n.t(
                "Read Only (Locked by non-owner policy)",
                "只读模式（非所有者会话锁定）"
            ))
            .accessibilityIdentifier("composer-permission-mode-locked")
        } else {
            Menu {
                ForEach(SessionPermissionMode.allCases, id: \.self) { candidate in
                    Button {
                        selectPermissionMode(candidate)
                    } label: {
                        if candidate == mode {
                            Label(L10n.permissionMode(candidate), systemImage: "checkmark")
                        } else {
                            Label(L10n.permissionMode(candidate), systemImage: permissionModeIcon(candidate))
                        }
                    }
                    .accessibilityIdentifier("composer-permission-mode-option-\(candidate.rawValue)")
                }
            } label: {
                HStack(spacing: 4) {
                    if isUpdatingPermissionMode {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Image(systemName: permissionModeIcon(mode))
                            .font(.system(size: 10, weight: .semibold))
                    }
                    Text(L10n.permissionMode(mode))
                        .font(.caption2.weight(.semibold))
                        .lineLimit(1)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 8, weight: .semibold))
                        .opacity(0.75)
                }
                .foregroundStyle(permissionModeTint(mode))
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(permissionModeFill(mode), in: Capsule())
                .overlay(
                    Capsule().strokeBorder(permissionModeBorder(mode), lineWidth: 0.5)
                )
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .padding(.vertical, -7)
            .disabled(isUpdatingPermissionMode || session == nil)
            .accessibilityLabel(L10n.t(
                "Permission mode: \(L10n.permissionMode(mode))",
                "权限模式：\(L10n.permissionMode(mode))"
            ))
            .accessibilityIdentifier("composer-permission-mode-picker")
        }
    }

    private func permissionModeIcon(_ mode: SessionPermissionMode) -> String {
        switch mode {
        case .fullAccess: return "bolt.shield"
        case .autoEdit: return "pencil.and.outline"
        case .ask: return "hand.raised"
        case .readOnly: return "eye"
        }
    }

    private func permissionModeTint(_ mode: SessionPermissionMode) -> Color {
        switch mode {
        case .fullAccess: return NousTheme.inkSecondary
        case .autoEdit: return NousTheme.accent
        case .ask: return NousTheme.warn
        case .readOnly: return NousTheme.inkSecondary
        }
    }

    private func permissionModeFill(_ mode: SessionPermissionMode) -> Color {
        switch mode {
        case .fullAccess: return NousTheme.surfaceSubtle.opacity(0.9)
        case .autoEdit: return NousTheme.accentSoft
        case .ask: return NousTheme.warn.opacity(0.14)
        case .readOnly: return NousTheme.surfaceSubtle.opacity(0.9)
        }
    }

    private func permissionModeBorder(_ mode: SessionPermissionMode) -> Color {
        switch mode {
        case .fullAccess: return NousTheme.hairline.opacity(0.6)
        case .autoEdit: return NousTheme.accent.opacity(0.35)
        case .ask: return NousTheme.warn.opacity(0.35)
        case .readOnly: return NousTheme.hairline.opacity(0.7)
        }
    }

    private func selectPermissionMode(_ mode: SessionPermissionMode) {
        guard !isNonOwnerLockedReadOnly, !isUpdatingPermissionMode else { return }
        guard mode != effectivePermissionMode else { return }
        Haptics.selection()
        isUpdatingPermissionMode = true
        Task {
            await store.updateSession(sessionId: sessionId, permissionMode: mode.rawValue)
            isUpdatingPermissionMode = false
        }
    }

    @ViewBuilder
    private func mergedStatusIndicator(caps: ProviderNativeCapabilitiesSnapshot?) -> some View {
        let activeGoal = (caps?.goalState?.isActiveOrPaused == true) ? caps?.goalState : nil

        if isCompacting {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.mini)
                    .tint(NousTheme.accent)
                Text(L10n.t("Compacting context in-place…", "底层正在原地压缩上下文…"))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NousTheme.inkPrimary)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(NousTheme.accent.opacity(0.1))
            .accessibilityIdentifier("conversation-compacting-banner")
        } else if isPlanMode {
            HStack(spacing: 8) {
                Image(systemName: "ruler")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.accent)
                if let goal = activeGoal {
                    Text(L10n.t(
                        "Plan · Goal: \(goal.objective)",
                        "Plan 模式 · Goal：\(goal.objective)"
                    ))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)
                } else {
                    Text(L10n.t(
                        "Plan mode active · Read-only design first",
                        "Plan 模式已开启 · 先输出方案，不直接改文件"
                    ))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(NousTheme.inkPrimary)
                    .lineLimit(1)
                }
                Spacer(minLength: 4)
                Button {
                    togglePlanMode()
                } label: {
                    Text(L10n.t("Exit Plan", "退出 Plan"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(NousTheme.accentSoft, in: Capsule())
                        .frame(minHeight: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(isSwitchingMode)
                .accessibilityIdentifier("conversation-exit-plan-button")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 4)
            .background(NousTheme.accent.opacity(0.09))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("conversation-plan-mode-banner")
        } else if let goal = activeGoal {
            HStack(spacing: 6) {
                Image(systemName: "target")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.ok)
                Text(
                    L10n.t(
                        "Goal: \(goal.objective)",
                        "Goal 运行中：\(goal.objective)"
                    )
                )
                .font(.caption.weight(.medium))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(NousTheme.ok.opacity(0.09))
            .accessibilityIdentifier("conversation-goal-banner")
        }
    }

    private func followUpQueueStrip(queue: SessionQueueState, isRunning: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: queue.paused ? "pause.circle.fill" : "list.number")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(queue.paused ? NousTheme.warn : NousTheme.accent)
                Text(
                    queue.paused
                        ? L10n.t(
                            "Queue Paused (\(queue.items.count))",
                            "追问队列已暂停 (\(queue.items.count))"
                        )
                        : L10n.t(
                            "Queued Follow-Ups (\(queue.items.count))",
                            "待发追问队列 (\(queue.items.count))"
                        )
                )
                .font(.caption2.weight(.semibold))
                .foregroundStyle(NousTheme.inkSecondary)

                Spacer(minLength: 4)

                if queue.paused {
                    Button {
                        Haptics.selection()
                        Task { _ = await store.resumeSessionQueue(sessionId: sessionId) }
                    } label: {
                        Text(L10n.t("Resume", "继续发送"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .accessibilityIdentifier("conversation-queue-resume-button")
                }
            }
            .padding(.horizontal, 14)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Array(queue.items.enumerated()), id: \.element.id) { idx, item in
                        HStack(spacing: 4) {
                            Text("#\(idx + 1)")
                                .font(.caption2.monospacedDigit().weight(.bold))
                                .foregroundStyle(NousTheme.accent)
                            Text(item.userPrompt)
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkPrimary)
                                .lineLimit(1)
                                .frame(maxWidth: 180, alignment: .leading)

                            if isRunning {
                                Button {
                                    Haptics.medium()
                                    Task { _ = await store.promoteQueuedTurnToSteer(sessionId: sessionId, itemId: item.id) }
                                } label: {
                                    Image(systemName: "arrow.triangle.turn.up.right.circle.fill")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(NousTheme.accent)
                                        .frame(minWidth: 32, minHeight: 32)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(L10n.t("Steer now", "立即插话发送"))
                                .accessibilityIdentifier("conversation-queue-promote-\(item.id)")
                            }

                            Button {
                                Haptics.light()
                                Task { _ = await store.deleteQueuedTurn(sessionId: sessionId, itemId: item.id) }
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.caption)
                                    .foregroundStyle(NousTheme.inkTertiary)
                                    .frame(minWidth: 32, minHeight: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.t("Remove queued prompt", "移除排队消息"))
                            .accessibilityIdentifier("conversation-queue-remove-\(item.id)")
                        }
                        .padding(.leading, 10)
                        .padding(.trailing, 4)
                        .padding(.vertical, 3)
                        .calmCard(
                            cornerRadius: 12,
                            fill: NousTheme.surfaceElevated,
                            border: queue.paused ? NousTheme.warn.opacity(0.35) : NousTheme.hairline
                        )
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("conversation-queue-item-\(item.id)")
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 2)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-followup-queue-strip")
    }

    @ViewBuilder
    private func inlineSlashSuggestionRow(_ suggestion: UnifiedSlashSuggestion, isRunning: Bool) -> some View {
        switch suggestion {
        case .planMode(let active):
            Button {
                composerText = UnifiedSlashHubHelper.removingActiveSlashToken(from: composerText)
                togglePlanMode()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "ruler")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                    Text("/plan")
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                    Text(L10n.t("Toggle Plan mode", "切换 Plan 模式"))
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(active ? L10n.t("ON", "已开启") : L10n.t("OFF", "已关闭"))
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(active ? NousTheme.accent : NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(active ? NousTheme.accentSoft : NousTheme.surfaceSubtle, in: Capsule())
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isSwitchingMode)
            .accessibilityIdentifier("conversation-inline-slash-plan")

        case .nativeCommand(let cmd):
            let isCompactCmd = cmd.name.lowercased() == "compact" || cmd.semanticTags.contains("compact")
            let disabled = isCompactCmd && (isRunning || isCompacting)
            Button {
                guard !disabled else { return }
                composerText = UnifiedSlashHubHelper.removingActiveSlashToken(from: composerText)
                handleNativeSlashCommandSelection(cmd, deferPresentation: false)
            } label: {
                HStack(spacing: 8) {
                    Text("/\(cmd.name)")
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(disabled ? NousTheme.inkTertiary : NousTheme.accent)
                    if !cmd.description.isEmpty {
                        Text(cmd.description)
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if let hint = cmd.inputHint, !hint.isEmpty {
                        Text(hint)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(disabled)
            .accessibilityIdentifier("conversation-inline-slash-\(cmd.name)")

        case .promptTemplate(let tpl):
            Button {
                handleInlinePromptTemplateSelection(tpl)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "text.badge.plus")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NousTheme.delegation)
                    Text("/\(tpl.slug)")
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                    Text(tpl.title)
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(L10n.t("Template", "模板"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.delegation)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(NousTheme.delegation.opacity(0.14), in: Capsule())
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("conversation-inline-slash-template-\(tpl.slug)")
        }
    }

    private var attachmentFallbackThumb: some View {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(NousTheme.surfaceSubtle)
            .frame(width: 58, height: 58)
            .overlay(Image(systemName: "photo").foregroundStyle(NousTheme.inkSecondary))
    }

    private var videoFallbackThumb: some View {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(Color.black.opacity(0.75))
            .frame(width: 72, height: 58)
            .overlay(Image(systemName: "video.fill").foregroundStyle(.white.opacity(0.75)))
    }

    @ViewBuilder
    private func pendingAttachmentChip(_ item: PendingComposerAttachment) -> some View {
        ZStack(alignment: .topTrailing) {
            Group {
                switch item.kind {
                case .image:
                    #if canImport(UIKit)
                    if let thumb = item.thumbnail {
                        Image(uiImage: thumb)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 58, height: 58)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    } else {
                        attachmentFallbackThumb
                    }
                    #else
                    attachmentFallbackThumb
                    #endif

                case .video(let durationSeconds):
                    ZStack {
                        #if canImport(UIKit)
                        if let thumb = item.thumbnail {
                            Image(uiImage: thumb)
                                .resizable()
                                .scaledToFill()
                                .frame(width: 76, height: 58)
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        } else {
                            videoFallbackThumb
                                .frame(width: 76, height: 58)
                        }
                        #else
                        videoFallbackThumb
                            .frame(width: 76, height: 58)
                        #endif

                        if case .uploaded = item.state {
                            Circle()
                                .fill(Color.black.opacity(0.58))
                                .frame(width: 24, height: 24)
                                .overlay(
                                    Image(systemName: "play.fill")
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(.white)
                                        .offset(x: 1)
                                )
                        }

                        VStack {
                            Spacer()
                            HStack(spacing: 3) {
                                if let secs = durationSeconds, secs > 0 {
                                    Text(VideoUploadPolicy.formatDuration(secs))
                                        .font(.system(size: 9, weight: .bold, design: .monospaced))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 4)
                                        .padding(.vertical, 1)
                                        .background(Color.black.opacity(0.68), in: Capsule())
                                } else if item.byteSize > 0 {
                                    Text(ByteCountFormatter.string(fromByteCount: Int64(item.byteSize), countStyle: .file))
                                        .font(.system(size: 9, weight: .bold, design: .monospaced))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 4)
                                        .padding(.vertical, 1)
                                        .background(Color.black.opacity(0.68), in: Capsule())
                                }
                                Spacer()
                            }
                            .padding(4)
                        }
                    }
                    .frame(width: 76, height: 58)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                case .file:
                    HStack(spacing: 6) {
                        Image(systemName: "doc.fill")
                            .font(.caption)
                            .foregroundStyle(NousTheme.accent)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(item.filename)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(NousTheme.inkPrimary)
                                .lineLimit(1)
                            if item.byteSize > 0 {
                                Text(ByteCountFormatter.string(fromByteCount: Int64(item.byteSize), countStyle: .file))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(NousTheme.inkTertiary)
                            }
                        }
                    }
                    .padding(.horizontal, 10)
                    .frame(height: 58)
                    .frame(maxWidth: 164)
                    .background(NousTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(NousTheme.hairline, lineWidth: 1)
                    )
                }
            }
            .overlay {
                switch item.state {
                case .processing:
                    ZStack {
                        Color.black.opacity(0.55)
                        VStack(spacing: 3) {
                            ProgressView()
                                .controlSize(.small)
                                .tint(.white)
                            Text(L10n.t("720p…", "压缩中"))
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(.white)
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                case .uploading:
                    ZStack {
                        Color.black.opacity(0.45)
                        ProgressView()
                            .controlSize(.small)
                            .tint(.white)
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                case .failed:
                    Button {
                        Haptics.medium()
                        Task { await retryUploadAttachment(id: item.id, targetSessionId: sessionId) }
                    } label: {
                        ZStack {
                            Color.red.opacity(0.78)
                            VStack(spacing: 2) {
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption.weight(.bold))
                                Text(L10n.t("Retry", "重试"))
                                    .font(.system(size: 9, weight: .bold))
                            }
                            .foregroundStyle(.white)
                        }
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("conversation-pending-attachment-retry-\(item.id)")

                case .uploaded:
                    EmptyView()
                }
            }
            .onTapGesture {
                if let ref = item.uploadedRef, ref.isImage || ref.isVideo {
                    Haptics.light()
                    previewAttachmentArtifact = ref
                }
            }

            Button {
                Haptics.light()
                removePendingAttachment(id: item.id)
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.caption)
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(.white, Color.black.opacity(0.78))
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .offset(x: 14, y: -14)
            .accessibilityLabel(L10n.t("Remove attachment", "移除附件"))
            .accessibilityIdentifier("conversation-pending-attachment-remove-\(item.id)")
        }
        .padding(.top, 8)
        .padding(.trailing, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-pending-attachment-\(item.id)")
    }

    private func offlineOutboxStrip(count: Int) -> some View {
        let isOnline = store.connectionStatus.badge != .offline && store.connectionStatus.badge != .connecting
        let flushing = store.isFlushingOfflineOutbox
        return HStack(spacing: 8) {
            if flushing {
                ProgressView()
                    .controlSize(.mini)
                    .tint(NousTheme.warn)
            } else {
                Image(systemName: "clock.arrow.circlepath")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.warn)
            }
            Text(
                flushing
                    ? L10n.t("Syncing offline queue…", "正在发送离线队列…")
                    : L10n.t(
                        "Offline Queue · \(count) pending",
                        "离线队列 · \(count) 条待发"
                    )
            )
            .font(.caption.weight(.semibold))
            .foregroundStyle(NousTheme.inkPrimary)
            .lineLimit(1)

            Spacer(minLength: 4)

            Button {
                Haptics.light()
                Task { await store.retryOfflineOutboxNow() }
            } label: {
                Text(
                    isOnline
                        ? L10n.t("Retry Now", "立即重试")
                        : L10n.t("Reconnect", "尝试重连")
                )
                .font(.caption2.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(NousTheme.surfaceElevated, in: Capsule())
                .overlay(Capsule().strokeBorder(NousTheme.hairline, lineWidth: 1))
            }
            .buttonStyle(CalmPressButtonStyle())
            .disabled(flushing)
            .accessibilityIdentifier("conversation-offline-outbox-retry-button")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(NousTheme.warn.opacity(0.12))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-offline-outbox-strip")
    }

    // MARK: - Composer Submission, Slash Commands & Voice Lifecycle

    private func togglePlanMode(preferredTargetModeId: String? = nil) {
        guard !isSwitchingMode else { return }
        let targetId: String?
        if let caps = nativeCapabilities {
            if caps.isPlanMode {
                targetId = caps.togglePlanTargetModeId
            } else if let pref = preferredTargetModeId, !pref.isEmpty {
                targetId = pref
            } else {
                targetId = caps.togglePlanTargetModeId
            }
        } else {
            targetId = preferredTargetModeId
        }
        guard let resolvedModeId = targetId, !resolvedModeId.isEmpty else { return }
        Haptics.selection()
        isSwitchingMode = true
        Task {
            _ = await store.setSessionMode(sessionId: sessionId, modeId: resolvedModeId)
            isSwitchingMode = false
        }
    }

    private func handleInlinePromptTemplateSelection(_ summary: PromptTemplateSummary) {
        Haptics.selection()
        if let detail = summary.toDetail(), detail.resolvedVariables.isEmpty {
            Haptics.success()
            composerText = UnifiedSlashHubHelper.replacingActiveSlashToken(
                in: composerText,
                with: detail.body
            )
            isComposerFocused = true
            return
        }
        initialTemplateForSlashSheet = summary
        showNativeSlashSheet = true
    }

    private func executePendingSlashSheetAction() {
        guard let action = pendingSlashSheetAction else { return }
        pendingSlashSheetAction = nil
        onRequestSlashSheetAction(action)
    }

    private func handleNativeSlashCommandSelection(
        _ cmd: ProviderSlashCommand,
        deferPresentation: Bool = false
    ) {
        switch cmd.action {
        case .modeToggle:
            togglePlanMode(preferredTargetModeId: cmd.targetModeId)
        case .immediate:
            let lower = cmd.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if lower == "compact" || cmd.semanticTags.contains("compact") {
                Haptics.medium()
                Task {
                    _ = await store.triggerSessionCompact(sessionId: sessionId)
                }
            } else {
                Haptics.medium()
                Task {
                    _ = await store.sendTurnOrSteer(sessionId: sessionId, text: "/\(cmd.name)")
                }
            }
        case .nousRemap:
            let target = (cmd.remapTarget ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let lowerName = cmd.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let action: ConversationSlashSheetRequest?
            if target == "/model" || target == "/effort" || lowerName == "model" || lowerName == "effort" {
                action = .modelSwitcher
            } else if target == "/new" || target == "/clear" || lowerName == "new" || lowerName == "clear" {
                action = .newSession
            } else if target == "/rename" || lowerName == "rename" {
                action = .renameSession
            } else {
                action = nil
            }
            if let action {
                Haptics.selection()
                if deferPresentation {
                    pendingSlashSheetAction = action
                } else {
                    onRequestSlashSheetAction(action)
                }
            }
        case .promptPrefix:
            Haptics.selection()
            activeNativeCommand = cmd
            isComposerFocused = true
        case .blocked:
            break
        }
    }

    private func enqueueComposerDraft() {
        let rawText = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefixCmd = activeNativeCommand
        let text: String
        if let prefixCmd {
            let cleanName = prefixCmd.name.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
            text = rawText.isEmpty ? "/\(cleanName)" : "/\(cleanName) \(rawText)"
        } else {
            text = rawText
        }
        let refs = uploadedAttachmentRefs
        guard (!text.isEmpty || !refs.isEmpty), !hasInFlightAttachment, !isQueueActionBusy, !isSendingTurn else { return }

        Haptics.selection()
        isQueueActionBusy = true
        let targetSessionId = sessionId
        let payloadText = text.isEmpty ? defaultAttachmentFallbackText(for: refs) : text
        Task {
            let ok = await store.enqueueSessionTurn(
                sessionId: targetSessionId,
                userPrompt: payloadText,
                artifacts: refs,
                dispatchIfIdle: true
            )
            isQueueActionBusy = false
            if ok {
                store.clearComposerDraft(for: targetSessionId)
                if sessionId == targetSessionId {
                    composerText = ""
                    activeNativeCommand = nil
                    cleanupAllPendingTempFiles()
                    pendingAttachments = []
                }
                Haptics.success()
            } else {
                Haptics.error()
            }
        }
    }

    private func defaultAttachmentFallbackText(for refs: [ArtifactRef]) -> String {
        if refs.contains(where: \.isVideo) {
            return "[Attached video]"
        }
        if refs.contains(where: \.isImage) {
            return "[Attached image]"
        }
        return "[Attached file]"
    }

    private func submitComposerDraft() {
        let rawText = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefixCmd = activeNativeCommand
        let refs = uploadedAttachmentRefs

        // Intercept direct-typed native slash commands (/compact, /plan, /clear, /model, /effort,
        // /rename, provider immediate/remap/mode commands) and Tier 4b blocked commands on Send
        if prefixCmd == nil && refs.isEmpty && !rawText.isEmpty {
            if let directAction = ProviderNativeCapabilitiesSnapshot.resolveDirectTypedSlashCommand(
                rawText,
                capabilities: nativeCapabilities
            ) {
                switch directAction {
                case .compact:
                    guard !(session?.isActiveTurn ?? false), !isCompacting else {
                        Haptics.warning()
                        return
                    }
                    composerText = ""
                    Haptics.medium()
                    Task { _ = await store.triggerSessionCompact(sessionId: sessionId) }
                    return
                case .togglePlan(let targetModeId):
                    composerText = ""
                    togglePlanMode(preferredTargetModeId: targetModeId)
                    return
                case .newSession:
                    composerText = ""
                    Haptics.selection()
                    onRequestSlashSheetAction(.newSession)
                    return
                case .openModelMenu:
                    composerText = ""
                    Haptics.selection()
                    onRequestSlashSheetAction(.modelSwitcher)
                    return
                case .openRename:
                    composerText = ""
                    Haptics.selection()
                    onRequestSlashSheetAction(.renameSession)
                    return
                case .sendImmediate(let command):
                    composerText = ""
                    Haptics.medium()
                    isSendingTurn = true
                    Task {
                        let ok = await store.sendTurnOrSteer(sessionId: sessionId, text: command)
                        isSendingTurn = false
                        if !ok {
                            composerText = rawText
                            Haptics.error()
                        }
                    }
                    return
                case .blocked(let command, let description):
                    Haptics.error()
                    let detail = description.trimmingCharacters(in: .whitespacesAndNewlines)
                    blockedSlashAlertMessage = detail.isEmpty
                        ? L10n.t(
                            "\(command) is blocked in Nous sessions to protect CLI state and credentials.",
                            "\(command) 已在 Nous 会话中拦截，以保护 CLI 状态与凭据安全。"
                        )
                        : L10n.t(
                            "\(command) is blocked in Nous sessions (\(detail)).",
                            "\(command) 已在 Nous 会话中拦截（\(detail)）。"
                        )
                    return
                }
            }
        }

        let text: String
        if let prefixCmd {
            let cleanName = prefixCmd.name.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
            text = rawText.isEmpty ? "/\(cleanName)" : "/\(cleanName) \(rawText)"
        } else {
            text = rawText
        }
        guard (!text.isEmpty || !refs.isEmpty), !hasInFlightAttachment, !isSendingTurn else { return }

        Haptics.medium()
        isSendingTurn = true
        let targetSessionId = sessionId
        let payloadText = text.isEmpty ? defaultAttachmentFallbackText(for: refs) : text
        Task {
            let ok = await store.sendTurnOrSteer(
                sessionId: targetSessionId,
                text: payloadText,
                artifacts: refs
            )
            isSendingTurn = false
            if ok {
                store.clearComposerDraft(for: targetSessionId)
                if sessionId == targetSessionId {
                    composerText = ""
                    activeNativeCommand = nil
                    cleanupAllPendingTempFiles()
                    pendingAttachments = []
                }
            } else {
                Haptics.error()
            }
        }
    }

    private func localizedVoiceErrorMessage(_ raw: String?) -> String {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return L10n.t(
                "Could not start voice dictation. Check Microphone and Speech Recognition permissions in Settings.",
                "无法启动语音输入，请在系统设置中检查麦克风与语音识别权限。"
            )
        }
        let lower = raw.lowercased()
        if lower.contains("microphone permission") {
            return L10n.t(
                "Microphone permission is required for voice input.",
                "需要麦克风权限才能使用语音输入。"
            )
        }
        if lower.contains("speech recognition permission") {
            return L10n.t(
                "Speech recognition permission is required.",
                "需要语音识别权限才能转写语音。"
            )
        }
        if lower.contains("unavailable for the current locale") {
            return L10n.t(
                "Speech recognizer is unavailable for the current locale.",
                "当前语言暂不支持系统语音识别。"
            )
        }
        if lower.contains("audio input device is unavailable") {
            return L10n.t(
                "Audio input device is unavailable in this environment.",
                "当前环境未检测到可用音频输入设备。"
            )
        }
        return raw
    }

    private func handleVoiceDragChanged(translationHeight: CGFloat) {
        voiceLatestDragHeight = Double(translationHeight)
        let action = voiceInteraction.handleTouchChanged(translationHeight: Double(translationHeight))
        applyVoiceTransitionAction(action)
    }

    private func handleVoiceDragEnded(translationWidth: CGFloat, translationHeight: CGFloat) {
        voiceHoldDelayTask?.cancel()
        voiceHoldDelayTask = nil
        let action = voiceInteraction.handleTouchEnded(
            translationWidth: Double(translationWidth),
            translationHeight: Double(translationHeight)
        )
        applyVoiceTransitionAction(action)
    }

    private func applyVoiceTransitionAction(_ action: ComposerVoiceTransitionAction) {
        switch action {
        case .none:
            break

        case .scheduleHoldDelay:
            voiceErrorToast = nil
            voiceHoldDelayTask?.cancel()
            voiceHoldDelayTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: ComposerVoiceInteractionStateMachine.holdThresholdNanoseconds)
                guard !Task.isCancelled else { return }
                voiceHoldDelayTask = nil
                let holdAction = voiceInteraction.handleHoldTimerFired(
                    currentTranslationHeight: voiceLatestDragHeight
                )
                applyVoiceTransitionAction(holdAction)
            }

        case .startCapture:
            voiceHoldDelayTask?.cancel()
            voiceHoldDelayTask = nil
            voiceErrorToast = nil
            Haptics.medium()
            voiceCaptureStartedAt = Date()
            voiceStartGeneration &+= 1
            let startGen = voiceStartGeneration
            let bots = store.snapshot.bots
            let projects = store.snapshot.projects
            let preferredBot = bot
            Task { @MainActor in
                await voiceDispatcher.startListening(
                    bots: bots,
                    projects: projects,
                    preferredBot: preferredBot
                )
                guard voiceStartGeneration == startGen, voiceInteraction.isActive else { return }
                if !voiceDispatcher.isListening {
                    voiceInteraction.handleCaptureStartFailed()
                    voiceCaptureStartedAt = nil
                    Haptics.error()
                    voiceErrorToast = localizedVoiceErrorMessage(voiceDispatcher.errorMessage)
                }
            }

        case .updateCancelHighlight:
            Haptics.selection()

        case .cancelCapture:
            voiceHoldDelayTask?.cancel()
            voiceHoldDelayTask = nil
            voiceStartGeneration &+= 1
            voiceCaptureStartedAt = nil
            Haptics.warning()
            voiceDispatcher.cancel()

        case .finishCapture:
            voiceHoldDelayTask?.cancel()
            voiceHoldDelayTask = nil
            voiceStartGeneration &+= 1
            voiceCaptureStartedAt = nil
            Haptics.light()
            let targetSessionId = sessionId
            Task { @MainActor in
                let routed = await voiceDispatcher.stopListeningAndFinalize()
                let spoken = routed?.prompt.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !spoken.isEmpty else {
                    if let err = voiceDispatcher.errorMessage, !err.isEmpty {
                        Haptics.error()
                        voiceErrorToast = localizedVoiceErrorMessage(err)
                    }
                    return
                }
                if store.voiceReleaseToSend {
                    let ok = await store.sendTurnOrSteer(sessionId: targetSessionId, text: spoken)
                    if !ok {
                        voiceConfirmText = spoken
                        showVoiceConfirmBar = true
                    }
                } else {
                    voiceConfirmText = spoken
                    showVoiceConfirmBar = true
                }
            }
        }
    }

    private func cancelActiveVoiceHold() {
        voiceHoldDelayTask?.cancel()
        voiceHoldDelayTask = nil
        voiceStartGeneration &+= 1
        let action = voiceInteraction.cancelFromControl()
        voiceCaptureStartedAt = nil
        if action == .cancelCapture || voiceDispatcher.isListening {
            voiceDispatcher.cancel()
        }
    }

    private func toggleVoiceHoldForAccessibility() {
        let action = voiceInteraction.toggleForAccessibility()
        applyVoiceTransitionAction(action)
    }

    // MARK: - Per-Session Draft Attachment Restoration, Multi-Media / File Importer, 720p Video & ImageIO

    private func attachmentKind(for ref: ArtifactRef, durationSeconds: Double? = nil) -> ComposerAttachmentKind {
        if ref.isImage { return .image }
        if ref.isVideo { return .video(durationSeconds: durationSeconds) }
        return .file
    }

    private func restoreDraftState(for targetSessionId: String) {
        composerText = store.composerDraft(for: targetSessionId)
        let savedAttachments = store.composerDraftAttachments(for: targetSessionId)
        #if canImport(UIKit)
        pendingAttachments = savedAttachments.map { draft in
            let thumb = draft.thumbnailData.flatMap { UIImage(data: $0) }
            return PendingComposerAttachment(
                id: draft.id,
                filename: draft.ref.filename ?? draft.ref.artifactId,
                mimeType: draft.ref.mime,
                byteSize: draft.ref.byteSize,
                kind: attachmentKind(for: draft.ref, durationSeconds: draft.durationSeconds),
                thumbnailData: draft.thumbnailData,
                thumbnail: thumb,
                retryData: nil,
                localTempFileURL: nil,
                state: .uploaded(draft.ref)
            )
        }
        // Gracefully hydrate missing image thumbnails via Hub artifact cache/fetch (skip videos/files).
        let missingImageThumbs = savedAttachments.filter { $0.thumbnailData == nil && $0.ref.isImage }
        if !missingImageThumbs.isEmpty {
            Task { @MainActor in
                for draft in missingImageThumbs {
                    guard let rawData = try? await store.fetchArtifactData(
                        artifactId: draft.ref.artifactId,
                        downloadUrl: draft.ref.downloadUrl
                    ), !rawData.isEmpty else { continue }
                    let processed = await Task.detached(priority: .utility) {
                        Self.downsamplePhotoWithImageIO(rawData: rawData)
                    }.value
                    guard let thumbBytes = processed.thumbnailData else { continue }
                    let updated = ComposerDraftAttachment(
                        id: draft.id,
                        ref: draft.ref,
                        thumbnailData: thumbBytes,
                        durationSeconds: draft.durationSeconds
                    )
                    if store.composerDraftAttachments(for: targetSessionId).contains(where: { $0.id == draft.id }) {
                        store.appendComposerDraftAttachment(updated, for: targetSessionId)
                        if sessionId == targetSessionId,
                           let idx = pendingAttachments.firstIndex(where: { $0.id == draft.id }) {
                            let img = processed.thumbnailCGImage.map { UIImage(cgImage: $0) } ?? UIImage(data: thumbBytes)
                            pendingAttachments[idx].thumbnailData = thumbBytes
                            pendingAttachments[idx].thumbnail = img
                        }
                    }
                }
            }
        }
        #else
        pendingAttachments = savedAttachments.map { draft in
            PendingComposerAttachment(
                id: draft.id,
                filename: draft.ref.filename ?? draft.ref.artifactId,
                mimeType: draft.ref.mime,
                byteSize: draft.ref.byteSize,
                kind: attachmentKind(for: draft.ref, durationSeconds: draft.durationSeconds),
                thumbnailData: draft.thumbnailData,
                retryData: nil,
                localTempFileURL: nil,
                state: .uploaded(draft.ref)
            )
        }
        #endif
    }

    private func removePendingAttachment(id: String) {
        if let idx = pendingAttachments.firstIndex(where: { $0.id == id }) {
            VideoAttachmentProcessor.cleanupTempFile(pendingAttachments[idx].localTempFileURL)
            pendingAttachments.remove(at: idx)
        }
        store.removeComposerDraftAttachment(id: id, for: sessionId)
    }

    private func cleanupAllPendingTempFiles() {
        for item in pendingAttachments {
            VideoAttachmentProcessor.cleanupTempFile(item.localTempFileURL)
        }
    }

    #if canImport(UIKit)
    private func handlePastedClipboardImages(_ payloads: [ClipboardImagePayload]) {
        guard !payloads.isEmpty else { return }
        Haptics.light()
        let targetSessionId = sessionId
        Task {
            for payload in payloads {
                await uploadRawImageData(
                    payload.data,
                    filename: payload.filename,
                    targetSessionId: targetSessionId
                )
            }
        }
    }

    private func pasteClipboardImagesFromMenu() {
        let pasteboard = UIPasteboard.general
        guard pasteboard.hasImages else {
            Haptics.warning()
            showComposerFeedback(L10n.t(
                "No image found on clipboard",
                "剪贴板中暂无图片"
            ))
            return
        }
        let providers = pasteboard.itemProviders
        let fallbackItems = PasteAwareComposerTextView.extractSynchronousFallbackItems(
            from: pasteboard,
            onlyWhenProvidersLackImages: providers
        )
        let targetSessionId = sessionId
        Task { @MainActor in
            let payloads = await PasteAwareComposerTextView.extractClipboardImagePayloads(
                itemProviders: providers,
                synchronousFallback: fallbackItems
            )
            guard !payloads.isEmpty else {
                Haptics.warning()
                showComposerFeedback(L10n.t(
                    "Could not read image from clipboard",
                    "无法读取剪贴板中的图片"
                ))
                return
            }
            for payload in payloads {
                await uploadRawImageData(
                    payload.data,
                    filename: payload.filename,
                    targetSessionId: targetSessionId
                )
            }
        }
    }
    #endif

    private func consumePendingShareHandoffIfNeeded() {
        guard !isSessionReadOnly, let handoff = store.pendingShareHandoff else { return }
        store.pendingShareHandoff = nil
        let cleanText = handoff.draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanText.isEmpty {
            if composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                composerText = cleanText
            } else {
                composerText = composerText.trimmingCharacters(in: .newlines) + "\n\n" + cleanText
            }
        }
        if let imageData = handoff.imageData, !imageData.isEmpty {
            let targetSessionId = sessionId
            Task {
                await uploadRawImageData(
                    imageData,
                    filename: handoff.imageFilename,
                    targetSessionId: targetSessionId
                )
            }
        }
        isComposerFocused = true
    }

    private func uploadRawImageData(
        _ rawData: Data,
        filename: String? = nil,
        targetSessionId explicitSessionId: String? = nil
    ) async {
        let targetSessionId = explicitSessionId ?? sessionId
        let attachmentId = UUID().uuidString
        let processed = await Task.detached(priority: .userInitiated) {
            Self.downsamplePhotoWithImageIO(rawData: rawData)
        }.value

        let resolvedFilename = filename ?? "photo-\(Int(Date().timeIntervalSince1970)).\(processed.fileExtension)"
        if sessionId == targetSessionId {
            #if canImport(UIKit)
            let thumbImage = processed.thumbnailCGImage.map { UIImage(cgImage: $0) }
                ?? processed.thumbnailData.flatMap { UIImage(data: $0) }
            pendingAttachments.append(PendingComposerAttachment(
                id: attachmentId,
                filename: resolvedFilename,
                mimeType: processed.mimeType,
                byteSize: processed.uploadData.count,
                kind: .image,
                thumbnailData: processed.thumbnailData,
                thumbnail: thumbImage,
                retryData: processed.uploadData,
                localTempFileURL: nil,
                state: .uploading
            ))
            #else
            pendingAttachments.append(PendingComposerAttachment(
                id: attachmentId,
                filename: resolvedFilename,
                mimeType: processed.mimeType,
                byteSize: processed.uploadData.count,
                kind: .image,
                thumbnailData: processed.thumbnailData,
                retryData: processed.uploadData,
                localTempFileURL: nil,
                state: .uploading
            ))
            #endif
        }

        await performAttachmentUpload(
            attachmentId: attachmentId,
            data: processed.uploadData,
            mimeType: processed.mimeType,
            filename: resolvedFilename,
            thumbnailData: processed.thumbnailData,
            durationSeconds: nil,
            targetSessionId: targetSessionId
        )
    }

    private func attachPickedMediaItem(_ item: PhotosPickerItem, targetSessionId: String) async {
        if VideoAttachmentProcessor.isVideoPickerItem(item) {
            await attachPickedVideoItem(item, targetSessionId: targetSessionId)
            return
        }
        guard let rawData = try? await item.loadTransferable(type: Data.self), !rawData.isEmpty else {
            return
        }
        await uploadRawImageData(
            rawData,
            filename: nil,
            targetSessionId: targetSessionId
        )
    }

    private func attachPickedVideoItem(_ item: PhotosPickerItem, targetSessionId: String) async {
        let attachmentId = UUID().uuidString
        let placeholderName = "video-\(Int(Date().timeIntervalSince1970)).mp4"
        if sessionId == targetSessionId {
            #if canImport(UIKit)
            pendingAttachments.append(PendingComposerAttachment(
                id: attachmentId,
                filename: placeholderName,
                mimeType: "video/mp4",
                byteSize: 0,
                kind: .video(durationSeconds: nil),
                thumbnailData: nil,
                thumbnail: nil,
                retryData: nil,
                localTempFileURL: nil,
                state: .processing
            ))
            #else
            pendingAttachments.append(PendingComposerAttachment(
                id: attachmentId,
                filename: placeholderName,
                mimeType: "video/mp4",
                byteSize: 0,
                kind: .video(durationSeconds: nil),
                thumbnailData: nil,
                retryData: nil,
                localTempFileURL: nil,
                state: .processing
            ))
            #endif
        }
        activeUploadCount += 1
        defer { activeUploadCount = max(0, activeUploadCount - 1) }

        do {
            guard let picked = try await item.loadTransferable(type: PickedMovieTransferable.self) else {
                throw VideoPreparationError.unreadableVideo
            }
            let prepared = try await VideoAttachmentProcessor.prepareVideo(
                from: picked.url,
                originalFilename: placeholderName,
                ownsSourceFile: true
            )
            await finalizePreparedVideoAndUpload(
                attachmentId: attachmentId,
                prepared: prepared,
                targetSessionId: targetSessionId
            )
        } catch {
            if sessionId == targetSessionId {
                pendingAttachments.removeAll(where: { $0.id == attachmentId })
            }
            Haptics.error()
            showComposerFeedback(
                (error as? VideoPreparationError)?.localizedBannerMessage ?? error.localizedDescription,
                isError: true
            )
        }
    }

    private func handleFileImportResult(_ result: Result<[URL], Error>) {
        switch result {
        case .failure(let err):
            Haptics.error()
            showComposerFeedback(err.localizedDescription, isError: true)
        case .success(let urls):
            let targetSessionId = sessionId
            Task {
                for url in urls.prefix(5) {
                    await attachFileURL(url, targetSessionId: targetSessionId)
                }
            }
        }
    }

    private func attachFileURL(_ url: URL, targetSessionId: String) async {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }

        let filename = url.lastPathComponent
        let utType = UTType(filenameExtension: url.pathExtension)
        let mime = utType?.preferredMIMEType ?? "application/octet-stream"

        if VideoAttachmentProcessor.isVideoFileURL(url, mimeType: mime) {
            let attachmentId = UUID().uuidString
            if sessionId == targetSessionId {
                #if canImport(UIKit)
                pendingAttachments.append(PendingComposerAttachment(
                    id: attachmentId,
                    filename: filename,
                    mimeType: "video/mp4",
                    byteSize: 0,
                    kind: .video(durationSeconds: nil),
                    thumbnailData: nil,
                    thumbnail: nil,
                    retryData: nil,
                    localTempFileURL: nil,
                    state: .processing
                ))
                #else
                pendingAttachments.append(PendingComposerAttachment(
                    id: attachmentId,
                    filename: filename,
                    mimeType: "video/mp4",
                    byteSize: 0,
                    kind: .video(durationSeconds: nil),
                    thumbnailData: nil,
                    retryData: nil,
                    localTempFileURL: nil,
                    state: .processing
                ))
                #endif
            }
            activeUploadCount += 1
            defer { activeUploadCount = max(0, activeUploadCount - 1) }

            do {
                let prepared = try await VideoAttachmentProcessor.prepareVideo(
                    from: url,
                    originalFilename: filename,
                    ownsSourceFile: false
                )
                await finalizePreparedVideoAndUpload(
                    attachmentId: attachmentId,
                    prepared: prepared,
                    targetSessionId: targetSessionId
                )
            } catch {
                if sessionId == targetSessionId {
                    pendingAttachments.removeAll(where: { $0.id == attachmentId })
                }
                Haptics.error()
                showComposerFeedback(
                (error as? VideoPreparationError)?.localizedBannerMessage ?? error.localizedDescription,
                isError: true
            )
            }
            return
        }

        guard let data = try? Data(contentsOf: url), !data.isEmpty else {
            Haptics.error()
            showComposerFeedback(L10n.t("Unable to read selected file.", "无法读取所选文件。"), isError: true)
            return
        }

        if case .exceedsMaxSize(let actual, let limit) = VideoUploadPolicy.validateFinalUploadSize(byteCount: data.count) {
            Haptics.error()
            let actualStr = ByteCountFormatter.string(fromByteCount: Int64(actual), countStyle: .file)
            let limitStr = ByteCountFormatter.string(fromByteCount: Int64(limit), countStyle: .file)
            showComposerFeedback(
                L10n.t(
                    "File is \(actualStr), exceeding the \(limitStr) upload limit.",
                    "文件大小为 \(actualStr)，已超过 \(limitStr) 上传上限。"
                ),
                isError: true
            )
            return
        }

        if mime.hasPrefix("image/") {
            await uploadRawImageData(data, filename: filename, targetSessionId: targetSessionId)
            return
        }

        let attachmentId = UUID().uuidString
        if sessionId == targetSessionId {
            #if canImport(UIKit)
            pendingAttachments.append(PendingComposerAttachment(
                id: attachmentId,
                filename: filename,
                mimeType: mime,
                byteSize: data.count,
                kind: .file,
                thumbnailData: nil,
                thumbnail: nil,
                retryData: data,
                localTempFileURL: nil,
                state: .uploading
            ))
            #else
            pendingAttachments.append(PendingComposerAttachment(
                id: attachmentId,
                filename: filename,
                mimeType: mime,
                byteSize: data.count,
                kind: .file,
                thumbnailData: nil,
                retryData: data,
                localTempFileURL: nil,
                state: .uploading
            ))
            #endif
        }

        await performAttachmentUpload(
            attachmentId: attachmentId,
            data: data,
            mimeType: mime,
            filename: filename,
            thumbnailData: nil,
            durationSeconds: nil,
            targetSessionId: targetSessionId
        )
    }

    private func finalizePreparedVideoAndUpload(
        attachmentId: String,
        prepared: PreparedVideoAttachment,
        targetSessionId: String
    ) async {
        // If user removed the pending chip while transcoding, clean up the temp file immediately and abort upload.
        if sessionId == targetSessionId && !pendingAttachments.contains(where: { $0.id == attachmentId }) {
            VideoAttachmentProcessor.cleanupTempFile(prepared.fileURL)
            return
        }

        if sessionId == targetSessionId,
           let idx = pendingAttachments.firstIndex(where: { $0.id == attachmentId }) {
            pendingAttachments[idx].filename = prepared.filename
            pendingAttachments[idx].mimeType = prepared.mimeType
            pendingAttachments[idx].byteSize = prepared.byteSize
            pendingAttachments[idx].kind = .video(durationSeconds: prepared.durationSeconds)
            pendingAttachments[idx].thumbnailData = prepared.thumbnailData
            #if canImport(UIKit)
            pendingAttachments[idx].thumbnail = prepared.thumbnailImage
            #endif
            pendingAttachments[idx].localTempFileURL = prepared.fileURL
            pendingAttachments[idx].state = .uploading
        }

        do {
            let videoBytes = try Data(contentsOf: prepared.fileURL, options: [.mappedIfSafe])
            let uploaded = try await store.uploadAttachment(
                data: videoBytes,
                mimeType: prepared.mimeType,
                sessionId: targetSessionId,
                filename: prepared.filename
            )
            VideoAttachmentProcessor.cleanupTempFile(prepared.fileURL)
            let draft = ComposerDraftAttachment(
                id: attachmentId,
                ref: uploaded,
                thumbnailData: prepared.thumbnailData,
                durationSeconds: prepared.durationSeconds
            )
            store.appendComposerDraftAttachment(draft, for: targetSessionId)
            if sessionId == targetSessionId,
               let idx = pendingAttachments.firstIndex(where: { $0.id == attachmentId }) {
                pendingAttachments[idx].localTempFileURL = nil
                pendingAttachments[idx].state = .uploaded(uploaded)
            }
            Haptics.success()
        } catch {
            if sessionId == targetSessionId,
               let idx = pendingAttachments.firstIndex(where: { $0.id == attachmentId }) {
                pendingAttachments[idx].state = .failed(error.localizedDescription)
            } else {
                VideoAttachmentProcessor.cleanupTempFile(prepared.fileURL)
            }
            Haptics.error()
        }
    }

    private func performAttachmentUpload(
        attachmentId: String,
        data: Data,
        mimeType: String,
        filename: String,
        thumbnailData: Data?,
        durationSeconds: Double?,
        targetSessionId: String
    ) async {
        activeUploadCount += 1
        defer { activeUploadCount = max(0, activeUploadCount - 1) }

        do {
            let uploaded = try await store.uploadAttachment(
                data: data,
                mimeType: mimeType,
                sessionId: targetSessionId,
                filename: filename
            )
            let draft = ComposerDraftAttachment(
                id: attachmentId,
                ref: uploaded,
                thumbnailData: thumbnailData,
                durationSeconds: durationSeconds
            )
            store.appendComposerDraftAttachment(draft, for: targetSessionId)
            if sessionId == targetSessionId,
               let idx = pendingAttachments.firstIndex(where: { $0.id == attachmentId }) {
                pendingAttachments[idx].retryData = nil
                pendingAttachments[idx].state = .uploaded(uploaded)
            }
            Haptics.success()
        } catch {
            if sessionId == targetSessionId,
               let idx = pendingAttachments.firstIndex(where: { $0.id == attachmentId }) {
                pendingAttachments[idx].state = .failed(error.localizedDescription)
            }
            Haptics.error()
        }
    }

    private func retryUploadAttachment(id: String, targetSessionId: String) async {
        guard let idx = pendingAttachments.firstIndex(where: { $0.id == id }) else { return }
        let item = pendingAttachments[idx]
        pendingAttachments[idx].state = .uploading

        if let tempURL = item.localTempFileURL {
            activeUploadCount += 1
            defer { activeUploadCount = max(0, activeUploadCount - 1) }
            do {
                let bytes = try Data(contentsOf: tempURL, options: [.mappedIfSafe])
                let uploaded = try await store.uploadAttachment(
                    data: bytes,
                    mimeType: item.mimeType,
                    sessionId: targetSessionId,
                    filename: item.filename
                )
                VideoAttachmentProcessor.cleanupTempFile(tempURL)
                let duration: Double? = {
                    if case .video(let d) = item.kind { return d }
                    return nil
                }()
                let draft = ComposerDraftAttachment(
                    id: id,
                    ref: uploaded,
                    thumbnailData: item.thumbnailData,
                    durationSeconds: duration
                )
                store.appendComposerDraftAttachment(draft, for: targetSessionId)
                if sessionId == targetSessionId,
                   let currentIdx = pendingAttachments.firstIndex(where: { $0.id == id }) {
                    pendingAttachments[currentIdx].localTempFileURL = nil
                    pendingAttachments[currentIdx].state = .uploaded(uploaded)
                }
                Haptics.success()
            } catch {
                if sessionId == targetSessionId,
                   let currentIdx = pendingAttachments.firstIndex(where: { $0.id == id }) {
                    pendingAttachments[currentIdx].state = .failed(error.localizedDescription)
                }
                Haptics.error()
            }
            return
        }

        guard let data = item.retryData else {
            pendingAttachments[idx].state = .failed("Missing attachment data")
            return
        }
        await performAttachmentUpload(
            attachmentId: id,
            data: data,
            mimeType: item.mimeType,
            filename: item.filename,
            thumbnailData: item.thumbnailData,
            durationSeconds: nil,
            targetSessionId: targetSessionId
        )
    }

    private nonisolated static func downsamplePhotoWithImageIO(rawData: Data) -> DownsampledPhotoPayload {
        guard let source = CGImageSourceCreateWithData(rawData as CFData, nil) else {
            return DownsampledPhotoPayload(
                uploadData: rawData,
                mimeType: detectImageMime(from: rawData),
                fileExtension: "jpg",
                thumbnailCGImage: nil,
                thumbnailData: nil
            )
        }

        let thumbOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 168,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        let thumbCG = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary)
        let thumbJPEG = thumbCG.flatMap { encodeCGImageToJPEG($0, quality: 0.72) }

        let uploadOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 2048,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        if let uploadCG = CGImageSourceCreateThumbnailAtIndex(source, 0, uploadOptions as CFDictionary),
           let jpegData = encodeCGImageToJPEG(uploadCG, quality: 0.82) {
            return DownsampledPhotoPayload(
                uploadData: jpegData,
                mimeType: "image/jpeg",
                fileExtension: "jpg",
                thumbnailCGImage: thumbCG,
                thumbnailData: thumbJPEG
            )
        }

        let mime = detectImageMime(from: rawData)
        let ext: String = switch mime {
        case "image/png": "png"
        case "image/webp": "webp"
        default: "jpg"
        }
        return DownsampledPhotoPayload(
            uploadData: rawData,
            mimeType: mime,
            fileExtension: ext,
            thumbnailCGImage: thumbCG,
            thumbnailData: thumbJPEG
        )
    }

    private nonisolated static func encodeCGImageToJPEG(_ cgImage: CGImage, quality: CGFloat) -> Data? {
        #if canImport(UIKit)
        return UIImage(cgImage: cgImage).jpegData(compressionQuality: quality)
        #else
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
            return nil
        }
        let props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
        CGImageDestinationAddImage(dest, cgImage, props as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
        #endif
    }

    private nonisolated static func detectImageMime(from data: Data) -> String {
        guard data.count >= 12 else { return "image/jpeg" }
        let bytes = [UInt8](data.prefix(12))
        if bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47 {
            return "image/png"
        }
        if bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
            return "image/jpeg"
        }
        if bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x46
            && bytes[8] == 0x57 && bytes[9] == 0x45 && bytes[10] == 0x42 && bytes[11] == 0x50 {
            return "image/webp"
        }
        return "image/jpeg"
    }
}

// MARK: - Unified Searchable `/` Slash Hub (Plan Mode + Native Commands + Prompt Templates + CLI Skills)

private struct NativeSlashCommandsSheet: View {
    @Bindable var store: MultiHubStore
    let botId: String?
    let capabilities: ProviderNativeCapabilitiesSnapshot?
    let isRunning: Bool
    let isCompacting: Bool
    let isSwitchingMode: Bool
    let initialTemplate: PromptTemplateSummary?
    let onTogglePlanMode: () -> Void
    let onSelectCommand: (ProviderSlashCommand) -> Void
    let onInsertTemplatePrompt: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var selectedDetent: PresentationDetent = .large
    @State private var searchQuery: String = ""
    @State private var selectedTemplateCategory: PromptTemplateCategory? = nil
    @State private var isLoadingTemplates = false
    @State private var isLoadingTemplateDetail = false
    @State private var selectedTemplate: PromptTemplateDetail? = nil
    @State private var variableValues: [String: String] = [:]

    private var supportsPlanToggle: Bool {
        capabilities?.supportsPlanToggle == true
    }

    private var isPlanMode: Bool {
        capabilities?.isPlanMode == true
    }

    private var showPlanSection: Bool {
        supportsPlanToggle && UnifiedSlashHubHelper.matchesPlanMode(query: searchQuery)
    }

    private var filteredCommands: (primary: [ProviderSlashCommand], skills: [ProviderSlashCommand]) {
        guard let caps = capabilities else { return ([], []) }
        let raw = caps.filteredCommands(query: searchQuery, includeSkillsWhenEmpty: true)
        let primary = supportsPlanToggle
            ? raw.primary.filter { !ProviderNativeCapabilitiesSnapshot.isPlanToggleCommand($0) }
            : raw.primary
        return (primary, raw.skills)
    }

    private var filteredTemplates: [PromptTemplateSummary] {
        UnifiedSlashHubHelper.filterTemplates(
            store.promptTemplates,
            query: searchQuery,
            category: selectedTemplateCategory
        )
    }

    private var hasAnyVisibleContent: Bool {
        showPlanSection
            || !filteredCommands.primary.isEmpty
            || !filteredTemplates.isEmpty
            || !filteredCommands.skills.isEmpty
            || isLoadingTemplates
    }

    var body: some View {
        NavigationStack {
            Group {
                if let detail = selectedTemplate {
                    PromptTemplateFillFormView(
                        detail: detail,
                        variableValues: $variableValues,
                        isLoadingDetail: isLoadingTemplateDetail,
                        onInsert: { rendered in
                            onInsertTemplatePrompt(rendered)
                        }
                    )
                } else {
                    slashHubListView
                }
            }
            .navigationTitle(selectedTemplate?.title ?? L10n.t("Slash Hub", "快捷指令与模板"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if selectedTemplate != nil {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            Haptics.selection()
                            selectedTemplate = nil
                            variableValues = [:]
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "chevron.left")
                                    .font(.caption.weight(.semibold))
                                Text(L10n.t("Back", "返回"))
                            }
                        }
                        .accessibilityIdentifier("prompt-templates-back-button")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                        .accessibilityIdentifier("slash-hub-done-button")
                }
            }
            .task {
                if store.promptTemplates.isEmpty && !store.promptTemplatesUnsupportedByHub {
                    isLoadingTemplates = true
                    _ = await store.fetchPromptTemplates(botId: botId)
                    isLoadingTemplates = false
                }
                if let initialTemplate {
                    await openTemplate(initialTemplate, insertImmediatelyIfNoVars: false)
                }
            }
        }
        .presentationDetents([.medium, .large], selection: $selectedDetent)
        .presentationDragIndicator(.visible)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("native-slash-commands-sheet")
    }

    private var slashHubListView: some View {
        List {
            if showPlanSection {
                Section(L10n.t("Plan Mode", "规划模式")) {
                    Button {
                        Haptics.selection()
                        onTogglePlanMode()
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "ruler")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(isPlanMode ? NousTheme.accent : NousTheme.inkSecondary)
                                .frame(width: 28, height: 28)
                                .background(
                                    isPlanMode ? NousTheme.accentSoft : NousTheme.surfaceSubtle,
                                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                                )

                            VStack(alignment: .leading, spacing: 2) {
                                Text("/plan")
                                    .font(.subheadline.monospaced().weight(.semibold))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Text(L10n.t(
                                    "Read-only design first before modifying files",
                                    "先输出方案设计，不直接修改文件"
                                ))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(2)
                            }

                            Spacer(minLength: 4)

                            Text(isPlanMode ? L10n.t("ON", "已开启") : L10n.t("OFF", "已关闭"))
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(isPlanMode ? NousTheme.primaryButtonFg : NousTheme.inkSecondary)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(
                                    isPlanMode ? NousTheme.primaryButtonBg : NousTheme.surfaceSubtle,
                                    in: Capsule()
                                )
                        }
                        .padding(.vertical, 3)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isSwitchingMode)
                    .listRowBackground(NousTheme.cardBackground)
                    .accessibilityIdentifier("slash-hub-plan-toggle")
                }
            }

            if !filteredCommands.primary.isEmpty, let caps = capabilities {
                Section {
                    ForEach(filteredCommands.primary) { cmd in
                        commandRow(cmd)
                    }
                } header: {
                    HStack(spacing: 6) {
                        Text(L10n.t("Native Commands", "原生指令"))
                        Text(caps.providerShortBadge)
                            .font(.caption2.monospaced().weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(NousTheme.accentSoft, in: Capsule())
                        if caps.isFallbackSource {
                            Text(L10n.t("Baseline", "基线"))
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(NousTheme.inkTertiary)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(NousTheme.surfaceSubtle, in: Capsule())
                        }
                    }
                }
            }

            if !store.promptTemplatesUnsupportedByHub && (!store.promptTemplates.isEmpty || isLoadingTemplates) {
                Section {
                    if !store.promptTemplates.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                templateCategoryChip(title: L10n.t("All", "全部"), category: nil, idSuffix: "all")
                                ForEach(PromptTemplateCategory.standardCategories) { cat in
                                    templateCategoryChip(
                                        title: PromptTemplateDisplayHelper.categoryLabel(cat),
                                        category: cat,
                                        idSuffix: cat.rawValue
                                    )
                                }
                            }
                            .padding(.vertical, 2)
                        }
                        .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                        .listRowBackground(NousTheme.cardBackground)
                    }

                    if isLoadingTemplates && store.promptTemplates.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(L10n.t("Loading prompt templates…", "正在加载提示词模板…"))
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        .listRowBackground(NousTheme.cardBackground)
                    } else if filteredTemplates.isEmpty {
                        Text(L10n.t("No matching templates", "暂无匹配的提示词模板"))
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkTertiary)
                            .listRowBackground(NousTheme.cardBackground)
                    } else {
                        ForEach(filteredTemplates) { tpl in
                            templateRow(tpl)
                        }
                    }
                } header: {
                    Text(L10n.t("Prompt Templates", "提示词模板"))
                }
            }

            if !filteredCommands.skills.isEmpty {
                Section(L10n.t("CLI Skills", "CLI 技能")) {
                    ForEach(filteredCommands.skills) { cmd in
                        commandRow(cmd)
                    }
                }
            }

            if !hasAnyVisibleContent {
                ContentUnavailableView(
                    L10n.t("No Matching Commands or Templates", "未找到匹配的指令或模板"),
                    systemImage: "magnifyingglass"
                )
            }
        }
        .listStyle(.insetGrouped)
        .nousGroupedFormStyle()
        .accessibilityIdentifier("slash-hub-list")
        .searchable(
            text: $searchQuery,
            placement: .navigationBarDrawer(displayMode: .always),
            prompt: L10n.t("Search /plan, commands, templates & skills…", "搜索 /plan、指令、提示词模板或技能…")
        )
    }

    private func templateCategoryChip(title: String, category: PromptTemplateCategory?, idSuffix: String) -> some View {
        let isSelected = selectedTemplateCategory == category
        return Button {
            Haptics.selection()
            selectedTemplateCategory = category
        } label: {
            Text(title)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                    isSelected ? NousTheme.primaryButtonBg : NousTheme.surfaceSubtle,
                    in: Capsule()
                )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("prompt-templates-category-\(idSuffix)")
    }

    private func templateRow(_ tpl: PromptTemplateSummary) -> some View {
        let placeholderCount = max(
            tpl.variables.count,
            tpl.body.map { PromptTemplateInterpolator.extractPlaceholders(from: $0).count } ?? 0
        )

        return Button {
            Haptics.selection()
            Task { await openTemplate(tpl, insertImmediatelyIfNoVars: true) }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .center, spacing: 6) {
                    Text(tpl.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    Text(PromptTemplateDisplayHelper.scopeLabel(tpl.scope))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PromptTemplateDisplayHelper.scopeTint(tpl.scope))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(PromptTemplateDisplayHelper.scopeTint(tpl.scope).opacity(0.14), in: Capsule())

                    Image(systemName: placeholderCount > 0 ? "chevron.right" : "text.insert")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                }

                if !tpl.description.isEmpty {
                    Text(tpl.description)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }

                HStack(spacing: 8) {
                    Text("/\(tpl.slug)")
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkTertiary)

                    Text(PromptTemplateDisplayHelper.categoryLabel(tpl.category))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.inkSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(NousTheme.surfaceElevated, in: Capsule())

                    if placeholderCount > 0 {
                        Label(
                            L10n.t("\(placeholderCount) vars", "\(placeholderCount) 个变量"),
                            systemImage: "curlybraces"
                        )
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.accent)
                    }
                    Spacer(minLength: 0)
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(NousTheme.cardBackground)
        .accessibilityIdentifier("prompt-template-row-\(tpl.slug)")
    }

    private func openTemplate(_ summary: PromptTemplateSummary, insertImmediatelyIfNoVars: Bool) async {
        let immediate = summary.toDetail()
        if let immediate, insertImmediatelyIfNoVars && immediate.resolvedVariables.isEmpty {
            Haptics.success()
            onInsertTemplatePrompt(immediate.body)
            return
        }
        if let immediate {
            applySelectedTemplate(immediate)
        }
        isLoadingTemplateDetail = true
        let full = await store.fetchPromptTemplateDetail(slug: summary.slug, botId: botId)
        isLoadingTemplateDetail = false

        if let resolved = full ?? immediate {
            if insertImmediatelyIfNoVars && resolved.resolvedVariables.isEmpty {
                Haptics.success()
                onInsertTemplatePrompt(resolved.body)
            } else {
                applySelectedTemplate(resolved)
            }
        }
    }

    private func applySelectedTemplate(_ detail: PromptTemplateDetail) {
        selectedTemplate = detail
        var initial: [String: String] = [:]
        for v in detail.resolvedVariables {
            if let existing = variableValues[v.name], !existing.isEmpty {
                initial[v.name] = existing
            } else if let def = v.defaultValue, !def.isEmpty {
                initial[v.name] = def
            }
        }
        variableValues = initial
    }

    @ViewBuilder
    private func commandRow(_ cmd: ProviderSlashCommand) -> some View {
        let isCompactCmd = cmd.name.lowercased() == "compact" || cmd.semanticTags.contains("compact")
        let disabled = isCompactCmd && (isRunning || isCompacting)

        Button {
            guard !disabled else { return }
            onSelectCommand(cmd)
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text("/\(cmd.name)")
                        .font(.subheadline.monospaced().weight(.semibold))
                        .foregroundStyle(disabled ? NousTheme.inkTertiary : NousTheme.inkPrimary)

                    if let hint = cmd.inputHint, !hint.isEmpty {
                        Text(hint)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkTertiary)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 4)

                    Text(actionBadgeText(for: cmd))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(cmd.action == .modeToggle || cmd.action == .immediate ? NousTheme.accent : NousTheme.inkSecondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            (cmd.action == .modeToggle || cmd.action == .immediate ? NousTheme.accentSoft : NousTheme.surfaceSubtle),
                            in: Capsule()
                        )
                }

                if !cmd.description.isEmpty {
                    Text(cmd.description)
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(2)
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .listRowBackground(NousTheme.cardBackground)
        .accessibilityIdentifier("native-slash-row-\(cmd.name)")
    }

    private func actionBadgeText(for cmd: ProviderSlashCommand) -> String {
        switch cmd.action {
        case .modeToggle:
            return L10n.t("Mode", "切模式")
        case .immediate:
            return L10n.t("Run", "立即执行")
        case .nousRemap:
            return cmd.remapTarget.map { "→ \($0)" } ?? L10n.t("Nous", "快捷")
        case .promptPrefix, .blocked:
            return L10n.t("<args>", "<参数>")
        }
    }
}

#if canImport(UIKit)
// MARK: - UIKit Paste-Aware Multiline Composer Input (1...6 Lines, CJK IME Safe, Image Paste)

private struct ComposerMultilineTextView: UIViewRepresentable {
    @Binding var text: String
    @Binding var isFocused: Bool
    let placeholder: String
    let maxLines: Int
    let colorScheme: ColorScheme
    let onPasteImages: ([ClipboardImagePayload]) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(text: $text, isFocused: $isFocused)
    }

    func makeUIView(context: Context) -> PasteAwareComposerTextView {
        let textView = PasteAwareComposerTextView()
        textView.backgroundColor = .clear
        textView.font = UIFont.preferredFont(forTextStyle: .body)
        textView.adjustsFontForContentSizeCategory = true
        textView.textColor = UIColor(NousTheme.inkPrimary)
        textView.tintColor = UIColor(NousTheme.accent)
        textView.textContainerInset = UIEdgeInsets(top: 12, left: 16, bottom: 2, right: 16)
        textView.textContainer.lineFragmentPadding = 0
        textView.isScrollEnabled = true
        textView.alwaysBounceVertical = false
        textView.showsHorizontalScrollIndicator = false
        textView.showsVerticalScrollIndicator = false
        textView.keyboardDismissMode = .interactive
        textView.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        textView.setContentHuggingPriority(.required, for: .vertical)
        textView.accessibilityIdentifier = "conversation-composer-input"
        textView.accessibilityHint = placeholder
        textView.placeholder = placeholder
        textView.maxLines = maxLines
        textView.onPasteImagePayloads = onPasteImages
        textView.delegate = context.coordinator
        textView.text = text
        textView.updatePlaceholderVisibility()
        return textView
    }

    func updateUIView(_ uiView: PasteAwareComposerTextView, context: Context) {
        context.coordinator.text = $text
        context.coordinator.isFocused = $isFocused

        uiView.onPasteImagePayloads = onPasteImages
        uiView.maxLines = maxLines
        if uiView.placeholder != placeholder {
            uiView.placeholder = placeholder
            uiView.accessibilityHint = placeholder
        }
        if context.coordinator.lastColorScheme != colorScheme {
            context.coordinator.lastColorScheme = colorScheme
            uiView.textColor = UIColor(NousTheme.inkPrimary)
            uiView.tintColor = UIColor(NousTheme.accent)
            uiView.updatePlaceholderAppearance()
        }

        // Preserve CJK / IME markedTextRange composition; only sync external programmatic changes
        if uiView.text != text {
            if text.isEmpty {
                uiView.unmarkText()
                uiView.text = ""
                uiView.invalidateIntrinsicContentSize()
            } else if uiView.markedTextRange == nil {
                uiView.text = text
                let endOffset = (text as NSString).length
                uiView.selectedRange = NSRange(location: endOffset, length: 0)
                uiView.invalidateIntrinsicContentSize()
            }
        }
        uiView.updatePlaceholderVisibility()

        // Race-free bidirectional focus sync
        if isFocused != context.coordinator.lastObservedFocus {
            context.coordinator.lastObservedFocus = isFocused
            if isFocused {
                if !uiView.isFirstResponder {
                    DispatchQueue.main.async { [weak uiView] in
                        guard let uiView, uiView.window != nil, !uiView.isFirstResponder else { return }
                        uiView.becomeFirstResponder()
                    }
                }
            } else if uiView.isFirstResponder {
                DispatchQueue.main.async { [weak uiView] in
                    guard let uiView, uiView.isFirstResponder else { return }
                    uiView.resignFirstResponder()
                }
            }
        }
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: PasteAwareComposerTextView,
        context: Context
    ) -> CGSize? {
        let fallbackWidth = uiView.bounds.width > 1 ? uiView.bounds.width : 320
        let targetWidth = max(1, proposal.width ?? fallbackWidth)
        let lineHeight = uiView.font?.lineHeight ?? UIFont.preferredFont(forTextStyle: .body).lineHeight
        let verticalInsets = uiView.textContainerInset.top + uiView.textContainerInset.bottom
        let minHeight = ceil(lineHeight + verticalInsets)
        let maxHeight = ceil(lineHeight * CGFloat(max(1, maxLines)) + verticalInsets)
        let fitted = uiView.sizeThatFits(CGSize(width: targetWidth, height: .greatestFiniteMagnitude)).height
        let clamped = min(max(ceil(fitted), minHeight), maxHeight)
        return CGSize(width: targetWidth, height: clamped)
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var text: Binding<String>
        var isFocused: Binding<Bool>
        var lastObservedFocus: Bool = false
        var lastColorScheme: ColorScheme? = nil

        init(text: Binding<String>, isFocused: Binding<Bool>) {
            self.text = text
            self.isFocused = isFocused
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            lastObservedFocus = true
            if !isFocused.wrappedValue {
                isFocused.wrappedValue = true
            }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            lastObservedFocus = false
            if isFocused.wrappedValue {
                isFocused.wrappedValue = false
            }
        }

        func textViewDidChange(_ textView: UITextView) {
            if let pasteTextView = textView as? PasteAwareComposerTextView {
                pasteTextView.updatePlaceholderVisibility()
            }
            let updated = textView.text ?? ""
            if text.wrappedValue != updated {
                text.wrappedValue = updated
            }
            textView.invalidateIntrinsicContentSize()
        }
    }
}

private struct SendableItemProviderBox: @unchecked Sendable {
    let provider: NSItemProvider
}

/// Custom `UITextView` subclass enabling native iOS screenshot / clipboard image paste (`paste(_:)` and
/// `paste(itemProviders:)`) without passively reading `UIPasteboard.general` contents on render.
final class PasteAwareComposerTextView: UITextView {
    var onPasteImagePayloads: (([ClipboardImagePayload]) -> Void)?
    var maxLines: Int = 6
    var placeholder: String = "" {
        didSet {
            placeholderLabel.text = placeholder
            updatePlaceholderVisibility()
        }
    }

    private let placeholderLabel: UILabel = {
        let label = UILabel()
        label.numberOfLines = 1
        label.lineBreakMode = .byTruncatingTail
        label.isUserInteractionEnabled = false
        label.isAccessibilityElement = false
        label.adjustsFontForContentSizeCategory = true
        label.font = UIFont.preferredFont(forTextStyle: .body)
        label.textColor = UIColor(NousTheme.inkTertiary)
        return label
    }()

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        addSubview(placeholderLabel)
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        addSubview(placeholderLabel)
    }

    func updatePlaceholderAppearance() {
        placeholderLabel.font = font ?? UIFont.preferredFont(forTextStyle: .body)
        placeholderLabel.textColor = UIColor(NousTheme.inkTertiary)
    }

    func updatePlaceholderVisibility() {
        let hasText = !(text ?? "").isEmpty || markedTextRange != nil
        placeholderLabel.isHidden = hasText
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let left = textContainerInset.left + textContainer.lineFragmentPadding
        let right = textContainerInset.right + textContainer.lineFragmentPadding
        let width = max(0, bounds.width - left - right)
        let height = ceil((font ?? UIFont.preferredFont(forTextStyle: .body)).lineHeight)
        placeholderLabel.frame = CGRect(
            x: left,
            y: textContainerInset.top,
            width: width,
            height: height
        )

        let overflows = contentSize.height > bounds.height + 2
        if showsVerticalScrollIndicator != overflows {
            showsVerticalScrollIndicator = overflows
        }
        if bounces != overflows {
            bounces = overflows
        }
        if !overflows && contentOffset.y != 0 {
            setContentOffset(.zero, animated: false)
        }
    }

    // Metadata-only check (`hasImages`) NEVER triggers iOS 16+ paste permission prompts
    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(UIResponderStandardEditActions.paste(_:)) {
            if UIPasteboard.general.hasImages {
                return true
            }
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func canPaste(_ itemProviders: [NSItemProvider]) -> Bool {
        if itemProviders.contains(where: { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }) {
            return true
        }
        return super.canPaste(itemProviders)
    }

    override func paste(_ sender: Any?) {
        let pasteboard = UIPasteboard.general
        if pasteboard.hasImages {
            let pastedText = pasteboard.hasStrings ? pasteboard.string : nil
            let providers = pasteboard.itemProviders
            let fallbackItems = Self.extractSynchronousFallbackItems(
                from: pasteboard,
                onlyWhenProvidersLackImages: providers
            )

            Task { @MainActor [weak self] in
                let payloads = await Self.extractClipboardImagePayloads(
                    itemProviders: providers,
                    synchronousFallback: fallbackItems
                )
                if !payloads.isEmpty {
                    self?.onPasteImagePayloads?(payloads)
                }
            }

            // Preserve text on mixed image+text clipboards without inserting raw NSTextAttachment blobs
            if let pastedText,
               !pastedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                insertText(pastedText)
            }
            return
        }
        super.paste(sender)
    }

    override func paste(itemProviders: [NSItemProvider]) {
        let imageProviders = itemProviders.filter {
            $0.hasItemConformingToTypeIdentifier(UTType.image.identifier)
        }
        let nonImageProviders = itemProviders.filter {
            !$0.hasItemConformingToTypeIdentifier(UTType.image.identifier)
        }

        if !imageProviders.isEmpty {
            Task { @MainActor [weak self] in
                let payloads = await Self.extractClipboardImagePayloads(
                    itemProviders: imageProviders,
                    synchronousFallback: []
                )
                if !payloads.isEmpty {
                    self?.onPasteImagePayloads?(payloads)
                }
            }
        }

        if !nonImageProviders.isEmpty {
            super.paste(itemProviders: nonImageProviders)
        } else if imageProviders.isEmpty {
            super.paste(itemProviders: itemProviders)
        }
    }

    /// Synchronously captures `UIPasteboard.images` ONLY during an authorized user paste gesture when
    /// `itemProviders` exposes no image UTIs (e.g. legacy or synthetic pasteboard payloads).
    @MainActor
    static func extractSynchronousFallbackItems(
        from pasteboard: UIPasteboard,
        onlyWhenProvidersLackImages providers: [NSItemProvider]
    ) -> [RawClipboardImageItem] {
        let hasImageProvider = providers.contains {
            $0.hasItemConformingToTypeIdentifier(UTType.image.identifier)
        }
        guard !hasImageProvider else { return [] }
        guard let images = pasteboard.images, !images.isEmpty else { return [] }
        return images.compactMap { image in
            if let png = image.pngData(), !png.isEmpty {
                return RawClipboardImageItem(data: png, suggestedTypeIdentifier: UTType.png.identifier)
            }
            if let jpg = image.jpegData(compressionQuality: 0.92), !jpg.isEmpty {
                return RawClipboardImageItem(data: jpg, suggestedTypeIdentifier: UTType.jpeg.identifier)
            }
            return nil
        }
    }

    @MainActor
    static func extractClipboardImagePayloads(
        itemProviders: [NSItemProvider],
        synchronousFallback: [RawClipboardImageItem]
    ) async -> [ClipboardImagePayload] {
        let boxes = itemProviders
            .filter { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
            .map { SendableItemProviderBox(provider: $0) }
        var rawItems: [RawClipboardImageItem] = []
        for box in boxes {
            if let item = await loadImageItem(from: box) {
                rawItems.append(item)
            }
        }
        if rawItems.isEmpty {
            rawItems = synchronousFallback
        }
        return ClipboardImagePayloadExtractor.normalizePayloads(rawItems)
    }

    /// Runs `nonisolated` because `NSItemProvider` invokes Objective-C completion handlers on arbitrary
    /// background dispatch queues, which would trip Swift 6's `@MainActor` runtime executor assertion.
    private nonisolated static func loadImageItem(from box: SendableItemProviderBox) async -> RawClipboardImageItem? {
        let provider = box.provider
        let suggestedName = provider.suggestedName
        for typeId in ClipboardImagePayloadExtractor.preferredImageTypeIdentifiers {
            if provider.hasItemConformingToTypeIdentifier(typeId) {
                let data: Data? = await withCheckedContinuation { continuation in
                    _ = provider.loadDataRepresentation(forTypeIdentifier: typeId) { data, _ in
                        continuation.resume(returning: data)
                    }
                }
                if let data, !data.isEmpty {
                    return RawClipboardImageItem(
                        data: data,
                        suggestedTypeIdentifier: typeId,
                        suggestedName: suggestedName
                    )
                }
            }
        }

        if provider.canLoadObject(ofClass: UIImage.self) {
            let imageData: Data? = await withCheckedContinuation { continuation in
                _ = provider.loadObject(ofClass: UIImage.self) { object, _ in
                    let image = object as? UIImage
                    let bytes = image?.pngData() ?? image?.jpegData(compressionQuality: 0.92)
                    continuation.resume(returning: bytes)
                }
            }
            if let imageData, !imageData.isEmpty {
                return RawClipboardImageItem(
                    data: imageData,
                    suggestedTypeIdentifier: UTType.png.identifier,
                    suggestedName: suggestedName
                )
            }
        }

        return nil
    }
}
#endif
