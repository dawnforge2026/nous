import Foundation

// MARK: - Artifact Partitioning (Images / Videos / Generic Files)

public struct PartitionedArtifacts: Equatable, Sendable {
    public let images: [ArtifactRef]
    public let videos: [ArtifactRef]
    public let files: [ArtifactRef]

    public init(
        images: [ArtifactRef] = [],
        videos: [ArtifactRef] = [],
        files: [ArtifactRef] = []
    ) {
        self.images = images
        self.videos = videos
        self.files = files
    }

    public var isEmpty: Bool {
        images.isEmpty && videos.isEmpty && files.isEmpty
    }
}

public extension Array where Element == ArtifactRef {
    /// Partitions artifacts into disjoint image, video, and generic file buckets
    /// while preserving original relative ordering within each bucket.
    func partitioned() -> PartitionedArtifacts {
        var images: [ArtifactRef] = []
        var videos: [ArtifactRef] = []
        var files: [ArtifactRef] = []
        for artifact in self {
            if artifact.isImage {
                images.append(artifact)
            } else if artifact.isVideo {
                videos.append(artifact)
            } else {
                files.append(artifact)
            }
        }
        return PartitionedArtifacts(images: images, videos: videos, files: files)
    }
}

// MARK: - Video Preparation & Size Guard Policy (Pure Foundation / Unit-Testable)

public enum VideoUploadPolicy {
    /// Hub server-side artifact upload limit (`MAX_ARTIFACT_UPLOAD_BYTES = 50 MiB`).
    public static let maxUploadBytes: Int = 50 * 1024 * 1024
    /// Maximum byte size eligible for direct `.mp4` pass-through without re-encoding.
    public static let passthroughMaxBytes: Int = 45 * 1024 * 1024
    /// Maximum width or height (in pixels, post-preferredTransform) eligible for 720p pass-through.
    public static let passthroughMaxDimension: Double = 1280

    public struct VideoAssetDescriptor: Equatable, Sendable {
        public let mimeType: String?
        public let fileExtension: String?
        public let width: Double
        public let height: Double
        public let byteSize: Int
        public let durationSeconds: Double

        public init(
            mimeType: String? = nil,
            fileExtension: String? = nil,
            width: Double,
            height: Double,
            byteSize: Int,
            durationSeconds: Double = 0
        ) {
            self.mimeType = mimeType
            self.fileExtension = fileExtension
            self.width = width
            self.height = height
            self.byteSize = byteSize
            self.durationSeconds = durationSeconds
        }

        public var maxDimension: Double {
            max(width, height)
        }
    }

    public enum PreparationDecision: Equatable, Sendable {
        /// File is already `video/mp4` (`.mp4`), <= 1280px max dimension, and <= 45 MiB.
        case passthrough
        /// Transcode to 720p H.264 `.mp4` (`AVAssetExportPreset1280x720`, `shouldOptimizeForNetworkUse = true`).
        case transcodeTo720pH264
    }

    public enum PostExportValidation: Equatable, Sendable {
        case accepted
        case exceedsMaxSize(actualBytes: Int, limitBytes: Int)
    }

    /// Evaluates whether a picked or imported video can skip transcoding (pass-through fast path)
    /// or must be transcoded to 720p H.264 MP4 before upload.
    public static func evaluatePreparation(_ asset: VideoAssetDescriptor) -> PreparationDecision {
        let normalizedMime: String = {
            guard let raw = asset.mimeType else { return "" }
            let base = raw.split(separator: ";", maxSplits: 1).first.map(String.init) ?? raw
            return base.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }()
        let normalizedExt: String = {
            guard let raw = asset.fileExtension else { return "" }
            return raw.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
                .lowercased()
        }()

        let isMp4Container: Bool
        if !normalizedMime.isEmpty {
            isMp4Container = (normalizedMime == "video/mp4")
                && (normalizedExt.isEmpty || normalizedExt == "mp4")
        } else {
            isMp4Container = (normalizedExt == "mp4")
        }

        let hasValidDimensions = asset.width > 0
            && asset.height > 0
            && asset.width.isFinite
            && asset.height.isFinite
            && asset.maxDimension <= passthroughMaxDimension
        let withinPassthroughSize = asset.byteSize > 0 && asset.byteSize <= passthroughMaxBytes

        if isMp4Container && hasValidDimensions && withinPassthroughSize {
            return .passthrough
        }
        return .transcodeTo720pH264
    }

    /// Validates that the final prepared file (pass-through or transcoded) fits within
    /// Hub's `MAX_ARTIFACT_UPLOAD_BYTES` (50 MiB) limit before initiating network upload.
    public static func validateFinalUploadSize(byteCount: Int) -> PostExportValidation {
        if byteCount <= maxUploadBytes {
            return .accepted
        }
        return .exceedsMaxSize(actualBytes: byteCount, limitBytes: maxUploadBytes)
    }

    /// Formats a video duration in seconds as `M:SS` or `H:MM:SS` for compact UI badges.
    public static func formatDuration(_ seconds: Double) -> String {
        guard seconds.isFinite, seconds > 0 else { return "0:00" }
        let total = Int(seconds.rounded())
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let secs = total % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, secs)
        }
        return String(format: "%d:%02d", minutes, secs)
    }
}

// MARK: - Size-Aware Large-File Upload/Download Timeout Policy

public enum ArtifactUploadTimeoutPolicy {
    public static let minTimeoutSeconds: TimeInterval = 60
    public static let maxTimeoutSeconds: TimeInterval = 180
    public static let baseSeconds: TimeInterval = 45
    public static let bytesPerAdditionalSecond: Int = 128 * 1024

    /// Computes a size-aware timeout in seconds:
    /// `max(60, min(180, 45 + byteCount / (128 * 1024)))`
    /// so small images get at least 60s and 5–50 MiB videos scale smoothly up to 180s.
    public static func timeoutSeconds(forByteCount byteCount: Int) -> TimeInterval {
        let clampedBytes = max(0, byteCount)
        let scaled = baseSeconds + Double(clampedBytes) / Double(bytesPerAdditionalSecond)
        return max(minTimeoutSeconds, min(maxTimeoutSeconds, scaled))
    }
}
