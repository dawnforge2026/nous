import NousCore
import SwiftUI
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Settings Navigation Routes

enum SettingsRoute: String, Hashable {
    case hubsAndMaintenance
    case hubMaintenance
    case quickForward
    case notifications
    case securityAndApprovals
    case preferences
}

// MARK: - Local Bark Push Form State & Dirty Snapshot

private struct BarkPushFormSnapshot: Equatable {
    var endpoint: String
    var deviceKey: String
    var encryptionKey: String
    var clearEncryptionKeyRequested: Bool
    var enabled: Bool
    var events: Set<MobilePushEventKind>
    var quietHoursEnabled: Bool
    var quietStartHour: Int
    var quietStartMinute: Int
    var quietEndHour: Int
    var quietEndMinute: Int
    var quietBypassHardL2: Bool
}

private struct BarkPushFormState {
    var endpoint: String = ""
    var deviceKey: String = ""
    var encryptionKey: String = ""
    var hasServerEncryptionKey: Bool = false
    var clearEncryptionKeyRequested: Bool = false
    var hasServerDeviceKey: Bool = false
    var serverDeviceKeyHint: String? = nil
    var configured: Bool = false
    var enabled: Bool = true
    var events: Set<MobilePushEventKind> = Set(MobilePushEventKind.allCases)
    var statusText: String? = nil
    var statusIsError: Bool = false
    var parseFeedbackText: String? = nil
    var parseFeedbackIsWarning: Bool = false
    var isSaving: Bool = false
    var quietHoursEnabled: Bool = false
    var quietStartTime: Date = BarkPushFormState.makeTimeDate(hour: 23, minute: 0)
    var quietEndTime: Date = BarkPushFormState.makeTimeDate(hour: 8, minute: 0)
    var quietBypassHardL2: Bool = true

    var effectiveHasEncryptionKey: Bool {
        let hasDraft = !encryptionKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return hasDraft || (hasServerEncryptionKey && !clearEncryptionKeyRequested)
    }

    mutating func reset() {
        self = BarkPushFormState()
    }

    func snapshot() -> BarkPushFormSnapshot {
        let start = Calendar.current.dateComponents([.hour, .minute], from: quietStartTime)
        let end = Calendar.current.dateComponents([.hour, .minute], from: quietEndTime)
        return BarkPushFormSnapshot(
            endpoint: endpoint.trimmingCharacters(in: .whitespacesAndNewlines),
            deviceKey: deviceKey.trimmingCharacters(in: .whitespacesAndNewlines),
            encryptionKey: encryptionKey.trimmingCharacters(in: .whitespacesAndNewlines),
            clearEncryptionKeyRequested: clearEncryptionKeyRequested,
            enabled: enabled,
            events: events,
            quietHoursEnabled: quietHoursEnabled,
            quietStartHour: start.hour ?? 23,
            quietStartMinute: start.minute ?? 0,
            quietEndHour: end.hour ?? 8,
            quietEndMinute: end.minute ?? 0,
            quietBypassHardL2: quietBypassHardL2
        )
    }

    func currentQuietHours() -> MobileQuietHours {
        let startComps = Calendar.current.dateComponents([.hour, .minute], from: quietStartTime)
        let endComps = Calendar.current.dateComponents([.hour, .minute], from: quietEndTime)
        return MobileQuietHours(
            enabled: quietHoursEnabled,
            startHour: startComps.hour ?? 23,
            startMinute: startComps.minute ?? 0,
            endHour: endComps.hour ?? 8,
            endMinute: endComps.minute ?? 0,
            timezone: TimeZone.current.identifier,
            bypassHardL2: quietBypassHardL2
        )
    }

    static func makeTimeDate(hour: Int, minute: Int) -> Date {
        var comps = Calendar.current.dateComponents([.year, .month, .day], from: Date())
        comps.hour = hour
        comps.minute = minute
        return Calendar.current.date(from: comps) ?? Date()
    }
}

@MainActor
private func dismissActiveKeyboard() {
    #if canImport(UIKit)
    UIApplication.shared.sendAction(
        #selector(UIResponder.resignFirstResponder),
        to: nil,
        from: nil,
        for: nil
    )
    #endif
}

// MARK: - Main Settings Sheet (Clean iOS Drill-Down IA)

struct SettingsSheetView: View {
    @Bindable var store: MultiHubStore
    var notificationManager: MobileNotificationManager? = nil
    var initialRoute: SettingsRoute? = nil
    @Environment(\.dismiss) private var dismiss

    @State private var navPath: [SettingsRoute]
    @State private var showQRScanner = false
    @State private var pushForm = BarkPushFormState()
    @State private var savedPushSnapshot: BarkPushFormSnapshot? = nil

    // Hub management dialogs
    @State private var renameHubTarget: HubProfile? = nil
    @State private var renameHubDraft: String = ""
    @State private var editUrlsHub: HubProfile? = nil
    @State private var confirmClearCacheHub: HubProfile? = nil
    @State private var confirmRemoveHub: HubProfile? = nil

    // Paired device actions
    @State private var renameDeviceTarget: ClientDeviceRecord? = nil
    @State private var renameDeviceDraft: String = ""
    @State private var confirmRotateTokenDevice: ClientDeviceRecord? = nil
    @State private var isRotatingToken = false
    @State private var deviceActionNotice: String? = nil
    @State private var deviceActionIsError = false
    @State private var confirmRevokeDevice: ClientDeviceRecord? = nil

    @State private var copiedDiagnostics = false

    private let ttlOptions = [1, 3, 7, 14, 30]

    init(
        store: MultiHubStore,
        notificationManager: MobileNotificationManager? = nil,
        initialRoute: SettingsRoute? = nil
    ) {
        self.store = store
        self.notificationManager = notificationManager
        self.initialRoute = initialRoute
        self._navPath = State(initialValue: initialRoute.map { [$0] } ?? [])
    }

    private var currentDeviceHasAdminScope: Bool {
        guard let myId = store.activeHub?.deviceId,
              let me = store.pairedDevices.first(where: { $0.deviceId == myId }) else {
            return false
        }
        return me.scopes.contains("admin")
    }

    var body: some View {
        NavigationStack(path: $navPath) {
            Form {
                // 1. Appearance Picker at Root (instant visual theme control)
                Section(L10n.t("Appearance", "外观")) {
                    Picker(L10n.t("Theme", "主题"), selection: $store.appearanceMode) {
                        ForEach(AppAppearanceMode.allCases) { mode in
                            Text(L10n.appearance(mode)).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                    .accessibilityIdentifier("settings-appearance-picker")
                }

                // 2. Clean 4-Row iOS Drill-Down Navigation
                Section(L10n.t("Control Plane", "控制中心")) {
                    NavigationLink(value: SettingsRoute.hubsAndMaintenance) {
                        settingsCategoryRow(
                            icon: "server.rack",
                            tint: NousTheme.accent,
                            title: L10n.t("Hubs & Maintenance", "Hub 与维护"),
                            subtitle: hubsRowSubtitle,
                            badgeText: store.hubDrainStatus?.draining == true ? L10n.t("Draining", "排空中") : nil,
                            badgeTint: NousTheme.warn
                        )
                    }
                    .listRowBackground(NousTheme.cardBackground)
                    .accessibilityIdentifier("settings-hubs-maintenance-row")

                    NavigationLink(value: SettingsRoute.quickForward) {
                        settingsCategoryRow(
                            icon: "arrowshape.turn.up.right.fill",
                            tint: NousTheme.wakeup,
                            title: L10n.t("Quick Forward", "跨 App 快捷转发"),
                            subtitle: quickForwardRowSubtitle,
                            badgeText: store.quickForwardPreferences.hasDefaultTarget
                                ? store.quickForwardPreferences.defaultAction.shortLabel(isChinese: L10n.isChinese)
                                : nil,
                            badgeTint: NousTheme.accent
                        )
                    }
                    .listRowBackground(NousTheme.cardBackground)
                    .accessibilityIdentifier("settings-quick-forward-row")

                    NavigationLink(value: SettingsRoute.notifications) {
                        settingsCategoryRow(
                            icon: "bell.badge.fill",
                            tint: NousTheme.ok,
                            title: L10n.t("Notifications", "通知与后台推送"),
                            subtitle: notificationsRowSubtitle,
                            badgeText: pushForm.configured && pushForm.enabled
                                ? (pushForm.effectiveHasEncryptionKey ? "E2EE" : L10n.t("On", "已开"))
                                : nil,
                            badgeTint: NousTheme.ok
                        )
                    }
                    .listRowBackground(NousTheme.cardBackground)
                    .accessibilityIdentifier("settings-notifications-row")

                    NavigationLink(value: SettingsRoute.securityAndApprovals) {
                        settingsCategoryRow(
                            icon: "checkmark.shield.fill",
                            tint: NousTheme.delegation,
                            title: L10n.t("Security & Redlines", "安全与红线保护"),
                            subtitle: securityRowSubtitle
                        )
                    }
                    .listRowBackground(NousTheme.cardBackground)
                    .accessibilityIdentifier("settings-security-approvals-row")

                    NavigationLink(value: SettingsRoute.preferences) {
                        settingsCategoryRow(
                            icon: "slider.horizontal.3",
                            tint: NousTheme.inkSecondary,
                            title: L10n.t("Preferences", "偏好与诊断"),
                            subtitle: preferencesRowSubtitle
                        )
                    }
                    .listRowBackground(NousTheme.cardBackground)
                    .accessibilityIdentifier("settings-preferences-row")
                }

                // 3. Quick Hub Connection Status & Pair New Hub
                Section(L10n.t("Active Hub", "当前连接")) {
                    if let hub = store.activeHub {
                        HStack(spacing: 10) {
                            PrismFacetMark(size: 28, showTileBackground: true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(hub.cleanDisplayName)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                Text(L10n.networkBoundary(hub.networkBoundary))
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 4)
                            TransportBadgePill(status: store.connectionStatus)
                        }
                        .listRowBackground(NousTheme.cardBackground)
                    }

                    Button {
                        Haptics.light()
                        showQRScanner = true
                    } label: {
                        Label(L10n.t("Pair New Hub via QR / Link", "通过二维码 / 链接配对新 Hub"), systemImage: "qrcode.viewfinder")
                            .foregroundStyle(NousTheme.accent)
                    }
                    .listRowBackground(NousTheme.cardBackground)
                    .accessibilityIdentifier("settings-pair-hub-button")
                }
            }
            .nousGroupedFormStyle()
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                await notificationManager?.refreshAuthorizationStatus()
                await loadExistingPushConfig()
                await store.refreshAuxiliaryData()
            }
            .navigationTitle(L10n.t("Settings", "设置"))
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: SettingsRoute.self) { route in
                switch route {
                case .hubsAndMaintenance:
                    hubsAndMaintenanceSubView
                case .hubMaintenance:
                    HubMaintenanceView(store: store)
                case .quickForward:
                    QuickForwardSettingsView(store: store)
                case .notifications:
                    notificationsSubView
                case .securityAndApprovals:
                    securityAndApprovalsSubView
                case .preferences:
                    preferencesSubView
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                }
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button(L10n.t("Done", "完成")) {
                        dismissActiveKeyboard()
                    }
                }
            }
            .sheet(isPresented: $showQRScanner) {
                QRScannerSheetView(store: store)
            }
            .sheet(item: $editUrlsHub) { hub in
                EditDirectUrlsSheetView(hub: hub) { updatedUrls in
                    await store.updateDirectUrls(updatedUrls, for: hub.id)
                }
            }
            .alert(
                L10n.t("Rename Hub", "重命名 Hub"),
                isPresented: Binding(
                    get: { renameHubTarget != nil },
                    set: { if !$0 { renameHubTarget = nil } }
                )
            ) {
                TextField(L10n.t("Hub Name", "Hub 名称"), text: $renameHubDraft)
                    .autocorrectionDisabled()
                Button(L10n.t("Cancel", "取消"), role: .cancel) {
                    renameHubTarget = nil
                }
                Button(L10n.t("Save", "保存")) {
                    if let hub = renameHubTarget {
                        let trimmed = renameHubDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty {
                            Haptics.success()
                            store.renameHub(hub.id, to: trimmed)
                        }
                    }
                    renameHubTarget = nil
                }
            } message: {
                Text(L10n.t(
                    "Choose a friendly display name for this Hub on this device.",
                    "为本设备上的此 Hub 设置一个易识别的名称。"
                ))
            }
            .alert(
                L10n.t("Rename This Device", "重命名本机"),
                isPresented: Binding(
                    get: { renameDeviceTarget != nil },
                    set: { if !$0 { renameDeviceTarget = nil } }
                )
            ) {
                TextField(L10n.t("Device Label", "设备名称"), text: $renameDeviceDraft)
                    .autocorrectionDisabled()
                Button(L10n.t("Cancel", "取消"), role: .cancel) {
                    renameDeviceTarget = nil
                }
                Button(L10n.t("Save", "保存")) {
                    if let dev = renameDeviceTarget {
                        let trimmed = renameDeviceDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty {
                            Task {
                                await store.updateDeviceLabel(deviceId: dev.deviceId, label: trimmed)
                                if let err = store.lastErrorMessage {
                                    Haptics.error()
                                    deviceActionIsError = true
                                    deviceActionNotice = err
                                } else {
                                    Haptics.success()
                                    deviceActionIsError = false
                                    deviceActionNotice = L10n.t("Device renamed to \"\(trimmed)\"", "设备已重命名为“\(trimmed)”")
                                }
                            }
                        }
                    }
                    renameDeviceTarget = nil
                }
            } message: {
                Text(L10n.t(
                    "Update how this iOS device appears in your Hub's paired devices list.",
                    "更新此 iOS 设备在 Hub 已配对设备列表中的显示名称。"
                ))
            }
            .alert(
                L10n.t("Rotate Device Token?", "轮换设备令牌？"),
                isPresented: Binding(
                    get: { confirmRotateTokenDevice != nil },
                    set: { if !$0 { confirmRotateTokenDevice = nil } }
                )
            ) {
                Button(L10n.t("Cancel", "取消"), role: .cancel) {
                    confirmRotateTokenDevice = nil
                }
                Button(L10n.t("Rotate Token", "确认轮换"), role: .destructive) {
                    if let dev = confirmRotateTokenDevice, !isRotatingToken {
                        isRotatingToken = true
                        Task {
                            defer { isRotatingToken = false }
                            let ok = await store.rotateDeviceToken(deviceId: dev.deviceId)
                            if ok {
                                Haptics.success()
                                deviceActionIsError = false
                                deviceActionNotice = L10n.t(
                                    "Device token rotated and reconnected securely.",
                                    "设备令牌已轮换，并已使用新令牌重新连接。"
                                )
                            } else {
                                Haptics.error()
                                deviceActionIsError = true
                                deviceActionNotice = store.lastErrorMessage
                                    ?? L10n.t("Failed to rotate device token.", "设备令牌轮换失败。")
                            }
                        }
                    }
                    confirmRotateTokenDevice = nil
                }
            } message: {
                Text(L10n.t(
                    "Your current device token will be invalidated immediately and replaced with a newly minted token in Keychain. Active connections will briefly reconnect.",
                    "当前设备令牌将立即失效，并在钥匙串中替换为新签发的令牌。当前连接会短暂重连。"
                ))
            }
            .alert(
                L10n.t("Clear Local Cache?", "清空本地缓存？"),
                isPresented: Binding(
                    get: { confirmClearCacheHub != nil },
                    set: { if !$0 { confirmClearCacheHub = nil } }
                )
            ) {
                Button(L10n.t("Cancel", "取消"), role: .cancel) { confirmClearCacheHub = nil }
                Button(L10n.t("Clear Cache", "确认清空"), role: .destructive) {
                    if let hub = confirmClearCacheHub {
                        Haptics.warning()
                        Task { await store.clearCache(for: hub.id) }
                    }
                    confirmClearCacheHub = nil
                }
            } message: {
                Text(L10n.t(
                    "Cached transcripts will be deleted from this device. Your Hub pairing stays intact.",
                    "将删除本机加密缓存的会话记录，不会解除与 Hub 的配对关系。"
                ))
            }
            .alert(
                L10n.t("Remove Hub?", "移除此 Hub？"),
                isPresented: Binding(
                    get: { confirmRemoveHub != nil },
                    set: { if !$0 { confirmRemoveHub = nil } }
                )
            ) {
                Button(L10n.t("Cancel", "取消"), role: .cancel) { confirmRemoveHub = nil }
                Button(L10n.t("Remove", "确认移除"), role: .destructive) {
                    if let hub = confirmRemoveHub {
                        Haptics.warning()
                        Task { await store.removeHub(hub.id) }
                    }
                    confirmRemoveHub = nil
                }
            } message: {
                Text(L10n.t(
                    "All local keys, tokens, and encrypted cache for this Hub will be permanently wiped.",
                    "此操作将永久清除该 Hub 在本机的所有密钥、令牌和加密缓存。"
                ))
            }
            .alert(
                L10n.t("Revoke Paired Device?", "吊销已配对设备？"),
                isPresented: Binding(
                    get: { confirmRevokeDevice != nil },
                    set: { if !$0 { confirmRevokeDevice = nil } }
                )
            ) {
                Button(L10n.t("Cancel", "取消"), role: .cancel) { confirmRevokeDevice = nil }
                Button(L10n.t("Revoke Device", "确认吊销"), role: .destructive) {
                    if let dev = confirmRevokeDevice {
                        Haptics.warning()
                        Task { await store.revokeDevice(dev) }
                    }
                    confirmRevokeDevice = nil
                }
            } message: {
                if let dev = confirmRevokeDevice {
                    Text(L10n.t(
                        "\"\(dev.label)\" will immediately lose Hub access, active E2EE tunnels, and push notifications.",
                        "“\(dev.label)”将立即断开 Hub 连接、端到端中继隧道及消息推送。"
                    ))
                }
            }
            .task(id: store.activeHubId) {
                pushForm.reset()
                savedPushSnapshot = pushForm.snapshot()
                deviceActionNotice = nil
                deviceActionIsError = false
                await notificationManager?.refreshAuthorizationStatus()
                await loadExistingPushConfig()
                await store.refreshAuxiliaryData()
            }
        }
    }

    // MARK: - Root Category Row & Subtitles

    private func settingsCategoryRow(
        icon: String,
        tint: Color,
        title: String,
        subtitle: String,
        badgeText: String? = nil,
        badgeTint: Color = NousTheme.accent
    ) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.white)
                .frame(width: 30, height: 30)
                .background(tint, in: RoundedRectangle(cornerRadius: 8, style: .continuous))

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Text(subtitle)
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            if let badgeText {
                Text(badgeText)
                    .font(.caption2.monospacedDigit().weight(.bold))
                    .foregroundStyle(badgeTint)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(badgeTint.opacity(0.14), in: Capsule())
            }
        }
        .padding(.vertical, 2)
    }

    private var hubsRowSubtitle: String {
        let count = store.hubs.count
        let activeName = store.activeHub?.cleanDisplayName ?? L10n.t("None", "无")
        return L10n.t("\(count) paired · \(activeName)", "已配对 \(count) 个 · \(activeName)")
    }

    private var quickForwardRowSubtitle: String {
        let prefs = store.quickForwardPreferences
        if let hubId = prefs.defaultHubId,
           let hub = store.hubs.first(where: { $0.id == hubId }) {
            let botName: String? = (hub.id == store.activeHubId)
                ? store.snapshot.bots.first(where: { $0.id == prefs.defaultBotId })?.name
                : nil
            if let botName {
                return "\(hub.cleanDisplayName) · \(botName)"
            }
            if prefs.defaultBotId != nil {
                return L10n.t("\(hub.cleanDisplayName) · Default Bot set", "\(hub.cleanDisplayName) · 已设默认智能体")
            }
            return L10n.t("\(hub.cleanDisplayName) · Select Bot", "\(hub.cleanDisplayName) · 请选择智能体")
        }
        return L10n.t("Set default Hub, Bot & one-tap action", "配置默认 Hub、智能体与一键转发动作")
    }

    private var notificationsRowSubtitle: String {
        if notificationManager?.apnsState.isRegistered == true {
            return L10n.t("APNs registered · lock-screen actions ready", "APNs 已注册 · 锁屏快捷审批就绪")
        }
        if pushForm.configured && pushForm.enabled {
            return L10n.t("Local alerts & Bark push active", "本地提醒与 Bark 后台推送已开启")
        }
        return L10n.t("Local alerts, APNs/Bark & quiet hours", "本地提醒、APNs/Bark 与免打扰")
    }

    private func apnsStatusBadgeText(_ state: ApnsRegistrationState) -> String {
        switch state {
        case .registered(_, let synced, _):
            return synced
                ? L10n.t("Registered · Synced", "已注册 · 已同步")
                : L10n.t("Registered", "已注册")
        case .registering:
            return L10n.t("Registering…", "注册中…")
        case .localFallback, .unregistered:
            return L10n.t("Local Fallback", "本地回退")
        }
    }

    private func apnsStateSubtitle(_ state: ApnsRegistrationState) -> String {
        switch state {
        case .registered(let hint, let synced, _):
            return synced
                ? L10n.t("Device token \(hint) synced with Hub.", "设备令牌 \(hint) 已同步至 Hub。")
                : L10n.t("Device token \(hint) ready on device.", "设备令牌 \(hint) 已就绪，可同步至 Hub。")
        case .registering:
            return L10n.t("Requesting APNs device token from iOS…", "正在向 iOS 申请 APNs 设备令牌…")
        case .localFallback(let reason):
            return reason
        case .unregistered:
            return L10n.t(
                "Using local/relay alerts until APNs entitlement is enabled in Local.xcconfig.",
                "未配置 APNs 权限时自动使用本地与中继实时提醒。"
            )
        }
    }

    private func lockScreenCategorySummary(_ categoryId: String) -> String {
        switch categoryId {
        case NousNotificationCategoryID.approvalSoftL2:
            return L10n.t("Approve / Reject", "同意 / 拒绝")
        case NousNotificationCategoryID.approvalHardL2:
            return L10n.t("Face ID in App", "应用内面容验证")
        case NousNotificationCategoryID.decisionPrompt:
            return L10n.t("Quick Reply", "快捷文本回复")
        default:
            return L10n.t("Active", "已启用")
        }
    }

    private var securityRowSubtitle: String {
        let faceId = store.requireFaceIdForHardL2 ? L10n.t("Face ID on", "面容 ID 已开启") : L10n.t("Face ID off", "面容 ID 未开启")
        return L10n.t("\(faceId) · \(store.pairedDevices.count) devices", "\(faceId) · \(store.pairedDevices.count) 台设备")
    }

    private var preferencesRowSubtitle: String {
        L10n.t("Voice dispatch, local cache & diagnostics", "语音派单、本地缓存与连接诊断")
    }

    // MARK: - Sub-View 1: Hubs & Maintenance

    private var hubsAndMaintenanceSubView: some View {
        Form {
            Section(L10n.t("Paired Hubs", "已配对的 Hub")) {
                ForEach(store.hubs) { hub in
                    pairedHubRow(hub)
                }

                Button {
                    Haptics.light()
                    showQRScanner = true
                } label: {
                    Label(L10n.t("Pair New Hub via QR / Link", "通过二维码 / 链接配对新 Hub"), systemImage: "qrcode.viewfinder")
                        .foregroundStyle(NousTheme.accent)
                }
            }
            .listRowBackground(NousTheme.cardBackground)

            if store.activeHub != nil {
                Section(L10n.t("Lifecycle & Drain Control", "生命周期与排空维护")) {
                    NavigationLink(value: SettingsRoute.hubMaintenance) {
                        HStack(spacing: 10) {
                            Image(systemName: store.hubDrainStatus?.draining == true ? "pause.circle.fill" : "wrench.and.screwdriver.fill")
                                .font(.body)
                                .foregroundStyle(store.hubDrainStatus?.draining == true ? NousTheme.warn : NousTheme.accent)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("Hub Maintenance & Drain Mode", "Hub 维护与排空模式"))
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Text(
                                    store.hubDrainStatus?.draining == true
                                        ? L10n.t("Drain Mode active · Tap to manage or restart", "排空模式运行中 · 点击管理或安全重启")
                                        : L10n.t("Drain mode, active jobs & Face-ID safe restart", "排空模式、活跃任务与面容 ID 安全重启")
                                )
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    .accessibilityIdentifier("settings-hub-maintenance-link-row")
                }
                .listRowBackground(NousTheme.cardBackground)
            }

            if !store.pairedDevices.isEmpty {
                Section {
                    ForEach(store.pairedDevices) { dev in
                        pairedDeviceRow(dev)
                    }
                } header: {
                    Text(L10n.t("Paired Devices (\(store.pairedDevices.count))", "此 Hub 已配对设备 (\(store.pairedDevices.count))"))
                } footer: {
                    if let notice = deviceActionNotice {
                        Text(notice)
                            .font(.caption)
                            .foregroundStyle(deviceActionIsError ? NousTheme.danger : NousTheme.ok)
                    }
                }
                .listRowBackground(NousTheme.cardBackground)
            }
        }
        .nousGroupedFormStyle()
        .navigationTitle(L10n.t("Hubs & Maintenance", "Hub 与维护"))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await store.refreshAuxiliaryData()
        }
    }

    // MARK: - Sub-View 2: Notifications

    private var notificationsSubView: some View {
        Form {
            Section(L10n.t("On-Device Alerts", "本机通知")) {
                if let nm = notificationManager {
                    HStack(spacing: 10) {
                        Image(systemName: nm.authorizationStatus == .authorized ? "bell.badge.fill" : "bell.slash")
                            .foregroundStyle(nm.authorizationStatus == .authorized ? NousTheme.ok : NousTheme.warn)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L10n.t("On-Device Alerts & App Badge", "本机通知与桌面角标"))
                                .font(.subheadline.weight(.medium))
                            Text(notificationPermissionSubtitle(nm.authorizationStatus))
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                        Spacer()
                        if nm.authorizationStatus == .notDetermined {
                            Button(L10n.t("Enable", "开启")) {
                                Haptics.medium()
                                Task { await nm.requestAuthorization() }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(NousTheme.primaryButtonBg)
                            .controlSize(.mini)
                            .accessibilityIdentifier("settings-enable-local-alerts-button")
                        } else if nm.authorizationStatus == .denied {
                            Button(L10n.t("iOS Settings", "系统设置")) {
                                #if canImport(UIKit)
                                if let url = URL(string: UIApplication.openSettingsURLString) {
                                    UIApplication.shared.open(url)
                                }
                                #endif
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.mini)
                        } else {
                            Image(systemName: "checkmark.circle.fill")
                                .foregroundStyle(NousTheme.ok)
                        }
                    }
                    .padding(.vertical, 2)
                } else {
                    Text(L10n.t("Local notification permissions are managed in iOS Settings.", "本地通知权限在 iOS 系统设置中管理。"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
            }
            .listRowBackground(NousTheme.cardBackground)

            if let nm = notificationManager {
                Section(L10n.t("Apple Push (APNs) & Lock-Screen Actions", "原生 APNs 与锁屏快捷审批")) {
                    HStack(spacing: 10) {
                        Image(systemName: nm.apnsState.isRegistered ? "antenna.radiowaves.left.and.right.circle.fill" : "bell.and.waves.left.and.right")
                            .font(.title3)
                            .foregroundStyle(nm.apnsState.isRegistered ? NousTheme.ok : NousTheme.warn)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L10n.t("Apple Push (APNs)", "原生 APNs 推送"))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(NousTheme.inkPrimary)
                            Text(apnsStateSubtitle(nm.apnsState))
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 6)
                        Text(apnsStatusBadgeText(nm.apnsState))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(nm.apnsState.isRegistered ? NousTheme.ok : NousTheme.inkSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(
                                (nm.apnsState.isRegistered ? NousTheme.ok : NousTheme.inkTertiary).opacity(0.14),
                                in: Capsule()
                            )
                            .accessibilityIdentifier("settings-apns-status-badge")
                    }
                    .padding(.vertical, 2)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("settings-apns-status-row")

                    if nm.apnsState.isRegistered, store.activeHub != nil {
                        Button {
                            Haptics.medium()
                            Task {
                                _ = await nm.syncApnsTokenToConnectedHub(forceOverride: true)
                                await loadExistingPushConfig()
                            }
                        } label: {
                            HStack(spacing: 8) {
                                if nm.isSyncingApnsToHub {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Image(systemName: "arrow.triangle.2.circlepath")
                                        .foregroundStyle(NousTheme.accent)
                                }
                                Text(
                                    nm.apnsState.isSyncedToHub
                                        ? L10n.t("Re-sync APNs Token to Hub", "重新同步 APNs 令牌至 Hub")
                                        : L10n.t("Activate APNs on Active Hub", "在当前 Hub 启用原生 APNs")
                                )
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(NousTheme.accent)
                            }
                        }
                        .disabled(nm.isSyncingApnsToHub)
                        .accessibilityIdentifier("settings-apns-sync-button")
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.t("Registered Lock-Screen Interactive Categories", "已注册锁屏快捷交互类别"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NousTheme.inkSecondary)
                        ForEach(nm.interactiveCategorySpecs, id: \.identifier) { spec in
                            let isHardL2 = spec.identifier == NousNotificationCategoryID.approvalHardL2
                            HStack(spacing: 6) {
                                Image(systemName: isHardL2 ? "faceid" : "checkmark.circle.fill")
                                    .font(.caption2)
                                    .foregroundStyle(isHardL2 ? NousTheme.danger : NousTheme.ok)
                                Text(spec.identifier)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Spacer(minLength: 4)
                                Text(lockScreenCategorySummary(spec.identifier))
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkTertiary)
                            }
                        }
                    }
                    .padding(.vertical, 2)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("settings-apns-lockscreen-categories")
                }
                .listRowBackground(NousTheme.cardBackground)
            }

            if let hub = store.activeHub {
                Section(L10n.t("Background Push", "后台离线推送")) {
                    NavigationLink {
                        BarkPushSettingsView(
                            store: store,
                            hub: hub,
                            form: $pushForm,
                            savedSnapshot: $savedPushSnapshot,
                            onSave: { await savePush() },
                            onTest: { await sendTestPush() }
                        )
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: pushForm.configured && pushForm.enabled ? "paperplane.circle.fill" : "paperplane.circle")
                                .font(.title3)
                                .foregroundStyle(pushStatusColor)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("Background Push (Self-Hosted Bark)", "后台离线推送（自托管 Bark）"))
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Text(barkRowSubtitle)
                                    .font(.caption2)
                                    .foregroundStyle(NousTheme.inkSecondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 6)
                            barkStatusPill
                        }
                        .padding(.vertical, 2)
                    }
                    .accessibilityIdentifier("settings-bark-status-row")
                }
                .listRowBackground(NousTheme.cardBackground)
            }
        }
        .nousGroupedFormStyle()
        .navigationTitle(L10n.t("Notifications", "通知与后台推送"))
        .navigationBarTitleDisplayMode(.inline)
    }

    // MARK: - Sub-View 3: Security & Redlines

    private var securityAndApprovalsSubView: some View {
        Form {
            Section {
                Toggle(
                    L10n.t("Require Face ID for Security Redlines", "安全红线操作要求面容 ID 验证"),
                    isOn: $store.requireFaceIdForHardL2
                )
                .accessibilityIdentifier("settings-faceid-redlines-toggle")
            } header: {
                Text(L10n.t("Biometric Guard", "生物识别保护"))
            } footer: {
                Text(L10n.t(
                    "Protects single-use non-cacheable redline confirmations and destructive Hub maintenance.",
                    "为不可缓存的安全红线单次确认与高危 Hub 维护操作提供面容 ID 门禁。"
                ))
            }
            .listRowBackground(NousTheme.cardBackground)

            Section {
                securityRedlineSummaryRow(
                    icon: "paperplane.fill",
                    tint: NousTheme.danger,
                    title: L10n.t("Outbound Channel Confirmation", "外发消息通道单次确认"),
                    subtitle: L10n.t(
                        "Sending external IM messages (nous_channel_send) always requires single-use confirmation.",
                        "通过 nous_channel_send 向外部 IM 通道发送消息始终需要逐次确认，不可会话缓存。"
                    )
                )
                securityRedlineSummaryRow(
                    icon: "lock.shield.fill",
                    tint: NousTheme.warn,
                    title: L10n.t("Protected Devices & Credential Denylist", "个人受保护设备与凭据应用黑名单"),
                    subtitle: L10n.t(
                        "Personal protectedDevices and credential/password-manager apps remain enforced on Hub & Node.",
                        "个人受保护设备（protectedDevices）与密码管理器/凭据应用黑名单在 Hub 与节点侧强制生效。"
                    )
                )
                securityRedlineSummaryRow(
                    icon: "bolt.shield.fill",
                    tint: NousTheme.delegation,
                    title: L10n.t("Lifecycle Guard Hooks", "生命周期守卫钩子"),
                    subtitle: L10n.t(
                        "Explicit Hub Lifecycle Guard Hooks (hub_hook:*) always require single-use owner confirmation.",
                        "显式配置的 Hub 生命周期守卫钩子（hub_hook:*）始终要求所有者逐次确认。"
                    )
                )
            } header: {
                Text(L10n.t("Hub Security Redlines", "Hub 三条不可绕过红线"))
            } footer: {
                Text(L10n.t(
                    "Active across all session permission modes (Full Access, Auto Edit, Ask, Read Only).",
                    "在全部会话权限模式（完全访问 / 自动编辑 / 每次询问 / 只读）下始终生效。"
                ))
            }
            .listRowBackground(NousTheme.cardBackground)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("settings-security-redlines-section")

            if !store.pairedDevices.isEmpty {
                Section {
                    ForEach(store.pairedDevices) { dev in
                        pairedDeviceRow(dev)
                    }
                } header: {
                    Text(L10n.t("Paired Devices (\(store.pairedDevices.count))", "此 Hub 已配对设备 (\(store.pairedDevices.count))"))
                } footer: {
                    if let notice = deviceActionNotice {
                        Text(notice)
                            .font(.caption)
                            .foregroundStyle(deviceActionIsError ? NousTheme.danger : NousTheme.ok)
                    }
                }
                .listRowBackground(NousTheme.cardBackground)
            }
        }
        .nousGroupedFormStyle()
        .navigationTitle(L10n.t("Security & Redlines", "安全与红线保护"))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func securityRedlineSummaryRow(
        icon: String,
        tint: Color,
        title: String,
        subtitle: String
    ) -> some View {
        HStack(alignment: .top, spacing: 11) {
            Image(systemName: icon)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
                .frame(width: 26, height: 26)
                .background(tint.opacity(0.13), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(NousTheme.inkPrimary)
                Text(subtitle)
                    .font(.caption2)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 2)
    }

    // MARK: - Sub-View 4: Preferences, Local Storage & Connection Diagnostics

    private var preferencesSubView: some View {
        Form {
            Section(L10n.t("Voice & Input", "语音与输入")) {
                Toggle(L10n.t("Voice Release-to-Send (Skip Confirm Bar)", "语音松手直发（跳过确认条）"), isOn: $store.voiceReleaseToSend)
            }
            .listRowBackground(NousTheme.cardBackground)

            if let hub = store.activeHub {
                Section(L10n.t("Local Storage (\(hub.cleanDisplayName))", "本地存储 (\(hub.cleanDisplayName))")) {
                    Picker(L10n.t("Cache Mode", "缓存模式"), selection: Binding(
                        get: { hub.storagePolicy },
                        set: { nextPolicy in
                            Haptics.selection()
                            Task { await store.updateStoragePolicy(nextPolicy, for: hub.id) }
                        }
                    )) {
                        ForEach(StoragePolicy.allCases, id: \.self) { policy in
                            Text(L10n.storagePolicy(policy)).tag(policy)
                        }
                    }

                    if hub.storagePolicy == .ephemeralEncrypted {
                        Picker(L10n.t("Cache Retention", "缓存保留天数"), selection: Binding(
                            get: { hub.cacheTtlDays },
                            set: { nextDays in
                                Haptics.selection()
                                store.updateCacheTtlDays(nextDays, for: hub.id)
                            }
                        )) {
                            ForEach(ttlOptions, id: \.self) { days in
                                Text(L10n.t("\(days) days", "\(days) 天")).tag(days)
                            }
                        }
                    }

                    Button(role: .destructive) {
                        confirmClearCacheHub = hub
                    } label: {
                        Label(L10n.t("Clear Local Encrypted Cache", "立即清空本地加密缓存"), systemImage: "trash")
                            .foregroundStyle(NousTheme.danger)
                    }
                    .tint(NousTheme.danger)
                }
                .listRowBackground(NousTheme.cardBackground)
            }

            Section(L10n.t("Connection Diagnostics", "连接诊断")) {
                LabeledContent(L10n.t("Transport", "传输通道")) {
                    TransportBadgePill(status: store.connectionStatus)
                }
                if let endpoint = store.connectionStatus.endpointDescription {
                    LabeledContent(L10n.t("Endpoint", "当前端点")) {
                        Text(endpoint)
                            .font(.caption.monospaced())
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                if let hub = store.activeHub {
                    LabeledContent(L10n.t("Boundary", "网络边界"), value: L10n.networkBoundary(hub.networkBoundary))
                    LabeledContent(L10n.t("Device ID", "设备 ID")) {
                        Text(hub.deviceId)
                            .font(.caption.monospaced())
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    LabeledContent(L10n.t("Sync Seq", "同步游标"), value: "\(store.snapshot.latestSyncSeq)")
                }
                if let err = store.lastErrorMessage {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(NousTheme.danger)
                }

                HStack(spacing: 10) {
                    Button {
                        Haptics.medium()
                        Task { await store.connectActiveHub(force: true) }
                    } label: {
                        Label(L10n.t("Reconnect Now", "立即重连"), systemImage: "arrow.triangle.2.circlepath")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(NousTheme.primaryButtonBg)

                    Spacer()

                    Button {
                        Haptics.light()
                        #if canImport(UIKit)
                        UIPasteboard.general.string = diagnosticsSummaryText()
                        #endif
                        copiedDiagnostics = true
                        Task { @MainActor in
                            try? await Task.sleep(for: .seconds(1.5))
                            copiedDiagnostics = false
                        }
                    } label: {
                        Label(
                            copiedDiagnostics ? L10n.t("Copied", "已复制") : L10n.t("Copy Diagnostics", "复制诊断信息"),
                            systemImage: copiedDiagnostics ? "checkmark" : "doc.on.doc"
                        )
                        .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                }
            }
            .listRowBackground(NousTheme.cardBackground)
        }
        .nousGroupedFormStyle()
        .navigationTitle(L10n.t("Preferences", "偏好与诊断"))
        .navigationBarTitleDisplayMode(.inline)
    }

    // MARK: - Subviews

    @ViewBuilder
    private func pairedHubRow(_ hub: HubProfile) -> some View {
        let isActive = hub.id == store.activeHub?.id
        HStack(spacing: 10) {
            Button {
                Haptics.selection()
                if !isActive {
                    Task { await store.switchHub(to: hub.id) }
                }
            } label: {
                HStack(spacing: 10) {
                    PrismFacetMark(size: 28, showTileBackground: true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(hub.cleanDisplayName)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .lineLimit(1)
                        HStack(spacing: 6) {
                            Text(hub.profileName)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NousTheme.inkSecondary)
                            Text("·")
                                .foregroundStyle(NousTheme.inkTertiary)
                            Text(L10n.networkBoundary(hub.networkBoundary))
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    if isActive {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(NousTheme.ok)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Menu {
                Button {
                    renameHubDraft = hub.cleanDisplayName
                    renameHubTarget = hub
                } label: {
                    Label(L10n.t("Rename Hub", "重命名 Hub"), systemImage: "pencil")
                }

                Button {
                    editUrlsHub = hub
                } label: {
                    Label(L10n.t("Edit Direct URLs", "编辑直连地址"), systemImage: "link")
                }

                Divider()

                Button(role: .destructive) {
                    confirmRemoveHub = hub
                } label: {
                    Label(L10n.t("Remove Hub", "移除 Hub"), systemImage: "trash")
                }
            } label: {
                Image(systemName: "ellipsis.circle")
                    .font(.body)
                    .foregroundStyle(NousTheme.inkSecondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(L10n.t("Manage \(hub.cleanDisplayName)", "管理 \(hub.cleanDisplayName)"))
            .accessibilityIdentifier("settings-hub-menu-\(hub.id)")
        }
        .contextMenu {
            Button {
                renameHubDraft = hub.cleanDisplayName
                renameHubTarget = hub
            } label: {
                Label(L10n.t("Rename Hub", "重命名 Hub"), systemImage: "pencil")
            }

            Button {
                editUrlsHub = hub
            } label: {
                Label(L10n.t("Edit Direct URLs", "编辑直连地址"), systemImage: "link")
            }

            Divider()

            Button(role: .destructive) {
                confirmRemoveHub = hub
            } label: {
                Label(L10n.t("Remove Hub", "移除 Hub"), systemImage: "trash")
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(L10n.t("Remove", "移除"), role: .destructive) {
                confirmRemoveHub = hub
            }
        }
    }

    @ViewBuilder
    private func pairedDeviceRow(_ dev: ClientDeviceRecord) -> some View {
        let isThisDevice = dev.deviceId == store.activeHub?.deviceId
        let isRevoked = dev.status.lowercased() == "revoked"
        HStack(spacing: 10) {
            Image(systemName: devicePlatformIcon(dev.platform))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(isRevoked ? NousTheme.inkTertiary : (isThisDevice ? NousTheme.accent : NousTheme.inkSecondary))
                .frame(width: 24)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(dev.label)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(isRevoked ? NousTheme.inkSecondary : NousTheme.inkPrimary)
                        .lineLimit(1)

                    if isThisDevice {
                        Text(L10n.t("This Device", "本机"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.accent)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(NousTheme.accentSoft, in: Capsule())
                    }

                    if isRevoked {
                        Text(L10n.t("Revoked", "已吊销"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.danger)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(NousTheme.danger.opacity(0.13), in: Capsule())
                    }
                }

                HStack(spacing: 6) {
                    Text("\(dev.fingerprint.prefix(12))…")
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkTertiary)
                    if let lastSeen = dev.lastSeenAt, lastSeen > 0 {
                        Text("·")
                            .foregroundStyle(NousTheme.inkTertiary)
                        Text(L10n.relativeTime(fromMs: lastSeen))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                }
            }

            Spacer(minLength: 4)

            if isThisDevice && !isRevoked {
                Menu {
                    Button {
                        renameDeviceDraft = dev.label
                        renameDeviceTarget = dev
                    } label: {
                        Label(L10n.t("Rename This Device", "重命名本机"), systemImage: "pencil")
                    }
                    .accessibilityIdentifier("settings-rename-this-device-button")

                    Button(role: .destructive) {
                        Haptics.warning()
                        confirmRotateTokenDevice = dev
                    } label: {
                        Label(L10n.t("Rotate Token", "轮换令牌"), systemImage: "key.radiowaves.forward")
                    }
                    .disabled(isRotatingToken)
                    .accessibilityIdentifier("settings-rotate-device-token-button")
                } label: {
                    if isRotatingToken {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Image(systemName: "ellipsis.circle")
                            .font(.body)
                            .foregroundStyle(NousTheme.inkSecondary)
                            .frame(width: 28, height: 28)
                            .contentShape(Rectangle())
                    }
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(L10n.t("Manage This Device", "管理本机"))
                .accessibilityIdentifier("settings-own-device-actions-menu")
            } else if currentDeviceHasAdminScope && !isThisDevice && !isRevoked {
                Button(role: .destructive) {
                    Haptics.warning()
                    confirmRevokeDevice = dev
                } label: {
                    Text(L10n.t("Revoke", "吊销"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.danger)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(NousTheme.danger.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("settings-revoke-device-\(dev.deviceId)")
            }
        }
        .contextMenu {
            if isThisDevice && !isRevoked {
                Button {
                    renameDeviceDraft = dev.label
                    renameDeviceTarget = dev
                } label: {
                    Label(L10n.t("Rename This Device", "重命名本机"), systemImage: "pencil")
                }
                Button(role: .destructive) {
                    Haptics.warning()
                    confirmRotateTokenDevice = dev
                } label: {
                    Label(L10n.t("Rotate Token", "轮换令牌"), systemImage: "key.radiowaves.forward")
                }
                .disabled(isRotatingToken)
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if currentDeviceHasAdminScope && !isThisDevice && !isRevoked {
                Button(role: .destructive) {
                    Haptics.warning()
                    confirmRevokeDevice = dev
                } label: {
                    Label(L10n.t("Revoke", "吊销"), systemImage: "xmark.shield")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("settings-device-row-\(dev.deviceId)")
    }

    private var pushStatusColor: Color {
        if pushForm.configured && pushForm.enabled {
            return NousTheme.ok
        }
        if pushForm.configured && !pushForm.enabled {
            return NousTheme.warn
        }
        return NousTheme.inkTertiary
    }

    private var barkStatusPillText: String {
        if pushForm.configured && pushForm.enabled {
            return pushForm.effectiveHasEncryptionKey
                ? L10n.t("Enabled · E2EE", "已启用 · E2EE")
                : L10n.t("Enabled", "已启用")
        }
        if pushForm.configured && !pushForm.enabled {
            return L10n.t("Paused", "已暂停")
        }
        return L10n.t("Not Configured", "未配置")
    }

    private var barkStatusPill: some View {
        let isEnabled = pushForm.configured && pushForm.enabled
        let isPaused = pushForm.configured && !pushForm.enabled
        let fg: Color = isEnabled ? NousTheme.ok : (isPaused ? NousTheme.warn : NousTheme.inkSecondary)
        let bg: Color = isEnabled
            ? NousTheme.ok.opacity(0.13)
            : (isPaused ? NousTheme.warn.opacity(0.13) : NousTheme.surfaceSubtle)

        return Text(barkStatusPillText)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(fg)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(bg, in: Capsule())
            .fixedSize()
    }

    private var barkRowSubtitle: String {
        let ep = pushForm.endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        if pushForm.configured, !ep.isEmpty {
            return ep
        }
        return L10n.t("Closed-app push alerts via Bark", "应用退出后通过 Bark 接收离线推送")
    }

    // MARK: - Helpers & Push Actions

    private func diagnosticsSummaryText() -> String {
        var lines: [String] = [
            "Nous iOS Diagnostics",
            "Transport: \(store.connectionStatus.badge.rawValue)",
            "RTT: \(store.connectionStatus.rttMs.map { "\($0)ms" } ?? "n/a")",
            "Endpoint: \(store.connectionStatus.endpointDescription ?? "n/a")",
            "SyncSeq: \(store.snapshot.latestSyncSeq)",
        ]
        if let hub = store.activeHub {
            lines.append("Hub: \(hub.cleanDisplayName) (\(hub.profileName))")
            lines.append("Boundary: \(hub.networkBoundary.rawValue)")
            lines.append("Storage: \(hub.storagePolicy.rawValue) (TTL \(hub.cacheTtlDays)d)")
            lines.append("DeviceID: \(hub.deviceId)")
        }
        if let err = store.lastErrorMessage {
            lines.append("LastError: \(err)")
        }
        return lines.joined(separator: "\n")
    }

    private func devicePlatformIcon(_ platform: String) -> String {
        switch platform.lowercased() {
        case "ios": return "iphone"
        case "android": return "smartphone"
        case "web": return "globe"
        default: return "laptopcomputer"
        }
    }

    private func notificationPermissionSubtitle(_ status: UNAuthorizationStatus) -> String {
        switch status {
        case .authorized, .provisional, .ephemeral:
            return L10n.t("Enabled · Local alerts & badge active", "已开启 · 本地提醒与角标已就绪")
        case .denied:
            return L10n.t("Denied in iOS Settings · Open Settings to enable", "系统设置已关闭 · 请前往系统设置开启")
        case .notDetermined:
            return L10n.t("Not enabled yet · Tap Enable for local alerts & badge", "尚未授权 · 点击开启以接收提醒和角标")
        @unknown default:
            return ""
        }
    }

    private func loadExistingPushConfig() async {
        let targetHubId = store.activeHubId
        guard let res = try? await store.fetchPushChannel() else { return }
        guard store.activeHubId == targetHubId else { return }

        pushForm.configured = res.configured && res.channel != nil
        guard let ch = res.channel else {
            pushForm.statusText = nil
            pushForm.statusIsError = false
            savedPushSnapshot = pushForm.snapshot()
            return
        }
        pushForm.endpoint = ch.endpointUrl ?? ""
        pushForm.enabled = ch.enabled
        pushForm.events = ch.events.isEmpty ? Set(MobilePushEventKind.allCases) : Set(ch.events)
        pushForm.hasServerEncryptionKey = ch.hasEncryptionKey
        pushForm.clearEncryptionKeyRequested = false
        pushForm.hasServerDeviceKey = ch.hasDeviceKeyOrToken
        pushForm.serverDeviceKeyHint = ch.deviceKeyHint
        if let qh = ch.quietHours {
            pushForm.quietHoursEnabled = qh.enabled
            pushForm.quietStartTime = BarkPushFormState.makeTimeDate(hour: qh.startHour, minute: qh.startMinute)
            pushForm.quietEndTime = BarkPushFormState.makeTimeDate(hour: qh.endHour, minute: qh.endMinute)
            pushForm.quietBypassHardL2 = qh.bypassHardL2
        }
        if ch.hasDeviceKeyOrToken, let hint = ch.deviceKeyHint {
            pushForm.statusIsError = false
            pushForm.statusText = L10n.t(
                "Configured (\(ch.provider.rawValue), key \(hint)\(ch.hasEncryptionKey ? ", AES-256-CBC E2EE" : ""))",
                "已配置 (\(ch.provider.rawValue), 密钥 \(hint)\(ch.hasEncryptionKey ? ", AES-256-CBC 加密" : ""))"
            )
        }
        savedPushSnapshot = pushForm.snapshot()
    }

    @discardableResult
    private func savePush() async -> Bool {
        pushForm.isSaving = true
        defer { pushForm.isSaving = false }

        let rawEndpoint = pushForm.endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        if let parsed = BarkUrlParser.parse(rawEndpoint), parsed.endpointUrl != rawEndpoint {
            pushForm.endpoint = parsed.endpointUrl
            if pushForm.deviceKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || pushForm.deviceKey != parsed.deviceKey {
                pushForm.deviceKey = parsed.deviceKey
            }
        }

        let trimmedEndpoint = pushForm.endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedDeviceKey = pushForm.deviceKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedEncKey = pushForm.encryptionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let shouldClearEnc = pushForm.clearEncryptionKeyRequested && trimmedEncKey.isEmpty
        let safeEvents = pushForm.events.isEmpty ? MobilePushEventKind.allCases : Array(pushForm.events)

        let config = DevicePushChannelConfig(
            provider: .bark,
            endpointUrl: trimmedEndpoint,
            deviceKeyOrToken: trimmedDeviceKey.isEmpty ? nil : trimmedDeviceKey,
            encryptionKeyB64: trimmedEncKey.isEmpty ? nil : trimmedEncKey,
            clearEncryptionKey: shouldClearEnc ? true : nil,
            events: safeEvents,
            deepLinkScheme: "nous",
            enabled: pushForm.enabled,
            quietHours: pushForm.currentQuietHours()
        )
        do {
            let summary = try await store.savePushChannel(config)
            pushForm.configured = true
            pushForm.hasServerEncryptionKey = summary.hasEncryptionKey
            pushForm.clearEncryptionKeyRequested = false
            pushForm.hasServerDeviceKey = summary.hasDeviceKeyOrToken
            pushForm.serverDeviceKeyHint = summary.deviceKeyHint

            if !trimmedEndpoint.isEmpty && !trimmedDeviceKey.isEmpty {
                let templateEncKey: String? = if !trimmedEncKey.isEmpty {
                    trimmedEncKey
                } else if summary.hasEncryptionKey,
                          store.savedBarkTemplate?.endpointUrl == trimmedEndpoint,
                          store.savedBarkTemplate?.deviceKey == trimmedDeviceKey {
                    store.savedBarkTemplate?.encryptionKey
                } else {
                    nil
                }
                store.saveBarkTemplate(
                    SavedBarkTemplate(
                        endpointUrl: trimmedEndpoint,
                        deviceKey: trimmedDeviceKey,
                        encryptionKey: templateEncKey
                    )
                )
            }

            Haptics.success()
            pushForm.statusIsError = false
            pushForm.statusText = L10n.t(
                "Saved (\(summary.provider.rawValue), \(summary.hasEncryptionKey ? "AES-256-CBC E2EE" : "plaintext"))",
                "已保存 (\(summary.provider.rawValue), \(summary.hasEncryptionKey ? "AES-256-CBC 加密" : "明文"))"
            )
            savedPushSnapshot = pushForm.snapshot()
            return true
        } catch {
            Haptics.error()
            pushForm.statusIsError = true
            pushForm.statusText = L10n.t("Save failed: \(error.localizedDescription)", "保存失败：\(error.localizedDescription)")
            return false
        }
    }

    private func sendTestPush() async {
        pushForm.isSaving = true
        defer { pushForm.isSaving = false }
        do {
            let res = try await store.testPushNotification()
            if res.ok {
                Haptics.success()
                pushForm.statusIsError = false
                pushForm.statusText = L10n.t(
                    "Test push sent (\(res.provider.rawValue), encrypted=\(res.encrypted == true))",
                    "测试推送已发送 (\(res.provider.rawValue), 加密=\(res.encrypted == true))"
                )
            } else {
                Haptics.error()
                pushForm.statusIsError = true
                pushForm.statusText = L10n.t(
                    "Test push error: \(res.error ?? "unknown")",
                    "测试推送失败：\(res.error ?? "未知错误")"
                )
            }
        } catch {
            Haptics.error()
            pushForm.statusIsError = true
            pushForm.statusText = L10n.t("Test failed: \(error.localizedDescription)", "测试失败：\(error.localizedDescription)")
        }
    }
}

// MARK: - Pushed Background Push (Self-Hosted Bark) Configuration View with Unsaved-Changes Guard

private struct BarkPushSettingsView: View {
    @Bindable var store: MultiHubStore
    let hub: HubProfile
    @Binding var form: BarkPushFormState
    @Binding var savedSnapshot: BarkPushFormSnapshot?
    let onSave: @MainActor () async -> Bool
    let onTest: @MainActor () async -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var revealBarkEncKey = false
    @State private var copiedBarkEncKey = false
    @State private var encryptionExpanded = false
    @State private var suppressNextEndpointParse = false
    @State private var showUnsavedChangesDialog = false

    private enum Field: Hashable {
        case endpoint
        case deviceKey
        case encryptionKey
    }

    @FocusState private var focusedField: Field?

    private var needsNetworkBoundaryNote: Bool {
        hub.networkBoundary == .intranetOnly || hub.networkBoundary == .localOnly
    }

    private var hasAnyEncryptionKey: Bool {
        !form.encryptionKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || (form.hasServerEncryptionKey && !form.clearEncryptionKeyRequested)
    }

    private var hasUnsavedChanges: Bool {
        guard let baseline = savedSnapshot else { return false }
        return form.snapshot() != baseline
    }

    var body: some View {
        Form {
            // Network Boundary Advisory for Intranet-Only / Local-Only Hubs
            if needsNetworkBoundaryNote {
                Section {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.shield.fill")
                            .foregroundStyle(NousTheme.warn)
                            .font(.subheadline)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(L10n.networkBoundary(hub.networkBoundary))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(NousTheme.warn)
                            Text(networkBoundaryNoteText)
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.vertical, 2)
                }
                .listRowBackground(NousTheme.cardBackground)
            }

            // 1-Tap Saved Bark Template Banner
            if let template = store.savedBarkTemplate {
                Section(L10n.t("Saved Bark Template", "已保存的 Bark 模板")) {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            Image(systemName: "doc.on.clipboard.fill")
                                .font(.caption)
                                .foregroundStyle(NousTheme.accent)
                            Text(template.endpointUrl)
                                .font(.caption.monospaced())
                                .foregroundStyle(NousTheme.inkPrimary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer(minLength: 4)
                            if template.encryptionKey != nil {
                                Text("E2EE")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(NousTheme.ok)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(NousTheme.ok.opacity(0.13), in: Capsule())
                            }
                        }

                        HStack(spacing: 10) {
                            Button {
                                applySavedTemplate(template)
                            } label: {
                                Label(
                                    L10n.t("Apply Saved Bark Template", "一键套用已保存的 Bark 模板"),
                                    systemImage: "sparkles"
                                )
                                .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(NousTheme.primaryButtonBg)
                            .controlSize(.small)
                            .accessibilityIdentifier("settings-apply-bark-template-button")

                            Spacer()

                            Button(role: .destructive) {
                                Haptics.light()
                                store.clearBarkTemplate()
                            } label: {
                                Text(L10n.t("Forget", "清除模板"))
                                    .font(.caption)
                            }
                            .buttonStyle(.borderless)
                            .foregroundStyle(NousTheme.inkSecondary)
                        }
                    }
                    .padding(.vertical, 2)
                }
                .listRowBackground(NousTheme.cardBackground)
            }

            // Master Toggle & Endpoint / Device Key
            Section {
                Toggle(L10n.t("Enable Background Push", "启用后台推送"), isOn: $form.enabled)

                HStack(spacing: 8) {
                    TextField("https://bark.example.org/<deviceKey>", text: $form.endpoint)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .submitLabel(.done)
                        .focused($focusedField, equals: .endpoint)
                        .onSubmit {
                            parseBarkInput(form.endpoint, showFailureFeedback: false)
                        }
                        .onChange(of: form.endpoint) { oldValue, newValue in
                            if suppressNextEndpointParse {
                                suppressNextEndpointParse = false
                                return
                            }
                            if newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                form.parseFeedbackText = nil
                                form.parseFeedbackIsWarning = false
                                return
                            }
                            if newValue.count - oldValue.count >= 6 {
                                parseBarkInput(newValue, showFailureFeedback: true)
                            }
                        }
                        .accessibilityIdentifier("settings-bark-endpoint-field")

                    PasteButton(payloadType: String.self) { items in
                        guard let raw = items.first?.trimmingCharacters(in: .whitespacesAndNewlines),
                              !raw.isEmpty else {
                            return
                        }
                        Haptics.light()
                        parseBarkInput(raw, showFailureFeedback: true, assignRawOnFailure: true)
                    }
                    .labelStyle(.iconOnly)
                    .buttonBorderShape(.capsule)
                    .controlSize(.mini)
                    .accessibilityIdentifier("settings-bark-paste-url-button")
                }

                if let feedback = form.parseFeedbackText {
                    HStack(alignment: .top, spacing: 6) {
                        Image(systemName: form.parseFeedbackIsWarning ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                            .font(.caption2)
                            .foregroundStyle(form.parseFeedbackIsWarning ? NousTheme.warn : NousTheme.ok)
                            .padding(.top, 2)
                        Text(feedback)
                            .font(.caption2)
                            .foregroundStyle(form.parseFeedbackIsWarning ? NousTheme.warn : NousTheme.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                TextField(deviceKeyPlaceholder, text: $form.deviceKey)
                    .font(.caption.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textContentType(.oneTimeCode)
                    .privacySensitive()
                    .focused($focusedField, equals: .deviceKey)
                    .accessibilityIdentifier("settings-bark-device-key-field")
            } header: {
                Text(L10n.t("Bark Server Configuration", "Bark 服务器配置"))
            } footer: {
                Text(L10n.t(
                    "Paste a full Bark URL or copied curl command to split the server URL and device key automatically.",
                    "粘贴完整 Bark 推送链接或 curl 命令，将自动拆分服务器地址与设备 Key。"
                ))
            }
            .listRowBackground(NousTheme.cardBackground)

            // Collapsible AES-256-CBC E2EE Encryption Section
            Section {
                DisclosureGroup(isExpanded: $encryptionExpanded) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 6) {
                            if revealBarkEncKey {
                                TextField(encryptionPlaceholder, text: $form.encryptionKey)
                                    .font(.caption.monospaced())
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .textContentType(.oneTimeCode)
                                    .privacySensitive()
                                    .focused($focusedField, equals: .encryptionKey)
                            } else {
                                SecureField(encryptionPlaceholder, text: $form.encryptionKey)
                                    .font(.caption.monospaced())
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .textContentType(.oneTimeCode)
                                    .privacySensitive()
                                    .focused($focusedField, equals: .encryptionKey)
                            }

                            Button {
                                revealBarkEncKey.toggle()
                            } label: {
                                Image(systemName: revealBarkEncKey ? "eye.slash" : "eye")
                                    .foregroundStyle(NousTheme.inkSecondary)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.t("Reveal encryption key", "显示或隐藏密钥"))
                            .accessibilityIdentifier("settings-reveal-bark-key-button")
                        }
                        .onChange(of: form.encryptionKey) { _, newValue in
                            if !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                form.clearEncryptionKeyRequested = false
                            }
                        }

                        HStack(spacing: 8) {
                            Button {
                                Haptics.light()
                                form.encryptionKey = BarkCrypto.generateRandomBarkAsciiKey32()
                                form.clearEncryptionKeyRequested = false
                                revealBarkEncKey = true
                            } label: {
                                Label(L10n.t("Generate Key", "生成随机密钥"), systemImage: "key.fill")
                                    .font(.caption.weight(.medium))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.mini)
                            .accessibilityIdentifier("settings-generate-bark-key-button")

                            if !form.encryptionKey.isEmpty {
                                Button {
                                    Haptics.success()
                                    copyEncryptionKeySecurely(form.encryptionKey)
                                } label: {
                                    Label(
                                        copiedBarkEncKey ? L10n.t("Copied!", "已复制") : L10n.t("Copy Key", "复制密钥"),
                                        systemImage: copiedBarkEncKey ? "checkmark" : "doc.on.doc"
                                    )
                                    .font(.caption.weight(.semibold))
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(copiedBarkEncKey ? NousTheme.okButtonBg : NousTheme.primaryButtonBg)
                                .controlSize(.mini)
                                .accessibilityIdentifier("settings-copy-bark-key-button")
                            }

                            Spacer(minLength: 0)
                        }

                        if hasAnyEncryptionKey {
                            Button(role: .destructive) {
                                Haptics.warning()
                                form.encryptionKey = ""
                                revealBarkEncKey = false
                                if form.hasServerEncryptionKey {
                                    form.clearEncryptionKeyRequested = true
                                    form.statusIsError = false
                                    form.statusText = L10n.t(
                                        "Encryption key will be cleared when you save.",
                                        "保存后将清除端到端加密密钥。"
                                    )
                                }
                            } label: {
                                Label(L10n.t("Clear Encryption Key", "清除加密密钥"), systemImage: "trash")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(NousTheme.danger)
                            }
                            .buttonStyle(.bordered)
                            .tint(NousTheme.danger)
                            .controlSize(.mini)
                            .accessibilityIdentifier("settings-clear-bark-key-button")
                        }

                        if form.clearEncryptionKeyRequested {
                            Text(L10n.t(
                                "Pending removal on Save — future pushes will revert to plaintext.",
                                "已标记移除——点击保存后将恢复为明文推送。"
                            ))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.warn)
                        } else {
                            Text(L10n.t(
                                "32-char ASCII key compatible with Bark iOS (Settings → Push Encryption · AES-256-CBC). Copied keys stay local-only and expire after 2 minutes.",
                                "32 位 ASCII 密钥，直接兼容 Bark iOS（设置 → 推送加密 · AES-256-CBC）。复制后仅限本机剪贴板，2 分钟后自动清除。"
                            ))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                        }
                    }
                    .padding(.top, 6)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: form.effectiveHasEncryptionKey ? "lock.fill" : "lock.open")
                            .foregroundStyle(form.effectiveHasEncryptionKey ? NousTheme.ok : NousTheme.inkSecondary)
                            .font(.subheadline)
                        Text(L10n.t("End-to-End Encryption (AES-256-CBC)", "端到端加密（AES-256-CBC）"))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(NousTheme.inkPrimary)
                        Spacer(minLength: 4)
                        Text(
                            form.effectiveHasEncryptionKey
                                ? L10n.t("E2EE", "已加密")
                                : L10n.t("Optional", "可选")
                        )
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(form.effectiveHasEncryptionKey ? NousTheme.ok : NousTheme.inkTertiary)
                    }
                    .accessibilityIdentifier("settings-bark-encryption-disclosure")
                }
            }
            .listRowBackground(NousTheme.cardBackground)

            // Event Triggers & Quiet Hours
            if form.enabled {
                Section {
                    ForEach(MobilePushEventKind.allCases) { kind in
                        let isSelected = form.events.contains(kind)
                        let isLastSelected = isSelected && form.events.count <= 1
                        Toggle(L10n.pushEvent(kind), isOn: Binding(
                            get: { isSelected },
                            set: { enabled in
                                if enabled {
                                    form.events.insert(kind)
                                } else if form.events.count > 1 {
                                    form.events.remove(kind)
                                } else {
                                    Haptics.warning()
                                }
                            }
                        ))
                        .disabled(isLastSelected)
                    }
                } header: {
                    Text(L10n.t("Push Event Triggers", "推送事件触发"))
                } footer: {
                    Text(L10n.t(
                        "At least one event must stay enabled. Toggle off Enable Background Push above to pause all pushes.",
                        "至少保留一项推送事件；如需暂停所有推送，请关闭上方的「启用后台推送」开关。"
                    ))
                }
                .listRowBackground(NousTheme.cardBackground)

                Section(L10n.t("Quiet Hours (DND)", "免打扰时段")) {
                    VStack(alignment: .leading, spacing: 8) {
                        Toggle(isOn: $form.quietHoursEnabled) {
                            HStack(spacing: 6) {
                                Image(systemName: "moon.zzz.fill")
                                    .font(.caption)
                                    .foregroundStyle(form.quietHoursEnabled ? NousTheme.delegation : NousTheme.inkTertiary)
                                Text(L10n.t("Quiet Hours (DND)", "免打扰时段"))
                                    .font(.subheadline.weight(.medium))
                            }
                        }
                        .accessibilityIdentifier("settings-quiet-hours-toggle")

                        if form.quietHoursEnabled {
                            DatePicker(
                                L10n.t("Start Time", "开始时间"),
                                selection: $form.quietStartTime,
                                displayedComponents: .hourAndMinute
                            )
                            .font(.subheadline)
                            .accessibilityIdentifier("settings-quiet-hours-start")

                            DatePicker(
                                L10n.t("End Time", "结束时间"),
                                selection: $form.quietEndTime,
                                displayedComponents: .hourAndMinute
                            )
                            .font(.subheadline)
                            .accessibilityIdentifier("settings-quiet-hours-end")

                            Toggle(
                                L10n.t("Allow Security Redline Alerts to Bypass DND", "安全红线确认允许穿透免打扰"),
                                isOn: $form.quietBypassHardL2
                            )
                            .font(.footnote)
                            .accessibilityIdentifier("settings-quiet-hours-bypass-l2")

                            Text(L10n.t(
                                "Window: \(form.currentQuietHours().formattedWindow) (\(TimeZone.current.identifier))",
                                "生效时段：\(form.currentQuietHours().formattedWindow)（\(TimeZone.current.identifier)）"
                            ))
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                        }
                    }
                    .padding(.vertical, 2)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("settings-quiet-hours-section")
                }
                .listRowBackground(NousTheme.cardBackground)
            }

            // Save & Test Actions
            Section {
                HStack(spacing: 12) {
                    Button {
                        Haptics.medium()
                        focusedField = nil
                        Task { _ = await onSave() }
                    } label: {
                        if form.isSaving {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Text(L10n.t("Save Push Config", "保存推送配置"))
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(NousTheme.primaryButtonBg)
                    .disabled(form.isSaving || form.endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("settings-save-push-button")

                    Spacer()

                    Button(L10n.t("Test Push", "发送测试推送")) {
                        Haptics.light()
                        focusedField = nil
                        Task { await onTest() }
                    }
                    .buttonStyle(.bordered)
                    .disabled(form.isSaving || !form.configured)
                    .accessibilityIdentifier("settings-test-push-button")
                }

                if let status = form.statusText {
                    Text(status)
                        .font(.caption)
                        .foregroundStyle(form.statusIsError ? NousTheme.danger : NousTheme.inkSecondary)
                }
            }
            .listRowBackground(NousTheme.cardBackground)
        }
        .nousGroupedFormStyle()
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(L10n.t("Background Push", "后台离线推送"))
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(hasUnsavedChanges)
        .interactiveDismissDisabled(hasUnsavedChanges)
        .onAppear {
            if savedSnapshot == nil {
                savedSnapshot = form.snapshot()
            }
        }
        .onChange(of: hub.id) { _, _ in
            revealBarkEncKey = false
            copiedBarkEncKey = false
            encryptionExpanded = false
            suppressNextEndpointParse = false
        }
        .toolbar {
            if hasUnsavedChanges {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Haptics.light()
                        showUnsavedChangesDialog = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "chevron.left")
                                .font(.body.weight(.semibold))
                            Text(L10n.t("Back", "返回"))
                        }
                    }
                    .accessibilityIdentifier("settings-bark-unsaved-back-button")
                }
            }

            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button(L10n.t("Done", "完成")) {
                    focusedField = nil
                    dismissActiveKeyboard()
                }
            }
        }
        .confirmationDialog(
            L10n.t("Unsaved Bark Changes", "有未保存的 Bark 推送更改"),
            isPresented: $showUnsavedChangesDialog,
            titleVisibility: .visible
        ) {
            if !form.endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button(L10n.t("Save & Leave", "保存并返回")) {
                    Task {
                        if await onSave() {
                            dismiss()
                        }
                    }
                }
            }
            Button(L10n.t("Discard Changes", "放弃更改"), role: .destructive) {
                restoreSavedSnapshot()
                dismiss()
            }
            Button(L10n.t("Keep Editing", "继续编辑"), role: .cancel) {}
        } message: {
            Text(L10n.t(
                "You modified your Bark push configuration without saving.",
                "您修改了 Bark 推送配置但尚未保存。"
            ))
        }
    }

    private func restoreSavedSnapshot() {
        guard let baseline = savedSnapshot else { return }
        suppressNextEndpointParse = true
        form.endpoint = baseline.endpoint
        form.deviceKey = baseline.deviceKey
        form.encryptionKey = baseline.encryptionKey
        form.clearEncryptionKeyRequested = baseline.clearEncryptionKeyRequested
        form.enabled = baseline.enabled
        form.events = baseline.events
        form.quietHoursEnabled = baseline.quietHoursEnabled
        form.quietStartTime = BarkPushFormState.makeTimeDate(hour: baseline.quietStartHour, minute: baseline.quietStartMinute)
        form.quietEndTime = BarkPushFormState.makeTimeDate(hour: baseline.quietEndHour, minute: baseline.quietEndMinute)
        form.quietBypassHardL2 = baseline.quietBypassHardL2
    }

    // MARK: - Helpers

    private var networkBoundaryNoteText: String {
        switch hub.networkBoundary {
        case .intranetOnly:
            return L10n.t(
                "This Hub is restricted to Intranet Only. Ensure your self-hosted Bark server is reachable from the Hub's internal network.",
                "此 Hub 处于「仅限内网」模式，请确保自托管 Bark 服务器可从 Hub 所在内网直接访问。"
            )
        case .localOnly:
            return L10n.t(
                "This Hub is restricted to Local Only. Background pushes require the Bark server URL to be reachable from the Hub machine.",
                "此 Hub 处于「仅限本机」模式，离线推送需要 Hub 本机能够访问所配置的 Bark 地址。"
            )
        default:
            return ""
        }
    }

    private var deviceKeyPlaceholder: String {
        if form.hasServerDeviceKey, let hint = form.serverDeviceKeyHint {
            return L10n.t("Saved (\(hint)) — enter new key to replace", "已保存 (\(hint)) — 输入新 Key 可替换")
        }
        return L10n.t("Bark Device Key", "Bark 设备 Key")
    }

    private var encryptionPlaceholder: String {
        if form.hasServerEncryptionKey && !form.clearEncryptionKeyRequested {
            return L10n.t("Key saved on Hub (leave blank to keep)", "Hub 已保存密钥（留空保持不变）")
        }
        return L10n.t("32-char Bark ASCII key or Base64", "32 位 Bark ASCII 密钥或 Base64")
    }

    private func setEndpointProgrammatically(_ value: String) {
        if form.endpoint != value {
            suppressNextEndpointParse = true
            form.endpoint = value
        }
    }

    private func parseBarkInput(
        _ raw: String,
        showFailureFeedback: Bool,
        assignRawOnFailure: Bool = false
    ) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            form.parseFeedbackText = nil
            form.parseFeedbackIsWarning = false
            return
        }

        if let parsed = BarkUrlParser.parse(trimmed) {
            setEndpointProgrammatically(parsed.endpointUrl)
            form.deviceKey = parsed.deviceKey
            form.parseFeedbackIsWarning = false
            form.parseFeedbackText = L10n.t(
                "Auto-filled Bark server & device key.",
                "已自动识别并拆分 Bark 服务器地址与设备 Key。"
            )
        } else {
            if assignRawOnFailure {
                setEndpointProgrammatically(trimmed)
            }
            if showFailureFeedback {
                form.parseFeedbackIsWarning = true
                form.parseFeedbackText = L10n.t(
                    "Couldn't extract a Bark device key from pasted text. Paste a full https://host/<deviceKey> URL or curl command, or enter the Device Key below.",
                    "未能从粘贴内容中自动识别设备 Key。请粘贴完整的 https://host/<deviceKey> 链接或 curl 命令，或直接在下方填写设备 Key。"
                )
            }
        }
    }

    private func applySavedTemplate(_ template: SavedBarkTemplate) {
        Haptics.success()
        setEndpointProgrammatically(template.endpointUrl)
        form.deviceKey = template.deviceKey
        form.encryptionKey = template.encryptionKey ?? ""
        form.clearEncryptionKeyRequested = false
        form.enabled = true
        form.parseFeedbackIsWarning = false
        form.parseFeedbackText = L10n.t(
            "Applied saved Bark template — tap Save Push Config to activate on \(hub.cleanDisplayName).",
            "已套用 Bark 模板——点击「保存推送配置」即可在 \(hub.cleanDisplayName) 上启用。"
        )
    }

    private func copyEncryptionKeySecurely(_ key: String) {
        #if canImport(UIKit)
        UIPasteboard.general.setItems(
            [[UIPasteboard.typeAutomatic: key]],
            options: [
                .localOnly: true,
                .expirationDate: Date().addingTimeInterval(120),
            ]
        )
        #endif
        copiedBarkEncKey = true
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.8))
            copiedBarkEncKey = false
        }
    }
}

// MARK: - Edit Hub Direct URLs Sheet

private struct EditableDirectUrlRow: Identifiable {
    let id = UUID()
    var text: String
}

private struct EditDirectUrlsSheetView: View {
    let hub: HubProfile
    let onSave: @MainActor ([String]) async -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var rows: [EditableDirectUrlRow]
    @State private var isSaving = false
    @FocusState private var focusedRowId: UUID?

    init(hub: HubProfile, onSave: @escaping @MainActor ([String]) async -> Void) {
        self.hub = hub
        self.onSave = onSave
        let initial = hub.directUrls.isEmpty
            ? [EditableDirectUrlRow(text: "")]
            : hub.directUrls.map { EditableDirectUrlRow(text: $0) }
        _rows = State(initialValue: initial)
    }

    private var cleanedValidUrls: [String] {
        var seen = Set<String>()
        var result: [String] = []
        for row in rows {
            let trimmed = row.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty,
                  let comps = URLComponents(string: trimmed),
                  let scheme = comps.scheme?.lowercased(),
                  (scheme == "http" || scheme == "https"),
                  let host = comps.host,
                  !host.isEmpty else {
                continue
            }
            if seen.insert(trimmed).inserted {
                result.append(trimmed)
            }
        }
        return result
    }

    private var hasInvalidNonEmptyRow: Bool {
        rows.contains { row in
            let trimmed = row.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return false }
            guard let comps = URLComponents(string: trimmed),
                  let scheme = comps.scheme?.lowercased(),
                  (scheme == "http" || scheme == "https"),
                  let host = comps.host,
                  !host.isEmpty else {
                return true
            }
            return false
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    ForEach($rows) { $row in
                        HStack(spacing: 8) {
                            TextField("http://192.168.1.10:8787", text: $row.text)
                                .font(.caption.monospaced())
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .keyboardType(.URL)
                                .textContentType(.URL)
                                .focused($focusedRowId, equals: row.id)

                            if rows.count > 1 {
                                Button(role: .destructive) {
                                    Haptics.light()
                                    rows.removeAll(where: { $0.id == row.id })
                                } label: {
                                    Image(systemName: "minus.circle.fill")
                                        .foregroundStyle(NousTheme.danger)
                                }
                                .buttonStyle(.borderless)
                                .accessibilityLabel(L10n.t("Remove URL", "移除地址"))
                            }
                        }
                    }

                    Button {
                        Haptics.light()
                        let newRow = EditableDirectUrlRow(text: "")
                        rows.append(newRow)
                        focusedRowId = newRow.id
                    } label: {
                        Label(L10n.t("Add Direct URL", "添加直连地址"), systemImage: "plus.circle")
                            .foregroundStyle(NousTheme.accent)
                    }
                } header: {
                    Text(L10n.t("Direct Endpoints (\(hub.cleanDisplayName))", "直连端点 (\(hub.cleanDisplayName))"))
                } footer: {
                    VStack(alignment: .leading, spacing: 4) {
                        if hasInvalidNonEmptyRow {
                            Text(L10n.t(
                                "Each URL must start with http:// or https:// and include a valid host.",
                                "每个地址必须以 http:// 或 https:// 开头并包含有效主机名。"
                            ))
                            .foregroundStyle(NousTheme.danger)
                        }
                        Text(L10n.t(
                            "SmartRouter tries direct LAN/VPN URLs in order before falling back to E2EE Relay. Saving immediately reconnects if this Hub is active.",
                            "SmartRouter 将按顺序尝试局域网 / VPN 直连地址，失败时回退到端到端中继。保存后若为当前 Hub 会立即重连。"
                        ))
                    }
                }
                .listRowBackground(NousTheme.cardBackground)
            }
            .nousGroupedFormStyle()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(L10n.t("Edit Direct URLs", "编辑直连地址"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Save", "保存")) {
                        let urls = cleanedValidUrls
                        guard !urls.isEmpty else { return }
                        isSaving = true
                        Task {
                            await onSave(urls)
                            isSaving = false
                            Haptics.success()
                            dismiss()
                        }
                    }
                    .fontWeight(.semibold)
                    .disabled(isSaving || cleanedValidUrls.isEmpty || hasInvalidNonEmptyRow)
                }
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button(L10n.t("Done", "完成")) {
                        focusedRowId = nil
                        dismissActiveKeyboard()
                    }
                }
            }
        }
    }
}
