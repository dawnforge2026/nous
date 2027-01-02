import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

@main
struct NousApp: App {
    #if canImport(UIKit)
    @UIApplicationDelegateAdaptor(NousAppDelegate.self) private var appDelegate
    #endif
    @State private var store: MultiHubStore
    @State private var notificationManager = MobileNotificationManager()
    @State private var liveActivityCoordinator = LiveActivityCoordinator()
    @Environment(\.scenePhase) private var scenePhase

    private let forcedThemeOverride: ColorScheme?
    private let initialModalRoute: String?
    private let startConversationAtTop: Bool
    private let enableClipboardCatchInShowcase: Bool

    init() {
        let args = ProcessInfo.processInfo.arguments
        L10n.current = AppLocale.resolve(arguments: args)

        #if DEBUG
        #if canImport(UIKit)
        if args.contains("-nous-disable-animations") {
            UIView.setAnimationsEnabled(false)
        }
        #endif
        let showcaseConfig = DebugLaunchConfig.parse(arguments: args)
        self.forcedThemeOverride = showcaseConfig.forcedTheme
        self.initialModalRoute = showcaseConfig.modalRoute
        self.startConversationAtTop = showcaseConfig.startConversationAtTop
        self.enableClipboardCatchInShowcase = showcaseConfig.enableClipboardCatchInShowcase

        if showcaseConfig.isShowcaseEnabled {
            let ephemeralKeychain = KeychainStore(backing: InMemoryKeychainBacking())
            let suiteName = "org.nous.ios.showcase.\(UUID().uuidString)"
            let ephemeralDefaults = UserDefaults(suiteName: suiteName) ?? .standard
            let demoStore = MultiHubStore(
                keychain: ephemeralKeychain,
                cacheStore: EncryptedCacheStore(keychain: ephemeralKeychain),
                userDefaults: ephemeralDefaults
            )
            DemoShowcaseFixtures.hydrate(store: demoStore, route: showcaseConfig.route)
            NousAppCoordinator.shared.attach(store: demoStore)
            _store = State(initialValue: demoStore)
            return
        }
        #else
        self.forcedThemeOverride = nil
        self.initialModalRoute = nil
        self.startConversationAtTop = false
        self.enableClipboardCatchInShowcase = false
        #endif

        let liveStore = MultiHubStore()
        NousAppCoordinator.shared.attach(store: liveStore)
        _store = State(initialValue: liveStore)
    }

    private var effectiveColorScheme: ColorScheme? {
        if let forced = forcedThemeOverride {
            return forced
        }
        switch store.appearanceMode {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }

    var body: some Scene {
        WindowGroup {
            ZStack {
                RootCockpitView(
                    store: store,
                    notificationManager: notificationManager,
                    initialModalRoute: initialModalRoute,
                    startConversationAtTop: startConversationAtTop,
                    enableClipboardCatchInShowcase: enableClipboardCatchInShowcase
                )
                    .task {
                        notificationManager.attach(store: store)
                        #if canImport(UIKit)
                        appDelegate.attach(store: store, notificationManager: notificationManager)
                        #endif
                        if !store.isShowcaseMode {
                            if !store.hubs.isEmpty {
                                await notificationManager.requestAuthorizationIfNeeded(isShowcaseMode: false)
                            }
                            await store.connectActiveHub()
                            await notificationManager.syncApnsTokenToConnectedHub(forceOverride: false)
                            liveActivityCoordinator.sync(from: store)
                        }
                    }
                    .onChange(of: store.hubs.count) { _, nextCount in
                        if nextCount > 0 && !store.isShowcaseMode {
                            Task {
                                await notificationManager.requestAuthorizationIfNeeded(isShowcaseMode: false)
                            }
                        }
                    }
                    .onChange(of: store.connectionStatus.badge) { _, nextBadge in
                        if (nextBadge == .directLan || nextBadge == .directVpn || nextBadge == .e2eeRelay) && !store.isShowcaseMode {
                            Task {
                                await notificationManager.syncApnsTokenToConnectedHub(forceOverride: false)
                            }
                        }
                        liveActivityCoordinator.sync(from: store)
                    }
                    .onChange(of: store.snapshotRevision) { _, _ in
                        liveActivityCoordinator.sync(from: store)
                    }
                    .onChange(of: store.activeHubId) { _, _ in
                        if !store.isShowcaseMode {
                            Task {
                                await notificationManager.syncApnsTokenToConnectedHub(forceOverride: false)
                            }
                        }
                        liveActivityCoordinator.sync(from: store)
                    }
                    .onOpenURL { url in
                        Task {
                            await store.handleDeepLink(url)
                        }
                    }

                // Privacy Shield: restrict strictly to `.background` so Face ID Hard L2 prompts,
                // system permission sheets, and Control Center (`.inactive`) are NEVER obscured.
                // Cover instantaneously (zero-duration) on `.background` so the iOS App Switcher
                // snapshot never captures translucent or partially faded sensitive content.
                Group {
                    if scenePhase == .background {
                        PrivacyShieldView()
                            .transition(.opacity)
                    }
                }
                .animation(scenePhase == .background ? nil : .easeOut(duration: 0.16), value: scenePhase == .background)
            }
            .preferredColorScheme(effectiveColorScheme)
            .onChange(of: scenePhase) { _, nextPhase in
                let mapped: AppScenePhase
                switch nextPhase {
                case .active: mapped = .active
                case .inactive: mapped = .inactive
                case .background: mapped = .background
                @unknown default: mapped = .inactive
                }
                store.handleScenePhaseChanged(mapped)
            }
        }
    }
}

private struct PrivacyShieldView: View {
    var body: some View {
        ZStack {
            NousTheme.canvas
                .ignoresSafeArea()
            VStack(spacing: 14) {
                PrismFacetMark(size: 72, showTileBackground: true)
                Text("Nous")
                    .font(.title2.weight(.bold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Text(L10n.t("Protected in background", "后台隐私保护已开启"))
                    .font(.footnote)
                    .foregroundStyle(NousTheme.inkSecondary)
            }
        }
        .accessibilityIdentifier("privacy-shield-view")
    }
}
