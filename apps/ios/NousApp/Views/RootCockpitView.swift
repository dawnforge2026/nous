import NousCore
import SwiftUI

private enum RootModalSheet: Identifiable {
    case hubSwitcher
    case settings(initialRoute: SettingsRoute? = nil)
    case qrScanner(initialInput: String?)
    case voice(preferredBot: BotSummary?, initialBotQuery: String?)
    case sessionInspector(sessionId: String)
    case filePreview(ref: ClickableFileRef, target: FilePreviewTarget)
    case raceArena(race: SessionRaceRecord)
    case shareComposer(handoff: ShareHandoffRequest)

    var id: String {
        switch self {
        case .hubSwitcher: return "hubSwitcher"
        case .settings(let route): return "settings:\(route?.rawValue ?? "root")"
        case .qrScanner(let input): return "qrScanner:\(input ?? "")"
        case .voice(let bot, let query): return "voice:\(bot?.id ?? query ?? "any")"
        case .sessionInspector(let sid): return "sessionInspector:\(sid)"
        case .filePreview(let ref, _): return "filePreview:\(ref.formatted)"
        case .raceArena(let race): return "raceArena:\(race.id)"
        case .shareComposer(let handoff): return "shareComposer:\(handoff.id.uuidString)"
        }
    }
}

struct RootCockpitView: View {
    @Bindable var store: MultiHubStore
    var notificationManager: MobileNotificationManager
    var initialModalRoute: String? = nil
    var startConversationAtTop: Bool = false

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var activeSheet: RootModalSheet? = nil
    @State private var pendingSheetAfterDismiss: RootModalSheet? = nil
    @State private var didApplyInitialModal = false

    var body: some View {
        ZStack(alignment: .top) {
            if store.hubs.isEmpty {
                OnboardingView(store: store)
            } else if horizontalSizeClass == .regular {
                iPadCockpitView(
                    store: store,
                    startConversationAtTop: startConversationAtTop,
                    onOpenHubSwitcher: { activeSheet = .hubSwitcher },
                    onOpenPairHub: {
                        presentSheetSafely(.qrScanner(initialInput: store.pendingPairingUri))
                    },
                    onOpenSettings: { activeSheet = .settings() },
                    onOpenVoice: { bot in
                        activeSheet = .voice(preferredBot: bot, initialBotQuery: nil)
                    },
                    onDismissActiveModal: {
                        if activeSheet != nil {
                            activeSheet = nil
                        }
                    }
                )
                .hubDrainRibbonInset(store: store) {
                    presentSheetSafely(.settings(initialRoute: .hubMaintenance))
                }
            } else {
                TabView(selection: $store.selectedTab) {
                    NavigationStack {
                        SessionsListView(
                            store: store,
                            startConversationAtTop: startConversationAtTop,
                            onOpenVoice: {
                                activeSheet = .voice(preferredBot: nil, initialBotQuery: nil)
                            }
                        )
                            .toolbar { topCockpitToolbar(includeVoiceButton: false) }
                            .hubDrainRibbonInset(store: store) {
                                presentSheetSafely(.settings(initialRoute: .hubMaintenance))
                            }
                            .offlineReconnectInset(store: store)
                    }
                    .tabItem {
                        Label(L10n.tabSessions(), systemImage: "bubble.left.and.bubble.right.fill")
                            .accessibilityIdentifier("tab-sessions")
                    }
                    .tag(CockpitTab.sessions)

                    NavigationStack {
                        NeedsYouView(store: store)
                            .toolbar { topCockpitToolbar(includeVoiceButton: true) }
                            .hubDrainRibbonInset(store: store) {
                                presentSheetSafely(.settings(initialRoute: .hubMaintenance))
                            }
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
                            onOpenSettings: { activeSheet = .settings() },
                            onVoiceForBot: { bot in
                                activeSheet = .voice(preferredBot: bot, initialBotQuery: nil)
                            }
                        )
                        .toolbar { topCockpitToolbar(includeVoiceButton: true) }
                        .hubDrainRibbonInset(store: store) {
                            presentSheetSafely(.settings(initialRoute: .hubMaintenance))
                        }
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

            // Scoped banner overlay container — animations never affect the root TabView hierarchy.
            VStack(spacing: 0) {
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
                } else if let errorMessage = store.lastErrorMessage, !errorMessage.isEmpty {
                    ErrorToastBanner(message: errorMessage) {
                        withAnimation(.easeOut(duration: 0.2)) {
                            store.clearError()
                        }
                    }
                    .padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .frame(maxWidth: horizontalSizeClass == .regular ? 460 : .infinity)
            .animation(.spring(response: 0.28, dampingFraction: 0.85), value: notificationManager.activeBanner?.id)
            .animation(.spring(response: 0.28, dampingFraction: 0.85), value: store.lastErrorMessage)
            .zIndex(60)
        }
        .sheet(item: $activeSheet, onDismiss: {
            if let next = pendingSheetAfterDismiss {
                pendingSheetAfterDismiss = nil
                activeSheet = next
            } else if store.pendingPairingUri != nil {
                store.pendingPairingUri = nil
            }
        }) { sheet in
            switch sheet {
            case .hubSwitcher:
                HubSwitcherSheet(
                    store: store,
                    onOpenPair: {
                        pendingSheetAfterDismiss = .qrScanner(initialInput: store.pendingPairingUri)
                        activeSheet = nil
                    },
                    onOpenSettings: {
                        pendingSheetAfterDismiss = .settings()
                        activeSheet = nil
                    }
                )
            case .settings(let initialRoute):
                SettingsSheetView(
                    store: store,
                    notificationManager: notificationManager,
                    initialRoute: initialRoute
                )
            case .qrScanner(let initialInput):
                QRScannerSheetView(store: store, initialInput: initialInput)
            case .voice(let preferredBot, let initialBotQuery):
                VoiceDispatchOverlay(
                    store: store,
                    preferredBot: preferredBot,
                    initialBotQuery: initialBotQuery,
                    autoStartListening: !store.isShowcaseMode,
                    onDismiss: { activeSheet = nil }
                )
                .presentationDetents([.medium, .large])
            case .sessionInspector(let sid):
                SessionInspectorSheetView(store: store, sessionId: sid)
            case .filePreview(let ref, let target):
                FilePreviewSheetView(store: store, initialRef: ref, target: target)
            case .raceArena(let race):
                RaceArenaSheetView(store: store, initialRace: race)
            case .shareComposer(let handoff):
                ShareHandoffSheetView(store: store, handoff: handoff) {
                    activeSheet = nil
                }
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
                    activeSheet = .settings()
                }
            }
        } message: {
            Text(store.revokedNotice ?? "")
        }
        .onAppear {
            consumePendingVoiceRequestIfNeeded()
            consumePendingPairingUriIfNeeded()
            consumePendingShareHandoffIfNeeded()
            guard !didApplyInitialModal, let route = initialModalRoute else { return }
            didApplyInitialModal = true
            switch route {
            case "settings":
                activeSheet = .settings()
            case "raceArena":
                if let firstRace = store.races.first {
                    activeSheet = .raceArena(race: firstRace)
                }
            case "pairing":
                activeSheet = .qrScanner(initialInput: store.pendingPairingUri)
            case "voice":
                activeSheet = .voice(preferredBot: nil, initialBotQuery: nil)
            case "sessionInspector":
                if let sid = store.selectedSessionId {
                    activeSheet = .sessionInspector(sessionId: sid)
                }
            case "filePreview":
                activeSheet = .filePreview(
                    ref: ClickableFileRef(path: "/workspace/nous/docs/reader_plan.md", isAbsolute: true),
                    target: FilePreviewTarget(
                        sessionId: store.selectedSessionId,
                        nodeId: "node_mac_studio",
                        cwd: "/workspace/nous/.worktrees/feat-ios-calm-precision"
                    )
                )
            case "filePreviewCode":
                activeSheet = .filePreview(
                    ref: ClickableFileRef(
                        path: "apps/ios/NousApp/Views/FilePreviewSheetView.swift",
                        isAbsolute: false,
                        startLine: 18,
                        endLine: 26
                    ),
                    target: FilePreviewTarget(
                        sessionId: store.selectedSessionId,
                        nodeId: "node_mac_studio",
                        cwd: "/workspace/nous/.worktrees/feat-ios-calm-precision"
                    )
                )
            default:
                break
            }
        }
        .onChange(of: store.pendingVoiceSheetRequest) { _, _ in
            consumePendingVoiceRequestIfNeeded()
        }
        .onChange(of: store.pendingPairingUri) { _, _ in
            consumePendingPairingUriIfNeeded()
        }
        .onChange(of: store.pendingShareHandoff) { _, _ in
            consumePendingShareHandoffIfNeeded()
        }
    }

    private func consumePendingShareHandoffIfNeeded() {
        guard let handoff = store.pendingShareHandoff else { return }
        guard !store.hubs.isEmpty else {
            store.pendingShareHandoff = nil
            Haptics.warning()
            store.showError(L10n.t(
                "Pair a Nous Hub first to send shared content.",
                "请先配对 Nous Hub 后再发送分享内容。"
            ))
            return
        }
        // If a session is already open, let `ConversationComposerView` prefill it directly.
        if store.selectedSessionId != nil {
            store.selectedTab = .sessions
            return
        }
        // Otherwise open the most recent non-archived session so its composer prefills directly,
        // or show the standalone Share Handoff sheet if no sessions exist yet.
        if let recent = store.snapshot.sessions.first(where: { !$0.archived && $0.status != "closed" }) {
            store.selectedTab = .sessions
            Task { await store.openSession(recent.id) }
            return
        }
        store.pendingShareHandoff = nil
        presentSheetSafely(.shareComposer(handoff: handoff))
    }

    private func presentSheetSafely(_ next: RootModalSheet) {
        if activeSheet != nil {
            pendingSheetAfterDismiss = next
            activeSheet = nil
        } else {
            activeSheet = next
        }
    }

    private func consumePendingVoiceRequestIfNeeded() {
        guard let request = store.pendingVoiceSheetRequest else { return }
        store.pendingVoiceSheetRequest = nil
        guard !store.hubs.isEmpty else {
            Haptics.warning()
            store.showError(L10n.t(
                "Pair a Nous Hub first to use Voice Dispatch.",
                "请先配对 Nous Hub 后再使用语音派单。"
            ))
            return
        }
        let bot = store.resolveBot(matching: request.botQuery)
        presentSheetSafely(.voice(preferredBot: bot, initialBotQuery: request.botQuery))
    }

    private func consumePendingPairingUriIfNeeded() {
        guard let uri = store.pendingPairingUri, !store.hubs.isEmpty else { return }
        if case .qrScanner = activeSheet { return }
        presentSheetSafely(.qrScanner(initialInput: uri))
    }

    @ToolbarContentBuilder
    private func topCockpitToolbar(includeVoiceButton: Bool) -> some ToolbarContent {
        ToolbarItem(placement: .principal) {
            if HubSwitcherHelper.shouldUseInlineMenu(hubCount: store.hubs.count) {
                HubSwitcherMenu(
                    store: store,
                    onOpenPair: {
                        presentSheetSafely(.qrScanner(initialInput: store.pendingPairingUri))
                    },
                    onOpenManageHubs: {
                        activeSheet = .hubSwitcher
                    },
                    onOpenSettings: {
                        activeSheet = .settings()
                    },
                    accessibilityId: "hub-switcher-capsule"
                ) {
                    ConnectionBadgeCapsule(
                        hubName: store.activeHub?.cleanDisplayName ?? L10n.t("Pair Hub", "配对 Hub"),
                        status: store.connectionStatus
                    )
                    .contentShape(Rectangle())
                }
            } else {
                Button {
                    Haptics.light()
                    activeSheet = .hubSwitcher
                } label: {
                    ConnectionBadgeCapsule(
                        hubName: store.activeHub?.cleanDisplayName ?? L10n.t("Pair Hub", "配对 Hub"),
                        status: store.connectionStatus
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("hub-switcher-capsule")
            }
        }

        if includeVoiceButton {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Haptics.light()
                    activeSheet = .voice(preferredBot: nil, initialBotQuery: nil)
                } label: {
                    Image(systemName: "mic")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(NousTheme.accent)
                }
                .accessibilityLabel(L10n.t("Voice Dispatch", "语音派单"))
                .accessibilityIdentifier("global-voice-dispatch-button")
            }
        }
    }
}
