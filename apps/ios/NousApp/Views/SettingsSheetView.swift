import NousCore
import SwiftUI
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

struct SettingsSheetView: View {
    @Bindable var store: MultiHubStore
    var notificationManager: MobileNotificationManager? = nil
    @Environment(\.dismiss) private var dismiss

    @State private var showQRScanner = false
    @State private var barkEndpoint: String = ""
    @State private var barkDeviceKey: String = ""
    @State private var barkEncryptionKeyB64: String = ""
    @State private var revealBarkEncKey = false
    @State private var copiedBarkEncKey = false
    @State private var pushConfigured: Bool = false
    @State private var pushEnabled: Bool = true
    @State private var pushEvents: Set<MobilePushEventKind> = Set(MobilePushEventKind.allCases)
    @State private var pushStatusText: String? = nil
    @State private var isSavingPush = false

    @State private var quietHoursEnabled: Bool = false
    @State private var quietStartTime: Date = SettingsSheetView.makeTimeDate(hour: 23, minute: 0)
    @State private var quietEndTime: Date = SettingsSheetView.makeTimeDate(hour: 8, minute: 0)
    @State private var quietBypassHardL2: Bool = true

    @State private var confirmClearCacheHub: HubProfile? = nil
    @State private var confirmRemoveHub: HubProfile? = nil
    @State private var confirmRevokeDevice: ClientDeviceRecord? = nil
    @State private var copiedDiagnostics = false

    private let ttlOptions = [1, 3, 7, 14, 30]

    private var currentDeviceHasAdminScope: Bool {
        guard let myId = store.activeHub?.deviceId,
              let me = store.pairedDevices.first(where: { $0.deviceId == myId }) else {
            return false
        }
        return me.scopes.contains("admin")
    }

    var body: some View {
        NavigationStack {
            Form {
                // 1. Appearance Picker (System / Light / Dark — borderless row to avoid double-boxed pill)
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

                // 2. Multi-Hub Management & QR Pairing
                Section(L10n.t("Paired Hubs", "已配对的 Hub")) {
                    ForEach(store.hubs) { hub in
                        HStack(spacing: 10) {
                            PrismFacetMark(size: 28, showTileBackground: true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(hub.name)
                                    .font(.subheadline.weight(.semibold))
                                HStack(spacing: 6) {
                                    Text(hub.profileName)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(NousTheme.inkSecondary)
                                    Text("·")
                                        .foregroundStyle(NousTheme.inkTertiary)
                                    Text(L10n.networkBoundary(hub.networkBoundary))
                                        .font(.caption2)
                                        .foregroundStyle(NousTheme.inkSecondary)
                                }
                            }
                            Spacer()
                            if hub.id == store.activeHub?.id {
                                Image(systemName: "checkmark.circle.fill")
                                    .foregroundStyle(NousTheme.ok)
                            }
                        }
                        .contentShape(Rectangle())
                        .onTapGesture {
                            Haptics.selection()
                            Task { await store.switchHub(to: hub.id) }
                        }
                        .swipeActions(edge: .trailing) {
                            Button(L10n.t("Remove", "移除"), role: .destructive) {
                                confirmRemoveHub = hub
                            }
                        }
                    }

                    Button {
                        Haptics.light()
                        showQRScanner = true
                    } label: {
                        Label(L10n.t("Pair New Hub via QR / Link", "通过二维码 / 链接配对新 Hub"), systemImage: "qrcode.viewfinder")
                            .foregroundStyle(NousTheme.accent)
                    }
                    .accessibilityIdentifier("settings-pair-hub-button")
                }

                // 3. Per-Hub Storage Policy, Cache TTL & Clear Cache
                if let hub = store.activeHub {
                    Section(L10n.t("Local Storage (\(hub.name))", "本地存储 (\(hub.name))")) {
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

                    // 4. Local Alerts & Background Push Notifications (Self-Hosted Bark + AES-256-CBC)
                    Section(L10n.t("Alerts & Push Notifications", "提醒与消息推送")) {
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
                        }

                        // Background Push Status Indicator
                        HStack(spacing: 8) {
                            Circle()
                                .fill(pushConfigured && pushEnabled ? NousTheme.ok : NousTheme.warn)
                                .frame(width: 8, height: 8)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(L10n.t("Background Push (Self-Hosted Bark)", "后台离线推送（自托管 Bark）"))
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(NousTheme.inkPrimary)
                                Text(
                                    pushConfigured
                                        ? L10n.t("Configured for closed-app delivery", "已配置，应用退出后仍可接收推送")
                                        : L10n.t("Not configured · Paste your full Bark URL below to auto-fill", "未配置 · 粘贴完整 Bark 链接即可自动拆分地址与 Key")
                                )
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkSecondary)
                            }
                            Spacer()
                        }
                        .accessibilityIdentifier("settings-bark-status-row")

                        Toggle(L10n.t("Enable Background Push", "启用后台推送"), isOn: $pushEnabled)

                        HStack(spacing: 8) {
                            TextField("https://bark.example.org/<deviceKey>", text: $barkEndpoint)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .keyboardType(.URL)
                                .onChange(of: barkEndpoint) { _, newValue in
                                    applyBarkUrlAutoSplit(from: newValue)
                                }
                                .accessibilityIdentifier("settings-bark-endpoint-field")

                            PasteButton(payloadType: String.self) { items in
                                if let pasted = items.first?.trimmingCharacters(in: .whitespacesAndNewlines), !pasted.isEmpty {
                                    Haptics.light()
                                    if let parsed = BarkUrlParser.parse(pasted) {
                                        barkEndpoint = parsed.endpointUrl
                                        barkDeviceKey = parsed.deviceKey
                                        pushStatusText = L10n.t("Auto-filled Bark server & device key", "已自动识别 Bark 服务器地址与设备 Key")
                                    } else {
                                        barkEndpoint = pasted
                                    }
                                }
                            }
                            .labelStyle(.iconOnly)
                            .buttonBorderShape(.capsule)
                            .controlSize(.mini)
                            .accessibilityIdentifier("settings-bark-paste-url-button")
                        }
                        SecureField(L10n.t("Bark Device Key", "Bark 设备 Key"), text: $barkDeviceKey)
                            .accessibilityIdentifier("settings-bark-device-key-field")

                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                if revealBarkEncKey {
                                    TextField(L10n.t("AES-256-CBC Key (Base64)", "AES-256-CBC 密钥 (Base64)"), text: $barkEncryptionKeyB64)
                                        .font(.caption.monospaced())
                                        .textInputAutocapitalization(.never)
                                        .autocorrectionDisabled()
                                } else {
                                    SecureField(L10n.t("Optional AES-256-CBC Key (Base64)", "可选 AES-256-CBC 加密密钥 (Base64)"), text: $barkEncryptionKeyB64)
                                        .font(.caption.monospaced())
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

                            HStack(spacing: 8) {
                                Button {
                                    Haptics.light()
                                    barkEncryptionKeyB64 = BarkCrypto.generateRandomKeyBase64()
                                    revealBarkEncKey = true
                                } label: {
                                    Label(L10n.t("Generate Key", "生成随机密钥"), systemImage: "key.fill")
                                        .font(.caption.weight(.medium))
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.mini)
                                .accessibilityIdentifier("settings-generate-bark-key-button")

                                if !barkEncryptionKeyB64.isEmpty {
                                    Button {
                                        Haptics.success()
                                        #if canImport(UIKit)
                                        UIPasteboard.general.string = barkEncryptionKeyB64
                                        #endif
                                        copiedBarkEncKey = true
                                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) { copiedBarkEncKey = false }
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
                            }
                        }

                        ForEach(MobilePushEventKind.allCases) { kind in
                            Toggle(L10n.pushEvent(kind), isOn: Binding(
                                get: { pushEvents.contains(kind) },
                                set: { enabled in
                                    if enabled { pushEvents.insert(kind) }
                                    else { pushEvents.remove(kind) }
                                }
                            ))
                        }

                        // Quiet Hours (Do Not Disturb) sub-section
                        VStack(alignment: .leading, spacing: 8) {
                            Toggle(isOn: $quietHoursEnabled) {
                                HStack(spacing: 6) {
                                    Image(systemName: "moon.zzz.fill")
                                        .font(.caption)
                                        .foregroundStyle(quietHoursEnabled ? NousTheme.delegation : NousTheme.inkTertiary)
                                    Text(L10n.t("Quiet Hours (DND)", "免打扰时段"))
                                        .font(.subheadline.weight(.medium))
                                }
                            }
                            .accessibilityIdentifier("settings-quiet-hours-toggle")

                            if quietHoursEnabled {
                                DatePicker(
                                    L10n.t("Start Time", "开始时间"),
                                    selection: $quietStartTime,
                                    displayedComponents: .hourAndMinute
                                )
                                .font(.subheadline)
                                .accessibilityIdentifier("settings-quiet-hours-start")

                                DatePicker(
                                    L10n.t("End Time", "结束时间"),
                                    selection: $quietEndTime,
                                    displayedComponents: .hourAndMinute
                                )
                                .font(.subheadline)
                                .accessibilityIdentifier("settings-quiet-hours-end")

                                Toggle(
                                    L10n.t("Allow Hard L2 Approvals to Bypass DND", "高危 L2 审批允许穿透免打扰"),
                                    isOn: $quietBypassHardL2
                                )
                                .font(.footnote)
                                .accessibilityIdentifier("settings-quiet-hours-bypass-l2")

                                Text(L10n.t(
                                    "Window: \(currentQuietHours().formattedWindow) (\(TimeZone.current.identifier))",
                                    "生效时段：\(currentQuietHours().formattedWindow)（\(TimeZone.current.identifier)）"
                                ))
                                .font(.caption2)
                                .foregroundStyle(NousTheme.inkTertiary)
                            }
                        }
                        .padding(.vertical, 2)
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("settings-quiet-hours-section")

                        HStack {
                            Button(L10n.t("Save Push Config", "保存推送配置")) {
                                Haptics.medium()
                                Task { await savePush() }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(NousTheme.primaryButtonBg)
                            .disabled(isSavingPush || barkEndpoint.trimmingCharacters(in: .whitespaces).isEmpty)

                            Spacer()

                            Button(L10n.t("Test Push", "发送测试推送")) {
                                Haptics.light()
                                Task { await sendTestPush() }
                            }
                            .buttonStyle(.bordered)
                            .disabled(isSavingPush)
                        }

                        if let status = pushStatusText {
                            Text(status)
                                .font(.caption)
                                .foregroundStyle(NousTheme.inkSecondary)
                        }
                    }
                }

                // 5. Voice & Biometric Security
                Section(L10n.t("Voice & Biometric Security", "语音与生物识别安全")) {
                    Toggle(L10n.t("Voice Release-to-Send (Skip Confirm Bar)", "语音松手直发（跳过确认条）"), isOn: $store.voiceReleaseToSend)
                    Toggle(L10n.t("Require Face ID for Hard L2 Approvals", "高危 L2 审批要求面容 ID 验证"), isOn: $store.requireFaceIdForHardL2)
                }

                // 6. Paired Devices on Active Hub
                if !store.pairedDevices.isEmpty {
                    Section(L10n.t("Paired Devices (\(store.pairedDevices.count))", "此 Hub 已配对设备 (\(store.pairedDevices.count))")) {
                        ForEach(store.pairedDevices) { dev in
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

                                if currentDeviceHasAdminScope && !isThisDevice && !isRevoked {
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
                    }
                }

                // 7. Live Connection Diagnostics + Reconnect Now + Copy Diagnostics
                Section(L10n.t("Connection Diagnostics", "连接诊断")) {
                    LabeledContent(L10n.t("Transport", "传输通道")) {
                        TransportBadgePill(status: store.connectionStatus)
                    }
                    if let endpoint = store.connectionStatus.endpointDescription {
                        LabeledContent(L10n.t("Endpoint", "当前端点")) {
                            Text(endpoint)
                                .font(.caption.monospaced())
                                .lineLimit(1)
                        }
                    }
                    if let hub = store.activeHub {
                        LabeledContent(L10n.t("Boundary", "网络边界"), value: L10n.networkBoundary(hub.networkBoundary))
                        LabeledContent(L10n.t("Device ID", "设备 ID"), value: hub.deviceId)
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
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copiedDiagnostics = false }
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
            }
            .navigationTitle(L10n.t("Settings", "设置"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.t("Done", "完成")) { dismiss() }
                }
            }
            .sheet(isPresented: $showQRScanner) {
                QRScannerSheetView(store: store)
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
            .task {
                await notificationManager?.refreshAuthorizationStatus()
                await loadExistingPushConfig()
                await store.refreshAuxiliaryData()
            }
        }
    }

    private func diagnosticsSummaryText() -> String {
        var lines: [String] = [
            "Nous iOS Diagnostics",
            "Transport: \(store.connectionStatus.badge.rawValue)",
            "RTT: \(store.connectionStatus.rttMs.map { "\($0)ms" } ?? "n/a")",
            "Endpoint: \(store.connectionStatus.endpointDescription ?? "n/a")",
            "SyncSeq: \(store.snapshot.latestSyncSeq)",
        ]
        if let hub = store.activeHub {
            lines.append("Hub: \(hub.name) (\(hub.profileName))")
            lines.append("Boundary: \(hub.networkBoundary.rawValue)")
            lines.append("Storage: \(hub.storagePolicy.rawValue) (TTL \(hub.cacheTtlDays)d)")
            lines.append("DeviceID: \(hub.deviceId)")
        }
        if let err = store.lastErrorMessage {
            lines.append("LastError: \(err)")
        }
        return lines.joined(separator: "\n")
    }

    private static func makeTimeDate(hour: Int, minute: Int) -> Date {
        var comps = Calendar.current.dateComponents([.year, .month, .day], from: Date())
        comps.hour = hour
        comps.minute = minute
        return Calendar.current.date(from: comps) ?? Date()
    }

    private func currentQuietHours() -> MobileQuietHours {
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

    private func applyBarkUrlAutoSplit(from raw: String) {
        guard let parsed = BarkUrlParser.parse(raw), parsed.endpointUrl != raw else { return }
        barkEndpoint = parsed.endpointUrl
        if barkDeviceKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || barkDeviceKey != parsed.deviceKey {
            barkDeviceKey = parsed.deviceKey
        }
        pushStatusText = L10n.t(
            "Detected Bark URL — split server & device key automatically",
            "已识别完整 Bark 链接，并自动拆分服务器地址与设备 Key"
        )
    }

    private func loadExistingPushConfig() async {
        guard let res = try? await store.fetchPushChannel() else { return }
        pushConfigured = res.configured && res.channel != nil
        guard let ch = res.channel else {
            pushStatusText = nil
            return
        }
        barkEndpoint = ch.endpointUrl ?? ""
        pushEnabled = ch.enabled
        pushEvents = Set(ch.events)
        if let qh = ch.quietHours {
            quietHoursEnabled = qh.enabled
            quietStartTime = Self.makeTimeDate(hour: qh.startHour, minute: qh.startMinute)
            quietEndTime = Self.makeTimeDate(hour: qh.endHour, minute: qh.endMinute)
            quietBypassHardL2 = qh.bypassHardL2
        }
        if ch.hasDeviceKeyOrToken, let hint = ch.deviceKeyHint {
            pushStatusText = L10n.t(
                "Configured (\(ch.provider.rawValue), key \(hint)\(ch.hasEncryptionKey ? ", AES-256-CBC E2EE" : ""))",
                "已配置 (\(ch.provider.rawValue), 密钥 \(hint)\(ch.hasEncryptionKey ? ", AES-256-CBC 加密" : ""))"
            )
        }
    }

    private func savePush() async {
        isSavingPush = true
        defer { isSavingPush = false }
        applyBarkUrlAutoSplit(from: barkEndpoint)
        let config = DevicePushChannelConfig(
            provider: .bark,
            endpointUrl: barkEndpoint.trimmingCharacters(in: .whitespacesAndNewlines),
            deviceKeyOrToken: barkDeviceKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : barkDeviceKey.trimmingCharacters(in: .whitespacesAndNewlines),
            encryptionKeyB64: barkEncryptionKeyB64.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : barkEncryptionKeyB64.trimmingCharacters(in: .whitespacesAndNewlines),
            events: Array(pushEvents),
            deepLinkScheme: "nous",
            enabled: pushEnabled,
            quietHours: currentQuietHours()
        )
        do {
            let summary = try await store.savePushChannel(config)
            pushConfigured = true
            Haptics.success()
            pushStatusText = L10n.t(
                "Saved (\(summary.provider.rawValue), \(summary.hasEncryptionKey ? "AES-256-CBC E2EE" : "plaintext"))",
                "已保存 (\(summary.provider.rawValue), \(summary.hasEncryptionKey ? "AES-256-CBC 加密" : "明文"))"
            )
        } catch {
            Haptics.error()
            pushStatusText = L10n.t("Save failed: \(error.localizedDescription)", "保存失败：\(error.localizedDescription)")
        }
    }

    private func sendTestPush() async {
        isSavingPush = true
        defer { isSavingPush = false }
        do {
            let res = try await store.testPushNotification()
            if res.ok { Haptics.success() } else { Haptics.error() }
            pushStatusText = res.ok
                ? L10n.t("Test push sent (\(res.provider.rawValue), encrypted=\(res.encrypted == true))", "测试推送已发送 (\(res.provider.rawValue), 加密=\(res.encrypted == true))")
                : L10n.t("Test push error: \(res.error ?? "unknown")", "测试推送失败：\(res.error ?? "未知错误")")
        } catch {
            Haptics.error()
            pushStatusText = L10n.t("Test failed: \(error.localizedDescription)", "测试失败：\(error.localizedDescription)")
        }
    }
}
