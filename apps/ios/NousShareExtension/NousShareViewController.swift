import ImageIO
import NousCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers

private struct ExtractedSharePayload: Sendable {
    var sharedText: String?
    var sharedUrl: String?
    var imageData: Data?
    var imageFilename: String?
    var imageMimeType: String?
}

@MainActor
final class NousShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let rootView = NousShareComposerView(
            extensionContext: extensionContext,
            onOpenURL: { [weak self] url in
                self?.openHostApp(url: url)
            },
            onCancel: { [weak self] in
                self?.extensionContext?.cancelRequest(withError: NSError(domain: "NousShareExtension", code: 0))
            },
            onComplete: { [weak self] in
                self?.extensionContext?.completeRequest(returningItems: nil)
            }
        )

        let hosting = UIHostingController(rootView: rootView)
        addChild(hosting)
        hosting.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(hosting.view)
        NSLayoutConstraint.activate([
            hosting.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            hosting.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            hosting.view.topAnchor.constraint(equalTo: view.topAnchor),
            hosting.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        hosting.didMove(toParent: self)
    }

    private func openHostApp(url: URL) {
        var responder: UIResponder? = self
        let openSelector = sel_registerName("openURL:")
        while let current = responder {
            if current.responds(to: openSelector) {
                _ = current.perform(openSelector, with: url)
                return
            }
            responder = current.next
        }
        extensionContext?.open(url, completionHandler: nil)
    }
}

private struct NousShareComposerView: View {
    let extensionContext: NSExtensionContext?
    let onOpenURL: (URL) -> Void
    let onCancel: () -> Void
    let onComplete: () -> Void

    @State private var noteText: String = ""
    @State private var payload = ExtractedSharePayload()
    @State private var isLoading = true
    @State private var previewImage: UIImage? = nil

    private let quickPromptChips: [String] = [
        "Summarize this",
        "Review & find issues",
        "Explain how this works",
        "Extract action items",
    ]

    var body: some View {
        NavigationStack {
            Form {
                if isLoading {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Preparing shared content…")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                    }
                } else {
                    Section("Shared Content") {
                        if let url = payload.sharedUrl, !url.isEmpty {
                            Label(url, systemImage: "link")
                                .font(.caption)
                                .lineLimit(2)
                        }
                        if let text = payload.sharedText, !text.isEmpty, text != payload.sharedUrl {
                            Text(text)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(4)
                        }
                        if let img = previewImage {
                            Image(uiImage: img)
                                .resizable()
                                .scaledToFit()
                                .frame(maxHeight: 150)
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                        if payload.sharedUrl == nil && payload.sharedText == nil && previewImage == nil {
                            Text("Ready to hand off a quick prompt into Nous.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }

                    Section("Quick Note for Nous") {
                        TextField("Add instruction (optional)…", text: $noteText, axis: .vertical)
                            .lineLimit(2...5)
                            .font(.subheadline)

                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(quickPromptChips, id: \.self) { chip in
                                    Button {
                                        noteText = chip
                                    } label: {
                                        Text(chip)
                                            .font(.caption2.weight(.semibold))
                                            .padding(.horizontal, 9)
                                            .padding(.vertical, 5)
                                            .background(Color.blue.opacity(0.12), in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
            }
            .navigationTitle("Send to Nous")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel", action: onCancel)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Open in Nous") {
                        handoffToNousApp()
                    }
                    .fontWeight(.semibold)
                    .disabled(isLoading)
                }
            }
            .task {
                let extracted = await Self.extractItems(from: extensionContext)
                payload = extracted
                if let imgData = extracted.imageData {
                    previewImage = UIImage(data: imgData)
                }
                isLoading = false
            }
        }
    }

    private func handoffToNousApp() {
        let trimmedNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        let handoffId = UUID().uuidString
        let item = NousSharedInboxItem(
            id: handoffId,
            text: payload.sharedText,
            url: payload.sharedUrl,
            note: trimmedNote.isEmpty ? nil : trimmedNote,
            imageFilename: payload.imageFilename,
            imageMimeType: payload.imageMimeType
        )
        _ = NousSharedContainerStore.enqueueSharedItem(item, imageData: payload.imageData)

        let deepLink = NousDeepLink.shareURL(
            text: payload.sharedText,
            url: payload.sharedUrl,
            note: trimmedNote.isEmpty ? nil : trimmedNote,
            handoffId: handoffId
        )
        onOpenURL(deepLink)
        onComplete()
    }

    private static func extractItems(from context: NSExtensionContext?) async -> ExtractedSharePayload {
        var result = ExtractedSharePayload()
        guard let inputItems = context?.inputItems as? [NSExtensionItem] else {
            return result
        }

        for item in inputItems {
            guard let attachments = item.attachments else { continue }
            for provider in attachments {
                if result.sharedUrl == nil && provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                    if let url = await loadURL(from: provider) {
                        result.sharedUrl = url.absoluteString
                    }
                }
                if result.sharedText == nil && provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                    if let text = await loadText(from: provider) {
                        result.sharedText = text
                    }
                }
                if result.imageData == nil && provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                    if let imageBytes = await loadDownsampledImageData(from: provider) {
                        result.imageData = imageBytes
                        result.imageMimeType = "image/jpeg"
                        result.imageFilename = "shared-\(Int(Date().timeIntervalSince1970)).jpg"
                    }
                }
            }
        }
        return result
    }

    private static func loadURL(from provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
                if let url = item as? URL {
                    continuation.resume(returning: url)
                } else if let str = item as? String, let url = URL(string: str) {
                    continuation.resume(returning: url)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    private static func loadText(from provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
                if let str = item as? String {
                    continuation.resume(returning: str)
                } else if let attr = item as? NSAttributedString {
                    continuation.resume(returning: attr.string)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    private static func loadDownsampledImageData(from provider: NSItemProvider) async -> Data? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.image.identifier, options: nil) { item, _ in
                let rawData: Data?
                if let url = item as? URL {
                    rawData = try? Data(contentsOf: url)
                } else if let img = item as? UIImage {
                    rawData = img.jpegData(compressionQuality: 0.8)
                } else if let data = item as? Data {
                    rawData = data
                } else {
                    rawData = nil
                }
                guard let rawData, !rawData.isEmpty else {
                    continuation.resume(returning: nil)
                    return
                }
                // Downsample via ImageIO to stay well below iOS Share Extension memory ceiling (~120MB).
                guard let source = CGImageSourceCreateWithData(rawData as CFData, nil) else {
                    continuation.resume(returning: rawData)
                    return
                }
                let opts: [CFString: Any] = [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceThumbnailMaxPixelSize: 1600,
                    kCGImageSourceShouldCacheImmediately: true,
                ]
                if let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary),
                   let jpeg = UIImage(cgImage: cg).jpegData(compressionQuality: 0.8) {
                    continuation.resume(returning: jpeg)
                } else {
                    continuation.resume(returning: rawData)
                }
            }
        }
    }
}
