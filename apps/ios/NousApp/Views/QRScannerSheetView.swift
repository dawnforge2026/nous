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

struct QRScannerSheetView: View {
    @Bindable var store: MultiHubStore
    var initialInput: String? = nil
    @Environment(\.dismiss) private var dismiss

    @State private var manualInput: String = ""
    @State private var deviceLabel: String = "Nous iPhone"
    @State private var isPairing = false
    @State private var errorMessage: String? = nil
    @State private var scanStatusText: String = "Point camera at Desktop Pairing QR"
    @State private var scanEpoch: Int = 0
    @State private var cameraPermission: CameraPermissionState = .checking

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                // Prominent top error banner (always visible without scrolling)
                if let errorMessage {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Pairing Failed")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.red)
                            Text(errorMessage)
                                .font(.caption)
                                .foregroundStyle(.primary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer()
                        Button("Scan Again") {
                            resetScannerForRetry()
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                    .padding(10)
                    .background(Color.red.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
                    .padding(.horizontal)
                }

                #if !targetEnvironment(simulator)
                cameraPreviewSection
                    .padding(.horizontal)
                #else
                RoundedRectangle(cornerRadius: 16)
                    .fill(Color.secondary.opacity(0.12))
                    .frame(height: 120)
                    .overlay {
                        VStack(spacing: 6) {
                            Image(systemName: "qrcode.viewfinder")
                                .font(.largeTitle)
                                .foregroundStyle(.secondary)
                            Text("Simulator Mode · Paste Pairing URI or JSON below")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.horizontal)
                #endif

                Form {
                    Section("Device Label") {
                        TextField("Device Name", text: $deviceLabel)
                    }

                    Section("Pairing URI or JSON Payload") {
                        TextEditor(text: $manualInput)
                            .font(.caption.monospaced())
                            .frame(minHeight: 100)
                    }

                    Section {
                        Button {
                            Task { await completePairing(rawInput: manualInput) }
                        } label: {
                            HStack {
                                Spacer()
                                if isPairing {
                                    ProgressView()
                                } else {
                                    Text("Pair Device")
                                        .fontWeight(.semibold)
                                }
                                Spacer()
                            }
                        }
                        .disabled(isPairing || manualInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .navigationTitle("Pair Nous Hub")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") { dismiss() }
                }
            }
            .task {
                if let initial = initialInput?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !initial.isEmpty,
                   manualInput.isEmpty {
                    manualInput = initial
                    scanStatusText = "Pairing link loaded — tap Pair Device to confirm"
                }
                await checkCameraPermission()
            }
        }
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
                        triggerHaptic(.success)
                        manualInput = scanned
                        scanStatusText = "QR detected — pairing with Hub…"
                        Task { await completePairing(rawInput: scanned) }
                    }
                )
                .frame(height: 240)
                .clipShape(RoundedRectangle(cornerRadius: 16))

                // Subtle viewfinder reticle overlay
                RoundedRectangle(cornerRadius: 14)
                    .strokeBorder(
                        isPairing ? Color.green : Color.white.opacity(0.85),
                        style: StrokeStyle(lineWidth: 2.5, dash: [18, 12])
                    )
                    .frame(width: 170, height: 170)

                // Live status indicator pill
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
            .frame(height: 240)

        case .checking:
            RoundedRectangle(cornerRadius: 16)
                .fill(Color.secondary.opacity(0.12))
                .frame(height: 160)
                .overlay {
                    ProgressView("Requesting camera access…")
                        .font(.caption)
                }

        case .denied:
            RoundedRectangle(cornerRadius: 16)
                .fill(Color.orange.opacity(0.1))
                .frame(height: 160)
                .overlay {
                    VStack(spacing: 10) {
                        Image(systemName: "camera.fill")
                            .font(.title2)
                            .foregroundStyle(.orange)
                        Text("Camera permission is required to scan Hub QR codes.")
                            .font(.caption)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal)
                        Button("Open Settings") {
                            #if canImport(UIKit)
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                            #endif
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                    }
                }

        case .unavailable:
            RoundedRectangle(cornerRadius: 16)
                .fill(Color.secondary.opacity(0.12))
                .frame(height: 120)
                .overlay {
                    VStack(spacing: 6) {
                        Image(systemName: "camera.metering.unknown")
                            .font(.title2)
                            .foregroundStyle(.secondary)
                        Text("Camera unavailable · Paste Pairing URI or JSON below")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
        }
    }
    #endif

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
        scanStatusText = "Point camera at Desktop Pairing QR"
        scanEpoch += 1
    }

    private func completePairing(rawInput: String) async {
        guard !isPairing else { return }
        isPairing = true
        errorMessage = nil
        scanStatusText = "Pairing with Hub…"
        defer { isPairing = false }
        do {
            _ = try await store.pairHub(from: rawInput, deviceLabel: deviceLabel)
            store.pendingPairingUri = nil
            triggerHaptic(.success)
            dismiss()
        } catch {
            triggerHaptic(.error)
            errorMessage = error.localizedDescription
            scanStatusText = "Scan failed — tap Scan Again or retry"
            // Allow immediate re-scanning after brief cooldown without leaving preview frozen
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                if !isPairing && errorMessage != nil {
                    scanEpoch += 1
                }
            }
        }
    }

    private func triggerHaptic(_ type: UINotificationFeedbackGenerator.FeedbackType) {
        #if canImport(UIKit)
        let generator = UINotificationFeedbackGenerator()
        generator.notificationOccurred(type)
        #endif
    }
}

#if canImport(UIKit) && !targetEnvironment(simulator)
private struct CameraQRScannerView: UIViewControllerRepresentable {
    let scanEpoch: Int
    let onCodeScanned: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> QRScannerViewController {
        let vc = QRScannerViewController()
        vc.onCodeScanned = onCodeScanned
        return vc
    }

    func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {
        uiViewController.onCodeScanned = onCodeScanned
        uiViewController.resumeIfEpochChanged(scanEpoch)
    }
}

/// Non-isolated `AVCaptureMetadataOutputObjectsDelegate` bridge safe under Swift 6 strict concurrency.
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

/// Thread-safe wrapper running `AVCaptureSession` start/stop off the main thread without capturing `@MainActor` state.
private final class QRScannerCaptureRunner: @unchecked Sendable {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "org.nous.ios.qr.capture", qos: .userInitiated)

    func start() {
        queue.async {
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
    private let captureRunner = QRScannerCaptureRunner()
    private var metadataCoordinator: QRScannerMetadataCoordinator?
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var lastAppliedEpoch: Int = 0
    private var isConfigured = false

    override func viewDidLoad() {
        super.viewDidLoad()
        configureCaptureSessionIfAuthorized()
    }

    private func configureCaptureSessionIfAuthorized() {
        guard !isConfigured,
              AVCaptureDevice.authorizationStatus(for: .video) == .authorized else { return }
        let session = captureRunner.session
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else { return }
        session.addInput(input)

        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)

        let coordinator = QRScannerMetadataCoordinator { [weak self] scannedText in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.captureRunner.stop()
                self.onCodeScanned?(scannedText)
            }
        }
        self.metadataCoordinator = coordinator
        output.setMetadataObjectsDelegate(coordinator, queue: .main)
        output.metadataObjectTypes = [.qr]

        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        self.previewLayer = preview

        isConfigured = true
        captureRunner.start()
    }

    func resumeIfEpochChanged(_ epoch: Int) {
        if !isConfigured {
            configureCaptureSessionIfAuthorized()
        }
        guard epoch != lastAppliedEpoch else { return }
        lastAppliedEpoch = epoch
        metadataCoordinator?.resetLatch()
        if isConfigured {
            captureRunner.start()
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        captureRunner.stop()
    }
}
#endif
