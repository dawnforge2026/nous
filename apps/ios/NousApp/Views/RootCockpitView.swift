import NousCore
import SwiftUI

struct RootCockpitView: View {
    @Bindable var store: MultiHubStore
    @State private var showHubSwitcher = false
    @State private var showSettings = false
    @State private var showVoiceSheet = false
    @State private var voicePreferredBot: BotSummary? = nil

    var body: some View {
        ZStack(alignment: .bottom) {
            TabView(selection: $store.selectedTab) {
                NavigationStack {
                    NeedsYouView(store: store)
                        .toolbar { topCockpitToolbar }
                }
                .tabItem {
                    Label("待处理", systemImage: "exclamationmark.bubble.fill")
                }
                .badge(store.snapshot.inbox.actionableCount)
                .tag(CockpitTab.needsYou)

                NavigationStack {
                    SessionsListView(store: store)
                        .toolbar { topCockpitToolbar }
                }
                .tabItem {
                    Label("会话", systemImage: "bubble.left.and.bubble.right.fill")
                }
                .tag(CockpitTab.sessions)

                NavigationStack {
                    FleetView(
                        store: store,
                        onOpenSettings: { showSettings = true },
                        onVoiceForBot: { bot in
                            voicePreferredBot = bot
                            showVoiceSheet = true
                        }
                    )
                    .toolbar { topCockpitToolbar }
                }
                .tabItem {
                    Label("军团", systemImage: "cpu.fill")
                }
                .tag(CockpitTab.fleet)
            }
        }
        .sheet(isPresented: $showSettings) {
            SettingsSheetView(store: store)
        }
        .sheet(isPresented: Binding(
            get: { store.pendingPairingUri != nil },
            set: { if !$0 { store.pendingPairingUri = nil } }
        )) {
            QRScannerSheetView(store: store, initialInput: store.pendingPairingUri)
        }
        .sheet(isPresented: $showVoiceSheet) {
            VoiceDispatchOverlay(
                store: store,
                preferredBot: voicePreferredBot,
                onDismiss: {
                    showVoiceSheet = false
                    voicePreferredBot = nil
                }
            )
            .presentationDetents([.medium, .large])
        }
        .confirmationDialog("Switch Nous Hub", isPresented: $showHubSwitcher, titleVisibility: .visible) {
            ForEach(store.hubs) { hub in
                Button {
                    Task { await store.switchHub(to: hub.id) }
                } label: {
                    Text(hub.id == store.activeHub?.id ? "✓ \(hub.name)" : hub.name)
                }
            }
            Button("Pair New Hub / Settings…") {
                showSettings = true
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Device Revoked", isPresented: Binding(
            get: { store.revokedNotice != nil },
            set: { _ in }
        )) {
            Button("OK") {
                showSettings = true
            }
        } message: {
            Text(store.revokedNotice ?? "")
        }
    }

    @ToolbarContentBuilder
    private var topCockpitToolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            Button {
                if store.hubs.isEmpty {
                    showSettings = true
                } else {
                    showHubSwitcher = true
                }
            } label: {
                ConnectionBadgeCapsule(
                    hubName: store.activeHub?.name ?? "Pair Hub",
                    status: store.connectionStatus
                )
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("hub-switcher-capsule")
        }

        ToolbarItem(placement: .topBarTrailing) {
            Button {
                voicePreferredBot = nil
                showVoiceSheet = true
            } label: {
                Image(systemName: "mic.circle.fill")
                    .font(.title3)
                    .symbolRenderingMode(.hierarchical)
            }
            .accessibilityLabel("Voice Dispatch")
            .accessibilityIdentifier("global-voice-dispatch-button")
        }
    }
}
