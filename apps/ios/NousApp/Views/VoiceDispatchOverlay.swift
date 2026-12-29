import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

private enum VoiceSpeechLocale: String, CaseIterable, Identifiable {
    case zhCN = "zh-CN"
    case enUS = "en-US"

    var id: String { rawValue }

    var locale: Locale {
        Locale(identifier: rawValue)
    }

    var shortLabel: String {
        switch self {
        case .zhCN: return "中文"
        case .enUS: return "EN"
        }
    }
}

private enum VoiceDispatchTarget: String, CaseIterable, Identifiable {
    case newSession
    case activeSession

    var id: String { rawValue }
}

struct VoiceDispatchOverlay: View {
    @Bindable var store: MultiHubStore
    let preferredBot: BotSummary?
    var initialBotQuery: String? = nil
    var autoStartListening: Bool = false
    let onDismiss: () -> Void

    @Environment(\.scenePhase) private var scenePhase

    @State private var dispatcher = VoiceDispatcher()
    @State private var selectedBotId: String? = nil
    @State private var editablePrompt: String = ""
    @State private var speechLocale: VoiceSpeechLocale = AppLocale.resolve() == .zhHans ? .zhCN : .enUS
    @State private var dispatchTarget: VoiceDispatchTarget = .newSession
    @State private var isDispatching = false
    @State private var dispatchError: String? = nil
    @State private var emptyAudioHint = false

    private var effectiveBot: BotSummary? {
        if let id = selectedBotId, let match = store.snapshot.bots.first(where: { $0.id == id }) {
            return match
        }
        if let query = initialBotQuery, let matched = store.resolveBot(matching: query) {
            return matched
        }
        return dispatcher.routedResult?.targetBot ?? preferredBot ?? store.snapshot.bots.first
    }

    private var activeSession: SessionSummary? {
        guard let sid = store.selectedSessionId else { return nil }
        return store.snapshot.sessions.first(where: { $0.id == sid && !$0.archived && $0.status != "closed" })
    }

    private var canDispatch: Bool {
        guard !isDispatching else { return false }
        let trimmed = editablePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if dispatchTarget == .activeSession, activeSession != nil {
            return true
        }
        return effectiveBot != nil
    }

    private var localizedSpeechError: String? {
        guard let raw = dispatcher.errorMessage, !raw.isEmpty else { return nil }
        let lower = raw.lowercased()
        if lower.contains("microphone permission") {
            return L10n.t(
                "Microphone permission is required for voice dispatch.",
                "需要麦克风权限才能使用语音派单。"
            )
        }
        if lower.contains("speech recognition permission") {
            return L10n.t(
                "Speech recognition permission is required.",
                "需要语音识别权限才能转写语音指令。"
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

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 14) {
                    // Recognition Status & CN/EN Speech Locale Picker
                    HStack(spacing: 8) {
                        Label(
                            dispatcher.usingOnDeviceRecognition
                                ? L10n.t("On-Device Speech", "端侧离线识别")
                                : L10n.t("Speech Recognition", "语音识别"),
                            systemImage: dispatcher.usingOnDeviceRecognition ? "lock.shield" : "waveform"
                        )
                        .font(.caption.weight(.medium))
                        .foregroundStyle(dispatcher.usingOnDeviceRecognition ? NousTheme.ok : NousTheme.inkSecondary)

                        Spacer()

                        Picker(L10n.t("Language", "识别语言"), selection: $speechLocale) {
                            ForEach(VoiceSpeechLocale.allCases) { loc in
                                Text(loc.shortLabel).tag(loc)
                            }
                        }
                        .pickerStyle(.segmented)
                        .frame(width: 112)
                        .accessibilityIdentifier("voice-locale-picker")
                    }
                    .padding(.horizontal)

                    // Optional Target Selector: New Session vs Currently Active Session
                    if let session = activeSession {
                        VStack(alignment: .leading, spacing: 6) {
                            Picker(L10n.t("Destination", "发送目标"), selection: $dispatchTarget) {
                                Text(L10n.t("New Session", "新建会话")).tag(VoiceDispatchTarget.newSession)
                                Text(L10n.t("Active Session", "当前会话")).tag(VoiceDispatchTarget.activeSession)
                            }
                            .pickerStyle(.segmented)
                            .accessibilityIdentifier("voice-target-picker")

                            if dispatchTarget == .activeSession {
                                HStack(spacing: 6) {
                                    Image(systemName: "bubble.left.and.bubble.right.fill")
                                        .font(.caption2)
                                        .foregroundStyle(NousTheme.accent)
                                    Text(session.displayTitle)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(NousTheme.inkSecondary)
                                        .lineLimit(1)
                                    Spacer()
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(NousTheme.accentSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                            }
                        }
                        .padding(.horizontal)
                    }

                    // Target Bot Picker Chips (shown when creating a new session)
                    if dispatchTarget == .newSession || activeSession == nil {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(store.snapshot.bots) { bot in
                                    let isSelected = effectiveBot?.id == bot.id
                                    Button {
                                        Haptics.selection()
                                        selectedBotId = bot.id
                                    } label: {
                                        HStack(spacing: 6) {
                                            BotMonogramAvatar(
                                                name: bot.name,
                                                seed: bot.slug,
                                                size: 20,
                                                invertedOnAccent: isSelected
                                            )
                                            Text(bot.name)
                                                .font(.caption.weight(.semibold))
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(isSelected ? NousTheme.primaryButtonBg : NousTheme.surfaceElevated, in: Capsule())
                                        .foregroundStyle(isSelected ? NousTheme.primaryButtonFg : NousTheme.inkPrimary)
                                    }
                                    .buttonStyle(CalmPressButtonStyle())
                                }
                            }
                            .padding(.horizontal)
                        }
                    }

                    // Live Audio Waveform Visualizer
                    AudioWaveformView(level: dispatcher.audioLevel, isListening: dispatcher.isListening)
                        .padding(.horizontal)

                    // Editable Transcript Card with Clean Placeholder Overlay
                    VStack(alignment: .leading, spacing: 4) {
                        Text(L10n.t("TRANSCRIPT", "语音转写内容"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkTertiary)
                        ZStack(alignment: .topLeading) {
                            TextEditor(text: $editablePrompt)
                                .font(.body)
                                .scrollContentBackground(.hidden)
                                .padding(10)
                                .frame(minHeight: 96, maxHeight: 150)

                            if editablePrompt.isEmpty {
                                Text(L10n.t(
                                    "Tap Speak Task or type instructions…",
                                    "点击“开始说话”或直接输入任务指令…"
                                ))
                                .font(.body)
                                .foregroundStyle(NousTheme.inkTertiary)
                                .padding(.horizontal, 15)
                                .padding(.vertical, 18)
                                .allowsHitTesting(false)
                            }
                        }
                        .calmCard(cornerRadius: 14, fill: NousTheme.surface, border: NousTheme.hairline)
                    }
                    .padding(.horizontal)

                    if let err = dispatchError {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(NousTheme.danger)
                            Text(err)
                                .font(.caption)
                                .foregroundStyle(NousTheme.danger)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 4)
                        }
                        .padding(10)
                        .calmCard(
                            cornerRadius: 11,
                            fill: NousTheme.danger.opacity(0.08),
                            border: NousTheme.danger.opacity(0.28)
                        )
                        .padding(.horizontal)
                        .accessibilityIdentifier("voice-dispatch-error-banner")
                    }

                    if let err = localizedSpeechError {
                        HStack(spacing: 8) {
                            Image(systemName: "info.circle")
                                .foregroundStyle(NousTheme.warn)
                            Text(err)
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 4)
                            if dispatcher.permissionDenied {
                                Button(L10n.t("Open Settings", "打开设置")) {
                                    #if canImport(UIKit)
                                    if let url = URL(string: UIApplication.openSettingsURLString) {
                                        UIApplication.shared.open(url)
                                    }
                                    #endif
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(NousTheme.primaryButtonBg)
                                .controlSize(.mini)
                                .accessibilityIdentifier("voice-open-settings-button")
                            }
                        }
                        .padding(.horizontal)
                    } else if emptyAudioHint {
                        HStack(spacing: 6) {
                            Image(systemName: "waveform.slash")
                                .foregroundStyle(NousTheme.inkTertiary)
                            Text(L10n.t(
                                "No speech detected — tap Speak Task to try again or edit text directly.",
                                "未检测到语音输入，可再次点击说话或直接编辑文本。"
                            ))
                            .font(.caption)
                            .foregroundStyle(NousTheme.inkSecondary)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal)
                        .accessibilityIdentifier("voice-empty-audio-hint")
                    }
                }
                .padding(.top, 12)
                .padding(.bottom, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                pinnedActionBar
            }
            .background(NousTheme.canvas)
            .navigationTitle(L10n.t("Voice Dispatch", "语音派单"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) {
                        dispatcher.cancel()
                        onDismiss()
                    }
                }
            }
            .onDisappear {
                dispatcher.cancel()
            }
            .onChange(of: scenePhase) { _, nextPhase in
                if nextPhase != .active && dispatcher.isListening {
                    dispatcher.cancel()
                }
            }
            .onChange(of: store.snapshot.bots) { _, _ in
                if selectedBotId == nil, let query = initialBotQuery, let matched = store.resolveBot(matching: query) {
                    selectedBotId = matched.id
                }
            }
            .onChange(of: editablePrompt) { _, nextPrompt in
                if !nextPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    emptyAudioHint = false
                }
            }
            .onChange(of: speechLocale) { _, nextLocale in
                guard dispatcher.isListening else { return }
                Haptics.selection()
                Task {
                    await dispatcher.startListening(
                        bots: store.snapshot.bots,
                        projects: store.snapshot.projects,
                        preferredBot: effectiveBot,
                        locale: nextLocale.locale
                    )
                }
            }
            .onChange(of: dispatcher.partialTranscript) { _, nextTranscript in
                guard !nextTranscript.isEmpty else { return }
                emptyAudioHint = false
                dispatchError = nil
                if let routed = dispatcher.routedResult {
                    editablePrompt = routed.prompt
                    if routed.matchedPrefix, let bot = routed.targetBot {
                        selectedBotId = bot.id
                    }
                } else {
                    editablePrompt = nextTranscript
                }
            }
            .task {
                if selectedBotId == nil, let query = initialBotQuery, let matched = store.resolveBot(matching: query) {
                    selectedBotId = matched.id
                }
                if autoStartListening && !store.isShowcaseMode {
                    await dispatcher.startListening(
                        bots: store.snapshot.bots,
                        projects: store.snapshot.projects,
                        preferredBot: effectiveBot,
                        locale: speechLocale.locale
                    )
                }
            }
        }
    }

    private var pinnedActionBar: some View {
        VStack(spacing: 0) {
            Divider().overlay(NousTheme.hairline)
            HStack(spacing: 12) {
                Button {
                    toggleListening()
                } label: {
                    Label(
                        dispatcher.isListening
                            ? L10n.t("Stop", "停止录音")
                            : L10n.t("Speak Task", "开始说话"),
                        systemImage: dispatcher.isListening ? "stop.circle.fill" : "mic.fill"
                    )
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(
                        dispatcher.isListening ? NousTheme.dangerButtonFill : NousTheme.primaryButtonBg,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(isDispatching)
                .opacity(isDispatching ? 0.45 : 1.0)
                .accessibilityIdentifier("voice-listen-toggle-button")

                Button {
                    dispatchNow()
                } label: {
                    HStack(spacing: 6) {
                        if isDispatching {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(.white)
                        } else {
                            Image(systemName: "paperplane.fill")
                        }
                        Text(
                            (dispatchTarget == .activeSession && activeSession != nil)
                                ? L10n.t("Send", "发送到会话")
                                : L10n.t("Dispatch", "发送任务")
                        )
                    }
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(
                        NousTheme.okButtonBg,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                }
                .buttonStyle(CalmPressButtonStyle())
                .disabled(!canDispatch)
                .opacity(canDispatch ? 1.0 : 0.45)
                .accessibilityIdentifier("voice-dispatch-submit-button")
            }
            .padding(.horizontal)
            .padding(.top, 10)
            .padding(.bottom, 12)
        }
        .background(.ultraThinMaterial)
    }

    private func toggleListening() {
        guard !isDispatching else { return }
        if dispatcher.isListening {
            Haptics.light()
            Task {
                let routed = await dispatcher.stopListeningAndFinalize()
                let spoken = routed?.prompt.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if !spoken.isEmpty {
                    emptyAudioHint = false
                    editablePrompt = spoken
                    if let bot = routed?.targetBot, routed?.matchedPrefix == true || selectedBotId == nil {
                        selectedBotId = bot.id
                    }
                    if store.voiceReleaseToSend {
                        dispatchNow()
                    }
                } else {
                    emptyAudioHint = true
                }
            }
        } else {
            emptyAudioHint = false
            dispatchError = nil
            Haptics.medium()
            Task {
                await dispatcher.startListening(
                    bots: store.snapshot.bots,
                    projects: store.snapshot.projects,
                    preferredBot: effectiveBot,
                    locale: speechLocale.locale
                )
            }
        }
    }

    private func dispatchNow() {
        guard !isDispatching else { return }
        let prompt = editablePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { return }

        let targetSession = (dispatchTarget == .activeSession) ? activeSession : nil
        let targetBot = effectiveBot
        guard targetSession != nil || targetBot != nil else { return }

        isDispatching = true
        dispatchError = nil
        emptyAudioHint = false
        dispatcher.cancel()

        Task {
            let ok: Bool
            if let session = targetSession {
                ok = await store.sendTurnOrSteer(sessionId: session.id, text: prompt)
            } else if let bot = targetBot {
                ok = await store.startNewSession(
                    botId: bot.id,
                    title: String(prompt.prefix(48)),
                    initialPrompt: prompt
                )
            } else {
                ok = false
            }

            isDispatching = false
            if ok {
                Haptics.success()
                onDismiss()
            } else {
                Haptics.error()
                dispatchError = store.lastErrorMessage
                    ?? L10n.t(
                        "Failed to dispatch task. Your transcript has been preserved.",
                        "任务发送失败，已保留当前转写内容，请重试。"
                    )
            }
        }
    }
}

/// Live Calm Precision audio-level bar waveform driven by `VoiceDispatcher.audioLevel`.
struct AudioWaveformView: View {
    let level: Float
    let isListening: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let barWeights: [CGFloat] = [0.35, 0.55, 0.80, 0.95, 0.72, 1.0, 0.88, 0.65, 0.92, 0.78, 0.50, 0.35]

    var body: some View {
        TimelineView(.animation(minimumInterval: 0.08, paused: !isListening || reduceMotion)) { ctx in
            waveformBars(phase: reduceMotion ? 0 : ctx.date.timeIntervalSinceReferenceDate * 6.0)
        }
    }

    private func waveformBars(phase: Double) -> some View {
        HStack(spacing: 4) {
            ForEach(Array(barWeights.enumerated()), id: \.offset) { idx, weight in
                let clampedLevel = CGFloat(max(Float(0.15), level))
                let oscillation: CGFloat = reduceMotion ? 1.0 : CGFloat(0.7 + 0.3 * sin(phase + Double(idx) * 0.7))
                let wave: CGFloat = isListening
                    ? (0.25 + 0.75 * clampedLevel * weight * oscillation)
                    : 0.14
                Capsule()
                    .fill(isListening ? NousTheme.accent : NousTheme.hairline)
                    .frame(width: 4, height: max(5, 32 * wave))
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.1), value: level)
            }
        }
        .frame(height: 32)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
        .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: isListening ? NousTheme.accent.opacity(0.3) : NousTheme.hairline)
    }
}
