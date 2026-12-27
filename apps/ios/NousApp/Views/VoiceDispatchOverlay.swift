import NousCore
import SwiftUI

struct VoiceDispatchOverlay: View {
    @Bindable var store: MultiHubStore
    let preferredBot: BotSummary?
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
            VStack(spacing: 16) {
                HStack {
                    Label(
                        dispatcher.usingOnDeviceRecognition ? "On-Device Speech" : "Speech Recognition",
                        systemImage: dispatcher.usingOnDeviceRecognition ? "lock.shield" : "waveform"
                    )
                    .font(.caption.weight(.medium))
                    .foregroundStyle(dispatcher.usingOnDeviceRecognition ? .green : .secondary)
                    Spacer()
                    if let bot = effectiveBot {
                        Text("Target: \(bot.name)")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(Color.accentColor.opacity(0.14), in: Capsule())
                    }
                }
                .padding(.horizontal)

                // Target Bot picker chips
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(store.snapshot.bots) { bot in
                            let isSelected = effectiveBot?.id == bot.id
                            Button(bot.name) {
                                selectedBotId = bot.id
                            }
                            .buttonStyle(.plain)
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(isSelected ? Color.accentColor : Color.secondary.opacity(0.14), in: Capsule())
                            .foregroundStyle(isSelected ? .white : .primary)
                        }
                    }
                    .padding(.horizontal)
                }

                // Editable transcript box (Confirm-Bar Mode)
                TextEditor(text: $editablePrompt)
                    .font(.body)
                    .padding(10)
                    .frame(minHeight: 110)
                    .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
                    .padding(.horizontal)

                if let err = dispatcher.errorMessage {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .padding(.horizontal)
                }

                // Hold-to-Speak or Tap-to-Toggle Microphone button
                HStack(spacing: 16) {
                    Button {
                        if dispatcher.isListening {
                            if let routed = dispatcher.stopListening() {
                                editablePrompt = routed.prompt
                                if let bot = routed.targetBot {
                                    selectedBotId = bot.id
                                }
                                if store.voiceReleaseToSend && !routed.prompt.isEmpty {
                                    dispatchNow()
                                }
                            }
                        } else {
                            Task {
                                await dispatcher.startListening(
                                    bots: store.snapshot.bots,
                                    projects: store.snapshot.projects,
                                    preferredBot: effectiveBot
                                )
                            }
                        }
                    } label: {
                        Label(
                            dispatcher.isListening ? "Stop Listening" : "Speak Task",
                            systemImage: dispatcher.isListening ? "stop.circle.fill" : "mic.fill"
                        )
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(dispatcher.isListening ? .red : .accentColor)

                    Button {
                        dispatchNow()
                    } label: {
                        Label("Dispatch", systemImage: "paperplane.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(editablePrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || effectiveBot == nil)
                }
                .padding(.horizontal)
                Spacer()
            }
            .padding(.top)
            .navigationTitle("Voice Dispatch")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") {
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
        }
    }

    private func dispatchNow() {
        guard let bot = effectiveBot else { return }
        let prompt = editablePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { return }
        dispatcher.cancel()
        onDismiss()
        Task {
            await store.startNewSession(botId: bot.id, title: String(prompt.prefix(48)), initialPrompt: prompt)
        }
    }
}
