import Foundation
import NousCore
import Observation
import SwiftUI
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

private final class NotificationCenterDelegateBridge: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var _onAction: (@Sendable (NousNotificationParsedAction) async -> Void)?

    var onAction: (@Sendable (NousNotificationParsedAction) async -> Void)? {
        get {
            lock.lock()
            defer { lock.unlock() }
            return _onAction
        }
        set {
            lock.lock()
            defer { lock.unlock() }
            _onAction = newValue
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        // In foreground, we render our non-blocking Calm Precision in-app banner; keep badge updated.
        [.badge]
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let content = response.notification.request.content
        let userText = (response as? UNTextInputNotificationResponse)?.userText
        let parsedAction = NousNotificationProtocol.parseAction(
            actionIdentifier: response.actionIdentifier,
            categoryIdentifier: content.categoryIdentifier,
            userInfo: content.userInfo,
            userText: userText
        )
        if let handler = onAction {
            await handler(parsedAction)
        }
    }
}

/// Manages local `UNUserNotificationCenter` permissions, interactive lock-screen notification
/// categories (`NOUS_APPROVAL_SOFT_L2`, `NOUS_APPROVAL_HARD_L2`, `NOUS_DECISION_PROMPT`),
/// App Icon badge syncing, background local alert delivery, and foreground floating alert banners.
@MainActor
@Observable
final class MobileNotificationManager {
    private static let apnsTokenDefaultsKey = "nous.ios.apns.deviceToken.v1"

    private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    private(set) var activeBanner: MobileAlertItem? = nil
    private(set) var apnsState: ApnsRegistrationState = .unregistered
    private(set) var apnsDeviceTokenHex: String? = nil
    private(set) var isSyncingApnsToHub: Bool = false

    private let delegateBridge = NotificationCenterDelegateBridge()
    private weak var attachedStore: MultiHubStore?
    private var bannerDismissTask: Task<Void, Never>?
    private var didAutoPromptForPermission = false
    private var lastSyncedHubIdForApns: String? = nil

    var interactiveCategorySpecs: [NousNotificationCategorySpec] {
        NousNotificationProtocol.categorySpecs
    }

    init() {
        if let savedToken = UserDefaults.standard.string(forKey: Self.apnsTokenDefaultsKey),
           ApnsTokenFormatter.isValidHexToken(savedToken) {
            self.apnsDeviceTokenHex = savedToken
            self.apnsState = .registered(
                tokenHint: ApnsTokenFormatter.maskedHint(for: savedToken),
                syncedToHub: false,
                updatedAt: Date()
            )
        }
        UNUserNotificationCenter.current().delegate = delegateBridge
        registerInteractiveCategories()
        delegateBridge.onAction = { [weak self] action in
            await self?.handleNotificationAction(action)
        }
    }

    /// Registers all 3 lock-screen interactive `UNNotificationCategory` definitions from `NousNotificationProtocol`.
    /// Security invariant: `NOUS_APPROVAL_HARD_L2` exposes ONLY foreground `REVIEW_IN_APP`
    /// (`.authenticationRequired` + `.foreground`) and ZERO background approve actions.
    func registerInteractiveCategories() {
        let isChinese = L10n.isChinese
        let categories: [UNNotificationCategory] = NousNotificationProtocol.categorySpecs.map { spec in
            let actions: [UNNotificationAction] = spec.actions.map { actionSpec in
                var options: UNNotificationActionOptions = []
                if actionSpec.options.contains(.authenticationRequired) {
                    options.insert(.authenticationRequired)
                }
                if actionSpec.options.contains(.destructive) {
                    options.insert(.destructive)
                }
                if actionSpec.options.contains(.foreground) {
                    options.insert(.foreground)
                }
                let title = isChinese ? actionSpec.titleZh : actionSpec.titleEn
                if actionSpec.isTextInput {
                    let buttonTitle = isChinese
                        ? (actionSpec.textInputButtonTitleZh ?? "发送")
                        : (actionSpec.textInputButtonTitleEn ?? "Send")
                    let placeholder = isChinese
                        ? (actionSpec.textInputPlaceholderZh ?? "输入回复…")
                        : (actionSpec.textInputPlaceholderEn ?? "Type reply…")
                    return UNTextInputNotificationAction(
                        identifier: actionSpec.identifier,
                        title: title,
                        options: options,
                        textInputButtonTitle: buttonTitle,
                        textInputPlaceholder: placeholder
                    )
                }
                return UNNotificationAction(
                    identifier: actionSpec.identifier,
                    title: title,
                    options: options
                )
            }
            return UNNotificationCategory(
                identifier: spec.identifier,
                actions: actions,
                intentIdentifiers: [],
                options: []
            )
        }
        UNUserNotificationCenter.current().setNotificationCategories(Set(categories))
    }

    func handleNotificationAction(_ action: NousNotificationParsedAction) async {
        switch action {
        case .ignored:
            return

        case .resolveSoftApproval(let hubId, let sessionId, let approvalId, let decision):
            let updatedBadge: Int? = await NousAppCoordinator.shared.withStore { store in
                await store.switchHubIfMatched(hubId)
                let ok = await store.resolveApprovalById(
                    approvalId: approvalId,
                    sessionId: sessionId,
                    decision: decision,
                    riskTier: "soft_l2"
                )
                return ok ? store.snapshot.inbox.actionableCount : nil
            }
            if let badge = updatedBadge {
                await syncBadgeCount(badge)
            }

        case .quickReplyDecision(let hubId, let sessionId, let decisionId, let text):
            let updatedBadge: Int? = await NousAppCoordinator.shared.withStore { store in
                await store.switchHubIfMatched(hubId)
                let ok = await store.answerDecisionById(
                    decisionId: decisionId,
                    sessionId: sessionId,
                    optionIds: [],
                    customText: text
                )
                return ok ? store.snapshot.inbox.actionableCount : nil
            }
            if let badge = updatedBadge {
                await syncBadgeCount(badge)
            }

        case .openForeground(let hubId, let sessionId, let deepLinkUrl, let prefersNeedsYouTab):
            if let url = deepLinkUrl {
                await NousAppCoordinator.shared.openDeepLink(url)
            } else {
                await NousAppCoordinator.shared.withStore { store in
                    await store.switchHubIfMatched(hubId)
                    if prefersNeedsYouTab {
                        store.selectedTab = .needsYou
                    } else if let sid = sessionId, !sid.isEmpty {
                        store.selectedTab = .sessions
                        await store.openSession(sid)
                    }
                }
            }
        }
    }

    func attach(store: MultiHubStore) {
        self.attachedStore = store
        store.onBadgeCountChanged = { [weak self] count in
            guard let self else { return }
            Task { @MainActor in
                await self.syncBadgeCount(count)
            }
        }
        store.onAlert = { [weak self, weak store] alert in
            guard let self, let store else { return }
            self.handleIncomingAlert(alert, store: store)
        }
        Task {
            await refreshAuthorizationStatus()
            await syncBadgeCount(store.snapshot.inbox.actionableCount)
            if !store.isShowcaseMode {
                registerForRemoteNotificationsIfEligible(isShowcaseMode: false)
                await syncApnsTokenToConnectedHub(forceOverride: false)
            }
        }
    }

    func refreshAuthorizationStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        self.authorizationStatus = settings.authorizationStatus
    }

    func requestAuthorizationIfNeeded(isShowcaseMode: Bool) async {
        guard !isShowcaseMode else { return }
        await refreshAuthorizationStatus()
        if authorizationStatus == .authorized || authorizationStatus == .provisional || authorizationStatus == .ephemeral {
            registerForRemoteNotificationsIfEligible(isShowcaseMode: false)
            return
        }
        guard authorizationStatus == .notDetermined, !didAutoPromptForPermission else { return }
        didAutoPromptForPermission = true
        await requestAuthorization()
    }

    @discardableResult
    func requestAuthorization() async -> Bool {
        do {
            let granted = try await UNUserNotificationCenter.current().requestAuthorization(
                options: [.alert, .sound, .badge]
            )
            await refreshAuthorizationStatus()
            if granted, attachedStore?.isShowcaseMode != true {
                registerForRemoteNotificationsIfEligible(isShowcaseMode: false)
            }
            return granted
        } catch {
            await refreshAuthorizationStatus()
            return false
        }
    }

    func registerForRemoteNotificationsIfEligible(isShowcaseMode: Bool) {
        guard !isShowcaseMode else { return }
        guard authorizationStatus == .authorized
            || authorizationStatus == .provisional
            || authorizationStatus == .ephemeral else {
            return
        }
        #if canImport(UIKit)
        if !apnsState.isRegistered {
            apnsState = .registering
        }
        UIApplication.shared.registerForRemoteNotifications()
        #endif
    }

    func didRegisterForRemoteNotifications(tokenHex: String) {
        let normalized = tokenHex.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard ApnsTokenFormatter.isValidHexToken(normalized) else { return }
        apnsDeviceTokenHex = normalized
        UserDefaults.standard.set(normalized, forKey: Self.apnsTokenDefaultsKey)
        lastSyncedHubIdForApns = nil
        apnsState = .registered(
            tokenHint: ApnsTokenFormatter.maskedHint(for: normalized),
            syncedToHub: false,
            updatedAt: Date()
        )
        Task {
            await syncApnsTokenToConnectedHub(forceOverride: false)
        }
    }

    func didFailToRegisterForRemoteNotifications(errorDescription: String) {
        let hint = ApnsCapabilityHintFormatter.friendlyFallbackHint(
            for: errorDescription,
            isChinese: L10n.isChinese
        )
        apnsState = .localFallback(reason: hint)
    }

    /// Pushes the registered APNs device token to the currently connected Hub via
    /// `PUT /api/v1/devices/:deviceId/push` (`provider: .apns`).
    /// When `forceOverride == false`, avoids clobbering an existing Bark/Webhook channel.
    @discardableResult
    func syncApnsTokenToConnectedHub(forceOverride: Bool = false) async -> Bool {
        guard let tokenHex = apnsDeviceTokenHex,
              ApnsTokenFormatter.isValidHexToken(tokenHex),
              let store = attachedStore,
              !store.isShowcaseMode,
              let hubId = store.activeHub?.id,
              store.connectionStatus.badge == .directLan
                || store.connectionStatus.badge == .directVpn
                || store.connectionStatus.badge == .e2eeRelay else {
            return false
        }
        if !forceOverride && lastSyncedHubIdForApns == hubId && apnsState.isSyncedToHub {
            return true
        }
        guard !isSyncingApnsToHub else { return false }
        isSyncingApnsToHub = true
        defer { isSyncingApnsToHub = false }

        do {
            let existing = try? await store.fetchPushChannel()
            guard ApnsDevicePushPayloadBuilder.shouldAutoSync(
                existingResponse: existing,
                forceOverride: forceOverride
            ) else {
                return false
            }
            let payload = ApnsDevicePushPayloadBuilder.makeConfig(
                deviceTokenHex: tokenHex,
                existingSummary: existing?.channel
            )
            _ = try await store.savePushChannel(payload)
            lastSyncedHubIdForApns = hubId
            apnsState = .registered(
                tokenHint: ApnsTokenFormatter.maskedHint(for: tokenHex),
                syncedToHub: true,
                updatedAt: Date()
            )
            return true
        } catch {
            return false
        }
    }

    func syncBadgeCount(_ count: Int) async {
        let safeCount = max(0, count)
        try? await UNUserNotificationCenter.current().setBadgeCount(safeCount)
    }

    func dismissBanner() {
        bannerDismissTask?.cancel()
        bannerDismissTask = nil
        activeBanner = nil
    }

    func openAlert(_ alert: MobileAlertItem, store: MultiHubStore) {
        dismissBanner()
        Task {
            if let url = URL(string: alert.deepLinkUrl) {
                await store.handleDeepLink(url)
            } else if alert.prefersNeedsYouTab {
                store.selectedTab = .needsYou
            } else if !alert.sessionId.isEmpty {
                store.selectedTab = .sessions
                await store.openSession(alert.sessionId)
            }
        }
    }

    func handleIncomingAlert(_ alert: MobileAlertItem, store: MultiHubStore) {
        guard !store.isShowcaseMode else { return }

        if store.currentScenePhase == .background {
            scheduleLocalNotification(alert, badgeCount: store.snapshot.inbox.actionableCount)
        } else {
            // Active or transient `.inactive` (Face ID / permission prompt): never fire local notification.
            guard !MobileAlertTracker.shouldSuppressForegroundBanner(
                alert: alert,
                isAppActive: true,
                selectedTab: store.selectedTab,
                selectedSessionId: store.selectedSessionId
            ) else {
                return
            }
            presentInAppBanner(alert)
        }
    }

    private func presentInAppBanner(_ alert: MobileAlertItem) {
        bannerDismissTask?.cancel()
        if alert.isUrgent {
            Haptics.warning()
        } else {
            Haptics.light()
        }
        activeBanner = alert
        bannerDismissTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 6_500_000_000)
            guard !Task.isCancelled else { return }
            await MainActor.run {
                if self?.activeBanner?.id == alert.id {
                    self?.activeBanner = nil
                }
            }
        }
    }

    private func scheduleLocalNotification(_ alert: MobileAlertItem, badgeCount: Int) {
        let content = UNMutableNotificationContent()
        content.title = alert.title
        content.body = alert.body
        content.sound = .default
        content.badge = NSNumber(value: max(0, badgeCount))
        content.interruptionLevel = alert.isUrgent ? .timeSensitive : .active
        content.threadIdentifier = alert.sessionId.isEmpty ? "nous-alerts" : alert.sessionId
        if let categoryId = NousNotificationProtocol.categoryIdentifier(for: alert) {
            content.categoryIdentifier = categoryId
        }
        var userInfo: [String: Any] = [
            "deepLink": alert.deepLinkUrl,
            "sessionId": alert.sessionId,
            "hubId": alert.hubId,
            "kind": alert.kind.rawValue,
        ]
        if let entityId = alert.entityId, !entityId.isEmpty {
            userInfo["entityId"] = entityId
            if alert.kind == .approvalReq {
                userInfo["approvalId"] = entityId
                userInfo["riskTier"] = alert.isHardL2 ? "hard_l2" : "soft_l2"
            } else if alert.kind == .decisionRequested {
                userInfo["decisionId"] = entityId
            }
        }
        content.userInfo = userInfo
        let req = UNNotificationRequest(
            identifier: "nous-alert-\(alert.dedupeKey)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }
}

/// Non-blocking Calm Precision floating alert banner rendered at the top of the cockpit
/// when an urgent approval, decision, error, or completed turn arrives in the foreground.
struct InAppAlertBannerView: View {
    let alert: MobileAlertItem
    let onOpen: () -> Void
    let onDismiss: () -> Void

    private var accentColor: Color {
        switch alert.kind {
        case .approvalReq: return NousTheme.danger
        case .decisionRequested: return NousTheme.warn
        case .turnFailed, .anomalyCritical: return NousTheme.danger
        case .turnCompleted: return NousTheme.ok
        case .browserTakeoverReq, .terminalAttentionOpened: return NousTheme.delegation
        }
    }

    private var iconName: String {
        switch alert.kind {
        case .approvalReq: return "exclamationmark.shield.fill"
        case .decisionRequested: return "list.bullet.rectangle.portrait.fill"
        case .turnFailed: return "exclamationmark.triangle.fill"
        case .turnCompleted: return "checkmark.circle.fill"
        case .anomalyCritical: return "bolt.trianglebadge.exclamationmark.fill"
        case .browserTakeoverReq: return "safari.fill"
        case .terminalAttentionOpened: return "terminal.fill"
        }
    }

    private var actionLabel: String {
        alert.prefersNeedsYouTab
            ? L10n.t("Handle", "去处理")
            : L10n.t("Open", "查看")
    }

    private var buttonFillColor: Color {
        switch alert.kind {
        case .approvalReq, .turnFailed, .anomalyCritical: return NousTheme.dangerButtonFill
        case .decisionRequested: return NousTheme.warnButtonBg
        case .turnCompleted: return NousTheme.okButtonBg
        case .browserTakeoverReq, .terminalAttentionOpened: return NousTheme.delegationButtonBg
        }
    }

    @State private var dragOffsetY: CGFloat = 0

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            HStack(alignment: .center, spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(accentColor.opacity(0.14))
                        .frame(width: 34, height: 34)
                    Image(systemName: iconName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(accentColor)
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(alert.title)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(NousTheme.inkPrimary)
                        .lineLimit(1)
                    Text(alert.body)
                        .font(.caption2)
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(2)
                }

                Spacer(minLength: 4)
            }
            .contentShape(Rectangle())
            .onTapGesture {
                Haptics.medium()
                onOpen()
            }

            Button {
                Haptics.medium()
                onOpen()
            } label: {
                Text(actionLabel)
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(buttonFillColor, in: Capsule())
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(CalmPressButtonStyle())
            .accessibilityIdentifier("in-app-alert-open-button")

            Button {
                Haptics.light()
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NousTheme.inkTertiary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Dismiss alert", "关闭提醒"))
            .accessibilityIdentifier("in-app-alert-dismiss-button")
        }
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .padding(.vertical, 6)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(accentColor.opacity(0.32), lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.14), radius: 12, y: 6)
        .offset(y: min(0, dragOffsetY))
        .gesture(
            DragGesture(minimumDistance: 8)
                .onChanged { value in
                    if value.translation.height < 0 {
                        dragOffsetY = value.translation.height
                    }
                }
                .onEnded { value in
                    if value.translation.height < -24 || value.predictedEndTranslation.height < -48 {
                        Haptics.light()
                        onDismiss()
                    } else {
                        withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                            dragOffsetY = 0
                        }
                    }
                }
        )
        .padding(.horizontal, 14)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("in-app-alert-banner")
    }
}
