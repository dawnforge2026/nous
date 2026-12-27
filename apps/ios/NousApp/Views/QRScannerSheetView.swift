import AVFoundation
import NousCore
import SwiftUI

struct QRScannerSheetView: View {
    @Bindable var store: MultiHubStore
    @Environment(\.dismiss) private var dismiss

    @State private var manualJson: String = ""
    @State private var deviceLabel: String = "Nous iPhone"
    @State private var isPairing = false
    @State private var errorMessage: String? = nil

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                #if !targetEnvironment(simulator)
                CameraQRScannerView { scanned in
                    manualJson = scanned
                    Task { await completePairing(json: scanned) }
                }
                .frame(height: 240)
                .clipShape(RoundedRectangle(cornerRadius: 16))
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
                            Text("Simulator Mode · Paste Pairing QR JSON below")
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

                    Section("Pairing QR JSON Payload") {
                        TextEditor(text: $manualJson)
                            .font(.caption.monospaced())
                            .frame(minHeight: 110)
                    }

                    if let errorMessage {
                        Section {
                            Text(errorMessage)
                                .font(.caption)
                                .foregroundStyle(.red)
                        }
                    }

                    Section {
                        Button {
                            Task { await completePairing(json: manualJson) }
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
                        .disabled(isPairing || manualJson.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .navigationTitle("Pair Nous Hub")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
    }

    private func completePairing(json: String) async {
        guard !isPairing else { return }
        isPairing = true
        errorMessage = nil
        defer { isPairing = false }
        do {
            _ = try await store.pairHub(from: json, deviceLabel: deviceLabel)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

#if canImport(UIKit) && !targetEnvironment(simulator)
private struct CameraQRScannerView: UIViewControllerRepresentable {
    let onCodeScanned: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> QRScannerViewController {
        let vc = QRScannerViewController()
        vc.onCodeScanned = onCodeScanned
        return vc
    }

    func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {}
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

    override func viewDidLoad() {
        super.viewDidLoad()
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

        captureRunner.start()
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
