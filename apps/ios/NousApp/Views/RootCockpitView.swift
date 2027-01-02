import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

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
    var enableClipboardCatchInShowcase: Bool = false

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var activeSheet: RootModalSheet? = nil
    @State private var pendingSheetAfterDismiss: RootModalSheet? = nil
    @State private var didApplyInitialModal = false
    @State private var toastDismissTask: Task<Void, Never>? = nil
    @State private var showClipboardCatchPill = false
    @State private var clipboardTargetBotLabel: String = ""
    @State private var dismissedClipboardChangeCount: Int? = nil
    @State private var isDispatchingQuickForward = false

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
                if let toast = store.pendingQuickForwardToast {
                    QuickForwardToastView(
                        toast: toast,
                        onOpen: {
                            toastDismissTask?.cancel()
                            withAnimation(.easeOut(duration: 0.2)) {
                                store.clearQuickForwardToast()
                            }
                            Task {
                                await store.handleDeepLink(
                                    NousDeepLink.sessionURL(sessionId: toast.sessionId, hubId: toast.hubId)
                                )
                            }
                        },
                        onDismiss: {
                            toastDismissTask?.cancel()
                            withAnimation(.easeOut(duration: 0.2)) {
                                store.clearQuickForwardToast()
                            }
                        }
                    )
                    .padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
                } else if let alert = notificationManager.activeBanner {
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
            .animation(.spring(response: 0.28, dampingFraction: 0.85), value: store.pendingQuickForwardToast?.id)
            .animation(.spring(response: 0.28, dampingFraction: 0.85), value: notificationManager.activeBanner?.id)
            .animation(.spring(response: 0.28, dampingFraction: 0.85), value: store.lastErrorMessage)
            .zIndex(60)

            // Zero-permission-prompt floating Clipboard Smart-Catch Pill
            if showClipboardCatchPill && !store.hubs.isEmpty && activeSheet == nil {
                VStack {
                    Spacer()
                    ClipboardSmartCatchPill(
                        targetBotLabel: clipboardTargetBotLabel,
                        isDispatching: isDispatchingQuickForward,
                        onPasteStrings: { pasted in
                            handleClipboardPasteStrings(pasted)
                        },
                        onDismiss: {
                            dismissClipboardCatchPill()
                        }
                    )
                    .padding(.bottom, horizontalSizeClass == .regular ? 22 : 66)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }
                .animation(.spring(response: 0.3, dampingFraction: 0.86), value: showClipboardCatchPill)
                .zIndex(55)
            }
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
            case "quickForwardSettings":
                activeSheet = .settings(initialRoute: .quickForward)
            case "shareHandoff":
                activeSheet = .shareComposer(handoff: ShareHandoffRequest(
                    draftText: "一篇实战笔记 https://www.xiaohongshu.com/explore/67a123?xsec_token=tok123&xsec_source=pc_feed&utm_source=share 复制本条信息，打开【小红书】App查看精彩内容！",
                    rawText: "一篇实战笔记 https://www.xiaohongshu.com/explore/67a123?xsec_token=tok123&xsec_source=pc_feed&utm_source=share 复制本条信息，打开【小红书】App查看精彩内容！",
                    urlString: "https://www.xiaohongshu.com/explore/67a123?xsec_token=tok123&xsec_source=pc_feed&utm_source=share",
                    action: .quickSummary,
                    autoSend: false
                ))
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
        .onChange(of: store.pendingQuickForwardToast?.id) { _, nextId in
            scheduleToastAutoDismissIfNeeded(toastId: nextId)
        }
        .onChange(of: store.currentScenePhase) { _, nextPhase in
            if nextPhase == .active {
                Task { await checkClipboardForProbableURL() }
            }
        }
        .task {
            await checkClipboardForProbableURL()
        }
    }

    private func scheduleToastAutoDismissIfNeeded(toastId: UUID?) {
        toastDismissTask?.cancel()
        toastDismissTask = nil
        guard let toastId else { return }
        toastDismissTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(5.5))
            guard !Task.isCancelled else { return }
            if store.pendingQuickForwardToast?.id == toastId {
                withAnimation(.easeOut(duration: 0.2)) {
                    store.clearQuickForwardToast()
                }
            }
        }
    }

    private func consumePendingShareHandoffIfNeeded() {
        guard let handoff = store.pendingShareHandoff else { return }
        store.pendingShareHandoff = nil

        guard !store.hubs.isEmpty else {
            Haptics.warning()
            store.showError(L10n.t(
                "Pair a Nous Hub first to send shared content.",
                "请先配对 Nous Hub 后再发送分享内容。"
            ))
            return
        }

        let explicitAutoSend = handoff.autoSend ?? store.quickForwardPreferences.autoSendFromShare
        let hasExplicitTarget = (handoff.hubId?.isEmpty == false) && (handoff.botId?.isEmpty == false)
        let hasConfiguredTarget = hasExplicitTarget || store.quickForwardPreferences.hasDefaultTarget

        if explicitAutoSend && hasConfiguredTarget {
            Task { await performBackgroundQuickForward(handoff: handoff) }
        } else {
            presentSheetSafely(.shareComposer(handoff: handoff))
        }
    }

    private func performBackgroundQuickForward(handoff: ShareHandoffRequest) async {
        isDispatchingQuickForward = true
        defer { isDispatchingQuickForward = false }

        let outcome = await store.dispatchQuickForward(
            QuickForwardInput(
                rawURL: handoff.urlString,
                rawText: handoff.rawText ?? handoff.draftText,
                userNote: handoff.userNote,
                attachments: handoff.attachments,
                action: handoff.action,
                hubId: handoff.hubId,
                botId: handoff.botId,
                requireConfiguredTarget: true
            ),
            isChinese: L10n.isChinese
        )

        switch outcome {
        case .dispatched(let hubId, let hubName, _, let botName, let sessionId, _, let platform, let action, _):
            Haptics.success()
            store.pendingQuickForwardToast = QuickForwardToastBanner(
                hubId: hubId,
                hubName: hubName,
                botName: botName,
                sessionId: sessionId,
                platform: platform,
                action: action,
                isQueuedOffline: false
            )

        case .queuedOffline(let hubId, let hubName, let botName, let sessionId, let platform, let action):
            Haptics.success()
            store.pendingQuickForwardToast = QuickForwardToastBanner(
                hubId: hubId,
                hubName: hubName,
                botName: botName,
                sessionId: sessionId,
                platform: platform,
                action: action,
                isQueuedOffline: true
            )

        case .targetNotConfigured, .hubNotFound, .botNotFound:
            // Fall back cleanly to the interactive ShareHandoffSheetView so nothing is lost.
            presentSheetSafely(.shareComposer(handoff: handoff))

        case .offline(let hubName, let message):
            Haptics.error()
            store.showError(L10n.t("\(hubName) is offline: \(message)", "\(hubName) 当前离线：\(message)"))

        case .failed(_, let message):
            Haptics.error()
            store.showError(message)

        case .noHubPaired:
            Haptics.warning()
            store.showError(L10n.t("Pair a Nous Hub first.", "请先配对 Nous Hub。"))

        case .emptyContent:
            break
        }
    }

    // MARK: - Zero-Permission-Prompt Clipboard Smart-Catch Pill

    private func checkClipboardForProbableURL() async {
        guard !store.hubs.isEmpty, (!store.isShowcaseMode || enableClipboardCatchInShowcase) else { return }
        #if canImport(UIKit)
        let currentChangeCount = UIPasteboard.general.changeCount
        if dismissedClipboardChangeCount == currentChangeCount {
            return
        }
        let pasteboardBox = SendablePasteboardBox(UIPasteboard.general)
        let hasProbableURL = await ClipboardPatternDetector.detectProbableWebURL(in: pasteboardBox)
        guard hasProbableURL else {
            if showClipboardCatchPill {
                withAnimation(.easeOut(duration: 0.2)) {
                    showClipboardCatchPill = false
                }
            }
            return
        }
        let label = await resolveClipboardTargetBotLabel()
        clipboardTargetBotLabel = label
        withAnimation(.spring(response: 0.3, dampingFraction: 0.86)) {
            showClipboardCatchPill = true
        }
        #endif
    }

    private func resolveClipboardTargetBotLabel() async -> String {
        let prefs = store.quickForwardPreferences
        if let hubId = prefs.defaultHubId, let botId = prefs.defaultBotId {
            let bots = await store.cachedBots(forHubId: hubId)
            if let bot = bots.first(where: { $0.id == botId }) {
                return bot.name
            }
        }
        if let firstBot = store.snapshot.bots.first {
            return firstBot.name
        }
        return "Nous"
    }

    private func dismissClipboardCatchPill() {
        #if canImport(UIKit)
        dismissedClipboardChangeCount = UIPasteboard.general.changeCount
        #endif
        withAnimation(.easeOut(duration: 0.2)) {
            showClipboardCatchPill = false
        }
    }

    private func handleClipboardPasteStrings(_ strings: [String]) {
        dismissClipboardCatchPill()
        let combined = strings
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: "\n")
        guard !combined.isEmpty else { return }

        let normalized = SharedPostNormalizer.normalize(rawText: combined)
        let handoff = ShareHandoffRequest(
            draftText: combined,
            rawText: combined,
            urlString: normalized.canonicalURL,
            action: store.quickForwardPreferences.defaultAction,
            autoSend: store.quickForwardPreferences.hasDefaultTarget,
            source: "clipboard"
        )
        if store.quickForwardPreferences.hasDefaultTarget {
            Task { await performBackgroundQuickForward(handoff: handoff) }
        } else {
            presentSheetSafely(.shareComposer(handoff: handoff))
        }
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

// MARK: - Quick Forward Confirmation Toast

private struct QuickForwardToastView: View {
    let toast: QuickForwardToastBanner
    let onOpen: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: toast.isQueuedOffline ? "clock.arrow.circlepath" : "checkmark.circle.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(toast.isQueuedOffline ? NousTheme.wakeup : NousTheme.ok)

            VStack(alignment: .leading, spacing: 2) {
                Text(
                    toast.isQueuedOffline
                        ? L10n.t("Queued for \(toast.hubName) · \(toast.botName)", "已暂存队列 → \(toast.hubName) · \(toast.botName)")
                        : L10n.t("Forwarded to \(toast.hubName) · \(toast.botName)", "已转发给 \(toast.hubName) · \(toast.botName)")
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)

                Text("\(toast.platform.badgeLabel(isChinese: L10n.isChinese)) · \(toast.action.chipLabel(isChinese: L10n.isChinese))")
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            Button {
                Haptics.light()
                onOpen()
            } label: {
                Text(L10n.t("Open", "查看"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(NousTheme.primaryButtonBg, in: Capsule())
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("quick-forward-toast-open-button")

            Button {
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NousTheme.inkTertiary)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Dismiss", "关闭"))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(NousTheme.ok.opacity(0.32), lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.12), radius: 10, x: 0, y: 4)
        .padding(.horizontal, 14)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("quick-forward-toast")
    }
}

// MARK: - Zero-Permission-Prompt In-App Clipboard Smart-Catch Pill

private struct ClipboardSmartCatchPill: View {
    let targetBotLabel: String
    let isDispatching: Bool
    let onPasteStrings: ([String]) -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "link.badge.plus")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.accent)

            Text(L10n.t("Forward link to \(targetBotLabel)", "转发链接给 \(targetBotLabel)"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(NousTheme.inkPrimary)
                .lineLimit(1)

            if isDispatching {
                ProgressView()
                    .controlSize(.mini)
            } else {
                PasteButton(payloadType: String.self) { items in
                    Haptics.medium()
                    onPasteStrings(items)
                }
                .labelStyle(.titleOnly)
                .buttonBorderShape(.capsule)
                .controlSize(.small)
                .tint(NousTheme.accent)
                .accessibilityIdentifier("clipboard-smart-catch-paste-button")
            }

            Button {
                Haptics.light()
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NousTheme.inkTertiary)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Dismiss", "忽略"))
            .accessibilityIdentifier("clipboard-smart-catch-dismiss-button")
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .padding(.vertical, 7)
        .background(.regularMaterial, in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(NousTheme.hairline, lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.14), radius: 12, x: 0, y: 4)
        .padding(.horizontal, 16)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("clipboard-smart-catch-pill")
    }
}

#if canImport(UIKit)
private final class SendablePasteboardBox: @unchecked Sendable {
    let pasteboard: UIPasteboard

    init(_ pasteboard: UIPasteboard) {
        self.pasteboard = pasteboard
    }
}

private enum ClipboardPatternDetector {
    /// Runs strictly `nonisolated` because UIKit invokes `UIPasteboard.detectPatterns(for:completionHandler:)`
    /// on `com.apple.UIKit.pasteboard.completion-queue`. Defining this completion closure inside a
    /// `@MainActor`-isolated SwiftUI `View` emits a Swift 6 runtime executor assertion
    /// (`_swift_task_checkIsolatedSwift`) that immediately traps with `SIGTRAP` on launch.
    nonisolated static func detectProbableWebURL(in box: SendablePasteboardBox) async -> Bool {
        let keyPaths: Set<PartialKeyPath<UIPasteboard.DetectedValues>> = [\.probableWebURL]
        return await withCheckedContinuation { continuation in
            box.pasteboard.detectPatterns(for: keyPaths) { result in
                switch result {
                case .success(let detected):
                    continuation.resume(returning: detected.contains(\.probableWebURL))
                case .failure:
                    continuation.resume(returning: false)
                }
            }
        }
    }
}
#endif
