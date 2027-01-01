import Foundation
import CoreFoundation
import CoreGraphics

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

    /// Drains any remaining buffered bytes at EOF when no trailing newline was received.
    public mutating func drainTrailingLine() throws -> String? {
        guard !buffer.isEmpty else { return nil }
        let lineData = buffer
        buffer.removeAll(keepingCapacity: false)
        guard let rawLine = String(data: lineData, encoding: .utf8) else {
            throw FrameBufferError.invalidUtf8
        }
        return rawLine
    }

    mutating func appendRawBytes<C: Collection>(_ bytes: C) throws where C.Element == UInt8 {
        guard buffer.count + bytes.count <= maxBufferBytes else {
            buffer.removeAll(keepingCapacity: false)
            throw FrameBufferError.frameTooLarge(maxBytes: maxBufferBytes)
        }
        buffer.append(contentsOf: bytes)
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

/// Output event produced by `StdioNdjsonProcessor` when consuming raw stdio byte chunks or EOF.
public enum StdioNdjsonEvent: Equatable, Sendable {
    case line(String)
    case frameTooLarge(maxBytes: Int)
    case invalidUtf8
}

/// Bounded NDJSON stdio frame processor built on `NdjsonFrameBuffer`.
/// Caps in-flight line buffering to `maxBufferBytes`; if a line exceeds the limit, remaining bytes
/// are discarded until the next `\n` (or EOF) with zero buffer growth, a clean JSON-RPC 2.0
/// `-32600` error is emitted, and subsequent valid lines continue to be processed cleanly.
public struct StdioNdjsonProcessor: Sendable {
    public let maxBufferBytes: Int
    private var frameBuffer: NdjsonFrameBuffer
    private var discardingOversizedLine = false

    public init(maxBufferBytes: Int = NdjsonFrameBuffer.defaultMaxBufferBytes) {
        let clampedMax = max(1, maxBufferBytes)
        self.maxBufferBytes = clampedMax
        self.frameBuffer = NdjsonFrameBuffer(maxBufferBytes: clampedMax)
    }

    public var bufferedByteCount: Int {
        frameBuffer.bufferedByteCount
    }

    public var isDiscardingOversizedLine: Bool {
        discardingOversizedLine
    }

    public mutating func append(_ chunk: ArraySlice<UInt8>) -> [StdioNdjsonEvent] {
        appendCollection(chunk)
    }

    public mutating func append(_ data: Data) -> [StdioNdjsonEvent] {
        appendCollection(data)
    }

    public mutating func finish() -> StdioNdjsonEvent? {
        if discardingOversizedLine {
            discardingOversizedLine = false
            return .frameTooLarge(maxBytes: maxBufferBytes)
        }
        do {
            guard let trailing = try frameBuffer.drainTrailingLine() else {
                return nil
            }
            return .line(trailing)
        } catch {
            return .invalidUtf8
        }
    }

    public mutating func processChunk(
        _ chunk: ArraySlice<UInt8>,
        router: Router
    ) -> (responses: [String], shouldExit: Bool) {
        routeEvents(append(chunk), router: router)
    }

    public mutating func processChunk(
        _ data: Data,
        router: Router
    ) -> (responses: [String], shouldExit: Bool) {
        routeEvents(append(data), router: router)
    }

    public mutating func finish(router: Router) -> (responses: [String], shouldExit: Bool) {
        guard let event = finish() else {
            return ([], false)
        }
        return routeEvents([event], router: router)
    }

    public static func encodeFrameTooLargeResponse(maxBytes: Int) -> String {
        let message = "Invalid Request: NDJSON frame exceeded maximum allowed size of \(maxBytes) bytes"
        let response = JsonRpcResponse.failure(
            id: .null,
            error: JsonRpcError(code: -32600, message: message)
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        if let data = try? encoder.encode(response),
           let line = String(data: data, encoding: .utf8) {
            return line
        }
        return "{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32600,\"message\":\"\(message)\"}}"
    }

    public static func encodeInvalidUtf8Response() -> String {
        let response = JsonRpcResponse.failure(
            id: .null,
            error: JsonRpcError(code: -32700, message: "Parse error: invalid UTF-8 input")
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        if let data = try? encoder.encode(response),
           let line = String(data: data, encoding: .utf8) {
            return line
        }
        return "{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"Parse error: invalid UTF-8 input\"}}"
    }

    private mutating func appendCollection<C: Collection>(_ chunk: C) -> [StdioNdjsonEvent] where C.Element == UInt8 {
        var events: [StdioNdjsonEvent] = []
        var cursor = chunk.startIndex
        let end = chunk.endIndex

        while cursor < end {
            if discardingOversizedLine {
                if let newlineIndex = chunk[cursor..<end].firstIndex(of: 0x0A) {
                    discardingOversizedLine = false
                    events.append(.frameTooLarge(maxBytes: maxBufferBytes))
                    cursor = chunk.index(after: newlineIndex)
                } else {
                    break
                }
                continue
            }

            if let newlineIndex = chunk[cursor..<end].firstIndex(of: 0x0A) {
                let linePayload = chunk[cursor..<newlineIndex]
                cursor = chunk.index(after: newlineIndex)
                if frameBuffer.bufferedByteCount == 0 && linePayload.isEmpty {
                    events.append(.line(""))
                    continue
                }
                do {
                    try frameBuffer.appendRawBytes(linePayload)
                    if let line = try frameBuffer.drainTrailingLine() {
                        events.append(.line(line))
                    }
                } catch NdjsonFrameBuffer.FrameBufferError.frameTooLarge(let maxBytes) {
                    events.append(.frameTooLarge(maxBytes: maxBytes))
                } catch {
                    events.append(.invalidUtf8)
                }
            } else {
                let remaining = chunk[cursor..<end]
                do {
                    try frameBuffer.appendRawBytes(remaining)
                } catch NdjsonFrameBuffer.FrameBufferError.frameTooLarge {
                    discardingOversizedLine = true
                } catch {
                    // appendRawBytes only throws .frameTooLarge
                }
                break
            }
        }
        return events
    }

    private func routeEvents(
        _ events: [StdioNdjsonEvent],
        router: Router
    ) -> (responses: [String], shouldExit: Bool) {
        var responses: [String] = []
        for event in events {
            switch event {
            case .line(let rawLine):
                let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                let (responseLine, shouldExit) = router.handleLine(trimmed)
                responses.append(responseLine)
                if shouldExit {
                    return (responses, true)
                }
            case .frameTooLarge(let maxBytes):
                responses.append(Self.encodeFrameTooLargeResponse(maxBytes: maxBytes))
            case .invalidUtf8:
                responses.append(Self.encodeInvalidUtf8Response())
            }
        }
        return (responses, false)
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
/// failures propagate as retryable errors while aspect-ratio-locked, unchanged-size, or OS-clamped
/// windows succeed cleanly once post-read bounds converge within tolerance, and native fullscreen
/// (`AXFullScreen=true`) returns a structured `WINDOW_FULLSCREEN` error.
public enum MoveResizeStatusGuard {
    /// Dimension delta threshold (in logical points) below which `kAXSizeAttribute` is skipped.
    public static let sizeTolerancePt: Double = 2.0

    /// Tolerance (in logical points) within which post-read bounds are accepted as converged
    /// when macOS WindowServer clamps a requested frame to the visible display work area.
    public static let clampedConvergenceTolerancePt: Double = 8.0

    /// `AXError` raw values tolerated when macOS clamps or constrains frame writes:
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
        case clampedConverged(positionErrorRaw: Int32, sizeErrorRaw: Int32?)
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

    /// Returns `true` when `move_resize` should apply `size -> position -> size` ordering
    /// (when shrinking the window or moving across displays so macOS doesn't clamp position prematurely).
    public static func shouldOrderSizeBeforePosition(
        currentBounds: Rect,
        targetBounds: Rect,
        crossingDisplays: Bool
    ) -> Bool {
        if crossingDisplays {
            return true
        }
        return targetBounds.width < currentBounds.width - sizeTolerancePt
            || targetBounds.height < currentBounds.height - sizeTolerancePt
    }

    /// Clamps a requested logical target rect to a display's visible work area (top-left CG coords).
    public static func clampBoundsToWorkArea(
        target: Rect,
        actualSize: (width: Double, height: Double),
        workArea: Rect
    ) -> Rect {
        let w = min(max(1.0, actualSize.width), max(1.0, workArea.width))
        let h = min(max(1.0, actualSize.height), max(1.0, workArea.height))
        let maxX = max(workArea.x, workArea.x + workArea.width - w)
        let maxY = max(workArea.y, workArea.y + workArea.height - h)
        let clampedX = min(max(target.x, workArea.x), maxX)
        let clampedY = min(max(target.y, workArea.y), maxY)
        return Rect(x: clampedX, y: clampedY, width: w, height: h)
    }

    public static func boundsConverged(
        actual: Rect,
        expected: Rect,
        tolerancePt: Double = MoveResizeStatusGuard.clampedConvergenceTolerancePt,
        checkSize: Bool = false
    ) -> Bool {
        let tol = max(0.0, tolerancePt)
        let posOk = abs(actual.x - expected.x) <= tol && abs(actual.y - expected.y) <= tol
        if !checkSize {
            return posOk
        }
        return posOk
            && abs(actual.width - expected.width) <= tol
            && abs(actual.height - expected.height) <= tol
    }

    /// `AXError.success.rawValue` is `0`.
    /// Passing `sizeErrorRaw == nil` indicates `kAXSizeAttribute` was intentionally skipped.
    @discardableResult
    public static func validateMoveResize(
        positionErrorRaw: Int32,
        sizeErrorRaw: Int32?,
        windowId: String,
        isFullScreen: Bool = false,
        positionSettable: Bool = true,
        sizeSettable: Bool = true,
        targetBounds: Rect? = nil,
        actualBounds: Rect? = nil,
        clampedTargetBounds: Rect? = nil,
        clampedTolerancePt: Double = MoveResizeStatusGuard.clampedConvergenceTolerancePt
    ) throws -> MoveResizeOutcome {
        if isFullScreen {
            throw DesktopCuaFailure(
                code: .windowFullscreen,
                message: "Cannot move_resize window \(windowId) while in macOS native fullscreen (AXFullScreen=true); exit fullscreen first.",
                retryable: false,
                detail: "AXFullScreen=true",
                windowId: windowId
            )
        }

        if !positionSettable && positionErrorRaw != 0 {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Window \(windowId) does not allow setting kAXPositionAttribute (AXUIElementIsAttributeSettable=false).",
                retryable: false,
                detail: "kAXPositionAttribute is not settable",
                windowId: windowId
            )
        }

        if positionErrorRaw != 0 {
            if aspectLockedToleratedSizeErrors.contains(positionErrorRaw),
               let actual = actualBounds,
               let expected = clampedTargetBounds ?? targetBounds,
               boundsConverged(actual: actual, expected: expected, tolerancePt: clampedTolerancePt) {
                let sizeAcceptable: Bool
                if let sizeErr = sizeErrorRaw {
                    if sizeErr == 0 || !sizeSettable {
                        sizeAcceptable = true
                    } else if aspectLockedToleratedSizeErrors.contains(sizeErr) {
                        sizeAcceptable = true
                    } else {
                        sizeAcceptable = false
                    }
                } else {
                    sizeAcceptable = true
                }
                if sizeAcceptable {
                    return .clampedConverged(
                        positionErrorRaw: positionErrorRaw,
                        sizeErrorRaw: sizeErrorRaw
                    )
                }
            }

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

        if !sizeSettable || aspectLockedToleratedSizeErrors.contains(sizeErr) {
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
/// short-circuiting, RunLoop-pumping polling, AX raise + `kAXFrontmostAttribute`, cross-Space
/// budget extension (1200ms), and post-activation window raise once the Space switch completes.
public enum WindowActivationGuard {
    public static let defaultMaxPollAttempts = 50
    public static let defaultCrossSpaceMaxPollAttempts = 120
    public static let defaultFallbackTriggerAttempt = 5
    public static let defaultPollIntervalSeconds: TimeInterval = 0.01

    public enum ActivationOutcome: Equatable, Sendable {
        case alreadyFrontmost
        case activatedPrimary(polls: Int)
        case activatedWithFallback(polls: Int)
    }

    /// Pumps `CFRunLoopRunInMode(.defaultMode, ...)` so AppKit notifications & workspace state
    /// refresh even inside synchronous socket/stdio loops, sleeping any remaining slice if the
    /// thread's RunLoop has no attached sources.
    public static func pumpRunLoopSleep(_ interval: TimeInterval) {
        let target = max(0.001, interval)
        let start = CFAbsoluteTimeGetCurrent()
        _ = CFRunLoopRunInMode(.defaultMode, target, false)
        let elapsed = CFAbsoluteTimeGetCurrent() - start
        let remaining = target - elapsed
        if remaining > 0.0005 {
            Thread.sleep(forTimeInterval: remaining)
        }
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
        postActivateRaiseWindow: (() -> Void)? = nil,
        sleep: (TimeInterval) -> Void = { WindowActivationGuard.pumpRunLoopSleep($0) }
    ) throws -> ActivationOutcome {
        prepareAndRaiseWindow()

        if frontmostPid() == targetPid {
            postActivateRaiseWindow?()
            return .alreadyFrontmost
        }

        setAXFrontmost()
        activatePrimary()

        let totalAttempts = max(1, maxPollAttempts)
        let fallbackAt = max(0, min(fallbackTriggerAttempt, totalAttempts - 1))
        var usedFallback = false

        for attempt in 0..<totalAttempts {
            if frontmostPid() == targetPid {
                postActivateRaiseWindow?()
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
                    postActivateRaiseWindow?()
                    return .activatedWithFallback(polls: attempt + 1)
                }
            }
            sleep(pollIntervalSeconds)
        }

        if frontmostPid() == targetPid {
            postActivateRaiseWindow?()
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

/// Thread-safe state machine distinguishing Nous-injected synthetic events (tagged via
/// `kCGEventSourceUserData == nousInjectedEventUserData`) from genuine physical human mouse
/// movement (beyond deadband), clicks, or Escape presses so active scripts/flows pause cleanly
/// with `HUMAN_INPUT_PREEMPTED` without fighting the user's cursor.
public final class HumanInputPreemptionGuard: @unchecked Sendable {
    public static let nousInjectedEventUserData: Int64 = 0x4E4F5553_43554101
    public static let defaultDeadbandPt: Double = 12.0
    public static let escapeKeyCode: Int64 = 0x35

    public enum ObservedEventKind: Equatable, Sendable {
        case mouseMoved
        case mouseDragged
        case mouseDown
        case keyDown
    }

    private let lock = NSLock()
    private var armed = false
    private var deadbandPt: Double = HumanInputPreemptionGuard.defaultDeadbandPt
    private var anchorPoint: CGPoint?
    private var lastSyntheticEventAt: Date = .distantPast
    private var preempted = false
    private var preemptReason: InputMonitorReason?
    private var preemptTimestampMs: Int64?

    public init() {}

    public func arm(anchorPoint: CGPoint?, deadbandPt: Double? = nil, now: Date = Date()) {
        lock.lock()
        defer { lock.unlock() }
        self.armed = true
        self.deadbandPt = max(0.0, deadbandPt ?? Self.defaultDeadbandPt)
        self.anchorPoint = anchorPoint
        self.lastSyntheticEventAt = now
        self.preempted = false
        self.preemptReason = nil
        self.preemptTimestampMs = nil
    }

    public func disarm() {
        lock.lock()
        defer { lock.unlock() }
        self.armed = false
        self.preempted = false
        self.preemptReason = nil
        self.preemptTimestampMs = nil
        self.anchorPoint = nil
    }

    public var isArmed: Bool {
        lock.lock()
        defer { lock.unlock() }
        return armed
    }

    public func recordSyntheticEvent(at point: CGPoint? = nil, now: Date = Date()) {
        lock.lock()
        defer { lock.unlock() }
        lastSyntheticEventAt = now
        if let pt = point {
            anchorPoint = pt
        }
    }

    public func observeTapEvent(
        kind: ObservedEventKind,
        userData: Int64,
        location: CGPoint? = nil,
        keyCode: Int64? = nil,
        now: Date = Date()
    ) {
        lock.lock()
        defer { lock.unlock() }
        guard armed, !preempted else { return }

        // Ignore Nous-injected synthetic events tagged with our sentinel userData.
        if userData == Self.nousInjectedEventUserData {
            if let pt = location {
                anchorPoint = pt
            }
            lastSyntheticEventAt = now
            return
        }

        switch kind {
        case .keyDown:
            if keyCode == Self.escapeKeyCode {
                triggerLocked(reason: .escapeKey, now: now)
            }
        case .mouseDown:
            triggerLocked(reason: .mouseClick, now: now)
        case .mouseMoved, .mouseDragged:
            guard let loc = location else { return }
            guard let anchor = anchorPoint else {
                anchorPoint = loc
                return
            }
            let dist = hypot(Double(loc.x - anchor.x), Double(loc.y - anchor.y))
            if dist > deadbandPt {
                triggerLocked(reason: .mouseMove, now: now)
            }
        }
    }

    /// Fallback probe when listen-only `CGEventTap` is unavailable (e.g. Input Monitoring not granted).
    public func observeHidFallback(
        cursorLocation: CGPoint,
        secondsSincePhysicalMouseMove: TimeInterval,
        escapeCurrentlyDown: Bool,
        now: Date = Date()
    ) {
        lock.lock()
        defer { lock.unlock() }
        guard armed, !preempted else { return }

        if escapeCurrentlyDown {
            triggerLocked(reason: .escapeKey, now: now)
            return
        }

        guard let anchor = anchorPoint else {
            anchorPoint = cursorLocation
            return
        }

        // Ignore cursor delta immediately after our own synthetic event.
        if now.timeIntervalSince(lastSyntheticEventAt) < 0.12 {
            return
        }

        let dist = hypot(Double(cursorLocation.x - anchor.x), Double(cursorLocation.y - anchor.y))
        if dist > deadbandPt && secondsSincePhysicalMouseMove < 0.35 {
            triggerLocked(reason: .mouseMove, now: now)
        }
    }

    public func status(supported: Bool) -> InputMonitorResult {
        lock.lock()
        defer { lock.unlock() }
        return InputMonitorResult(
            supported: supported,
            armed: armed,
            preempted: preempted,
            reason: preemptReason,
            timestampMs: preemptTimestampMs
        )
    }

    public func assertNotPreempted(windowId: String? = nil) throws {
        lock.lock()
        let isPreempted = armed && preempted
        let reason = preemptReason
        lock.unlock()
        if isPreempted {
            let reasonStr = reason?.rawValue ?? InputMonitorReason.physicalInput.rawValue
            throw DesktopCuaFailure(
                code: .humanInputPreempted,
                message: "Desktop CUA preempted by physical human input (\(reasonStr)); pausing automation.",
                retryable: true,
                detail: reasonStr,
                windowId: windowId
            )
        }
    }

    private func triggerLocked(reason: InputMonitorReason, now: Date) {
        preempted = true
        preemptReason = reason
        preemptTimestampMs = Int64((now.timeIntervalSince1970 * 1000.0).rounded())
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
