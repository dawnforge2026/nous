import NousCore
import SwiftUI

struct VoiceDispatchOverlay: View {
    @Bindable var store: MultiHubStore
    let preferredBot: BotSummary?
    var autoStartListening: Bool = false
    let onDismiss: () -> Void

    @State private var dispatcher = VoiceDispatcher()
    @State private var selectedBotId: String? = nil
    @State private var editablePrompt: String = ""

    private var effectiveBot: BotSummary? {
        if let id = selectedBotId, let match = store.snapshot.bots.first(where: { $0.id == id }) {
            return match
        }
        return dispatcher.routedResult?.targetBot ?? preferredBot ?? store.snapshot.bots.first
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 14) {
                // Recognition Status & Target Pill
                HStack {
                    Label(
                        dispatcher.usingOnDeviceRecognition
                            ? L10n.t("On-Device Speech", "端侧离线识别")
                            : L10n.t("Speech Recognition", "语音识别"),
                        systemImage: dispatcher.usingOnDeviceRecognition ? "lock.shield" : "waveform"
                    )
                    .font(.caption.weight(.medium))
                    .foregroundStyle(dispatcher.usingOnDeviceRecognition ? NousTheme.ok : NousTheme.inkSecondary)

                    Spacer()

                    if let bot = effectiveBot {
                        HStack(spacing: 5) {
                            BotMonogramAvatar(name: bot.name, seed: bot.slug, size: 18)
                            Text(bot.name)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.accent)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(NousTheme.accentSoft, in: Capsule())
                    }
                }
                .padding(.horizontal)

                // Target Bot Picker Chips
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
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal)
                }

                // Live Audio Waveform Visualizer
                AudioWaveformView(level: dispatcher.audioLevel, isListening: dispatcher.isListening)
                    .frame(height: 36)
                    .padding(.horizontal)

                // Editable Transcript Card
                VStack(alignment: .leading, spacing: 4) {
                    Text(L10n.t("TRANSCRIPT", "语音转写内容"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                    TextEditor(text: $editablePrompt)
                        .font(.body)
                        .scrollContentBackground(.hidden)
                        .padding(10)
                        .frame(minHeight: 96, maxHeight: 150)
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

                // Action Bar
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
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(dispatcher.isListening ? NousTheme.dangerButtonFill : NousTheme.primaryButtonBg)
                    .accessibilityIdentifier("voice-listen-toggle-button")

                    Button {
                        dispatchNow()
                    } label: {
                        Label(L10n.t("Dispatch", "发送任务"), systemImage: "paperplane.fill")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(NousTheme.okButtonBg)
                    .disabled(editablePrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || effectiveBot == nil)
                    .accessibilityIdentifier("voice-dispatch-submit-button")
                }
                .padding(.horizontal)

                Spacer(minLength: 0)
            }
            .padding(.top, 12)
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
                        preferredBot: effectiveBot
                    )
                }
            }
        }
        .accessibilityIdentifier("voice-dispatch-overlay")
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
                    preferredBot: effectiveBot
                )
            }
        }
    }

    private func dispatchNow() {
        guard let bot = effectiveBot else { return }
        let prompt = editablePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { return }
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
            let phase = ctx.date.timeIntervalSinceReferenceDate * 6.0
            HStack(spacing: 4) {
                ForEach(Array(barWeights.enumerated()), id: \.offset) { idx, weight in
                    let wave = isListening
                        ? (0.25 + 0.75 * CGFloat(max(0.15, level)) * weight * (0.7 + 0.3 * sin(phase + Double(idx) * 0.7)))
                        : 0.14
                    Capsule()
                        .fill(isListening ? NousTheme.accent : NousTheme.hairline)
                        .frame(width: 4, height: max(5, 32 * wave))
                        .animation(.easeOut(duration: 0.1), value: level)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)
            .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: isListening ? NousTheme.accent.opacity(0.3) : NousTheme.hairline)
        }
    }
}
