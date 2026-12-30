import Foundation
import NousCore
#if canImport(UIKit)
import UIKit
#endif

#if canImport(UIKit)
/// Native `UIApplicationDelegate` adaptor wired into `NousApp` for:
/// - APNs device token registration (`didRegisterForRemoteNotificationsWithDeviceToken`)
/// - Graceful non-alarming fallback on Simulator / unsigned / wildcard builds
/// - Silent/background remote notification wakeup (`didReceiveRemoteNotification`) to refresh Hub inbox & badge.
@MainActor
final class NousAppDelegate: NSObject, UIApplicationDelegate {
    private weak var store: MultiHubStore?
    private weak var notificationManager: MobileNotificationManager?
    private var pendingDeviceTokenHex: String?
    private var pendingFailureErrorDescription: String?

    func attach(store: MultiHubStore, notificationManager: MobileNotificationManager) {
        self.store = store
        self.notificationManager = notificationManager

        if let tokenHex = pendingDeviceTokenHex {
            pendingDeviceTokenHex = nil
            notificationManager.didRegisterForRemoteNotifications(tokenHex: tokenHex)
        } else if let failure = pendingFailureErrorDescription {
            pendingFailureErrorDescription = nil
            notificationManager.didFailToRegisterForRemoteNotifications(errorDescription: failure)
        }
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        let tokenHex = ApnsTokenFormatter.hexString(from: deviceToken)
        guard ApnsTokenFormatter.isValidHexToken(tokenHex) else { return }
        if let manager = notificationManager {
            manager.didRegisterForRemoteNotifications(tokenHex: tokenHex)
        } else {
            pendingDeviceTokenHex = tokenHex
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        let description = error.localizedDescription
        if let manager = notificationManager {
            manager.didFailToRegisterForRemoteNotifications(errorDescription: description)
        } else {
            pendingFailureErrorDescription = description
        }
    }

    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        Task { @MainActor in
            if let liveStore = self.store, liveStore.isShowcaseMode {
                completionHandler(.noData)
                return
            }

            let targetHubId = (userInfo["hubId"] as? String) ?? (userInfo["hub"] as? String)
            let result: (refreshed: Bool, badgeCount: Int, widgetSnapshot: NousWidgetFleetSnapshot?) =
                await NousAppCoordinator.shared.withStore { store in
                    guard !store.isShowcaseMode, !store.hubs.isEmpty else {
                        return (false, 0, nil)
                    }
                    await store.switchHubIfMatched(targetHubId)
                    if store.connectionStatus.badge == .offline {
                        await store.connectActiveHub()
                    } else {
                        await store.refreshActiveHub()
                    }
                    let count = store.snapshot.inbox.actionableCount
                    let widgetSnap = LiveActivityCoordinator.buildWidgetSnapshot(from: store)
                    return (store.connectionStatus.badge != .offline, count, widgetSnap)
                }

            if let manager = self.notificationManager {
                await manager.syncBadgeCount(result.badgeCount)
            }
            if let widgetSnap = result.widgetSnapshot {
                NousSharedContainerStore.saveWidgetSnapshot(widgetSnap)
            }
            completionHandler(result.refreshed ? .newData : .noData)
        }
    }
}
#endif
