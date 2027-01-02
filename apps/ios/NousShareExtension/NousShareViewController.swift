import ImageIO
import NousCore
import ObjectiveC.runtime
import SwiftUI
import UIKit
import UniformTypeIdentifiers

private struct ExtractedSharePayload: Sendable {
    var sharedText: String?
    var sharedUrl: String?
    var attachments: [NousSharedAttachmentPayload] = []
}

@MainActor
private final class ShareHandoffCompletionGuard {
    private var completion: (() -> Void)?
    private var fallbackTask: Task<Void, Never>?

    init(_ completion: @escaping () -> Void) {
        self.completion = completion
    }

    func armFallback(nanoseconds: UInt64 = 600_000_000) {
        fallbackTask?.cancel()
        fallbackTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: nanoseconds)
            guard !Task.isCancelled else { return }
            self.finishOnce()
        }
    }

    func finishOnce() {
        fallbackTask?.cancel()
        fallbackTask = nil
        guard let completion else { return }
        self.completion = nil
        completion()
    }
}

/// Constructs Objective-C completion blocks and `NSExtensionContext.open` callbacks outside
/// `@MainActor` isolation so Swift 6 never emits `_swift_task_checkIsolatedSwift` traps if
/// UIKit or SpringBoard invokes the completion handler on a background queue.
private enum ShareExtensionURLOpener {
    nonisolated static func makeMainActorFinishHandler(
        _ guardBox: ShareHandoffCompletionGuard
    ) -> @Sendable () -> Void {
        {
            Task { @MainActor in
                guardBox.finishOnce()
            }
        }
    }

    nonisolated static func makeObjCCompletionBlock(
        onFinished: @escaping @Sendable () -> Void
    ) -> @convention(block) (Bool) -> Void {
        { _ in
            onFinished()
        }
    }

    nonisolated static func makeBoolCompletionHandler(
        onFinished: @escaping @Sendable () -> Void
    ) -> @Sendable (Bool) -> Void {
        { _ in
            onFinished()
        }
    }
}

@MainActor
final class NousShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let rootView = NousShareComposerView(
            extensionContext: extensionContext,
            onOpenAndComplete: { [weak self] url in
                guard let self else { return }
                self.openHostApp(url: url) { [weak self] in
                    self?.extensionContext?.completeRequest(returningItems: nil)
                }
            },
            onCancel: { [weak self] in
                self?.extensionContext?.cancelRequest(withError: NSError(domain: "NousShareExtension", code: 0))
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

    /// Hands off `url` to the host app (`NousApp`) and invokes `completion` once handoff
    /// completes (or after a 0.6s safety fallback timer so the extension never hangs).
    ///
    /// Responder-chain safety on iOS 17+:
    /// - Pass 1 prefers `UIApplication` (`openURL:options:completionHandler:` takes `NSDictionary`).
    /// - Pass 2 falls back to `UIScene` (`openURL:options:completionHandler:` takes
    ///   `UIScene.OpenExternalURLOptions`, NOT `NSDictionary`).
    /// - Pass 3 falls back to `extensionContext?.open(_:completionHandler:)`.
    /// - Both `@convention(c)` thunks use an Objective-C `@convention(block)` completion handler.
    private func openHostApp(url: URL, completion: @escaping () -> Void) {
        let modernSelector = NSSelectorFromString("openURL:options:completionHandler:")
        let legacySelector = NSSelectorFromString("openURL:")

        let guardBox = ShareHandoffCompletionGuard(completion)
        guardBox.armFallback(nanoseconds: 600_000_000)

        let onFinished = ShareExtensionURLOpener.makeMainActorFinishHandler(guardBox)
        let completionBlock = ShareExtensionURLOpener.makeObjCCompletionBlock(onFinished: onFinished)

        // Pass 1: Prefer UIApplication responder (expects NSDictionary options).
        var responder: UIResponder? = self
        while let current = responder {
            if current is UIApplication {
                if current.responds(to: modernSelector),
                   let method = class_getInstanceMethod(type(of: current), modernSelector) {
                    typealias AppOpenURLFunc = @convention(c) (
                        AnyObject,
                        Selector,
                        NSURL,
                        NSDictionary,
                        (@convention(block) (Bool) -> Void)?
                    ) -> Void
                    let impl = unsafeBitCast(method_getImplementation(method), to: AppOpenURLFunc.self)
                    impl(current, modernSelector, url as NSURL, NSDictionary(), completionBlock)
                    return
                }
                if current.responds(to: legacySelector) {
                    _ = current.perform(legacySelector, with: url)
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 250_000_000)
                        guardBox.finishOnce()
                    }
                    return
                }
            }
            responder = current.next
        }

        // Pass 2: Fallback to UIScene responder (expects UIScene.OpenExternalURLOptions).
        responder = self
        while let current = responder {
            if current is UIScene,
               current.responds(to: modernSelector),
               let method = class_getInstanceMethod(type(of: current), modernSelector) {
                typealias SceneOpenURLFunc = @convention(c) (
                    AnyObject,
                    Selector,
                    NSURL,
                    UIScene.OpenExternalURLOptions,
                    (@convention(block) (Bool) -> Void)?
                ) -> Void
                let impl = unsafeBitCast(method_getImplementation(method), to: SceneOpenURLFunc.self)
                impl(current, modernSelector, url as NSURL, UIScene.OpenExternalURLOptions(), completionBlock)
                return
            }
            responder = current.next
        }

        // Pass 3: Final fallback to NSExtensionContext.open(_:completionHandler:).
        if let extensionContext {
            let extCompletion = ShareExtensionURLOpener.makeBoolCompletionHandler(onFinished: onFinished)
            extensionContext.open(url, completionHandler: extCompletion)
        } else {
            guardBox.finishOnce()
        }
    }
}

private struct ShareImageThumbnail: Identifiable {
    let id: Int
    let image: UIImage
}

private struct NousShareComposerView: View {
    let extensionContext: NSExtensionContext?
    let onOpenAndComplete: (URL) -> Void
    let onCancel: () -> Void

    @State private var noteText: String = ""
    @State private var payload = ExtractedSharePayload()
    @State private var normalizedPost = NormalizedSharedPost(platform: .web, title: "")
    @State private var selectedAction: QuickForwardAction
    @State private var isLoading = true
    @State private var isSubmitting = false
    @State private var thumbnails: [ShareImageThumbnail] = []

    private let isChinese: Bool

    init(
        extensionContext: NSExtensionContext?,
        onOpenAndComplete: @escaping (URL) -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.extensionContext = extensionContext
        self.onOpenAndComplete = onOpenAndComplete
        self.onCancel = onCancel
        self.isChinese = Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true
        let mirroredPrefs = QuickForwardPreferencesStore.loadMirroredOrDefault()
        let initialAction = QuickForwardAction.primaryChipActions.contains(mirroredPrefs.defaultAction)
            ? mirroredPrefs.defaultAction
            : .quickSummary
        self._selectedAction = State(initialValue: initialAction)
    }

    private func t(_ en: String, _ zh: String) -> String {
        isChinese ? zh : en
    }

    private var fileAttachments: [NousSharedAttachmentPayload] {
        payload.attachments.filter { !$0.mimeType.hasPrefix("image/") }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if isLoading {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text(t("Preparing shared content…", "正在解析分享内容…"))
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    } else {
                        // 1. Cleaned Post Preview Card with Platform Badge & Thumbnails
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 6) {
                                Label(
                                    normalizedPost.platform.badgeLabel(isChinese: isChinese),
                                    systemImage: normalizedPost.platform.sfSymbolName
                                )
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Color.accentColor)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Color.accentColor.opacity(0.12), in: Capsule())

                                if !payload.attachments.isEmpty {
                                    Text(t("\(payload.attachments.count) attachment(s)", "\(payload.attachments.count) 个附件"))
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                            }

                            if !normalizedPost.title.isEmpty {
                                Text(normalizedPost.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(2)
                            }

                            if let cleanUrl = normalizedPost.canonicalURL, !cleanUrl.isEmpty {
                                Label(cleanUrl, systemImage: "link")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            } else if let snippet = normalizedPost.snippet, !snippet.isEmpty {
                                Text(snippet)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(3)
                            } else if normalizedPost.title.isEmpty && payload.attachments.isEmpty {
                                Text(t("Ready to forward a quick note into Nous.", "可直接输入备注并发送至 Nous。"))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }

                            if !thumbnails.isEmpty {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 8) {
                                        ForEach(thumbnails) { thumb in
                                            Image(uiImage: thumb.image)
                                                .resizable()
                                                .scaledToFill()
                                                .frame(width: 68, height: 68)
                                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                        }
                                    }
                                }
                                .padding(.top, 2)
                            }

                            if !fileAttachments.isEmpty {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(Array(fileAttachments.enumerated()), id: \.offset) { _, file in
                                        Label(file.filename, systemImage: file.mimeType == "application/pdf" ? "doc.richtext" : "doc.text")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                }
                            }
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))

                        // 2. Four One-Tap Action Chips
                        VStack(alignment: .leading, spacing: 8) {
                            Text(t("Quick Action", "处理动作"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)

                            LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                                ForEach(QuickForwardAction.primaryChipActions) { action in
                                    let isSelected = selectedAction == action
                                    Button {
                                        selectedAction = action
                                    } label: {
                                        HStack(spacing: 6) {
                                            Text(action.badgeEmoji)
                                                .font(.subheadline)
                                            Text(action.shortLabel(isChinese: isChinese))
                                                .font(.subheadline.weight(.semibold))
                                                .lineLimit(1)
                                            Spacer(minLength: 0)
                                            if isSelected {
                                                Image(systemName: "checkmark.circle.fill")
                                                    .font(.caption)
                                            }
                                        }
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 10)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .contentShape(Rectangle())
                                        .foregroundStyle(isSelected ? Color.white : Color.primary)
                                        .background(
                                            isSelected ? Color.accentColor : Color(.secondarySystemGroupedBackground),
                                            in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                                        )
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }

                        // 3. Optional 1-Line Note Field
                        VStack(alignment: .leading, spacing: 6) {
                            Text(t("Optional Note", "附言（可选）"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            TextField(t("Add a 1-line angle or question…", "补充一句关注点或提问…"), text: $noteText)
                                .font(.subheadline)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                        }

                        // 4. Primary One-Tap Send + Secondary Edit in Nous
                        VStack(spacing: 10) {
                            Button {
                                handoffToNousApp(autoSend: true)
                            } label: {
                                HStack(spacing: 6) {
                                    if isSubmitting {
                                        ProgressView()
                                            .tint(.white)
                                    } else {
                                        Image(systemName: "paperplane.fill")
                                            .font(.subheadline.weight(.semibold))
                                    }
                                    Text(t("Send", "一键发送"))
                                        .font(.subheadline.weight(.semibold))
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 12)
                                .contentShape(Rectangle())
                                .foregroundStyle(.white)
                                .background(Color.accentColor, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .disabled(isSubmitting)
                            .opacity(isSubmitting ? 0.65 : 1.0)

                            Button {
                                handoffToNousApp(autoSend: false)
                            } label: {
                                Text(t("Edit in Nous", "在 Nous 中编辑"))
                                    .font(.subheadline.weight(.medium))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 10)
                                    .contentShape(Rectangle())
                                    .foregroundStyle(Color.accentColor)
                                    .background(Color.accentColor.opacity(0.1), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .disabled(isSubmitting)
                            .opacity(isSubmitting ? 0.65 : 1.0)
                        }
                        .padding(.top, 2)
                    }
                }
                .padding(16)
            }
            .background(Color(.systemGroupedBackground))
            .navigationTitle(t("Forward to Nous", "转发至 Nous"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(t("Cancel", "取消"), action: onCancel)
                        .disabled(isSubmitting)
                }
            }
            .task {
                let snapshots: [ShareExtensionInputItemSnapshot] = ((extensionContext?.inputItems as? [NSExtensionItem]) ?? []).map { item in
                    let attrText = item.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines)
                    let providers = (item.attachments ?? []).map { SendableShareItemProviderBox(provider: $0) }
                    return ShareExtensionInputItemSnapshot(
                        attributedText: (attrText?.isEmpty == false) ? attrText : nil,
                        providers: providers
                    )
                }
                let extracted = await ShareExtensionItemLoader.extractItems(from: snapshots)
                payload = extracted
                normalizedPost = SharedPostNormalizer.normalize(
                    rawURL: extracted.sharedUrl,
                    rawText: extracted.sharedText
                )
                thumbnails = extracted.attachments
                    .filter { $0.mimeType.hasPrefix("image/") }
                    .enumerated()
                    .compactMap { idx, att in
                        UIImage(data: att.data).map { ShareImageThumbnail(id: idx, image: $0) }
                    }
                isLoading = false
            }
        }
    }

    private func handoffToNousApp(autoSend: Bool) {
        guard !isSubmitting else { return }
        isSubmitting = true

        let trimmedNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        let handoffId = UUID().uuidString
        let item = NousSharedInboxItem(
            id: handoffId,
            text: payload.sharedText,
            url: normalizedPost.canonicalURL ?? payload.sharedUrl,
            note: trimmedNote.isEmpty ? nil : trimmedNote,
            actionRaw: selectedAction.rawValue,
            autoSend: autoSend
        )
        _ = NousSharedContainerStore.enqueueSharedItem(item, attachments: payload.attachments)

        let deepLink = NousDeepLink.shareURL(
            text: payload.sharedText,
            url: normalizedPost.canonicalURL ?? payload.sharedUrl,
            note: trimmedNote.isEmpty ? nil : trimmedNote,
            handoffId: handoffId,
            action: selectedAction,
            autoSend: autoSend
        )
        onOpenAndComplete(deepLink)
    }
}

private struct SendableShareItemProviderBox: @unchecked Sendable {
    let provider: NSItemProvider
}

private struct ShareExtensionInputItemSnapshot: Sendable {
    let attributedText: String?
    let providers: [SendableShareItemProviderBox]
}

/// Executes outside `@MainActor` isolation because `NSItemProvider.loadItem(forTypeIdentifier:options:completionHandler:)`
/// invokes its Objective-C completion handler on a background XPC dispatch queue. Keeping these helpers inside
/// `@MainActor`-isolated `NousShareComposerView` causes Swift 6 to emit `_swift_task_checkIsolatedSwift` and trap.
private enum ShareExtensionItemLoader {
    nonisolated static func extractItems(from inputItems: [ShareExtensionInputItemSnapshot]) async -> ExtractedSharePayload {
        var result = ExtractedSharePayload()

        var imageCount = 0
        var fileCount = 0
        let maxImages = 9
        let maxFiles = 3

        for item in inputItems {
            if let attrText = item.attributedText, !attrText.isEmpty, result.sharedText == nil {
                result.sharedText = attrText
            }
            for box in item.providers {
                let provider = box.provider
                if result.sharedUrl == nil && provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                    if let url = await loadURL(from: box) {
                        if url.isFileURL {
                            if fileCount < maxFiles,
                               let filePayload = loadFileAttachment(from: url, index: fileCount + 1) {
                                result.attachments.append(filePayload)
                                fileCount += 1
                            }
                        } else {
                            result.sharedUrl = url.absoluteString
                        }
                    }
                }
                if result.sharedText == nil && provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                    if let text = await loadText(from: box) {
                        result.sharedText = text
                    }
                }
                if imageCount < maxImages && provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                    if let imageBytes = await loadDownsampledImageData(from: box) {
                        imageCount += 1
                        result.attachments.append(NousSharedAttachmentPayload(
                            data: imageBytes,
                            filename: "shared-\(Int(Date().timeIntervalSince1970))-\(imageCount).jpg",
                            mimeType: "image/jpeg"
                        ))
                    }
                    continue
                }
                if fileCount < maxFiles && provider.hasItemConformingToTypeIdentifier(UTType.pdf.identifier) {
                    if let filePayload = await loadFileFromProvider(box, typeIdentifier: UTType.pdf.identifier, defaultMime: "application/pdf", defaultExt: "pdf", index: fileCount + 1) {
                        result.attachments.append(filePayload)
                        fileCount += 1
                    }
                    continue
                }
                if fileCount < maxFiles && provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                    if let fileURL = await loadURL(from: box, typeIdentifier: UTType.fileURL.identifier),
                       fileURL.isFileURL,
                       let filePayload = loadFileAttachment(from: fileURL, index: fileCount + 1) {
                        result.attachments.append(filePayload)
                        fileCount += 1
                    }
                }
            }
        }
        return result
    }

    nonisolated private static func loadURL(
        from box: SendableShareItemProviderBox,
        typeIdentifier: String = UTType.url.identifier
    ) async -> URL? {
        await withCheckedContinuation { continuation in
            box.provider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, _ in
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

    nonisolated private static func loadText(from box: SendableShareItemProviderBox) async -> String? {
        await withCheckedContinuation { continuation in
            box.provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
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

    nonisolated private static func loadFileFromProvider(
        _ box: SendableShareItemProviderBox,
        typeIdentifier: String,
        defaultMime: String,
        defaultExt: String,
        index: Int
    ) async -> NousSharedAttachmentPayload? {
        await withCheckedContinuation { continuation in
            box.provider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, _ in
                let maxFileBytes = 12 * 1024 * 1024
                if let url = item as? URL,
                   let data = try? Data(contentsOf: url),
                   !data.isEmpty, data.count <= maxFileBytes {
                    let filename = url.lastPathComponent.isEmpty ? "file-\(index).\(defaultExt)" : url.lastPathComponent
                    continuation.resume(returning: NousSharedAttachmentPayload(
                        data: data,
                        filename: filename,
                        mimeType: defaultMime
                    ))
                } else if let data = item as? Data, !data.isEmpty, data.count <= maxFileBytes {
                    continuation.resume(returning: NousSharedAttachmentPayload(
                        data: data,
                        filename: "file-\(index).\(defaultExt)",
                        mimeType: defaultMime
                    ))
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    nonisolated private static func loadFileAttachment(from url: URL, index: Int) -> NousSharedAttachmentPayload? {
        let maxFileBytes = 12 * 1024 * 1024
        let ext = url.pathExtension.lowercased()
        let mime: String
        switch ext {
        case "pdf": mime = "application/pdf"
        case "md", "markdown": mime = "text/markdown"
        case "txt", "log", "json", "csv": mime = "text/plain"
        default: return nil
        }
        guard let data = try? Data(contentsOf: url), !data.isEmpty, data.count <= maxFileBytes else {
            return nil
        }
        let filename = url.lastPathComponent.isEmpty ? "shared-\(index).\(ext)" : url.lastPathComponent
        return NousSharedAttachmentPayload(data: data, filename: filename, mimeType: mime)
    }

    nonisolated private static func loadDownsampledImageData(from box: SendableShareItemProviderBox) async -> Data? {
        await withCheckedContinuation { continuation in
            box.provider.loadItem(forTypeIdentifier: UTType.image.identifier, options: nil) { item, _ in
                let rawData: Data?
                if let url = item as? URL {
                    // Use CGImageSourceCreateWithURL directly to avoid decoding full multi-MB images into RAM.
                    if let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                       let jpeg = downsampleImageSource(source, maxPixelSize: 1400) {
                        continuation.resume(returning: jpeg)
                        return
                    }
                    rawData = try? Data(contentsOf: url)
                } else if let img = item as? UIImage {
                    rawData = img.jpegData(compressionQuality: 0.78)
                } else if let data = item as? Data {
                    rawData = data
                } else {
                    rawData = nil
                }
                guard let rawData, !rawData.isEmpty else {
                    continuation.resume(returning: nil)
                    return
                }
                if let source = CGImageSourceCreateWithData(rawData as CFData, nil),
                   let jpeg = downsampleImageSource(source, maxPixelSize: 1400) {
                    continuation.resume(returning: jpeg)
                } else {
                    continuation.resume(returning: rawData)
                }
            }
        }
    }

    nonisolated private static func downsampleImageSource(_ source: CGImageSource, maxPixelSize: Int) -> Data? {
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary) else {
            return nil
        }
        return UIImage(cgImage: cg).jpegData(compressionQuality: 0.78)
    }
}
