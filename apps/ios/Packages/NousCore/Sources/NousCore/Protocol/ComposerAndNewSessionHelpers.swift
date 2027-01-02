import Foundation

// MARK: - Persisted Per-Session Draft Attachment Model (Zero UIKit Dependency)

/// Lightweight, platform-agnostic representation of an already-uploaded composer attachment
/// retained across session switches and view teardowns inside `MultiHubStore`.
public struct ComposerDraftAttachment: Identifiable, Equatable, Sendable {
    public let id: String
    public let ref: ArtifactRef
    /// Compact ImageIO-downsampled JPEG thumbnail bytes (UIKit-free so `NousCore` stays portable).
    public let thumbnailData: Data?
    /// Optional video duration in seconds for restoring video duration badges across session switches.
    public let durationSeconds: Double?

    public init(
        id: String? = nil,
        ref: ArtifactRef,
        thumbnailData: Data? = nil,
        durationSeconds: Double? = nil
    ) {
        self.id = id ?? ref.id
        self.ref = ref
        self.thumbnailData = thumbnailData
        self.durationSeconds = durationSeconds
    }
}

// MARK: - Clipboard Image Payload Detection & Normalization

public struct RawClipboardImageItem: Equatable, Sendable {
    public let data: Data
    public let suggestedTypeIdentifier: String?
    public let suggestedName: String?

    public init(
        data: Data,
        suggestedTypeIdentifier: String? = nil,
        suggestedName: String? = nil
    ) {
        self.data = data
        self.suggestedTypeIdentifier = suggestedTypeIdentifier
        self.suggestedName = suggestedName
    }
}

public struct ClipboardImagePayload: Equatable, Sendable {
    public let data: Data
    public let mimeType: String
    public let fileExtension: String
    public let filename: String

    public init(
        data: Data,
        mimeType: String,
        fileExtension: String,
        filename: String
    ) {
        self.data = data
        self.mimeType = mimeType
        self.fileExtension = fileExtension
        self.filename = filename
    }
}

/// Pure Foundation helper for detecting clipboard image formats (PNG / JPEG / HEIC / TIFF / GIF / WebP / BMP),
/// deduplicating redundant pasteboard representations, and producing deterministic upload filenames.
public enum ClipboardImagePayloadExtractor {
    /// Preferred UTI probe order when inspecting `NSItemProvider` or `UIPasteboard` image items.
    public static let preferredImageTypeIdentifiers: [String] = [
        "public.png",
        "public.jpeg",
        "public.heic",
        "public.heif",
        "public.tiff",
        "org.webmproject.webp",
        "com.compuserve.gif",
        "com.microsoft.bmp",
        "public.image",
    ]

    public static func detectMimeType(from data: Data, typeIdentifier: String? = nil) -> String {
        let bytes = [UInt8](data.prefix(16))

        // PNG: 89 50 4E 47 0D 0A 1A 0A
        if bytes.count >= 8,
           bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47,
           bytes[4] == 0x0D, bytes[5] == 0x0A, bytes[6] == 0x1A, bytes[7] == 0x0A {
            return "image/png"
        }

        // JPEG: FF D8 FF
        if bytes.count >= 3,
           bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF {
            return "image/jpeg"
        }

        // GIF: "GIF8"
        if bytes.count >= 4,
           bytes[0] == 0x47, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x38 {
            return "image/gif"
        }

        // WebP: "RIFF"...."WEBP"
        if bytes.count >= 12,
           bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
           bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50 {
            return "image/webp"
        }

        // TIFF: "II*\0" or "MM\0*"
        if bytes.count >= 4,
           (bytes[0] == 0x49 && bytes[1] == 0x49 && bytes[2] == 0x2A && bytes[3] == 0x00)
            || (bytes[0] == 0x4D && bytes[1] == 0x4D && bytes[2] == 0x00 && bytes[3] == 0x2A) {
            return "image/tiff"
        }

        // HEIC / HEIF ISO BMFF container: offset 4..7 == "ftyp", brand at 8..11
        if bytes.count >= 12,
           bytes[4] == 0x66, bytes[5] == 0x74, bytes[6] == 0x79, bytes[7] == 0x70 {
            let brand = String(bytes: bytes[8..<12], encoding: .ascii)?.lowercased() ?? ""
            if ["heic", "heix", "hevc", "hevx", "mif1", "msf1", "heif"].contains(brand) {
                return "image/heic"
            }
        }

        // BMP: "BM"
        if bytes.count >= 2, bytes[0] == 0x42, bytes[1] == 0x4D {
            return "image/bmp"
        }

        if let rawType = typeIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !rawType.isEmpty {
            if rawType.contains("png") { return "image/png" }
            if rawType.contains("jpeg") || rawType.contains("jpg") { return "image/jpeg" }
            if rawType.contains("heic") || rawType.contains("heif") { return "image/heic" }
            if rawType.contains("tiff") || rawType.contains("tif") { return "image/tiff" }
            if rawType.contains("webp") { return "image/webp" }
            if rawType.contains("gif") { return "image/gif" }
            if rawType.contains("bmp") { return "image/bmp" }
        }

        return "image/png"
    }

    public static func fileExtension(for mimeType: String) -> String {
        switch mimeType.lowercased() {
        case "image/png": return "png"
        case "image/jpeg", "image/jpg": return "jpg"
        case "image/heic", "image/heif": return "heic"
        case "image/tiff": return "tiff"
        case "image/webp": return "webp"
        case "image/gif": return "gif"
        case "image/bmp": return "bmp"
        default: return "png"
        }
    }

    /// Normalizes raw clipboard image items, dropping empty payloads and exact duplicates,
    /// and synthesizing clean filenames suitable for Hub artifact upload.
    public static func normalizePayloads(
        _ items: [RawClipboardImageItem],
        timestamp: Int = Int(Date().timeIntervalSince1970),
        maxItems: Int = 8
    ) -> [ClipboardImagePayload] {
        guard maxItems > 0 else { return [] }
        var seen = Set<Data>()
        var results: [ClipboardImagePayload] = []
        results.reserveCapacity(min(items.count, maxItems))

        for item in items {
            guard !item.data.isEmpty else { continue }
            guard seen.insert(item.data).inserted else { continue }

            let mime = detectMimeType(from: item.data, typeIdentifier: item.suggestedTypeIdentifier)
            let ext = fileExtension(for: mime)
            let index = results.count + 1
            let filename = buildFilename(
                suggestedName: item.suggestedName,
                fileExtension: ext,
                timestamp: timestamp,
                index: index,
                totalMultiple: items.count > 1
            )

            results.append(ClipboardImagePayload(
                data: item.data,
                mimeType: mime,
                fileExtension: ext,
                filename: filename
            ))
            if results.count >= maxItems {
                break
            }
        }

        return results
    }

    private static func buildFilename(
        suggestedName: String?,
        fileExtension ext: String,
        timestamp: Int,
        index: Int,
        totalMultiple: Bool
    ) -> String {
        if let raw = suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            let lastComponent = (raw as NSString).lastPathComponent
            let stem = (lastComponent as NSString).deletingPathExtension
            let sanitized = stem
                .replacingOccurrences(of: #"[^A-Za-z0-9._-]+"#, with: "-", options: .regularExpression)
                .trimmingCharacters(in: CharacterSet(charactersIn: ".-_"))
            if !sanitized.isEmpty {
                let capped = String(sanitized.prefix(48))
                return "\(capped).\(ext)"
            }
        }
        if totalMultiple {
            return "clipboard-\(timestamp)-\(index).\(ext)"
        }
        return "clipboard-\(timestamp).\(ext)"
    }
}

// MARK: - Smart New-Session Target-Bot Planner

public enum SmartNewSessionPlanner {
    public enum SessionFilterContext: Equatable, Sendable {
        case all
        case active
        case archived
        case bot(String)
    }

    public enum ComposeAction: Equatable, Sendable {
        /// Immediately create and open a new session with this Bot in 1 tap (zero modal sheet).
        case directCreate(botId: String)
        /// Present a lightweight thumb-zone Bot picker menu (last-used Bot first) + Custom Sheet option.
        case showBotMenu(orderedBots: [BotSummary])
        /// Fallback to the full NewSessionSheetView when no bots are available.
        case openCustomSheet(initialBotId: String?)
    }

    public struct InConversationNewSessionTarget: Equatable, Sendable {
        public let botId: String
        public let projectId: String?
        public let workstreamId: String?

        public init(botId: String, projectId: String? = nil, workstreamId: String? = nil) {
            self.botId = botId
            self.projectId = projectId
            self.workstreamId = workstreamId
        }
    }

    /// Places `lastCreatedBotId` first when present in `bots`, preserving relative order for all other Bots.
    public static func orderedBots(_ bots: [BotSummary], lastCreatedBotId: String?) -> [BotSummary] {
        guard let lastId = lastCreatedBotId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !lastId.isEmpty,
              let idx = bots.firstIndex(where: { $0.id == lastId }),
              idx > 0 else {
            return bots
        }
        var reordered = bots
        let promoted = reordered.remove(at: idx)
        reordered.insert(promoted, at: 0)
        return reordered
    }

    /// Resolves the 1-tap vs lightweight-menu action for SessionsList / iPad compose buttons.
    public static func resolveComposeAction(
        filter: SessionFilterContext,
        bots: [BotSummary],
        lastCreatedBotId: String?
    ) -> ComposeAction {
        guard !bots.isEmpty else {
            return .openCustomSheet(initialBotId: nil)
        }

        if case .bot(let botId) = filter,
           bots.contains(where: { $0.id == botId }) {
            return .directCreate(botId: botId)
        }

        if bots.count == 1 {
            return .directCreate(botId: bots[0].id)
        }

        return .showBotMenu(orderedBots: orderedBots(bots, lastCreatedBotId: lastCreatedBotId))
    }

    /// Resolves the default pre-selected Bot when opening the full `NewSessionSheetView`.
    public static func preferredInitialBotId(
        filter: SessionFilterContext,
        bots: [BotSummary],
        lastCreatedBotId: String?
    ) -> String? {
        if case .bot(let botId) = filter,
           bots.contains(where: { $0.id == botId }) {
            return botId
        }
        if let lastId = lastCreatedBotId,
           bots.contains(where: { $0.id == lastId }) {
            return lastId
        }
        return bots.first?.id
    }

    /// Resolves 1-tap `/new` / `/clear` inheritance from an active conversation session.
    /// Returns `nil` when no valid Bot context exists (triggering `NewSessionSheetView` fallback).
    public static func resolveInConversationNewSession(
        session: SessionSummary?,
        bots: [BotSummary]
    ) -> InConversationNewSessionTarget? {
        guard let session else { return nil }
        let botId = session.botId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !botId.isEmpty else { return nil }
        if !bots.isEmpty && !bots.contains(where: { $0.id == botId }) {
            return nil
        }
        let proj = session.projectId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let ws = session.workstreamId?.trimmingCharacters(in: .whitespacesAndNewlines)
        return InConversationNewSessionTarget(
            botId: botId,
            projectId: (proj?.isEmpty == false) ? proj : nil,
            workstreamId: (ws?.isEmpty == false) ? ws : nil
        )
    }
}
