import NousCore
import SwiftUI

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
    var autoStartListening: Bool = false
    let onDismiss: () -> Void

    @State private var dispatcher = VoiceDispatcher()
    @State private var selectedBotId: String? = nil
    @State private var editablePrompt: String = ""
    @State private var speechLocale: VoiceSpeechLocale = AppLocale.resolve() == .zhHans ? .zhCN : .enUS
    @State private var dispatchTarget: VoiceDispatchTarget = .newSession

    private var effectiveBot: BotSummary? {
        if let id = selectedBotId, let match = store.snapshot.bots.first(where: { $0.id == id }) {
            return match
        }
        return dispatcher.routedResult?.targetBot ?? preferredBot ?? store.snapshot.bots.first
    }

    private var activeSession: SessionSummary? {
        guard let sid = store.selectedSessionId else { return nil }
        return store.snapshot.sessions.first(where: { $0.id == sid && !$0.archived && $0.status != "closed" })
    }

    private var canDispatch: Bool {
        let trimmed = editablePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if dispatchTarget == .activeSession, activeSession != nil {
            return true
        }
        return effectiveBot != nil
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

                    if let err = dispatcher.errorMessage {
                        HStack(spacing: 6) {
                            Image(systemName: "info.circle")
                                .foregroundStyle(NousTheme.warn)
                            Text(err)
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                            Spacer()
                        }
                        .padding(.horizontal)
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
            .onChange(of: dispatcher.partialTranscript) { _, _ in
                if let routed = dispatcher.routedResult {
                    editablePrompt = routed.prompt
                    if routed.matchedPrefix, let bot = routed.targetBot {
                        selectedBotId = bot.id
                    }
                } else {
                    editablePrompt = dispatcher.partialTranscript
                }
            }
            .task {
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
                .accessibilityIdentifier("voice-listen-toggle-button")

                Button {
                    dispatchNow()
                } label: {
                    Label(
                        (dispatchTarget == .activeSession && activeSession != nil)
                            ? L10n.t("Send", "发送到会话")
                            : L10n.t("Dispatch", "发送任务"),
                        systemImage: "paperplane.fill"
                    )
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
        if dispatcher.isListening {
            Haptics.light()
            Task {
                if let routed = await dispatcher.stopListeningAndFinalize() {
                    editablePrompt = routed.prompt
                    if let bot = routed.targetBot {
                        selectedBotId = bot.id
                    }
                    if store.voiceReleaseToSend && !routed.prompt.isEmpty {
                        dispatchNow()
                    }
                }
            }
        } else {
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
        let prompt = editablePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { return }

        if dispatchTarget == .activeSession, let session = activeSession {
            Haptics.success()
            dispatcher.cancel()
            onDismiss()
            Task {
                _ = await store.sendTurnOrSteer(sessionId: session.id, text: prompt)
            }
            return
        }

        guard let bot = effectiveBot else { return }
        Haptics.success()
        dispatcher.cancel()
        onDismiss()
        Task {
            await store.startNewSession(botId: bot.id, title: String(prompt.prefix(48)), initialPrompt: prompt)
        }
    }
}

/// Live Calm Precision audio-level bar waveform driven by `VoiceDispatcher.audioLevel`.
struct AudioWaveformView: View {
    let level: Float
    let isListening: Bool

    private let barWeights: [CGFloat] = [0.35, 0.55, 0.80, 0.95, 0.72, 1.0, 0.88, 0.65, 0.92, 0.78, 0.50, 0.35]

    var body: some View {
        TimelineView(.animation(minimumInterval: 0.08, paused: !isListening)) { ctx in
            waveformBars(phase: ctx.date.timeIntervalSinceReferenceDate * 6.0)
        }
    }

    private func waveformBars(phase: Double) -> some View {
        HStack(spacing: 4) {
            ForEach(Array(barWeights.enumerated()), id: \.offset) { idx, weight in
                let clampedLevel = CGFloat(max(Float(0.15), level))
                let oscillation = CGFloat(0.7 + 0.3 * sin(phase + Double(idx) * 0.7))
                let wave: CGFloat = isListening
                    ? (0.25 + 0.75 * clampedLevel * weight * oscillation)
                    : 0.14
                Capsule()
                    .fill(isListening ? NousTheme.accent : NousTheme.hairline)
                    .frame(width: 4, height: max(5, 32 * wave))
                    .animation(.easeOut(duration: 0.1), value: level)
            }
        }
        .frame(height: 32)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
        .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: isListening ? NousTheme.accent.opacity(0.3) : NousTheme.hairline)
    }
}
