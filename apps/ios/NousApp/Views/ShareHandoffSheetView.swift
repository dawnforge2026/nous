import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Fallback composer sheet when `nous://share?...` opens NousApp with no existing open session.
/// Lets the operator pick a target Bot, edit the prefilled shared prompt, preview any shared image,
/// and dispatch directly into a new session.
struct ShareHandoffSheetView: View {
    @Bindable var store: MultiHubStore
    let handoff: ShareHandoffRequest
    let onDone: () -> Void

    @State private var draftText: String
    @State private var selectedBotId: String?
    @State private var isSending = false
    @State private var errorText: String? = nil

    init(store: MultiHubStore, handoff: ShareHandoffRequest, onDone: @escaping () -> Void) {
        self.store = store
        self.handoff = handoff
        self.onDone = onDone
        self._draftText = State(initialValue: handoff.draftText)
        self._selectedBotId = State(initialValue: store.snapshot.bots.first?.id)
    }

    var body: some View {
        NavigationStack {
            Form {
                if !store.snapshot.bots.isEmpty {
                    Section(L10n.t("Target Agent", "目标智能体")) {
                        Picker(L10n.t("Bot", "智能体"), selection: Binding(
                            get: { selectedBotId ?? store.snapshot.bots.first?.id ?? "" },
                            set: { selectedBotId = $0 }
                        )) {
                            ForEach(store.snapshot.bots) { bot in
                                Text(bot.name).tag(bot.id)
                            }
                        }
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }

                if let imageData = handoff.imageData {
                    Section(L10n.t("Shared Image", "已分享图片")) {
                        #if canImport(UIKit)
                        if let uiImage = UIImage(data: imageData) {
                            Image(uiImage: uiImage)
                                .resizable()
                                .scaledToFit()
                                .frame(maxHeight: 180)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                        #endif
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }

                Section(L10n.t("Prompt", "任务指令")) {
                    TextEditor(text: $draftText)
                        .frame(minHeight: 120)
                        .font(.subheadline)
                        .accessibilityIdentifier("share-handoff-editor")
                }
                .listRowBackground(NousTheme.cardBackground)

                if let errorText {
                    Section {
                        Text(errorText)
                            .font(.caption)
                            .foregroundStyle(NousTheme.danger)
                    }
                    .listRowBackground(NousTheme.cardBackground)
                }
            }
            .nousGroupedFormStyle()
            .navigationTitle(L10n.t("Send to Nous", "发送至 Nous"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) {
                        onDone()
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await dispatchSharedDraft() }
                    } label: {
                        if isSending {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(L10n.t("Send", "发送"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(isSending || (draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && handoff.imageData == nil))
                    .accessibilityIdentifier("share-handoff-send-button")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("share-handoff-sheet")
    }

    private func dispatchSharedDraft() async {
        let prompt = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty || handoff.imageData != nil else { return }
        guard let botId = selectedBotId ?? store.snapshot.bots.first?.id else {
            errorText = L10n.t("No Bot available on this Hub.", "当前 Hub 上暂无可用智能体。")
            return
        }
        isSending = true
        errorText = nil
        defer { isSending = false }

        let finalPrompt = prompt.isEmpty ? "[Shared image]" : prompt

        let created = await store.startNewSession(
            botId: botId,
            initialPrompt: handoff.imageData == nil ? finalPrompt : nil
        )
        if created {
            if let imgData = handoff.imageData, let sid = store.selectedSessionId {
                let mime = handoff.imageMimeType ?? "image/jpeg"
                let ref = try? await store.uploadAttachment(
                    data: imgData,
                    mimeType: mime,
                    sessionId: sid,
                    filename: handoff.imageFilename ?? "shared.jpg"
                )
                _ = await store.sendTurnOrSteer(
                    sessionId: sid,
                    text: finalPrompt,
                    artifacts: ref.map { [$0] } ?? []
                )
            }
            store.selectedTab = .sessions
            Haptics.success()
            onDone()
        } else {
            errorText = store.lastErrorMessage ?? L10n.t("Failed to create session.", "创建会话失败。")
            Haptics.error()
        }
    }
}
