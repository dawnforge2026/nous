import NousCore
import SwiftUI

struct RootCockpitView: View {
    @Bindable var store: MultiHubStore
    var initialModalRoute: String? = nil
    var startConversationAtTop: Bool = false

    @State private var showHubSwitcher = false
    @State private var showSettings = false
    @State private var showQRScanner = false
    @State private var showVoiceSheet = false
    @State private var voicePreferredBot: BotSummary? = nil
    @State private var didApplyInitialModal = false

    var body: some View {
        ZStack(alignment: .top) {
            if store.hubs.isEmpty {
                OnboardingView(store: store)
            } else {
                TabView(selection: $store.selectedTab) {
                    NavigationStack {
                        NeedsYouView(store: store)
                            .toolbar { topCockpitToolbar }
                    }
                    .tabItem {
                        Label(L10n.tabNeedsYou(), systemImage: "exclamationmark.bubble.fill")
                    }
                    .badge(store.snapshot.inbox.actionableCount)
                    .tag(CockpitTab.needsYou)
                    .accessibilityIdentifier("tab-needs-you")

                    NavigationStack {
                        SessionsListView(store: store, startConversationAtTop: startConversationAtTop)
                            .toolbar { topCockpitToolbar }
                    }
                    .tabItem {
                        Label(L10n.tabSessions(), systemImage: "bubble.left.and.bubble.right.fill")
                    }
                    .tag(CockpitTab.sessions)
                    .accessibilityIdentifier("tab-sessions")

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
                        Label(L10n.tabFleet(), systemImage: "cpu.fill")
                    }
                    .tag(CockpitTab.fleet)
                    .accessibilityIdentifier("tab-fleet")
                }
                .tint(NousTheme.accent)
            }

            // Global Floating Calm Precision Error Toast (never silently swallow store.lastErrorMessage)
            if let errorMessage = store.lastErrorMessage, !errorMessage.isEmpty {
                ErrorToastBanner(message: errorMessage) {
                    withAnimation(.easeOut(duration: 0.2)) {
                        store.clearError()
                    }
                }
                .padding(.top, 8)
                .transition(.move(edge: .top).combined(with: .opacity))
                .zIndex(50)
            }
        }
        .animation(.spring(response: 0.28, dampingFraction: 0.85), value: store.lastErrorMessage)
        .sheet(isPresented: $showHubSwitcher) {
            HubSwitcherSheet(
                store: store,
                onOpenPair: { showQRScanner = true },
                onOpenSettings: { showSettings = true }
            )
        }
        .sheet(isPresented: $showSettings) {
            SettingsSheetView(store: store)
        }
        .sheet(isPresented: $showQRScanner) {
            QRScannerSheetView(store: store, initialInput: store.pendingPairingUri)
        }
        .sheet(isPresented: Binding(
            get: { store.pendingPairingUri != nil && !store.hubs.isEmpty && !showQRScanner },
            set: { if !$0 { store.pendingPairingUri = nil } }
        )) {
            QRScannerSheetView(store: store, initialInput: store.pendingPairingUri)
        }
        .sheet(isPresented: $showVoiceSheet) {
            VoiceDispatchOverlay(
                store: store,
                preferredBot: voicePreferredBot,
                autoStartListening: !store.isShowcaseMode,
                onDismiss: {
                    showVoiceSheet = false
                    voicePreferredBot = nil
                }
            )
            .presentationDetents([.medium, .large])
        }
        .alert(
            L10n.t("Device Revoked", "设备已被吊销"),
            isPresented: Binding(
                get: { store.revokedNotice != nil },
                set: { if !$0 { store.clearRevokedNotice() } }
            )
        ) {
            Button(L10n.t("OK", "确定")) {
                store.clearRevokedNotice()
                if !store.hubs.isEmpty {
                    showSettings = true
                }
            }
        } message: {
            Text(store.revokedNotice ?? "")
        }
        .onAppear {
            guard !didApplyInitialModal, let route = initialModalRoute else { return }
            didApplyInitialModal = true
            switch route {
            case "settings":
                showSettings = true
            case "pairing":
                showQRScanner = true
            case "voice":
                showVoiceSheet = true
            default:
                break
            }
        }
    }

    @ToolbarContentBuilder
    private var topCockpitToolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            Button {
                Haptics.light()
                showHubSwitcher = true
            } label: {
                ConnectionBadgeCapsule(
                    hubName: store.activeHub?.name ?? L10n.t("Pair Hub", "配对 Hub"),
                    status: store.connectionStatus,
                    pendingCount: store.snapshot.inbox.actionableCount
                )
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("hub-switcher-capsule")
        }

        ToolbarItem(placement: .topBarTrailing) {
            Button {
                Haptics.light()
                voicePreferredBot = nil
                showVoiceSheet = true
            } label: {
                Image(systemName: "mic.circle.fill")
                    .font(.title3)
                    .symbolRenderingMode(.hierarchical)
                    .foregroundStyle(NousTheme.accent)
            }
            .accessibilityLabel(L10n.t("Voice Dispatch", "语音派单"))
            .accessibilityIdentifier("global-voice-dispatch-button")
        }
    }
}
