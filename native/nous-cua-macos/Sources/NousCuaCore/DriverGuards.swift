import Foundation

/// Bounded NDJSON frame accumulator preventing unbounded memory growth from malformed or
/// malicious peers sending multi-megabyte payloads without a newline delimiter.
public struct NdjsonFrameBuffer: Sendable {
    public static let defaultMaxBufferBytes = 16 * 1024 * 1024 // 16 MiB

    public enum FrameBufferError: Error, Equatable, Sendable {
        case frameTooLarge(maxBytes: Int)
        case invalidUtf8
    }

    public let maxBufferBytes: Int
    private var buffer = Data()

    public init(maxBufferBytes: Int = NdjsonFrameBuffer.defaultMaxBufferBytes) {
        self.maxBufferBytes = max(1, maxBufferBytes)
    }

    public var bufferedByteCount: Int {
        buffer.count
    }

    public mutating func append(_ chunk: ArraySlice<UInt8>) throws -> [String] {
        guard buffer.count + chunk.count <= maxBufferBytes else {
            buffer.removeAll(keepingCapacity: false)
            throw FrameBufferError.frameTooLarge(maxBytes: maxBufferBytes)
        }
        buffer.append(contentsOf: chunk)
        return try drainCompleteLines()
    }

    public mutating func append(_ data: Data) throws -> [String] {
        guard buffer.count + data.count <= maxBufferBytes else {
            buffer.removeAll(keepingCapacity: false)
            throw FrameBufferError.frameTooLarge(maxBytes: maxBufferBytes)
        }
        buffer.append(data)
        return try drainCompleteLines()
    }

    private mutating func drainCompleteLines() throws -> [String] {
        var lines: [String] = []
        while let newlineIndex = buffer.firstIndex(of: 0x0A) {
            let lineData = Data(buffer[buffer.startIndex..<newlineIndex])
            buffer.removeSubrange(buffer.startIndex...newlineIndex)
            guard let rawLine = String(data: lineData, encoding: .utf8) else {
                throw FrameBufferError.invalidUtf8
            }
            lines.append(rawLine)
        }
        return lines
    }
}

/// Shared security guard for live focused Accessibility element checks before keyboard/pasteboard
/// injection (covering point-only and targetless `type_text` / `set_value` flows).
public enum FocusedElementSecurityGuard {
    public static func isSecureAXRole(role: String?, subrole: String?) -> Bool {
        let normalizedRole = role?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normalizedSubrole = subrole?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return normalizedRole == "AXSecureTextField"
            || normalizedSubrole == "AXSecureTextField"
    }

    public static func assertFocusedElementNotSecure(
        role: String?,
        subrole: String?,
        windowId: String,
        target: String? = nil
    ) throws {
        if isSecureAXRole(role: role, subrole: subrole) {
            throw DesktopCuaFailure(
                code: .passwordFieldBlocked,
                message: "Typing into secure/password fields via desktop CUA is blocked.",
                retryable: false,
                windowId: windowId,
                target: target
            )
        }
    }
}

/// Validates Accessibility `AXError` return codes from `move_resize` attribute writes so failures
/// are propagated as retryable errors instead of silently returning `ok: true`.
public enum MoveResizeStatusGuard {
    /// `AXError.success.rawValue` is `0`.
    public static func validateMoveResize(
        positionErrorRaw: Int32,
        sizeErrorRaw: Int32,
        windowId: String
    ) throws {
        guard positionErrorRaw == 0 && sizeErrorRaw == 0 else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "AX move_resize failed for window \(windowId) (position AXError=\(positionErrorRaw), size AXError=\(sizeErrorRaw)).",
                retryable: true,
                windowId: windowId
            )
        }
    }
}

/// Bounds transient clipboard backup/restore so large binary representations and file promises
/// never cause OOM or hangs, and sets a safe post-`Cmd+V` settle interval for Electron/Chrome/Java apps.
public enum PasteboardSnapshotFilter {
    public static let defaultMaxSavedBytes = 4 * 1024 * 1024 // 4 MiB
    public static let postPasteSettleInterval: TimeInterval = 0.22 // 220ms

    public struct Representation: Equatable, Sendable {
        public let typeIdentifier: String
        public let data: Data

        public init(typeIdentifier: String, data: Data) {
            self.typeIdentifier = typeIdentifier
            self.data = data
        }
    }

    private static let skippedExactTypes: Set<String> = [
        "com.apple.nsfilepromiseitemmetadata",
        "com.apple.pasteboard.promised-file-content-type",
        "com.apple.pasteboard.promised-file-url",
        "com.apple.pasteboard.promised-suggested-file-name",
        "public.file-url",
        "nsfilenamespboardtype",
        "nsfilespromisepboardtype",
        "public.tiff",
        "public.png",
        "public.jpeg",
        "com.compuserve.gif",
        "public.heic",
        "public.image",
        "public.movie",
        "public.audio",
        "public.archive",
        "com.adobe.pdf",
        "com.apple.pict",
        "com.apple.flat-rtfd",
        "next tiff v4.0 pasteboard type"
    ]

    public static func shouldSkipType(_ typeIdentifier: String) -> Bool {
        let lower = typeIdentifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if skippedExactTypes.contains(lower) {
            return true
        }
        return lower.contains("file-promise")
            || lower.contains("filepromise")
            || lower.contains("promised-file")
    }

    public static func filterItems(
        _ items: [[Representation]],
        maxTotalBytes: Int = PasteboardSnapshotFilter.defaultMaxSavedBytes
    ) -> [[Representation]] {
        let cap = max(0, maxTotalBytes)
        var totalBytes = 0
        var filtered: [[Representation]] = []

        for item in items {
            if totalBytes >= cap { break }
            var kept: [Representation] = []
            for rep in item {
                if shouldSkipType(rep.typeIdentifier) {
                    continue
                }
                if totalBytes + rep.data.count > cap {
                    continue
                }
                totalBytes += rep.data.count
                kept.append(rep)
            }
            if !kept.isEmpty {
                filtered.append(kept)
            }
        }
        return filtered
    }
}
