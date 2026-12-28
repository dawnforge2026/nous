import NousCore
import SwiftUI

struct RootCockpitView: View {
    @Bindable var store: MultiHubStore
    var notificationManager: MobileNotificationManager
    var initialModalRoute: String? = nil
    var startConversationAtTop: Bool = false

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var showHubSwitcher = false
    @State private var showSettings = false
    @State private var showQRScanner = false
    @State private var showVoiceSheet = false
    @State private var showSessionInspectorRoute = false
    @State private var voicePreferredBot: BotSummary? = nil
    @State private var didApplyInitialModal = false

    var body: some View {
        ZStack(alignment: .top) {
            if store.hubs.isEmpty {
                OnboardingView(store: store)
            } else if horizontalSizeClass == .regular {
                iPadCockpitView(
                    store: store,
                    startConversationAtTop: startConversationAtTop,
                    onOpenHubSwitcher: { showHubSwitcher = true },
                    onOpenSettings: { showSettings = true },
                    onOpenVoice: { bot in
                        voicePreferredBot = bot
                        showVoiceSheet = true
                    }
                )
            } else {
                TabView(selection: $store.selectedTab) {
                    NavigationStack {
                        SessionsListView(store: store, startConversationAtTop: startConversationAtTop)
                            .toolbar { topCockpitToolbar }
                            .offlineReconnectInset(store: store)
                    }
                    .tabItem {
                        Label(L10n.tabSessions(), systemImage: "bubble.left.and.bubble.right.fill")
                            .accessibilityIdentifier("tab-sessions")
                    }
                    .tag(CockpitTab.sessions)

                    NavigationStack {
                        NeedsYouView(store: store)
                            .toolbar { topCockpitToolbar }
                            .offlineReconnectInset(store: store)
                    }
                    .tabItem {
                        Label(L10n.tabNeedsYou(), systemImage: "exclamationmark.bubble.fill")
                            .accessibilityIdentifier("tab-needs-you")
                    }
                    .badge(store.snapshot.inbox.actionableCount)
                    .tag(CockpitTab.needsYou)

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
                        .offlineReconnectInset(store: store)
                    }
                    .tabItem {
                        Label(L10n.tabFleet(), systemImage: "cpu.fill")
                            .accessibilityIdentifier("tab-fleet")
                    }
                    .tag(CockpitTab.fleet)
                }
                .tint(NousTheme.accent)
            }

            // Global Floating Calm Precision In-App Alert Banner
            if let alert = notificationManager.activeBanner {
                InAppAlertBannerView(
                    alert: alert,
                    onOpen: {
                        withAnimation(.easeOut(duration: 0.2)) {
                            notificationManager.openAlert(alert, store: store)
                        }
                    },
                    onDismiss: {
                        withAnimation(.easeOut(duration: 0.2)) {
                            notificationManager.dismissBanner()
                        }
                    }
                )
                .padding(.top, 8)
                .transition(.move(edge: .top).combined(with: .opacity))
                .zIndex(60)
            }

            // Global Floating Calm Precision Error Toast (never silently swallow store.lastErrorMessage)
            if let errorMessage = store.lastErrorMessage, !errorMessage.isEmpty, notificationManager.activeBanner == nil {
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
        .animation(.spring(response: 0.28, dampingFraction: 0.85), value: notificationManager.activeBanner?.id)
        .sheet(isPresented: $showHubSwitcher) {
            HubSwitcherSheet(
                store: store,
                onOpenPair: { showQRScanner = true },
                onOpenSettings: { showSettings = true }
            )
        }
        .sheet(isPresented: $showSettings) {
            SettingsSheetView(store: store, notificationManager: notificationManager)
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
        .sheet(isPresented: $showSessionInspectorRoute) {
            if let sid = store.selectedSessionId {
                SessionInspectorSheetView(store: store, sessionId: sid)
            }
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
            consumePendingVoiceRequestIfNeeded()
            guard !didApplyInitialModal, let route = initialModalRoute else { return }
            didApplyInitialModal = true
            switch route {
            case "settings":
                showSettings = true
            case "pairing":
                showQRScanner = true
            case "voice":
                showVoiceSheet = true
            case "sessionInspector":
                if store.selectedSessionId != nil {
                    showSessionInspectorRoute = true
                }
            default:
                break
            }
        }
        .onChange(of: store.pendingVoiceSheetRequest) { _, _ in
            consumePendingVoiceRequestIfNeeded()
        }
    }

    private func consumePendingVoiceRequestIfNeeded() {
        guard let request = store.pendingVoiceSheetRequest else { return }
        store.pendingVoiceSheetRequest = nil
        voicePreferredBot = store.resolveBot(matching: request.botQuery)
        showVoiceSheet = true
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
