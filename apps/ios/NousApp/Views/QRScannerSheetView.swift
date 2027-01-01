import AVFoundation
import NousCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

private enum CameraPermissionState: Equatable {
    case checking
    case authorized
    case denied
    case unavailable
}

private enum PairingInputMode: String, CaseIterable, Identifiable {
    case qrOrLink
    case manualUrl

    var id: String { rawValue }
}

struct QRScannerSheetView: View {
    @Bindable var store: MultiHubStore
    var initialInput: String? = nil
    var startInManualMode: Bool = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    @State private var inputMode: PairingInputMode
    @State private var manualInput: String = ""
    @State private var manualHubUrl: String = ""
    @State private var manualHubName: String = "Nous Hub"
    @State private var manualTicket: String = ""
    @State private var editableQrHubName: String = ""
    @State private var lastSeededQrTicket: String = ""
    @State private var isDecodedTicketExpired = false
    @State private var deviceLabel: String
    @State private var isPairing = false
    @State private var errorMessage: String? = nil
    @State private var scanStatusText: String = ""
    @State private var scanEpoch: Int = 0
    @State private var cameraPermission: CameraPermissionState = .checking

    @MainActor
    init(store: MultiHubStore, initialInput: String? = nil, startInManualMode: Bool = false) {
        self.store = store
        self.initialInput = initialInput
        self.startInManualMode = startInManualMode
        let hasInitial = !(initialInput?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        _inputMode = State(initialValue: (startInManualMode && !hasInitial) ? .manualUrl : .qrOrLink)
        #if canImport(UIKit)
        _deviceLabel = State(initialValue: UIDevice.current.userInterfaceIdiom == .pad ? "Nous iPad" : "Nous iOS")
        #else
        _deviceLabel = State(initialValue: "Nous iOS")
        #endif
    }

    private var decodedPreview: PairingQrPayload? {
        let trimmed = manualInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return try? PairingQrPayload.parse(from: trimmed)
    }

    private var canSubmit: Bool {
        if isPairing { return false }
        switch inputMode {
        case .qrOrLink:
            let trimmed = manualInput.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return false }
            if let payload = decodedPreview, payload.isExpired() || isDecodedTicketExpired {
                return false
            }
            return true
        case .manualUrl:
            return !manualHubUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && !manualTicket.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 14) {
                    if let errorMessage {
                        errorBanner(errorMessage)
                    }

                    Picker("", selection: $inputMode) {
                        Text(L10n.t("QR & Pairing Link", "扫码与配对链接")).tag(PairingInputMode.qrOrLink)
                        Text(L10n.t("Manual URL + Ticket", "手动输入地址与票据")).tag(PairingInputMode.manualUrl)
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal)

                    if inputMode == .qrOrLink {
                        qrAndLinkSection
                    } else {
                        manualUrlSection
                    }

                    // Device Label Field
                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.t("DEVICE LABEL", "设备名称"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NousTheme.inkTertiary)
                        TextField(L10n.t("e.g. My iPhone", "例如：我的 iPhone"), text: $deviceLabel)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
                    }
                    .padding(.horizontal)

                    // Primary Pair CTA
                    Button {
                        Haptics.medium()
                        Task { await submitPairing() }
                    } label: {
                        HStack(spacing: 8) {
                            if isPairing {
                                ProgressView()
                                    .tint(NousTheme.primaryButtonFg)
                            } else {
                                Image(systemName: "link.badge.plus")
                                Text(L10n.t("Pair Device", "确认配对设备"))
                                    .fontWeight(.semibold)
                            }
                        }
                        .foregroundStyle(NousTheme.primaryButtonFg)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 14)
                        .background(
                            NousTheme.primaryButtonBg,
                            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                        )
                    }
                    .buttonStyle(CalmPressButtonStyle())
                    .disabled(!canSubmit)
                    .opacity(canSubmit ? 1.0 : 0.45)
                    .padding(.horizontal)
                    .padding(.bottom, 16)
                    .accessibilityIdentifier("pairing-submit-button")
                }
                .padding(.top, 10)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(NousTheme.canvas)
            .navigationTitle(L10n.t("Pair Nous Hub", "配对 Nous Hub"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(L10n.t("Cancel", "取消")) { dismiss() }
                }
            }
            .onChange(of: inputMode) { _, nextMode in
                if nextMode == .qrOrLink && (cameraPermission == .checking || cameraPermission == .denied) {
                    Task { await checkCameraPermission() }
                }
            }
            .onChange(of: scenePhase) { _, nextPhase in
                if nextPhase == .active && inputMode == .qrOrLink && (cameraPermission == .denied || cameraPermission == .checking) {
                    Task { await checkCameraPermission() }
                }
            }
            .onChange(of: initialInput) { _, nextInput in
                applyInitialInputIfPresent(nextInput)
            }
            .onChange(of: decodedPreview?.ticket) { _, _ in
                syncDecodedHubNameIfNeeded()
            }
            .task(id: decodedPreview?.ticket ?? "") {
                syncDecodedHubNameIfNeeded()
                await watchDecodedTicketExpiry()
            }
            .task {
                if scanStatusText.isEmpty {
                    scanStatusText = L10n.t("Point camera at Hub Pairing QR", "将镜头对准桌面端配对二维码")
                }
                if manualInput.isEmpty {
                    applyInitialInputIfPresent(initialInput)
                }
                // Skip camera permission prompt when opened directly in manual mode
                if !startInManualMode && inputMode == .qrOrLink {
                    await checkCameraPermission()
                }
            }
        }
    }

    // MARK: - QR & Link Mode

    private var qrAndLinkSection: some View {
        VStack(spacing: 12) {
            #if !targetEnvironment(simulator)
            cameraPreviewSection
                .padding(.horizontal)
            #else
            VStack(spacing: 8) {
                Image(systemName: "qrcode.viewfinder")
                    .font(.system(size: 32, weight: .medium))
                    .foregroundStyle(NousTheme.accent)
                Text(L10n.t("Camera unavailable in Simulator", "模拟器无法调用摄像头"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NousTheme.inkPrimary)
                Text(L10n.t("Paste a nous://pair link or JSON payload below.", "请在下方粘贴 nous://pair 配对链接或 JSON。"))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 20)
            .calmCard(cornerRadius: 16, fill: NousTheme.surface, border: NousTheme.hairline)
            .padding(.horizontal)
            #endif

            // Decoded Pairing Preview Card
            if let payload = decodedPreview {
                pairingPreviewCard(payload)
                    .padding(.horizontal)
            }

            // Paste + Input Box
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(L10n.t("PAIRING URI OR JSON", "配对链接或 JSON"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                    Spacer()
                    PasteButton(payloadType: String.self) { items in
                        Haptics.light()
                        if let clip = items.first?.trimmingCharacters(in: .whitespacesAndNewlines), !clip.isEmpty {
                            manualInput = clip
                            errorMessage = nil
                        }
                    }
                    .buttonBorderShape(.capsule)
                    .controlSize(.mini)
                    .tint(NousTheme.accent)
                    .accessibilityIdentifier("pairing-paste-clipboard-button")
                }

                TextEditor(text: $manualInput)
                    .font(.caption.monospaced())
                    .scrollContentBackground(.hidden)
                    .padding(10)
                    .frame(minHeight: 92, maxHeight: 130)
                    .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
                    .accessibilityIdentifier("pairing-payload-editor")
            }
            .padding(.horizontal)
        }
    }

    private func pairingPreviewCard(_ payload: PairingQrPayload) -> some View {
        let expired = payload.isExpired() || isDecodedTicketExpired

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                PrismFacetMark(size: 36, showTileBackground: true)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 5) {
                        TextField(payload.hubName, text: $editableQrHubName)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(NousTheme.inkPrimary)
                            .textInputAutocapitalization(.words)
                            .accessibilityIdentifier("pairing-preview-hub-name-field")
                        Image(systemName: "pencil")
                            .font(.caption2)
                            .foregroundStyle(NousTheme.inkTertiary)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(NousTheme.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(NousTheme.hairline, lineWidth: 1)
                    )

                    Text(L10n.t("Profile: \(payload.profile)", "实例：\(payload.profile)"))
                        .font(.caption)
                        .foregroundStyle(NousTheme.inkSecondary)
                }
                Spacer(minLength: 4)
                if payload.exp > 0 {
                    PairingTicketExpiryBadge(expMs: payload.exp)
                }
            }

            HStack(spacing: 6) {
                NetworkBoundaryBadge(boundary: payload.networkBoundary)
                if payload.relay != nil && payload.networkBoundary.allowsRelay {
                    Label(L10n.t("Relay Ready", "支持中继"), systemImage: "lock.icloud")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NousTheme.delegation)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(NousTheme.delegation.opacity(0.12), in: Capsule())
                }
            }

            if !payload.orderedDirectUrls.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    Text(L10n.t("DIRECT ENDPOINTS", "直连地址"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                    ForEach(payload.orderedDirectUrls.prefix(3), id: \.self) { url in
                        Text(url)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NousTheme.inkSecondary)
                            .lineLimit(1)
                    }
                }
            }

            if let relay = payload.relay, payload.networkBoundary.allowsRelay {
                VStack(alignment: .leading, spacing: 3) {
                    Text(
                        payload.orderedDirectUrls.isEmpty
                            ? L10n.t("E2EE RELAY ENDPOINT", "E2EE 中继地址")
                            : L10n.t("E2EE RELAY FALLBACK", "E2EE 中继回退")
                    )
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NousTheme.inkTertiary)
                    Text(relay.url)
                        .font(.caption2.monospaced())
                        .foregroundStyle(NousTheme.inkSecondary)
                        .lineLimit(1)
                }
            }
        }
        .padding(14)
        .calmCard(
            cornerRadius: 16,
            fill: NousTheme.cardBackground,
            border: expired ? NousTheme.danger.opacity(0.45) : NousTheme.accent.opacity(0.35)
        )
        .accessibilityIdentifier("pairing-preview-card")
    }

    // MARK: - Manual URL + Ticket Mode

    private var manualUrlSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text(L10n.t("HUB NAME", "HUB 名称"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NousTheme.inkTertiary)
                TextField("Nous Hub", text: $manualHubName)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
            }

            VStack(alignment: .leading, spacing: 6) {
                Text(L10n.t("HUB DIRECT URL", "HUB 直连地址"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NousTheme.inkTertiary)
                TextField("http://192.168.1.42:8788", text: $manualHubUrl)
                    .textContentType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .font(.subheadline.monospaced())
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
            }

            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(L10n.t("ONE-TIME PAIRING TICKET", "一次性配对票据"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NousTheme.inkTertiary)
                    Spacer()
                    PasteButton(payloadType: String.self) { items in
                        Haptics.light()
                        if let clip = items.first?.trimmingCharacters(in: .whitespacesAndNewlines), !clip.isEmpty {
                            errorMessage = nil
                            if let parsed = try? PairingQrPayload.parse(from: clip) {
                                manualInput = clip
                                manualHubName = parsed.hubName
                                if let firstUrl = parsed.orderedDirectUrls.first {
                                    manualHubUrl = firstUrl
                                }
                                manualTicket = parsed.ticket
                            } else {
                                manualTicket = clip
                            }
                        }
                    }
                    .buttonBorderShape(.capsule)
                    .controlSize(.mini)
                    .tint(NousTheme.accent)
                    .accessibilityIdentifier("pairing-paste-clipboard-button")
                }

                TextField(L10n.t("Paste 64-char ticket…", "粘贴 64 位配对票据…"), text: $manualTicket)
                    .textContentType(.oneTimeCode)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(.subheadline.monospaced())
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .calmCard(cornerRadius: 12, fill: NousTheme.surface, border: NousTheme.hairline)
            }
        }
        .padding(.horizontal)
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(NousTheme.danger)
            VStack(alignment: .leading, spacing: 3) {
                Text(L10n.t("Pairing Failed", "配对失败"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NousTheme.danger)
                Text(message)
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
            Button(L10n.t("Retry", "重试")) {
                resetScannerForRetry()
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
        }
        .padding(12)
        .calmCard(cornerRadius: 12, fill: NousTheme.danger.opacity(0.08), border: NousTheme.danger.opacity(0.3))
        .padding(.horizontal)
    }

    #if !targetEnvironment(simulator)
    @ViewBuilder
    private var cameraPreviewSection: some View {
        switch cameraPermission {
        case .authorized:
            ZStack {
                CameraQRScannerView(
                    scanEpoch: scanEpoch,
                    onCodeScanned: { scanned in
                        guard (try? PairingQrPayload.parse(from: scanned)) != nil else {
                            Haptics.warning()
                            scanStatusText = L10n.t("Not a Nous pairing QR — keep scanning", "非 Nous 配对二维码，继续扫描…")
                            Task { @MainActor in
                                try? await Task.sleep(nanoseconds: 1_500_000_000)
                                if !isPairing {
                                    scanStatusText = L10n.t("Point camera at Hub Pairing QR", "将镜头对准桌面端配对二维码")
                                    scanEpoch += 1
                                }
                            }
                            return
                        }
                        Haptics.success()
                        manualInput = scanned
                        syncDecodedHubNameIfNeeded()
                        scanStatusText = L10n.t("QR detected — pairing with Hub…", "已识别二维码，正在配对…")
                        Task { await completePairing(rawInput: scanned) }
                    },
                    onStatusChanged: { status in
                        scanStatusText = status
                    }
                )
                .frame(height: 220)
                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))

                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(
                        isPairing ? NousTheme.ok : Color.white.opacity(0.85),
                        style: StrokeStyle(lineWidth: 2.5, dash: [18, 12])
                    )
                    .frame(width: 164, height: 164)

                VStack {
                    Spacer()
                    HStack(spacing: 6) {
                        if isPairing {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(.white)
                        } else {
                            Image(systemName: "qrcode.viewfinder")
                                .font(.caption2)
                        }
                        Text(scanStatusText)
                            .font(.caption2.weight(.medium))
                            .lineLimit(1)
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Color.black.opacity(0.65), in: Capsule())
                    .padding(.bottom, 10)
                }
            }
            .frame(height: 220)

        case .checking:
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(NousTheme.surface)
                .frame(height: 140)
                .overlay {
                    ProgressView(L10n.t("Requesting camera access…", "正在请求摄像头权限…"))
                        .font(.caption)
                }

        case .denied:
            VStack(spacing: 10) {
                Image(systemName: "camera.fill")
                    .font(.title2)
                    .foregroundStyle(NousTheme.warn)
                Text(L10n.t("Camera permission is required to scan Hub QR codes.", "需要摄像头权限才能扫描 Hub 配对二维码。"))
                    .font(.caption)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal)
                Button(L10n.t("Open Settings", "打开系统设置")) {
                    #if canImport(UIKit)
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                    #endif
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 18)
            .calmCard(cornerRadius: 16, fill: NousTheme.warn.opacity(0.08), border: NousTheme.warn.opacity(0.25))

        case .unavailable:
            VStack(spacing: 6) {
                Image(systemName: "camera.metering.unknown")
                    .font(.title2)
                    .foregroundStyle(NousTheme.inkSecondary)
                Text(L10n.t("Camera unavailable · Paste Pairing URI or JSON below", "摄像头不可用，请在下方粘贴配对链接或 JSON"))
                    .font(.caption)
                    .foregroundStyle(NousTheme.inkSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 18)
            .calmCard(cornerRadius: 16, fill: NousTheme.surface, border: NousTheme.hairline)
        }
    }
    #endif

    private func applyInitialInputIfPresent(_ raw: String?) {
        guard let initial = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !initial.isEmpty else { return }
        inputMode = .qrOrLink
        manualInput = initial
        errorMessage = nil
        scanStatusText = L10n.t("Pairing link loaded — verify preview below", "已加载配对链接，请核对下方信息")
        syncDecodedHubNameIfNeeded()
    }

    private func syncDecodedHubNameIfNeeded() {
        guard let payload = decodedPreview else {
            lastSeededQrTicket = ""
            isDecodedTicketExpired = false
            return
        }
        if payload.ticket != lastSeededQrTicket {
            lastSeededQrTicket = payload.ticket
            editableQrHubName = payload.hubName
        }
    }

    private func watchDecodedTicketExpiry() async {
        guard let payload = decodedPreview, payload.exp > 0 else {
            isDecodedTicketExpired = false
            return
        }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let remainingMs = payload.exp - nowMs
        if remainingMs <= 0 {
            isDecodedTicketExpired = true
            return
        }
        isDecodedTicketExpired = false
        do {
            try await Task.sleep(for: .milliseconds(remainingMs + 50))
        } catch {
            return
        }
        isDecodedTicketExpired = true
    }

    private func checkCameraPermission() async {
        #if targetEnvironment(simulator)
        cameraPermission = .unavailable
        #else
        guard AVCaptureDevice.default(for: .video) != nil else {
            cameraPermission = .unavailable
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            cameraPermission = .authorized
        case .notDetermined:
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            cameraPermission = granted ? .authorized : .denied
        case .denied, .restricted:
            cameraPermission = .denied
        @unknown default:
            cameraPermission = .denied
        }
        #endif
    }

    private func resetScannerForRetry() {
        errorMessage = nil
        scanStatusText = L10n.t("Point camera at Hub Pairing QR", "将镜头对准桌面端配对二维码")
        scanEpoch += 1
    }

    private func submitPairing() async {
        switch inputMode {
        case .qrOrLink:
            await completePairing(rawInput: manualInput)
        case .manualUrl:
            let url = manualHubUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            let ticket = manualTicket.trimmingCharacters(in: .whitespacesAndNewlines)
            let name = manualHubName.trimmingCharacters(in: .whitespacesAndNewlines)
            let customName = name.isEmpty ? "Nous Hub" : name
            let payload = PairingQrPayload(
                v: 1,
                hubName: customName,
                profile: "default",
                networkBoundary: .lan,
                directUrls: [url],
                relay: nil,
                ticket: ticket,
                exp: Int64(Date().timeIntervalSince1970 * 1000) + 60_000
            )
            await completePairing(payload: payload, customHubName: name.isEmpty ? nil : customName)
        }
    }

    private func completePairing(rawInput: String) async {
        guard !isPairing else { return }
        isPairing = true
        errorMessage = nil
        scanStatusText = L10n.t("Pairing with Hub…", "正在与 Hub 配对…")
        defer { isPairing = false }
        do {
            let parsed = try PairingQrPayload.parse(from: rawInput)
            let editedName = editableQrHubName.trimmingCharacters(in: .whitespacesAndNewlines)
            let overrideName = (!editedName.isEmpty && editedName != parsed.hubName) ? editedName : nil
            let effectivePayload = PairingQrPayload(
                v: parsed.v,
                hubName: overrideName ?? parsed.hubName,
                profile: parsed.profile,
                networkBoundary: parsed.networkBoundary,
                directUrls: parsed.directUrls,
                relay: parsed.relay,
                ticket: parsed.ticket,
                exp: parsed.exp
            )
            let profile = try await store.pairHub(payload: effectivePayload, deviceLabel: deviceLabel)
            if let overrideName, profile.name != overrideName {
                store.renameHub(profile.id, to: overrideName)
            }
            store.pendingPairingUri = nil
            Haptics.success()
            dismiss()
        } catch {
            Haptics.error()
            errorMessage = error.localizedDescription
            scanStatusText = L10n.t("Pairing failed — retry below", "配对失败，请重试")
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                if !isPairing && errorMessage != nil {
                    scanEpoch += 1
                }
            }
        }
    }

    private func completePairing(payload: PairingQrPayload, customHubName: String? = nil) async {
        guard !isPairing else { return }
        isPairing = true
        errorMessage = nil
        defer { isPairing = false }
        do {
            let profile = try await store.pairHub(payload: payload, deviceLabel: deviceLabel)
            if let customHubName, !customHubName.isEmpty, profile.name != customHubName {
                store.renameHub(profile.id, to: customHubName)
            }
            store.pendingPairingUri = nil
            Haptics.success()
            dismiss()
        } catch {
            Haptics.error()
            errorMessage = error.localizedDescription
        }
    }
}

private struct PairingTicketExpiryBadge: View {
    let expMs: Int64

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            let nowMs = Int64(ctx.date.timeIntervalSince1970 * 1000)
            let expired = expMs > 0 && nowMs > expMs
            let remaining = max(0, Int((expMs - nowMs) / 1000))
            let isUrgent = !expired && remaining < 15
            let tint: Color = expired ? NousTheme.danger : (isUrgent ? NousTheme.warn : NousTheme.ok)
            let bgColor: Color = expired
                ? NousTheme.danger.opacity(0.12)
                : (isUrgent ? NousTheme.warn.opacity(0.14) : NousTheme.ok.opacity(0.12))

            Label(
                expired
                    ? L10n.t("Expired", "已过期")
                    : L10n.t("\(remaining)s left", "剩余 \(remaining)s"),
                systemImage: expired ? "exclamationmark.triangle.fill" : "timer"
            )
            .font(.caption2.monospacedDigit().weight(.semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(bgColor, in: Capsule())
        }
    }
}

#if canImport(UIKit) && !targetEnvironment(simulator)
private struct CameraQRScannerView: UIViewControllerRepresentable {
    let scanEpoch: Int
    let onCodeScanned: @MainActor (String) -> Void
    let onStatusChanged: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> QRScannerViewController {
        let vc = QRScannerViewController()
        vc.onCodeScanned = onCodeScanned
        vc.onStatusChanged = onStatusChanged
        return vc
    }

    func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {
        uiViewController.onCodeScanned = onCodeScanned
        uiViewController.onStatusChanged = onStatusChanged
        uiViewController.resumeIfEpochChanged(scanEpoch)
    }
}

private final class QRScannerMetadataCoordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var didEmit = false
    private let onCode: @Sendable (String) -> Void

    init(onCode: @escaping @Sendable (String) -> Void) {
        self.onCode = onCode
        super.init()
    }

    func resetLatch() {
        lock.lock()
        didEmit = false
        lock.unlock()
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let text = obj.stringValue else { return }
        lock.lock()
        guard !didEmit else {
            lock.unlock()
            return
        }
        didEmit = true
        lock.unlock()
        onCode(text)
    }
}

/// Thread-safe observer container so `nonisolated deinit` cleanly detaches NotificationCenter observers under Swift 6.
private final class QRScannerObserverBag: @unchecked Sendable {
    private let lock = NSLock()
    private var tokens: [NSObjectProtocol] = []

    func replace(_ next: [NSObjectProtocol]) {
        lock.lock()
        let old = tokens
        tokens = next
        lock.unlock()
        for token in old {
            NotificationCenter.default.removeObserver(token)
        }
    }

    func removeAll() {
        replace([])
    }
}

private enum QRScannerSetupFailure: Sendable {
    case deviceUnavailable
    case inputAttachFailed
    case outputAttachFailed
    case qrUnsupported

    @MainActor
    var localizedMessage: String {
        switch self {
        case .deviceUnavailable:
            return L10n.t("Camera device is unavailable.", "摄像头设备不可用。")
        case .inputAttachFailed:
            return L10n.t("Unable to attach camera input.", "无法连接摄像头输入。")
        case .outputAttachFailed:
            return L10n.t("Unable to attach QR metadata output.", "无法初始化二维码识别输出。")
        case .qrUnsupported:
            return L10n.t("QR scanning is not supported on this camera.", "当前摄像头不支持二维码扫描。")
        }
    }
}

/// Serializes ALL `AVCaptureSession` mutations (`beginConfiguration`/`addInput`/`addOutput`/`metadataObjectTypes`/`commitConfiguration`)
/// and lifecycle (`startRunning`/`stopRunning`) onto a single dedicated serial queue.
private final class QRScannerCaptureRunner: @unchecked Sendable {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "org.nous.ios.qr.capture", qos: .userInitiated)
    private var isConfigured = false

    func configureAndStart(
        coordinator: QRScannerMetadataCoordinator,
        onFailure: @escaping @Sendable (QRScannerSetupFailure) -> Void
    ) {
        queue.async {
            if !self.isConfigured {
                if let failure = self.configureSessionOnQueue(coordinator: coordinator) {
                    onFailure(failure)
                    return
                }
                self.isConfigured = true
            }
            if !self.session.isRunning {
                self.session.startRunning()
            }
        }
    }

    private func configureSessionOnQueue(coordinator: QRScannerMetadataCoordinator) -> QRScannerSetupFailure? {
        session.beginConfiguration()
        defer { session.commitConfiguration() }

        guard let device = AVCaptureDevice.default(for: .video) else {
            return .deviceUnavailable
        }
        guard let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else {
            return .inputAttachFailed
        }
        session.addInput(input)

        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else {
            return .outputAttachFailed
        }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(coordinator, queue: .main)
        guard output.availableMetadataObjectTypes.contains(.qr) else {
            return .qrUnsupported
        }
        output.metadataObjectTypes = [.qr]
        return nil
    }

    func start() {
        queue.async {
            guard self.isConfigured else { return }
            if !self.session.isRunning {
                self.session.startRunning()
            }
        }
    }

    func stop() {
        queue.async {
            if self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }
}

@MainActor
private final class QRScannerViewController: UIViewController {
    var onCodeScanned: (@MainActor (String) -> Void)?
    var onStatusChanged: (@MainActor (String) -> Void)?
    private let captureRunner = QRScannerCaptureRunner()
    private let observerBag = QRScannerObserverBag()
    private var metadataCoordinator: QRScannerMetadataCoordinator?
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var lastAppliedEpoch: Int = 0
    private var didRequestSetup = false

    deinit {
        observerBag.removeAll()
        captureRunner.stop()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        installPreviewLayer()
        installSessionObservers()
        configureCaptureSessionIfAuthorized()
    }

    private func installPreviewLayer() {
        guard previewLayer == nil else { return }
        let preview = AVCaptureVideoPreviewLayer(session: captureRunner.session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        self.previewLayer = preview
    }

    private func installSessionObservers() {
        let session = captureRunner.session
        var tokens: [NSObjectProtocol] = []

        tokens.append(
            NotificationCenter.default.addObserver(
                forName: AVCaptureSession.wasInterruptedNotification,
                object: session,
                queue: nil
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.onStatusChanged?(L10n.t("Camera interrupted — paused", "摄像头已暂停"))
                }
            }
        )

        tokens.append(
            NotificationCenter.default.addObserver(
                forName: AVCaptureSession.interruptionEndedNotification,
                object: session,
                queue: nil
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.captureRunner.start()
                    self.onStatusChanged?(L10n.t("Point camera at Hub Pairing QR", "将镜头对准桌面端配对二维码"))
                }
            }
        )

        tokens.append(
            NotificationCenter.default.addObserver(
                forName: AVCaptureSession.runtimeErrorNotification,
                object: session,
                queue: nil
            ) { [weak self] notification in
                let avError = notification.userInfo?[AVCaptureSessionErrorKey] as? AVError
                let shouldRestart = avError?.code == .mediaServicesWereReset
                let message = avError?.localizedDescription
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if shouldRestart {
                        self.captureRunner.start()
                        self.onStatusChanged?(L10n.t("Camera restarted — point at QR", "摄像头已恢复，请对准二维码"))
                    } else if let message, !message.isEmpty {
                        self.onStatusChanged?(message)
                    } else {
                        self.onStatusChanged?(L10n.t("Camera error — paste pairing URI below", "摄像头异常，可在下方粘贴配对链接"))
                    }
                }
            }
        )

        observerBag.replace(tokens)
    }

    private func configureCaptureSessionIfAuthorized() {
        guard !didRequestSetup,
              AVCaptureDevice.authorizationStatus(for: .video) == .authorized else { return }
        didRequestSetup = true

        let coordinator = QRScannerMetadataCoordinator { [weak self] scannedText in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.captureRunner.stop()
                self.onCodeScanned?(scannedText)
            }
        }
        self.metadataCoordinator = coordinator
        captureRunner.configureAndStart(coordinator: coordinator) { [weak self] failure in
            Task { @MainActor [weak self] in
                self?.onStatusChanged?(failure.localizedMessage)
            }
        }
    }

    func resumeIfEpochChanged(_ epoch: Int) {
        if !didRequestSetup {
            configureCaptureSessionIfAuthorized()
        }
        guard epoch != lastAppliedEpoch else { return }
        lastAppliedEpoch = epoch
        metadataCoordinator?.resetLatch()
        if didRequestSetup {
            captureRunner.start()
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if didRequestSetup {
            captureRunner.start()
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
        syncPreviewVideoRotation()
    }

    private func syncPreviewVideoRotation() {
        guard let connection = previewLayer?.connection else { return }
        let orientation = view.window?.windowScene?.interfaceOrientation ?? .portrait
        let angle: CGFloat
        switch orientation {
        case .landscapeRight: angle = 0
        case .landscapeLeft: angle = 180
        case .portraitUpsideDown: angle = 270
        default: angle = 90
        }
        if connection.isVideoRotationAngleSupported(angle) {
            connection.videoRotationAngle = angle
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        captureRunner.stop()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        captureRunner.stop()
    }
}
#endif
