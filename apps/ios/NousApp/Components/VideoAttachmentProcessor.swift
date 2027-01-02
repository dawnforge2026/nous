import AVFoundation
import CoreGraphics
import CoreMedia
import Foundation
import ImageIO
import NousCore
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Memory-Safe PhotosPicker Video Transferable

/// Streams a picked Photos library video directly to a scoped temporary file via `FileRepresentation`
/// instead of loading large raw `.mov` files wholly into RAM.
struct PickedMovieTransferable: Transferable, Sendable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { movie in
            SentTransferredFile(movie.url)
        } importing: { received in
            let tempDir = VideoAttachmentProcessor.scopedTempDirectory()
            let rawExt = received.file.pathExtension.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let ext = rawExt.isEmpty ? "mov" : rawExt
            let dest = tempDir.appendingPathComponent("picked-\(UUID().uuidString).\(ext)")
            if FileManager.default.fileExists(atPath: dest.path) {
                try? FileManager.default.removeItem(at: dest)
            }
            try FileManager.default.copyItem(at: received.file, to: dest)
            return PickedMovieTransferable(url: dest)
        }
    }
}

// MARK: - Prepared Video Attachment & Errors

struct PreparedVideoAttachment: Sendable {
    let fileURL: URL
    let mimeType: String
    let filename: String
    let byteSize: Int
    let durationSeconds: Double
    let thumbnailData: Data?
    let didTranscode: Bool

    #if canImport(UIKit)
    var thumbnailImage: UIImage? {
        thumbnailData.flatMap { UIImage(data: $0) }
    }
    #endif
}

enum VideoPreparationError: Error, LocalizedError, Sendable {
    case unreadableVideo
    case exportSessionUnavailable
    case exportFailed(String)
    case exceedsMaxUploadSize(actualBytes: Int, limitBytes: Int)
    case cancelled

    var errorDescription: String? {
        switch self {
        case .unreadableVideo:
            return "Unable to read the selected video file."
        case .exportSessionUnavailable:
            return "Video compression is unavailable for this format."
        case .exportFailed(let detail):
            return "Failed to prepare video: \(detail)"
        case .exceedsMaxUploadSize(let actualBytes, let limitBytes):
            let actualStr = ByteCountFormatter.string(fromByteCount: Int64(actualBytes), countStyle: .file)
            let limitStr = ByteCountFormatter.string(fromByteCount: Int64(limitBytes), countStyle: .file)
            return "Video is \(actualStr) after 720p compression (limit \(limitStr)). Please trim the video to a shorter clip and try again."
        case .cancelled:
            return "Video preparation cancelled."
        }
    }

    @MainActor
    var localizedBannerMessage: String {
        switch self {
        case .unreadableVideo:
            return L10n.t(
                "Unable to read the selected video file.",
                "无法读取所选视频文件。"
            )
        case .exportSessionUnavailable:
            return L10n.t(
                "Video compression is unavailable for this format.",
                "当前视频格式暂不支持端侧转码压缩。"
            )
        case .exportFailed(let detail):
            return L10n.t(
                "Failed to prepare video: \(detail)",
                "视频压缩处理失败：\(detail)"
            )
        case .exceedsMaxUploadSize(let actualBytes, let limitBytes):
            let actualStr = ByteCountFormatter.string(fromByteCount: Int64(actualBytes), countStyle: .file)
            let limitStr = ByteCountFormatter.string(fromByteCount: Int64(limitBytes), countStyle: .file)
            return L10n.t(
                "Video is \(actualStr) after 720p compression (limit \(limitStr)). Please trim the video to a shorter clip and try again.",
                "视频经 720p 压缩后仍为 \(actualStr)（上限 \(limitStr)），请适当裁剪视频时长后重试。"
            )
        case .cancelled:
            return L10n.t("Video preparation cancelled.", "已取消视频处理。")
        }
    }
}

private final class ExportSessionCancelBox: @unchecked Sendable {
    let session: AVAssetExportSession
    init(_ session: AVAssetExportSession) {
        self.session = session
    }
}

// MARK: - On-Device 720p H.264 MP4 Video Processor

enum VideoAttachmentProcessor {
    private static let tempFolderName = "nous-video-attachments"

    static func scopedTempDirectory() -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent(tempFolderName, isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    static func cleanupTempFile(_ url: URL?) {
        guard let url else { return }
        let tempRoot = scopedTempDirectory().standardizedFileURL.path
        let targetPath = url.standardizedFileURL.path
        guard targetPath.hasPrefix(tempRoot) else { return }
        try? FileManager.default.removeItem(at: url)
    }

    /// Returns `true` when the `PhotosPickerItem` represents a video/movie asset.
    static func isVideoPickerItem(_ item: PhotosPickerItem) -> Bool {
        let types = item.supportedContentTypes
        if types.contains(where: {
            $0.conforms(to: .movie)
                || $0.conforms(to: .video)
                || $0.conforms(to: .mpeg4Movie)
                || $0.conforms(to: .quickTimeMovie)
        }) {
            return true
        }
        return false
    }

    /// Returns `true` when a file URL's extension or MIME type represents a video file.
    static func isVideoFileURL(_ url: URL, mimeType: String? = nil) -> Bool {
        if let mime = mimeType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           mime.hasPrefix("video/") {
            return true
        }
        if let utType = UTType(filenameExtension: url.pathExtension),
           utType.conforms(to: .movie) || utType.conforms(to: .video) {
            return true
        }
        return ArtifactRef.supportedVideoExtensions.contains(url.pathExtension.lowercased())
    }

    /// Prepares a picked or imported video for Hub upload:
    /// - Inspects duration, natural display dimensions, and byte size via `AVURLAsset`.
    /// - Fast-paths already-compliant `<=720p` & `<=45 MiB` `.mp4` files without re-encoding.
    /// - Otherwise transcodes to 720p H.264 `.mp4` (`AVAssetExportPreset1280x720`, `shouldOptimizeForNetworkUse = true`).
    /// - Enforces client-side `<= 50 MiB` guard before upload.
    /// - Extracts a crisp orientation-corrected first-frame JPEG thumbnail via `AVAssetImageGenerator`.
    static func prepareVideo(
        from sourceURL: URL,
        originalFilename: String? = nil,
        ownsSourceFile: Bool
    ) async throws -> PreparedVideoAttachment {
        let fileManager = FileManager.default
        guard fileManager.fileExists(atPath: sourceURL.path) else {
            throw VideoPreparationError.unreadableVideo
        }

        var keepSourceFile = false
        defer {
            if ownsSourceFile && !keepSourceFile {
                cleanupTempFile(sourceURL)
            }
        }

        let asset = AVURLAsset(url: sourceURL)
        let durationTime = try await asset.load(.duration)
        let durationSeconds = durationTime.isNumeric ? max(0, CMTimeGetSeconds(durationTime)) : 0

        let videoTracks = try await asset.loadTracks(withMediaType: .video)
        guard let track = videoTracks.first else {
            throw VideoPreparationError.unreadableVideo
        }

        let naturalSize = try await track.load(.naturalSize)
        let preferredTransform = try await track.load(.preferredTransform)
        let transformed = naturalSize.applying(preferredTransform)
        let displayWidth = abs(Double(transformed.width))
        let displayHeight = abs(Double(transformed.height))

        let resourceValues = try? sourceURL.resourceValues(forKeys: [.fileSizeKey])
        let sourceByteSize = resourceValues?.fileSize
            ?? ((try? fileManager.attributesOfItem(atPath: sourceURL.path)[.size] as? NSNumber)?.intValue ?? 0)
        guard sourceByteSize > 0 else {
            throw VideoPreparationError.unreadableVideo
        }

        let ext = sourceURL.pathExtension.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let detectedMime = UTType(filenameExtension: ext)?.preferredMIMEType

        let descriptor = VideoUploadPolicy.VideoAssetDescriptor(
            mimeType: detectedMime,
            fileExtension: ext.isEmpty ? nil : ext,
            width: displayWidth,
            height: displayHeight,
            byteSize: sourceByteSize,
            durationSeconds: durationSeconds
        )

        let decision = VideoUploadPolicy.evaluatePreparation(descriptor)
        let cleanBaseName = normalizedStem(
            from: originalFilename ?? sourceURL.lastPathComponent,
            fallback: "video-\(Int(Date().timeIntervalSince1970))"
        )

        let finalURL: URL
        let finalByteSize: Int
        let didTranscode: Bool

        switch decision {
        case .passthrough:
            if ownsSourceFile {
                finalURL = sourceURL
                keepSourceFile = true
            } else {
                let copyURL = scopedTempDirectory()
                    .appendingPathComponent("passthrough-\(UUID().uuidString).mp4")
                try fileManager.copyItem(at: sourceURL, to: copyURL)
                finalURL = copyURL
            }
            finalByteSize = sourceByteSize
            didTranscode = false

        case .transcodeTo720pH264:
            let exportedURL = scopedTempDirectory()
                .appendingPathComponent("export720p-\(UUID().uuidString).mp4")
            if fileManager.fileExists(atPath: exportedURL.path) {
                try? fileManager.removeItem(at: exportedURL)
            }

            try await exportTo720pMP4(asset: asset, outputURL: exportedURL)

            let exportedSize = (try? exportedURL.resourceValues(forKeys: [.fileSizeKey]).fileSize)
                ?? ((try? fileManager.attributesOfItem(atPath: exportedURL.path)[.size] as? NSNumber)?.intValue ?? 0)
            guard exportedSize > 0 else {
                cleanupTempFile(exportedURL)
                throw VideoPreparationError.exportFailed("Empty exported file")
            }

            finalURL = exportedURL
            finalByteSize = exportedSize
            didTranscode = true
        }

        switch VideoUploadPolicy.validateFinalUploadSize(byteCount: finalByteSize) {
        case .accepted:
            break
        case .exceedsMaxSize(let actualBytes, let limitBytes):
            cleanupTempFile(finalURL)
            keepSourceFile = false
            throw VideoPreparationError.exceedsMaxUploadSize(actualBytes: actualBytes, limitBytes: limitBytes)
        }

        let finalAsset = AVURLAsset(url: finalURL)
        let thumbnailData = await generateFirstFrameThumbnailJPEG(asset: finalAsset)

        return PreparedVideoAttachment(
            fileURL: finalURL,
            mimeType: "video/mp4",
            filename: "\(cleanBaseName).mp4",
            byteSize: finalByteSize,
            durationSeconds: durationSeconds,
            thumbnailData: thumbnailData,
            didTranscode: didTranscode
        )
    }

    private static func exportTo720pMP4(asset: AVURLAsset, outputURL: URL) async throws {
        guard let exportSession = AVAssetExportSession(
            asset: asset,
            presetName: AVAssetExportPreset1280x720
        ) ?? AVAssetExportSession(
            asset: asset,
            presetName: AVAssetExportPresetMediumQuality
        ) else {
            throw VideoPreparationError.exportSessionUnavailable
        }

        exportSession.shouldOptimizeForNetworkUse = true

        if #available(iOS 18.0, *) {
            do {
                try await exportSession.export(to: outputURL, as: .mp4)
            } catch is CancellationError {
                cleanupTempFile(outputURL)
                throw VideoPreparationError.cancelled
            } catch {
                cleanupTempFile(outputURL)
                throw VideoPreparationError.exportFailed(error.localizedDescription)
            }
        } else {
            exportSession.outputURL = outputURL
            exportSession.outputFileType = .mp4
            let cancelBox = ExportSessionCancelBox(exportSession)
            await withTaskCancellationHandler {
                await exportSession.export()
            } onCancel: {
                cancelBox.session.cancelExport()
            }
            if Task.isCancelled || exportSession.status == .cancelled {
                cleanupTempFile(outputURL)
                throw VideoPreparationError.cancelled
            }
            guard exportSession.status == .completed else {
                cleanupTempFile(outputURL)
                throw VideoPreparationError.exportFailed(
                    exportSession.error?.localizedDescription ?? "Export status \(exportSession.status.rawValue)"
                )
            }
        }
    }

    static func generateFirstFrameThumbnailJPEG(asset: AVAsset, maxPixelSize: CGFloat = 336) async -> Data? {
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: maxPixelSize, height: maxPixelSize)

        let cgImage: CGImage?
        if let first = try? await generator.image(at: .zero).image {
            cgImage = first
        } else if let slightlyLater = try? await generator.image(at: CMTime(seconds: 0.1, preferredTimescale: 600)).image {
            cgImage = slightlyLater
        } else {
            cgImage = nil
        }

        guard let cgImage else { return nil }
        return encodeCGImageToJPEG(cgImage, quality: 0.72)
    }

    private static func encodeCGImageToJPEG(_ cgImage: CGImage, quality: CGFloat) -> Data? {
        #if canImport(UIKit)
        return UIImage(cgImage: cgImage).jpegData(compressionQuality: quality)
        #else
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
            return nil
        }
        let props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
        CGImageDestinationAddImage(dest, cgImage, props as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
        #endif
    }

    private static func normalizedStem(from rawName: String, fallback: String) -> String {
        let last = (rawName.trimmingCharacters(in: .whitespacesAndNewlines) as NSString).lastPathComponent
        let stem = (last as NSString).deletingPathExtension
        let cleaned = stem
            .replacingOccurrences(of: #"[^A-Za-z0-9._\-\u{4E00}-\u{9FFF}]+"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: ".-_ "))
        if cleaned.isEmpty { return fallback }
        return String(cleaned.prefix(48))
    }
}
