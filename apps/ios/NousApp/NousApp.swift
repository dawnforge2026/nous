import NousCore
import SwiftUI

@main
struct NousApp: App {
    @State private var store = MultiHubStore()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            ZStack {
                RootCockpitView(store: store)
                    .task {
                        await store.connectActiveHub()
                    }
                    .onOpenURL { url in
                        Task {
                            await store.handleDeepLink(url)
                        }
                    }

                // Privacy Shield: blur sensitive agent conversations in iOS app switcher
                if scenePhase != .active {
                    PrivacyShieldView()
                        .transition(.opacity)
                }
            }
            .animation(.easeInOut(duration: 0.15), value: scenePhase)
            .onChange(of: scenePhase) { _, nextPhase in
                store.handleScenePhaseChanged(isActive: nextPhase == .active)
            }
        }
    }
}

private struct PrivacyShieldView: View {
    var body: some View {
        ZStack {
            Rectangle()
                .fill(.ultraThinMaterial)
                .ignoresSafeArea()
            VStack(spacing: 12) {
                Image(systemName: "lock.shield.fill")
                    .font(.system(size: 44))
                    .foregroundStyle(.secondary)
                Text("Nous")
                    .font(.title2.weight(.semibold))
                Text("Protected while inactive")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }
}
