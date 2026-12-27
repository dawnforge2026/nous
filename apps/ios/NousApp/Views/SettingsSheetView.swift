import NousCore
import SwiftUI

struct SettingsSheetView: View {
    @Bindable var store: MultiHubStore
    @Environment(\.dismiss) private var dismiss

    @State private var showQRScanner = false
    @State private var barkEndpoint: String = ""
    @State private var barkDeviceKey: String = ""
    @State private var barkEncryptionKeyB64: String = ""
    @State private var pushEnabled: Bool = true
    @State private var pushEvents: Set<MobilePushEventKind> = Set(MobilePushEventKind.allCases)
    @State private var pushStatusText: String? = nil
    @State private var isSavingPush = false

    var body: some View {
        NavigationStack {
            Form {
                // 1. Multi-Hub Management & QR Pairing
                Section("Paired Hubs") {
                    ForEach(store.hubs) { hub in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(hub.name)
                                    .font(.subheadline.weight(.semibold))
                                Text("\(hub.profileName) · \(hub.networkBoundary.rawValue)")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            if hub.id == store.activeHub?.id {
                                Image(systemName: "checkmark.circle.fill")
                                    .foregroundStyle(.green)
                            }
                        }
                        .contentShape(Rectangle())
                        .onTapGesture {
                            Task { await store.switchHub(to: hub.id) }
                        }
                        .swipeActions(edge: .trailing) {
                            Button("Delete", role: .destructive) {
                                Task { await store.removeHub(hub.id) }
                            }
                        }
                    }

                    Button {
                        showQRScanner = true
                    } label: {
                        Label("Pair Hub via QR Code / JSON", systemImage: "qrcode.viewfinder")
                    }
                }

                // 2. Per-Hub Storage Policy & Clear Cache
                if let hub = store.activeHub {
                    Section("Local Storage Policy (\(hub.name))") {
                        Picker("Cache Mode", selection: Binding(
                            get: { hub.storagePolicy },
                            set: { nextPolicy in
                                Task { await store.updateStoragePolicy(nextPolicy, for: hub.id) }
                            }
                        )) {
                            ForEach(StoragePolicy.allCases, id: \.self) { policy in
                                Text(policy.displayName).tag(policy)
                            }
                        }

                        Button(role: .destructive) {
                            Task { await store.clearCache(for: hub.id) }
                        } label: {
                            Label("Clear Local Encrypted Cache Now", systemImage: "trash")
                        }
                    }

                    // 3. Push Notification Setup (Self-Hosted Bark + Optional AES-256-CBC E2EE)
                    Section("Push Notifications (Self-Hosted Bark)") {
                        Toggle("Enable Push", isOn: $pushEnabled)
                        TextField("Bark Server URL (https://bark.example.org)", text: $barkEndpoint)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                        SecureField("Bark Device Key", text: $barkDeviceKey)
                        HStack {
                            SecureField("Optional AES-256-CBC Key (Base64)", text: $barkEncryptionKeyB64)
                            Button("Generate") {
                                barkEncryptionKeyB64 = BarkCrypto.generateRandomKeyBase64()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.mini)
                        }

                        ForEach(MobilePushEventKind.allCases) { kind in
                            Toggle(kind.label, isOn: Binding(
                                get: { pushEvents.contains(kind) },
                                set: { enabled in
                                    if enabled { pushEvents.insert(kind) }
                                    else { pushEvents.remove(kind) }
                                }
                            ))
                        }

                        HStack {
                            Button("Save Push Config") {
                                Task { await savePush() }
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(isSavingPush || barkEndpoint.trimmingCharacters(in: .whitespaces).isEmpty)

                            Spacer()

                            Button("Test Push") {
                                Task { await sendTestPush() }
                            }
                            .buttonStyle(.bordered)
                            .disabled(isSavingPush)
                        }

                        if let status = pushStatusText {
                            Text(status)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                // 4. Voice Dispatch & Security Toggles
                Section("Voice & Biometric Security") {
                    Toggle("Voice Release-to-Send (Skip Confirm Bar)", isOn: $store.voiceReleaseToSend)
                    Toggle("Require Face ID for Hard L2 Approvals", isOn: $store.requireFaceIdForHardL2)
                }

                // 5. Live Transport Diagnostics
                Section("Transport Diagnostics") {
                    LabeledContent("State", value: store.connectionStatus.badge.label)
                    if let rtt = store.connectionStatus.rttMs {
                        LabeledContent("Measured RTT", value: "\(rtt) ms")
                    }
                    if let endpoint = store.connectionStatus.endpointDescription {
                        LabeledContent("Active Endpoint", value: endpoint)
                    }
                    if let hub = store.activeHub {
                        LabeledContent("Boundary", value: hub.networkBoundary.rawValue)
                        LabeledContent("Device ID", value: hub.deviceId)
                        LabeledContent("Sync Seq", value: "\(store.snapshot.latestSyncSeq)")
                    }
                    if let err = store.lastErrorMessage {
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("Settings")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .sheet(isPresented: $showQRScanner) {
                QRScannerSheetView(store: store)
            }
            .task {
                await loadExistingPushConfig()
            }
        }
    }

    private func loadExistingPushConfig() async {
        guard let res = try? await store.fetchPushChannel(), let ch = res.channel else { return }
        barkEndpoint = ch.endpointUrl ?? ""
        pushEnabled = ch.enabled
        pushEvents = Set(ch.events)
        if ch.hasDeviceKeyOrToken, let hint = ch.deviceKeyHint {
            pushStatusText = "Configured (\(ch.provider.rawValue), key \(hint)\(ch.hasEncryptionKey ? ", E2EE AES-256-CBC" : ""))"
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
            pushStatusText = "Saved (\(summary.provider.rawValue), \(summary.hasEncryptionKey ? "AES-256-CBC E2EE" : "plaintext"))"
        } catch {
            pushStatusText = "Save failed: \(error.localizedDescription)"
        }
    }

    private func sendTestPush() async {
        isSavingPush = true
        defer { isSavingPush = false }
        do {
            let res = try await store.testPushNotification()
            pushStatusText = res.ok
                ? "Test push sent (\(res.provider.rawValue), encrypted=\(res.encrypted == true))"
                : "Test push error: \(res.error ?? "unknown")"
        } catch {
            pushStatusText = "Test failed: \(error.localizedDescription)"
        }
    }
}
