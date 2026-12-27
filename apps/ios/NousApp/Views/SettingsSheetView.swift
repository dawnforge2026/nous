import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct SettingsSheetView: View {
    @Bindable var store: MultiHubStore
    @Environment(\.dismiss) private var dismiss

    @State private var showQRScanner = false
    @State private var barkEndpoint: String = ""
    @State private var barkDeviceKey: String = ""
    @State private var barkEncryptionKeyB64: String = ""
    @State private var revealBarkEncKey = false
    @State private var copiedBarkEncKey = false
    @State private var pushEnabled: Bool = true
    @State private var pushEvents: Set<MobilePushEventKind> = Set(MobilePushEventKind.allCases)
    @State private var pushStatusText: String? = nil
    @State private var isSavingPush = false

    @State private var confirmClearCacheHub: HubProfile? = nil
    @State private var confirmRemoveHub: HubProfile? = nil
    @State private var copiedDiagnostics = false

    private let ttlOptions = [1, 3, 7, 14, 30]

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

                    // 4. Push Notifications (Self-Hosted Bark + AES-256-CBC Key Reveal & One-Tap Copy)
                    Section(L10n.t("Push Notifications (Self-Hosted Bark)", "消息推送（自托管 Bark）")) {
                        Toggle(L10n.t("Enable Push", "启用推送"), isOn: $pushEnabled)
                        TextField("https://bark.example.org", text: $barkEndpoint)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                        SecureField(L10n.t("Bark Device Key", "Bark 设备 Key"), text: $barkDeviceKey)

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
                            HStack(spacing: 10) {
                                Image(systemName: dev.platform.lowercased() == "ios" ? "iphone" : "laptopcomputer")
                                    .foregroundStyle(isThisDevice ? NousTheme.accent : NousTheme.inkSecondary)
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(dev.label)
                                            .font(.subheadline.weight(.medium))
                                        if isThisDevice {
                                            Text(L10n.t("This Device", "本机"))
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(NousTheme.accent)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1)
                                                .background(NousTheme.accentSoft, in: Capsule())
                                        }
                                    }
                                    Text("\(dev.fingerprint.prefix(12))… · \(dev.status)")
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(NousTheme.inkTertiary)
                                }
                                Spacer()
                                if let lastSeen = dev.lastSeenAt {
                                    Text(L10n.relativeTime(fromMs: lastSeen))
                                        .font(.caption2)
                                        .foregroundStyle(NousTheme.inkTertiary)
                                }
                            }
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
                            Task { await store.connectActiveHub() }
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
            .task {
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

    private func loadExistingPushConfig() async {
        guard let res = try? await store.fetchPushChannel(), let ch = res.channel else { return }
        barkEndpoint = ch.endpointUrl ?? ""
        pushEnabled = ch.enabled
        pushEvents = Set(ch.events)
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
        let config = DevicePushChannelConfig(
            provider: .bark,
            endpointUrl: barkEndpoint.trimmingCharacters(in: .whitespacesAndNewlines),
            deviceKeyOrToken: barkDeviceKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : barkDeviceKey.trimmingCharacters(in: .whitespacesAndNewlines),
            encryptionKeyB64: barkEncryptionKeyB64.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : barkEncryptionKeyB64.trimmingCharacters(in: .whitespacesAndNewlines),
            events: Array(pushEvents),
            deepLinkScheme: "nous",
            enabled: pushEnabled
        )
        do {
            let summary = try await store.savePushChannel(config)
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
