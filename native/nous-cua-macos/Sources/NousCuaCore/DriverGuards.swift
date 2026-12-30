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

/// Validates Accessibility `AXError` return codes from `move_resize` attribute writes so genuine
/// failures propagate as retryable errors while aspect-ratio-locked or unchanged-size windows
/// (such as iOS Simulator) succeed cleanly once position is applied.
public enum MoveResizeStatusGuard {
    /// Dimension delta threshold (in logical points) below which `kAXSizeAttribute` is skipped.
    public static let sizeTolerancePt: Double = 2.0

    /// `AXError` raw values tolerated for `kAXSizeAttribute` when `kAXPositionAttribute` succeeded
    /// on aspect-ratio-locked or fixed-size windows:
    /// - `-25200` (`kAXErrorFailure`)
    /// - `-25201` (`kAXErrorIllegalArgument`)
    /// - `-25204` (`kAXErrorCannotComplete`)
    /// - `-25205` (`kAXErrorAttributeUnsupported`)
    public static let aspectLockedToleratedSizeErrors: Set<Int32> = [
        -25200,
        -25201,
        -25204,
        -25205
    ]

    public enum MoveResizeOutcome: Equatable, Sendable {
        case applied
        case positionAppliedSizeSkipped
        case positionAppliedAspectLocked(sizeErrorRaw: Int32)
    }

    public static func shouldSkipSizeWrite(
        currentBounds: Rect,
        targetBounds: Rect,
        tolerancePt: Double = MoveResizeStatusGuard.sizeTolerancePt
    ) -> Bool {
        let tol = max(0, tolerancePt)
        return abs(currentBounds.width - targetBounds.width) <= tol
            && abs(currentBounds.height - targetBounds.height) <= tol
    }

    /// `AXError.success.rawValue` is `0`.
    /// Passing `sizeErrorRaw == nil` indicates `kAXSizeAttribute` was intentionally skipped.
    @discardableResult
    public static func validateMoveResize(
        positionErrorRaw: Int32,
        sizeErrorRaw: Int32?,
        windowId: String
    ) throws -> MoveResizeOutcome {
        guard positionErrorRaw == 0 else {
            let sizeDesc = sizeErrorRaw.map(String.init) ?? "skipped"
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "AX move_resize failed for window \(windowId) (position AXError=\(positionErrorRaw), size AXError=\(sizeDesc)).",
                retryable: true,
                windowId: windowId
            )
        }

        guard let sizeErr = sizeErrorRaw else {
            return .positionAppliedSizeSkipped
        }

        if sizeErr == 0 {
            return .applied
        }

        if aspectLockedToleratedSizeErrors.contains(sizeErr) {
            return .positionAppliedAspectLocked(sizeErrorRaw: sizeErr)
        }

        throw DesktopCuaFailure(
            code: .helperUnavailable,
            message: "AX move_resize failed for window \(windowId) (position AXError=\(positionErrorRaw), size AXError=\(sizeErr)).",
            retryable: true,
            windowId: windowId
        )
    }
}

/// Coordinates macOS window activation & foreground verification with immediate already-frontmost
/// short-circuiting, AX raise + `kAXFrontmostAttribute`, cooperative/fallback activation on
/// macOS 14+, and bounded 500ms (`50 * 10ms`) polling before throwing `FOCUS_DENIED`.
public enum WindowActivationGuard {
    public static let defaultMaxPollAttempts = 50
    public static let defaultFallbackTriggerAttempt = 5
    public static let defaultPollIntervalSeconds: TimeInterval = 0.01

    public enum ActivationOutcome: Equatable, Sendable {
        case alreadyFrontmost
        case activatedPrimary(polls: Int)
        case activatedWithFallback(polls: Int)
    }

    @discardableResult
    public static func activateAndVerify(
        targetPid: pid_t,
        windowId: String,
        maxPollAttempts: Int = WindowActivationGuard.defaultMaxPollAttempts,
        fallbackTriggerAttempt: Int = WindowActivationGuard.defaultFallbackTriggerAttempt,
        pollIntervalSeconds: TimeInterval = WindowActivationGuard.defaultPollIntervalSeconds,
        frontmostPid: () -> pid_t?,
        prepareAndRaiseWindow: () -> Void,
        setAXFrontmost: () -> Void,
        activatePrimary: () -> Void,
        activateFallback: () -> Void,
        sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) }
    ) throws -> ActivationOutcome {
        prepareAndRaiseWindow()

        if frontmostPid() == targetPid {
            return .alreadyFrontmost
        }

        setAXFrontmost()
        activatePrimary()

        let totalAttempts = max(1, maxPollAttempts)
        let fallbackAt = max(0, min(fallbackTriggerAttempt, totalAttempts - 1))
        var usedFallback = false

        for attempt in 0..<totalAttempts {
            if frontmostPid() == targetPid {
                return usedFallback
                    ? .activatedWithFallback(polls: attempt + 1)
                    : .activatedPrimary(polls: attempt + 1)
            }
            if !usedFallback && attempt == fallbackAt {
                usedFallback = true
                setAXFrontmost()
                prepareAndRaiseWindow()
                activateFallback()
                if frontmostPid() == targetPid {
                    return .activatedWithFallback(polls: attempt + 1)
                }
            }
            sleep(pollIntervalSeconds)
        }

        if frontmostPid() == targetPid {
            return usedFallback
                ? .activatedWithFallback(polls: totalAttempts)
                : .activatedPrimary(polls: totalAttempts)
        }

        throw DesktopCuaFailure(
            code: .focusDenied,
            message: "macOS refused to bring target application (pid \(targetPid)) to foreground.",
            retryable: true,
            windowId: windowId
        )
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
